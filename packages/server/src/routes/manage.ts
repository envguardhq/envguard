/** Team web API: audit log, projects, users, tokens, system. Values of secrets never pass through here. */
import { and, count, desc, eq, gt, gte, inArray, isNull, lt, or, sql, type SQL } from 'drizzle-orm';
import type { Hono } from 'hono';
import { ROLE_PERMISSIONS, hashPassword, removePasskeys, revokeSessions, ssoEnforced, ssoRequired, temporaryPassword } from '../auth.js';
import { assertBareNameFree, bareNameHeir, createProject, findCustomer, findProject, lockProjectNames, projectAmbiguous, projectRefSql, resolveProject } from '../admin.js';
import { AUDIT_ACTIONS, ROLES, SCOPES, approvalRequests, auditEvents, customers, manifests, passkeys, projects, roleGrants, sessions, snapshots, tokens, users, vaultKeys, vaultValues, type Role, type Scope } from '../db/schema.js';
import { ENV, UUID, fail, isUniqueViolation, type AppCtx, type Ctx, type Env } from '../http.js';
import { createToken, type TokenType } from '../tokens.js';
import type { Db } from '../db/client.js';
import { compareVersions, formatProjectRef } from '@envguardhq/core';
import { VERSION } from '../version.js';
import { auditRetentionDays } from '../edition.js';
import { ANY_ENV, effectivePermissions, grantAllows, visibleProjectIds, type Grant } from '../access.js';

export const SLUG = /^[a-z0-9][a-z0-9._-]{0,99}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function body(c: Ctx): Promise<Record<string, unknown>> {
  const data = await c.req.json().catch(() => undefined);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw fail(400, 'Body must be a JSON object', { code: 'body_invalid' });
  return data as Record<string, unknown>;
}
export const str = (v: unknown, name: string, max = 200): string => {
  if (typeof v !== 'string' || !v.trim() || v.length > max) throw fail(400, `${name} must be a non-empty string (max ${max})`, { code: 'field_invalid', field: name, max });
  return v.trim();
};

export function manageRoutes(app: Hono<Env>, ctx: AppCtx) {
  const { db } = ctx;

  /** 'none' (only what grants give) exists only in Enterprise – Community ignores grants, so it would see nothing. */
  const assignableRoles = (): readonly Role[] => (ctx.edition().edition === 'enterprise' ? ROLES : ROLES.filter((r) => r !== 'none'));
  const checkRole = (role: unknown): Role => {
    if (!(ROLES as readonly unknown[]).includes(role)) throw fail(400, `role must be one of ${assignableRoles().join(', ')}`, { code: 'role_invalid' });
    if (!assignableRoles().includes(role as Role)) throw fail(400, 'The role none needs Enterprise', { code: 'role_requires_enterprise' });
    return role as Role;
  };

  /** withCustomer: the customer's slug – only for the org-wide audit (a project's readers may not see its customer). */
  async function listAudit(c: Ctx, organizationId: string, withCustomer: boolean, ...filters: SQL[]) {
    const where: SQL[] = [eq(auditEvents.organizationId, organizationId), ...filters];
    const action = c.req.query('action');
    if (action !== undefined && action !== '') {
      if (!(AUDIT_ACTIONS as readonly string[]).includes(action)) throw fail(400, `Unknown action (one of ${AUDIT_ACTIONS.join(', ')})`);
      where.push(eq(auditEvents.action, action));
    }
    for (const [name, op] of [['since', gte], ['until', lt]] as const) {
      const v = c.req.query(name);
      if (v === undefined || v === '') continue;
      const d = new Date(v);
      if (Number.isNaN(d.getTime())) throw fail(400, `${name} must be an ISO date`);
      where.push(op(auditEvents.occurredAt, d));
    }
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 100) || 100, 1), 500);
    const events = await db
      .select({
        id: auditEvents.id,
        occurredAt: auditEvents.occurredAt,
        actorType: auditEvents.actorType,
        actorId: auditEvents.actorId,
        action: auditEvents.action,
        targetId: auditEvents.targetId,
        projectId: auditEvents.projectId,
        customerId: auditEvents.customerId,
        env: auditEvents.env,
        key: auditEvents.key,
        fromVersion: auditEvents.fromVersion,
        toVersion: auditEvents.toVersion,
        host: auditEvents.host,
      })
      .from(auditEvents)
      .where(and(...where))
      .orderBy(desc(auditEvents.occurredAt), desc(auditEvents.id))
      .limit(limit);
    // readable names for the web: users by e-mail, tokens by name, projects by full name (client/project)
    const ids = [...new Set(events.flatMap((e) => [e.actorId, e.targetId]).filter((x): x is string => !!x))];
    const pids = [...new Set(events.map((e) => e.projectId).filter((x): x is string => !!x))];
    const cids = withCustomer ? [...new Set(events.map((e) => e.customerId).filter((x): x is string => !!x))] : [];
    const [us, ts, ps, cs] = await Promise.all([
      ids.length ? db.select({ id: users.id, label: users.email }).from(users).where(and(eq(users.organizationId, organizationId), inArray(users.id, ids))) : [],
      ids.length ? db.select({ id: tokens.id, label: tokens.name }).from(tokens).where(and(eq(tokens.organizationId, organizationId), inArray(tokens.id, ids))) : [],
      pids.length
        ? db.select({ id: projects.id, label: projectRefSql }).from(projects).leftJoin(customers, and(eq(customers.organizationId, projects.organizationId), eq(customers.id, projects.customerId))).where(and(eq(projects.organizationId, organizationId), inArray(projects.id, pids)))
        : [],
      cids.length ? db.select({ id: customers.id, label: customers.slug }).from(customers).where(and(eq(customers.organizationId, organizationId), inArray(customers.id, cids))) : [],
    ]);
    const label = new Map([...us, ...ts, ...ps, ...cs].map((r) => [r.id, r.label]));
    return events.map(({ projectId: pid, customerId: cid, ...e }) => ({
      ...e,
      actorLabel: e.actorId ? (label.get(e.actorId) ?? null) : null,
      targetLabel: e.targetId ? (label.get(e.targetId) ?? null) : null,
      project: pid ? (label.get(pid) ?? null) : null,
      ...(withCustomer ? { customer: cid ? (label.get(cid) ?? null) : null } : {}),
    }));
  }

  app.get('/api/v1/projects/:p/audit', async (c) => {
    const p = await ctx.project(c, 'audit:read');
    return c.json({ project: p.ref, events: await listAudit(c, p.organizationId, false, eq(auditEvents.projectId, p.id)) });
  });

  app.get('/api/v1/audit', async (c) => {
    const u = ctx.user(c, 'audit:read');
    const filters: SQL[] = [];
    const slug = c.req.query('project');
    if (slug) {
      const p = await findProject(db, u.organizationId, slug);
      if (!p) throw fail(404, 'Project not found', { code: 'project_not_found' });
      filters.push(eq(auditEvents.projectId, p.id));
    }
    const customer = c.req.query('customer');
    if (customer) {
      const cu = await findCustomer(db, u.organizationId, customer);
      if (!cu) throw fail(404, 'Customer not found', { code: 'customer_not_found' });
      // events of its projects (as they are now) and those about the customer itself (customer.*, its grants, moves to
      // it and away from it – a move records the customer ids in from/to)
      const its = db.select({ id: projects.id }).from(projects).where(and(eq(projects.organizationId, u.organizationId), eq(projects.customerId, cu.id)));
      const moved = and(eq(auditEvents.action, 'project.update'), eq(auditEvents.key, 'customer'), or(eq(auditEvents.fromVersion, cu.id), eq(auditEvents.toVersion, cu.id)));
      filters.push(or(inArray(auditEvents.projectId, its), eq(auditEvents.customerId, cu.id), moved) as SQL);
    }
    return c.json({ events: await listAudit(c, u.organizationId, true, ...filters) });
  });

  /** Who the caller is (used by `envguard login` to check a token). No secrets. */
  app.get('/api/v1/whoami', async (c) => {
    const pr = c.get('principal');
    if (pr.kind === 'user') return c.json({ kind: 'user', email: pr.user?.email, role: pr.user?.role });
    const [row] = await db
      .select({ name: tokens.name, type: tokens.type, scopes: tokens.scopes, env: tokens.env, expiresAt: tokens.expiresAt, project: projectRefSql })
      .from(tokens)
      .leftJoin(projects, and(eq(projects.organizationId, tokens.organizationId), eq(projects.id, tokens.projectId)))
      .leftJoin(customers, and(eq(customers.organizationId, projects.organizationId), eq(customers.id, projects.customerId)))
      .where(and(eq(tokens.organizationId, pr.organizationId), eq(tokens.id, pr.id)));
    // the effective scopes: a personal token is cut to its creator's current role (SEC-01)
    return c.json({ kind: 'token', ...row, scopes: (row?.scopes ?? []).filter((s) => pr.permissions.has(s)) });
  });

  // --- projects --------------------------------------------------------------------------------------------------
  /** Projects with their customer (one by id – slugs repeat across clients –, or all). */
  const projectRows = (organizationId: string, id?: string) =>
    db
      .select({ id: projects.id, slug: projects.slug, ref: sql<string>`${projectRefSql}`, name: projects.name, createdAt: projects.createdAt, customerId: projects.customerId, customerSlug: customers.slug, customerName: customers.name })
      .from(projects)
      .leftJoin(customers, and(eq(customers.organizationId, projects.organizationId), eq(customers.id, projects.customerId)))
      .where(and(eq(projects.organizationId, organizationId), ...(id === undefined ? [] : [eq(projects.id, id)])))
      .orderBy(projects.slug, customers.slug);
  type ProjectRow = Awaited<ReturnType<typeof projectRows>>[number];
  const projectView = ({ customerSlug, customerName, ...r }: ProjectRow) => ({ ...r, customer: customerSlug === null ? null : { slug: customerSlug, name: customerName } });

  app.get('/api/v1/projects', async (c) => {
    const enterprise = ctx.edition().edition === 'enterprise';
    const u = ctx.user(c, enterprise ? undefined : 'manifest:read'); // Enterprise: role grants decide which projects are listed
    const visible = await visibleProjectIds(db, u, enterprise);
    const rows = (await projectRows(u.organizationId)).filter((r) => visible === 'all' || visible.has(r.id));
    const versions = await db
      .select({ projectId: manifests.projectId, version: manifests.version, publishedAt: manifests.publishedAt })
      .from(manifests)
      .where(eq(manifests.organizationId, u.organizationId));
    return c.json({
      projects: rows.map((r) => {
        const { id, customerId: _, ...p } = projectView(r);
        const vs = versions.filter((v) => v.projectId === id).sort((a, b) => compareVersions(a.version, b.version));
        return { ...p, versions: vs.length, latestVersion: vs.at(-1)?.version ?? null, lastPublishedAt: vs.at(-1)?.publishedAt ?? null };
      }),
    });
  });

  /**
   * UX-11: every environment name the project knows – snapshots ∪ vault values ∪ tokens – so the Vault and Tokens forms
   * flag the same names as new. Web only, for roles that see one of those pages (vault:read or tokens:manage).
   */
  app.get('/api/v1/projects/:p/environments', async (c) => {
    const p = await ctx.project(c, ['tokens:manage', 'vault:read'], ANY_ENV);
    ctx.user(c);
    const of = <T extends typeof snapshots | typeof vaultValues | typeof tokens>(t: T) => and(eq(t.organizationId, p.organizationId), eq(t.projectId, p.id));
    const rows = [
      ...(await db.selectDistinct({ env: snapshots.env }).from(snapshots).where(of(snapshots))),
      ...(await db.selectDistinct({ env: vaultValues.env }).from(vaultValues).where(of(vaultValues))),
      ...(await db.selectDistinct({ env: tokens.env }).from(tokens).where(of(tokens))),
    ];
    return c.json({ project: p.ref, envs: [...new Set(rows.map((r) => r.env).filter((e): e is string => !!e))].sort() });
  });

  app.post('/api/v1/projects', async (c) => {
    const u = ctx.user(c, 'project:create');
    const b = await body(c);
    const slug = str(b.slug, 'slug', 100);
    if (!SLUG.test(slug)) throw fail(400, 'slug: lowercase letters, digits, . _ - (as project in env.schema.yaml)', { code: 'slug_invalid' });
    const name = b.name === undefined ? slug : str(b.name, 'name');
    const customer = b.customer === undefined ? undefined : await customerOf(u.organizationId, b.customer);
    const ref = formatProjectRef(customer?.slug ?? null, slug);
    const p = await db
      .transaction(async (tx) => {
        await lockProjectNames(tx, u.organizationId);
        if (!customer) await assertBareNameFree(tx, u.organizationId, slug);
        return createProject(tx, { slug, name, organizationId: u.organizationId, ...(customer ? { customerId: customer.id } : {}) });
      })
      .catch((e: unknown) => {
        throw isUniqueViolation(e) ? fail(409, `Project ${ref} already exists`, { code: 'project_exists' }) : e;
      });
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'project.create', projectId: p.id, customerId: customer?.id ?? null });
    return c.json({ slug, ref, name, customer: customer ? { slug: customer.slug, name: customer.name } : null }, 201);
  });

  /** A customer by slug from the body (404 when unknown); null = no customer. */
  const customerOf = async (organizationId: string, v: unknown) => {
    if (v === null) return null;
    const cu = await findCustomer(db, organizationId, str(v, 'customer', 100));
    if (!cu) throw fail(404, 'Customer not found', { code: 'customer_not_found' });
    return cu;
  };

  /** The project of :p by its full name, for a caller with global project:create (sees every project): 404 / 409 ambiguous. */
  const projectOf = async (c: Ctx, organizationId: string) => {
    const ref = c.req.param('p') ?? '';
    const found = await resolveProject(db, organizationId, ref);
    if (found === 'ambiguous') throw projectAmbiguous(ref);
    const [p] = found ? await projectRows(organizationId, found.id) : [];
    if (!p) throw fail(404, 'Project not found', { code: 'project_not_found' });
    c.header('EnvGuard-Project', p.ref);
    return p;
  };

  /** The name a project would have under another customer (or none) and slug – 409 when it is taken there. */
  const assertMoveFree = async (q: Db, organizationId: string, p: { id: string; slug: string }, to: { slug: string } | null, slug = p.slug) => {
    const newRef = formatProjectRef(to?.slug ?? null, slug);
    const there = await resolveProject(q, organizationId, newRef);
    if (there && there !== 'ambiguous' && !there.viaAlias && there.id !== p.id) throw fail(409, `Project ${newRef} already exists`, { code: 'project_exists' });
    if (!to) await assertBareNameFree(q, organizationId, slug, p.id);
    return newRef;
  };

  /**
   * The project row again, locked to this transaction (after lockProjectNames, when that is taken): 404 when it was deleted
   * meanwhile, 409 project_changed when its slug or client changed since `p` was read – a write from the old read would revert that.
   */
  const lockedProject = async (tx: Db, organizationId: string, p: { id: string; slug: string; customerId: string | null }) => {
    const [now] = await tx.select({ slug: projects.slug, name: projects.name, customerId: projects.customerId }).from(projects).where(and(eq(projects.organizationId, organizationId), eq(projects.id, p.id))).for('update');
    if (!now) throw fail(404, 'Project not found', { code: 'project_not_found' });
    if (now.slug !== p.slug || now.customerId !== p.customerId) throw fail(409, 'The project was renamed or moved meanwhile – reload and try again', { code: 'project_changed' });
    return now;
  };

  /** A project slug from the body or query; anything else is 400 slug_invalid. */
  const slugOf = (v: unknown) => {
    const slug = str(v, 'slug', 100);
    if (!SLUG.test(slug)) throw fail(400, 'slug must be lowercase letters, digits, . _ - (max 100)', { code: 'slug_invalid' });
    return slug;
  };

  /**
   * What a move to ?customer=<slug> ('' or absent = no customer) and/or a rename to ?slug= would change: counts only,
   * nothing written. The caller has global project:create (sees every project and customer), so an unknown customer may say so.
   * oldNameGoesTo: the full name the old bare name will lead to (a rename of a project without a client), else null.
   */
  app.get('/api/v1/projects/:p/move-preview', async (c) => {
    const u = ctx.user(c, 'project:create');
    const p = await projectOf(c, u.organizationId);
    const slugQ = c.req.query('slug');
    // ?slug= alone is a rename in place (keeps the client); no parameter at all keeps its old meaning: no client
    const to = slugQ !== undefined && c.req.query('customer') === undefined ? (p.customerSlug === null ? null : { id: p.customerId as string, slug: p.customerSlug }) : await customerOf(u.organizationId, c.req.query('customer') || null);
    const slug = slugQ === undefined ? p.slug : slugOf(slugQ);
    const moved = (to?.id ?? null) !== p.customerId;
    if (!moved && slug === p.slug) return c.json({ gain: 0, lose: 0, tokens: 0, newRef: p.ref, oldNameGoesTo: null });
    const newRef = await assertMoveFree(db, u.organizationId, p, to, slug);
    // a rename in place changes nobody's access: the extension counts only a change of client
    const counts = moved ? await ctx.previewProjectMove(u.organizationId, p.id, to?.id ?? null) : { gain: 0, lose: 0, tokens: 0 };
    const oldNameGoesTo = slug !== p.slug ? await bareNameHeir(db, u.organizationId, p) : null;
    return c.json({ ...counts, newRef, oldNameGoesTo });
  });

  /** Rename a project (name, slug) or move it to another customer (or none) – a new slug or a move changes who sees what: fresh 2FA first. */
  app.patch('/api/v1/projects/:p', async (c) => {
    const u = ctx.user(c, 'project:create');
    const b = await body(c);
    const p = await projectOf(c, u.organizationId);
    const newName = b.name === undefined ? undefined : str(b.name, 'name');
    const slug = b.slug === undefined ? p.slug : slugOf(b.slug);
    const to = b.customer === undefined ? undefined : await customerOf(u.organizationId, b.customer);
    const customerId = to === undefined ? p.customerId : (to?.id ?? null);
    const moved = customerId !== p.customerId;
    const renamed = slug !== p.slug;
    if (moved || renamed) ctx.requireReauth(c);
    // p was read before the lock: lockedProject checks it is still current, and the name not sent comes from that fresh row
    const oldName = await db
      .transaction(async (tx) => {
        if (moved || renamed) await lockProjectNames(tx, u.organizationId);
        const now = await lockedProject(tx, u.organizationId, p);
        if (moved || renamed) await assertMoveFree(tx, u.organizationId, p, to === undefined ? (p.customerSlug === null ? null : { slug: p.customerSlug }) : to, slug);
        await tx.update(projects).set({ name: newName ?? now.name, slug, customerId }).where(and(eq(projects.organizationId, u.organizationId), eq(projects.id, p.id)));
        return now.name;
      })
      .catch((e: unknown) => {
        throw isUniqueViolation(e) ? fail(409, `Project ${slug} already exists in the target client`, { code: 'project_exists' }) : e;
      });
    const audit = { organizationId: u.organizationId, ...ctx.actor(c), action: 'project.update', projectId: p.id } as const;
    if (newName !== undefined && newName !== oldName) await ctx.audit({ ...audit, key: 'name', fromVersion: oldName, toVersion: newName });
    if (renamed) await ctx.audit({ ...audit, key: 'slug', fromVersion: p.slug, toVersion: slug });
    if (customerId !== p.customerId) {
      // ids, not slugs: readers of this project's audit must not learn the name of a customer they cannot see
      await ctx.audit({ ...audit, customerId, key: 'customer', fromVersion: p.customerId, toVersion: customerId });
      await ctx.projectAccessChanged(c, u.organizationId, p.id, p.customerId);
    }
    const [r] = await projectRows(u.organizationId, p.id);
    if (!r) throw fail(404, 'Project not found', { code: 'project_not_found' }); // deleted right after this commit
    const { slug: s, ref, name: n, customer } = projectView(r);
    c.header('EnvGuard-Project', ref); // the new name after a move or rename
    return c.json({ slug: s, ref, name: n, customer });
  });

  /** What a deletion takes with it: counts only (never a value), nothing written. The old bare name goes to oldNameGoesTo, if anywhere. */
  app.get('/api/v1/projects/:p/delete-preview', async (c) => {
    const u = ctx.user(c, 'project:create');
    const p = await projectOf(c, u.organizationId);
    const n = async (q: Promise<{ n: number }[]>) => (await q)[0]?.n ?? 0;
    const of = <T extends typeof manifests | typeof snapshots | typeof vaultValues | typeof tokens | typeof roleGrants | typeof approvalRequests>(t: T) => and(eq(t.organizationId, u.organizationId), eq(t.projectId, p.id));
    const live = (type: string) => and(of(tokens), eq(tokens.type, type), isNull(tokens.revokedAt), or(isNull(tokens.expiresAt), gt(tokens.expiresAt, ctx.now())));
    return c.json({
      ref: p.ref,
      manifests: await n(db.select({ n: count() }).from(manifests).where(of(manifests))),
      snapshots: await n(db.select({ n: count() }).from(snapshots).where(of(snapshots))),
      vaultValues: await n(db.select({ n: sql<number>`count(distinct (${vaultValues.env}, ${vaultValues.path}))`.mapWith(Number) }).from(vaultValues).where(of(vaultValues))),
      deployTokens: await n(db.select({ n: count() }).from(tokens).where(live('deploy'))),
      personalTokens: await n(db.select({ n: count() }).from(tokens).where(live('pat'))),
      grants: await n(db.select({ n: count() }).from(roleGrants).where(of(roleGrants))),
      approvals: await n(db.select({ n: count() }).from(approvalRequests).where(and(of(approvalRequests), eq(approvalRequests.status, 'pending'), gt(approvalRequests.expiresAt, ctx.now())))),
      oldNameGoesTo: await bareNameHeir(db, u.organizationId, p),
    });
  });

  /** Delete a project for good, with everything that points at it (the audit log stays). Only the full name confirms; then a fresh 2FA. */
  app.delete('/api/v1/projects/:p', async (c) => {
    const u = ctx.user(c, 'project:create');
    const b = await body(c);
    const p = await projectOf(c, u.organizationId);
    // before the 2FA: a typo must not ask for a code; an alias or a bare slug is no confirmation
    if (b.confirm !== p.ref) throw fail(400, 'Type the full project name to confirm', { code: 'confirm_mismatch' });
    ctx.requireReauth(c);
    await db.transaction(async (tx) => {
      await lockProjectNames(tx, u.organizationId);
      // p was read before the lock: a second DELETE (double-click) finds it gone, and the confirmed name must still be its name
      await lockedProject(tx, u.organizationId, p);
      for (const t of [vaultValues, vaultKeys, snapshots, manifests, approvalRequests, roleGrants, tokens]) await tx.delete(t).where(and(eq(t.organizationId, u.organizationId), eq(t.projectId, p.id)));
      const gone = await tx.delete(projects).where(and(eq(projects.organizationId, u.organizationId), eq(projects.id, p.id))).returning({ id: projects.id });
      if (!gone.length) throw fail(404, 'Project not found', { code: 'project_not_found' });
      await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'project.delete', projectId: p.id, customerId: p.customerId, key: p.ref }, tx);
    });
    return c.body(null, 204);
  });

  // --- users -----------------------------------------------------------------------------------------------------
  const userView = (r: typeof users.$inferSelect) => ({
    id: r.id,
    email: r.email,
    name: r.name,
    role: r.role,
    totp: r.totpEnabledAt !== null,
    mustChangePassword: r.mustChangePassword,
    disabled: r.disabledAt !== null,
    lastLoginAt: r.lastLoginAt,
    createdAt: r.createdAt,
  });

  app.get('/api/v1/users', async (c) => {
    const u = ctx.user(c, 'users:manage');
    const rows = await db.select().from(users).where(eq(users.organizationId, u.organizationId)).orderBy(users.email);
    // SEC-25: how many passkeys each user has (a reset of password or 2FA removes them)
    const keys = await db.select({ userId: passkeys.userId, n: count() }).from(passkeys).where(eq(passkeys.organizationId, u.organizationId)).groupBy(passkeys.userId);
    const keysOf = new Map(keys.map((k) => [k.userId, k.n]));
    return c.json({ users: rows.map((r) => ({ ...userView(r), passkeys: keysOf.get(r.id) ?? 0 })), roles: assignableRoles().map((r) => ({ role: r, permissions: ROLE_PERMISSIONS[r] })) });
  });

  app.post('/api/v1/users', async (c) => {
    const u = ctx.user(c, 'users:manage');
    ctx.requireReauth(c);
    const b = await body(c);
    const email = str(b.email, 'email').toLowerCase();
    if (!EMAIL.test(email)) throw fail(400, 'email is not an e-mail address', { code: 'email_invalid' });
    const role = checkRole(b.role);
    const password = temporaryPassword();
    let row;
    try {
      [row] = await db
        .insert(users)
        .values({ organizationId: u.organizationId, email, name: b.name === undefined ? email : str(b.name, 'name'), role, passwordHash: await hashPassword(password), mustChangePassword: true })
        .returning();
    } catch (e) {
      if (isUniqueViolation(e)) throw fail(409, 'A user with this e-mail already exists', { code: 'user_exists' });
      throw e;
    }
    if (!row) throw new Error('insert returned nothing');
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'user.create', targetId: row.id });
    // the temporary password is shown once; it must be changed (and TOTP set up) at the first login
    return c.json({ user: userView(row), temporaryPassword: password }, 201);
  });

  app.patch('/api/v1/users/:id', async (c) => {
    const u = ctx.user(c, 'users:manage');
    ctx.requireReauth(c);
    const b = await body(c);
    const id = c.req.param('id');
    const [target] = UUID.test(id) ? await db.select().from(users).where(and(eq(users.organizationId, u.organizationId), eq(users.id, id))) : [];
    if (!target) throw fail(404, 'User not found', { code: 'user_not_found' });
    // SEC-35: with "SSO only" (or an SSO grant) a reset removes the SSO link (SEC-25) while passwords are refused – the
    // account could never sign in again. Disable the user, or switch "SSO only" off / remove the SSO grants first.
    const resultingRole = typeof b.role === 'string' ? b.role : target.role; // F3: what the account is after this change
    const enterprise = ctx.edition().edition === 'enterprise';
    const enforced = await ssoEnforced(db, u.organizationId, enterprise);
    if ((b.resetPassword === true || b.resetTotp === true) && resultingRole !== 'admin' && (enforced || (await ssoRequired(db, u.organizationId, target.id, enterprise)))) {
      throw fail(409, 'This account signs in only through SSO – a reset would lock it out; disable it instead, or switch SSO only off and remove its SSO grants', { code: 'sso_enforced_reset' });
    }
    const set: Partial<typeof users.$inferInsert> = {};
    if (b.role !== undefined) {
      const role = checkRole(b.role);
      if (id === u.id && role !== 'admin') throw fail(400, 'You cannot take the admin role from yourself', { code: 'self_demote' });
      set.role = role;
    }
    if (b.disabled !== undefined) {
      if (typeof b.disabled !== 'boolean') throw fail(400, 'disabled must be true or false');
      if (id === u.id && b.disabled) throw fail(400, 'You cannot disable yourself', { code: 'self_disable' });
      set.disabledAt = b.disabled ? ctx.now() : null;
    }
    let password: string | undefined;
    if (b.resetPassword === true) {
      password = temporaryPassword();
      set.passwordHash = await hashPassword(password);
      set.mustChangePassword = true;
    }
    if (b.resetTotp === true) Object.assign(set, { totpSecret: null, totpSecretSealed: null, totpEnabledAt: null, totpLastStep: null });
    if (!Object.keys(set).length) throw fail(400, 'Nothing to change (role, disabled, resetPassword, resetTotp)', { code: 'nothing_to_change' });
    const [row] = await db.update(users).set(set).where(and(eq(users.organizationId, u.organizationId), eq(users.id, id))).returning();
    if (set.disabledAt || password || b.resetTotp === true) await revokeSessions(db, u.organizationId, id, ctx.now());
    // F3: an admin demoted under "SSO only" loses the break-glass password/passkey sessions at once
    if (enforced && target.role === 'admin' && set.role && set.role !== 'admin') {
      await db.update(sessions).set({ revokedAt: ctx.now() }).where(and(eq(sessions.organizationId, u.organizationId), eq(sessions.userId, id), isNull(sessions.revokedAt), sql`${sessions.method} <> 'sso'`));
    }
    // SEC-25: a passkey is a full sign-in – a reset that leaves it would not lock out whoever added one
    if (password || b.resetTotp === true) {
      for (const pk of await removePasskeys(db, u.organizationId, id)) await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'passkey.remove', targetId: pk });
    }
    // what changed, as codes (key = comma-separated, from/to = roles); never the password or its hash
    const roleChanged = set.role !== undefined && set.role !== target.role;
    const changed = [
      roleChanged && 'role',
      b.disabled !== undefined && b.disabled !== !!target.disabledAt && (b.disabled ? 'disabled' : 'enabled'),
      password && 'resetPassword',
      b.resetTotp === true && 'resetTotp',
    ].filter((x): x is string => !!x);
    await ctx.audit({
      organizationId: u.organizationId, ...ctx.actor(c), action: 'user.update', targetId: id,
      key: changed.join(',') || null, fromVersion: roleChanged ? target.role : null, toVersion: roleChanged ? (set.role ?? null) : null,
    });
    return c.json({ user: userView(row as typeof users.$inferSelect), ...(password ? { temporaryPassword: password } : {}) });
  });

  // --- tokens ----------------------------------------------------------------------------------------------------
  /** Scopes whose routes enforce the token's environment binding (snapshots, fingerprint key, vault values). */
  const ENV_SCOPES: ReadonlySet<string> = new Set(['env:report', 'env:read', 'vault:read']);
  /**
   * Who manages which tokens: the global role (all of them), or – Enterprise – a grant with tokens:manage for the
   * token's project / environment (deploy tokens only). 403 when the user has neither.
   */
  const tokenManager = async (c: Ctx) => {
    const u = ctx.user(c);
    const global = u.permissions.has('tokens:manage');
    const grants: Grant[] = global ? [] : (await ctx.grants(c)).filter((g) => ROLE_PERMISSIONS[g.role].includes('tokens:manage'));
    if (!global && !grants.length) throw fail(403, 'Your role does not allow tokens:manage', { code: 'forbidden_permission', permission: 'tokens:manage' });
    const manages = (projectId: string | null, env: string | null) => global || (projectId !== null && grantAllows(grants, 'tokens:manage', projectId, env ?? undefined));
    return { u, global, grants, manages };
  };

  app.get('/api/v1/tokens', async (c) => {
    const { u, manages } = await tokenManager(c);
    const all = await db
      .select({
        projectId: tokens.projectId,
        id: tokens.id,
        type: tokens.type,
        name: tokens.name,
        scopes: tokens.scopes,
        project: projectRefSql,
        env: tokens.env,
        expiresAt: tokens.expiresAt,
        lastUsedAt: tokens.lastUsedAt,
        revokedAt: tokens.revokedAt,
        createdAt: tokens.createdAt,
        createdBy: users.email,
      })
      .from(tokens)
      .leftJoin(projects, and(eq(projects.organizationId, tokens.organizationId), eq(projects.id, tokens.projectId)))
      .leftJoin(customers, and(eq(customers.organizationId, projects.organizationId), eq(customers.id, projects.customerId)))
      .leftJoin(users, and(eq(users.organizationId, tokens.organizationId), eq(users.id, tokens.createdByUserId)))
      .where(eq(tokens.organizationId, u.organizationId))
      .orderBy(desc(tokens.createdAt));
    const rows = all.filter((r) => manages(r.projectId, r.env)).map(({ projectId: _, ...r }) => r);
    return c.json({ tokens: rows, scopes: SCOPES });
  });

  app.post('/api/v1/tokens', async (c) => {
    // a personal token follows the global role only (SEC-01): for 'none' it would be empty – say so instead
    if (ctx.user(c).user.role === 'none' && (await body(c)).type === 'pat') throw fail(403, 'Your role gives no access from the CLI – use the web', { code: 'cli_role_none' });
    const { u, global, grants, manages } = await tokenManager(c);
    ctx.requireReauth(c);
    const b = await body(c);
    const type = (b.type ?? 'deploy') as TokenType;
    if (type !== 'deploy' && type !== 'pat') throw fail(400, 'type must be deploy or pat', { code: 'token_type_invalid' });
    const scopes = b.scopes;
    if (!Array.isArray(scopes) || !scopes.length || scopes.some((s) => !(SCOPES as readonly string[]).includes(s as string))) {
      throw fail(400, `scopes: a non-empty list from ${SCOPES.join(', ')}`, { code: 'scopes_invalid' });
    }
    // null = never expires (the web asks for it explicitly and warns); left out = 90 days
    const days = b.expiresDays === null ? null : Number(b.expiresDays ?? 90);
    if (days !== null && (!Number.isInteger(days) || days < 1 || days > 3650)) throw fail(400, 'expiresDays must be 1–3650 or null', { code: 'expires_invalid' });
    // everything that does not depend on the project first: through a grant, a foreign project and an unknown one
    // must give the same answer (role none must not probe project names)
    const env = b.env === undefined || b.env === null || b.env === '' ? undefined : str(b.env, 'env', 64);
    if (env !== undefined && !ENV.test(env)) throw fail(400, 'Environment name: letters, digits, . _ -', { code: 'invalid_env' });
    if ((scopes as string[]).includes('vault:read') && !env) throw fail(400, 'A token with vault:read must be bound to one environment', { code: 'vault_read_needs_env' });
    const slug = b.project === undefined || b.project === null || b.project === '' ? undefined : str(b.project, 'project');
    if (type === 'deploy' && !slug) throw fail(400, 'A deploy token needs a project', { code: 'deploy_token_needs_project' });
    const p = slug ? await findProject(db, u.organizationId, slug, global) : undefined;
    if (slug && !p && global) throw fail(404, 'Project not found', { code: 'project_not_found' });
    // a grant manages deploy tokens of its own project / environment; personal tokens follow the global role (SEC-01 cuts them to it)
    if (!global && (type !== 'deploy' || !p || !manages(p.id, env ?? null))) throw fail(403, 'Your role does not allow tokens:manage here', { code: 'forbidden_permission', permission: 'tokens:manage' });
    // a user cannot hand out more than they may do themselves (there). Only these scopes are checked against the token's
    // environment by their routes – the others act on the whole project, so they need a project-wide grant.
    const atEnv = global || !p ? u.permissions : effectivePermissions(u.permissions, grants, p.id, env);
    const atProject = global || !p ? u.permissions : effectivePermissions(u.permissions, grants, p.id, undefined);
    const beyond = (scopes as string[]).filter((s) => !(ENV_SCOPES.has(s) ? atEnv : atProject).has(s));
    if (beyond.length) throw fail(403, `Your role cannot grant ${beyond.join(', ')}`, { code: 'role_cannot_grant', scopes: beyond });
    const now = ctx.now();
    const t = await createToken(db, {
      organizationId: u.organizationId,
      type,
      name: str(b.name || [type, env, p?.slug].filter(Boolean).join('-'), 'name'), // = the web placeholder; the short slug, never client/project
      scopes: scopes as Scope[],
      ...(days !== null ? { expiresAt: new Date(now.getTime() + days * 86_400_000) } : {}),
      createdByUserId: u.id,
      ...(p ? { projectId: p.id } : {}),
      ...(env ? { env } : {}),
    });
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'token.create', targetId: t.id, projectId: p?.id ?? null, env: env ?? null });
    return c.json({ id: t.id, token: t.token }, 201);
  });

  app.delete('/api/v1/tokens/:id', async (c) => {
    const { u, global, manages } = await tokenManager(c);
    const id = c.req.param('id');
    if (!global && UUID.test(id)) {
      const [t] = await db.select({ projectId: tokens.projectId, env: tokens.env, type: tokens.type }).from(tokens).where(and(eq(tokens.organizationId, u.organizationId), eq(tokens.id, id)));
      // a token outside the grant looks like no token at all
      if (!t || t.type !== 'deploy' || !manages(t.projectId, t.env)) throw fail(404, 'Token not found or already revoked', { code: 'token_not_found' });
    }
    const [row] = UUID.test(id)
      ? await db
          .update(tokens)
          .set({ revokedAt: ctx.now() })
          .where(and(eq(tokens.organizationId, u.organizationId), eq(tokens.id, id), sql`${tokens.revokedAt} is null`))
          .returning({ id: tokens.id, projectId: tokens.projectId })
      : [];
    if (!row) throw fail(404, 'Token not found or already revoked', { code: 'token_not_found' });
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'token.revoke', targetId: id, projectId: row.projectId });
    return c.json({ revoked: true });
  });

  // --- system ----------------------------------------------------------------------------------------------------
  app.get('/api/v1/system', async (c) => {
    const u = ctx.user(c, 'system:manage');
    const pg = await ctx.sql.query<{ v: string }>('show server_version');
    const migrations = await ctx.sql.query<{ name: string; applied_at: string }>('select name, applied_at from envguard_migrations order by name');
    const e = ctx.edition();
    const [{ n: activeUsers } = { n: 0 }] = await ctx.db.select({ n: count() }).from(users).where(and(eq(users.organizationId, u.organizationId), isNull(users.disabledAt)));
    return c.json({
      version: VERSION,
      edition: e.edition,
      // null: this build has no Enterprise code (the web then says so instead of asking for a licence)
      license: e.license ?? null,
      users: { active: activeUsers },
      database: { postgres: pg.rows[0]?.v ?? null, migrations: migrations.rows.map((m) => ({ name: m.name, appliedAt: m.applied_at })) },
      audit: { retentionDays: auditRetentionDays(e) },
    });
  });
}
