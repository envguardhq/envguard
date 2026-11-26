import { describe, expect, it } from 'vitest';
import { auditEvents } from '../src/db/schema.js';
import { setup } from './helpers.js';
import { admin, browser, code } from './session.js';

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
});
