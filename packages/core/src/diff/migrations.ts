import { compareVersions } from '../semver.js';
import type { Migration } from '../schema/types.js';

/**
 * Migrations that apply when moving from `from` to `to`, in semver order.
 * Without `from` (unknown starting version) every step up to `to` applies.
 */
export function migrationsBetween(migrations: Migration[], to: string, from?: string): Migration[] {
  return migrations
    .filter((m) => compareVersions(m.since, to) <= 0 && (from === undefined || compareVersions(m.since, from) > 0))
    .sort((a, b) => compareVersions(a.since, b.since));
}

export interface RenameTrace {
  /** final name → { original name, version of the last rename step } */
  renamed: Map<string, { from: string; since: string }>;
  /** original name → remove step that dropped it */
  removed: Map<string, Extract<Migration, { remove: string }>>;
}

/** Follows rename chains (A→B→C) and removals for a set of starting keys. */
export function traceMigrations(keys: Iterable<string>, steps: Migration[]): RenameTrace {
  const current = new Map<string, string>(); // current name → original name
  for (const k of keys) current.set(k, k);
  const since = new Map<string, string>();
  const removed: RenameTrace['removed'] = new Map();
  for (const step of steps) {
    if ('rename' in step) {
      const origin = current.get(step.rename);
      if (origin === undefined || current.has(step.to)) continue;
      current.delete(step.rename);
      current.set(step.to, origin);
      since.set(step.to, step.since);
    } else {
      const origin = current.get(step.remove);
      if (origin === undefined) continue;
      current.delete(step.remove);
      removed.set(origin, step);
    }
  }
  const renamed: RenameTrace['renamed'] = new Map();
  for (const [name, origin] of current) {
    if (name !== origin) renamed.set(name, { from: origin, since: since.get(name) as string });
  }
  return { renamed, removed };
}
