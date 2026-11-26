/** Secret generator on Web Crypto (works in Node and browsers). */
import type { GenerateSpec } from '../schema/types.js';

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const SPEC = /^(hex|base64|base64url|alnum):([1-9][0-9]*)$/;

function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  // getRandomValues is limited to 65536 bytes per call
  for (let i = 0; i < n; i += 65536) globalThis.crypto.getRandomValues(out.subarray(i, Math.min(n, i + 65536)));
  return out;
}

function base64(bytes: Uint8Array): string {
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

/** N characters from ALNUM via rejection sampling (bytes ≥ 248 are dropped, so every character is equally likely). */
function alnum(n: number): string {
  const limit = 256 - (256 % ALNUM.length);
  let out = '';
  while (out.length < n) {
    for (const b of randomBytes(n * 2)) {
      if (b < limit) out += ALNUM[b % ALNUM.length];
      if (out.length === n) break;
    }
  }
  return out;
}

/**
 * `hex:N`, `base64:N`, `base64url:N` – N random bytes in that encoding;
 * `alnum:N` – N characters [A-Za-z0-9]; `uuid` – random UUID v4.
 */
export function generateSecret(spec: GenerateSpec): string {
  if (spec === 'uuid') return globalThis.crypto.randomUUID();
  const m = SPEC.exec(spec);
  if (!m) throw new Error(`Unknown generate spec: ${spec}`);
  const n = Number(m[2]);
  switch (m[1]) {
    case 'hex':
      return [...randomBytes(n)].map((b) => b.toString(16).padStart(2, '0')).join('');
    case 'base64':
      return base64(randomBytes(n));
    case 'base64url':
      return base64(randomBytes(n)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    default:
      return alnum(n);
  }
}
