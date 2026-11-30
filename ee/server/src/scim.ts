/**
 * SCIM 2.0 provisioning (RFC 7643/7644; Enterprise): the company IdP (Entra ID, Okta…) creates, updates and disables
 * EnvGuard accounts. Users only – roles come from SSO groups at sign-in, not from SCIM. Admins are never created or
 * changed here (break-glass accounts stay in EnvGuard's hands). "Delete" disables: sessions end, personal tokens stop.
 * Auth: Bearer egc_… (only its SHA-256 is stored), created by an admin under Users → SSO.
 */
import { createHash, randomBytes } from 'node:crypto';
import { and, asc, count, eq, isNull, sql } from 'drizzle-orm';
import type { Context, Hono } from 'hono';
import {
  UUID, fail, hashPassword, revokeSessions, scimTokens, users, type AppCtx, type Ctx, type Env,
} from '@envguardhq/server';
import { requireEnterprise, requireWritable } from './guard.js';

const CORE_USER = 'urn:ietf:params:scim:schemas:core:2.0:User';
const LIST = 'urn:ietf:params:scim:api:messages:2.0:ListResponse';
const ERROR = 'urn:ietf:params:scim:api:messages:2.0:Error';
const PATCH_OP = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';
const TOKEN = /^egc_[A-Za-z0-9_-]{43}$/;
const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}$/;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');
type User = typeof users.$inferSelect;
type Changes = { name?: string | undefined; active?: boolean | undefined; externalId?: string | null | undefined };

class ScimError extends Error {
  constructor(readonly status: 400 | 401 | 403 | 404 | 409 | 501, readonly detail: string, readonly scimType?: string) {
    super(detail);
  }
}
const scimJson = (c: Context, body: unknown, status = 200) =>
  c.body(JSON.stringify(body), status as 200, { 'Content-Type': 'application/scim+json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });

/** SCIM sends booleans as strings sometimes (Entra: "False"). */
const bool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : typeof v === 'string' && /^(true|false)$/i.test(v) ? v.toLowerCase() === 'true' : undefined);

export function scimRoutes(app: Hono<Env>, ctx: AppCtx) {
  const { db } = ctx;
  const base = () => `${(ctx.publicUrl ?? '').replace(/\/+$/, '')}/scim/v2`;
  const view = (u: User) => ({
    schemas: [CORE_USER],
    id: u.id,
    externalId: u.scimExternalId ?? undefined,
    userName: u.email,
    name: { formatted: u.name },
    displayName: u.name,
    active: !u.disabledAt,
    emails: [{ value: u.email, primary: true, type: 'work' }],
    meta: { resourceType: 'User', created: u.createdAt, location: `${base()}/Users/${u.id}` },
  });

  /** Bearer egc_… → organization. Every SCIM request; Enterprise only. */
  async function auth(c: Ctx): Promise<{ org: string; tokenId: string }> {
    if (ctx.edition().edition !== 'enterprise') throw new ScimError(403, 'SCIM needs an Enterprise licence');
    const t = /^Bearer (\S+)$/.exec(c.req.header('authorization') ?? '')?.[1] ?? '';
    if (!TOKEN.test(t)) throw new ScimError(401, 'Missing or invalid token');
    const [row] = await db.select().from(scimTokens).where(and(eq(scimTokens.tokenHash, sha(t)), isNull(scimTokens.revokedAt)));
    if (!row) throw new ScimError(401, 'Missing or invalid token');
    await db.update(scimTokens).set({ lastUsedAt: ctx.now() }).where(and(eq(scimTokens.organizationId, row.organizationId), eq(scimTokens.id, row.id)));
    return { org: row.organizationId, tokenId: row.id };
  }
  /** fn gets the organization and the acting SCIM token (the audit actor of every provisioning change). */
  const handle = (fn: (c: Ctx, org: string, actor: string) => Promise<Response>) => async (c: Ctx) => {
    try {
      const a = await auth(c);
      return await fn(c, a.org, a.tokenId);
    } catch (e) {
      if (!(e instanceof ScimError)) throw e;
      return scimJson(c, { schemas: [ERROR], status: String(e.status), ...(e.scimType ? { scimType: e.scimType } : {}), detail: e.detail }, e.status);
    }
  };
  const body = async (c: Ctx) => {
    const b = (await c.req.json().catch(() => undefined)) as Record<string, unknown> | undefined;
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw new ScimError(400, 'Body must be a JSON object', 'invalidSyntax');
    return b;
  };
  const userOf = async (org: string, id: string): Promise<User> => {
    const [u] = UUID.test(id) ? await db.select().from(users).where(and(eq(users.organizationId, org), eq(users.id, id))) : [];
    if (!u) throw new ScimError(404, 'User not found');
    return u as User;
  };
  const notAdmin = (u: User) => {
    if (u.role === 'admin') throw new ScimError(403, 'Admin accounts are managed in EnvGuard, not by provisioning');
  };
  const displayName = (b: Record<string, unknown>): string | undefined => {
    const n = b.name as { formatted?: unknown; givenName?: unknown; familyName?: unknown } | undefined;
    const v = typeof b.displayName === 'string' ? b.displayName : typeof n?.formatted === 'string' ? n.formatted : [n?.givenName, n?.familyName].filter((x) => typeof x === 'string').join(' ');
    return v && v.trim() ? v.trim().slice(0, 200) : undefined;
  };
  const emailOf = (b: Record<string, unknown>): string => {
    const primary = Array.isArray(b.emails) ? (b.emails as { value?: unknown; primary?: unknown }[]).find((e) => e?.primary === true || bool(e?.primary)) ?? (b.emails as { value?: unknown }[])[0] : undefined;
    const v = typeof b.userName === 'string' && EMAIL.test(b.userName) ? b.userName : typeof primary?.value === 'string' ? primary.value : '';
    if (!EMAIL.test(v)) throw new ScimError(400, 'userName (or a primary e-mail) must be an e-mail address', 'invalidValue');
    return v.trim().toLowerCase();
  };

  /** Applies attribute changes; active=false goes the same way as an admin's "disable" (sessions end). */
  async function apply(org: string, actor: string, u: User, set: Changes) {
    notAdmin(u);
    const now = ctx.now();
    const patch: Partial<typeof users.$inferInsert> = {};
    if (set.name !== undefined) patch.name = set.name;
    // SEC-32: the "provisioned by SCIM" marker (it lets SSO link by e-mail) is set only by SCIM's own POST – an IdP
    // that matched and then updated an existing local account must not stamp it
    if (set.externalId !== undefined && u.scimExternalId && set.externalId) patch.scimExternalId = set.externalId;
    if (set.active === false && !u.disabledAt) patch.disabledAt = now;
    if (set.active === true && u.disabledAt) patch.disabledAt = null;
    if (Object.keys(patch).length) await db.update(users).set(patch).where(and(eq(users.organizationId, org), eq(users.id, u.id)));
    if (patch.disabledAt) await revokeSessions(db, org, u.id, now);
    const what = patch.disabledAt ? 'scim.user.disable' : 'scim.user.update';
    if (Object.keys(patch).length) await ctx.audit({ organizationId: org, actorType: 'token', actorId: actor, action: what, targetId: u.id, key: Object.keys(patch).join(',') });
    return userOf(org, u.id);
  }

  app.get('/scim/v2/ServiceProviderConfig', handle(async (c) =>
    scimJson(c, {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'],
      patch: { supported: true }, bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 }, filter: { supported: true, maxResults: 200 },
      changePassword: { supported: false }, sort: { supported: false }, etag: { supported: false },
      authenticationSchemes: [{ type: 'oauthbearertoken', name: 'Bearer token', description: 'egc_… token from EnvGuard (Users → SSO → SCIM)' }],
    })));
  app.get('/scim/v2/ResourceTypes', handle(async (c) =>
    scimJson(c, { schemas: [LIST], totalResults: 1, Resources: [{ schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'], id: 'User', name: 'User', endpoint: '/Users', schema: CORE_USER }] })));
  app.get('/scim/v2/Groups', handle(async (c) => scimJson(c, { schemas: [LIST], totalResults: 0, startIndex: 1, itemsPerPage: 0, Resources: [] })));
  app.all('/scim/v2/Groups/*', handle(async () => {
    throw new ScimError(501, 'Groups are not provisioned – roles follow the SSO groups at sign-in');
  }));

  /** Only the filters IdPs use to find a user: userName eq "…" and externalId eq "…". */
  app.get('/scim/v2/Users', handle(async (c, org) => {
    const filter = c.req.query('filter');
    const start = Math.max(1, Number(c.req.query('startIndex') ?? 1) || 1);
    const size = Math.min(200, Math.max(0, Number(c.req.query('count') ?? 100) || 0));
    let where = eq(users.organizationId, org);
    if (filter) {
      const m = /^\s*(userName|externalId)\s+eq\s+"((?:[^"\\]|\\.)*)"\s*$/i.exec(filter);
      if (!m) throw new ScimError(400, 'Supported filters: userName eq "…", externalId eq "…"', 'invalidFilter');
      const v = (m[2] as string).replace(/\\(.)/g, '$1');
      where = and(where, m[1]?.toLowerCase() === 'username' ? eq(users.email, v.toLowerCase()) : eq(users.scimExternalId, v)) as typeof where;
    }
    const [{ n } = { n: 0 }] = await db.select({ n: count() }).from(users).where(where);
    const rows = size ? await db.select().from(users).where(where).orderBy(asc(users.createdAt), asc(users.id)).offset(start - 1).limit(size) : [];
    return scimJson(c, { schemas: [LIST], totalResults: n, startIndex: start, itemsPerPage: rows.length, Resources: rows.map((u) => view(u as User)) });
  }));

  app.get('/scim/v2/Users/:id', handle(async (c, org) => scimJson(c, view(await userOf(org, c.req.param('id') ?? '')))));

  app.post('/scim/v2/Users', handle(async (c, org, actor) => {
    const b = await body(c);
    const email = emailOf(b);
    const [taken] = await db.select({ id: users.id }).from(users).where(eq(users.email, email));
    if (taken) throw new ScimError(409, 'A user with this userName exists', 'uniqueness');
    const active = bool(b.active) ?? true;
    // no usable password: they sign in through SSO (a SCIM account is linked at its first SSO sign-in by e-mail);
    // role none – role and customer grants come from the IdP groups then, not "viewer of everything" until then
    const insert = async () =>
      db
      .insert(users)
      .values({
        organizationId: org, email, name: displayName(b) ?? email, role: 'none', passwordHash: await hashPassword(randomBytes(32).toString('base64url')),
        mustChangePassword: false, scimExternalId: typeof b.externalId === 'string' && b.externalId ? b.externalId.slice(0, 200) : `scim:${randomBytes(8).toString('hex')}`, ...(active ? {} : { disabledAt: ctx.now() }),
      })
      .returning();
    let u: typeof users.$inferSelect | undefined;
    try {
      [u] = await insert();
    } catch {
      throw new ScimError(409, 'A user with this userName exists', 'uniqueness'); // a parallel POST won
    }
    await ctx.audit({ organizationId: org, actorType: 'token', actorId: actor, action: 'scim.user.create', targetId: u?.id ?? null, key: 'scim' });
    return scimJson(c, view(u as User), 201);
  }));

  app.put('/scim/v2/Users/:id', handle(async (c, org, actor) => {
    const u = await userOf(org, c.req.param('id') ?? '');
    const b = await body(c);
    if (emailOf(b) !== u.email) throw new ScimError(400, 'userName cannot change (it is the sign-in e-mail)', 'mutability');
    return scimJson(c, view(await apply(org, actor, u, { name: displayName(b), active: bool(b.active), externalId: typeof b.externalId === 'string' ? b.externalId.slice(0, 200) : null })));
  }));

  app.patch('/scim/v2/Users/:id', handle(async (c, org, actor) => {
    const u = await userOf(org, c.req.param('id') ?? '');
    const b = await body(c);
    if (!Array.isArray(b.Operations) || (Array.isArray(b.schemas) && !b.schemas.includes(PATCH_OP))) throw new ScimError(400, 'A PatchOp with Operations', 'invalidSyntax');
    const set: Changes = {};
    for (const op of b.Operations as { op?: unknown; path?: unknown; value?: unknown }[]) {
      const kind = String(op?.op ?? '').toLowerCase();
      if (kind !== 'replace' && kind !== 'add') throw new ScimError(400, `Unsupported op ${String(op?.op)}`, 'invalidSyntax');
      // with a path: one attribute; without: an object of attributes
      const attrs: Record<string, unknown> = typeof op.path === 'string' ? { [op.path]: op.value } : ((op.value ?? {}) as Record<string, unknown>);
      for (const [k, v] of Object.entries(attrs)) {
        const key = k.toLowerCase();
        if (key === 'active') set.active = bool(v);
        else if (key === 'displayname' || key === 'name.formatted') set.name = typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : set.name;
        else if (key === 'name' && v && typeof v === 'object') set.name = displayName({ name: v }) ?? set.name;
        else if (key === 'externalid') set.externalId = typeof v === 'string' ? v.slice(0, 200) : null;
        else if (key === 'username' || key.startsWith('emails')) {
          if (typeof v === 'string' ? v.toLowerCase() !== u.email : true) throw new ScimError(400, 'userName / e-mail cannot change (it is the sign-in e-mail)', 'mutability');
        } // other attributes (title, phoneNumbers…) are not kept
      }
    }
    return scimJson(c, view(await apply(org, actor, u, set)));
  }));

  /** "Delete" disables – the account and its audit history stay. */
  app.delete('/scim/v2/Users/:id', handle(async (c, org, actor) => {
    await apply(org, actor, await userOf(org, c.req.param('id') ?? ''), { active: false });
    return c.body(null, 204);
  }));

  // --- tokens for the IdP (admin) -------------------------------------------------------------------------------------
  app.get('/api/v1/scim/tokens', async (c) => {
    const u = ctx.user(c, 'system:manage');
    requireEnterprise(ctx);
    const rows = await db
      .select({ id: scimTokens.id, name: scimTokens.name, createdAt: scimTokens.createdAt, lastUsedAt: scimTokens.lastUsedAt, revokedAt: scimTokens.revokedAt })
      .from(scimTokens)
      .where(eq(scimTokens.organizationId, u.organizationId))
      .orderBy(asc(scimTokens.createdAt));
    return c.json({ tokens: rows, baseUrl: ctx.publicUrl ? base() : null });
  });

  app.post('/api/v1/scim/tokens', async (c) => {
    const u = ctx.user(c, 'system:manage');
    requireWritable(ctx);
    ctx.requireReauth(c);
    const b = (await c.req.json().catch(() => ({}))) as { name?: unknown };
    const name = typeof b.name === 'string' && b.name.trim() ? b.name.trim().slice(0, 80) : 'SCIM';
    const token = `egc_${randomBytes(32).toString('base64url')}`;
    const [row] = await db.insert(scimTokens).values({ organizationId: u.organizationId, name, tokenHash: sha(token), createdByUserId: u.id }).returning({ id: scimTokens.id });
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'scim.token.create', targetId: row?.id ?? null, key: name });
    return c.json({ id: row?.id, token, baseUrl: ctx.publicUrl ? base() : null }, 201);
  });

  app.delete('/api/v1/scim/tokens/:id', async (c) => {
    const u = ctx.user(c, 'system:manage');
    requireWritable(ctx, true);
    ctx.requireReauth(c);
    const id = c.req.param('id') ?? '';
    const [row] = UUID.test(id)
      ? await db.update(scimTokens).set({ revokedAt: ctx.now() }).where(and(eq(scimTokens.organizationId, u.organizationId), eq(scimTokens.id, id), sql`${scimTokens.revokedAt} is null`)).returning({ id: scimTokens.id })
      : [];
    if (!row) throw fail(404, 'Token not found or already revoked', { code: 'token_not_found' });
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'scim.token.revoke', targetId: row.id });
    return c.json({ revoked: true });
  });
}
