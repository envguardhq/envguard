import { describe, expect, it } from 'vitest';
import { createFingerprinter, sha256Hex } from '../src/index.js';

const hex = (s: string) => Uint8Array.from(s.match(/../g)!.map((h) => parseInt(h, 16)));

describe('HMAC fingerprints', () => {
  it('is the first 8 hex characters of HMAC-SHA256 (RFC 4231 test case 1)', async () => {
    const fp = await createFingerprinter(hex('0b'.repeat(20)));
    // HMAC-SHA256(0x0b × 20, "Hi There") = b0344c61d8db3853…
    expect(await fp('Hi There')).toBe('b0344c61');
  });

  it('a persistent key gives stable fingerprints', async () => {
    const key = hex('0b'.repeat(32));
    const a = await createFingerprinter(key);
    const b = await createFingerprinter(key);
    expect(await a('Admin123')).toBe(await b('Admin123'));
    expect(await a('Admin123')).not.toBe(await a('Admin124'));
  });

  it('a one-time key (no key given) differs between runs', async () => {
    const a = await createFingerprinter();
    const b = await createFingerprinter();
    expect(await a('Admin123')).toMatch(/^[0-9a-f]{8}$/);
    expect(await a('Admin123')).not.toBe(await b('Admin123'));
  });

  it('is never the plain SHA-256 prefix', async () => {
    const fp = await createFingerprinter();
    expect(await fp('Admin123')).not.toBe((await sha256Hex('Admin123')).slice(0, 8));
  });

  it('rejects short keys', async () => {
    await expect(createFingerprinter(new Uint8Array(8))).rejects.toThrow(/at least 16 bytes/);
  });
});
