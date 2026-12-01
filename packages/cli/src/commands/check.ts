/**
 * envguard check: compares a target .env with a manifest. Exit codes are the contract for deploy scripts:
 * 0 OK · 3 sync required (missing, rename) · 4 invalid values · 5 only warnings with --strict · 6 target unreachable · 7 manifest not found.
 * When values are invalid and something is missing at the same time, 4 wins (sync fixes both).
 */
import pc from 'picocolors';
import { checkAction, checkEnv, parse as parseEnv, unknownEnvOverrides, warnings as envWarnings, type CheckItem, type CheckResult, type Manifest } from '@envguardhq/core';
import { parse } from '../args.js';
import { profileEnvs } from '../config.js';
import { context } from '../context.js';
import { ExitCode } from '../exit-codes.js';
import { CliError, type Io } from '../io.js';
import { releaseGate, vaultAccess, vaultExists, vaultSources } from '../registry.js';
import { loadManifest, openTarget, profileName } from '../target.js';

export const help = 'Check a target .env against a manifest (exit codes for scripts)';

export const CHECK_OPTIONS = {
  profile: { type: 'string' },
  registry: { type: 'string' },
  to: { type: 'string' },
  from: { type: 'string' },
  manifest: { type: 'string' },
  env: { type: 'string' },
  defaults: { type: 'string' },
} as const;

export function exitCodeOf(result: CheckResult, strict: boolean): ExitCode {
  if (result.summary.invalid > 0) return ExitCode.InvalidValues;
  if (result.summary.missing > 0 || result.summary.renamed > 0) return ExitCode.SyncRequired;
  if (strict && result.summary.deprecated > 0) return ExitCode.WarningsOnly;
  return ExitCode.Ok;
}

const EXIT_TEXT: Partial<Record<ExitCode, string>> = {
  [ExitCode.Ok]: 'OK',
  [ExitCode.SyncRequired]: 'sync required',
  [ExitCode.InvalidValues]: 'invalid values',
  [ExitCode.WarningsOnly]: 'warnings only',
};

const v = (version: string) => (version.startsWith('v') ? version : `v${version}`);

function hint(item: CheckItem, manifest: Manifest): string {
  const spec = manifest.vars[item.key];
  const kind = item.kind ?? '';
  if (item.status === 'invalid') return `${kind} · ${item.line ? `line ${item.line}: ` : ''}${item.message}`;
  const action = checkAction(item, spec);
  if (action === 'auto') return `${kind} · will be generated`;
  if (action === 'external') return `${kind} · external key`;
  if (kind === 'select') return `${kind} · needs a decision`;
  if (item.hasDefault) return `${kind} · default available`;
  return `${kind} · needs a value`;
}

/** `project` is the configured name (`client/project` – the one the registry uses); the manifest may carry the short slug. */
export function renderCheck(io: Io, result: CheckResult, manifest: Manifest, project: string, target: string, profile: string, code: ExitCode, docWarnings: string[]): void {
  const c = pc.createColors(io.isTTY && !io.env.NO_COLOR);
  const width = Math.max(14, ...result.items.map((i) => (i.status === 'rename' ? (i.from ?? '') : i.key).length + 1));
  const row = (sym: string, key: string, status: string, rest: string) => io.stdout(`  ${sym} ${key.padEnd(width)} ${status.padEnd(10)} ${rest}\n`.trimEnd() + '\n');

  io.stdout(`${c.cyan('◆')} EnvGuard · ${project}\n`);
  io.stdout(`  target   ${target}\n`);
  io.stdout(`  version  ${result.fromVersion ? `${v(result.fromVersion)} → ` : ''}${v(result.toVersion)}\n\n`);
  let ok = 0;
  for (const item of result.items) {
    switch (item.status) {
      case 'missing':
        row(c.red('✗'), item.key, 'missing', c.dim(hint(item, manifest)));
        break;
      case 'invalid':
        row(c.red('✗'), item.key, 'invalid', c.dim(hint(item, manifest)));
        break;
      case 'rename':
        row(c.blue('→'), item.from ?? '', 'rename', `→ ${item.key}`);
        break;
      case 'deprecated':
        row(c.yellow('!'), item.key, 'deprecated', [item.since ? `since ${v(item.since)}` : '', item.reason ?? ''].filter(Boolean).join(' · '));
        break;
      case 'extra':
        break;
      default:
        ok++;
    }
  }
  for (const w of docWarnings) io.stdout(`  ${c.yellow('!')} ${w}\n`);
  if (ok > 0) io.stdout(`  ${c.green('✓')} ${ok} ${result.items.some((i) => i.status !== 'ok' && i.status !== 'extra' && i.status !== 'optional' && i.status !== 'default') ? 'more ' : ''}variable${ok === 1 ? '' : 's'} OK\n`);

  const s = result.summary;
  const parts = [
    s.missing && `${s.missing} missing`,
    s.invalid && `${s.invalid} invalid`,
    s.renamed && `${s.renamed} migration${s.renamed === 1 ? '' : 's'}`,
    s.deprecated && `${s.deprecated} deprecated`,
  ].filter(Boolean);
  io.stdout(`\n  ${parts.length ? parts.join(' · ') : 'up to date'}\n`);
  if (code === ExitCode.SyncRequired || code === ExitCode.InvalidValues) {
    io.stdout(`  Next: envguard sync --profile ${profile} --to ${result.toVersion}\n`);
  }
  io.stdout(`  ${c.dim(`exit ${code} (${EXIT_TEXT[code] ?? ''})`)}\n`);
}

export async function run(args: string[], io: Io): Promise<number> {
  const { values: opts } = parse(args, { ...CHECK_OPTIONS, json: { type: 'boolean' }, quiet: { type: 'boolean' }, strict: { type: 'boolean' } });
  if (opts.defaults !== undefined && opts.defaults !== 'write' && opts.defaults !== 'skip') throw new CliError(ExitCode.Usage, '--defaults must be write or skip');
  const ctx = context(io, { profile: opts.profile, registry: opts.registry });
  const name = profileName(ctx);
  const target = openTarget(ctx, name);
  const manifest = await loadManifest(ctx, opts.manifest, opts.to);
  const project = ctx.config.values.get('project')?.value ?? manifest.project;
  // four-eyes (Enterprise): `check || sync` must not deploy an unapproved release just because the .env is current
  await releaseGate(ctx, project, opts.env ?? target.env, manifest.version, (m) => io.stderr(`warning: ${m}\n`));
  const { text } = await target.driver.read();
  const doc = parseEnv(text);
  const result = checkEnv(manifest, doc, {
    env: opts.env ?? target.env,
    defaults: (opts.defaults as 'write' | 'skip' | undefined) ?? target.defaults,
    ...(opts.from ? { fromVersion: opts.from } : {}),
  });
  // a variable from the vault that has a value there is not "needs input": sync will fill it
  const env = opts.env ?? target.env;
  const fromVault = vaultSources(manifest, result.items.filter((i) => i.status === 'missing' && !i.autoFix).map((i) => i.key));
  if (fromVault.size) {
    try {
      const reg = await vaultAccess(ctx);
      if (reg) {
        const exists = await vaultExists(reg, project, env, [...new Set(fromVault.values())]);
        for (const item of result.items) {
          const path = fromVault.get(item.key);
          if (path && exists[path]) Object.assign(item, { autoFix: true, source: 'vault' });
        }
        result.needsInput = result.needsInput.filter((k) => !(fromVault.has(k) && exists[fromVault.get(k) as string]));
      }
    } catch (e) {
      io.stderr(`warning: vault not checked: ${(e as Error).message}\n`);
    }
  }
  // schema overrides for an environment no profile uses never apply (QA-04): a warning, exit 5 only with --strict
  const overrides = unknownEnvOverrides(manifest.vars, profileEnvs(ctx.config.values)).map((w) => `${w.key}: ${w.message}`);
  let code = exitCodeOf(result, Boolean(opts.strict));
  if (code === ExitCode.Ok && opts.strict && overrides.length) code = ExitCode.WarningsOnly;
  const docWarnings = [...envWarnings(doc).map((w) => w.message), ...overrides];

  if (opts.json) {
    io.stdout(
      `${JSON.stringify(
        { ok: code === ExitCode.Ok, exitCode: code, project: manifest.project, profile: name, target: target.driver.describe(), ...result, warnings: docWarnings },
        null,
        2,
      )}\n`,
    );
  } else if (!opts.quiet) {
    renderCheck(io, result, manifest, project, target.driver.describe(), name, code, docWarnings);
  }
  return code;
}
