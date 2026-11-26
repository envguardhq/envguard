/**
 * Value comparison of two .env files (local vs. profile, profile vs. profile).
 * Sensitive values never leave as text: only a state and an HMAC fingerprint.
 * Sensitive = kind secret, a vault source, or a key the manifest does not know.
 */
import type { EnvDocument } from '../dotenv/parse.js';
import type { Kind, Manifest, VarSpec } from '../schema/types.js';
import type { Fingerprinter } from '../secrets/fingerprint.js';
import { entriesOf } from './env.js';

export interface SideValue {
  state: 'set' | 'empty' | 'missing';
  /** non-sensitive values only */
  value?: string;
  /** sensitive values only */
  fingerprint?: string;
}

export interface CompareItem {
  key: string;
  kind?: Kind;
  sensitive: boolean;
  same: boolean;
  left: SideValue;
  right: SideValue;
}

/** `scheme://user:password@host` → `scheme://user:•••@host` (as in the Inspector design). */
export function maskUrlPassword(value: string): string {
  return value.replace(/^([a-z][a-z0-9+.-]*:\/\/[^:/@\s]*:)[^@/\s]+@/i, '$1•••@');
}

export function isSensitive(spec: VarSpec | undefined): boolean {
  return !spec || spec.kind === 'secret' || spec.source !== undefined;
}

export async function compareEnvs(
  left: EnvDocument,
  right: EnvDocument,
  opts: { manifest?: Manifest; fingerprint: Fingerprinter },
): Promise<CompareItem[]> {
  const a = entriesOf(left);
  const b = entriesOf(right);
  const keys = [...new Set([...Object.keys(opts.manifest?.vars ?? {}), ...a.keys(), ...b.keys()])];

  const side = async (value: string | undefined, sensitive: boolean): Promise<SideValue> => {
    if (value === undefined) return { state: 'missing' };
    if (value === '') return sensitive ? { state: 'empty' } : { state: 'empty', value: '' };
    return sensitive ? { state: 'set', fingerprint: await opts.fingerprint(value) } : { state: 'set', value: maskUrlPassword(value) };
  };

  return Promise.all(
    keys.map(async (key) => {
      const spec = opts.manifest?.vars[key];
      const sensitive = isSensitive(spec);
      const va = a.get(key)?.value;
      const vb = b.get(key)?.value;
      return {
        key,
        ...(spec ? { kind: spec.kind } : {}),
        sensitive,
        same: va === vb,
        left: await side(va, sensitive),
        right: await side(vb, sensitive),
      };
    }),
  );
}
