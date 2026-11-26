/**
 * EnvGuard Send encryption (docs/ANALYSIS.md → Jednorazové odoslanie; libsodium per CLAUDE.md, WORKLOG → Rozpory).
 * Blob = version (1) ‖ nonce (24) ‖ XChaCha20-Poly1305( u32 BE meta length ‖ meta JSON {n: name, t: type} ‖ content ),
 * with the version byte as associated data. The 256-bit key travels only in the link fragment (#k=…, base64url),
 * which browsers never send to the server. Mirrored byte for byte in packages/cli/src/send-crypto.ts.
 * libsodium is loaded on first use, so local mode (envguard ui) never loads its WASM.
 */
export interface SendPayload {
  name: string;
  type: string;
  data: Uint8Array;
}

const VERSION = 1;
const sodium = async () => {
  const s = (await import('libsodium-wrappers')).default;
  await s.ready;
  return s;
};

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

/** -----BEGIN [RSA |EC |ENCRYPTED |OPENSSH ]PRIVATE KEY----- or a .pfx/.p12 file (docs/ANALYSIS.md → Certifikáty). */
export function isPrivateKey(name: string, data: Uint8Array): boolean {
  if (/\.(pfx|p12)$/i.test(name)) return true;
  return /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/.test(new TextDecoder('latin1').decode(data));
}

/** The key from location.hash (#k=…), or null. */
export const keyFromHash = (hash: string): string | null => /(?:^#|&)k=([A-Za-z0-9_-]{43})(?:&|$)/.exec(hash)?.[1] ?? null;
