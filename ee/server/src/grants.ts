/**
 * Per-project / per-environment roles (docs/ANALYSIS.md → Enterprise funkcie). A grant only adds to the user's global
 * role; the core applies grants in ctx.project (packages/server/src/access.ts). Managing them: users:manage + reauth.
 */
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import type { Hono } from 'hono';
import {
  ENV, GRANT_ROLES, ROLE_PERMISSIONS, UUID, effectivePermissions, fail, findProject, grantsWithSlugs, loadGrants, roleGrants, tokens, users,
  type AppCtx, type Ctx, type Env, type GrantRole,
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

export function grantRoutes(app: Hono<Env>, ctx: AppCtx) {
  const { db } = ctx;

  /**
   * SEC-42: deploy tokens the user minted through a grant must not outlive it. After a grant is removed or lowered,
   * every deploy token of this user in the project that now needs more than the user may do is revoked.
   */
  async function revokeBeyond(c: Ctx, organizationId: string, user: { id: string; role: string }, projectId: string): Promise<number> {
    const grants = await loadGrants(db, organizationId, user.id, projectId);
    const global = new Set(ROLE_PERMISSIONS[user.role as keyof typeof ROLE_PERMISSIONS] ?? []);
    const rows = await db
      .select({ id: tokens.id, scopes: tokens.scopes, env: tokens.env })
      .from(tokens)
      .where(and(eq(tokens.organizationId, organizationId), eq(tokens.projectId, projectId), eq(tokens.createdByUserId, user.id), eq(tokens.type, 'deploy'), isNull(tokens.revokedAt)));
    let n = 0;
    for (const t of rows) {
      const atEnv = effectivePermissions(global, grants, projectId, t.env ?? undefined);
      const atProject = effectivePermissions(global, grants, projectId, undefined);
      if ((t.scopes as string[]).every((x) => (ENV_SCOPES.has(x) && t.env ? atEnv : atProject).has(x))) continue;
      await db.update(tokens).set({ revokedAt: ctx.now() }).where(and(eq(tokens.organizationId, organizationId), eq(tokens.id, t.id)));
      await ctx.audit({ organizationId, ...ctx.actor(c), action: 'token.revoke', targetId: t.id, projectId, env: t.env, key: 'grant' });
      n++;
    }
    return n;
  }

  app.get('/api/v1/users/:id/grants', async (c) => {
    const u = ctx.user(c, 'users:manage');
    requireEnterprise(ctx);
    const target = await userOf(ctx, c, u.organizationId);
    return c.json({ grants: await grantsWithSlugs(db, u.organizationId, target.id) });
  });

  /** Sets the role for one scope (project, or project + environment): creates the grant or changes its role. */
  app.put('/api/v1/users/:id/grants', async (c) => {
    const u = ctx.user(c, 'users:manage');
    requireWritable(ctx);
    ctx.requireReauth(c);
    const target = await userOf(ctx, c, u.organizationId);
    const b = (await c.req.json().catch(() => undefined)) as Record<string, unknown> | undefined;
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw fail(400, 'Body must be a JSON object', { code: 'body_invalid' });
    const p = typeof b.project === 'string' ? await findProject(db, u.organizationId, b.project) : undefined;
    if (!p) throw fail(404, 'Project not found', { code: 'project_not_found' });
    const env = b.env === undefined || b.env === null || b.env === '' ? null : b.env;
    if (env !== null && (typeof env !== 'string' || !ENV.test(env))) throw fail(400, 'Environment name: letters, digits, . _ -', { code: 'invalid_env' });
    if (typeof b.role !== 'string' || !(GRANT_ROLES as readonly string[]).includes(b.role)) throw fail(400, `role: one of ${GRANT_ROLES.join(', ')}`, { code: 'grant_role_invalid' });
    const role = b.role as GrantRole;
    if (target.role === 'admin') throw fail(409, 'An admin already has every permission everywhere', { code: 'grant_user_admin' });
    const scope = and(eq(roleGrants.organizationId, u.organizationId), eq(roleGrants.userId, target.id), eq(roleGrants.projectId, p.id), env === null ? sql`${roleGrants.env} is null` : eq(roleGrants.env, env));
    const at = ctx.now();
    await ctx.prepareAudit(at);
    const result = await db.transaction(async (tx) => {
      const [old] = await tx.select({ id: roleGrants.id, role: roleGrants.role }).from(roleGrants).where(scope).for('update');
      if (old?.role === role) return { id: old.id, changed: false };
      const id = old
        ? (await tx.update(roleGrants).set({ role }).where(scope).returning({ id: roleGrants.id }))[0]?.id
        : (await tx.insert(roleGrants).values({ organizationId: u.organizationId, userId: target.id, projectId: p.id, env, role, createdByUserId: u.id }).returning({ id: roleGrants.id }))[0]?.id;
      await ctx.audit({ organizationId: u.organizationId, occurredAt: at, ...ctx.actor(c), action: 'grant.set', targetId: target.id, projectId: p.id, env, fromVersion: old?.role ?? null, toVersion: role }, tx);
      return { id, changed: true };
    });
    const revoked = result.changed ? await revokeBeyond(c, u.organizationId, target, p.id) : 0; // a lowered role
    return c.json({ id: result.id, project: p.slug, env, role, changed: result.changed, revokedTokens: revoked });
  });

  app.delete('/api/v1/users/:id/grants/:grant', async (c) => {
    const u = ctx.user(c, 'users:manage');
    requireWritable(ctx, true);
    ctx.requireReauth(c);
    const target = await userOf(ctx, c, u.organizationId);
    const grant = c.req.param('grant');
    const [row] = UUID.test(grant)
      ? await db
          .delete(roleGrants)
          .where(and(eq(roleGrants.organizationId, u.organizationId), eq(roleGrants.userId, target.id), eq(roleGrants.id, grant), isNotNull(roleGrants.projectId)))
          .returning({ projectId: roleGrants.projectId, env: roleGrants.env, role: roleGrants.role })
      : [];
    if (!row?.projectId) throw fail(404, 'Grant not found', { code: 'grant_not_found' });
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'grant.remove', targetId: target.id, projectId: row.projectId, env: row.env, fromVersion: row.role });
    return c.json({ removed: true, revokedTokens: await revokeBeyond(c, u.organizationId, target, row.projectId) });
  });
}
