/**
 * envguard sync (docs/ANALYSIS.md → Príkaz sync – poradie krokov):
 * read → plan (renames, generated secrets, questions, default updates) → answers from --set/--answers/
 * --accept-defaults or interactive prompts → summary with secrets masked → confirmation → one atomic
 * write(ifEtag) with backup → check again. The lock is only held during the write, never during questions.
 */
import { basename, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import pc from 'picocolors';
import {
  applySync, checkEnv, createFingerprinter, generateSecret, getValue, isSensitive, maskUrlPassword, parse as parseEnv, planSync,
  readHeader, resolveSpec, serialize, set, UnsafeEditError, validateValue, warnings as envWarnings,
  type GenerateSpec, type Manifest, type SyncPlan, type VarSpec,
} from '@envguard/core';
import { parse } from '../args.js';
import { context } from '../context.js';
import { ExitCode } from '../exit-codes.js';
import { CliError, type Io } from '../io.js';
import { loadManifest, openTarget, profileName } from '../target.js';
import { CHECK_OPTIONS, exitCodeOf } from './check.js';

export const help = 'Bring a target .env up to date (interactive or --answers)';

type Removed = SyncPlan['removedAction'];
const v = (version: string) => (version.startsWith('v') ? version : `v${version}`);

/** --answers file.json and --set KEY=VALUE (later wins). Unknown keys and invalid values stop before anything happens. */
function givenAnswers(cwd: string, manifest: Manifest, env: string, answers?: string, sets: string[] = []): Record<string, string> {
  const given: Record<string, string> = {};
  if (answers) {
    let data: unknown;
    try {
      data = JSON.parse(readFileSync(resolve(cwd, answers), 'utf8'));
    } catch (e) {
      throw new CliError(ExitCode.Usage, `Cannot read --answers ${answers}: ${(e as NodeJS.ErrnoException).code ?? 'not valid JSON'}`);
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new CliError(ExitCode.Usage, '--answers must be a JSON object { "KEY": "value" }');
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
  });
  if (opts.defaults !== undefined && opts.defaults !== 'write' && opts.defaults !== 'skip') throw new CliError(ExitCode.Usage, '--defaults must be write or skip');
  if (opts.removed !== undefined && !['comment', 'remove', 'keep'].includes(opts.removed)) throw new CliError(ExitCode.Usage, '--removed must be comment, remove or keep');

  const c = pc.createColors(io.isTTY && !io.env.NO_COLOR);
  const ctx = context(io, { profile: opts.profile, registry: opts.registry });
  const name = profileName(ctx);
  const target = openTarget(ctx, name);
  const manifest = loadManifest(ctx, opts.manifest, opts.to);
  const env = opts.env ?? target.env;
  const defaults = (opts.defaults as 'write' | 'skip' | undefined) ?? target.defaults;
  const prompter = io.isTTY && !opts['non-interactive'] ? io.prompter : undefined;
  const given = givenAnswers(io.cwd, manifest, env, opts.answers, opts.set);
  const where = target.driver.describe();

  const current = await target.driver.read();
  if ('symlink' in current && current.symlink) throw new CliError(ExitCode.TargetUnreachable, `${where} is a symlink; the ssh driver cannot replace it safely – set path to the real file`);
  if (current.binary) throw new CliError(ExitCode.Unexpected, `${where} is not valid UTF-8 text; refusing to rewrite it`);
  const doc = parseEnv(current.text);
  const plan = planSync(manifest, doc, { env, defaults, ...(opts.from ? { fromVersion: opts.from } : {}), ...(opts.removed ? { removed: opts.removed as Removed } : {}) });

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

  const values: Record<string, string> = {};
  for (const g of plan.generate) {
    values[g.key] = given[g.key] ?? generateSecret(g.spec.generate as GenerateSpec);
    if (given[g.key] === undefined && validateValue(g.spec, values[g.key] as string)) {
      throw new CliError(ExitCode.Usage, `Schema problem: ${g.key} generate ${g.spec.generate} does not satisfy its own pattern/min/max – fix env.schema.yaml or pass --set ${g.key}=…`);
    }
  }
  const missing: string[] = [];
  for (const a of plan.ask) {
    if (given[a.key] !== undefined) values[a.key] = given[a.key] as string;
    else if (opts['accept-defaults'] && a.default !== undefined) values[a.key] = a.default;
    else if (prompter) values[a.key] = await ask(prompter, a.key, a.spec, a.default, a.message);
    else missing.push(a.key);
  }
  for (const u of plan.updateDefaults) {
    if (given[u.key] !== undefined) values[u.key] = given[u.key] as string;
    else if (opts['accept-defaults']) values[u.key] = u.to;
    else if (prompter && (await prompter.confirm(`${u.key}: the default changed to ${u.to} – update the value?`, true))) values[u.key] = u.to;
  }
  const needsInput = () =>
    io.stderr(`error: needs input: ${missing.join(', ')} (use --set KEY=VALUE, --answers file.json or --accept-defaults, or run in a terminal)\n`);
  if (missing.length && !opts['dry-run']) {
    needsInput();
    return ExitCode.SyncRequired;
  }
  const planned = new Set([...plan.generate, ...plan.ask, ...plan.updateDefaults].map((i) => i.key));

  let next = doc;
  let extra: [string, string][] = [];
  try {
    if (!missing.length) {
      next = applySync(doc, plan, values, { version: manifest.version, date: io.now().toISOString().slice(0, 10), synced: `${io.now().toISOString().slice(0, 16)}Z` });
      // --set/--answers for keys sync would not touch: only real changes count (no rewrite, no extra backup)
      extra = Object.entries(given).filter(([k, val]) => !planned.has(k) && getValue(next, k) !== val);
      for (const [k, val] of extra) {
        const def = manifest.vars[k]?.default;
        next = set(next, k, val, { markDefault: def !== undefined && String(def) === val && defaults === 'write' });
      }
    }
  } catch (e) {
    if (e instanceof UnsafeEditError) {
      // report the line in the file as it is now, not in the edited copy
      const line = envWarnings(doc).find((w) => w.code === 'invalid-line')?.line;
      throw new CliError(ExitCode.Unexpected, `Refusing to write ${where}: the change would alter how existing lines are read${line ? ` (check the unterminated quote on line ${line})` : ''}`);
    }
    throw e;
  }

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
    else out(`${c.green('◇')}  ${a.key}  ${await show(a.key, values[a.key] as string)}${a.reason === 'invalid' ? ' (was invalid)' : ''}`);
  }
  for (const u of plan.updateDefaults) {
    if (values[u.key] !== undefined) out(`${c.green('◇')}  ${u.key}  ${await show(u.key, values[u.key] as string)} (default updated)`);
  }
  for (const [k, val] of extra) out(`${c.green('◇')}  ${k}  ${await show(k, val)}`);
  for (const line of plan.invalidLines) out(`${c.yellow('▲')}  line ${line} kept unchanged`);

  if (missing.length) {
    out(`${c.yellow('└')}  Dry run – nothing was written`);
    needsInput();
    return ExitCode.SyncRequired;
  }
  const text = serialize(next);
  const actions = plan.renames.length + (plan.removedAction === 'keep' ? 0 : plan.removals.length) + Object.keys(values).length + extra.length;
  const changed = text !== current.text && (actions > 0 || readHeader(doc)?.version !== manifest.version);
  if (!changed) {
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

  const { backupPath } = await target.driver.write(text, { ifEtag: current.etag, backup: true });
  out(c.dim('│'));
  if (backupPath) out(`${c.green('◇')}  Backup created ${basename(backupPath)}`);
  out(`${c.green('◇')}  Written ${where}`);

  const after = checkEnv(manifest, parseEnv((await target.driver.read()).text), { env, defaults });
  const code = exitCodeOf(after, false);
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
