/**
 * EnvGuard Send encryption for `envguard send` – the same format as the web (packages/web/src/team/sendCrypto.ts;
 * a test decrypts CLI output with the web module): version (1) ‖ nonce (24) ‖ XChaCha20-Poly1305(u32 BE meta length ‖
 * meta JSON {n, t} ‖ content), version byte as associated data. libsodium only (CLAUDE.md). The key goes only into #k=.
 */
const VERSION = 1;
// sumo build: crypto_pwhash (Argon2id) for the extra password; loaded only by envguard send, not by every command
const sodium = async () => {
  const s = (await import('libsodium-wrappers-sumo')).default;
  await s.ready;
  return s;
};
const LOCK_AD = 'envguard-send-password-v1';
export const MIN_PASSWORD = 10;

/** The key wrapped with Argon2id(password) for #p= – the same format as lockKey in the web (a test checks both). */
export async function lockKey(key: string, password: string): Promise<string> {
  const s = await sodium();
  const salt = s.randombytes_buf(s.crypto_pwhash_SALTBYTES);
  const nonce = s.randombytes_buf(s.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES);
  const pk = s.crypto_pwhash(32, password, salt, s.crypto_pwhash_OPSLIMIT_INTERACTIVE, s.crypto_pwhash_MEMLIMIT_INTERACTIVE, s.crypto_pwhash_ALG_ARGON2ID13);
  const wrapped = s.crypto_aead_xchacha20poly1305_ietf_encrypt(s.from_base64(key, s.base64_variants.URLSAFE_NO_PADDING), LOCK_AD, null, nonce, pk);
  const out = new Uint8Array(salt.length + nonce.length + wrapped.length);
  out.set(salt);
  out.set(nonce, salt.length);
  out.set(wrapped, salt.length + nonce.length);
  return s.to_base64(out, s.base64_variants.URLSAFE_NO_PADDING);
}

export async function encryptSend(p: { name: string; type: string; data: Uint8Array }): Promise<{ blob: Uint8Array; key: string }> {
  const s = await sodium();
  const meta = new TextEncoder().encode(JSON.stringify({ n: p.name, t: p.type }));
  const plain = new Uint8Array(4 + meta.length + p.data.length);
  new DataView(plain.buffer).setUint32(0, meta.length);
  plain.set(meta, 4);
  plain.set(p.data, 4 + meta.length);
  const key = s.crypto_aead_xchacha20poly1305_ietf_keygen();
  const nonce = s.randombytes_buf(s.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES);
  const cipher = s.crypto_aead_xchacha20poly1305_ietf_encrypt(plain, Uint8Array.of(VERSION), null, nonce, key);
  const blob = new Uint8Array(1 + nonce.length + cipher.length);
  blob[0] = VERSION;
  blob.set(nonce, 1);
  blob.set(cipher, 1 + nonce.length);
  return { blob, key: s.to_base64(key, s.base64_variants.URLSAFE_NO_PADDING) };
}

/** -----BEGIN [RSA |EC |ENCRYPTED |OPENSSH ]PRIVATE KEY----- or a .pfx/.p12 file (docs/ANALYSIS.md → Certifikáty). */
export function isPrivateKey(name: string, data: Uint8Array): boolean {
  if (/\.(pfx|p12)$/i.test(name)) return true;
  return /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/.test(new TextDecoder('latin1').decode(data));
}
