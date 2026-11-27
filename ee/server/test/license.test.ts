import sodium from 'libsodium-wrappers';
import { beforeAll, describe, expect, it } from 'vitest';
import { GRACE_DAYS, licenseInfo, signLicense, type LicensePayload } from '../src/license.js';

let keys: { publicKey: string; privateKey: Uint8Array };
let other: { publicKey: string; privateKey: Uint8Array };
const pair = () => {
  const k = sodium.crypto_sign_keypair();
  return { publicKey: sodium.to_base64(k.publicKey), privateKey: k.privateKey };
};
beforeAll(async () => {
  await sodium.ready;
  keys = pair();
  other = pair();
});

const payload = (extra: Partial<LicensePayload> & Record<string, unknown> = {}): LicensePayload =>
  ({ v: 1, id: 'lic-1', customer: 'Acme s.r.o.', edition: 'enterprise', issuedAt: '2026-11-01T00:00:00Z', expiresAt: '2027-11-01T00:00:00Z', users: 50, ...extra }) as LicensePayload;
const at = (iso: string) => new Date(iso);
const day = 86_400_000;

describe('licence key', () => {
  it('a licence signed by a trusted key is valid until it expires', () => {
    const token = signLicense(payload(), keys.privateKey);
    expect(token).toMatch(/^EGL1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(licenseInfo(token, [keys.publicKey], at('2027-01-01T00:00:00Z'))).toEqual({
      state: 'valid', id: 'lic-1', customer: 'Acme s.r.o.', expiresAt: '2027-11-01T00:00:00.000Z', graceUntil: new Date(Date.parse('2027-11-01T00:00:00Z') + GRACE_DAYS * day).toISOString(), users: 50,
    });
  });

  it('surrounding whitespace (a file with a trailing newline) is fine', () => {
    expect(licenseInfo(`\n  ${signLicense(payload(), keys.privateKey)}\n`, [keys.publicKey], at('2027-01-01T00:00:00Z')).state).toBe('valid');
  });

  it('after expiry: 30 days of grace, then expired', () => {
    const token = signLicense(payload(), keys.privateKey);
    const expiry = Date.parse('2027-11-01T00:00:00Z');
    expect(licenseInfo(token, [keys.publicKey], new Date(expiry)).state).toBe('grace');
    expect(licenseInfo(token, [keys.publicKey], new Date(expiry + GRACE_DAYS * day - 1)).state).toBe('grace');
    expect(licenseInfo(token, [keys.publicKey], new Date(expiry + GRACE_DAYS * day)).state).toBe('expired');
  });

  it('any key in the trusted list verifies (key rotation)', () => {
    expect(licenseInfo(signLicense(payload(), keys.privateKey), [other.publicKey, keys.publicKey], at('2027-01-01T00:00:00Z')).state).toBe('valid');
  });

  it('a licence signed by another key is invalid', () => {
    expect(licenseInfo(signLicense(payload(), other.privateKey), [keys.publicKey], at('2027-01-01T00:00:00Z'))).toEqual({ state: 'invalid', problem: 'bad_signature' });
  });

  it('a changed payload (later expiry, more users) breaks the signature', () => {
    const [prefix, , sig] = signLicense(payload(), keys.privateKey).split('.');
    const forged = Buffer.from(JSON.stringify(payload({ expiresAt: '2099-01-01T00:00:00Z', users: 100000 }))).toString('base64url');
    expect(licenseInfo(`${prefix}.${forged}.${sig}`, [keys.publicKey], at('2027-01-01T00:00:00Z'))).toEqual({ state: 'invalid', problem: 'bad_signature' });
  });

  it('the signature covers the transmitted bytes, not re-serialised JSON', () => {
    const [prefix, body, sig] = signLicense(payload(), keys.privateKey).split('.');
    const spaced = Buffer.from(JSON.stringify(JSON.parse(Buffer.from(body!, 'base64url').toString()), null, 1)).toString('base64url');
    expect(licenseInfo(`${prefix}.${spaced}.${sig}`, [keys.publicKey], at('2027-01-01T00:00:00Z')).state).toBe('invalid');
  });

  it('no trusted keys: nothing validates', () => {
    expect(licenseInfo(signLicense(payload(), keys.privateKey), [], at('2027-01-01T00:00:00Z'))).toEqual({ state: 'invalid', problem: 'no_trusted_keys' });
  });

  it.each(['', 'garbage', 'EGL1.', 'EGL1.a.b', 'EGL2.e30.AAAA', 'EGL1.!!!.???', 'EGL1.e30.AAAA.extra'])('malformed input %j is invalid, never a crash', (token) => {
    const info = licenseInfo(token, [keys.publicKey], at('2027-01-01T00:00:00Z'));
    expect(info.state).toBe('invalid');
    expect(['malformed', 'bad_signature']).toContain(info.problem);
  });

  it('a signed payload with missing or wrong fields is malformed', () => {
    for (const bad of [{ expiresAt: 'tomorrow' }, { customer: 5 }, { users: -1 }, { users: 1.5 }, { id: '' }]) {
      expect(licenseInfo(signLicense(payload(bad as Partial<LicensePayload>), keys.privateKey), [keys.publicKey], at('2027-01-01T00:00:00Z'))).toEqual({ state: 'invalid', problem: 'malformed' });
    }
  });

  it('a newer licence format is refused with its own reason; unknown fields are ignored', () => {
    expect(licenseInfo(signLicense(payload({ v: 2 } as unknown as Partial<LicensePayload>), keys.privateKey), [keys.publicKey], at('2027-01-01T00:00:00Z'))).toEqual({ state: 'invalid', problem: 'unsupported_version' });
    expect(licenseInfo(signLicense(payload({ seatsSoft: true, region: 'eu' }), keys.privateKey), [keys.publicKey], at('2027-01-01T00:00:00Z')).state).toBe('valid');
  });

  it('only an enterprise licence unlocks Enterprise', () => {
    expect(licenseInfo(signLicense(payload({ edition: 'team' } as unknown as Partial<LicensePayload>), keys.privateKey), [keys.publicKey], at('2027-01-01T00:00:00Z'))).toEqual({ state: 'invalid', problem: 'wrong_edition' });
  });

  it('no user limit in the licence: users is left out', () => {
    const { users: _, ...unlimited } = payload();
    expect(licenseInfo(signLicense(unlimited as LicensePayload, keys.privateKey), [keys.publicKey], at('2027-01-01T00:00:00Z'))).not.toHaveProperty('users');
  });
});
