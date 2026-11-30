/**
 * Customers (clients): a grouping of projects inside the organization (docs/superpowers/specs/2026-11-30-customers-design.md).
 * Managed with the global project:create. Listed only as far as the caller sees them – a name is never shown to someone
 * without access to that customer.
 */
import { and, eq, isNotNull } from 'drizzle-orm';
import type { Hono } from 'hono';
import { grantRows, visibleProjectIds } from '../access.js';
import { findCustomer, lockClientsSso } from '../admin.js';
import { customers, projects, roleGrants, ssoProviders } from '../db/schema.js';
import { fail, isUniqueViolation, type AppCtx, type Env } from '../http.js';
import { SLUG, body, str } from './manage.js';

export function customerRoutes(app: Hono<Env>, ctx: AppCtx) {
  const { db } = ctx;
  const found = async (organizationId: string, slug: string) => {
    const cu = await findCustomer(db, organizationId, slug);
    if (!cu) throw fail(404, 'Customer not found', { code: 'customer_not_found' });
    return cu;
  };

  app.get('/api/v1/customers', async (c) => {
    const u = ctx.user(c);
    const enterprise = ctx.edition().edition === 'enterprise';
    const visible = await visibleProjectIds(db, u, enterprise);
    const all = await db.select({ id: customers.id, slug: customers.slug, name: customers.name }).from(customers).where(eq(customers.organizationId, u.organizationId)).orderBy(customers.slug);
    const ps = (await db.select({ id: projects.id, customerId: projects.customerId }).from(projects).where(and(eq(projects.organizationId, u.organizationId), isNotNull(projects.customerId))))
      .filter((p) => visible === 'all' || visible.has(p.id));
    // a customer grant counts even while the customer has no project yet
    const granted = new Set(visible === 'all' || !enterprise ? [] : (await grantRows(db, u.organizationId, u.id)).map((g) => g.customer));
    return c.json({
      customers: all
        .map((cu) => ({ id: cu.id, slug: cu.slug, name: cu.name, projects: ps.filter((p) => p.customerId === cu.id).length }))
        .filter((cu) => visible === 'all' || cu.projects > 0 || granted.has(cu.slug)),
    });
  });

  app.post('/api/v1/customers', async (c) => {
    const u = ctx.user(c, 'project:create');
    const b = await body(c);
    const slug = str(b.slug, 'slug', 100);
    if (!SLUG.test(slug)) throw fail(400, 'slug: lowercase letters, digits, . _ - (as a project)', { code: 'slug_invalid' });
    const name = b.name === undefined ? slug : str(b.name, 'name');
    let row;
    try {
      [row] = await db.insert(customers).values({ organizationId: u.organizationId, slug, name }).returning({ id: customers.id });
    } catch (e) {
      if (isUniqueViolation(e)) throw fail(409, `Customer ${slug} already exists`, { code: 'customer_exists' });
      throw e;
    }
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'customer.create', customerId: row?.id ?? null });
    return c.json({ slug, name }, 201);
  });

  app.patch('/api/v1/customers/:slug', async (c) => {
    const u = ctx.user(c, 'project:create');
    const b = await body(c);
    const cu = await found(u.organizationId, c.req.param('slug'));
    const name = str(b.name, 'name');
    await db.update(customers).set({ name }).where(and(eq(customers.organizationId, u.organizationId), eq(customers.id, cu.id)));
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'customer.update', customerId: cu.id, fromVersion: cu.name, toVersion: name });
    return c.json({ slug: cu.slug, name });
  });

  /**
   * Only an empty customer; its grants and the SSO rules naming it go with it (a re-created slug gets none back).
   * The rows about the deletion carry the slug in `key`: customer_id points at a client that is gone by then.
   */
  app.delete('/api/v1/customers/:slug', async (c) => {
    const u = ctx.user(c, 'project:create');
    const cu = await found(u.organizationId, c.req.param('slug'));
    const at = ctx.now();
    await ctx.prepareAudit(at);
    await db.transaction(async (tx) => {
      await lockClientsSso(tx, u.organizationId);
      const [p] = await tx.select({ id: projects.id }).from(projects).where(and(eq(projects.organizationId, u.organizationId), eq(projects.customerId, cu.id))).limit(1);
      if (p) throw fail(409, 'The customer still has projects – move them first', { code: 'customer_not_empty' });
      // the providers first: an SSO sign-in locks its provider before its grants (same order, no deadlock)
      const ps = await tx.select({ id: ssoProviders.id, slug: ssoProviders.slug, roleMap: ssoProviders.roleMap }).from(ssoProviders).where(eq(ssoProviders.organizationId, u.organizationId)).orderBy(ssoProviders.id).for('update');
      for (const sp of ps) {
        const rules = sp.roleMap as { customer?: string }[];
        const kept = rules.filter((r) => r.customer !== cu.slug);
        if (kept.length === rules.length) continue;
        await tx.update(ssoProviders).set({ roleMap: kept }).where(and(eq(ssoProviders.organizationId, u.organizationId), eq(ssoProviders.id, sp.id)));
        await ctx.audit({ organizationId: u.organizationId, occurredAt: at, ...ctx.actor(c), action: 'sso.provider.set', targetId: sp.id, key: sp.slug }, tx);
      }
      const gone = await tx
        .delete(roleGrants)
        .where(and(eq(roleGrants.organizationId, u.organizationId), eq(roleGrants.customerId, cu.id)))
        .returning({ userId: roleGrants.userId, env: roleGrants.env, role: roleGrants.role });
      for (const g of gone) await ctx.audit({ organizationId: u.organizationId, occurredAt: at, ...ctx.actor(c), action: 'grant.remove', targetId: g.userId, customerId: cu.id, key: cu.slug, env: g.env, fromVersion: g.role }, tx);
      await tx.delete(customers).where(and(eq(customers.organizationId, u.organizationId), eq(customers.id, cu.id)));
      await ctx.audit({ organizationId: u.organizationId, occurredAt: at, ...ctx.actor(c), action: 'customer.delete', customerId: cu.id, key: cu.slug }, tx);
    });
    return c.json({ slug: cu.slug, deleted: true });
  });
}
