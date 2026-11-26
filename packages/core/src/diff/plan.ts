/**
 * Sync plan: what `sync` will do to a .env file (docs/ANALYSIS.md → Príkaz sync – poradie krokov).
 * planSync() only reads; applySync() turns a plan + answers into the new document.
 * Neither ever puts a value into a plan, message or error.
 */
import { appendBlock, isDefaultMarked, readHeader, set, writeHeader } from '../dotenv/edit.js';
import { warnings, type EnvDocument } from '../dotenv/parse.js';
import type { Manifest, Migration, VarSpec } from '../schema/types.js';
import { resolveSpec, validateValue } from '../schema/validate.js';
import { applySteps, type ApplyOptions } from './apply.js';
import { checkEnv, entriesOf, type CheckOptions } from './env.js';
import { migrationsBetween } from './migrations.js';

export interface PlanItem {
  key: string;
  /** the spec resolved for the target environment */
  spec: VarSpec;
}

export interface AskItem extends PlanItem {
  reason: 'missing' | 'invalid';
  /** schema default as text, offered as the preselected answer */
  default?: string;
  /** invalid: why the current value was rejected */
  message?: string;
}

export interface SyncPlan {
  fromVersion?: string;
  toVersion: string;
  /** pending migration steps, in order */
  migrations: Migration[];
  removedAction: NonNullable<ApplyOptions['removed']>;
  renames: { from: string; to: string; since: string }[];
  removals: { key: string; since: string; reason?: string }[];
  generate: PlanItem[];
  ask: AskItem[];
  /** values still equal to an older default (marked `# envguard:default`) whose default changed */
  updateDefaults: { key: string; to: string }[];
  /** lines sync keeps untouched but warns about */
  invalidLines: number[];
  needsInput: string[];
}

export function planSync(manifest: Manifest, doc: EnvDocument, opts: CheckOptions & ApplyOptions = {}): SyncPlan {
  const fromVersion = opts.fromVersion ?? readHeader(doc)?.version;
  const steps = migrationsBetween(manifest.migrations, manifest.version, fromVersion);
  const removedAction = opts.removed ?? 'comment';
  const { doc: migrated, applied } = applySteps(doc, steps, 'comment');
  const check = checkEnv(manifest, migrated, { ...opts, fromVersion: manifest.version });
  const spec = (key: string) => resolveSpec(manifest.vars[key] as VarSpec, opts.env);
  const entries = entriesOf(migrated);

  const plan: SyncPlan = {
    ...(fromVersion !== undefined ? { fromVersion } : {}),
    toVersion: manifest.version,
    migrations: steps,
    removedAction,
    renames: applied.flatMap((a) => (a.type === 'rename' ? [{ from: a.from, to: a.to, since: a.since }] : [])),
    removals: applied.flatMap((a) => {
      if (a.type !== 'remove') return [];
      const step = steps.find((s) => 'remove' in s && s.remove === a.key) as Extract<Migration, { remove: string }>;
      return [{ key: a.key, since: a.since, ...(step.reason ? { reason: step.reason } : {}) }];
    }),
    generate: [],
    ask: [],
    updateDefaults: [],
    invalidLines: warnings(doc).filter((w) => w.code === 'invalid-line').map((w) => w.line),
    needsInput: check.needsInput,
  };

  for (const item of check.items) {
    if (item.status !== 'missing' && item.status !== 'invalid' && item.status !== 'ok') continue;
    const s = spec(item.key);
    const def = s.default !== undefined ? { default: String(s.default) } : {};
    if (item.status === 'missing' && item.autoFix) plan.generate.push({ key: item.key, spec: s });
    else if (item.status === 'missing') plan.ask.push({ key: item.key, spec: s, reason: 'missing', ...def });
    else if (item.status === 'invalid') plan.ask.push({ key: item.key, spec: s, reason: 'invalid', ...def, ...(item.message ? { message: item.message } : {}) });
    else if (s.default !== undefined && s.kind !== 'secret' && isDefaultMarked(migrated, item.key) && entries.get(item.key)?.value !== String(s.default)) {
      plan.updateDefaults.push({ key: item.key, to: String(s.default) });
    }
  }
  return plan;
}

export interface SyncMeta {
  version: string;
  /** YYYY-MM-DD for the added block */
  date: string;
  /** timestamp for the header */
  synced: string;
}

/**
 * Applies the plan. `values` holds the answers: every generate/ask key is required;
 * an updateDefaults key is applied only when present. Throws (without values) on a missing or invalid answer.
 */
export function applySync(doc: EnvDocument, plan: SyncPlan, values: Record<string, string>, meta: SyncMeta): EnvDocument {
  for (const item of [...plan.generate, ...plan.ask]) {
    const value = values[item.key];
    if (value === undefined) throw new Error(`Missing value for ${item.key}`);
    const problem = validateValue(item.spec, value);
    if (problem) throw new Error(`Invalid value for ${item.key}: ${problem}`);
  }

  let out = applySteps(doc, plan.migrations, plan.removedAction).doc;
  const isDefault = (item: PlanItem, value: string) => item.spec.default !== undefined && String(item.spec.default) === value;

  const added: { item: PlanItem; value: string }[] = [];
  const generated = new Set(plan.generate.map((g) => g.key));
  for (const item of [...plan.generate, ...plan.ask]) {
    const value = values[item.key] as string;
    if ('reason' in item && item.reason === 'invalid') {
      out = set(out, item.key, value, { markDefault: isDefault(item, value) });
    } else {
      added.push({ item, value });
    }
  }
  for (const u of plan.updateDefaults) {
    if (values[u.key] !== undefined) out = set(out, u.key, values[u.key] as string, { markDefault: values[u.key] === u.to });
  }

  // new variables: generated first, then answered – each in manifest order
  out = appendBlock(out, {
    version: meta.version,
    date: meta.date,
    entries: added.map(({ item, value }) => ({
      key: item.key,
      value,
      ...(item.spec.label ? { comment: item.spec.label } : {}),
      ...(generated.has(item.key) ? { note: 'generated' } : {}),
      markDefault: !generated.has(item.key) && isDefault(item, value),
    })),
  });
  return writeHeader(out, { version: meta.version, synced: meta.synced });
}
