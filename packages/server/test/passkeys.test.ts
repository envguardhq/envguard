import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import { describe, expect, it } from 'vitest';
import { auditEvents, passkeys, roleGrants, users } from '../src/db/schema.js';
import { setup } from './helpers.js';
import { admin, browser, code } from './session.js';

/** A software authenticator (ES256): registers a passkey row and answers a sign-in challenge like a real one would. */
function authenticator(origin = 'https://envguard.test') {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const cose = isoCBOR.encode(new Map<number, number | Uint8Array>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x as string, 'base64url')], [-3, Buffer.from(jwk.y as string, 'base64url')]]));
  const id = `cred-${randomUUID()}`;
  let counter = 0;
  return {
    row: { credentialId: id, publicKey: Buffer.from(cose).toString('base64url'), name: 'soft key' },
    assert(challenge: string) {
      const authData = Buffer.concat([createHash('sha256').update(new URL(origin).hostname).digest(), Buffer.from([0x05]), Buffer.from([0, 0, 0, ++counter])]); // UP + UV, a rising counter
      const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin }));
      const signature = sign('sha256', Buffer.concat([authData, createHash('sha256').update(clientData).digest()]), privateKey);
      const b = (x: Buffer) => x.toString('base64url');
      return { id, rawId: id, type: 'public-key', clientExtensionResults: {}, response: { authenticatorData: b(authData), clientDataJSON: b(clientData), signature: b(signature) } };
    },
  };
}

describe('passkeys (server rules; the WebAuthn ceremony itself is covered by team-e2e with a virtual authenticator)', () => {
  it('registering needs a signed-in user with a fresh 2FA confirmation; options are bound to the host', async () => {
    const t = await setup();
    const a = await admin(t, await t.org('A'));
    const b = browser(t);
    expect((await b.req('POST', '/api/v1/auth/passkey/register/options')).status).toBe(401);
    await b.login(a.email, a.password, code(a.secret, t.clock.now));
    expect((await b.req('POST', '/api/v1/auth/passkey/register/options')).json.reauthRequired).toBe(true);
    t.clock.now = new Date(t.clock.now.getTime() + 30_000);
    await b.req('POST', '/api/v1/auth/reauth', { code: code(a.secret, t.clock.now) });
    const r = await b.req('POST', '/api/v1/auth/passkey/register/options');
    expect(r.json.options).toMatchObject({ rp: { name: 'EnvGuard', id: 'envguard.test' }, user: { name: a.email }, authenticatorSelection: { userVerification: 'required' } });
    expect((await b.req('POST', '/api/v1/auth/passkey/register/verify', { challengeId: r.json.challengeId, response: { id: 'x', rawId: 'x', type: 'public-key', response: {} } })).status).toBe(400);
    // the challenge is single-use
    expect((await b.req('POST', '/api/v1/auth/passkey/register/verify', { challengeId: r.json.challengeId, response: {} })).json.error).toMatch(/expired/);
    expect((await b.req('GET', '/api/v1/auth/passkeys')).json.passkeys).toEqual([]);
  });

  it('sign-in options look the same for an unknown e-mail; a bad assertion counts as a failed login', async () => {
    const t = await setup();
    const a = await admin(t, await t.org('A'));
    const b = browser(t);
    const unknown = await b.req('POST', '/api/v1/auth/passkey/login/options', { email: 'nobody@example.com' });
    const known = await b.req('POST', '/api/v1/auth/passkey/login/options', { email: a.email });
    expect(Object.keys(unknown.json.options).sort()).toEqual(Object.keys(known.json.options).sort());
    expect(known.json.options.userVerification).toBe('required');
    const bad = await b.req('POST', '/api/v1/auth/passkey/login/verify', { challengeId: known.json.challengeId, response: { id: 'nope' } });
    expect(bad.status).toBe(401);
    expect((await t.db.select().from(auditEvents)).map((e) => e.action)).toEqual(['login.failed']);
    expect((await b.req('POST', '/api/v1/auth/passkey/login/verify', { challengeId: 'made-up', response: {} })).status).toBe(400);
    expect((await b.req('GET', '/api/v1/auth/me')).status).toBe(401);
  });

  it('user with an sso grant cannot sign in with password or passkey', async () => {
    const t = await setup(undefined, undefined, { extension: { edition: () => ({ edition: 'enterprise', license: { state: 'valid' } }) } });
    const org = await t.org('A');
    const shop = await t.createProject('shop', org);
    const v = await admin(t, org, { role: 'none', email: 'v@example.com' });
    const [u] = await t.db.select().from(users);
    const key = authenticator();
    await t.db.insert(passkeys).values({ organizationId: org, userId: u!.id, ...key.row });
    const passkeyLogin = async () => {
      const b = browser(t);
      const o = await b.req('POST', '/api/v1/auth/passkey/login/options', { email: v.email });
      return b.req('POST', '/api/v1/auth/passkey/login/verify', { challengeId: o.json.challengeId, response: key.assert(o.json.options.challenge) });
    };
    // without an SSO grant both work (the software key is a valid passkey)
    expect((await passkeyLogin()).status).toBe(200);
    expect((await browser(t).login(v.email, v.password, code(v.secret, t.clock.now))).status).toBe(200);
    await t.db.insert(roleGrants).values({ organizationId: org, userId: u!.id, projectId: shop.id, role: 'viewer', source: 'sso', providerId: randomUUID() });
    t.clock.now = new Date(t.clock.now.getTime() + 60_000); // a fresh TOTP step
    const password = await browser(t).login(v.email, v.password, code(v.secret, t.clock.now));
    expect([password.status, password.json.code]).toEqual([403, 'sso_required']);
    const passkey = await passkeyLogin();
    expect([passkey.status, passkey.json.code]).toEqual([403, 'sso_required']);
  });
});
