import sodium from 'libsodium-wrappers';
import { and, eq } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadGrants, visibleProjectIds } from '../src/access.js';
import { auditEvents, customers, projects, roleGrants, ssoProviders, users } from '../src/db/schema.js';
import type { ServerExtension } from '../src/edition.js';
import { setup } from './helpers.js';
import { admin, browser, code } from './session.js';

beforeAll(async () => {
  await sodium.ready;
});

/** A server with customer ACME (project shop), loose projects blog and beta-app, and a user with role none. */
async function world(edition: 'enterprise' | 'community' = 'enterprise', extra: Partial<ServerExtension> = {}) {
  const ext: ServerExtension = { edition: () => ({ edition, license: { state: edition === 'enterprise' ? 'valid' : 'none' } }), ...extra };
  const t = await setup(undefined, undefined, { extension: ext });
  const org = await t.org('A');
  const shop = await t.createProject('shop', org);
  const blog = await t.createProject('blog', org);
  await t.createProject('beta-app', org);
  const [acme] = await t.db.insert(customers).values({ organizationId: org, slug: 'acme', name: 'ACME' }).returning({ id: customers.id });
  const customerId = (acme as { id: string }).id;
  await t.db.update(projects).set({ customerId }).where(and(eq(projects.organizationId, org), eq(projects.slug, 'shop')));
  const u = await admin(t, org, { role: 'none', email: 'n@example.com' });
  const [row] = await t.db.select({ id: users.id }).from(users).where(eq(users.email, u.email));
  const userId = (row as { id: string }).id;
  const b = browser(t);
  await b.login(u.email, u.password, code(u.secret, t.clock.now));
  const grant = (role: string, env: string | null = null, on: { customerId: string } | { projectId: string } = { customerId }) =>
    t.db.insert(roleGrants).values({ organizationId: org, userId, env, role, ...on });
  /** Another signed-in user with a global role. */
  const as = async (role: string) => {
    const p = await admin(t, org, { role, email: `${role}@example.com` });
    const br = browser(t);
    await br.login(p.email, p.password, code(p.secret, t.clock.now));
    return br;
  };
  return { ...t, org, shop, blog, customerId, userId, b, grant, as };
}

describe('customer grants', () => {
  it('customer grant gives access to every project of the customer, also one added later', async () => {
    const w = await world();
    await w.grant('viewer');
    expect((await w.b.req('GET', '/api/v1/projects/shop/manifests')).status).toBe(200);
    expect((await w.b.req('GET', '/api/v1/projects/blog/manifests')).status).toBe(403);
    await w.db.update(projects).set({ customerId: w.customerId }).where(and(eq(projects.organizationId, w.org), eq(projects.slug, 'blog')));
    expect((await w.b.req('GET', '/api/v1/projects/blog/manifests')).status).toBe(200);
  });

  it('foreign project and missing project answer the same 403', async () => {
    const w = await world();
    await w.grant('viewer');
    const foreign = await w.b.req('GET', '/api/v1/projects/beta-app/manifests');
    const missing = await w.b.req('GET', '/api/v1/projects/nope/manifests');
    expect(foreign.status).toBe(403);
    expect(missing.status).toBe(foreign.status);
    expect(missing.json.code).toBe(foreign.json.code);
    expect(JSON.stringify(foreign.json)).not.toContain('beta-app');
  });

  it('customer grant for one env', async () => {
    const w = await world();
    await w.grant('operator', 'prod');
    expect((await w.b.req('GET', '/api/v1/projects/shop/envs/prod/snapshots/latest')).status).toBe(404); // past the permission check: no snapshot yet
    expect((await w.b.req('GET', '/api/v1/projects/shop/envs/staging/snapshots/latest')).status).toBe(403);
  });

  it('community ignores customer grants and role none sees nothing', async () => {
    const w = await world('community');
    await w.grant('viewer');
    expect((await w.b.req('GET', '/api/v1/projects/shop/manifests')).status).toBe(403);
  });

  it('auth/me carries the expanded grants with the project slug; visibleProjectIds lists the customer projects', async () => {
    const w = await world();
    await w.grant('viewer');
    const me = await w.b.req('GET', '/api/v1/auth/me');
    expect(me.json.grants).toMatchObject([{ project: 'shop', customer: 'acme', env: null, role: 'viewer' }]);
    expect(await loadGrants(w.db, w.org, w.userId)).toMatchObject([{ projectId: w.shop.id, customerId: w.customerId, source: 'manual' }]);
    const principal = { kind: 'user' as const, organizationId: w.org, id: w.userId, permissions: new Set<string>(), projectId: null, env: null };
    expect(await visibleProjectIds(w.db, principal, true)).toEqual(new Set([w.shop.id]));
    expect(await visibleProjectIds(w.db, principal, false)).toEqual(new Set());
    expect(await visibleProjectIds(w.db, { ...principal, permissions: new Set(['manifest:read']) }, true)).toBe('all');
    // a token never sees "all", whatever its scopes
    expect(await visibleProjectIds(w.db, { ...principal, kind: 'token', permissions: new Set(['manifest:read']) }, true)).toEqual(new Set());
  });

  it('a project removed from the customer is out of reach of the customer grant', async () => {
    const w = await world();
    await w.grant('viewer');
    expect((await w.b.req('GET', '/api/v1/projects/shop/manifests')).status).toBe(200);
    await w.db.update(projects).set({ customerId: null }).where(eq(projects.id, w.shop.id));
    expect((await w.b.req('GET', '/api/v1/projects/shop/manifests')).status).toBe(403);
  });

  it('a project grant and a customer grant on the same project coexist', async () => {
    const w = await world();
    await w.grant('viewer');
    await w.grant('operator', null, { projectId: w.shop.id });
    expect((await loadGrants(w.db, w.org, w.userId)).map((g) => [g.role, g.customerId])).toEqual(expect.arrayContaining([['viewer', w.customerId], ['operator', null]]));
    await w.db.delete(roleGrants).where(eq(roleGrants.customerId, w.customerId));
    expect((await w.b.req('GET', '/api/v1/projects/shop/manifests')).status).toBe(200);
  });
});

/** Customer Beta s.r.o. with project beta-app – what a user without access must never see. */
async function beta(w: Awaited<ReturnType<typeof world>>) {
  const [row] = await w.db.insert(customers).values({ organizationId: w.org, slug: 'beta', name: 'Beta s.r.o.' }).returning({ id: customers.id });
  const id = (row as { id: string }).id;
  await w.db.update(projects).set({ customerId: id }).where(and(eq(projects.organizationId, w.org), eq(projects.slug, 'beta-app')));
  return id;
}
const auditOf = (w: Awaited<ReturnType<typeof world>>, action: string) => w.db.select().from(auditEvents).where(eq(auditEvents.action, action));

describe('customers API', () => {
  it('maintainer creates, renames and deletes a customer; non-empty delete is 409; all audited', async () => {
    const w = await world();
    const m = await w.as('maintainer');
    expect(await m.req('POST', '/api/v1/customers', { slug: 'beta', name: 'Beta s.r.o.' })).toMatchObject({ status: 201, json: { slug: 'beta', name: 'Beta s.r.o.' } });
    expect((await m.req('POST', '/api/v1/customers', { slug: 'beta' })).json.code).toBe('customer_exists');
    expect(await m.req('POST', '/api/v1/customers', { slug: 'Bad Slug' })).toMatchObject({ status: 400, json: { code: 'slug_invalid' } });
    expect((await w.b.req('POST', '/api/v1/customers', { slug: 'mine' })).status).toBe(403);
    expect(await m.req('PATCH', '/api/v1/customers/beta', { name: 'Beta a.s.' })).toMatchObject({ status: 200, json: { slug: 'beta', name: 'Beta a.s.' } });
    expect((await m.req('PATCH', '/api/v1/customers/nope', { name: 'x' })).json.code).toBe('customer_not_found');
    expect(await m.req('DELETE', '/api/v1/customers/acme')).toMatchObject({ status: 409, json: { code: 'customer_not_empty' } });
    const [b] = await w.db.select({ id: customers.id }).from(customers).where(eq(customers.slug, 'beta'));
    const betaId = (b as { id: string }).id;
    await w.grant('viewer', null, { customerId: betaId });
    expect((await m.req('DELETE', '/api/v1/customers/beta')).status).toBe(200);
    expect(await w.db.select().from(customers).where(eq(customers.slug, 'beta'))).toEqual([]);
    expect(await w.db.select().from(roleGrants).where(eq(roleGrants.customerId, betaId))).toEqual([]);
    for (const a of ['customer.create', 'customer.update', 'customer.delete']) expect((await auditOf(w, a)).map((e) => e.customerId), a).toEqual([betaId]);
    expect(await auditOf(w, 'grant.remove')).toMatchObject([{ customerId: betaId, targetId: w.userId, fromVersion: 'viewer' }]);
  });

  it('deleting a customer removes the SSO rules for it; re-created, no rule refers to it', async () => {
    const w = await world();
    const m = await w.as('maintainer');
    expect((await m.req('POST', '/api/v1/customers', { slug: 'beta' })).status).toBe(201);
    const rules = [{ group: 'eg-view', role: 'viewer' }, { group: 'cust-acme', role: 'operator', customer: 'acme' }];
    const provider = { organizationId: w.org, issuer: 'https://idp.test', clientId: 'c', clientSecretSealed: 'x' };
    const [p1] = await w.db.insert(ssoProviders).values({ ...provider, slug: 'corp', name: 'Corp', roleMap: [...rules, { group: 'cust-beta', role: 'maintainer', customer: 'beta' }] }).returning({ id: ssoProviders.id });
    await w.db.insert(ssoProviders).values({ ...provider, slug: 'other', name: 'Other', roleMap: rules });
    expect((await m.req('DELETE', '/api/v1/customers/beta')).status).toBe(200);
    const maps = async () => (await w.db.select({ slug: ssoProviders.slug, roleMap: ssoProviders.roleMap }).from(ssoProviders).orderBy(ssoProviders.slug)).map((p) => [p.slug, p.roleMap]);
    expect(await maps()).toEqual([['corp', rules], ['other', rules]]);
    expect(await auditOf(w, 'sso.provider.set')).toMatchObject([{ targetId: p1!.id, key: 'corp' }]);
    expect((await m.req('POST', '/api/v1/customers', { slug: 'beta' })).status).toBe(201);
    expect(await maps()).toEqual([['corp', rules], ['other', rules]]);
  });

  it('project gets and changes its customer; audit stores ids, not slugs', async () => {
    const w = await world();
    const m = await w.as('maintainer');
    await m.req('POST', '/api/v1/customers', { slug: 'beta', name: 'Beta s.r.o.' });
    expect((await m.req('POST', '/api/v1/projects', { slug: 'p2', customer: 'nope' })).json.code).toBe('customer_not_found');
    expect(await m.req('POST', '/api/v1/projects', { slug: 'p2', customer: 'acme' })).toMatchObject({ status: 201, json: { slug: 'p2', customer: { slug: 'acme', name: 'ACME' } } });
    const p2 = () => m.req('GET', '/api/v1/projects').then((r) => r.json.projects.find((p: { slug: string }) => p.slug === 'p2').customer);
    expect(await p2()).toEqual({ slug: 'acme', name: 'ACME' });
    expect(await m.req('PATCH', '/api/v1/projects/p2', { customer: 'beta' })).toMatchObject({ status: 200, json: { slug: 'p2', customer: { slug: 'beta', name: 'Beta s.r.o.' } } });
    expect(await p2()).toEqual({ slug: 'beta', name: 'Beta s.r.o.' });
    const [row] = await auditOf(w, 'project.update');
    const [bc] = await w.db.select({ id: customers.id }).from(customers).where(eq(customers.slug, 'beta'));
    expect(row).toMatchObject({ key: 'customer', fromVersion: w.customerId, toVersion: (bc as { id: string }).id, customerId: (bc as { id: string }).id });
    expect(JSON.stringify(row)).not.toContain('acme');
    expect(JSON.stringify(row)).not.toContain('beta');
    expect((await m.req('PATCH', '/api/v1/projects/p2', { customer: null })).json.customer).toBeNull();
    expect(await p2()).toBeNull();
    expect((await m.req('PATCH', '/api/v1/projects/nope', { customer: null })).json.code).toBe('project_not_found');
    expect((await m.req('PATCH', '/api/v1/projects/p2', { customer: 'nope' })).json.code).toBe('customer_not_found');
    expect((await w.b.req('PATCH', '/api/v1/projects/p2', { customer: 'acme' })).status).toBe(403);
  });

  it('role none lists only granted projects and customers', async () => {
    const w = await world();
    await beta(w);
    await w.grant('operator');
    const [g] = await w.db.insert(customers).values({ organizationId: w.org, slug: 'gamma', name: 'Gamma' }).returning({ id: customers.id });
    await w.grant('viewer', null, { customerId: (g as { id: string }).id }); // a granted customer without projects is listed too
    const ps = await w.b.req('GET', '/api/v1/projects');
    expect(ps.json.projects.map((p: { slug: string; customer: unknown }) => [p.slug, p.customer])).toEqual([['shop', { slug: 'acme', name: 'ACME' }]]);
    const cs = await w.b.req('GET', '/api/v1/customers');
    expect(cs.json.customers).toEqual([{ id: expect.any(String), slug: 'acme', name: 'ACME', projects: 1 }, { id: (g as { id: string }).id, slug: 'gamma', name: 'Gamma', projects: 0 }]); // the id: names for client ids in the audit
    const v = await w.b.req('GET', '/api/v1/vault');
    expect(v.json.projects).toEqual([{ slug: 'shop', enabled: false, customer: 'acme' }]);
    for (const r of [ps, cs, v]) for (const s of ['beta-app', 'Beta s.r.o.', 'blog']) expect(JSON.stringify(r.json)).not.toContain(s);
  });

  it('community: role none gets 403 on the project list and sees no customer', async () => {
    const w = await world('community');
    await w.grant('viewer');
    expect(await w.b.req('GET', '/api/v1/projects')).toMatchObject({ status: 403, json: { code: 'forbidden_permission' } });
    expect((await w.b.req('GET', '/api/v1/customers')).json.customers).toEqual([]);
  });

  it('viewer (global) sees all projects with their customer', async () => {
    const w = await world();
    await beta(w);
    const v = await w.as('viewer');
    expect((await v.req('GET', '/api/v1/projects')).json.projects.map((p: { slug: string; customer: unknown }) => [p.slug, p.customer])).toEqual([
      ['beta-app', { slug: 'beta', name: 'Beta s.r.o.' }],
      ['blog', null],
      ['shop', { slug: 'acme', name: 'ACME' }],
    ]);
    expect((await v.req('GET', '/api/v1/customers')).json.customers).toEqual([{ id: expect.any(String), slug: 'acme', name: 'ACME', projects: 1 }, { id: expect.any(String), slug: 'beta', name: 'Beta s.r.o.', projects: 1 }]);
  });

  it('moving a project revokes deploy tokens of lost access', async () => {
    const calls: string[][] = [];
    const w = await world('enterprise', { projectAccessChanged: async (_ctx, _c, organizationId, projectId) => void calls.push([organizationId, projectId]) });
    const m = await w.as('maintainer');
    expect((await m.req('PATCH', '/api/v1/projects/blog', { customer: 'acme' })).status).toBe(200);
    expect(calls).toEqual([[w.org, w.blog.id]]);
    await m.req('PATCH', '/api/v1/projects/blog', { customer: 'acme', name: 'Blog' }); // no customer change, no call
    expect(calls).toHaveLength(1);
    await m.req('PATCH', '/api/v1/projects/blog', { customer: null });
    expect(calls).toEqual([[w.org, w.blog.id], [w.org, w.blog.id]]);
  });

  it('audit and approvals filter by customer', async () => {
    const w = await world();
    const m = await w.as('maintainer');
    await m.req('POST', '/api/v1/projects', { slug: 'p-acme', customer: 'acme' });
    await m.req('POST', '/api/v1/projects', { slug: 'p-loose' });
    await m.req('PATCH', '/api/v1/customers/acme', { name: 'ACME Corp' });
    const r = await m.req('GET', '/api/v1/audit?customer=acme');
    expect(r.json.events.map((e: { action: string; project: string | null }) => [e.action, e.project])).toEqual([['customer.update', null], ['project.create', 'p-acme']]);
    expect((await m.req('GET', '/api/v1/audit?customer=nope')).json.code).toBe('customer_not_found');
    // approvals (Enterprise route): ee/server/test/approvals.test.ts
  });

  it('the org-wide audit names the customer; the project audit never does', async () => {
    const w = await world();
    const m = await w.as('maintainer');
    await m.req('PATCH', '/api/v1/projects/blog', { customer: 'acme' });
    const all = (await m.req('GET', '/api/v1/audit?action=project.update')).json.events;
    expect(all.map((e: { project: string; customer: string | null }) => [e.project, e.customer])).toEqual([['blog', 'acme']]);
    const own = (await m.req('GET', '/api/v1/projects/blog/audit')).json.events;
    expect(own).toHaveLength(1);
    expect('customer' in own[0]).toBe(false);
    expect(JSON.stringify(own)).not.toContain('acme');
  });

  it('audit by customer lists projects moved to and away from it', async () => {
    const w = await world();
    const m = await w.as('maintainer');
    await m.req('PATCH', '/api/v1/projects/blog', { customer: 'acme' });
    await m.req('PATCH', '/api/v1/projects/blog', { customer: null });
    const r = await m.req('GET', '/api/v1/audit?customer=acme&action=project.update');
    expect(r.json.events.map((e: { project: string; fromVersion: string | null; toVersion: string | null }) => [e.project, e.fromVersion, e.toVersion])).toEqual([
      ['blog', w.customerId, null],
      ['blog', null, w.customerId],
    ]);
  });

  it('customer.update records the old and the new name', async () => {
    const w = await world();
    const m = await w.as('maintainer');
    await m.req('PATCH', '/api/v1/customers/acme', { name: 'ACME Corp' });
    expect(await auditOf(w, 'customer.update')).toMatchObject([{ customerId: w.customerId, fromVersion: 'ACME', toVersion: 'ACME Corp' }]);
  });
});
