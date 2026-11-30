import { randomUUID } from 'node:crypto';
import sodium from 'libsodium-wrappers';
import { and, eq } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { auditEvents, customers, identities, organizations, projects, roleGrants, sessions, ssoProviders, users } from '../../../packages/server/src/db/schema.js';
import type { ServerExtension } from '../../../packages/server/src/edition.js';
import { setup } from '../../../packages/server/test/helpers.js';
import { admin, code } from '../../../packages/server/test/session.js';
import { grantRoutes } from '../src/grants.js';
import { SSO_PUBLIC, SSO_SIGN_IN, mapGroups, safeReturn, ssoRoutes } from '../src/sso.js';
import { fakeIdp, type Tweak, type Who } from './fake-idp.js';

beforeAll(async () => {
  await sodium.ready;
});
const ORIGIN = 'https://envguard.test';

/** A browser with a real cookie jar (the SSO flow cookie and the session cookie live side by side). */
function agent(app: { request: (input: string, init?: RequestInit) => Response | Promise<Response> }) {
  const jar = new Map<string, string>();
  let csrf = '';
  const seen: string[] = [];
  async function req(method: string, path: string, body?: unknown) {
    const res = await app.request(`${ORIGIN}${path}`, {
      method,
      headers: {
        host: 'envguard.test',
        ...(jar.size ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } : {}),
        ...(csrf && method !== 'GET' ? { 'x-csrf-token': csrf } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    for (const sc of res.headers.getSetCookie()) {
      const [kv = '', ...attrs] = sc.split(';');
      const i = kv.indexOf('=');
      const [k, v] = [kv.slice(0, i), kv.slice(i + 1)];
      if (!v || attrs.some((a) => /max-age=0/i.test(a.trim()))) jar.delete(k);
      else jar.set(k, v);
    }
    const text = await res.text();
    seen.push(text, res.headers.get('location') ?? '');
    return { status: res.status, location: res.headers.get('location') ?? '', json: text && text.startsWith('{') ? (JSON.parse(text) as any) : undefined };
  }
  return {
    req, jar, seen,
    async refreshCsrf() {
      csrf = (await req('GET', '/api/v1/auth/me')).json?.csrfToken ?? '';
    },
    async login(email: string, password: string, totp: string) {
      const r = await req('POST', '/api/v1/auth/login', { email, password, code: totp });
      if (r.status === 200) await this.refreshCsrf();
      return r;
    },
  };
}

const beforeSync: { run?: (() => Promise<void>) | undefined } = {};
/** Every audit write in order, and whether it went into a transaction. */
const audited: { action: string; inTx: boolean }[] = [];

async function world(opts: { license?: 'valid' | 'expired' | 'none'; provider?: Record<string, unknown>; issuer?: string } = {}) {
  const idp = await fakeIdp(opts.issuer);
  const lic = { state: opts.license ?? 'valid' };
  const ext: ServerExtension = {
    edition: () => ({ edition: lic.state === 'none' ? 'community' : 'enterprise', license: { state: lic.state as 'valid' } }),
    routes(app, ctx) {
      // a one-shot hook that runs between the sign-in's user lookup and the sync transaction (prepareAudit is called right there)
      const prepare = ctx.prepareAudit;
      (ctx as { prepareAudit: typeof prepare }).prepareAudit = async (at) => {
        const run = beforeSync.run;
        beforeSync.run = undefined;
        await run?.();
        return prepare(at);
      };
      const audit = ctx.audit;
      (ctx as { audit: typeof audit }).audit = async (e, tx) => {
        audited.push({ action: e.action, inTx: tx !== undefined });
        return audit(e, tx);
      };
      grantRoutes(app, ctx);
      ssoRoutes(app, ctx, { fetch: idp.fetch });
    },
    publicPath: SSO_PUBLIC,
    signInPath: SSO_SIGN_IN,
  };
  const t = await setup(new Date(), undefined, { extension: ext, publicUrl: ORIGIN });
  const org = await t.org('A');
  await t.createProject('shop', org);
  const a = await admin(t, org);
  const ab = agent(t.app);
  await ab.login(a.email, a.password, code(a.secret, t.clock.now));
  const later = () => (t.clock.now = new Date(t.clock.now.getTime() + 31_000));
  const reauth = async () => {
    later();
    expect((await ab.req('POST', '/api/v1/auth/reauth', { code: code(a.secret, t.clock.now) })).status).toBe(200);
  };
  await reauth();
  const created = await ab.req('POST', '/api/v1/sso/providers', {
    slug: 'corp', name: 'Corp IdP', issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret,
    roleMap: [{ group: 'eg-maint', role: 'maintainer' }, { group: 'eg-view', role: 'viewer' }], ...opts.provider,
  });
  expect(created.status).toBe(201);
  /** The whole browser round trip: start → IdP → callback. Returns the final redirect. */
  const signIn = async (b: ReturnType<typeof agent>, who: Who, tweak: Tweak = {}, query = '') => {
    const start = await b.req('GET', `/api/v1/auth/sso/corp/start${query}`);
    if (!start.location.startsWith(idp.issuer)) return start;
    const callback = idp.authorize(start.location, who, tweak);
    return { ...(await b.req('GET', callback)), callback, authorizeUrl: start.location };
  };
  /** Links the signed-in agent's own IdP account: POST (2FA-confirmed) → IdP → callback. */
  const link = async (b: ReturnType<typeof agent>, who: Who) => {
    const r = await b.req('POST', '/api/v1/sso/link', { slug: 'corp', return: '/users' });
    if (r.status !== 200) return { ...r, location: '' };
    return b.req('GET', idp.authorize(r.json.location, who));
  };
  return { ...t, idp, lic, org, a, ab, reauth, signIn, link, providerId: created.json.provider.id as string };
}
const errorOf = (location: string) => new URL(location, ORIGIN).searchParams.get('sso_error');
const dev: Who = { sub: 'idp-user-1', email: 'Dev@Corp.test', email_verified: true, name: 'Dev Eloper', groups: ['eg-maint'] };

describe('SSO sign-in', () => {
  it('first sign-in creates the account (role from the IdP group), later ones find it by sub; no local 2FA steps', async () => {
    const w = await world();
    const b = agent(w.app);
    const r = await w.signIn(b, dev);
    expect(r.status).toBe(302);
    expect(r.location).toBe('/');
    const me = await b.req('GET', '/api/v1/auth/me');
    expect(me.json).toMatchObject({ user: { email: 'dev@corp.test', name: 'Dev Eloper', role: 'maintainer' }, setupRequired: [], signInMethod: 'sso', totp: false });
    // same sub, new groups: same account, role follows the groups
    const b2 = agent(w.app);
    await w.signIn(b2, { ...dev, email: 'renamed@corp.test', groups: ['eg-view'] });
    expect((await b2.req('GET', '/api/v1/auth/me')).json.user).toMatchObject({ email: 'dev@corp.test', role: 'viewer' });
    expect(await w.db.select().from(users).where(eq(users.email, 'dev@corp.test'))).toHaveLength(1);
    const actions = (await w.db.select().from(auditEvents)).map((e) => [e.action, e.key]);
    expect(actions).toEqual(expect.arrayContaining([['user.create', 'sso:corp'], ['login', 'sso:corp'], ['user.update', 'role']]));
  });

  it('an issuer with a path and a trailing slash (authentik, Auth0) is kept exactly – discovery must match it', async () => {
    const w = await world({ issuer: 'https://idp.test/application/o/envguard/' });
    expect((await w.ab.req('GET', '/api/v1/sso')).json.providers[0].issuer).toBe('https://idp.test/application/o/envguard/');
    const b = agent(w.app);
    const r = await w.signIn(b, dev);
    expect([r.status, errorOf(r.location)]).toEqual([302, null]);
    expect((await b.req('GET', '/api/v1/auth/me')).json.user.email).toBe('dev@corp.test');
  });

  it('the authorization request uses PKCE S256, state and nonce, and the registered redirect URI', async () => {
    const w = await world();
    const start = await agent(w.app).req('GET', '/api/v1/auth/sso/corp/start');
    const u = new URL(start.location);
    expect(u.searchParams.get('redirect_uri')).toBe(`${ORIGIN}/api/v1/auth/sso/corp/callback`);
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    for (const k of ['state', 'nonce', 'code_challenge']) expect(u.searchParams.get(k)).toMatch(/^[A-Za-z0-9_-]{20,}$/);
    expect(u.searchParams.get('scope')).toBe('openid email profile');
  });

  it('no matching group and no default role: no account; with a default role: that role', async () => {
    const w = await world();
    const r = await w.signIn(agent(w.app), { ...dev, groups: ['other'] });
    expect(errorOf(r.location)).toBe('sso_no_access');
    expect(await w.db.select().from(users).where(eq(users.email, 'dev@corp.test'))).toHaveLength(0);
    const w2 = await world({ provider: { defaultRole: 'viewer' } });
    const b = agent(w2.app);
    await w2.signIn(b, { ...dev, groups: [] });
    expect((await b.req('GET', '/api/v1/auth/me')).json.user.role).toBe('viewer');
  }, 15_000); // two servers in one test

  it('refuses replayed and forged callbacks, wrong nonce, audience, issuer and expired tokens – without relaying IdP errors', async () => {
    const w = await world();
    const b = agent(w.app);
    const ok = await w.signIn(b, dev);
    expect(ok.location).toBe('/');
    // the same callback again: the flow cookie is single-use
    expect(errorOf((await b.req('GET', (ok as { callback: string }).callback)).location)).toBe('sso_state_invalid');
    // a callback without the flow cookie (another browser, login CSRF)
    const other = agent(w.app);
    const start = await b.req('GET', '/api/v1/auth/sso/corp/start');
    expect(errorOf((await other.req('GET', w.idp.authorize(start.location, dev))).location)).toBe('sso_state_invalid');
    // wrong state with the right cookie
    const s2 = await b.req('GET', '/api/v1/auth/sso/corp/start');
    const cb = w.idp.authorize(s2.location, dev).replace(/state=[^&]+/, 'state=forged');
    expect(errorOf((await b.req('GET', cb)).location)).toBe('sso_failed');
    for (const tweak of [{ nonce: 'other' }, { aud: 'someone-else' }, { iss: 'https://evil.test' }, { exp: Math.floor(Date.now() / 1000) - 600 }, { foreignKey: true }] as Tweak[]) {
      const r = await w.signIn(agent(w.app), { ...dev, sub: `x-${JSON.stringify(tweak)}` }, tweak);
      expect(errorOf(r.location), JSON.stringify(tweak)).toBe('sso_failed');
    }
    expect(b.seen.join('\n')).not.toContain('leaky detail');
  });

  it('an unknown provider, a missing licence and a missing ENVGUARD_PUBLIC_URL never start a flow', async () => {
    const w = await world();
    expect(errorOf((await agent(w.app).req('GET', '/api/v1/auth/sso/nope/start')).location)).toBe('sso_provider_unknown');
    w.lic.state = 'none';
    expect(errorOf((await agent(w.app).req('GET', '/api/v1/auth/sso/corp/start')).location)).toBe('enterprise_required');
    expect((await agent(w.app).req('GET', '/api/v1/auth/sso/providers')).json).toEqual({ providers: [] });
    w.lic.state = 'expired'; // expired: sign-in keeps working
    expect((await w.signIn(agent(w.app), dev)).location).toBe('/');
    expect((await agent(w.app).req('GET', '/api/v1/auth/sso/providers')).json).toEqual({ providers: [{ slug: 'corp', name: 'Corp IdP' }] });
  });

  it('e-mail linking: off by default; on only with a verified e-mail; never into an admin', async () => {
    const w = await world();
    await admin(w, w.org, { role: 'operator', email: 'dev@corp.test' });
    expect(errorOf((await w.signIn(agent(w.app), dev)).location)).toBe('sso_email_taken');
    // the admin's own e-mail: told to link from Users even with linking off; an unverified claim still learns nothing
    expect(errorOf((await w.signIn(agent(w.app), { ...dev, sub: 'admin-sub', email: 'admin@example.com' })).location)).toBe('sso_link_admin');
    expect(errorOf((await w.signIn(agent(w.app), { ...dev, sub: 'admin-sub', email: 'admin@example.com', email_verified: false })).location)).toBe('sso_email_taken');
    await w.reauth();
    await w.ab.req('PATCH', `/api/v1/sso/providers/${w.providerId}`, { linkByEmail: true });
    expect(errorOf((await w.signIn(agent(w.app), { ...dev, email_verified: false })).location)).toBe('sso_email_taken');
    const b = agent(w.app);
    expect((await w.signIn(b, dev)).location).toBe('/');
    expect((await b.req('GET', '/api/v1/auth/me')).json.user).toMatchObject({ email: 'dev@corp.test', role: 'maintainer' });
    expect((await w.db.select().from(auditEvents)).some((e) => e.action === 'sso.link')).toBe(true);
    expect(errorOf((await w.signIn(agent(w.app), { ...dev, sub: 'other-sub', email: 'admin@example.com' })).location)).toBe('sso_link_admin');
  });

  it('SEC-31/32: an account the IdP provisioned (SCIM) links by a trusted e-mail only, only at its first SSO sign-in', async () => {
    const w = await world();
    await w.db.insert(users).values({ organizationId: w.org, email: 'dev@corp.test', name: 'Dev', role: 'viewer', passwordHash: 'x', scimExternalId: 'aad-1' });
    // an unverified claim (no "trust e-mail" switch) decides nothing – not a link, not a new account
    expect(errorOf((await w.signIn(agent(w.app), { ...dev, email_verified: false })).location)).toBe('sso_email_taken');
    expect(errorOf((await w.signIn(agent(w.app), { sub: 'new-1', email: 'new@corp.test', email_verified: false })).location)).toBe('sso_email_unverified');
    const b = agent(w.app);
    expect((await w.signIn(b, dev)).location).toBe('/'); // verified
    expect((await b.req('GET', '/api/v1/auth/me')).json.user.email).toBe('dev@corp.test');
    // a second IdP account with the same (verified) e-mail is not linked to the already linked account
    expect(errorOf((await w.signIn(agent(w.app), { ...dev, sub: 'mallory' })).location)).toBe('sso_email_taken');
    // Entra ID sends no email_verified: the admin says the IdP vouches for e-mails
    await w.reauth();
    await w.ab.req('PATCH', `/api/v1/sso/providers/${w.providerId}`, { trustEmail: true });
    expect((await w.signIn(agent(w.app), { sub: 'new-2', email: 'entra@corp.test', groups: ['eg-view'] })).location).toBe('/');
  });

  it('SEC-34: a provider with linked accounts cannot be repointed to another IdP; disabling it ends its sessions', async () => {
    const w = await world();
    const b = agent(w.app);
    await w.signIn(b, dev);
    await w.reauth();
    expect((await w.ab.req('PATCH', `/api/v1/sso/providers/${w.providerId}`, { issuer: 'https://other.test' })).json.code).toBe('sso_provider_in_use');
    expect((await b.req('GET', '/api/v1/auth/me')).status).toBe(200);
    expect((await w.ab.req('PATCH', `/api/v1/sso/providers/${w.providerId}`, { enabled: false })).status).toBe(200);
    expect((await b.req('GET', '/api/v1/auth/me')).status).toBe(401);
  });

  it('SEC-33: with an expired licence the risky things can still be switched off', async () => {
    const w = await world();
    w.lic.state = 'expired';
    expect((await w.ab.req('PATCH', `/api/v1/sso/providers/${w.providerId}`, { linkByEmail: true })).json.code).toBe('license_expired');
    expect((await w.ab.req('PATCH', `/api/v1/sso/providers/${w.providerId}`, { enabled: false })).status).toBe(200);
    expect((await w.ab.req('DELETE', `/api/v1/sso/providers/${w.providerId}`)).status).toBe(200);
  });

  it('SEC-35: "SSO only" refuses a reset that would lock a non-admin out; switching it on ends password sessions', async () => {
    const w = await world();
    const op = await admin(w, w.org, { role: 'operator', email: 'op@example.com' });
    const ob = agent(w.app);
    await ob.login(op.email, op.password, code(op.secret, w.clock.now));
    // link the admin and switch "SSO only" on from an SSO session
    await w.reauth();
    await w.link(w.ab, { sub: 'admin-sub-2', email: 'admin@example.com', email_verified: true });
    const as = agent(w.app);
    await w.signIn(as, { sub: 'admin-sub-2' });
    await as.refreshCsrf();
    await w.signIn(as, { sub: 'admin-sub-2' }, { auth_time: Math.floor(w.clock.now.getTime() / 1000) }, '?reauth=1&return=%2F');
    expect((await as.req('PUT', '/api/v1/sso/enforce', { enforced: true })).status).toBe(200);
    expect((await ob.req('GET', '/api/v1/auth/me')).status).toBe(401); // password session ended
    const opId = (await as.req('GET', '/api/v1/users')).json.users.find((u: { email: string }) => u.email === 'op@example.com').id;
    expect((await as.req('PATCH', `/api/v1/users/${opId}`, { resetPassword: true })).json.code).toBe('sso_enforced_reset');
    // F3: demoting an admin in the same request is not a way around it; a demoted admin loses password sessions
    const a2 = await admin(w, w.org, { email: 'a2@example.com' });
    const a2b = agent(w.app);
    await a2b.login(a2.email, a2.password, code(a2.secret, w.clock.now));
    const a2Id = (await as.req('GET', '/api/v1/users')).json.users.find((u: { email: string }) => u.email === 'a2@example.com').id;
    expect((await as.req('PATCH', `/api/v1/users/${a2Id}`, { role: 'viewer', resetPassword: true })).json.code).toBe('sso_enforced_reset');
    expect((await as.req('PATCH', `/api/v1/users/${a2Id}`, { role: 'viewer' })).status).toBe(200);
    expect((await a2b.req('GET', '/api/v1/auth/me')).status).toBe(401);
  });

  it('F2: a 2FA reset from an SSO session is refused (it would remove the identity the session stands on)', async () => {
    const w = await world();
    await w.reauth();
    await w.link(w.ab, { sub: 'admin-sub', email: 'admin@example.com', email_verified: true });
    const as = agent(w.app);
    await w.signIn(as, { sub: 'admin-sub' });
    await as.refreshCsrf();
    expect((await as.req('POST', '/api/v1/auth/totp/reset', { password: w.a.password })).json.code).toBe('sso_session_reset');
  });

  it('re-authentication must come back with the identity the SSO session signed in with, not another linked one', async () => {
    const w = await world();
    await w.reauth();
    // a second provider at the same IdP (another app registration)
    expect((await w.ab.req('POST', '/api/v1/sso/providers', { slug: 'corp2', name: 'Corp 2', issuer: w.idp.issuer, clientId: w.idp.clientId, clientSecret: w.idp.clientSecret })).status).toBe(201);
    const b = agent(w.app);
    await w.signIn(b, dev); // session via corp
    await b.refreshCsrf();
    await w.signIn(b, dev, { auth_time: Math.floor(w.clock.now.getTime() / 1000) }, '?reauth=1&return=%2F');
    expect((await b.req('POST', '/api/v1/sso/link', { slug: 'corp2' })).status).toBe(200);
    const linkStart = await b.req('POST', '/api/v1/sso/link', { slug: 'corp2', return: '/' });
    await b.req('GET', w.idp.authorize(linkStart.json.location, { sub: 'dev-other-app' }));
    // re-auth through corp2 (the other identity of the same user) does not confirm the corp session
    const s = await b.req('GET', '/api/v1/auth/sso/corp2/start?reauth=1&return=%2F');
    const r = await b.req('GET', w.idp.authorize(s.location, { sub: 'dev-other-app' }, { auth_time: Math.floor(w.clock.now.getTime() / 1000) }));
    expect(errorOf(r.location)).toBe('sso_reauth_mismatch');
  });

  it('SEC-30: an SSO session cannot enrol TOTP without a fresh IdP confirmation (else a stolen cookie passes every reauth)', async () => {
    const w = await world();
    const b = agent(w.app);
    await w.signIn(b, dev);
    await b.refreshCsrf();
    expect((await b.req('POST', '/api/v1/auth/totp/setup')).json.code).toBe('reauth_required');
    expect((await b.req('POST', '/api/v1/auth/totp/enable', { code: '123456' })).json.code).toBe('reauth_required');
    await w.signIn(b, dev, { auth_time: Math.floor(w.clock.now.getTime() / 1000) }, '?reauth=1&return=%2F');
    expect((await b.req('POST', '/api/v1/auth/totp/setup')).status).toBe(200);
  });

  it('a disabled account cannot sign in through SSO', async () => {
    const w = await world();
    const b = agent(w.app);
    await w.signIn(b, dev);
    await w.db.update(users).set({ disabledAt: new Date() }).where(eq(users.email, 'dev@corp.test'));
    expect(errorOf((await w.signIn(agent(w.app), dev)).location)).toBe('sso_user_disabled');
  });

  it('the provider list is a page load, not a sign-in attempt: no rate limit; start is limited', async () => {
    const w = await world();
    const b = agent(w.app);
    for (let i = 0; i < 40; i++) expect((await b.req('GET', '/api/v1/auth/sso/providers')).status).toBe(200);
    const codes = [];
    for (let i = 0; i < 35; i++) codes.push((await b.req('GET', '/api/v1/auth/sso/corp/start')).status);
    expect(codes).toContain(429);
  });

  it('only same-site return paths', () => {
    for (const bad of ['//evil.test', 'https://evil.test', '/\\evil.test', '/api/v1/tokens', 'javascript:alert(1)', '', undefined, '/./api/v1/tokens', '/x/../api/v1/tokens', '/%2e/api/v1/tokens', '/..']) expect(safeReturn(bad), String(bad)).toBe('/');
    expect(safeReturn('/vault?project=shop')).toBe('/vault?project=shop');
    const none = new Map<string, string>();
    expect(mapGroups([{ group: 'a', role: 'viewer' }, { group: 'b', role: 'maintainer' }], ['a', 'b'], none).role).toBe('maintainer');
    expect(mapGroups([{ group: 'a', role: 'viewer' }], 'a', none).role).toBe('viewer');
    expect(mapGroups([{ group: 'a', role: 'viewer' }], null, none)).toEqual({ role: null, customerGrants: [], anyMatch: false });
    // several rules on one customer: the highest role; a rule for an unknown customer counts for nothing
    const cs = new Map([['acme', 'id-acme']]);
    const rules = [{ group: 'a', role: 'viewer', customer: 'acme' }, { group: 'b', role: 'operator', customer: 'acme' }, { group: 'a', role: 'maintainer', customer: 'gone' }] as const;
    expect(mapGroups(rules, ['a', 'b'], cs)).toEqual({ role: null, customerGrants: [{ customerId: 'id-acme', role: 'operator' }], anyMatch: true });
    expect(mapGroups(rules.slice(2), ['a'], cs).anyMatch).toBe(false);
  });

  it('a password sign-in of the same account still needs the local 2FA setup; a reset drops the SSO link (SEC-25)', async () => {
    const w = await world();
    await w.signIn(agent(w.app), dev);
    const [u] = await w.db.select().from(users).where(eq(users.email, 'dev@corp.test'));
    await w.reauth();
    const reset = await w.ab.req('PATCH', `/api/v1/users/${u?.id}`, { resetPassword: true });
    expect(await w.db.select().from(identities).where(eq(identities.userId, u?.id as string))).toHaveLength(0);
    expect(errorOf((await w.signIn(agent(w.app), dev)).location)).toBe('sso_email_taken'); // a new link needs the user again
    const local = await agent(w.app).req('POST', '/api/v1/auth/login', { email: 'dev@corp.test', password: reset.json.temporaryPassword });
    expect(local.json.setupRequired).toEqual(['password', 'totp']);
  });
});

describe('SSO re-authentication and linking', () => {
  it('reauth: max_age=0, the same identity, fresh auth_time; then sensitive actions work', async () => {
    const w = await world();
    const b = agent(w.app);
    await w.signIn(b, dev);
    await b.refreshCsrf();
    expect((await b.req('POST', '/api/v1/tokens', { type: 'deploy', project: 'shop', scopes: ['manifest:read'] })).json.code).toBe('reauth_required');
    const r = await w.signIn(b, dev, {}, '?reauth=1&return=%2Ftokens');
    expect(new URL((r as { authorizeUrl: string }).authorizeUrl).searchParams.get('max_age')).toBe('0');
    expect(r.location).toBe('/tokens');
    expect((await b.req('POST', '/api/v1/tokens', { type: 'deploy', project: 'shop', scopes: ['manifest:read'] })).status).toBe(201);
    // another IdP account cannot confirm this session
    const b2 = agent(w.app);
    await w.signIn(b2, { ...dev, sub: 'idp-user-2', email: 'two@corp.test' });
    expect(errorOf((await w.signIn(b2, dev, {}, '?reauth=1&return=%2F')).location)).toBe('sso_reauth_mismatch');
    // an old authentication is not a re-authentication
    expect(['sso_failed', 'sso_reauth_stale']).toContain(errorOf((await w.signIn(b, dev, { auth_time: Math.floor(Date.now() / 1000) - 3600 }, '?reauth=1&return=%2F')).location));
  });

  it('an admin links their own account, signs in through SSO and only then may enforce SSO; local sign-in then stays for admins only', async () => {
    const w = await world();
    await w.reauth();
    expect((await w.ab.req('PUT', '/api/v1/sso/enforce', { enforced: true })).json.code).toBe('sso_enforce_needs_sso_session');
    // linking adds a way in: like a passkey it needs a fresh 2FA confirmation (and a CSRF-checked POST)
    w.clock.now = new Date(w.clock.now.getTime() + 6 * 60_000);
    expect((await w.ab.req('POST', '/api/v1/sso/link', { slug: 'corp' })).json.code).toBe('reauth_required');
    await w.reauth();
    const linked = await w.link(w.ab, { sub: 'admin-sub', email: 'admin@corp.test', email_verified: true });
    expect(linked.location).toBe('/users');
    // the same IdP account cannot be linked to someone else
    const op = await admin(w, w.org, { role: 'operator', email: 'op@example.com' });
    const ob = agent(w.app);
    await ob.login(op.email, op.password, code(op.secret, w.clock.now));
    w.clock.now = new Date(w.clock.now.getTime() + 31_000);
    await ob.req('POST', '/api/v1/auth/reauth', { code: code(op.secret, w.clock.now) });
    expect(errorOf((await w.link(ob, { sub: 'admin-sub' })).location)).toBe('sso_identity_taken');
    // admin signs in through SSO (role untouched by groups), switches enforcement on
    const sso = agent(w.app);
    await w.signIn(sso, { sub: 'admin-sub', email: 'admin@corp.test', groups: ['eg-view'] });
    await sso.refreshCsrf();
    expect((await sso.req('GET', '/api/v1/auth/me')).json.user.role).toBe('admin');
    // (the test clock ran ahead of real time above – the IdP authenticates "now" on the server's clock)
    expect((await w.signIn(sso, { sub: 'admin-sub' }, { auth_time: Math.floor(w.clock.now.getTime() / 1000) }, '?reauth=1&return=%2F')).location).toBe('/');
    expect((await sso.req('PUT', '/api/v1/sso/enforce', { enforced: true })).json).toEqual({ enforced: true });
    expect((await agent(w.app).req('POST', '/api/v1/auth/login', { email: op.email, password: op.password, code: code(op.secret, w.clock.now) })).json.code).toBe('sso_required');
    w.clock.now = new Date(w.clock.now.getTime() + 60_000); // a fresh TOTP step (each code works once)
    expect((await agent(w.app).login(w.a.email, w.a.password, code(w.a.secret, w.clock.now))).status).toBe(200);
    // Community: nothing is enforced any more
    w.lic.state = 'none';
    const [o] = await w.db.select().from(organizations);
    expect(o?.ssoEnforcedAt).not.toBeNull();
    w.clock.now = new Date(w.clock.now.getTime() + 60_000);
    expect((await agent(w.app).req('POST', '/api/v1/auth/login', { email: op.email, password: op.password, code: code(op.secret, w.clock.now) })).status).toBe(200);
  });
});

describe('SSO sign-out', () => {
  it('ends the session here and sends the browser to the IdP end-session URL (id_token_hint, post-logout URI)', async () => {
    const w = await world();
    const b = agent(w.app);
    await w.signIn(b, dev);
    await b.refreshCsrf();
    const r = await b.req('POST', '/api/v1/sso/logout');
    expect(r.status).toBe(200);
    const u = new URL(r.json.location);
    expect(`${u.origin}${u.pathname}`).toBe(`${w.idp.issuer}/logout`);
    expect(Object.fromEntries(u.searchParams)).toEqual({ post_logout_redirect_uri: `${ORIGIN}/`, id_token_hint: w.idp.issued.at(-1), client_id: w.idp.clientId });
    expect((await b.req('GET', '/api/v1/auth/me')).status).toBe(401);
    // the sealed ID token is dropped with the session
    const ssoSessions = await w.db.select().from(sessions).where(eq(sessions.method, 'sso'));
    expect(ssoSessions.map((s) => [Boolean(s.revokedAt), s.idTokenSealed])).toEqual([[true, null]]);
    expect((await w.db.select().from(auditEvents)).some((e) => e.action === 'logout')).toBe(true);
    // the provider shows the URI to register at the IdP
    expect((await w.ab.req('GET', '/api/v1/sso')).json.providers[0].postLogoutRedirectUri).toBe(`${ORIGIN}/`);
  });

  it('a password session or a disabled provider: local sign-out only; no CSRF token: refused', async () => {
    const w = await world();
    const b = agent(w.app);
    await w.signIn(b, dev);
    expect((await b.req('POST', '/api/v1/sso/logout')).status).toBe(403); // no CSRF token yet
    await b.refreshCsrf();
    await w.db.update(ssoProviders).set({ enabled: false });
    expect((await b.req('POST', '/api/v1/sso/logout')).json).toEqual({ ok: true, location: null });
    expect((await w.ab.req('POST', '/api/v1/sso/logout')).json).toEqual({ ok: true, location: null });
    expect((await w.ab.req('GET', '/api/v1/auth/me')).status).toBe(401);
  });
});

describe('SSO configuration', () => {
  it('validates input; the client secret is sealed and never returned; changes are audited; expired licence = read-only', async () => {
    const w = await world();
    await w.reauth();
    for (const [field, value] of [['issuer', 'http://idp.test'], ['issuer', 'https://u:p@idp.test'], ['slug', 'Corp!'], ['roleMap', [{ group: 'x', role: 'admin' }]], ['defaultRole', 'admin']] as const) {
      const r = await w.ab.req('POST', '/api/v1/sso/providers', { slug: 'x2', name: 'X', issuer: 'https://x.test', clientId: 'c', clientSecret: 's', [field]: value });
      expect(r.json, `${field}=${JSON.stringify(value)}`).toMatchObject({ code: 'sso_field_invalid', field });
    }
    expect((await w.ab.req('POST', '/api/v1/sso/providers', { slug: 'corp', name: 'X', issuer: 'https://x.test', clientId: 'c', clientSecret: 's' })).json.code).toBe('sso_slug_taken');
    const list = await w.ab.req('GET', '/api/v1/sso');
    expect(list.json.providers[0]).toMatchObject({ slug: 'corp', hasSecret: true, redirectUri: `${ORIGIN}/api/v1/auth/sso/corp/callback` });
    // a new secret replaces the old one; sign-in still works with the right one
    expect((await w.ab.req('PATCH', `/api/v1/sso/providers/${w.providerId}`, { clientSecret: 'wrong-secret' })).status).toBe(200);
    expect(errorOf((await w.signIn(agent(w.app), dev)).location)).toBe('sso_failed');
    await w.ab.req('PATCH', `/api/v1/sso/providers/${w.providerId}`, { clientSecret: w.idp.clientSecret });
    expect((await w.signIn(agent(w.app), dev)).location).toBe('/');
    const [row] = await w.db.select().from(ssoProviders);
    expect(row?.clientSecretSealed).not.toContain(w.idp.clientSecret);
    w.lic.state = 'expired';
    expect((await w.ab.req('PATCH', `/api/v1/sso/providers/${w.providerId}`, { name: 'Y' })).json.code).toBe('license_expired');
    expect((await w.ab.req('GET', '/api/v1/sso')).status).toBe(200);
    w.lic.state = 'valid';
    expect((await w.ab.req('DELETE', `/api/v1/sso/providers/${w.providerId}`)).status).toBe(200);
    expect(await w.db.select().from(identities)).toHaveLength(0);
    const audit = (await w.db.select().from(auditEvents)).map((e) => e.action);
    expect(audit).toEqual(expect.arrayContaining(['sso.provider.set', 'sso.provider.remove']));
  });

  it('a provider needs ENVGUARD_PUBLIC_URL; only system:manage configures', async () => {
    const t = await setup(new Date(), undefined, { extension: { edition: () => ({ edition: 'enterprise', license: { state: 'valid' } }), routes: (app, ctx) => ssoRoutes(app, ctx), publicPath: SSO_PUBLIC } });
    const org = await t.org('A');
    const a = await admin(t, org);
    const b = agent(t.app);
    await b.login(a.email, a.password, code(a.secret, t.clock.now));
    t.clock.now = new Date(t.clock.now.getTime() + 31_000);
    await b.req('POST', '/api/v1/auth/reauth', { code: code(a.secret, t.clock.now) });
    expect((await b.req('POST', '/api/v1/sso/providers', { slug: 'corp', name: 'X', issuer: 'https://x.test', clientId: 'c', clientSecret: 's' })).json.code).toBe('sso_public_url_missing');
    const m = await admin(t, org, { role: 'maintainer', email: 'm@example.com' });
    const mb = agent(t.app);
    await mb.login(m.email, m.password, code(m.secret, t.clock.now));
    expect((await mb.req('GET', '/api/v1/sso')).status).toBe(403);
  });

  it('client secret, ID tokens and codes never reach responses, logs or the audit', async () => {
    const w = await world();
    const b = agent(w.app);
    const r = await w.signIn(b, dev);
    await w.ab.req('GET', '/api/v1/sso');
    const everything = [...b.seen, ...w.ab.seen, ...w.logs, JSON.stringify(await w.db.select().from(auditEvents)), JSON.stringify(await w.db.select().from(sessions))].join('\n');
    expect(everything).not.toContain(w.idp.clientSecret);
    for (const t of w.idp.issued) expect(everything).not.toContain(t.split('.')[2]);
    expect(everything).not.toContain(new URL((r as { callback: string }).callback, ORIGIN).searchParams.get('code'));
  });
});

describe('SSO groups → customer grants', () => {
  const GLOBAL = [{ group: 'eg-maint', role: 'maintainer' }, { group: 'eg-view', role: 'viewer' }];
  /** Customer acme owns shop; group cust-acme gives operator on acme. */
  async function acme(opts: Parameters<typeof world>[0] = {}) {
    const w = await world(opts);
    expect((await w.ab.req('POST', '/api/v1/customers', { slug: 'acme', name: 'ACME' })).status).toBe(201);
    expect((await w.ab.req('PATCH', '/api/v1/projects/shop', { customer: 'acme' })).status).toBe(200);
    await w.reauth();
    expect((await w.ab.req('PATCH', `/api/v1/sso/providers/${w.providerId}`, { roleMap: [...GLOBAL, { group: 'cust-acme', role: 'operator', customer: 'acme' }] })).status).toBe(200);
    const [cu] = await w.db.select({ id: customers.id }).from(customers);
    const [shop] = await w.db.select({ id: projects.id }).from(projects);
    const userOf = async () => (await w.db.select().from(users).where(eq(users.email, 'dev@corp.test')))[0]!;
    const grantsOf = async () => {
      const u = await userOf();
      return w.db.select({ source: roleGrants.source, providerId: roleGrants.providerId, customerId: roleGrants.customerId, role: roleGrants.role }).from(roleGrants).where(eq(roleGrants.userId, u.id)).orderBy(roleGrants.source);
    };
    /** A deploy token the user minted in shop (prod). */
    const deploy = async (userId: string) => w.token({ organizationId: w.org, type: 'deploy', projectId: shop!.id, env: 'prod', scopes: ['env:report'], createdByUserId: userId });
    return { ...w, acmeId: cu!.id, userOf, grantsOf, deploy };
  }
  const inAcme: Who = { ...dev, groups: ['cust-acme'] };

  it('only a customer group matches: account is none with an sso grant', async () => {
    const w = await acme();
    const b = agent(w.app);
    expect((await w.signIn(b, inAcme)).location).toBe('/');
    expect((await b.req('GET', '/api/v1/auth/me')).json.user.role).toBe('none');
    expect(await w.grantsOf()).toEqual([{ source: 'sso', providerId: w.providerId, customerId: w.acmeId, role: 'operator' }]);
    expect((await b.req('GET', '/api/v1/projects/shop/manifests')).status).toBe(200);
    const u = await w.userOf();
    const [set] = await w.db.select().from(auditEvents).where(eq(auditEvents.action, 'grant.set'));
    expect(set).toMatchObject({ actorType: 'user', actorId: u.id, targetId: u.id, customerId: w.acmeId, projectId: null, key: 'sso:corp', fromVersion: null, toVersion: 'operator' });
    // an existing viewer whose only match is now a customer group becomes none
    await w.db.update(users).set({ role: 'viewer' }).where(eq(users.id, u.id));
    await w.signIn(agent(w.app), inAcme);
    expect((await w.userOf()).role).toBe('none');
    expect(await w.grantsOf()).toHaveLength(1); // nothing duplicated
    // a reset would drop the SSO link while the SSO grant refuses passwords (SEC-35)
    await w.reauth();
    expect((await w.ab.req('PATCH', `/api/v1/users/${u.id}`, { resetPassword: true })).json.code).toBe('sso_enforced_reset');
  });

  it('leaving the group removes the sso grant and revokes deploy tokens beyond it', async () => {
    const w = await acme();
    await w.signIn(agent(w.app), inAcme);
    const u = await w.userOf();
    const deploy = await w.deploy(u.id);
    expect((await w.call('GET', '/api/v1/whoami', deploy.token)).status).toBe(200);
    expect((await w.signIn(agent(w.app), { ...dev, groups: [] })).location).toBe('/');
    expect(await w.grantsOf()).toEqual([]);
    expect((await w.userOf()).role).toBe('none'); // no match: the role stays
    expect((await w.call('GET', '/api/v1/whoami', deploy.token)).status).toBe(401);
    const [removed] = await w.db.select().from(auditEvents).where(eq(auditEvents.action, 'grant.remove'));
    expect(removed).toMatchObject({ actorId: u.id, targetId: u.id, customerId: w.acmeId, key: 'sso:corp', fromVersion: 'operator' });
  });

  it('a manual grant survives sso sign-in', async () => {
    const w = await acme();
    await w.signIn(agent(w.app), inAcme);
    const u = await w.userOf();
    expect((await w.grantsOf()).map((g) => g.source)).toEqual(['sso']);
    await w.reauth();
    expect((await w.ab.req('PUT', `/api/v1/users/${u.id}/grants`, { customer: 'acme', role: 'viewer' })).status).toBe(200);
    await w.signIn(agent(w.app), { ...dev, groups: [] });
    expect(await w.grantsOf()).toEqual([{ source: 'manual', providerId: null, customerId: w.acmeId, role: 'viewer' }]);
  });

  it('grants from provider A survive sign-in through provider B', async () => {
    const w = await acme();
    await w.signIn(agent(w.app), inAcme);
    const u = await w.userOf();
    expect(await w.grantsOf()).toHaveLength(1);
    const other = randomUUID(); // another provider's grant on the same customer
    await w.db.insert(roleGrants).values({ organizationId: w.org, userId: u.id, customerId: w.acmeId, role: 'maintainer', source: 'sso', providerId: other });
    await w.signIn(agent(w.app), { ...dev, groups: [] });
    expect(await w.grantsOf()).toEqual([{ source: 'sso', providerId: other, customerId: w.acmeId, role: 'maintainer' }]);
  });

  it('a global group still wins; admin is never changed', async () => {
    const w = await acme();
    const b = agent(w.app);
    await w.signIn(b, { ...dev, groups: ['eg-view', 'cust-acme'] });
    expect((await b.req('GET', '/api/v1/auth/me')).json.user.role).toBe('viewer');
    expect((await w.grantsOf()).map((g) => g.role)).toEqual(['operator']);
    await w.reauth();
    await w.link(w.ab, { sub: 'admin-sub', email: 'admin@example.com', email_verified: true });
    const as = agent(w.app);
    expect((await w.signIn(as, { sub: 'admin-sub', groups: ['cust-acme'] })).location).toBe('/');
    expect((await as.req('GET', '/api/v1/auth/me')).json.user.role).toBe('admin');
    const [a] = await w.db.select().from(users).where(eq(users.email, 'admin@example.com'));
    expect(await w.db.select().from(roleGrants).where(eq(roleGrants.userId, a!.id))).toEqual([]);
  });

  it('deleting a customer removes its rules; a rule for a missing customer is ignored', async () => {
    const w = await acme();
    expect((await w.ab.req('POST', '/api/v1/customers', { slug: 'gone', name: 'Gone' })).status).toBe(201);
    await w.reauth();
    expect((await w.ab.req('PATCH', `/api/v1/sso/providers/${w.providerId}`, { roleMap: [...GLOBAL, { group: 'cust-gone', role: 'maintainer', customer: 'gone' }] })).status).toBe(200);
    expect((await w.ab.req('DELETE', '/api/v1/customers/gone')).status).toBe(200);
    expect((await w.ab.req('GET', '/api/v1/sso')).json.providers[0].roleMap).toEqual(GLOBAL);
    // a stale rule (written past the API) still counts for nothing
    await w.db.update(ssoProviders).set({ roleMap: [...GLOBAL, { group: 'cust-gone', role: 'maintainer', customer: 'gone' }] });
    expect(errorOf((await w.signIn(agent(w.app), { ...dev, groups: ['cust-gone'] })).location)).toBe('sso_no_access');
    const b = agent(w.app);
    expect((await w.signIn(b, { ...dev, groups: ['cust-gone', 'eg-view'] })).location).toBe('/');
    expect((await b.req('GET', '/api/v1/auth/me')).json.user.role).toBe('viewer');
    expect(await w.grantsOf()).toEqual([]);
  });

  it('after licence expiry sync only removes', async () => {
    const w = await acme();
    await w.signIn(agent(w.app), inAcme);
    expect(await w.grantsOf()).toHaveLength(1);
    w.lic.state = 'expired';
    await w.signIn(agent(w.app), { ...dev, groups: [] });
    expect(await w.grantsOf()).toEqual([]);
    expect((await w.signIn(agent(w.app), inAcme)).location).toBe('/');
    expect(await w.grantsOf()).toEqual([]);
  });

  it('roleMap with an unknown customer is 400 customer_not_found', async () => {
    const w = await acme();
    await w.reauth();
    const bad = await w.ab.req('PATCH', `/api/v1/sso/providers/${w.providerId}`, { roleMap: [{ group: 'x', role: 'viewer', customer: 'nope' }] });
    expect([bad.status, bad.json.code]).toEqual([400, 'customer_not_found']);
    const post = await w.ab.req('POST', '/api/v1/sso/providers', { slug: 'x2', name: 'X', issuer: 'https://x.test', clientId: 'c', clientSecret: 's', roleMap: [{ group: 'x', role: 'viewer', customer: 'nope' }] });
    expect([post.status, post.json.code]).toEqual([400, 'customer_not_found']);
    // null / '' = a global rule
    expect((await w.ab.req('PATCH', `/api/v1/sso/providers/${w.providerId}`, { roleMap: [{ group: 'x', role: 'viewer', customer: null }] })).json.provider.roleMap).toEqual([{ group: 'x', role: 'viewer' }]);
  });

  it('deleting a provider removes its sso grants and revokes deploy tokens beyond them', async () => {
    const w = await acme();
    await w.signIn(agent(w.app), inAcme);
    const u = await w.userOf();
    const deploy = await w.deploy(u.id);
    await w.reauth();
    expect((await w.ab.req('DELETE', `/api/v1/sso/providers/${w.providerId}`)).status).toBe(200);
    expect(await w.grantsOf()).toEqual([]);
    expect((await w.call('GET', '/api/v1/whoami', deploy.token)).status).toBe(401);
    expect(await w.db.select().from(auditEvents).where(and(eq(auditEvents.action, 'grant.remove'), eq(auditEvents.targetId, u.id)))).toHaveLength(1);
  });

  it('disabling a provider removes its sso grants and revokes deploy tokens beyond', async () => {
    const w = await acme();
    await w.signIn(agent(w.app), inAcme);
    const u = await w.userOf();
    const deploy = await w.deploy(u.id);
    expect((await w.call('GET', '/api/v1/whoami', deploy.token)).status).toBe(200);
    // an SSO grant of provider B (another customer) and a manual grant (another project) stay; neither reaches shop
    expect((await w.ab.req('POST', '/api/v1/customers', { slug: 'beta', name: 'Beta' })).status).toBe(201);
    const [beta] = await w.db.select({ id: customers.id }).from(customers).where(eq(customers.slug, 'beta'));
    const side = await w.createProject('side', w.org);
    const other = randomUUID();
    await w.db.insert(roleGrants).values({ organizationId: w.org, userId: u.id, customerId: beta!.id, role: 'maintainer', source: 'sso', providerId: other });
    await w.db.insert(roleGrants).values({ organizationId: w.org, userId: u.id, projectId: (side as { id: string }).id, role: 'viewer', source: 'manual' });
    await w.reauth();
    audited.length = 0;
    expect((await w.ab.req('PATCH', `/api/v1/sso/providers/${w.providerId}`, { enabled: false })).status).toBe(200);
    expect((await w.grantsOf()).map((g) => [g.source, g.providerId])).toEqual([['manual', null], ['sso', other]]);
    const removed = await w.db.select().from(auditEvents).where(and(eq(auditEvents.action, 'grant.remove'), eq(auditEvents.targetId, u.id)));
    expect(removed).toHaveLength(1);
    expect(removed[0]).toMatchObject({ actorId: (await w.db.select().from(users).where(eq(users.email, w.a.email)))[0]!.id, customerId: w.acmeId, key: 'sso:corp', fromVersion: 'operator' });
    expect((await w.call('GET', '/api/v1/whoami', deploy.token)).status).toBe(401);
    // the provider change is audited with the grant removals, before the deploy tokens are revoked after the commit
    const order = audited.slice(audited.findIndex((a) => a.action === 'grant.remove'));
    expect(order.map((a) => [a.action, a.inTx])).toEqual([['grant.remove', true], ['sso.provider.set', true], ['token.revoke', false]]);
    // grants of a provider that is switched off with no change (already disabled) stay untouched: nothing more removed
    expect((await w.ab.req('PATCH', `/api/v1/sso/providers/${w.providerId}`, { enabled: false })).status).toBe(200);
    expect(await w.db.select().from(auditEvents).where(eq(auditEvents.action, 'grant.remove'))).toHaveLength(1);
  });

  it('re-enabling and signing in restores sso grants from groups', async () => {
    const w = await acme();
    await w.signIn(agent(w.app), inAcme);
    await w.reauth();
    expect((await w.ab.req('PATCH', `/api/v1/sso/providers/${w.providerId}`, { enabled: false })).status).toBe(200);
    expect(await w.grantsOf()).toEqual([]);
    expect((await w.ab.req('PATCH', `/api/v1/sso/providers/${w.providerId}`, { enabled: true })).status).toBe(200);
    expect(await w.grantsOf()).toEqual([]); // re-enabling restores nothing by itself
    expect((await w.signIn(agent(w.app), inAcme)).location).toBe('/');
    expect(await w.grantsOf()).toEqual([{ source: 'sso', providerId: w.providerId, customerId: w.acmeId, role: 'operator' }]);
  });

  it('a provider disabled between the callback lookup and the sync: no grants, sign-in refused', async () => {
    const w = await acme();
    await w.signIn(agent(w.app), { ...dev, groups: ['eg-view'] });
    beforeSync.run = async () => {
      await w.db.update(ssoProviders).set({ enabled: false }).where(eq(ssoProviders.id, w.providerId));
    };
    const b = agent(w.app);
    const r = await w.signIn(b, inAcme);
    expect(beforeSync.run).toBeUndefined(); // the hook fired
    expect(errorOf(r.location)).toBe('sso_state_invalid');
    expect((await b.req('GET', '/api/v1/auth/me')).status).toBe(401);
    expect(await w.grantsOf()).toEqual([]);
    expect((await w.userOf()).role).toBe('viewer');
  });

  it('a user promoted to admin is not changed by a concurrent sso sync', async () => {
    const w = await acme();
    await w.signIn(agent(w.app), { ...dev, groups: ['eg-view'] });
    const u = await w.userOf();
    expect(u.role).toBe('viewer');
    // promoted after the callback read the user, before the sync transaction takes its lock
    beforeSync.run = async () => {
      await w.db.update(users).set({ role: 'admin' }).where(eq(users.id, u.id));
    };
    await w.signIn(agent(w.app), inAcme);
    expect(beforeSync.run).toBeUndefined(); // the hook fired
    expect((await w.userOf()).role).toBe('admin');
    expect(await w.grantsOf()).toEqual([]);
    expect(await w.db.select().from(auditEvents).where(and(eq(auditEvents.action, 'user.update'), eq(auditEvents.targetId, u.id)))).toEqual([]);
  });
  it('a rule for a client deleted between the PATCH validation and its transaction is not stored', async () => {
    const w = await world();
    expect((await w.ab.req('POST', '/api/v1/customers', { slug: 'acme', name: 'ACME' })).status).toBe(201);
    await w.reauth();
    // the client goes away after roleMap was validated, before the provider row is locked
    beforeSync.run = async () => {
      expect((await w.ab.req('DELETE', '/api/v1/customers/acme')).status).toBe(200);
    };
    const r = await w.ab.req('PATCH', `/api/v1/sso/providers/${w.providerId}`, { roleMap: [{ group: 'eg-maint', role: 'maintainer' }, { group: 'cust-acme', role: 'operator', customer: 'acme' }] });
    expect(beforeSync.run).toBeUndefined(); // the hook fired
    expect([r.status, r.json.code]).toEqual([400, 'customer_not_found']);
    const [p] = await w.db.select({ roleMap: ssoProviders.roleMap }).from(ssoProviders).where(eq(ssoProviders.id, w.providerId));
    expect(JSON.stringify(p?.roleMap)).not.toContain('acme');
  });
});
