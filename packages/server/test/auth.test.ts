import { Secret, TOTP } from 'otpauth';
import { describe, expect, it } from 'vitest';
import { hashPassword } from '../src/auth.js';
import { auditEvents, sessions, users } from '../src/db/schema.js';
import { setup } from './helpers.js';

const code = (secret: string, at: Date) => new TOTP({ secret: Secret.fromBase32(secret) }).generate({ timestamp: at.getTime() });

/** A browser: keeps the session cookie and the CSRF token. */
function browser(t: Awaited<ReturnType<typeof setup>>, origin = 'https://envguard.test') {
  let cookie = '';
  let csrf = '';
  const seen: string[] = [];
  async function req(method: string, path: string, body?: unknown, extra: Record<string, string> = {}) {
    const res = await t.app.request(`${origin}${path}`, {
      method,
      headers: {
        host: new URL(origin).host,
        ...(cookie ? { cookie } : {}),
        ...(csrf && method !== 'GET' ? { 'x-csrf-token': csrf } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...extra,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0] as string;
    const text = await res.text();
    seen.push(text);
    return { status: res.status, json: text ? (JSON.parse(text) as any) : undefined, setCookie: set };
  }
  return {
    req,
    seen,
    get cookie() {
      return cookie;
    },
    async login(email: string, password: string, totp?: string) {
      const r = await req('POST', '/api/v1/auth/login', { email, password, ...(totp ? { code: totp } : {}) });
      if (r.status === 200) csrf = (await req('GET', '/api/v1/auth/me')).json.csrfToken;
      return r;
    },
  };
}

async function admin(t: Awaited<ReturnType<typeof setup>>, org: string, opts: { totp?: boolean; role?: string; email?: string } = {}) {
  const secret = new Secret({ size: 20 }).base32;
  const email = opts.email ?? 'admin@example.com';
  await t.db.insert(users).values({
    organizationId: org,
    email,
    name: 'Admin',
    role: opts.role ?? 'admin',
    passwordHash: await hashPassword('correct horse battery'),
    ...(opts.totp === false ? {} : { totpSecret: secret, totpEnabledAt: new Date('2026-11-01T00:00:00Z') }),
  });
  return { email, password: 'correct horse battery', secret };
}

describe('login and first-login setup', () => {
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
    expect((await b.req('GET', '/api/v1/auth/me')).json.setupRequired).toEqual([]);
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
    const created = await b.req('POST', '/api/v1/tokens', body);
    expect(created.status).toBe(201);
    expect(created.json.token).toMatch(/^egd_/);
    const list = await b.req('GET', '/api/v1/tokens');
    expect(list.json.tokens[0]).toMatchObject({ project: 'shop', env: 'prod', createdBy: 'm@example.com', type: 'deploy' });
    expect(JSON.stringify(list.json)).not.toContain(created.json.token);
    expect((await b.req('DELETE', `/api/v1/tokens/${created.json.id}`)).status).toBe(200);
    expect((await b.req('DELETE', `/api/v1/tokens/${created.json.id}`)).status).toBe(404);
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
    const [row] = await t.db.select().from(users);
    const sessionId = b.cookie.split('=')[1] as string;
    const [s] = await t.db.select().from(sessions);
    const everything = [...b.seen, ...t.logs, JSON.stringify(await t.db.select().from(auditEvents))].join('\n');
    for (const secret of [a.password, row?.passwordHash as string, a.secret, sessionId, s?.tokenHash as string]) expect(everything).not.toContain(secret);
    expect(t.logs).toEqual([]);
  });
});
