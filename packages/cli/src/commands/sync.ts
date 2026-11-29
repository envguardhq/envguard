/**
 * envguard sync (docs/ANALYSIS.md → Príkaz sync – poradie krokov):
 * read → plan (renames, generated secrets, questions, default updates) → answers from --set/--answers/
 * --accept-defaults or interactive prompts → summary with secrets masked → confirmation → one atomic
 * write(ifEtag) with backup → check again. The lock is only held during the write, never during questions.
 */
import { basename, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import pc from 'picocolors';
import { createFingerprinter, getValue, isSensitive, parse as parseEnv, readHeader, type EnvDocument, maskUrlPassword, resolveSpec, validateValue, warnings as envWarnings, type Manifest, type VarSpec } from '@envguardhq/core';
import { parse } from '../args.js';
import { context } from '../context.js';
import { ExitCode } from '../exit-codes.js';
import { CliError, type Io } from '../io.js';
import { registryOf, releaseGate, reportSnapshot, vaultAccess, vaultSources, vaultValues, type SyncSummary } from '../registry.js';
import { loadManifest, openTarget, profileName } from '../target.js';
import { buildSync, generatedValues, prepareSync, writeSync, type Removed, type SyncSettings } from '../sync-core.js';
import { CHECK_OPTIONS } from './check.js';

export const help = 'Bring a target .env up to date (interactive, or --answers <file.json> / --set KEY=VALUE)';

const v = (version: string) => (version.startsWith('v') ? version : `v${version}`);

/** --answers file.json and --set KEY=VALUE (later wins). Unknown keys and invalid values stop before anything happens. */
function givenAnswers(cwd: string, manifest: Manifest, env: string, answers?: string, sets: string[] = []): Record<string, string> {
  const given: Record<string, string> = {};
  if (answers) {
    let data: unknown;
    try {
      data = JSON.parse(readFileSync(resolve(cwd, answers), 'utf8'));
    } catch (e) {
      // never echo the argument: it may be inline JSON with secrets typed by mistake (QA-01)
      throw new CliError(ExitCode.Usage, `Cannot read --answers file: ${(e as NodeJS.ErrnoException).code ?? 'not valid JSON'} (expects a path to a JSON file)`);
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new CliError(ExitCode.Usage, '--answers file must contain a JSON object with KEY: value pairs');
    for (const [k, val] of Object.entries(data)) {
      if (!['string', 'number', 'boolean'].includes(typeof val)) throw new CliError(ExitCode.Usage, `--answers: ${k} must be a string, number or boolean`);
      given[k] = String(val);
    }
  }
  for (const s of sets) {
    const i = s.indexOf('=');
    if (i < 1) throw new CliError(ExitCode.Usage, `--set expects KEY=VALUE (got ${s.slice(0, Math.max(i, 0)) || 'no key'})`);
    given[s.slice(0, i)] = s.slice(i + 1);
  }
  for (const [k, val] of Object.entries(given)) {
    const spec = manifest.vars[k];
    if (!spec) throw new CliError(ExitCode.Usage, `Unknown variable ${k} in --set/--answers (not in manifest ${manifest.version})`);
    const problem = validateValue(resolveSpec(spec, env), val);
    if (problem) throw new CliError(ExitCode.InvalidValues, `Invalid value for ${k}: ${problem}`);
  }
  return given;
}

export async function run(args: string[], io: Io): Promise<number> {
  const { values: opts } = parse(args, {
    ...CHECK_OPTIONS,
    set: { type: 'string', multiple: true },
    answers: { type: 'string' },
    'accept-defaults': { type: 'boolean' },
    'non-interactive': { type: 'boolean' },
    'dry-run': { type: 'boolean' },
    removed: { type: 'string' },
    confirm: { type: 'string' },
    'no-report': { type: 'boolean' },
  });
  if (opts.defaults !== undefined && opts.defaults !== 'write' && opts.defaults !== 'skip') throw new CliError(ExitCode.Usage, '--defaults must be write or skip');
  if (opts.removed !== undefined && !['comment', 'remove', 'keep'].includes(opts.removed)) throw new CliError(ExitCode.Usage, '--removed must be comment, remove or keep');

  const c = pc.createColors(io.isTTY && !io.env.NO_COLOR);
  const ctx = context(io, { profile: opts.profile, registry: opts.registry });
  const name = profileName(ctx);
  const target = openTarget(ctx, name);
  const manifest = await loadManifest(ctx, opts.manifest, opts.to);
  const env = opts.env ?? target.env;
  const project = ctx.config.values.get('project')?.value ?? manifest.project;
  // four-eyes first: a deploy script must stop (exit 9) even when the .env needs no change
  if (!opts['dry-run']) await releaseGate(ctx, project, env, manifest.version, (m) => io.stderr(`warning: ${m}\n`));
  const defaults = (opts.defaults as 'write' | 'skip' | undefined) ?? target.defaults;
  const prompter = io.isTTY && !opts['non-interactive'] ? io.prompter : undefined;
  const given = givenAnswers(io.cwd, manifest, env, opts.answers, opts.set);
  const where = target.driver.describe();

  const settings: SyncSettings = { env, defaults, fromVersion: opts.from, removed: opts.removed as Removed | undefined };
  const prepared = await prepareSync(target, manifest, settings);
  const { doc, plan } = prepared;

  const out = (line = '') => io.stdout(`${line}\n`);
  out(`${c.cyan('┌')}  EnvGuard sync · ${manifest.project} → ${v(manifest.version)}`);
  out(`${c.dim('│')}  target   ${where}`);
  out(c.dim('│'));
  for (const w of envWarnings(doc)) out(`${c.yellow('▲')}  ${w.message}`);

  // removed variables: comment out (default) or remove
  if (plan.removals.length && !opts.removed && prompter) {
    plan.removedAction = (await prompter.select(
      `Deprecated: ${plan.removals.map((r) => r.key).join(', ')}`,
      [
        { value: 'comment', label: 'comment out', hint: 'recommended' },
        { value: 'remove', label: 'remove' },
        { value: 'keep', label: 'keep' },
      ],
      'comment',
    )) as Removed;
  }

  const values = generatedValues(plan, given);
  // `source: vault:<path>` – read with a token bound to this environment; a missing value that is not in the vault is asked as before.
  // A value already in .env is replaced when the vault holds a different one (rotation): the vault is its source.
  // A refused, locked or unreachable vault stops the sync (its own exit code) when it was to fill a missing value, instead of
  // asking for a production key by hand; when it was only to refresh values already set, it warns and the sync goes on.
  const fromVault = new Set<string>();
  const refreshed: Record<string, string> = {};
  const planned = new Set([...plan.generate, ...plan.ask, ...plan.updateDefaults].map((i) => i.key));
  const askVault = vaultSources(manifest, plan.ask.filter((a) => given[a.key] === undefined).map((a) => a.key));
  const setVault = vaultSources(manifest, Object.keys(manifest.vars).filter((k) => !planned.has(k) && given[k] === undefined && getValue(doc, k) !== undefined));
  const vaultKeys = new Map([...askVault, ...setVault]);
  let reg: Awaited<ReturnType<typeof vaultAccess>>;
  let got: Record<string, string | null> = {};
  if (vaultKeys.size) {
    try {
      reg = await vaultAccess(ctx);
      if (reg) got = await vaultValues(reg, project, env, [...new Set(vaultKeys.values())], manifest.version);
    } catch (e) {
      if (askVault.size) throw e;
      reg = undefined;
      io.stderr(`warning: vault not checked: ${(e as Error).message}\n`);
    }
  }
  for (const [key, path] of vaultKeys) {
    const value = got[path];
    if (value === null || value === undefined) continue;
    const problem = validateValue(resolveSpec(manifest.vars[key] as VarSpec, env), value);
    if (problem) throw new CliError(ExitCode.InvalidValues, `Vault value ${path} for ${key} is not valid: ${problem}`);
    if (askVault.has(key)) {
      values[key] = value;
      fromVault.add(key);
    } else if (getValue(doc, key) !== value) refreshed[key] = value;
  }
  const missing: string[] = [];
  let missingDefault = false; // --accept-defaults is only worth suggesting when it would fill something
  for (const a of plan.ask) {
    if (fromVault.has(a.key)) continue;
    if (given[a.key] !== undefined) values[a.key] = given[a.key] as string;
    else if (opts['accept-defaults'] && a.default !== undefined) values[a.key] = a.default;
    else if (prompter) values[a.key] = await ask(prompter, a.key, a.spec, a.default, a.message);
    else {
      missing.push(a.key);
      if (a.default !== undefined) missingDefault = true;
    }
  }
  for (const u of plan.updateDefaults) {
    if (given[u.key] !== undefined) values[u.key] = given[u.key] as string;
    else if (opts['accept-defaults']) values[u.key] = u.to;
    else if (prompter && (await prompter.confirm(`${u.key}: the default changed to ${u.to} – update the value?`, true))) values[u.key] = u.to;
  }
  const needsInput = () => {
    const how = missingDefault ? '--answers file.json or --accept-defaults' : '--answers file.json';
    io.stderr(`error: needs input: ${missing.join(', ')} (use --set KEY=VALUE, ${how}, or run in a terminal)\n`);
    // vaultKeys only holds keys that were not given; a reachable vault was asked for them and had nothing
    if (reg) for (const k of missing) if (vaultKeys.has(k)) io.stderr(`  ${k}: vault has no value for ${vaultKeys.get(k)} in environment ${env}\n`);
  };
  if (missing.length && !opts['dry-run']) {
    needsInput();
    return ExitCode.SyncRequired;
  }
  const built = missing.length ? undefined : buildSync(prepared, manifest, values, { ...refreshed, ...given }, settings, io.now(), where);
  const extra = built?.extra ?? [];

  // summary – sensitive values only as SET + one-time HMAC fingerprint
  const fp = await createFingerprinter();
  const show = async (key: string, value: string) => {
    const spec = manifest.vars[key];
    return isSensitive(spec) ? `SET · ${await fp(value)}` : maskUrlPassword(value) || '(empty)';
  };
  const removedText = { comment: 'commented out', remove: 'removed', keep: 'kept' }[plan.removedAction];
  for (const r of plan.renames) out(`${c.green('◇')}  ${r.from} → ${r.to}  value carried over`);
  for (const r of plan.removals) out(`${c.green('◇')}  ${r.key}  ${removedText} (deprecated since ${v(r.since)}${r.reason ? `: ${r.reason}` : ''})`);
  for (const g of plan.generate) {
    out(`${c.green('◇')}  ${g.key}  ${given[g.key] !== undefined ? 'given' : `generated ${g.spec.generate}`} · ${await show(g.key, values[g.key] as string)}`);
  }
  for (const a of plan.ask) {
    if (values[a.key] === undefined) out(`${c.yellow('◻')}  ${a.key}  needs input`);
    else if (fromVault.has(a.key)) out(`${c.green('◇')}  ${a.key}  from vault ${vaultKeys.get(a.key)} · SET · ${await fp(values[a.key] as string)}`);
    else out(`${c.green('◇')}  ${a.key}  ${await show(a.key, values[a.key] as string)}${a.reason === 'invalid' ? ' (was invalid)' : ''}`);
  }
  for (const u of plan.updateDefaults) {
    if (values[u.key] !== undefined) out(`${c.green('◇')}  ${u.key}  ${await show(u.key, values[u.key] as string)} (default updated)`);
  }
  for (const [k, val] of extra) {
    if (k in refreshed) out(`${c.green('◇')}  ${k}  updated from vault ${vaultKeys.get(k)} · SET · ${await fp(val)}`);
    else out(`${c.green('◇')}  ${k}  ${await show(k, val)}`);
  }
  for (const line of plan.invalidLines) out(`${c.yellow('▲')}  line ${line} kept unchanged`);

  if (missing.length) {
    out(`${c.yellow('└')}  Dry run – nothing was written`);
    needsInput();
    return ExitCode.SyncRequired;
  }
  /** After a successful sync the registry learns the state: key + state + HMAC fingerprint, never a value. */
  const report = async (state: EnvDocument, summary?: SyncSummary) => {
    if (opts['no-report']) return;
    try {
      const reg = registryOf(ctx);
      if (!reg) return;
      const n = await reportSnapshot(reg, ctx.config.values.get('project')?.value ?? manifest.project, env, state, manifest, summary);
      out(`${c.green('◇')}  Snapshot sent to ${reg.url} (${env}, ${n} keys, fingerprints only)`);
    } catch (e) {
      io.stderr(`warning: snapshot not sent: ${(e as Error).message}\n`);
    }
  };
  if (!built?.changed) {
    await report(doc);
    out(`${c.green('└')}  Already up to date (${v(manifest.version)}) – nothing to write`);
    return ExitCode.Ok;
  }
  if (opts['dry-run']) {
    out(c.dim('│'));
    out(`${c.green('└')}  Dry run – nothing was written`);
    return ExitCode.Ok;
  }

  if (target.confirm && opts.confirm !== name) {
    if (prompter) {
      await prompter.text(`Profile ${name} requires confirmation – type ${name} to write ${where}`, { validate: (s) => (s === name ? null : `Type ${name} to confirm`) });
    } else if (opts.confirm !== name) {
      throw new CliError(ExitCode.Usage, `Profile ${name} requires confirmation: pass --confirm ${name}`);
    }
  } else if (!target.confirm && prompter && !(await prompter.confirm(`Write changes to ${where}?`, true))) {
    throw new CliError(ExitCode.Unexpected, 'Cancelled – nothing was written');
  }

  const { backupPath, code } = await writeSync(target, prepared, built.text, manifest, settings);
  out(c.dim('│'));
  if (backupPath) out(`${c.green('◇')}  Backup created ${basename(backupPath)}`);
  out(`${c.green('◇')}  Written ${where}`);
  if (code === ExitCode.Ok) {
    // for the audit log: what this sync did – names only, never values
    const from = opts.from ?? readHeader(doc)?.version;
    await report(parseEnv(built.text), {
      ...(from ? { fromVersion: from } : {}),
      generated: plan.generate.filter((g) => given[g.key] === undefined).map((g) => g.key),
      renamed: plan.renames.map((r) => ({ from: r.from, to: r.to })),
      removed: plan.removedAction === 'keep' ? [] : plan.removals.map((r) => r.key),
    });
  }

  out(code === ExitCode.Ok ? `${c.green('└')}  ✓ check OK (exit 0)` : `${c.red('└')}  ✗ check still fails (exit ${code}) – run envguard check`);
  return code;
}

async function ask(prompter: NonNullable<Io['prompter']>, key: string, spec: VarSpec, initial: string | undefined, why: string | undefined): Promise<string> {
  const title = `${key}${spec.label ? ` – ${spec.label}` : ''}${why ? ` (${why})` : ''}`;
  if (spec.kind === 'select') {
    return prompter.select(title, (spec.options ?? []).map((o) => ({ value: o, ...(o === initial ? { hint: 'default' } : {}) })), initial);
  }
  const placeholder = spec.placeholder ?? spec.hint ?? (spec.pattern ? `must match ${spec.pattern}` : undefined);
  return prompter.text(title, {
    ...(initial !== undefined && !isSensitive(spec) ? { initial } : {}),
    ...(placeholder ? { placeholder } : {}),
    secret: isSensitive(spec),
    validate: (s) => validateValue(spec, s),
  });
}
