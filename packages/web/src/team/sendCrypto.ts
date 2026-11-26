/**
 * EnvGuard Send encryption (docs/ANALYSIS.md → Jednorazové odoslanie; libsodium per CLAUDE.md, WORKLOG → Rozpory).
 * Blob = version (1) ‖ nonce (24) ‖ XChaCha20-Poly1305( u32 BE meta length ‖ meta JSON {n: name, t: type} ‖ content ),
 * with the version byte as associated data. The 256-bit key travels only in the link fragment (#k=…, base64url),
 * which browsers never send to the server. Mirrored byte for byte in packages/cli/src/send-crypto.ts.
 * libsodium is loaded on first use, so local mode (envguard ui) never loads its WASM.
 *
 * Extra password (docs/ANALYSIS.md → „Heslo navyše“): the content key is wrapped once more and the link carries
 * #p=<salt (16) ‖ nonce (24) ‖ XChaCha20-Poly1305(Argon2id(password, salt), content key)> instead of #k=<key>.
 * Neither the password nor the derived key reaches the server; the link alone is not enough to open the content.
 * The sumo build is needed for crypto_pwhash (Argon2id).
 */
export interface SendPayload {
  name: string;
  type: string;
  data: Uint8Array;
}

const VERSION = 1;
const sodium = async () => {
  const s = (await import('libsodium-wrappers-sumo')).default;
  await s.ready;
  return s;
};

/** Starts loading libsodium ahead of time (Send screen, recipient page) – by the time the user clicks it is ready. */
export const warmSodium = (): Promise<void> => sodium().then(() => undefined);

export async function encryptSend(p: SendPayload): Promise<{ blob: Uint8Array; key: string }> {
  const s = await sodium();
  const meta = new TextEncoder().encode(JSON.stringify({ n: p.name, t: p.type }));
  const plain = new Uint8Array(4 + meta.length + p.data.length);
  new DataView(plain.buffer).setUint32(0, meta.length);
  plain.set(meta, 4);
  plain.set(p.data, 4 + meta.length);
  const key = s.crypto_aead_xchacha20poly1305_ietf_keygen();
  const nonce = s.randombytes_buf(s.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES);
  const ad = Uint8Array.of(VERSION);
  const cipher = s.crypto_aead_xchacha20poly1305_ietf_encrypt(plain, ad, null, nonce, key);
  const blob = new Uint8Array(1 + nonce.length + cipher.length);
  blob[0] = VERSION;
  blob.set(nonce, 1);
  blob.set(cipher, 1 + nonce.length);
  return { blob, key: s.to_base64(key, s.base64_variants.URLSAFE_NO_PADDING) };
}

/** Throws when the key is wrong or the blob was changed (the message never contains content). */
export async function decryptSend(blob: Uint8Array, key: string): Promise<SendPayload> {
  const s = await sodium();
  const n = s.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES;
  if (blob.length < 1 + n + s.crypto_aead_xchacha20poly1305_ietf_ABYTES || blob[0] !== VERSION) throw new Error('Unknown Send format');
  let plain: Uint8Array;
  try {
    const k = s.from_base64(key, s.base64_variants.URLSAFE_NO_PADDING);
    plain = s.crypto_aead_xchacha20poly1305_ietf_decrypt(null, blob.subarray(1 + n), Uint8Array.of(VERSION), blob.subarray(1, 1 + n), k);
  } catch {
    throw new Error('Cannot decrypt – the link is incomplete or the key is wrong');
  }
  const len = new DataView(plain.buffer, plain.byteOffset, plain.byteLength).getUint32(0);
  const meta = JSON.parse(new TextDecoder().decode(plain.subarray(4, 4 + len))) as { n?: unknown; t?: unknown };
  return { name: typeof meta.n === 'string' ? meta.n : '', type: typeof meta.t === 'string' ? meta.t : '', data: plain.subarray(4 + len) };
}

const LOCK_AD = 'envguard-send-password-v1';
export const MIN_PASSWORD = 10;

async function passwordKey(s: Awaited<ReturnType<typeof sodium>>, password: string, salt: Uint8Array): Promise<Uint8Array> {
  return s.crypto_pwhash(32, password, salt, s.crypto_pwhash_OPSLIMIT_INTERACTIVE, s.crypto_pwhash_MEMLIMIT_INTERACTIVE, s.crypto_pwhash_ALG_ARGON2ID13);
}

/** The content key (#k= value) wrapped with a key derived from the password – the #p= value of the link. */
export async function lockKey(key: string, password: string): Promise<string> {
  if (password.length < MIN_PASSWORD) throw new Error(`The password needs at least ${MIN_PASSWORD} characters`);
  const s = await sodium();
  const salt = s.randombytes_buf(s.crypto_pwhash_SALTBYTES);
  const nonce = s.randombytes_buf(s.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES);
  const raw = s.from_base64(key, s.base64_variants.URLSAFE_NO_PADDING);
  const wrapped = s.crypto_aead_xchacha20poly1305_ietf_encrypt(raw, LOCK_AD, null, nonce, await passwordKey(s, password, salt));
  const out = new Uint8Array(salt.length + nonce.length + wrapped.length);
  out.set(salt);
  out.set(nonce, salt.length);
  out.set(wrapped, salt.length + nonce.length);
  return s.to_base64(out, s.base64_variants.URLSAFE_NO_PADDING);
}

/** #p= value + password → the content key. Throws `WrongPassword` – checked locally, before the link is consumed. */
export async function unlockKey(locked: string, password: string): Promise<string> {
  const s = await sodium();
  let raw: Uint8Array;
  try {
    raw = s.from_base64(locked, s.base64_variants.URLSAFE_NO_PADDING);
  } catch {
    throw new Error('The link is incomplete');
  }
  const sb = s.crypto_pwhash_SALTBYTES;
  const nb = s.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES;
  if (raw.length !== sb + nb + 32 + s.crypto_aead_xchacha20poly1305_ietf_ABYTES) throw new Error('The link is incomplete');
  try {
    const key = s.crypto_aead_xchacha20poly1305_ietf_decrypt(null, raw.subarray(sb + nb), LOCK_AD, raw.subarray(sb, sb + nb), await passwordKey(s, password, raw.subarray(0, sb)));
    return s.to_base64(key, s.base64_variants.URLSAFE_NO_PADDING);
  } catch {
    const e = new Error('Wrong password');
    e.name = 'WrongPassword';
    throw e;
  }
}

/** -----BEGIN [RSA |EC |ENCRYPTED |OPENSSH ]PRIVATE KEY----- or a .pfx/.p12 file (docs/ANALYSIS.md → Certifikáty). */
export function isPrivateKey(name: string, data: Uint8Array): boolean {
  if (/\.(pfx|p12)$/i.test(name)) return true;
  return /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/.test(new TextDecoder('latin1').decode(data));
}

/** The key from location.hash (#k=…), or null. */
export const keyFromHash = (hash: string): string | null => /(?:^#|&)k=([A-Za-z0-9_-]{43})(?:&|$)/.exec(hash)?.[1] ?? null;
/** The password-locked key from location.hash (#p=…, 88 bytes in base64url), or null. */
export const lockedFromHash = (hash: string): string | null => /(?:^#|&)p=([A-Za-z0-9_-]{118})(?:&|$)/.exec(hash)?.[1] ?? null;
