/**
 * What a change means for the operator – shared by CLI output and the web UI:
 * auto (sync handles it), decision (someone must choose or type a value),
 * external (a key that comes from outside, e.g. the vault), none (nothing to do).
 */
import type { VarSpec } from '../schema/types.js';
import type { CheckItem } from './env.js';
import type { ManifestChange } from './manifest.js';

export type ChangeAction = 'auto' | 'decision' | 'external' | 'none';

function forMissing(spec: VarSpec | undefined): ChangeAction {
  if (spec?.source !== undefined) return 'external';
  if (spec?.kind === 'secret' && spec.generate !== undefined) return 'auto';
  return 'decision';
}

/** Release Diff row (`spec` = the variable in the newer manifest). */
export function changeAction(change: ManifestChange, spec?: VarSpec): ChangeAction {
  if (change.type === 'renamed' || change.type === 'removed') return 'auto';
  if (change.type === 'changed') return 'none';
  return spec?.required === false ? 'none' : forMissing(spec);
}

/** check item → action (only missing/invalid/rename/deprecated need one). */
export function checkAction(item: CheckItem, spec?: VarSpec): ChangeAction {
  if (item.status === 'rename' || item.status === 'deprecated') return 'auto';
  if (item.status === 'invalid') return 'decision';
  if (item.status === 'missing') return forMissing(spec);
  return 'none';
}
