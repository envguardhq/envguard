import sodium from 'libsodium-wrappers';
import { and, eq } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadGrants, visibleProjectIds } from '../src/access.js';
import { customers, projects, roleGrants, users } from '../src/db/schema.js';
import type { ServerExtension } from '../src/edition.js';
import { setup } from './helpers.js';
import { admin, browser, code } from './session.js';

beforeAll(async () => {
  await sodium.ready;
});

/** A server with customer ACME (project shop), loose projects blog and beta-app, and a user with role none. */
async function world(edition: 'enterprise' | 'community' = 'enterprise') {
  const ext: ServerExtension = { edition: () => ({ edition, license: { state: edition === 'enterprise' ? 'valid' : 'none' } }) };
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
  const grant = (role: string, env: string | null = null) => t.db.insert(roleGrants).values({ organizationId: org, userId, customerId, env, role });
  return { ...t, org, shop, blog, customerId, userId, b, grant };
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
    expect((await w.b.req('GET', '/api/v1/projects/shop/envs/prod/snapshots/latest')).status).not.toBe(403);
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
  });
});
