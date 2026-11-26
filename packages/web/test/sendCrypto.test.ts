import { describe, expect, it } from 'vitest';
import { decryptSend, encryptSend, isPrivateKey, keyFromHash } from '../src/team/sendCrypto.js';

const enc = (s: string) => new TextEncoder().encode(s);
const has = (hay: Uint8Array, needle: string) => Buffer.from(hay).includes(Buffer.from(needle));

describe('Send crypto (libsodium XChaCha20-Poly1305)', () => {
  it('round trip keeps name, type and content; the blob contains none of them', async () => {
    const data = enc('SENTINEL-db-password-hunter2');
    const { blob, key } = await encryptSend({ name: 'wildcard.firma.sk.pem', type: 'application/x-pem-file', data });
    expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
    for (const s of ['SENTINEL', 'wildcard', 'x-pem-file', key]) expect(has(blob, s)).toBe(false);
    const out = await decryptSend(blob, key);
    expect(out).toMatchObject({ name: 'wildcard.firma.sk.pem', type: 'application/x-pem-file' });
    expect(new TextDecoder().decode(out.data)).toBe('SENTINEL-db-password-hunter2');
  });

  it('binary content and an empty name survive', async () => {
    const data = Uint8Array.from({ length: 70_000 }, (_, i) => i % 256);
    const { blob, key } = await encryptSend({ name: '', type: '', data });
    expect(Array.from((await decryptSend(blob, key)).data)).toEqual(Array.from(data));
  });

  it('a wrong key or a changed blob fails without revealing anything', async () => {
    const { blob, key } = await encryptSend({ name: 'a.txt', type: 'text/plain', data: enc('SENTINEL') });
    const other = (await encryptSend({ name: '', type: '', data: enc('x') })).key;
    await expect(decryptSend(blob, other)).rejects.toThrow(/key is wrong/);
    const bad = blob.slice();
    bad[bad.length - 1] = (bad[bad.length - 1] as number) ^ 1;
    await expect(decryptSend(bad, key)).rejects.toThrow(/key is wrong/);
    const v2 = blob.slice();
    v2[0] = 2;
    await expect(decryptSend(v2, key)).rejects.toThrow(/Unknown Send format/);
    // nonces are random: the same input encrypts differently
    const again = await encryptSend({ name: 'a.txt', type: 'text/plain', data: enc('SENTINEL') });
    expect(Buffer.from(again.blob).equals(Buffer.from(blob))).toBe(false);
  });

  it('detects private keys and .pfx/.p12, not certificates', () => {
    expect(isPrivateKey('k.pem', enc('-----BEGIN PRIVATE KEY-----\nMII…'))).toBe(true);
    expect(isPrivateKey('k.pem', enc('-----BEGIN RSA PRIVATE KEY-----'))).toBe(true);
    expect(isPrivateKey('k.pem', enc('-----BEGIN EC PRIVATE KEY-----'))).toBe(true);
    expect(isPrivateKey('id', enc('-----BEGIN OPENSSH PRIVATE KEY-----'))).toBe(true);
    expect(isPrivateKey('bundle.PFX', enc('\x30\x82'))).toBe(true);
    expect(isPrivateKey('a.p12', new Uint8Array(4))).toBe(true);
    expect(isPrivateKey('cert.crt', enc('-----BEGIN CERTIFICATE-----'))).toBe(false);
    expect(isPrivateKey('', enc('just a password'))).toBe(false);
  });

  it('reads the key from the fragment only', () => {
    const k = 'A'.repeat(43);
    expect(keyFromHash(`#k=${k}`)).toBe(k);
    expect(keyFromHash(`#x=1&k=${k}`)).toBe(k);
    expect(keyFromHash('#k=short')).toBeNull();
    expect(keyFromHash('')).toBeNull();
  });
});
