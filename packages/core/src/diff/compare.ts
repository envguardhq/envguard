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

/** A user name shown as is; anything longer or digit-heavy may be a token (`https://glpat-…@gitlab.com`) and is masked. */
const PLAIN_USER = /^(?:[A-Za-z_][A-Za-z0-9_.-]{0,15})?$/;
const isPlainUser = (u: string) => PLAIN_USER.test(u) && (u.match(/\d/g) ?? []).length <= 4;
/** Query/fragment/`;` parameters whose value is a credential (case-insensitive). */
const SECRET_PARAM = /^(?:pass|pwd|auth|sig|sas|code)$|(?:password|passwd|secret|token|key|signature|credential)$/i;

/**
 * Masks credentials in URL-like values for display (as in the Inspector design):
 * `scheme://user:password@host` → `scheme://user:•••@host`, `?password=x` → `?password=•••`.
 * Also `jdbc:mysql://…` and several URLs in one value. A password may contain raw `#`, `?`, `/` or `@`;
 * when in doubt the last plausible `@` wins – hiding part of a host is better than showing a password.
 * A user without password stays visible only if it looks like a name.
 */
export function maskUrlPassword(value: string): string {
  // every `scheme://` starts its own piece (`a://…,b://…`, `?next=https://u:p@…`); `jdbc:mysql://` stays one
  return value.split(/(?<![a-z0-9+.:-])(?=(?:[a-z][a-z0-9+.-]*:)+\/\/)/i).map(maskOne).join('');
}

function maskOne(piece: string): string {
  const m = /^((?:[a-z][a-z0-9+.-]*:)+\/\/)(.*)$/is.exec(piece);
  if (!m) return piece;
  const scheme = m[1] as string;
  let rest = m[2] as string;
  let userinfo = '';
  const at = rest.indexOf('@');
  // `user:…@` where the part after the colon is not a port: the password may then contain / ? #
  const colon = /^[^/?#@:]*:/.exec(rest)?.[0].length ?? 0;
  const passwordForm = colon > 0 && !/^\d*(?:\/|$)/.test(rest.slice(colon));
  if (at !== -1 && (passwordForm || !/[/?#]/.test(rest.slice(0, at)))) {
    const slash = rest.indexOf('/', at);
    const end = rest.lastIndexOf('@', slash === -1 ? rest.length : slash);
    const info = rest.slice(0, end);
    const sep = info.indexOf(':');
    const user = sep === -1 ? info : info.slice(0, sep);
    userinfo = !isPlainUser(user) ? '•••@' : sep === -1 ? `${user}@` : `${user}:•••@`;
    rest = rest.slice(end + 1);
  }
  // credential parameters: after ? & # the value runs to the next &, after ; to the next ; or &
  const param = /([?&;#])([^=&;#?/]+)=/g;
  for (let p; (p = param.exec(rest)); ) {
    if (!SECRET_PARAM.test(p[2] as string)) continue;
    const from = param.lastIndex;
    const stop = rest.slice(from).search(p[1] === ';' ? /[;&]/ : /&/);
    const to = stop === -1 ? rest.length : from + stop;
    if (to === from) continue;
    rest = `${rest.slice(0, from)}•••${rest.slice(to)}`;
    param.lastIndex = from + 3;
  }
  return scheme + userinfo + rest;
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
      const vars = opts.manifest?.vars;
      const spec = vars && Object.hasOwn(vars, key) ? vars[key] : undefined;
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
