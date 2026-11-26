import { beforeAll, describe, expect, it } from 'vitest';
import { aad, bundleGroups, decodeBundle, encodeBundle, keyCheck, newKey, open, ready, seal } from '../src/vault/crypto.js';

beforeAll(async () => {
  await ready;
});

describe('vault crypto', () => {
  it('seals and opens; any other associated data, key or tampering fails', () => {
    const k = newKey();
    const s = seal(k, 'sk_live_123', aad.value('o', 'p', 'prod', 'payments/gateway', 1));
    expect(new TextDecoder().decode(open(k, s, aad.value('o', 'p', 'prod', 'payments/gateway', 1)))).toBe('sk_live_123');
    for (const other of [aad.value('o', 'p', 'staging', 'payments/gateway', 1), aad.value('o', 'p', 'prod', 'payments/other', 1), aad.value('o', 'p', 'prod', 'payments/gateway', 2), aad.value('o', 'q', 'prod', 'payments/gateway', 1), aad.value('x', 'p', 'prod', 'payments/gateway', 1)]) {
      expect(() => open(k, s, other)).toThrow();
    }
    expect(() => open(newKey(), s, aad.value('o', 'p', 'prod', 'payments/gateway', 1))).toThrow();
    const tampered = { ...s, ciphertext: s.ciphertext.slice(0, -2) + (s.ciphertext.endsWith('A') ? 'BA' : 'AA') };
    expect(() => open(k, tampered, aad.value('o', 'p', 'prod', 'payments/gateway', 1))).toThrow();
  });

  it('recovery bundle round-trips, forgives spacing/case and catches typos', () => {
    const k = newKey();
    const b = encodeBundle(k);
    expect(b).toMatch(/^EGRK1(-[A-Z2-7]{1,5}){11}$/);
    expect(bundleGroups(b)).toHaveLength(11);
    expect(decodeBundle(b)).toEqual(k);
    expect(decodeBundle(` ${b.toLowerCase().replace(/-/g, ' ')} `)).toEqual(k);
    const typo = b.slice(0, 10) + (b[10] === 'A' ? 'B' : 'A') + b.slice(11);
    expect(() => decodeBundle(typo)).toThrow(/checksum|characters/);
    expect(() => decodeBundle('hello')).toThrow(/EGRK1/);
  });

  it('the key check is stable, differs per key and does not contain the key', () => {
    const k = newKey();
    expect(keyCheck(k)).toBe(keyCheck(Uint8Array.from(k)));
    expect(keyCheck(k)).not.toBe(keyCheck(newKey()));
    expect(keyCheck(k)).not.toContain(Buffer.from(k).toString('hex').slice(0, 16));
  });
});
