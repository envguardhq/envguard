/** Applies manifest migrations (rename, remove) to a .env document in semver order. */
import { commentOut, readHeader, remove, renameKey } from '../dotenv/edit.js';
import type { EnvDocument } from '../dotenv/parse.js';
import type { Manifest, Migration } from '../schema/types.js';
import { entriesOf } from './env.js';
import { migrationsBetween } from './migrations.js';

export type AppliedMigration =
  | { type: 'rename'; from: string; to: string; since: string }
  | { type: 'remove'; key: string; since: string; action: 'comment' | 'remove' };

export interface ApplyOptions {
  fromVersion?: string;
  /** what to do with removed variables: comment out (default), delete, or leave them */
  removed?: 'comment' | 'remove' | 'keep';
}

export function applyMigrations(manifest: Manifest, doc: EnvDocument, opts: ApplyOptions = {}): { doc: EnvDocument; applied: AppliedMigration[] } {
  const fromVersion = opts.fromVersion ?? readHeader(doc)?.version;
  return applySteps(doc, migrationsBetween(manifest.migrations, manifest.version, fromVersion), opts.removed ?? 'comment');
}

/** Applies already selected and ordered migration steps. */
export function applySteps(doc: EnvDocument, steps: Migration[], action: NonNullable<ApplyOptions['removed']>): { doc: EnvDocument; applied: AppliedMigration[] } {
  const applied: AppliedMigration[] = [];
  let out = doc;
  for (const step of steps) {
    const keys = entriesOf(out);
    if ('rename' in step) {
      if (!keys.has(step.rename) || keys.has(step.to)) continue;
      out = renameKey(out, step.rename, step.to);
      applied.push({ type: 'rename', from: step.rename, to: step.to, since: step.since });
    } else {
      if (!keys.has(step.remove) || action === 'keep') continue;
      const note = `deprecated since ${step.since}${step.reason ? `: ${step.reason}` : ''}`;
      out = action === 'remove' ? remove(out, step.remove) : commentOut(out, step.remove, note);
      applied.push({ type: 'remove', key: step.remove, since: step.since, action });
    }
  }
  return { doc: out, applied };
}
