/**
 * Secret fingerprints: first 8 hex chars of HMAC-SHA256(key, value). Never a plain SHA-256,
 * which a dictionary could reverse for weak values (docs/ANALYSIS.md → Bezpečnosť).
 * - one-time key (no argument): local diff within one CLI run; not comparable across runs
 * - persistent key: the project's fingerprint_key for server snapshots
 */
export type Fingerprinter = (value: string) => Promise<string>;

export async function createFingerprinter(key?: Uint8Array): Promise<Fingerprinter> {
  if (key && key.length < 16) throw new Error('Fingerprint key must have at least 16 bytes');
  const raw = key ?? globalThis.crypto.getRandomValues(new Uint8Array(32));
  const hmacKey = await globalThis.crypto.subtle.importKey('raw', raw as Uint8Array<ArrayBuffer>, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return async (value) => {
    const mac = new Uint8Array(await globalThis.crypto.subtle.sign('HMAC', hmacKey, new TextEncoder().encode(value)));
    return [...mac.subarray(0, 4)].map((b) => b.toString(16).padStart(2, '0')).join('');
  };
}
