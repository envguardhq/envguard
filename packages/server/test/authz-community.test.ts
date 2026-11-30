/**
 * Community (no licence) authorization for clients and role none – the part of the matrix that needs no ee/ code
 * (ee/server/test/authz-matrix.test.ts has the Enterprise half). Grants are ignored without a licence, so an account
 * with role none – however it got there, e.g. after the licence ran out – sees nothing and fails closed.
 */
import { and, eq } from 'drizzle-orm';
import sodium from 'libsodium-wrappers';
import { beforeAll, describe, expect, it } from 'vitest';
import { createProject } from '../src/admin.js';
import { customers, roleGrants, users } from '../src/db/schema.js';
import { setup } from './helpers.js';
import { admin, browser, code } from './session.js';

beforeAll(async () => {
  await sodium.ready;
});

async function world() {
  const t = await setup(); // no extension: Community
  const org = await t.org('A');
  const client = async (slug: string, name: string) => (await t.db.insert(customers).values({ organizationId: org, slug, name }).returning({ id: customers.id }))[0]!.id;
  const acme = await client('acme', 'ACME Corporation');
  const beta = await client('beta', 'Beta Industries');
  const projectIds: Record<string, string> = {};
  for (const [slug, customerId] of [['acme-web', acme], ['beta-app', beta], ['internal-ops', undefined]] as const) {
    projectIds[slug] = (await createProject(t.db, { slug, organizationId: org, ...(customerId ? { customerId } : {}) })).id;
  }
  const login = async (role: string, email: string) => {
    const u = await admin(t, org, { role, email });
    const b = browser(t);
    expect((await b.login(u.email, u.password, code(u.secret, t.clock.now))).status).toBe(200);
    const [row] = await t.db.select({ id: users.id }).from(users).where(eq(users.email, email));
    return { b, id: row!.id, u };
  };
  const a = await login('admin', 'admin@a.test');
  const none = await login('none', 'none@a.test'); // set in the database: the API refuses it in Community (below)
  // grants that Community must ignore: a client grant and a project grant, both maintainer
  await t.db.insert(roleGrants).values([
    { organizationId: org, userId: none.id, customerId: acme, role: 'maintainer' },
    { organizationId: org, userId: none.id, projectId: projectIds['beta-app']!, role: 'maintainer' },
  ]);
  return { ...t, org, a, none, acme };
}

describe('Community: role none and client grants', () => {
  it('role none with grants in the database sees nothing; every project answers alike and names nothing', async () => {
    const w = await world();
    const seen: string[] = [];
    const get = async (path: string) => {
      const r = await w.none.b.req('GET', path);
      seen.push(JSON.stringify(r.json));
      return r;
    };
    for (const path of ['/api/v1/projects', '/api/v1/vault', '/api/v1/tokens', '/api/v1/audit', '/api/v1/users', '/api/v1/send']) expect((await get(path)).status, path).toBe(403);
    expect((await get('/api/v1/customers')).json.customers).toEqual([]);
    expect((await get('/api/v1/auth/me')).json.grants).toEqual([]);
    for (const route of ['manifests', 'manifests/1.0.0', 'envs', 'envs/prod/snapshots/latest', 'vault', 'environments', 'audit', 'fingerprint-key?env=prod', 'move-preview?customer=beta']) {
      const answers = await Promise.all(['acme-web', 'beta-app', 'internal-ops', 'ghost'].map((p) => get(`/api/v1/projects/${p}/${route}`)));
      expect(answers.map((x) => x.status), route).toEqual([403, 403, 403, 403]);
      expect(new Set(answers.map((x) => JSON.stringify(x.json))).size, `${route}: all four answer alike`).toBe(1);
    }
    // nothing it may write either
    for (const [method, path, body] of [
      ['POST', '/api/v1/customers', { slug: 'x' }],
      ['PATCH', '/api/v1/customers/acme', { name: 'x' }],
      ['DELETE', '/api/v1/customers/beta', undefined],
      ['POST', '/api/v1/projects', { slug: 'x', customer: 'acme' }],
      ['PATCH', '/api/v1/projects/beta-app', { customer: null }],
      ['POST', '/api/v1/tokens', { type: 'deploy', project: 'acme-web', env: 'prod', scopes: ['env:report'] }],
    ] as const) expect((await w.none.b.req(method, path, body)).status, `${method} ${path}`).toBe(403);
    expect(seen.join('\n')).not.toMatch(/acme|beta|internal-ops|ACME|Beta Industries/);
    expect(await w.db.select({ s: customers.slug }).from(customers).where(eq(customers.organizationId, w.org)).then((r) => r.map((x) => x.s).sort())).toEqual(['acme', 'beta']);
  });

  it('there is no grant API without Enterprise, and admins still manage clients', async () => {
    const w = await world();
    expect((await w.a.b.req('PUT', `/api/v1/users/${w.none.id}/grants`, { customer: 'acme', role: 'viewer' })).status).toBe(404);
    expect((await w.a.b.req('GET', `/api/v1/users/${w.none.id}/grants`)).status).toBe(404);
    expect((await w.a.b.req('GET', '/api/v1/approvals')).status).toBe(404);
    expect((await w.a.b.req('POST', '/api/v1/customers', { slug: 'gamma', name: 'Gamma' })).status).toBe(201);
    expect((await w.a.b.req('GET', '/api/v1/customers')).json.customers.map((c: { slug: string }) => c.slug)).toEqual(['acme', 'beta', 'gamma']);
  });

  it('role none cannot be assigned: PATCH and POST /users answer 400 role_requires_enterprise, the role list omits it', async () => {
    const w = await world();
    const later = () => (w.clock.now = new Date(w.clock.now.getTime() + 31_000));
    later();
    expect((await w.a.b.req('POST', '/api/v1/auth/reauth', { code: code(w.a.u.secret, w.clock.now) })).status).toBe(200);
    const viewer = await w.a.b.req('POST', '/api/v1/users', { email: 'v@a.test', role: 'viewer' });
    expect(viewer.status).toBe(201);
    const out = await w.a.b.req('PATCH', `/api/v1/users/${viewer.json.user.id}`, { role: 'none' });
    expect([out.status, out.json.code]).toEqual([400, 'role_requires_enterprise']);
    const made = await w.a.b.req('POST', '/api/v1/users', { email: 'n@a.test', role: 'none' });
    expect([made.status, made.json.code]).toEqual([400, 'role_requires_enterprise']);
    expect((await w.a.b.req('PATCH', `/api/v1/users/${viewer.json.user.id}`, { role: 'superuser' })).json.code).toBe('role_invalid');
    const list = await w.a.b.req('GET', '/api/v1/users');
    expect(list.json.roles.map((r: { role: string }) => r.role)).not.toContain('none');
    expect(await w.db.select({ r: users.role }).from(users).where(and(eq(users.organizationId, w.org), eq(users.email, 'v@a.test')))).toEqual([{ r: 'viewer' }]);
  });
});
