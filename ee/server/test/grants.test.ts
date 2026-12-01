import { randomUUID } from 'node:crypto';
import sodium from 'libsodium-wrappers';
import { and, eq } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { auditEvents, customers, projects, roleGrants, tokens, users } from '../../../packages/server/src/db/schema.js';
import type { EditionInfo, ServerExtension } from '../../../packages/server/src/edition.js';
import { setup } from '../../../packages/server/test/helpers.js';
import { admin, browser, code } from '../../../packages/server/test/session.js';
import { grantRoutes, previewMove, revokeAfterMove } from '../src/grants.js';

beforeAll(async () => {
  await sodium.ready;
});

/** An Enterprise server whose licence state the test can change. */
async function world(state: NonNullable<EditionInfo['license']>['state'] = 'valid') {
  const lic = { state };
  const ext: ServerExtension = {
    edition: () => ({ edition: ['valid', 'grace', 'expired'].includes(lic.state) ? 'enterprise' : 'community', license: { state: lic.state } }),
    routes: grantRoutes,
    projectAccessChanged: revokeAfterMove,
    previewProjectMove: previewMove,
  };
  const t = await setup(undefined, undefined, { extension: ext });
  const org = await t.org('A');
  const shop = await t.createProject('shop', org);
  await t.createProject('blog', org);
  const a = await admin(t, org);
  const v = await admin(t, org, { role: 'viewer', email: 'v@example.com' });
  const ab = browser(t);
  const vb = browser(t);
  await ab.login(a.email, a.password, code(a.secret, t.clock.now));
  await vb.login(v.email, v.password, code(v.secret, t.clock.now));
  const later = () => (t.clock.now = new Date(t.clock.now.getTime() + 31_000));
  const reauth = async (b: typeof ab, secret: string) => {
    later();
    expect((await b.req('POST', '/api/v1/auth/reauth', { code: code(secret, t.clock.now) })).status).toBe(200);
  };
  const viewerId = (await ab.req('GET', '/api/v1/users')).json.users.find((u: { email: string }) => u.email === v.email).id as string;
  const grant = async (body: Record<string, unknown>) => {
    await reauth(ab, a.secret);
    return ab.req('PUT', `/api/v1/users/${viewerId}/grants`, body);
  };
  const vaultOn = async () => {
    await reauth(ab, a.secret);
    const s = await ab.req('POST', '/api/v1/vault/setup/start');
    const groups = (s.json.bundle as string).split('-').slice(1);
    await ab.req('POST', '/api/v1/vault/setup/confirm', { setupId: s.json.setupId, answers: Object.fromEntries((s.json.ask as number[]).map((i) => [String(i), groups[i - 1]])) });
    expect((await ab.req('POST', '/api/v1/projects/shop/vault/enable')).status).toBe(200);
  };
  /** The viewer becomes role none: only grants give access. */
  const none = async () => {
    await reauth(ab, a.secret);
    expect((await ab.req('PATCH', `/api/v1/users/${viewerId}`, { role: 'none' })).status).toBe(200);
  };
  /** Customer ACME owning project shop. */
  const acme = async () => {
    expect((await ab.req('POST', '/api/v1/customers', { slug: 'acme', name: 'ACME' })).status).toBe(201);
    await reauth(ab, a.secret);
    expect((await ab.req('PATCH', '/api/v1/projects/shop', { customer: 'acme' })).status).toBe(200);
  };
  const ssoGrant = (role: string, on: { projectId: string } | { customerId: string }) =>
    t.db.insert(roleGrants).values({ organizationId: org, userId: viewerId, role, source: 'sso', providerId: randomUUID(), ...on }).returning({ id: roleGrants.id });
  return { ...t, lic, org, shop, a, v, ab, vb, reauth, viewerId, grant, vaultOn, none, acme, ssoGrant };
}

describe('managing grants', () => {
  it('admin sets, changes and removes a grant; reauth first; every change is audited', async () => {
    const w = await world();
    expect((await w.ab.req('PUT', `/api/v1/users/${w.viewerId}/grants`, { project: 'shop', env: 'prod', role: 'maintainer' })).json.code).toBe('reauth_required');
    const set = await w.grant({ project: 'shop', env: 'prod', role: 'operator' });
    expect(set.status).toBe(200);
    expect(set.json).toMatchObject({ project: 'shop', env: 'prod', role: 'operator', changed: true });
    expect((await w.grant({ project: 'shop', env: 'prod', role: 'maintainer' })).json.changed).toBe(true);
    expect((await w.grant({ project: 'shop', env: 'prod', role: 'maintainer' })).json.changed).toBe(false);
    await w.grant({ project: 'blog', role: 'viewer' });
    const list = await w.ab.req('GET', `/api/v1/users/${w.viewerId}/grants`);
    expect(list.json.grants.map((g: { project: string; env: string | null; role: string }) => [g.project, g.env, g.role])).toEqual([['blog', null, 'viewer'], ['shop', 'prod', 'maintainer']]);
    const id = list.json.grants[1].id;
    await w.reauth(w.ab, w.a.secret);
    expect((await w.ab.req('DELETE', `/api/v1/users/${w.viewerId}/grants/${id}`)).status).toBe(200);
    expect((await w.ab.req('DELETE', `/api/v1/users/${w.viewerId}/grants/${id}`)).status).toBe(404);
    const audit = await w.db.select().from(auditEvents).where(eq(auditEvents.targetId, w.viewerId));
    expect(audit.filter((e) => e.action.startsWith('grant.')).map((e) => [e.action, e.env, e.fromVersion, e.toVersion])).toEqual([
      ['grant.set', 'prod', null, 'operator'], ['grant.set', 'prod', 'operator', 'maintainer'], ['grant.set', null, null, 'viewer'], ['grant.remove', 'prod', 'maintainer', null],
    ]);
  });

  it('refuses bad input, admins as targets and non-admin callers', async () => {
    const w = await world();
    expect((await w.grant({ project: 'shop', role: 'admin' })).json.code).toBe('grant_role_invalid');
    expect((await w.grant({ project: 'nope', role: 'viewer' })).json.code).toBe('project_not_found');
    expect((await w.grant({ project: 'shop', env: 'prod; rm -rf /', role: 'viewer' })).json.code).toBe('invalid_env');
    const adminId = (await w.ab.req('GET', '/api/v1/users')).json.users.find((u: { role: string }) => u.role === 'admin').id;
    await w.reauth(w.ab, w.a.secret);
    expect((await w.ab.req('PUT', `/api/v1/users/${adminId}/grants`, { project: 'shop', role: 'viewer' })).json.code).toBe('grant_user_admin');
    expect((await w.vb.req('GET', `/api/v1/users/${w.viewerId}/grants`)).status).toBe(403);
  });

  it('without a licence: no grant API; after expiry: read-only, existing grants still apply', async () => {
    const w = await world();
    await w.grant({ project: 'shop', role: 'maintainer' });
    w.lic.state = 'expired';
    expect((await w.grant({ project: 'shop', env: 'prod', role: 'viewer' })).json.code).toBe('license_expired');
    expect((await w.ab.req('GET', `/api/v1/users/${w.viewerId}/grants`)).status).toBe(200);
    expect((await w.vb.req('GET', '/api/v1/projects/shop/environments')).status).toBe(200); // maintainer grant: tokens:manage
    w.lic.state = 'none';
    expect((await w.ab.req('GET', `/api/v1/users/${w.viewerId}/grants`)).json.code).toBe('enterprise_required');
    // Community ignores grants that are still in the database
    expect((await w.vb.req('GET', '/api/v1/projects/shop/environments')).status).toBe(403);
    expect((await w.vb.req('GET', '/api/v1/auth/me')).json.grants).toEqual([]);
  });
});

describe('expired licence', () => {
  it('SEC-33: a grant can still be removed (risk-reducing), not added', async () => {
    const w = await world();
    await w.grant({ project: 'shop', env: 'prod', role: 'maintainer' });
    w.lic.state = 'expired';
    expect((await w.grant({ project: 'blog', role: 'viewer' })).json.code).toBe('license_expired');
    const gid = (await w.ab.req('GET', `/api/v1/users/${w.viewerId}/grants`)).json.grants[0].id;
    await w.reauth(w.ab, w.a.secret);
    expect((await w.ab.req('DELETE', `/api/v1/users/${w.viewerId}/grants/${gid}`)).status).toBe(200);
  });
});

describe('what a grant allows', () => {
  it('an environment grant: vault of that environment only; other environments and projects stay closed', async () => {
    const w = await world();
    await w.vaultOn();
    await w.reauth(w.ab, w.a.secret);
    expect((await w.ab.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'staging', path: 'payments/gateway', value: 'sk_test_staging_123' })).status).toBe(200);
    expect((await w.vb.req('GET', '/api/v1/projects/shop/vault')).status).toBe(403);
    await w.grant({ project: 'shop', env: 'prod', role: 'maintainer' });
    await w.reauth(w.vb, w.v.secret);
    expect((await w.vb.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'prod', path: 'payments/gateway', value: 'sk_live_prod_123' })).status).toBe(200);
    expect((await w.vb.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'staging', path: 'payments/gateway', value: 'sk_test_x' })).json.code).toBe('forbidden_permission');
    expect((await w.vb.req('POST', '/api/v1/projects/shop/vault/reveal', { env: 'staging', path: 'payments/gateway' })).json.code).toBe('forbidden_permission');
    const overview = await w.vb.req('GET', '/api/v1/projects/shop/vault');
    expect(overview.json.items.map((i: { env: string }) => i.env)).toEqual(['prod']);
    expect(overview.json.items[0].fingerprint).toMatch(/^[0-9a-f]+$/);
    expect((await w.vb.req('GET', '/api/v1/vault')).status).toBe(200);
    // another project: no grant → refused, and an unknown project is refused the same way (no probing of names)
    expect((await w.vb.req('GET', '/api/v1/projects/blog/vault')).status).toBe(403);
    expect((await w.vb.req('GET', '/api/v1/projects/nope/vault')).status).toBe(403);
    // global-only permissions never come from a grant
    expect((await w.vb.req('POST', '/api/v1/projects', { slug: 'x' })).status).toBe(403);
    expect((await w.vb.req('GET', '/api/v1/users')).status).toBe(403);
    // the web's menu: grants with what they allow
    expect((await w.vb.req('GET', '/api/v1/auth/me')).json.grants).toEqual([{ project: 'shop', customer: null, env: 'prod', role: 'maintainer', permissions: expect.arrayContaining(['vault:write', 'tokens:manage']) }]);
  });

  it('deploy tokens: only for the granted project/environment, only scopes the grant has; personal tokens stay global', async () => {
    const w = await world();
    await w.grant({ project: 'shop', env: 'prod', role: 'operator' });
    // operator has no tokens:manage
    expect((await w.vb.req('GET', '/api/v1/tokens')).status).toBe(403);
    await w.grant({ project: 'shop', env: 'prod', role: 'maintainer' });
    await w.reauth(w.vb, w.v.secret);
    expect((await w.vb.req('POST', '/api/v1/tokens', { type: 'deploy', project: 'shop', env: 'prod', scopes: ['vault:read', 'env:report'] })).status).toBe(201);
    expect((await w.vb.req('POST', '/api/v1/tokens', { type: 'deploy', project: 'shop', env: 'staging', scopes: ['env:report'] })).json.code).toBe('forbidden_permission');
    expect((await w.vb.req('POST', '/api/v1/tokens', { type: 'deploy', project: 'shop', scopes: ['env:report'] })).json.code).toBe('forbidden_permission');
    expect((await w.vb.req('POST', '/api/v1/tokens', { type: 'pat', scopes: ['manifest:read'] })).json.code).toBe('forbidden_permission');
    expect((await w.vb.req('POST', '/api/v1/tokens', { type: 'deploy', project: 'blog', env: 'prod', scopes: ['env:report'] })).json.code).toBe('forbidden_permission');
    // project-wide scopes need a project-wide grant: an environment grant must not mint a token that publishes or reads the project audit
    for (const scope of ['manifest:publish', 'audit:read']) {
      expect((await w.vb.req('POST', '/api/v1/tokens', { type: 'deploy', project: 'shop', env: 'prod', scopes: [scope] })).json, scope).toMatchObject({ code: 'role_cannot_grant', scopes: [scope] });
    }
    // the admin's staging token is neither listed nor revocable for the grant
    await w.reauth(w.ab, w.a.secret);
    const other = await w.ab.req('POST', '/api/v1/tokens', { type: 'deploy', project: 'shop', env: 'staging', scopes: ['env:report'] });
    const list = await w.vb.req('GET', '/api/v1/tokens');
    expect(list.json.tokens.map((x: { env: string }) => x.env)).toEqual(['prod']);
    expect((await w.vb.req('DELETE', `/api/v1/tokens/${other.json.id}`)).status).toBe(404);
    expect((await w.vb.req('DELETE', `/api/v1/tokens/${list.json.tokens[0].id}`)).status).toBe(200);
  });

  it('a project-wide maintainer grant may mint project-wide scopes', async () => {
    const w = await world();
    await w.grant({ project: 'shop', role: 'maintainer' });
    await w.reauth(w.vb, w.v.secret);
    expect((await w.vb.req('POST', '/api/v1/tokens', { type: 'deploy', project: 'shop', env: 'prod', scopes: ['manifest:publish', 'audit:read', 'vault:read'] })).status).toBe(201);
  });

  it('SEC-42: removing the grant revokes the deploy tokens minted through it', async () => {
    const w = await world();
    await w.grant({ project: 'shop', env: 'prod', role: 'maintainer' });
    await w.reauth(w.vb, w.v.secret);
    const minted = await w.vb.req('POST', '/api/v1/tokens', { type: 'deploy', project: 'shop', env: 'prod', scopes: ['vault:read', 'env:report'] });
    expect((await w.call('GET', '/api/v1/whoami', minted.json.token)).status).toBe(200);
    const id = (await w.ab.req('GET', `/api/v1/users/${w.viewerId}/grants`)).json.grants[0].id;
    await w.reauth(w.ab, w.a.secret);
    expect((await w.ab.req('DELETE', `/api/v1/users/${w.viewerId}/grants/${id}`)).json).toEqual({ removed: true, revokedTokens: 1 });
    expect((await w.call('GET', '/api/v1/whoami', minted.json.token)).status).toBe(401);
  });

  it('a project-wide grant covers every environment; removing it closes access at once', async () => {
    const w = await world();
    await w.vaultOn();
    await w.grant({ project: 'shop', role: 'maintainer' });
    await w.reauth(w.vb, w.v.secret);
    for (const env of ['prod', 'staging']) expect((await w.vb.req('PUT', '/api/v1/projects/shop/vault/value', { env, path: 'payments/gateway', value: `sk_${env}_123` })).status).toBe(200);
    expect((await w.vb.req('GET', '/api/v1/projects/shop/vault')).json.items).toHaveLength(2);
    await w.db.delete(roleGrants).where(and(eq(roleGrants.organizationId, w.org), eq(roleGrants.userId, w.viewerId)));
    expect((await w.vb.req('GET', '/api/v1/projects/shop/vault')).status).toBe(403);
  });

  it('secret values set through a grant never show up in responses or logs', async () => {
    const w = await world();
    await w.vaultOn();
    await w.grant({ project: 'shop', env: 'prod', role: 'maintainer' });
    await w.reauth(w.vb, w.v.secret);
    await w.vb.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'prod', path: 'payments/gateway', value: 'sk_live_grant_sentinel_987' });
    await w.vb.req('GET', '/api/v1/projects/shop/vault');
    await w.ab.req('GET', `/api/v1/users/${w.viewerId}/grants`);
    expect([...w.vb.seen, ...w.ab.seen, ...w.logs, JSON.stringify(await w.db.select().from(auditEvents))].join('\n')).not.toContain('sk_live_grant_sentinel_987');
  });
});

describe('customer grants and role none', () => {
  it('admin grants a customer; the user sees its projects', async () => {
    const w = await world();
    await w.none();
    await w.acme();
    expect((await w.grant({ project: 'shop', customer: 'acme', role: 'viewer' })).json.code).toBe('grant_target_invalid');
    expect((await w.grant({ role: 'viewer' })).json.code).toBe('grant_target_invalid');
    expect((await w.grant({ project: null, customer: 'nope', role: 'viewer' })).json.code).toBe('customer_not_found'); // null = not given
    expect((await w.grant({ customer: 'nope', role: 'viewer' })).json.code).toBe('customer_not_found');
    const set = await w.grant({ customer: 'acme', role: 'viewer' });
    expect(set.status).toBe(200);
    expect(set.json).toEqual({ id: expect.any(String), customer: 'acme', env: null, role: 'viewer', changed: true, revokedTokens: 0 });
    expect((await w.vb.req('GET', '/api/v1/projects')).json.projects.map((p: { slug: string }) => p.slug)).toEqual(['shop']);
    expect((await w.vb.req('GET', '/api/v1/projects/acme%2Fshop/manifests')).status).toBe(200);
    expect((await w.vb.req('GET', '/api/v1/projects/blog/manifests')).status).toBe(403);
    expect((await w.vb.req('GET', '/api/v1/auth/me')).json.grants).toEqual([{ project: 'acme/shop', customer: 'acme', env: null, role: 'viewer', permissions: expect.arrayContaining(['manifest:read']) }]);
    const list = await w.ab.req('GET', `/api/v1/users/${w.viewerId}/grants`);
    expect(list.json.grants).toEqual([{ id: set.json.id, project: null, customer: 'acme', env: null, role: 'viewer', source: 'manual' }]);
    await w.reauth(w.ab, w.a.secret);
    expect((await w.ab.req('DELETE', `/api/v1/users/${w.viewerId}/grants/${set.json.id}`)).json).toEqual({ removed: true, revokedTokens: 0 });
    expect((await w.vb.req('GET', '/api/v1/projects/acme%2Fshop/manifests')).status).toBe(403);
    const audit = (await w.db.select().from(auditEvents).where(eq(auditEvents.targetId, w.viewerId))).filter((e) => e.action.startsWith('grant.'));
    expect(audit.map((e) => [e.action, e.projectId, e.customerId !== null, e.fromVersion, e.toVersion])).toEqual([['grant.set', null, true, null, 'viewer'], ['grant.remove', null, true, 'viewer', null]]);
  });

  it('a bare project name shared by two clients is 409 project_ambiguous (no client names); the full name works', async () => {
    const w = await world();
    await w.acme();
    const [g] = await w.db.insert(customers).values({ organizationId: w.org, slug: 'globex', name: 'Globex' }).returning({ id: customers.id });
    const gshop = await w.createProject('shop', w.org);
    await w.db.update(projects).set({ customerId: g!.id }).where(eq(projects.id, gshop.id));
    const r = await w.grant({ project: 'shop', role: 'viewer' });
    expect(r).toMatchObject({ status: 409, json: { code: 'project_ambiguous' } });
    expect(JSON.stringify(r.json)).not.toMatch(/acme|globex/i);
    expect((await w.grant({ project: 'globex/shop', role: 'viewer' })).json).toMatchObject({ project: 'globex/shop', changed: true });
  });

  it('manual and sso grant on one scope', async () => {
    const w = await world();
    await w.none();
    await w.ssoGrant('viewer', { projectId: w.shop.id });
    expect((await w.grant({ project: 'shop', role: 'maintainer' })).json.changed).toBe(true);
    expect((await w.grant({ project: 'shop', role: 'operator' })).json.changed).toBe(true);
    const rows = await w.db.select({ source: roleGrants.source, role: roleGrants.role }).from(roleGrants).where(eq(roleGrants.userId, w.viewerId)).orderBy(roleGrants.source);
    expect(rows).toEqual([{ source: 'manual', role: 'operator' }, { source: 'sso', role: 'viewer' }]);
    const manual = (await w.ab.req('GET', `/api/v1/users/${w.viewerId}/grants`)).json.grants.find((g: { source: string }) => g.source === 'manual');
    await w.reauth(w.ab, w.a.secret);
    expect((await w.ab.req('DELETE', `/api/v1/users/${w.viewerId}/grants/${manual.id}`)).status).toBe(200);
    expect((await w.vb.req('GET', '/api/v1/projects/shop/manifests')).status).toBe(200); // the sso grant still applies
  });

  it('admin deletes an sso grant and its deploy tokens beyond go', async () => {
    const w = await world();
    await w.none();
    await w.acme();
    await w.ssoGrant('maintainer', { customerId: (await w.db.select({ id: customers.id }).from(customers))[0]!.id });
    await w.reauth(w.vb, w.v.secret);
    const minted = await w.vb.req('POST', '/api/v1/tokens', { type: 'deploy', project: 'acme/shop', env: 'prod', scopes: ['vault:read', 'env:report'] });
    expect(minted.status).toBe(201);
    const [g] = (await w.ab.req('GET', `/api/v1/users/${w.viewerId}/grants`)).json.grants;
    expect(g).toMatchObject({ customer: 'acme', source: 'sso' });
    await w.reauth(w.ab, w.a.secret);
    expect((await w.ab.req('DELETE', `/api/v1/users/${w.viewerId}/grants/${g.id}`)).json).toEqual({ removed: true, revokedTokens: 1 });
    expect((await w.call('GET', '/api/v1/whoami', minted.json.token)).status).toBe(401);
    const [removed] = await w.db.select().from(auditEvents).where(eq(auditEvents.action, 'grant.remove'));
    expect(removed).toMatchObject({ targetId: w.viewerId, projectId: null, fromVersion: 'maintainer' });
    expect(removed?.customerId).not.toBeNull();
  });

  it('moving a project out of the customer revokes deploy tokens of lost access', async () => {
    const w = await world();
    await w.none();
    await w.acme();
    await w.grant({ customer: 'acme', role: 'maintainer' });
    await w.grant({ project: 'blog', role: 'maintainer' });
    await w.reauth(w.vb, w.v.secret);
    const shop = await w.vb.req('POST', '/api/v1/tokens', { type: 'deploy', project: 'acme/shop', env: 'prod', scopes: ['env:report'] });
    const blog = await w.vb.req('POST', '/api/v1/tokens', { type: 'deploy', project: 'blog', env: 'prod', scopes: ['env:report'] });
    // a foreign project and an unknown one answer alike (no probing of names)
    await w.createProject('beta', w.org);
    for (const body of [
      { env: 'prod', scopes: ['env:report'] },
      { scopes: ['vault:read'] }, // vault:read without an environment
      { env: 'prod; rm', scopes: ['env:report'] }, // an invalid environment
    ]) {
      const foreign = await w.vb.req('POST', '/api/v1/tokens', { type: 'deploy', project: 'beta', ...body });
      const unknown = await w.vb.req('POST', '/api/v1/tokens', { type: 'deploy', project: 'nope', ...body });
      expect([unknown.status, unknown.json], JSON.stringify(body)).toEqual([foreign.status, foreign.json]);
    }
    expect((await w.vb.req('POST', '/api/v1/tokens', { type: 'deploy', project: 'beta', env: 'prod', scopes: ['env:report'] })).status).toBe(403);
    // the admin's own token in shop stays: the admin's access never came from the customer
    const own = await w.ab.req('POST', '/api/v1/tokens', { type: 'deploy', project: 'shop', env: 'prod', scopes: ['env:report'] });
    await w.reauth(w.ab, w.a.secret);
    expect((await w.ab.req('PATCH', '/api/v1/projects/blog', { customer: 'acme' })).status).toBe(200); // gaining access revokes nothing
    expect((await w.call('GET', '/api/v1/whoami', blog.json.token)).status).toBe(200);
    expect((await w.ab.req('PATCH', '/api/v1/projects/shop', { customer: null })).status).toBe(200);
    expect((await w.call('GET', '/api/v1/whoami', shop.json.token)).status).toBe(401);
    expect((await w.call('GET', '/api/v1/whoami', blog.json.token)).status).toBe(200);
    expect((await w.call('GET', '/api/v1/whoami', own.json.token)).status).toBe(200);
    expect(await w.db.select({ key: auditEvents.key }).from(auditEvents).where(eq(auditEvents.action, 'token.revoke'))).toEqual([{ key: 'grant' }]);
  });

  /**
   * gain / lose = users who start / stop seeing the project through grants (as visibleProjectIds): a global role that
   * reads every project never counts, nor does someone who keeps a direct project grant or holds both clients.
   * tokens = deploy tokens the move then revokes (revokeBeyond) – also of people who keep seeing the project.
   */
  it('move preview: a disabled user never counts as gaining or losing, but its deploy tokens do; without Enterprise edition gain/lose are 0, tokens stay', async () => {
    const w = await world();
    await w.none(); // v: role none
    await w.acme();
    const [acmeRow] = await w.db.select({ id: customers.id }).from(customers).where(eq(customers.slug, 'acme'));
    await w.db.insert(roleGrants).values({ organizationId: w.org, userId: w.viewerId, role: 'operator', customerId: acmeRow!.id });
    await admin(w, w.org, { role: 'none', email: 'gone@example.com' });
    const [gone] = await w.db.select({ id: users.id }).from(users).where(eq(users.email, 'gone@example.com'));
    await w.db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, gone!.id));
    await w.db.insert(roleGrants).values({ organizationId: w.org, userId: gone!.id, role: 'operator', customerId: acmeRow!.id });
    for (const by of [w.viewerId, gone!.id]) await w.token({ organizationId: w.org, projectId: w.shop.id, env: 'prod', scopes: ['env:report'], createdByUserId: by });
    expect((await w.ab.req('GET', '/api/v1/projects/shop/move-preview?customer=')).json).toEqual({ gain: 0, lose: 1, tokens: 2, newRef: 'shop', oldNameGoesTo: null });
    w.lic.state = 'none'; // Community: grants are ignored, nobody gains or loses through them; the move still revokes the tokens
    expect((await w.ab.req('GET', '/api/v1/projects/shop/move-preview?customer=')).json).toEqual({ gain: 0, lose: 0, tokens: 2, newRef: 'shop', oldNameGoesTo: null });
  });

  it('move preview: who gains and loses sight of the project through grants, and the deploy tokens the move then revokes', async () => {
    for (const to of ['beta', null] as const) {
      const w = await world();
      await w.none(); // v: role none, maintainer on client acme
      await w.acme();
      expect((await w.ab.req('POST', '/api/v1/customers', { slug: 'beta', name: 'Beta' })).status).toBe(201);
      const [acmeRow] = await w.db.select({ id: customers.id }).from(customers).where(eq(customers.slug, 'acme'));
      const [betaRow] = await w.db.select({ id: customers.id }).from(customers).where(eq(customers.slug, 'beta'));
      const acme = { customerId: acmeRow!.id };
      const beta = { customerId: betaRow!.id };
      const shop = { projectId: w.shop.id };
      const person = async (email: string, role: string, grants: [string, object, string?][]) => {
        await admin(w, w.org, { role, email });
        const id = (await w.ab.req('GET', '/api/v1/users')).json.users.find((u: { email: string }) => u.email === email).id as string;
        for (const [r, on, env] of grants) await w.db.insert(roleGrants).values({ organizationId: w.org, userId: id, role: r, env: env ?? null, ...on });
        return id;
      };
      const deploy = (createdByUserId: string, scopes: ('manifest:read' | 'env:report')[]) => w.token({ organizationId: w.org, projectId: w.shop.id, env: 'prod', scopes, createdByUserId });
      await w.db.insert(roleGrants).values({ organizationId: w.org, userId: w.viewerId, role: 'maintainer', ...acme });
      await deploy(w.viewerId, ['env:report']); // lost with acme
      await deploy(w.viewerId, ['manifest:read']); // v keeps nothing: both go
      await person('gain1@example.com', 'none', [['viewer', beta]]);
      await person('gain2@example.com', 'none', [['operator', beta, 'prod']]);
      await person('lose@example.com', 'none', [['operator', acme, 'staging']]);
      await person('both@example.com', 'none', [['viewer', acme], ['viewer', beta]]); // beta: neither; none: loses
      const keeps = await person('keeps@example.com', 'none', [['viewer', shop], ['operator', acme]]); // keeps sight, loses operator
      await deploy(keeps, ['env:report']);
      const globalViewer = await person('gv@example.com', 'viewer', [['operator', acme]]);
      await deploy(globalViewer, ['env:report']);
      await person('other@example.com', 'none', [['maintainer', { projectId: (await w.createProject('other', w.org)).id }]]); // never involved

      const q = `/api/v1/projects/shop/move-preview?customer=${to ?? ''}`;
      const preview = (await w.ab.req('GET', q)).json;
      expect(preview, String(to)).toEqual(to === 'beta' ? { gain: 2, lose: 2, tokens: 4, newRef: 'beta/shop', oldNameGoesTo: null } : { gain: 0, lose: 3, tokens: 4, newRef: 'shop', oldNameGoesTo: null });
      // the preview wrote nothing; the move then revokes exactly that many
      expect(await w.db.select().from(auditEvents).where(eq(auditEvents.action, 'token.revoke'))).toEqual([]);
      await w.reauth(w.ab, w.a.secret);
      expect((await w.ab.req('PATCH', '/api/v1/projects/shop', { customer: to })).status).toBe(200);
      expect(await w.db.select().from(auditEvents).where(eq(auditEvents.action, 'token.revoke'))).toHaveLength(preview.tokens);
      expect((await w.db.select({ r: tokens.revokedAt }).from(tokens)).filter((t) => t.r !== null)).toHaveLength(preview.tokens);
      // after the move nothing more to do
      expect((await w.ab.req('GET', q)).json).toEqual({ gain: 0, lose: 0, tokens: 0, newRef: to === 'beta' ? 'beta/shop' : 'shop', oldNameGoesTo: null });
    }
  });

  it('role none only in enterprise', async () => {
    const w = await world();
    const roles = async () => (await w.ab.req('GET', '/api/v1/users')).json.roles.map((r: { role: string }) => r.role);
    expect(await roles()).toContain('none');
    const adminId = (await w.ab.req('GET', '/api/v1/users')).json.users.find((u: { role: string }) => u.role === 'admin').id;
    await w.reauth(w.ab, w.a.secret);
    expect((await w.ab.req('PATCH', `/api/v1/users/${adminId}`, { role: 'none' })).json.code).toBe('self_demote');
    expect((await w.ab.req('PATCH', `/api/v1/users/${w.viewerId}`, { role: 'none' })).json.user.role).toBe('none');
    expect((await w.ab.req('POST', '/api/v1/users', { email: 'x@example.com', role: 'none' })).status).toBe(201);
    w.lic.state = 'none';
    expect(await roles()).not.toContain('none');
    expect((await w.ab.req('PATCH', `/api/v1/users/${w.viewerId}`, { role: 'none' })).json.code).toBe('role_requires_enterprise');
    expect((await w.ab.req('POST', '/api/v1/users', { email: 'y@example.com', role: 'none' })).json.code).toBe('role_requires_enterprise');
    expect((await w.ab.req('PATCH', `/api/v1/users/${w.viewerId}`, { role: 'viewer' })).json.user.role).toBe('viewer');
  });
});
