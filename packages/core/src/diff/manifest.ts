/** Release Diff: manifest vs. manifest. Works on schemas only – no values involved. */
import { canonicalJson } from '../schema/manifest.js';
import { compareVersions } from '../semver.js';
import type { Kind, Manifest, VarSpec } from '../schema/types.js';
import { migrationsBetween, traceMigrations } from './migrations.js';

export interface FieldChange {
  field: string;
  before: unknown;
  after: unknown;
}

export interface ManifestChange {
  key: string;
  type: 'added' | 'changed' | 'renamed' | 'removed';
  kind: Kind;
  /** renamed: the old name */
  from?: string;
  /** renamed/removed: version of the migration step */
  since?: string;
  /** removed via migration */
  reason?: string;
  /** changed (or renamed + changed): spec fields that differ */
  fields?: FieldChange[];
}

export interface ReleaseDiff {
  project: string;
  fromVersion: string;
  toVersion: string;
  changes: ManifestChange[];
  summary: { added: number; changed: number; renamed: number; removed: number; unchanged: number };
}

const ORDER = { added: 0, changed: 1, renamed: 2, removed: 3 } as const;

function fieldChanges(a: VarSpec, b: VarSpec): FieldChange[] {
  const fields = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  const av = a as unknown as Record<string, unknown>;
  const bv = b as unknown as Record<string, unknown>;
  return fields
    .filter((f) => canonicalJson(av[f]) !== canonicalJson(bv[f]))
    .map((f) => ({ field: f, before: av[f], after: bv[f] }));
}

/** `from` is newer than `to`. UIs map `code`; the message names no CLI flags (the CLI adds its own hint). */
export class DiffBackwardsError extends Error {
  readonly code = 'diff_backwards';
  constructor(readonly from: string, readonly to: string) {
    super(`Cannot diff backwards: ${from} is newer than ${to}`);
    this.name = 'DiffBackwardsError';
  }
}

export function diffManifests(from: Manifest, to: Manifest): ReleaseDiff {
  if (compareVersions(from.version, to.version) > 0) throw new DiffBackwardsError(from.version, to.version);
  const steps = migrationsBetween(to.migrations, to.version, from.version);
  const trace = traceMigrations(Object.keys(from.vars), steps);
  const changes: ManifestChange[] = [];
  const consumed = new Set<string>();
  let unchanged = 0;

  for (const [key, spec] of Object.entries(to.vars)) {
    const old = from.vars[key];
    const rename = trace.renamed.get(key);
    if (old) {
      const fields = fieldChanges(old, spec);
      if (fields.length) changes.push({ key, type: 'changed', kind: spec.kind, fields });
      else unchanged++;
      consumed.add(key);
    } else if (rename && from.vars[rename.from]) {
      const fields = fieldChanges(from.vars[rename.from] as VarSpec, spec);
      changes.push({ key, type: 'renamed', kind: spec.kind, from: rename.from, since: rename.since, ...(fields.length ? { fields } : {}) });
      consumed.add(rename.from);
    } else {
      changes.push({ key, type: 'added', kind: spec.kind });
    }
  }
  for (const [key, spec] of Object.entries(from.vars)) {
    if (consumed.has(key)) continue;
    const step = trace.removed.get(key);
    changes.push({ key, type: 'removed', kind: spec.kind, ...(step ? { since: step.since, ...(step.reason ? { reason: step.reason } : {}) } : {}) });
  }

  changes.sort((a, b) => ORDER[a.type] - ORDER[b.type] || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const count = (t: ManifestChange['type']) => changes.filter((c) => c.type === t).length;
  return {
    project: to.project,
    fromVersion: from.version,
    toVersion: to.version,
    changes,
    summary: { added: count('added'), changed: count('changed'), renamed: count('renamed'), removed: count('removed'), unchanged },
  };
}
