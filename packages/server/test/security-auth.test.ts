/** QA round 4 · security test: server auth findings (SEC-01/02/03/04/07/08/09/11/25). */
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth.js';
import type { BlobStore } from '../src/blobstore.js';
import { auditEvents, passkeys, roleGrants, sessions, users } from '../src/db/schema.js';
import { authenticate } from '../src/tokens.js';
import { setup } from './helpers.js';
import { admin, browser, code } from './session.js';

type T = Awaited<ReturnType<typeof setup>>;
const later = (t: T, ms: number) => (t.clock.now = new Date(t.clock.now.getTime() + ms));
const userId = async (t: T, email: string) => ((await t.db.select({ id: users.id }).from(users).where(eq(users.email, email)))[0] as { id: string }).id;
/** A signed-in admin with a fresh step-up (reauth). */
async function signedIn(t: T, org: string, opts: { role?: string; email?: string } = {}) {
  const a = await admin(t, org, opts);
  const b = browser(t);
  expect((await b.login(a.email, a.password, code(a.secret, t.clock.now))).status).toBe(200);
  later(t, 30_000);
  expect((await b.req('POST', '/api/v1/auth/reauth', { code: code(a.secret, t.clock.now) })).status).toBe(200);
  return { ...a, b, id: await userId(t, a.email) };
}
const addPasskey = (t: T, organizationId: string, uid: string, name = 'attacker key') =>
  t.db.insert(passkeys).values({ organizationId, userId: uid, credentialId: `cred-${name}`, publicKey: 'AAAA', name }).returning({ id: passkeys.id });

describe('SEC-01 personal tokens follow the creating user', () => {
  it('a disabled creator → token invalid; scopes = token scopes ∩ current role; deploy tokens unchanged', async () => {
    const t = await setup();
    const org = await t.org('A');
    const p = await t.createProject('shop', org);
    await admin(t, org, { role: 'maintainer', email: 'm@example.com' });
    const m = await userId(t, 'm@example.com');
    const pat = await t.token({ organizationId: org, type: 'pat', scopes: ['manifest:read', 'vault:read'], env: 'prod', createdByUserId: m });
    expect((await authenticate(t.db, `Bearer ${pat.token}`, t.clock.now))?.scopes).toEqual(['manifest:read', 'vault:read']);
    expect((await t.call('GET', '/api/v1/projects/shop/manifests', pat.token)).status).toBe(200);

    await t.db.update(users).set({ disabledAt: t.clock.now }).where(eq(users.id, m));
    const r = await t.call('GET', '/api/v1/projects/shop/manifests', pat.token);
    expect(r.status).toBe(401);
    expect(r.json.code).toBe('token_invalid');

    await t.db.update(users).set({ disabledAt: null, role: 'viewer' }).where(eq(users.id, m));
    expect((await authenticate(t.db, `Bearer ${pat.token}`, t.clock.now))?.scopes).toEqual(['manifest:read']);
    const who = await t.call('GET', '/api/v1/whoami', pat.token);
    expect(who.json.scopes).toEqual(['manifest:read']);

    // a personal token without a (known) creator is nobody's – refused; deploy tokens are not bound to a person
    const orphan = await t.token({ organizationId: org, type: 'pat', scopes: ['manifest:read'] });
    expect(await authenticate(t.db, `Bearer ${orphan.token}`, t.clock.now)).toBeNull();
    const deploy = await t.token({ organizationId: org, projectId: p.id, scopes: ['manifest:read', 'vault:read'], env: 'prod', createdByUserId: m });
    expect((await authenticate(t.db, `Bearer ${deploy.token}`, t.clock.now))?.scopes).toEqual(['manifest:read', 'vault:read']);
  });
});

describe('a project-bound deploy token cannot probe project names', () => {
  it('another project of the organization and a missing one answer alike (403 token_wrong_project) on every project route', async () => {
    const t = await setup();
    const org = await t.org('A');
    const shop = await t.createProject('shop', org);
    await t.createProject('beta-app', org);
    const tok = await t.token({ organizationId: org, projectId: shop.id, env: 'prod', scopes: ['manifest:read', 'env:read', 'env:report', 'vault:read'] });
    for (const route of ['manifests', 'envs', 'envs/prod/snapshots/latest', 'fingerprint-key?env=prod', 'vault/exists?env=prod&path=a/b']) {
      const other = await t.call('GET', `/api/v1/projects/beta-app/${route}`, tok.token);
      const missing = await t.call('GET', `/api/v1/projects/ghost/${route}`, tok.token);
      expect([other.status, other.json], route).toEqual([403, { error: 'Token is not valid for this project', code: 'token_wrong_project' }]);
      expect([missing.status, missing.json], route).toEqual([other.status, other.json]);
    }
    expect((await t.call('GET', '/api/v1/projects/shop/manifests', tok.token)).status).toBe(200);
  });
});

describe('SEC-02 failed step-up attempts lock the account', () => {
  it('reauth, password and totp/reset failures share the login counter; the lock ends all sessions', async () => {
    const t = await setup();
    const org = await t.org('A');
    const a = await signedIn(t, org);
    const other = browser(t); // a second session of the same user (e.g. the victim's own)
    later(t, 30_000);
    expect((await other.login(a.email, a.password, code(a.secret, t.clock.now))).status).toBe(200);

    expect((await a.b.req('POST', '/api/v1/auth/password', { current: 'wrong-password-1', password: 'a brand new password' })).json.code).toBe('password_wrong');
    expect((await a.b.req('POST', '/api/v1/auth/totp/reset', { password: 'wrong-password-2' })).json.code).toBe('password_wrong');
    expect((await a.b.req('POST', '/api/v1/auth/reauth', { code: '000000' })).json.code).toBe('totp_mismatch');
    expect((await a.b.req('POST', '/api/v1/auth/reauth', { code: '000001' })).json.code).toBe('totp_mismatch');
    const fifth = await a.b.req('POST', '/api/v1/auth/reauth', { code: '000002' });
    expect(fifth.status).toBe(429);
    expect(fifth.json.code).toBe('login_locked');

    expect((await a.b.req('GET', '/api/v1/auth/me')).status).toBe(401);
    expect((await other.req('GET', '/api/v1/auth/me')).status).toBe(401);
    later(t, 30_000);
    expect((await browser(t).login(a.email, a.password, code(a.secret, t.clock.now))).json.code).toBe('login_locked');
    const failed = (await t.db.select().from(auditEvents).where(eq(auditEvents.action, 'login.failed'))).map((e) => e.host);
    expect(failed).toEqual(['password.change', 'totp.reset', 'reauth', 'reauth', 'reauth']);

    later(t, 16 * 60_000);
    expect((await browser(t).login(a.email, a.password, code(a.secret, t.clock.now))).status).toBe(200);
  });

  it('a successful step-up resets the counter; wrong TOTP enrollment codes count too', async () => {
    const t = await setup();
    const org = await t.org('A');
    const a = await signedIn(t, org);
    for (const c of ['000000', '000001', '000002', '000003']) await a.b.req('POST', '/api/v1/auth/reauth', { code: c });
    later(t, 30_000);
    expect((await a.b.req('POST', '/api/v1/auth/reauth', { code: code(a.secret, t.clock.now) })).status).toBe(200);
    expect((await a.b.req('POST', '/api/v1/auth/reauth', { code: '000000' })).status).toBe(400); // 1 of 5, not 5 of 5

    await t.db.insert(users).values({ organizationId: org, email: 'new@example.com', name: 'New', role: 'viewer', passwordHash: await hashPassword('temp-pass-123456') });
    const n = browser(t);
    expect((await n.login('new@example.com', 'temp-pass-123456')).json.setupRequired).toEqual(['totp']);
    expect((await n.req('POST', '/api/v1/auth/totp/setup')).status).toBe(200);
    const codes = [];
    for (const c of ['000000', '000001', '000002', '000003', '000004']) codes.push((await n.req('POST', '/api/v1/auth/totp/enable', { code: c })).status);
    expect(codes).toEqual([400, 400, 400, 400, 429]);
    expect((await n.req('GET', '/api/v1/auth/me')).status).toBe(401);
  });
});

describe('SEC-03 the lock holds under concurrent attempts', () => {
  it('20 parallel wrong passwords lock the account', async () => {
    const t = await setup(undefined, undefined, { trustProxy: true });
    const a = await admin(t, await t.org('A'));
    const b = browser(t);
    const ip = (i: number) => ({ 'x-forwarded-for': `198.51.100.${i}` });
    const all = await Promise.all(Array.from({ length: 20 }, (_, i) => b.req('POST', '/api/v1/auth/login', { email: a.email, password: `wrong-${i}` }, ip(i))));
    expect(all.every((r) => r.status === 401)).toBe(true);
    const r = await b.req('POST', '/api/v1/auth/login', { email: a.email, password: a.password, code: code(a.secret, t.clock.now) }, ip(99));
    expect(r.json.code).toBe('login_locked');
  });

  it('20 parallel bad passkey assertions lock the account', async () => {
    const t = await setup(undefined, undefined, { trustProxy: true });
    const a = await admin(t, await t.org('A'));
    const b = browser(t);
    const ip = (i: number) => ({ 'x-forwarded-for': `198.51.100.${i}` });
    const opts = await Promise.all(Array.from({ length: 20 }, (_, i) => b.req('POST', '/api/v1/auth/passkey/login/options', { email: a.email }, ip(i))));
    await Promise.all(opts.map((o, i) => b.req('POST', '/api/v1/auth/passkey/login/verify', { challengeId: o.json.challengeId, response: { id: 'nope' } }, ip(i))));
    const r = await b.req('POST', '/api/v1/auth/login', { email: a.email, password: a.password, code: code(a.secret, t.clock.now) }, ip(99));
    expect(r.json.code).toBe('login_locked');
  });
});

describe('SEC-04 rate limits on public sign-in and Send quota', () => {
  it('sign-in endpoints: 30 requests per minute per client IP, shared by password and passkey sign-in', async () => {
    const t = await setup(undefined, undefined, { trustProxy: true });
    const hit = (path: string, ip: string) => t.app.request(path, { method: 'POST', body: 'not json', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip } });
    const codes = [];
    for (let i = 0; i < 15; i++) codes.push((await hit('/api/v1/auth/login', '203.0.113.1')).status);
    for (let i = 0; i < 15; i++) codes.push((await hit('/api/v1/auth/passkey/login/options', '203.0.113.1')).status);
    expect(codes.every((c) => c === 400)).toBe(true);
    const limited = await hit('/api/v1/auth/passkey/login/verify', '203.0.113.1');
    expect(limited.status).toBe(429);
    expect(((await limited.json()) as { code: string }).code).toBe('rate_limited');
    expect((await hit('/api/v1/auth/login', '203.0.113.2')).status).toBe(400);
    later(t, 61_000);
    expect((await hit('/api/v1/auth/login', '203.0.113.1')).status).toBe(400);
  });

  it('without ENVGUARD_TRUST_PROXY, X-Forwarded-For does not pick the bucket', async () => {
    const t = await setup();
    const codes = [];
    for (let i = 0; i < 31; i++) codes.push((await t.app.request('/api/v1/auth/login', { method: 'POST', body: 'x', headers: { 'x-forwarded-for': `203.0.113.${i}` } })).status);
    expect(codes.at(-1)).toBe(429);
  });

  it('the passkey challenge store is capped', async () => {
    const t = await setup(undefined, undefined, { trustProxy: true });
    let last = 0;
    for (let i = 0; i <= 10_000 && last !== 429; i++) {
      const res = await t.app.request('/api/v1/auth/passkey/login/options', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.${(i >> 8) & 255}.${i & 255}.1` } });
      last = res.status;
      if (i < 10_000) expect(last).toBe(200);
    }
    expect(last).toBe(429);
    later(t, 5 * 60_000 + 1000); // expired challenges are pruned
    expect((await t.app.request('/api/v1/auth/passkey/login/options', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json', 'x-forwarded-for': '10.255.255.1' } })).status).toBe(200);
  }, 60_000);

  it('at most 20 active sends per user', async () => {
    const t = await setup();
    const org = await t.org('A');
    await admin(t, org, { role: 'operator', email: 'op@example.com' });
    const pat = await t.token({ organizationId: org, type: 'pat', scopes: ['manifest:read'], createdByUserId: await userId(t, 'op@example.com') });
    const post = () => t.app.request('/api/v1/send', { method: 'POST', body: new Uint8Array([1, 2, 3]), headers: { authorization: `Bearer ${pat.token}`, 'content-type': 'application/octet-stream' } });
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) {
      const r = await post();
      expect(r.status).toBe(201);
      ids.push(((await r.json()) as { id: string }).id);
    }
    const over = await post();
    expect(over.status).toBe(429);
    expect(((await over.json()) as { code: string }).code).toBe('send_quota_exceeded');
    await t.app.request(`/api/v1/send/${ids[0]}`, { method: 'DELETE', headers: { authorization: `Bearer ${pat.token}` } });
    expect((await post()).status).toBe(201);
    later(t, 25 * 3_600_000); // expired sends no longer count
    expect((await post()).status).toBe(201);
  });
});

describe('SEC-07 a locked account looks like a wrong password', () => {
  it('locked: wrong password → 401 login_failed (as an unknown e-mail), correct password → 429 login_locked', async () => {
    const t = await setup();
    const a = await admin(t, await t.org('A'));
    const b = browser(t);
    for (let i = 0; i < 5; i++) await b.login(a.email, 'wrong-password');
    const wrong = await b.login(a.email, 'still-wrong');
    const unknown = await b.login('nobody@example.com', 'still-wrong');
    expect([wrong.status, wrong.json.code]).toEqual([401, 'login_failed']);
    expect(wrong.json).toEqual(unknown.json);
    const right = await b.login(a.email, a.password, code(a.secret, t.clock.now));
    expect([right.status, right.json.code]).toEqual([429, 'login_locked']);
  });
});

describe('SEC-08 / SEC-09 bad input never becomes a 500 or a forged log line', () => {
  it('Origin: null or garbage → 403 cross_origin', async () => {
    const t = await setup();
    const a = await signedIn(t, await t.org('A'));
    for (const origin of ['null', 'not a url']) {
      const r = await a.b.req('POST', '/api/v1/auth/logout', undefined, { origin });
      expect([r.status, r.json.code]).toEqual([403, 'cross_origin']);
    }
    expect(t.logs).toEqual([]);
  });

  it('malformed ids → 404; control characters never reach the log', async () => {
    const t = await setup();
    const a = await signedIn(t, await t.org('A'));
    const forged = encodeURIComponent('\nenvguard-server: FAKE LOG LINE');
    expect((await a.b.req('PATCH', `/api/v1/users/${forged}`, { role: 'viewer' })).json.code).toBe('user_not_found');
    expect((await a.b.req('DELETE', `/api/v1/tokens/${forged}`)).json.code).toBe('token_not_found');
    expect((await a.b.req('DELETE', `/api/v1/auth/passkeys/${forged}`)).json.code).toBe('passkey_not_found');
    expect((await a.b.req('DELETE', `/api/v1/auth/sessions/${'-'.repeat(36)}`)).json.code).toBe('session_not_found');
    expect(t.logs).toEqual([]);

    const broken: BlobStore = { put: async () => { throw new Error('disk full\nenvguard-server: FAKE LOG LINE\r\u0007'); } } as unknown as BlobStore;
    const s = await setup(undefined, undefined, { sendBlobs: broken });
    const org = await s.org('A');
    await admin(s, org, { role: 'operator', email: 'op@example.com' });
    const pat = await s.token({ organizationId: org, type: 'pat', scopes: ['manifest:read'], createdByUserId: await userId(s, 'op@example.com') });
    const r = await s.app.request('/api/v1/send', { method: 'POST', body: new Uint8Array([1]), headers: { authorization: `Bearer ${pat.token}`, 'content-type': 'application/octet-stream' } });
    expect(r.status).toBe(500);
    expect(s.logs).toHaveLength(1);
    expect(s.logs[0]).toMatch(/disk full/);
    expect(s.logs[0]).not.toMatch(/[\u0000-\u001f\u007f]/);
  });
});

describe('SEC-11 client IP only from a trusted proxy', () => {
  it('X-Forwarded-For is ignored by default and used with trustProxy', async () => {
    for (const trustProxy of [false, true]) {
      const t = await setup(undefined, undefined, { trustProxy });
      const a = await admin(t, await t.org('A'));
      await t.app.request('/api/v1/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email: a.email, password: a.password, code: code(a.secret, t.clock.now) }),
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.66, 10.0.0.1' },
      });
      const ips = (await t.db.select({ ip: sessions.ip }).from(sessions)).map((s) => s.ip);
      expect(ips).toEqual([trustProxy ? '203.0.113.66' : null]); // no socket in app.request → unknown
    }
  });
});

describe('SSO grants: SSO only for their holders', () => {
  it('user with an sso grant cannot sign in with password or passkey', async () => {
    const edition = { edition: 'enterprise' as 'enterprise' | 'community' };
    const t = await setup(undefined, undefined, { extension: { edition: () => ({ ...edition, license: { state: 'valid' } }) } });
    const org = await t.org('A');
    const shop = await t.createProject('shop', org);
    const v = await admin(t, org, { role: 'none', email: 'v@example.com' });
    await t.db.insert(roleGrants).values({ organizationId: org, userId: await userId(t, v.email), projectId: shop.id, role: 'viewer', source: 'sso', providerId: randomUUID() });
    const r = await browser(t).login(v.email, v.password, code(v.secret, t.clock.now));
    expect([r.status, r.json.code]).toEqual([403, 'sso_required']); // the passkey side: passkeys.test.ts
    // Community ignores grants – and with them this rule
    edition.edition = 'community';
    later(t, 60_000);
    expect((await browser(t).login(v.email, v.password, code(v.secret, t.clock.now))).status).toBe(200);
  });
});

describe('SEC-25 resets remove passkeys', () => {
  it('admin resetTotp / resetPassword delete the target’s passkeys (audited); the user list shows the count', async () => {
    const t = await setup();
    const org = await t.org('A');
    const a = await signedIn(t, org);
    await admin(t, org, { role: 'maintainer', email: 'victim@example.com' });
    const victim = await userId(t, 'victim@example.com');
    await addPasskey(t, org, victim, 'one');
    await addPasskey(t, org, victim, 'two');
    const list = await a.b.req('GET', '/api/v1/users');
    expect(list.json.users.find((u: { email: string }) => u.email === 'victim@example.com').passkeys).toBe(2);
    expect(list.json.users.find((u: { email: string }) => u.email === a.email).passkeys).toBe(0);

    expect((await a.b.req('PATCH', `/api/v1/users/${victim}`, { resetTotp: true })).status).toBe(200);
    expect(await t.db.select().from(passkeys).where(eq(passkeys.userId, victim))).toEqual([]);
    const removed = await t.db.select().from(auditEvents).where(eq(auditEvents.action, 'passkey.remove'));
    expect(removed).toHaveLength(2);
    expect(removed[0]).toMatchObject({ actorType: 'user', actorId: a.id });

    await addPasskey(t, org, victim, 'three');
    expect((await a.b.req('PATCH', `/api/v1/users/${victim}`, { resetPassword: true })).status).toBe(200);
    expect(await t.db.select().from(passkeys).where(eq(passkeys.userId, victim))).toEqual([]);
    // a role change alone keeps them
    await addPasskey(t, org, victim, 'four');
    await a.b.req('PATCH', `/api/v1/users/${victim}`, { role: 'operator' });
    expect(await t.db.select().from(passkeys).where(eq(passkeys.userId, victim))).toHaveLength(1);
  });

  it('own totp/reset deletes own passkeys', async () => {
    const t = await setup();
    const org = await t.org('A');
    const a = await signedIn(t, org);
    await addPasskey(t, org, a.id);
    expect((await a.b.req('POST', '/api/v1/auth/totp/reset', { password: a.password })).status).toBe(200);
    expect(await t.db.select().from(passkeys).where(and(eq(passkeys.organizationId, org), eq(passkeys.userId, a.id)))).toEqual([]);
    expect(await t.db.select().from(auditEvents).where(eq(auditEvents.action, 'passkey.remove'))).toHaveLength(1);
  });

  it('TOTP enrollment waits until the password is changed', async () => {
    const t = await setup();
    const org = await t.org('A');
    await t.db.insert(users).values({ organizationId: org, email: 'new@example.com', name: 'New', role: 'maintainer', passwordHash: await hashPassword('temp-pass-123456'), mustChangePassword: true });
    const b = browser(t);
    expect((await b.login('new@example.com', 'temp-pass-123456')).json.setupRequired).toEqual(['password', 'totp']);
    const early = await b.req('POST', '/api/v1/auth/totp/setup');
    expect([early.status, early.json.code]).toEqual([403, 'setup_required']);
    expect((await b.req('POST', '/api/v1/auth/totp/enable', { code: '000000' })).json.code).toBe('setup_required');
    expect((await b.req('POST', '/api/v1/auth/password', { current: 'temp-pass-123456', password: 'a much longer password' })).status).toBe(200);
    expect((await b.req('POST', '/api/v1/auth/totp/setup')).status).toBe(200);
  });
});

describe('round 6 (web): sign-in and Send endpoints refuse other origins', () => {
  it('login CSRF: a foreign Origin never gets a session cookie (password, passkey, Send open)', async () => {
    const t = await setup();
    const a = await admin(t, await t.org('A'));
    const b = browser(t);
    const evil = { origin: 'http://evil.example' };
    const r = await b.req('POST', '/api/v1/auth/login', { email: a.email, password: a.password, code: code(a.secret, t.clock.now) }, evil);
    expect([r.status, r.json.code, r.setCookie]).toEqual([403, 'cross_origin', null]);
    expect((await b.req('POST', '/api/v1/auth/passkey/login/options', { email: a.email }, evil)).json.code).toBe('cross_origin');
    expect((await b.req('POST', `/api/v1/s/${'0'.repeat(8)}-0000-7000-8000-${'0'.repeat(12)}/open`, undefined, evil)).json.code).toBe('cross_origin');
    // same origin and clients without Origin (CLI, curl) still sign in
    expect((await b.login(a.email, a.password, code(a.secret, t.clock.now))).status).toBe(200);
  });

  it('pages and API answers refuse cross-origin openers', async () => {
    const t = await setup();
    const r = await browser(t).req('GET', '/api/v1/auth/me');
    expect(r.status).toBe(401);
    const res = await t.app.request('https://envguard.test/api/v1/auth/me', { headers: { host: 'envguard.test' } });
    expect(res.headers.get('cross-origin-opener-policy')).toBe('same-origin');
  });
});
