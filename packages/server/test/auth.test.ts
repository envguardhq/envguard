import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { auditEvents, sessions, users } from '../src/db/schema.js';
import { setup } from './helpers.js';
import { admin, browser, code } from './session.js';
import { hashPassword, openTotp, sealPlainTotpSecrets, sealTotp } from '../src/auth.js';
import { newKey } from '../src/vault/crypto.js';

describe('login and first-login setup', () => {
  it('TOTP setup started twice at once (a double render, two tabs) shows one secret – the one that gets enabled', async () => {
    const t = await setup();
    const org = await t.org('A');
    await t.db.insert(users).values({ organizationId: org, email: 'twice@example.com', name: 'Twice', role: 'viewer', passwordHash: await hashPassword('temp-pass-123456'), mustChangePassword: true });
    const b = browser(t);
    await b.login('twice@example.com', 'temp-pass-123456');
    expect((await b.req('POST', '/api/v1/auth/password', { current: 'temp-pass-123456', password: 'a much longer password' })).status).toBe(200);
    const [x, y] = await Promise.all([b.req('POST', '/api/v1/auth/totp/setup'), b.req('POST', '/api/v1/auth/totp/setup')]);
    expect(x.json.secret).toBe(y.json.secret);
    // whichever QR the page shows, its code enables 2FA
    expect((await b.req('POST', '/api/v1/auth/totp/enable', { code: code(x.json.secret, t.clock.now) })).status).toBe(200);
  });

  it('a pending TOTP secret sealed with another server key is replaced, not a dead end', async () => {
    const t = await setup();
    const org = await t.org('A');
    const [u] = await t.db.insert(users).values({ organizationId: org, email: 'rekey@example.com', name: 'Rekey', role: 'viewer', passwordHash: await hashPassword('temp-pass-123456'), mustChangePassword: true }).returning();
    const b = browser(t);
    await b.login('rekey@example.com', 'temp-pass-123456');
    await b.req('POST', '/api/v1/auth/password', { current: 'temp-pass-123456', password: 'a much longer password' });
    await t.db.update(users).set({ totpSecretSealed: await sealTotp(newKey(), org, u!.id, 'JBSWY3DPEHPK3PXP') }).where(eq(users.id, u!.id));
    const r = await b.req('POST', '/api/v1/auth/totp/setup');
    expect(r.status).toBe(200);
    expect((await b.req('POST', '/api/v1/auth/totp/enable', { code: code(r.json.secret, t.clock.now) })).status).toBe(200);
  });


  it('temporary password → must change password and enroll TOTP before anything else', async () => {
    const t = await setup();
    const org = await t.org('A');
    await t.db.insert(users).values({ organizationId: org, email: 'new@example.com', name: 'New', role: 'maintainer', passwordHash: await hashPassword('temp-pass-123456'), mustChangePassword: true });
    const b = browser(t);
    const r = await b.login('NEW@example.com ', 'temp-pass-123456');
    expect(r.status).toBe(200);
    expect(r.json.setupRequired).toEqual(['password', 'totp']);
    expect(r.setCookie).toMatch(/^__Host-eg_session=[A-Za-z0-9_-]{43}; Max-Age=43200; Path=\/; HttpOnly; Secure; SameSite=Lax$/);
    const blocked = await b.req('GET', '/api/v1/projects');
    expect(blocked.status).toBe(403);
    expect(blocked.json.setupRequired).toEqual(['password', 'totp']);

    expect((await b.req('POST', '/api/v1/auth/password', { current: 'temp-pass-123456', password: 'short' })).status).toBe(400);
    expect((await b.req('POST', '/api/v1/auth/password', { current: 'temp-pass-123456', password: 'a much longer password' })).status).toBe(200);
    const setupRes = await b.req('POST', '/api/v1/auth/totp/setup');
    expect(setupRes.json.uri).toMatch(/^otpauth:\/\/totp\/EnvGuard:new%40example\.com\?/);
    expect(setupRes.json.qrSvg).toMatch(/^<svg/);
    expect((await b.req('POST', '/api/v1/auth/totp/enable', { code: '000000' })).status).toBe(400);
    expect((await b.req('POST', '/api/v1/auth/totp/enable', { code: code(setupRes.json.secret, t.clock.now) })).status).toBe(200);
    expect((await b.req('GET', '/api/v1/auth/me')).json).toMatchObject({ setupRequired: [], totp: true });
    expect((await b.req('GET', '/api/v1/projects')).status).toBe(200);
    // once active, setup cannot hand out the secret again
    expect((await b.req('POST', '/api/v1/auth/totp/setup')).status).toBe(409);

    await b.req('POST', '/api/v1/auth/logout');
    expect((await b.req('GET', '/api/v1/auth/me')).status).toBe(401);
    const again = browser(t);
    const noCode = await again.login('new@example.com', 'a much longer password');
    expect(noCode.status).toBe(401);
    expect(noCode.json.totpRequired).toBe(true);
    t.clock.now = new Date(t.clock.now.getTime() + 30_000);
    expect((await again.login('new@example.com', 'a much longer password', code(setupRes.json.secret, t.clock.now))).status).toBe(200);
    // the same code is never accepted twice
    expect((await browser(t).login('new@example.com', 'a much longer password', code(setupRes.json.secret, t.clock.now))).status).toBe(401);
  });

  it('wrong e-mail and wrong password look the same; 5 failures lock the account for 15 min', async () => {
    const t = await setup();
    const a = await admin(t, await t.org('A'));
    const b = browser(t);
    const unknown = await b.login('nobody@example.com', 'x');
    const wrong = await b.login(a.email, 'x');
    expect([unknown.status, unknown.json.error]).toEqual([wrong.status, wrong.json.error]);
    for (let i = 0; i < 4; i++) await b.login(a.email, 'x');
    const locked = await b.login(a.email, a.password, code(a.secret, t.clock.now));
    expect(locked.status).toBe(429);
    t.clock.now = new Date(t.clock.now.getTime() + 15 * 60_000 + 1000);
    expect((await b.login(a.email, a.password, code(a.secret, t.clock.now))).status).toBe(200);
    const failed = (await t.db.select().from(auditEvents)).filter((e) => e.action === 'login.failed');
    expect(failed.length).toBe(5);
  });

  it('a disabled user cannot sign in and loses running sessions', async () => {
    const t = await setup();
    const org = await t.org('A');
    const a = await admin(t, org);
    const v = await admin(t, org, { email: 'viewer@example.com', role: 'viewer' });
    const adminB = browser(t);
    await adminB.login(a.email, a.password, code(a.secret, t.clock.now));
    const viewerB = browser(t);
    await viewerB.login(v.email, v.password, code(v.secret, t.clock.now));
    t.clock.now = new Date(t.clock.now.getTime() + 30_000);
    await adminB.req('POST', '/api/v1/auth/reauth', { code: code(a.secret, t.clock.now) });
    const list = await adminB.req('GET', '/api/v1/users');
    const viewer = list.json.users.find((u: { email: string }) => u.email === v.email);
    expect((await adminB.req('PATCH', `/api/v1/users/${viewer.id}`, { disabled: true })).status).toBe(200);
    expect((await viewerB.req('GET', '/api/v1/auth/me')).status).toBe(401);
    t.clock.now = new Date(t.clock.now.getTime() + 30_000);
    expect((await browser(t).login(v.email, v.password, code(v.secret, t.clock.now))).status).toBe(401);
  });

  it('user.update records what changed as codes – never the temporary password (UX-15)', async () => {
    const t = await setup();
    const org = await t.org('A');
    const a = await admin(t, org);
    const v = await admin(t, org, { email: 'viewer@example.com', role: 'viewer' });
    const adminB = browser(t);
    await adminB.login(a.email, a.password, code(a.secret, t.clock.now));
    t.clock.now = new Date(t.clock.now.getTime() + 30_000);
    await adminB.req('POST', '/api/v1/auth/reauth', { code: code(a.secret, t.clock.now) });
    const viewer = (await adminB.req('GET', '/api/v1/users')).json.users.find((u: { email: string }) => u.email === v.email);
    const changed = await adminB.req('PATCH', `/api/v1/users/${viewer.id}`, { role: 'operator', resetPassword: true, resetTotp: true });
    const temporary = changed.json.temporaryPassword as string;
    expect(temporary).toBeTruthy();
    t.clock.now = new Date(t.clock.now.getTime() + 1000); // uuidv7 is not ordered within one ms
    await adminB.req('PATCH', `/api/v1/users/${viewer.id}`, { role: 'operator', disabled: true }); // same role = not a change
    t.clock.now = new Date(t.clock.now.getTime() + 1000);
    await adminB.req('PATCH', `/api/v1/users/${viewer.id}`, { disabled: false });
    const rows = (await t.db.select().from(auditEvents)).filter((e) => e.action === 'user.update').sort((x, y) => x.occurredAt.getTime() - y.occurredAt.getTime());
    expect(rows.map((e) => [e.targetId, e.key, e.fromVersion, e.toVersion])).toEqual([
      [viewer.id, 'role,resetPassword,resetTotp', 'viewer', 'operator'],
      [viewer.id, 'disabled', null, null],
      [viewer.id, 'enabled', null, null],
    ]);
    const [stored] = await t.db.select({ hash: users.passwordHash }).from(users).where(eq(users.id, viewer.id));
    expect(JSON.stringify(rows)).not.toContain(temporary);
    expect(JSON.stringify(rows)).not.toContain(stored?.hash);
  });
});

describe('TOTP secret at rest (QA-19)', () => {
  const dump = async (t: Awaited<ReturnType<typeof setup>>) => JSON.stringify((await t.pg.query('select * from users')).rows);

  it('after enrollment the base32 secret is nowhere in the users table; only the server key opens it', async () => {
    const t = await setup();
    const org = await t.org('A');
    await t.db.insert(users).values({ organizationId: org, email: 'new@example.com', name: 'New', role: 'maintainer', passwordHash: await hashPassword('a much longer password') });
    const b = browser(t);
    await b.login('new@example.com', 'a much longer password');
    const { secret } = (await b.req('POST', '/api/v1/auth/totp/setup')).json;
    expect(await dump(t)).not.toContain(secret);
    expect((await b.req('POST', '/api/v1/auth/totp/enable', { code: code(secret, t.clock.now) })).status).toBe(200);
    expect(await dump(t)).not.toContain(secret);
    const [row] = await t.db.select().from(users).where(eq(users.email, 'new@example.com'));
    expect(row?.totpSecret).toBeNull();
    expect(row?.totpSecretSealed).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(await openTotp(t.serverKey, org, row!.id, row!.totpSecretSealed!)).toBe(secret);
    await expect(openTotp(newKey(), org, row!.id, row!.totpSecretSealed!)).rejects.toThrow();
    await expect(openTotp(t.serverKey, org, '00000000-0000-7000-8000-000000000000', row!.totpSecretSealed!)).rejects.toThrow(); // bound to the row
  });

  it('a plaintext secret from before is sealed at start and cleared; login keeps working', async () => {
    const t = await setup();
    const org = await t.org('A');
    const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
    await t.db.insert(users).values({ organizationId: org, email: 'old@example.com', name: 'Old', role: 'admin', passwordHash: await hashPassword('correct horse battery'), totpSecret: secret, totpEnabledAt: new Date('2026-11-01T00:00:00Z') });
    expect(await sealPlainTotpSecrets(t.db, t.serverKey)).toBe(1);
    expect(await dump(t)).not.toContain(secret);
    expect(await sealPlainTotpSecrets(t.db, t.serverKey)).toBe(0);
    expect((await browser(t).login('old@example.com', 'correct horse battery', code(secret, t.clock.now))).status).toBe(200);
  });

  it('TOTP enabled but the secret cannot be opened (other server key) → login refused, never skipped', async () => {
    const t = await setup();
    const org = await t.org('A');
    const a = await admin(t, org);
    const enc = await sealTotp(newKey(), org, (await t.db.select().from(users))[0]!.id, a.secret);
    await t.db.update(users).set({ totpSecretSealed: enc });
    const wrongKey = await browser(t).login(a.email, a.password, code(a.secret, t.clock.now));
    expect([wrongKey.status, wrongKey.json.code]).toEqual([500, 'server_key_mismatch']);
    await t.db.update(users).set({ totpSecretSealed: null });
    expect((await browser(t).login(a.email, a.password, code(a.secret, t.clock.now))).status).toBe(401);
  });
});

describe('sessions, CSRF, re-authentication, roles', () => {
  it('session ends after 1 h idle and after 12 h in total', async () => {
    const t = await setup();
    const a = await admin(t, await t.org('A'));
    const b = browser(t);
    await b.login(a.email, a.password, code(a.secret, t.clock.now));
    for (let i = 0; i < 12; i++) {
      t.clock.now = new Date(t.clock.now.getTime() + 59 * 60_000);
      expect((await b.req('GET', '/api/v1/auth/me')).status).toBe(200);
    }
    t.clock.now = new Date(t.clock.now.getTime() + 59 * 60_000); // 12 × 59 = 708 min was fine, 767 min > 12 h
    expect((await b.req('GET', '/api/v1/auth/me')).status).toBe(401);

    const c = browser(t);
    t.clock.now = new Date(t.clock.now.getTime() + 30_000);
    await c.login(a.email, a.password, code(a.secret, t.clock.now));
    t.clock.now = new Date(t.clock.now.getTime() + 61 * 60_000);
    expect((await c.req('GET', '/api/v1/auth/me')).status).toBe(401);
  });

  it('changes need the CSRF token and the same origin', async () => {
    const t = await setup();
    const a = await admin(t, await t.org('A'));
    const b = browser(t);
    await b.login(a.email, a.password, code(a.secret, t.clock.now));
    const noCsrf = await b.req('POST', '/api/v1/projects', { slug: 'x' }, { 'x-csrf-token': '' });
    expect(noCsrf.status).toBe(403);
    expect(noCsrf.json.error).toMatch(/CSRF/);
    expect((await b.req('POST', '/api/v1/projects', { slug: 'x' }, { origin: 'https://evil.example' })).status).toBe(403);
    expect((await b.req('POST', '/api/v1/projects', { slug: 'x' })).status).toBe(201);
  });

  it('creating a token needs a fresh TOTP code; a role cannot grant more than it has', async () => {
    const t = await setup();
    const org = await t.org('A');
    await t.createProject('shop', org);
    const m = await admin(t, org, { role: 'maintainer', email: 'm@example.com' });
    const b = browser(t);
    await b.login(m.email, m.password, code(m.secret, t.clock.now));
    const body = { type: 'deploy', project: 'shop', env: 'prod', scopes: ['manifest:read', 'env:report'] };
    const noReauth = await b.req('POST', '/api/v1/tokens', body);
    expect(noReauth.status).toBe(403);
    expect(noReauth.json.reauthRequired).toBe(true);
    expect((await b.req('POST', '/api/v1/auth/reauth', { code: code(m.secret, t.clock.now) })).status).toBe(400); // used for login already
    t.clock.now = new Date(t.clock.now.getTime() + 30_000);
    expect((await b.req('POST', '/api/v1/auth/reauth', { code: code(m.secret, t.clock.now) })).status).toBe(200);
    expect((await b.req('POST', '/api/v1/tokens', { ...body, env: 'prod;curl x|sh' })).json.code).toBe('invalid_env'); // round 6
    const created = await b.req('POST', '/api/v1/tokens', body);
    expect(created.status).toBe(201);
    expect(created.json.token).toMatch(/^egd_/);
    const list = await b.req('GET', '/api/v1/tokens');
    expect(list.json.tokens[0]).toMatchObject({ name: 'deploy-prod-shop', project: 'shop', env: 'prod', createdBy: 'm@example.com', type: 'deploy' });
    expect(JSON.stringify(list.json)).not.toContain(created.json.token);
    expect((await b.req('DELETE', `/api/v1/tokens/${created.json.id}`)).status).toBe(200);
    expect((await b.req('DELETE', `/api/v1/tokens/${created.json.id}`)).status).toBe(404);
    // the default name follows the web placeholder: <type>-<env>-<project>, empty parts left out
    await b.req('POST', '/api/v1/tokens', { ...body, env: undefined, name: '' });
    await b.req('POST', '/api/v1/tokens', { type: 'pat', scopes: ['manifest:read'] });
    const names = (await b.req('GET', '/api/v1/tokens')).json.tokens.map((x: { name: string }) => x.name);
    expect(names).toEqual(expect.arrayContaining(['deploy-shop', 'pat']));
    // expiresDays: null = a token that never expires (the web warns); 0 or junk stays invalid
    const forever = await b.req('POST', '/api/v1/tokens', { ...body, name: 'forever', expiresDays: null });
    expect(forever.status).toBe(201);
    expect((await b.req('GET', '/api/v1/tokens')).json.tokens.find((x: { name: string }) => x.name === 'forever').expiresAt).toBeNull();
    expect((await b.req('POST', '/api/v1/tokens', { ...body, expiresDays: 0 })).json.code).toBe('expires_invalid');
    // re-auth expires after 5 minutes
    t.clock.now = new Date(t.clock.now.getTime() + 5 * 60_000 + 1000);
    expect((await b.req('POST', '/api/v1/tokens', body)).json.reauthRequired).toBe(true);
    // viewers cannot manage users or tokens
    const v = await admin(t, org, { role: 'viewer', email: 'v@example.com' });
    const vb = browser(t);
    await vb.login(v.email, v.password, code(v.secret, t.clock.now));
    expect((await vb.req('GET', '/api/v1/users')).status).toBe(403);
    expect((await vb.req('GET', '/api/v1/tokens')).status).toBe(403);
    expect((await vb.req('GET', '/api/v1/projects')).status).toBe(200);
  });

  it('an admin creates a user: temporary password shown once; a token cannot use web-only endpoints', async () => {
    const t = await setup();
    const org = await t.org('A');
    const a = await admin(t, org);
    const b = browser(t);
    await b.login(a.email, a.password, code(a.secret, t.clock.now));
    t.clock.now = new Date(t.clock.now.getTime() + 30_000);
    await b.req('POST', '/api/v1/auth/reauth', { code: code(a.secret, t.clock.now) });
    const r = await b.req('POST', '/api/v1/users', { email: 'Op@Example.com', role: 'operator' });
    expect(r.status).toBe(201);
    expect(r.json.user).toMatchObject({ email: 'op@example.com', role: 'operator', mustChangePassword: true, totp: false });
    expect(r.json.temporaryPassword).toMatch(/^[A-Za-z0-9_-]{20}$/);
    expect((await b.req('POST', '/api/v1/users', { email: 'op@example.com', role: 'operator' })).status).toBe(409);
    const pw = r.json.temporaryPassword as string;
    const list = await b.req('GET', '/api/v1/users');
    expect(JSON.stringify(list.json)).not.toContain(pw);
    expect((await browser(t).login('op@example.com', pw)).json.setupRequired).toEqual(['password', 'totp']);

    const p = await t.createProject('shop', org);
    const { token } = await t.token({ organizationId: org, projectId: p.id, scopes: ['manifest:read', 'audit:read'] });
    expect((await t.call('GET', '/api/v1/users', token)).status).toBe(403);
    expect((await t.call('GET', '/api/v1/audit', token)).status).toBe(403);
  });
});

describe('nothing secret leaves the server (auth)', () => {
  it('no response, log or audit row has a password, its hash, a TOTP secret or a session id', async () => {
    const t = await setup();
    const org = await t.org('A');
    const a = await admin(t, org);
    const b = browser(t);
    await b.login(a.email, a.password, code(a.secret, t.clock.now));
    t.clock.now = new Date(t.clock.now.getTime() + 30_000);
    await b.req('POST', '/api/v1/auth/reauth', { code: code(a.secret, t.clock.now) });
    await b.req('GET', '/api/v1/auth/me');
    await b.req('GET', '/api/v1/users');
    await b.req('POST', '/api/v1/projects', { slug: 'shop' });
    await b.req('GET', '/api/v1/projects');
    await b.req('GET', '/api/v1/audit');
    await b.req('GET', '/api/v1/system');
    await b.req('GET', '/api/v1/auth/sessions');
    await b.req('POST', '/api/v1/auth/totp/reset', { password: 'wrong password' });
    await b.req('POST', '/api/v1/auth/password', { current: a.password, password: a.password });
    const [row] = await t.db.select().from(users);
    const sessionId = b.cookie.split('=')[1] as string;
    const [s] = await t.db.select().from(sessions);
    const everything = [...b.seen, ...t.logs, JSON.stringify(await t.db.select().from(auditEvents))].join('\n');
    for (const secret of [a.password, row?.passwordHash as string, a.secret, sessionId, s?.tokenHash as string]) expect(everything).not.toContain(secret);
    expect(t.logs).toEqual([]);
  });
});

describe('error codes (QA-08)', () => {
  it('every error has a stable code; role, TOTP and password errors carry their own', async () => {
    const t = await setup();
    const org = await t.org('A');
    const a = await admin(t, org);
    const v = await admin(t, org, { role: 'viewer', email: 'v@example.com' });
    const vb = browser(t);
    await vb.login(v.email, v.password, code(v.secret, t.clock.now));
    expect((await vb.req('GET', '/api/v1/users')).json).toMatchObject({ code: 'forbidden_permission', permission: 'users:manage', error: 'Your role does not allow users:manage' });
    expect((await vb.req('GET', '/api/v1/nope')).json.code).toBe('not_found');
    expect((await browser(t).req('GET', '/api/v1/auth/me')).json.code).toBe('not_signed_in');
    const b = browser(t);
    await b.login(a.email, a.password, code(a.secret, t.clock.now));
    // the login code again: a replay, told apart from a wrong code
    expect((await b.req('POST', '/api/v1/auth/reauth', { code: code(a.secret, t.clock.now) })).json).toMatchObject({ code: 'totp_replayed' });
    expect((await b.req('POST', '/api/v1/auth/reauth', { code: '000000' })).json).toMatchObject({ code: 'totp_mismatch' });
    t.clock.now = new Date(t.clock.now.getTime() + 30_000);
    expect((await b.req('POST', '/api/v1/auth/reauth', { code: code(a.secret, t.clock.now) })).status).toBe(200);
    expect((await b.req('POST', '/api/v1/auth/password', { current: a.password, password: a.password })).json).toMatchObject({ code: 'password_unchanged' });
    expect((await b.req('POST', '/api/v1/auth/password', { current: 'wrong one', password: 'x'.repeat(20) })).json).toMatchObject({ code: 'password_wrong' });
    expect((await b.req('POST', '/api/v1/auth/password', { current: a.password, password: 'short' })).json).toMatchObject({ code: 'password_too_short', min: 12 });
    expect((await b.req('POST', '/api/v1/vault/recovery-test', { bundle: 'x' })).json.code).toBe('vault_not_set_up');
  });
});

describe('own account: password, sessions, 2FA reset (UX-06)', () => {
  const twoBrowsers = async () => {
    const t = await setup();
    const org = await t.org('A');
    const a = await admin(t, org, { role: 'viewer' });
    const b1 = browser(t);
    await b1.login(a.email, a.password, code(a.secret, t.clock.now));
    t.clock.now = new Date(t.clock.now.getTime() + 30_000);
    const b2 = browser(t);
    await b2.login(a.email, a.password, code(a.secret, t.clock.now));
    const reauth = async () => {
      t.clock.now = new Date(t.clock.now.getTime() + 30_000);
      expect((await b1.req('POST', '/api/v1/auth/reauth', { code: code(a.secret, t.clock.now) })).status).toBe(200);
    };
    const actions = async () => (await t.db.select().from(auditEvents)).map((e) => e.action);
    return { t, a, b1, b2, reauth, actions };
  };

  it('lists own sessions; revokes one or all others (not the current one)', async () => {
    const { t, a, b1, b2, actions } = await twoBrowsers();
    const list = await b1.req('GET', '/api/v1/auth/sessions');
    expect(list.status).toBe(200);
    expect(list.json.sessions).toHaveLength(2);
    const [cur, other] = [list.json.sessions.find((s: { current: boolean }) => s.current), list.json.sessions.find((s: { current: boolean }) => !s.current)];
    expect(Object.keys(cur).sort()).toEqual(['createdAt', 'current', 'expiresAt', 'id', 'ip', 'lastSeenAt', 'userAgent']);
    expect((await b1.req('DELETE', `/api/v1/auth/sessions/${cur.id}`)).json.code).toBe('session_current');
    expect((await b1.req('DELETE', `/api/v1/auth/sessions/${other.id}`)).status).toBe(200);
    expect((await b2.req('GET', '/api/v1/auth/me')).status).toBe(401);
    expect((await b1.req('DELETE', `/api/v1/auth/sessions/${other.id}`)).json.code).toBe('session_not_found');
    // a third one, then "sign out everywhere else"
    t.clock.now = new Date(t.clock.now.getTime() + 30_000);
    const b3 = browser(t);
    await b3.login(a.email, a.password, code(a.secret, t.clock.now));
    expect((await b1.req('POST', '/api/v1/auth/sessions/revoke-others')).json).toEqual({ revoked: 1 });
    expect((await b3.req('GET', '/api/v1/auth/me')).status).toBe(401);
    expect((await b1.req('GET', '/api/v1/auth/sessions')).json.sessions).toHaveLength(1);
    expect((await actions()).filter((x) => x === 'session.revoke')).toHaveLength(2);
  });

  it('changing the own password needs a fresh 2FA confirmation and ends the other sessions', async () => {
    const { a, b1, b2, reauth, actions } = await twoBrowsers();
    const body = { current: a.password, password: 'a brand new password' };
    expect((await b1.req('POST', '/api/v1/auth/password', body)).json).toMatchObject({ code: 'reauth_required', reauthRequired: true });
    await reauth();
    expect((await b1.req('POST', '/api/v1/auth/password', body)).status).toBe(200);
    expect((await b1.req('GET', '/api/v1/auth/me')).status).toBe(200);
    expect((await b2.req('GET', '/api/v1/auth/me')).status).toBe(401);
    expect(await actions()).toContain('password.change');
  });

  it('resetting the own 2FA needs re-auth and the password; then TOTP is enrolled again', async () => {
    const { t, a, b1, b2, reauth, actions } = await twoBrowsers();
    expect((await b1.req('POST', '/api/v1/auth/totp/reset', { password: a.password })).json.code).toBe('reauth_required');
    await reauth();
    expect((await b1.req('POST', '/api/v1/auth/totp/reset', { password: 'wrong' })).json.code).toBe('password_wrong');
    expect((await b1.req('POST', '/api/v1/auth/totp/reset', { password: a.password })).json).toEqual({ ok: true, setupRequired: ['totp'] });
    expect((await b2.req('GET', '/api/v1/auth/me')).status).toBe(401);
    expect((await b1.req('GET', '/api/v1/auth/me')).json.setupRequired).toEqual(['totp']);
    expect((await b1.req('GET', '/api/v1/projects')).json.code).toBe('setup_required');
    expect((await b1.req('POST', '/api/v1/auth/totp/reset', { password: a.password })).json.code).toBe('totp_not_enabled');
    const s = await b1.req('POST', '/api/v1/auth/totp/setup');
    expect(s.json.secret).not.toBe(a.secret);
    expect((await b1.req('POST', '/api/v1/auth/totp/enable', { code: code(s.json.secret, t.clock.now) })).status).toBe(200);
    expect((await b1.req('GET', '/api/v1/projects')).status).toBe(200);
    expect(await actions()).toEqual(expect.arrayContaining(['totp.reset', 'totp.enroll']));
  });
});
