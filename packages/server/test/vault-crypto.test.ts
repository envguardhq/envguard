import { beforeAll, describe, expect, it } from 'vitest';
import { aad, bundleGroups, decodeBundle, encodeBundle, keyCheck, keyFromRecoveryText, newKey, open, ready, seal, splitKey } from '../src/vault/crypto.js';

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
    expect(() => decodeBundle(typo)).toThrow(/checksum|characters/i);
    expect(() => decodeBundle('hello')).toThrow(/EGRK1/);
  });

  it('the key check is stable, differs per key and does not contain the key', () => {
    const k = newKey();
    expect(keyCheck(k)).toBe(keyCheck(Uint8Array.from(k)));
    expect(keyCheck(k)).not.toBe(keyCheck(newKey()));
    expect(keyCheck(k)).not.toContain(Buffer.from(k).toString('hex').slice(0, 16));
  });

  it('Shamir: any 3 of 5 shares rebuild the key; 2 are refused; a typo in a share is caught; a bundle still works', async () => {
    const k = newKey();
    const shares = await splitKey(k);
    expect(shares).toHaveLength(5);
    for (const sh of shares) expect(sh).toMatch(/^EGRS1(-[A-Z2-7]{1,5})+$/);
    expect(await keyFromRecoveryText([shares[4], shares[0], shares[2]].join('\n'))).toEqual(k);
    expect(await keyFromRecoveryText(`  ${shares[1]?.toLowerCase()}   ${shares[3]} ${shares[4]} `)).toEqual(k);
    await expect(keyFromRecoveryText([shares[0], shares[1]].join('\n'))).rejects.toThrow(/at least 3/);
    const bad = (shares[0] as string).slice(0, 12) + ((shares[0] as string)[12] === 'A' ? 'B' : 'A') + (shares[0] as string).slice(13);
    await expect(keyFromRecoveryText([bad, shares[1], shares[2]].join(' '))).rejects.toThrow(/checksum|characters/i);
    expect(await keyFromRecoveryText(encodeBundle(k))).toEqual(k);
  });
});
