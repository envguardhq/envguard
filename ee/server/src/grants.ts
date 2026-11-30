/**
 * Per-project / per-environment / per-customer roles (docs/ANALYSIS.md → Enterprise funkcie). A grant only adds to the user's global
 * role; the core applies grants in ctx.project (packages/server/src/access.ts). Managing them: users:manage + reauth.
 */
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import type { Hono } from 'hono';
import {
  ENV, GRANT_ROLES, ROLE_PERMISSIONS, UUID, effectivePermissions, fail, findCustomer, findProject, grantRows, loadGrants, projects, roleGrants, tokens, users,
  type AppCtx, type Ctx, type Env, type Grant, type GrantRole, type MoveImpact,
} from '@envguardhq/server';
import { requireEnterprise, requireWritable } from './guard.js';

const userOf = async (ctx: AppCtx, c: Ctx, organizationId: string) => {
  const id = c.req.param('id') ?? '';
  const [row] = UUID.test(id) ? await ctx.db.select({ id: users.id, role: users.role }).from(users).where(and(eq(users.organizationId, organizationId), eq(users.id, id))) : [];
  if (!row) throw fail(404, 'User not found', { code: 'user_not_found' });
  return row;
};

/** Scopes whose routes check the token's environment (same set as the core's token creation). */
const ENV_SCOPES = new Set(['env:report', 'env:read', 'vault:read']);

type User = { id: string; role: string };

/**
 * SEC-42: deploy tokens the user minted through a grant must not outlive it. After a grant is removed or lowered (or
 * a project left the customer it was granted through), every deploy token of this user in the project that now needs
 * more than the user may do is revoked.
 */
export async function revokeBeyond(ctx: AppCtx, c: Ctx, organizationId: string, user: User, projectId: string): Promise<number> {
  const beyond = await tokensBeyond(ctx, organizationId, user, projectId, await loadGrants(ctx.db, organizationId, user.id, projectId));
  for (const t of beyond) {
    await ctx.db.update(tokens).set({ revokedAt: ctx.now() }).where(and(eq(tokens.organizationId, organizationId), eq(tokens.id, t.id)));
    await ctx.audit({ organizationId, ...ctx.actor(c), action: 'token.revoke', targetId: t.id, projectId, env: t.env, key: 'grant' });
  }
  return beyond.length;
}

/** The user's live deploy tokens in the project that need more than the global role and `grants` give there. */
async function tokensBeyond(ctx: AppCtx, organizationId: string, user: User, projectId: string, grants: readonly Grant[]) {
  const global = new Set(ROLE_PERMISSIONS[user.role as keyof typeof ROLE_PERMISSIONS] ?? []);
  const rows = await ctx.db
    .select({ id: tokens.id, scopes: tokens.scopes, env: tokens.env })
    .from(tokens)
    .where(and(eq(tokens.organizationId, organizationId), eq(tokens.projectId, projectId), eq(tokens.createdByUserId, user.id), eq(tokens.type, 'deploy'), isNull(tokens.revokedAt)));
  const atProject = effectivePermissions(global, grants, projectId, undefined);
  return rows.filter((t) => {
    const atEnv = effectivePermissions(global, grants, projectId, t.env ?? undefined);
    return !(t.scopes as string[]).every((x) => (ENV_SCOPES.has(x) && t.env ? atEnv : atProject).has(x));
  });
}

/** revokeBeyond for every project of a customer (a customer grant was removed or lowered). */
export async function revokeBeyondCustomer(ctx: AppCtx, c: Ctx, organizationId: string, user: User, customerId: string): Promise<number> {
  const ps = await ctx.db.select({ id: projects.id }).from(projects).where(and(eq(projects.organizationId, organizationId), eq(projects.customerId, customerId)));
  let n = 0;
  for (const p of ps) n += await revokeBeyond(ctx, c, organizationId, user, p.id);
  return n;
}

/**
 * The extension hook after a project changed its customer: everyone with a grant on the project or on its former or
 * new customer gets revokeBeyond there (only the former customer's people can have lost access).
 */
export async function revokeAfterMove(ctx: AppCtx, c: Ctx, organizationId: string, projectId: string, formerCustomerId: string | null): Promise<void> {
  const now = await customerOfProject(ctx, organizationId, projectId);
  for (const [u] of await grantsAround(ctx, organizationId, projectId, [formerCustomerId, now])) await revokeBeyond(ctx, c, organizationId, u, projectId);
}

/**
 * The extension hook before a move (nothing written): gain / lose = users who start / stop seeing the project through
 * grants (a global role that reads every project never counts), tokens = what revokeAfterMove would then revoke.
 */
export async function previewMove(ctx: AppCtx, organizationId: string, projectId: string, toCustomerId: string | null): Promise<MoveImpact> {
  const from = await customerOfProject(ctx, organizationId, projectId);
  const out = { gain: 0, lose: 0, tokens: 0 };
  const grantsApply = ctx.edition().edition === 'enterprise'; // Community ignores grants: nobody gains or loses through them
  for (const [u, gs, disabled] of await grantsAround(ctx, organizationId, projectId, [from, toCustomerId])) {
    // the grants that reach the project while it belongs to `cid` (customer grants expanded onto it, as loadGrants does)
    const at = (cid: string | null): Grant[] => gs.filter((g) => g.projectId === projectId || (cid !== null && g.customerId === cid)).map((g) => ({ ...g, projectId }));
    const [before, after] = [at(from), at(toCustomerId)];
    // a disabled account sees nothing either way – only its deploy tokens matter
    if (grantsApply && !disabled && !ROLE_PERMISSIONS[u.role as keyof typeof ROLE_PERMISSIONS]?.includes('manifest:read')) {
      if (!before.length && after.length) out.gain++;
      if (before.length && !after.length) out.lose++;
    }
    out.tokens += (await tokensBeyond(ctx, organizationId, u, projectId, after)).length;
  }
  return out;
}

const customerOfProject = async (ctx: AppCtx, organizationId: string, projectId: string) =>
  (await ctx.db.select({ customerId: projects.customerId }).from(projects).where(and(eq(projects.organizationId, organizationId), eq(projects.id, projectId))))[0]?.customerId ?? null;

/** A grant row as stored: on a project, or on a customer (projectId null). */
type StoredGrant = Omit<Grant, 'projectId'> & { projectId: string | null };

/** Everyone with a grant on the project or on one of these customers, with those grants and whether the account is disabled. */
async function grantsAround(ctx: AppCtx, organizationId: string, projectId: string, customerIds: (string | null)[]) {
  const cids = customerIds.filter((x): x is string => x !== null);
  const rows = await ctx.db
    .select({ userId: users.id, userRole: users.role, disabledAt: users.disabledAt, id: roleGrants.id, projectId: roleGrants.projectId, customerId: roleGrants.customerId, env: roleGrants.env, role: roleGrants.role, source: roleGrants.source })
    .from(roleGrants)
    .innerJoin(users, and(eq(users.organizationId, roleGrants.organizationId), eq(users.id, roleGrants.userId)))
    .where(and(eq(roleGrants.organizationId, organizationId), cids.length ? or(eq(roleGrants.projectId, projectId), inArray(roleGrants.customerId, cids)) : eq(roleGrants.projectId, projectId)));
  const by = new Map<string, [User, StoredGrant[], boolean]>();
  for (const { userId, userRole, disabledAt, ...g } of rows) {
    const e = by.get(userId) ?? [{ id: userId, role: userRole }, [], disabledAt !== null];
    e[1].push(g as StoredGrant);
    by.set(userId, e);
  }
  return [...by.values()];
}

export function grantRoutes(app: Hono<Env>, ctx: AppCtx) {
  const { db } = ctx;

  app.get('/api/v1/users/:id/grants', async (c) => {
    const u = ctx.user(c, 'users:manage');
    requireEnterprise(ctx);
    const target = await userOf(ctx, c, u.organizationId);
    return c.json({ grants: await grantRows(db, u.organizationId, target.id) });
  });

  /**
   * Sets the role for one scope (project, project + environment, or a whole customer – optionally one environment of
   * each of its projects): creates the manual grant or changes its role. An SSO grant on the same scope is left alone.
   */
  app.put('/api/v1/users/:id/grants', async (c) => {
    const u = ctx.user(c, 'users:manage');
    requireWritable(ctx);
    ctx.requireReauth(c);
    const target = await userOf(ctx, c, u.organizationId);
    const b = (await c.req.json().catch(() => undefined)) as Record<string, unknown> | undefined;
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw fail(400, 'Body must be a JSON object', { code: 'body_invalid' });
    const given = (v: unknown) => v !== undefined && v !== null && v !== '';
    if (given(b.project) === given(b.customer)) throw fail(400, 'Give exactly one of project or customer', { code: 'grant_target_invalid' });
    let on: { projectId: string } | { customerId: string };
    let out: { project: string } | { customer: string };
    if (given(b.project)) {
      const p = typeof b.project === 'string' ? await findProject(db, u.organizationId, b.project) : undefined;
      if (!p) throw fail(404, 'Project not found', { code: 'project_not_found' });
      on = { projectId: p.id };
      out = { project: p.slug };
    } else {
      const cu = typeof b.customer === 'string' ? await findCustomer(db, u.organizationId, b.customer) : undefined;
      if (!cu) throw fail(404, 'Customer not found', { code: 'customer_not_found' });
      on = { customerId: cu.id };
      out = { customer: cu.slug };
    }
    const env = b.env === undefined || b.env === null || b.env === '' ? null : b.env;
    if (env !== null && (typeof env !== 'string' || !ENV.test(env))) throw fail(400, 'Environment name: letters, digits, . _ -', { code: 'invalid_env' });
    if (typeof b.role !== 'string' || !(GRANT_ROLES as readonly string[]).includes(b.role)) throw fail(400, `role: one of ${GRANT_ROLES.join(', ')}`, { code: 'grant_role_invalid' });
    const role = b.role as GrantRole;
    if (target.role === 'admin') throw fail(409, 'An admin already has every permission everywhere', { code: 'grant_user_admin' });
    const scope = and(
      eq(roleGrants.organizationId, u.organizationId), eq(roleGrants.userId, target.id), eq(roleGrants.source, 'manual'),
      'projectId' in on ? eq(roleGrants.projectId, on.projectId) : eq(roleGrants.customerId, on.customerId),
      env === null ? sql`${roleGrants.env} is null` : eq(roleGrants.env, env),
    );
    const ids = { projectId: 'projectId' in on ? on.projectId : null, customerId: 'customerId' in on ? on.customerId : null };
    const at = ctx.now();
    await ctx.prepareAudit(at);
    const result = await db.transaction(async (tx) => {
      const [old] = await tx.select({ id: roleGrants.id, role: roleGrants.role }).from(roleGrants).where(scope).for('update');
      if (old?.role === role) return { id: old.id, changed: false };
      const id = old
        ? (await tx.update(roleGrants).set({ role }).where(scope).returning({ id: roleGrants.id }))[0]?.id
        : (await tx.insert(roleGrants).values({ organizationId: u.organizationId, userId: target.id, ...on, env, role, createdByUserId: u.id }).returning({ id: roleGrants.id }))[0]?.id;
      await ctx.audit({ organizationId: u.organizationId, occurredAt: at, ...ctx.actor(c), action: 'grant.set', targetId: target.id, ...ids, env, fromVersion: old?.role ?? null, toVersion: role }, tx);
      return { id, changed: true };
    });
    // a lowered role
    const revoked = !result.changed ? 0 : 'projectId' in on ? await revokeBeyond(ctx, c, u.organizationId, target, on.projectId) : await revokeBeyondCustomer(ctx, c, u.organizationId, target, on.customerId);
    return c.json({ id: result.id, ...out, env, role, changed: result.changed, revokedTokens: revoked });
  });

  /** Removes a project or customer grant, manual or from SSO (SSO gives it back at the next sign-in only while the group still matches). */
  app.delete('/api/v1/users/:id/grants/:grant', async (c) => {
    const u = ctx.user(c, 'users:manage');
    requireWritable(ctx, true);
    ctx.requireReauth(c);
    const target = await userOf(ctx, c, u.organizationId);
    const grant = c.req.param('grant');
    const [row] = UUID.test(grant)
      ? await db
          .delete(roleGrants)
          .where(and(eq(roleGrants.organizationId, u.organizationId), eq(roleGrants.userId, target.id), eq(roleGrants.id, grant)))
          .returning({ projectId: roleGrants.projectId, customerId: roleGrants.customerId, env: roleGrants.env, role: roleGrants.role })
      : [];
    if (!row) throw fail(404, 'Grant not found', { code: 'grant_not_found' });
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'grant.remove', targetId: target.id, projectId: row.projectId, customerId: row.customerId, env: row.env, fromVersion: row.role });
    const revoked = row.projectId ? await revokeBeyond(ctx, c, u.organizationId, target, row.projectId) : await revokeBeyondCustomer(ctx, c, u.organizationId, target, row.customerId as string);
    return c.json({ removed: true, revokedTokens: revoked });
  });
}
