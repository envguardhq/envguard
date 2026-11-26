/**
 * EnvGuard Send encryption for `envguard send` – the same format as the web (packages/web/src/team/sendCrypto.ts;
 * a test decrypts CLI output with the web module): version (1) ‖ nonce (24) ‖ XChaCha20-Poly1305(u32 BE meta length ‖
 * meta JSON {n, t} ‖ content), version byte as associated data. libsodium only (CLAUDE.md). The key goes only into #k=.
 */
const VERSION = 1;

export async function encryptSend(p: { name: string; type: string; data: Uint8Array }): Promise<{ blob: Uint8Array; key: string }> {
  const s = (await import('libsodium-wrappers')).default; // loaded only by envguard send, not by every command
  await s.ready;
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
