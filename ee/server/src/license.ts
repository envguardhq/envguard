/**
 * Licence key (docs/ANALYSIS.md → Licencia): `EGL1.<base64url payload JSON>.<base64url Ed25519 signature>`.
 * The signature covers the exact bytes `EGL1.<base64url payload>` – never re-serialised JSON. Verified offline with
 * the trusted public keys (no call home). libsodium only (CLAUDE.md). Call after `sodium.ready`.
 */
import sodium from 'libsodium-wrappers';
import type { LicenseInfo } from '@envguardhq/server';

export const PREFIX = 'EGL1';
export const GRACE_DAYS = 30;
const DAY = 86_400_000;

export interface LicensePayload {
  /** Format version; a newer one is refused (upgrade the server). */
  v: 1;
  id: string;
  customer: string;
  edition: 'enterprise';
  issuedAt: string;
  expiresAt: string;
  /** Licensed users; left out = no limit. Over the limit only warns – it never blocks sign-in or deploys. */
  users?: number;
}

const b64 = (bytes: Uint8Array) => sodium.to_base64(bytes, sodium.base64_variants.URLSAFE_NO_PADDING);
const unb64 = (s: string) => sodium.from_base64(s, sodium.base64_variants.URLSAFE_NO_PADDING);
const B64URL = /^[A-Za-z0-9_-]+$/;

export function signLicense(payload: LicensePayload, privateKey: Uint8Array): string {
  const message = `${PREFIX}.${b64(sodium.from_string(JSON.stringify(payload)))}`;
  return `${message}.${b64(sodium.crypto_sign_detached(message, privateKey))}`;
}

const invalid = (problem: NonNullable<LicenseInfo['problem']>): LicenseInfo => ({ state: 'invalid', problem });
const isDate = (s: unknown): s is string => typeof s === 'string' && !Number.isNaN(Date.parse(s));

/** What a licence text means at `now`. Never throws: anything unreadable is `invalid` with a reason code. */
export function licenseInfo(text: string, trustedKeys: readonly string[], now: Date): LicenseInfo {
  const parts = text.trim().split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX || !B64URL.test(parts[1] ?? '') || !B64URL.test(parts[2] ?? '')) return invalid('malformed');
  if (!trustedKeys.length) return invalid('no_trusted_keys');
  const [, body, sig] = parts as [string, string, string];
  let signature: Uint8Array;
  try {
    signature = unb64(sig);
  } catch {
    return invalid('malformed');
  }
  const message = `${PREFIX}.${body}`;
  const trusted = signature.length === sodium.crypto_sign_BYTES && trustedKeys.some((k) => {
    try {
      return sodium.crypto_sign_verify_detached(signature, message, sodium.from_base64(k));
    } catch {
      return false; // a broken entry in the trusted list must not hide a good one
    }
  });
  if (!trusted) return invalid('bad_signature');

  let p: Record<string, unknown>;
  try {
    p = JSON.parse(sodium.to_string(unb64(body))) as Record<string, unknown>;
  } catch {
    return invalid('malformed');
  }
  if (typeof p !== 'object' || p === null) return invalid('malformed');
  if (typeof p.v === 'number' && p.v > 1) return invalid('unsupported_version');
  if (p.v !== 1 || typeof p.id !== 'string' || !p.id || typeof p.customer !== 'string' || !isDate(p.issuedAt) || !isDate(p.expiresAt)) return invalid('malformed');
  if (p.users !== undefined && !(Number.isInteger(p.users) && (p.users as number) > 0)) return invalid('malformed');
  if (p.edition !== 'enterprise') return invalid('wrong_edition');

  const expires = Date.parse(p.expiresAt);
  const graceUntil = expires + GRACE_DAYS * DAY;
  const t = now.getTime();
  return {
    state: t < expires ? 'valid' : t < graceUntil ? 'grace' : 'expired',
    id: p.id,
    customer: p.customer,
    expiresAt: new Date(expires).toISOString(),
    graceUntil: new Date(graceUntil).toISOString(),
    ...(p.users !== undefined ? { users: p.users as number } : {}),
  };
}
