/**
 * Vault cryptography – libsodium only (CLAUDE.md): XChaCha20-Poly1305 (IETF) with associated data, keyed BLAKE2b
 * for the root key check value. Nothing here is home-made crypto; base32 below is only an encoding for the bundle.
 */
import sodium from 'libsodium-wrappers';
import { combine, split } from 'shamir-secret-sharing';

export const ready = sodium.ready;
export const KEY_BYTES = 32;

export function newKey(): Uint8Array {
  return sodium.crypto_aead_xchacha20poly1305_ietf_keygen();
}

export interface Sealed {
  ciphertext: string;
  nonce: string;
}

export function seal(key: Uint8Array, plaintext: Uint8Array | string, aad: string): Sealed {
  const nonce = sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES);
  const c = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(plaintext, aad, null, nonce, key);
  return { ciphertext: sodium.to_base64(c), nonce: sodium.to_base64(nonce) };
}

/** Throws when the key, the associated data or the ciphertext do not match. */
export function open(key: Uint8Array, sealed: Sealed, aad: string): Uint8Array {
  return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, sodium.from_base64(sealed.ciphertext), aad, sodium.from_base64(sealed.nonce), key);
}

/** Associated data: the context a ciphertext belongs to. Moving it to another row makes decryption fail. */
export const aad = {
  projectKey: (org: string, project: string, version: number) => `envguard:v1:project-key:${org}:${project}:${version}`,
  /** A value waiting for four-eyes approval (Enterprise), bound to its request. */
  pending: (org: string, project: string, env: string, path: string, request: string) => `envguard:v1:pending:${org}:${project}:${env}:${path}:${request}`,
  value: (org: string, project: string, env: string, path: string, version: number) => `envguard:v1:value:${org}:${project}:${env}:${path}:${version}`,
};

/** Stored in the DB to verify a recovered root key; reveals nothing about the key (keyed BLAKE2b). */
export function keyCheck(root: Uint8Array): string {
  return sodium.to_hex(sodium.crypto_generichash(32, 'envguard root key check v1', root));
}

export const wipe = (b: Uint8Array) => sodium.memzero(b);

// --- recovery bundle: EGRK1-XXXXX-… (base32 of key + 2-byte checksum, groups of 5) ---------------------------------
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
function unbase32(text: string): Uint8Array {
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of text) {
    const i = B32.indexOf(ch);
    if (i === -1) throw new Error('Recovery key contains characters that do not belong there');
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Uint8Array.from(out);
}
const checksum = (bytes: Uint8Array, ctx: string) => sodium.crypto_generichash(16, bytes, ctx).subarray(0, 2);

/** PREFIX-XXXXX-… : base32 of the bytes + a 2-byte checksum, in groups of 5 (prefix EGRK1 = whole key, EGRS1 = a share). */
function encodeText(prefix: string, bytes: Uint8Array): string {
  const raw = new Uint8Array(bytes.length + 2);
  raw.set(bytes);
  raw.set(checksum(bytes, prefix), bytes.length);
  return [prefix, ...(base32(raw).match(/.{1,5}/g) ?? [])].join('-');
}
function decodeText(prefix: string, text: string, length: number): Uint8Array {
  const clean = text.toUpperCase().replace(/[\s-]/g, '');
  if (!clean.startsWith(prefix)) throw new Error(`This is not an EnvGuard recovery ${prefix === 'EGRK1' ? 'key (it starts with EGRK1-)' : 'share (it starts with EGRS1-)'}`);
  const raw = unbase32(clean.slice(prefix.length));
  if (raw.length !== length + 2) throw new Error(`Recovery ${prefix === 'EGRK1' ? 'key' : 'share'} has the wrong length`);
  const bytes = raw.subarray(0, length);
  const sum = checksum(bytes, prefix);
  if (sum[0] !== raw[length] || sum[1] !== raw[length + 1]) throw new Error('Checksum does not match – check for a typo');
  return Uint8Array.from(bytes);
}

export const encodeBundle = (key: Uint8Array) => encodeText('EGRK1', key);
/** Bundle text (spaces, dashes and case are forgiven) → key. A typo fails the checksum before anything else. */
export const decodeBundle = (text: string) => decodeText('EGRK1', text, KEY_BYTES);

// --- option B: Shamir shares (shamir-secret-sharing, audited) – 5 shares, any 3 rebuild the key ---------------------
export const SHARES = 5;
export const THRESHOLD = 3;
export async function splitKey(key: Uint8Array): Promise<string[]> {
  return (await split(key, SHARES, THRESHOLD)).map((share) => encodeText('EGRS1', share));
}

/** A recovery text → root key: one EGRK1 bundle, or at least 3 EGRS1 shares (any order, separated by spaces/lines). */
export async function keyFromRecoveryText(text: string): Promise<Uint8Array> {
  const shares = text.toUpperCase().match(/EGRS1(?:[-\s]*(?!EGRS1|EGRK1)[A-Z2-7]{1,5})+/g);
  if (!shares) return decodeBundle(text);
  const decoded = shares.map((x) => decodeText('EGRS1', x, KEY_BYTES + 1));
  if (decoded.length < THRESHOLD) throw new Error(`Enter at least ${THRESHOLD} of the ${SHARES} shares`);
  return combine(decoded);
}

/** The groups of the bundle (without the EGRK1 prefix), numbered from 1 – the admin retypes some to confirm the backup. */
export const bundleGroups = (bundle: string) => bundle.split('-').slice(1);
