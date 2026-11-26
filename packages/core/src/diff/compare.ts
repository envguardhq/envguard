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

/**
 * `scheme://user:password@host` → `scheme://user:•••@host` (as in the Inspector design).
 * The credentials end at the last `@` before `?`/`#` – hiding part of a host is better than showing a password.
 * A user part without password stays visible if it looks like a plain user name; anything longer
 * (e.g. a token: `https://ghp_…@github.com`) is masked as a whole.
 */
export function maskUrlPassword(value: string): string {
  const m = /^([a-z][a-z0-9+.-]*:\/\/)([^?#]*)(.*)$/is.exec(value);
  if (!m) return value;
  const [, scheme, region = '', tail = ''] = m;
  const at = region.lastIndexOf('@');
  if (at === -1) return value;
  const userinfo = region.slice(0, at);
  const rest = region.slice(at);
  const colon = userinfo.indexOf(':');
  if (colon !== -1) return `${scheme}${userinfo.slice(0, colon)}:•••${rest}${tail}`;
  if (userinfo.includes('/') || /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/.test(userinfo)) return value;
  return `${scheme}•••${rest}${tail}`;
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
