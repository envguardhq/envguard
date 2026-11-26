/** Manifest vs. .env: what `check` reports. Items never carry values. */
import { readHeader } from '../dotenv/edit.js';
import type { EnvDocument, EnvNode } from '../dotenv/parse.js';
import type { Kind, Manifest } from '../schema/types.js';
import { resolveSpec, validateValue } from '../schema/validate.js';
import { migrationsBetween, traceMigrations } from './migrations.js';

export type CheckStatus = 'ok' | 'missing' | 'invalid' | 'rename' | 'deprecated' | 'optional' | 'default' | 'extra';

export interface CheckItem {
  key: string;
  status: CheckStatus;
  kind?: Kind;
  /** sync can fix it without asking (generated secret, rename) */
  autoFix?: boolean;
  hasDefault?: boolean;
  /** rename: the old name present in the file */
  from?: string;
  /** line in the .env file */
  line?: number;
  /** invalid: why (never the value) */
  message?: string;
  since?: string;
  reason?: string;
}

export interface CheckOptions {
  /** environment name for `env` overrides (profile name or --env) */
  env?: string;
  /** starting version; defaults to the `# envguard: version=…` header */
  fromVersion?: string;
  /** `.envguardrc` defaults = write | skip (default write) */
  defaults?: 'write' | 'skip';
}

export interface CheckResult {
  fromVersion?: string;
  toVersion: string;
  items: CheckItem[];
  summary: { ok: number; missing: number; invalid: number; renamed: number; deprecated: number; extra: number };
  /** keys sync cannot resolve without a human (or --set/--answers/--accept-defaults) */
  needsInput: string[];
}

type Entry = Extract<EnvNode, { type: 'entry' }>;

/** Last occurrence of every key (dotenv semantics). */
export function entriesOf(doc: EnvDocument): Map<string, Entry> {
  const map = new Map<string, Entry>();
  for (const n of doc.nodes) if (n.type === 'entry') map.set(n.key, n);
  return map;
}

export function checkEnv(manifest: Manifest, doc: EnvDocument, opts: CheckOptions = {}): CheckResult {
  const fromVersion = opts.fromVersion ?? readHeader(doc)?.version;
  const entries = entriesOf(doc);
  const trace = traceMigrations(entries.keys(), migrationsBetween(manifest.migrations, manifest.version, fromVersion));
  const items: CheckItem[] = [];
  const consumed = new Set<string>();

  for (const [key, raw] of Object.entries(manifest.vars)) {
    const spec = resolveSpec(raw, opts.env);
    const entry = entries.get(key);
    const kind = spec.kind;
    if (entry) {
      consumed.add(key);
      const message = validateValue(spec, entry.value);
      if (message) items.push({ key, status: 'invalid', kind, line: entry.line, message, autoFix: false });
      else if (spec.deprecated !== undefined) items.push({ key, status: 'deprecated', kind, line: entry.line, reason: spec.deprecated });
      else items.push({ key, status: 'ok', kind });
      continue;
    }
    const rename = trace.renamed.get(key);
    if (rename && entries.has(rename.from) && !manifest.vars[rename.from]) {
      consumed.add(rename.from);
      items.push({ key, status: 'rename', kind, from: rename.from, autoFix: true });
    } else if (spec.required === false) {
      items.push({ key, status: 'optional', kind });
    } else if (spec.default !== undefined && opts.defaults === 'skip') {
      items.push({ key, status: 'default', kind });
    } else {
      const autoFix = kind === 'secret' && spec.generate !== undefined;
      items.push({ key, status: 'missing', kind, autoFix, ...(spec.default !== undefined ? { hasDefault: true } : {}) });
    }
  }

  for (const [key, entry] of entries) {
    if (consumed.has(key)) continue;
    const step = trace.removed.get(key);
    if (step) items.push({ key, status: 'deprecated', line: entry.line, since: step.since, ...(step.reason ? { reason: step.reason } : {}) });
    else items.push({ key, status: 'extra', line: entry.line });
  }

  const count = (s: CheckStatus) => items.filter((i) => i.status === s).length;
  return {
    ...(fromVersion !== undefined ? { fromVersion } : {}),
    toVersion: manifest.version,
    items,
    summary: { ok: count('ok'), missing: count('missing'), invalid: count('invalid'), renamed: count('rename'), deprecated: count('deprecated'), extra: count('extra') },
    needsInput: items.filter((i) => (i.status === 'missing' || i.status === 'invalid') && !i.autoFix).map((i) => i.key),
  };
}
