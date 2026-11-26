/**
 * What a change means for the operator – shared by CLI output and the web UI:
 * auto (sync handles it), decision (someone must choose or type a value),
 * external (a key that comes from outside, e.g. the vault), none (nothing to do).
 */
import type { Manifest, VarSpec } from '../schema/types.js';
import { resolveSpec } from '../schema/validate.js';
import { diffManifests } from './manifest.js';
import type { CheckItem } from './env.js';
import type { ManifestChange } from './manifest.js';

export type ChangeAction = 'auto' | 'decision' | 'external' | 'none';

function forMissing(spec: VarSpec | undefined): ChangeAction {
  if (spec?.source !== undefined) return 'external';
  if (spec?.kind === 'secret' && spec.generate !== undefined) return 'auto';
  return 'decision';
}

/**
 * Release Diff row. Pass specs already resolved for the target environment (resolveSpec),
 * so a variable that is required only in production counts as a decision there.
 * `spec` = newer manifest, `before` = older one.
 */
export function changeAction(change: ManifestChange, spec?: VarSpec, before?: VarSpec): ChangeAction {
  if (change.type === 'renamed' || change.type === 'removed') return 'auto';
  if (change.type === 'changed') {
    const nowRequired = spec?.required !== false && spec?.default === undefined;
    const wasOptional = before?.required === false || before?.default !== undefined;
    return nowRequired && wasOptional ? forMissing(spec) : 'none';
  }
  return spec?.required === false ? 'none' : forMissing(spec);
}

/** check item → action (only missing/invalid/rename/deprecated need one). */
export function checkAction(item: CheckItem, spec?: VarSpec): ChangeAction {
  if (item.status === 'rename' || item.status === 'deprecated') return 'auto';
  if (item.status === 'invalid') return 'decision';
  if (item.status === 'missing') return forMissing(spec);
  return 'none';
}

/** Release Diff with an action per row and counts – what both `envguard ui` and the team web show. */
export function annotateDiff(from: Manifest, to: Manifest, env?: string) {
  const resolved = (m: Manifest, key: string) => (m.vars[key] ? resolveSpec(m.vars[key], env) : undefined);
  const diff = diffManifests(from, to);
  const changes = diff.changes.map((ch) => {
    const spec = ch.type === 'removed' ? from.vars[ch.key] : to.vars[ch.key];
    const before = resolved(from, ch.type === 'renamed' ? (ch.from as string) : ch.key);
    return { ...ch, action: changeAction(ch, resolved(to, ch.key), before), spec: spec ?? null };
  });
  const count = (a: ChangeAction) => changes.filter((c) => c.action === a).length;
  return { ...diff, changes, actions: { auto: count('auto'), decision: count('decision'), external: count('external'), none: count('none') } };
}
