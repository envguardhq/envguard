import sodium from 'libsodium-wrappers';
import { and, eq } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { auditEvents, roleGrants } from '../../../packages/server/src/db/schema.js';
import type { EditionInfo, ServerExtension } from '../../../packages/server/src/edition.js';
import { setup } from '../../../packages/server/test/helpers.js';
import { admin, browser, code } from '../../../packages/server/test/session.js';
import { grantRoutes } from '../src/grants.js';

beforeAll(async () => {
  await sodium.ready;
});

/** An Enterprise server whose licence state the test can change. */
async function world(state: NonNullable<EditionInfo['license']>['state'] = 'valid') {
  const lic = { state };
  const ext: ServerExtension = {
    edition: () => ({ edition: ['valid', 'grace', 'expired'].includes(lic.state) ? 'enterprise' : 'community', license: { state: lic.state } }),
    routes: grantRoutes,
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
  return { ...t, lic, org, shop, a, v, ab, vb, reauth, viewerId, grant, vaultOn };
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
