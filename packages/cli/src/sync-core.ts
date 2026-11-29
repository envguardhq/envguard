/**
 * The sync steps shared by `envguard sync` and the local UI (POST /api/sync/*):
 * read with safety checks → plan → generated values → new document (no-op detection) → write + check again.
 * Prompting stays with the caller; nothing here prints or returns a value.
 */
import {
  applySync, checkEnv, generateSecret, getValue, parse as parseEnv, planSync, readHeader, serialize, set, UnsafeEditError,
  validateValue, warnings as envWarnings, type CheckResult, type EnvDocument, type GenerateSpec, type Manifest, type SyncPlan,
} from '@envguardhq/core';
import { exitCodeOf } from './commands/check.js';
import type { ReadResult } from './drivers/types.js';
import { ExitCode } from './exit-codes.js';
import { CliError } from './io.js';
import type { Target } from './target.js';

export type Removed = SyncPlan['removedAction'];

export interface SyncSettings {
  env: string;
  defaults: 'write' | 'skip';
  fromVersion?: string | undefined;
  removed?: Removed | undefined;
}

export interface PreparedSync {
  current: ReadResult;
  doc: EnvDocument;
  plan: SyncPlan;
}

/** Reads the target (refusing symlinks over ssh and non-UTF-8 files) and plans the sync. */
export async function prepareSync(target: Target, manifest: Manifest, s: SyncSettings): Promise<PreparedSync> {
  const where = target.driver.describe();
  const current = await target.driver.read();
  if ('symlink' in current && current.symlink) {
    throw new CliError(ExitCode.TargetUnreachable, `${where} is a symlink; the ssh driver cannot replace it safely – set path to the real file`);
  }
  if (current.binary) throw new CliError(ExitCode.Unexpected, `${where} is not valid UTF-8 text; refusing to rewrite it`);
  const doc = parseEnv(current.text);
  const plan = planSync(manifest, doc, {
    env: s.env,
    defaults: s.defaults,
    ...(s.fromVersion ? { fromVersion: s.fromVersion } : {}),
    ...(s.removed ? { removed: s.removed } : {}),
  });
  return { current, doc, plan };
}

/** Values for secrets the schema generates (a given value wins). A spec that contradicts itself is a schema error. */
export function generatedValues(plan: SyncPlan, given: Record<string, string>): Record<string, string> {
  const values: Record<string, string> = {};
  for (const g of plan.generate) {
    values[g.key] = given[g.key] ?? generateSecret(g.spec.generate as GenerateSpec);
    if (given[g.key] === undefined && validateValue(g.spec, values[g.key] as string)) {
      throw new CliError(ExitCode.Usage, `Schema problem: ${g.key} generate ${g.spec.generate} does not satisfy its own pattern/min/max – fix env.schema.yaml or pass --set ${g.key}=…`);
    }
  }
  return values;
}

export interface BuiltSync {
  text: string;
  /** keys from `given` outside the plan whose value really changes */
  extra: [string, string][];
  /** false: nothing to write (already up to date) */
  changed: boolean;
}

/** Applies the plan and extra values; refuses edits that would change how existing lines are read. */
export function buildSync(
  prepared: PreparedSync,
  manifest: Manifest,
  values: Record<string, string>,
  given: Record<string, string>,
  s: SyncSettings,
  now: Date,
  where: string,
): BuiltSync {
  const { doc, plan, current } = prepared;
  const planned = new Set([...plan.generate, ...plan.ask, ...plan.updateDefaults].map((i) => i.key));
  let next = doc;
  let extra: [string, string][] = [];
  try {
    next = applySync(doc, plan, values, { version: manifest.version, date: now.toISOString().slice(0, 10), synced: `${now.toISOString().slice(0, 16)}Z` });
    // --set/--answers for keys sync would not touch: only real changes count (no rewrite, no extra backup)
    extra = Object.entries(given).filter(([k, val]) => !planned.has(k) && getValue(next, k) !== val);
    for (const [k, val] of extra) {
      const def = manifest.vars[k]?.default;
      next = set(next, k, val, { markDefault: def !== undefined && String(def) === val && s.defaults === 'write' });
    }
  } catch (e) {
    if (e instanceof UnsafeEditError) {
      // report the line in the file as it is now, not in the edited copy
      const line = envWarnings(doc).find((w) => w.code === 'invalid-line')?.line;
      throw new CliError(ExitCode.Unexpected, `Refusing to write ${where}: the change would alter how existing lines are read${line ? ` (check the unterminated quote on line ${line})` : ''}`);
    }
    throw e;
  }
  const text = serialize(next);
  const actions = plan.renames.length + (plan.removedAction === 'keep' ? 0 : plan.removals.length) + Object.keys(values).length + extra.length;
  return { text, extra, changed: text !== current.text && (actions > 0 || readHeader(doc)?.version !== manifest.version) };
}

/** One atomic write (lock, etag, backup) and a fresh check of the result. */
export async function writeSync(target: Target, prepared: PreparedSync, text: string, manifest: Manifest, s: SyncSettings): Promise<{ backupPath?: string; check: CheckResult; code: ExitCode }> {
  const { backupPath } = await target.driver.write(text, { ifEtag: prepared.current.etag, backup: true });
  const check = checkEnv(manifest, parseEnv((await target.driver.read()).text), { env: s.env, defaults: s.defaults });
  return { ...(backupPath ? { backupPath } : {}), check, code: exitCodeOf(check, false) };
}
