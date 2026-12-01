/**
 * Four-eyes (docs/ANALYSIS.md → Enterprise funkcie → Schvaľovanie). Switched on per organization for protected
 * environments. A vault write there becomes a request (the value sealed with the project's vault key, the approver sees
 * only its fingerprint);
 * `envguard sync` reads the vault there only for an approved release (version → environment). Weakening the settings
 * is itself a request. Nobody approves their own request; break-glass does it at once, loudly.
 */
import { and, desc, eq, gt, isNotNull, lte, or, sql } from 'drizzle-orm';
import type { Hono } from 'hono';
import { PROJECT_SLUG, isVersion, parseManifest } from '@envguardhq/core';
import {
  ENV, ROLE_PERMISSIONS, UUID, approvalRequests, customers, fail, grantAllows, loadGrants, manifests, organizations, projectRefSql, projects, tokens, users, uuidv7, visibleProjectIds,
  type AppCtx, type Ctx, type Env, type Intercepted,
} from '@envguardhq/server';
import { requireEnterprise, requireWritable } from './guard.js';

const PENDING_MS = 24 * 3_600_000;
/** An approved release may be deployed (to every host of the environment) for this long. */
const RELEASE_MS = 24 * 3_600_000;

type Row = typeof approvalRequests.$inferSelect;
type Status = 'pending' | 'approved' | 'rejected' | 'cancelled' | 'executed' | 'expired';
export interface ApprovalSettings { enabled: boolean; envs: string[] }

const statusOf = (r: Row, now: Date): Status => (r.status === 'pending' && r.expiresAt <= now ? 'expired' : (r.status as Status));

/** A vault value of a request that ran out is not kept: expired pending requests lose their sealed value. */
async function purgeExpired(ctx: AppCtx, organizationId: string) {
  await ctx.db
    .update(approvalRequests)
    .set({ payloadSealed: null })
    .where(and(eq(approvalRequests.organizationId, organizationId), eq(approvalRequests.status, 'pending'), lte(approvalRequests.expiresAt, ctx.now()), isNotNull(approvalRequests.payloadSealed)));
}

export async function settingsOf(ctx: AppCtx, organizationId: string): Promise<ApprovalSettings> {
  const [o] = await ctx.db.select({ envs: organizations.approvalEnvs }).from(organizations).where(eq(organizations.id, organizationId));
  return { enabled: Array.isArray(o?.envs), envs: o?.envs ?? [] };
}

/** Is `env` protected now? Off without an Enterprise licence; stays on after expiry (the safer state). */
async function isProtected(ctx: AppCtx, organizationId: string, env: string) {
  if (ctx.edition().edition !== 'enterprise') return false;
  const s = await settingsOf(ctx, organizationId);
  return s.enabled && s.envs.includes(env);
}

/** The approved, still valid release of `version` for (project, env), if any. */
async function approvedRelease(ctx: AppCtx, organizationId: string, projectId: string, env: string, version: string) {
  const [r] = await ctx.db
    .select()
    .from(approvalRequests)
    .where(and(eq(approvalRequests.organizationId, organizationId), eq(approvalRequests.projectId, projectId), eq(approvalRequests.env, env), eq(approvalRequests.target, version), eq(approvalRequests.kind, 'release'), eq(approvalRequests.status, 'approved'), gt(approvalRequests.validUntil, ctx.now())))
    .limit(1);
  return r;
}

/** The published manifest of a version (immutable) – a release approval is bound to it. */
async function manifestOf(ctx: AppCtx, organizationId: string, projectId: string, version: string) {
  const [m] = await ctx.db.select({ manifest: manifests.manifest, sha256: manifests.sha256 }).from(manifests).where(and(eq(manifests.organizationId, organizationId), eq(manifests.projectId, projectId), eq(manifests.version, version))).limit(1);
  return m;
}

/** The creator of a deploy token (null: created on the server command line). */
async function tokenCreator(ctx: AppCtx, organizationId: string, tokenId: string) {
  const [t] = await ctx.db.select({ by: tokens.createdByUserId }).from(tokens).where(and(eq(tokens.organizationId, organizationId), eq(tokens.id, tokenId)));
  return t?.by ?? null;
}

/**
 * May this token deploy `version` to `env` now? An approved, still valid release of exactly this version, not decided
 * by the person who created the token (SEC-36c: one person must not ask through CI and approve), and – for vault reads –
 * only paths that this version's manifest actually takes from the vault (SEC-36a: an approval of 1.30.0 must not
 * hand out the keys a later, unapproved version needs).
 */
async function releaseRefusal(ctx: AppCtx, a: { organizationId: string; projectId: string; env: string; version: string | null; tokenId: string; paths?: string[] }): Promise<string | null> {
  if (!a.version) return `${a.env} needs an approved release – update the CLI (it sends the version)`;
  const r = await approvedRelease(ctx, a.organizationId, a.projectId, a.env, a.version);
  if (!r) return `Release ${a.version} → ${a.env} is not approved yet`;
  const creator = await tokenCreator(ctx, a.organizationId, a.tokenId);
  // a break-glass is the documented exception: only the second person is skipped (logged, audited)
  if (creator && !r.breakGlass && r.decidedByUserId === creator) return `Release ${a.version} → ${a.env} was approved by the creator of this token – a second person must approve it`;
  if (a.paths?.length) {
    const m = await manifestOf(ctx, a.organizationId, a.projectId, a.version);
    const used = new Set(Object.values(m ? parseManifest(JSON.stringify(m.manifest)).vars : {}).map((v) => (v as { source?: unknown }).source).filter((x): x is string => typeof x === 'string' && x.startsWith('vault:')).map((x) => x.slice(6)));
    const extra = a.paths.filter((x) => !used.has(x));
    if (extra.length) return `Release ${a.version} does not use ${extra.join(', ')} from the vault`;
  }
  return null;
}

/** The core's hook: protected vault writes become requests, protected vault reads need an approved release. */
export async function interceptApproval(ctx: AppCtx, a: Intercepted): Promise<Response | undefined> {
  if (!(await isProtected(ctx, a.organizationId, a.env))) return undefined;
  const { c } = a;
  if (a.kind === 'vault.read') {
    const why = await releaseRefusal(ctx, { ...a, tokenId: c.get('principal').id });
    return why ? c.json({ error: why, code: 'approval_pending', env: a.env, version: a.version }, 409) : undefined;
  }
  const body = (await c.req.json().catch(() => ({}))) as { reason?: unknown };
  const id = uuidv7();
  const now = ctx.now();
  await purgeExpired(ctx, a.organizationId);
  // sealed with the project's vault key (the key hierarchy of decision 10), bound to this request
  const sealed = await ctx.vault.sealPending(a.organizationId, a.projectId, a.env, a.path, id, a.value);
  await ctx.db.insert(approvalRequests).values({
    organizationId: a.organizationId, id, kind: 'vault.write', projectId: a.projectId, env: a.env, target: a.path,
    payloadSealed: sealed, payload: { rollbackOf: a.rollbackOf ?? null }, fingerprint: await ctx.vault.fingerprint(a.organizationId, a.projectId, a.env, a.value),
    reason: typeof body.reason === 'string' ? body.reason.slice(0, 500) : null, requestedByUserId: a.userId, createdAt: now, expiresAt: new Date(now.getTime() + PENDING_MS),
  });
  await ctx.audit({ organizationId: a.organizationId, actorType: 'user', actorId: a.userId, action: 'approval.request', targetId: id, projectId: a.projectId, env: a.env, key: a.path });
  return c.json({ pending: true, code: 'approval_pending', approval: { id, kind: 'vault.write', env: a.env, path: a.path, expiresAt: new Date(now.getTime() + PENDING_MS) } }, 202);
}

export function approvalRoutes(app: Hono<Env>, ctx: AppCtx) {
  const { db } = ctx;
  const json = async (c: Ctx) => {
    const b = (await c.req.json().catch(() => undefined)) as Record<string, unknown> | undefined;
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw fail(400, 'Body must be a JSON object', { code: 'body_invalid' });
    return b;
  };
  const byId = async (organizationId: string, id: string) => {
    const [r] = UUID.test(id) ? await db.select().from(approvalRequests).where(and(eq(approvalRequests.organizationId, organizationId), eq(approvalRequests.id, id))) : [];
    if (!r) throw fail(404, 'Request not found', { code: 'approval_not_found' });
    return r;
  };
  /** The permission to decide (or break-glass) this kind of request: vault:write there, settings system:manage. */
  const hasDeciderPermission = async (u: ReturnType<AppCtx['user']>, r: Row) => {
    if (r.kind === 'settings') return u.permissions.has('system:manage');
    const grants = ctx.edition().edition === 'enterprise' ? await loadGrants(db, u.organizationId, u.id, r.projectId ?? undefined) : [];
    return u.permissions.has('vault:write') || (r.projectId !== null && grantAllows(grants, 'vault:write', r.projectId, r.env ?? undefined));
  };
  /** The user asked for it – directly, or through a deploy token they created (else one person could deploy alone). */
  const isOwn = async (u: { id: string; organizationId: string }, r: Row) => {
    if (r.requestedByUserId === u.id) return true;
    if (!r.requestedByTokenId) return false;
    const [t] = await db.select({ by: tokens.createdByUserId }).from(tokens).where(and(eq(tokens.organizationId, u.organizationId), eq(tokens.id, r.requestedByTokenId)));
    return t?.by === u.id;
  };
  const mayDecide = async (u: ReturnType<AppCtx['user']>, r: Row) => !(await isOwn(u, r)) && (await hasDeciderPermission(u, r));

  type AuditRow = Parameters<AppCtx['audit']>[0];
  /**
   * Carries out an approved request (vault write, settings); a release just becomes valid. Returns the row change and
   * the audit rows – written after the change is stored, so a failing audit insert never undoes (or repeats) a write.
   */
  async function execute(r: Row, deciderId: string, now: Date): Promise<{ set: Partial<Row>; audits: AuditRow[] }> {
    if (r.kind === 'release') return { set: { status: 'approved', validUntil: new Date(now.getTime() + RELEASE_MS) }, audits: [] };
    if (r.kind === 'settings') {
      const { next } = r.payload as { next: ApprovalSettings };
      await db.update(organizations).set({ approvalEnvs: next.enabled ? next.envs : null }).where(eq(organizations.id, r.organizationId));
      return { set: { status: 'executed' }, audits: [{ organizationId: r.organizationId, actorType: 'user', actorId: deciderId, action: 'approval.settings', targetId: r.id, key: next.enabled ? next.envs.join(',') : 'off' }] };
    }
    const value = await ctx.vault.openPending(r.organizationId, r.projectId as string, r.env as string, r.target as string, r.id, r.payloadSealed ?? '{}');
    const rollbackOf = (r.payload as { rollbackOf?: number | null } | null)?.rollbackOf ?? null;
    const w = await ctx.vault.write(r.organizationId, r.projectId as string, r.env as string, r.target as string, value, r.requestedByUserId);
    return {
      set: { status: 'executed', payloadSealed: null },
      audits: [{ organizationId: r.organizationId, actorType: 'user', actorId: r.requestedByUserId ?? deciderId, action: rollbackOf ? 'vault.rollback' : 'vault.write', projectId: r.projectId, env: r.env, key: r.target, fromVersion: rollbackOf ? String(w.version - 1) : w.version > 1 ? String(w.version - 1) : null, toVersion: String(rollbackOf ?? w.version) }],
    };
  }

  /**
   * SEC-37: is the request still what it was? The requester may have been disabled or lost the right (vault write),
   * the requesting token revoked (release), or the settings changed since (a settings request applies to its base).
   * Returns why it no longer applies, or null.
   */
  async function stale(r: Row): Promise<string | null> {
    if (r.kind === 'settings') {
      const { base } = r.payload as { base: ApprovalSettings };
      const cur = await settingsOf(ctx, r.organizationId);
      // by content (jsonb reorders keys)
      const same = cur.enabled === base.enabled && [...cur.envs].sort().join(',') === [...base.envs].sort().join(',');
      return same ? null : 'the settings changed since this request';
    }
    if (r.requestedByTokenId) {
      const [t] = await db.select({ revokedAt: tokens.revokedAt }).from(tokens).where(and(eq(tokens.organizationId, r.organizationId), eq(tokens.id, r.requestedByTokenId)));
      return !t || t.revokedAt ? 'the requesting token was revoked' : null;
    }
    const [req] = r.requestedByUserId ? await db.select().from(users).where(and(eq(users.organizationId, r.organizationId), eq(users.id, r.requestedByUserId))) : [];
    if (!req || req.disabledAt) return 'the requester is disabled';
    if (r.kind === 'vault.write') {
      const grants = ctx.edition().edition === 'enterprise' ? await loadGrants(db, r.organizationId, req.id, r.projectId ?? undefined) : [];
      if (!(ROLE_PERMISSIONS[req.role as keyof typeof ROLE_PERMISSIONS] ?? []).includes('vault:write') && !(r.projectId && grantAllows(grants, 'vault:write', r.projectId, r.env ?? undefined))) return 'the requester may no longer write there';
    }
    return null;
  }

  /** One decision, at most once: the row is locked and must still be pending (and not expired). */
  async function decide(c: Ctx, id: string, how: 'approve' | 'reject' | 'cancel' | 'break_glass', reason?: string) {
    const u = ctx.user(c);
    requireEnterprise(ctx);
    const now = ctx.now();
    const r = await byId(u.organizationId, id);
    if (statusOf(r, now) !== 'pending') throw fail(409, `This request is ${statusOf(r, now)}`, { code: 'approval_not_pending', status: statusOf(r, now) });
    if (how === 'cancel') {
      if (r.requestedByUserId !== u.id) throw fail(403, 'Only the requester can cancel', { code: 'approval_not_yours' });
    } else if (how === 'break_glass') {
      if (r.requestedByUserId !== u.id || r.kind === 'settings') throw fail(403, 'Break-glass is for your own vault change or release', { code: 'approval_not_yours' });
      // the same permission as approving it – only the second person is skipped, never the role
      if (!(await hasDeciderPermission(u, r))) throw fail(403, 'Your role cannot approve this kind of request', { code: 'forbidden_permission', permission: 'vault:write' });
      if (!reason || reason.trim().length < 10) throw fail(400, 'Say why (at least 10 characters) – it goes to the audit log and the server log', { code: 'break_glass_reason' });
      ctx.requireReauth(c);
    } else {
      if (await isOwn(u, r)) throw fail(403, 'Nobody approves their own request', { code: 'approval_own' });
      if (!(await mayDecide(u, r))) throw fail(403, 'Your role cannot decide this request', { code: 'forbidden_permission', permission: r.kind === 'settings' ? 'system:manage' : 'vault:write' });
      ctx.requireReauth(c);
      // SEC-33 (inverse): with an expired licence settings are read-only – also through an old request
      if (r.kind === 'settings' && how === 'approve') requireWritable(ctx);
    }
    if (how === 'approve' || how === 'break_glass') {
      const why = await stale(r);
      if (why) {
        await db.update(approvalRequests).set({ status: 'cancelled', payloadSealed: null, decidedAt: now }).where(and(eq(approvalRequests.organizationId, r.organizationId), eq(approvalRequests.id, r.id), eq(approvalRequests.status, 'pending')));
        await ctx.audit({ organizationId: r.organizationId, ...ctx.actor(c), action: 'approval.cancel', targetId: r.id, projectId: r.projectId, env: r.env, key: 'stale' });
        throw fail(409, `Cancelled: ${why}`, { code: 'approval_stale' });
      }
    }
    // logged before anything happens: a break-glass is never silent, even when the change then fails
    if (how === 'break_glass') ctx.log(`envguard-server: BREAK-GLASS by user ${u.id}: ${r.kind} ${r.env ?? ''} ${r.target ?? ''} – reason in the audit log`);
    // claim it atomically: of two simultaneous decisions only one finds it still pending
    const one = and(eq(approvalRequests.organizationId, r.organizationId), eq(approvalRequests.id, r.id));
    const [claimed] = await db
      .update(approvalRequests)
      .set({ status: how === 'reject' ? 'rejected' : how === 'cancel' ? 'cancelled' : 'executed', decidedByUserId: u.id, decidedAt: now, breakGlass: how === 'break_glass' })
      .where(and(one, eq(approvalRequests.status, 'pending'), gt(approvalRequests.expiresAt, now)))
      .returning({ id: approvalRequests.id });
    if (!claimed) throw fail(409, 'This request was decided meanwhile', { code: 'approval_not_pending' });
    let done: { set: Partial<Row>; audits: AuditRow[] };
    try {
      done = how === 'reject' ? { set: { status: 'rejected', payloadSealed: null }, audits: [] } : how === 'cancel' ? { set: { status: 'cancelled', payloadSealed: null }, audits: [] } : await execute(r, u.id, now);
    } catch (e) {
      await db.update(approvalRequests).set({ status: 'pending', decidedByUserId: null, decidedAt: null, breakGlass: false }).where(one); // nothing happened – it can be decided again
      throw e;
    }
    await db.update(approvalRequests).set(done.set).where(one);
    for (const a of done.audits) await ctx.audit(a);
    const result = done.set.status;
    const action = how === 'approve' ? 'approval.approve' : how === 'reject' ? 'approval.reject' : how === 'cancel' ? 'approval.cancel' : 'approval.break_glass';
    await ctx.audit({ organizationId: r.organizationId, ...ctx.actor(c), action, targetId: r.id, projectId: r.projectId, env: r.env, key: r.target, host: how === 'break_glass' ? (reason ?? '').slice(0, 200) : null });
    return c.json({ id: r.id, status: result });
  }

  // --- settings ------------------------------------------------------------------------------------------------------
  app.get('/api/v1/approvals/settings', async (c) => {
    const u = ctx.user(c);
    if (ctx.edition().edition !== 'enterprise') return c.json({ enabled: false, envs: [], available: false });
    return c.json({ ...(await settingsOf(ctx, u.organizationId)), available: true });
  });

  app.put('/api/v1/approvals/settings', async (c) => {
    const u = ctx.user(c, 'system:manage');
    requireEnterprise(ctx);
    ctx.requireReauth(c);
    const b = await json(c);
    if (typeof b.enabled !== 'boolean') throw fail(400, 'enabled: true or false', { code: 'approval_settings_invalid', field: 'enabled' });
    const envs = b.enabled ? b.envs : [];
    if (!Array.isArray(envs) || envs.length > 20 || envs.some((e) => typeof e !== 'string' || !ENV.test(e)) || (b.enabled && !envs.length)) {
      throw fail(400, 'envs: 1–20 environment names', { code: 'approval_settings_invalid', field: 'envs' });
    }
    const next: ApprovalSettings = { enabled: b.enabled, envs: [...new Set(envs as string[])].sort() };
    const cur = await settingsOf(ctx, u.organizationId);
    // switching off or unprotecting an environment while four-eyes is on needs a second person – else: off, change, on
    const weaker = cur.enabled && (!next.enabled || cur.envs.some((e) => !next.envs.includes(e)));
    requireWritable(ctx, !weaker); // an expired licence: protecting more stays possible
    const now = ctx.now();
    if (weaker) {
      const id = uuidv7();
      await db.insert(approvalRequests).values({ organizationId: u.organizationId, id, kind: 'settings', payload: { base: cur, next }, reason: typeof b.reason === 'string' ? b.reason.slice(0, 500) : null, requestedByUserId: u.id, createdAt: now, expiresAt: new Date(now.getTime() + PENDING_MS) });
      await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'approval.request', targetId: id, key: next.enabled ? next.envs.join(',') : 'off' });
      return c.json({ pending: true, code: 'approval_pending', approval: { id, kind: 'settings' } }, 202);
    }
    await db.update(organizations).set({ approvalEnvs: next.enabled ? next.envs : null }).where(eq(organizations.id, u.organizationId));
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'approval.settings', key: next.enabled ? next.envs.join(',') : 'off' });
    return c.json(next);
  });

  // --- requests --------------------------------------------------------------------------------------------------------
  app.get('/api/v1/approvals', async (c) => {
    const u = ctx.user(c);
    requireEnterprise(ctx);
    const now = ctx.now();
    await purgeExpired(ctx, u.organizationId);
    const customer = c.req.query('customer');
    const rows = await db
      .select({ r: approvalRequests, project: projectRefSql, slug: projects.slug, requester: users.email, token: tokens.name })
      .from(approvalRequests)
      .leftJoin(projects, and(eq(projects.organizationId, approvalRequests.organizationId), eq(projects.id, approvalRequests.projectId)))
      .leftJoin(users, and(eq(users.organizationId, approvalRequests.organizationId), eq(users.id, approvalRequests.requestedByUserId)))
      .leftJoin(tokens, and(eq(tokens.organizationId, approvalRequests.organizationId), eq(tokens.id, approvalRequests.requestedByTokenId)))
      .leftJoin(customers, and(eq(customers.organizationId, projects.organizationId), eq(customers.id, projects.customerId)))
      .where(
        and(
          eq(approvalRequests.organizationId, u.organizationId),
          c.req.query('status') === 'pending' ? and(eq(approvalRequests.status, 'pending'), gt(approvalRequests.expiresAt, now)) : sql`true`,
          // an unknown customer is an empty list, not a 404 – nobody probes for customer names; an invalid slug (a NUL
          // too) never reaches SQL
          customer ? (PROJECT_SLUG.test(customer) ? eq(customers.slug, customer) : sql`false`) : sql`true`,
        ),
      )
      .orderBy(desc(approvalRequests.createdAt))
      .limit(200);
    const out = [];
    const visible = await visibleProjectIds(db, u, true);
    for (const { r, project, slug, requester, token } of rows) {
      const own = r.requestedByUserId === u.id;
      // a requester keeps seeing their own request after losing the project (e.g. moved to another client): the short slug, not where it went
      const hidden = r.projectId !== null && visible !== 'all' && !visible.has(r.projectId);
      if (hidden && customer) continue;
      const canDecide = await mayDecide(u, r);
      const canBreakGlass = own && r.kind !== 'settings' && (await hasDeciderPermission(u, r));
      const canRevoke = r.kind === 'release' && r.status === 'approved' && Boolean(r.validUntil && r.validUntil > now) && (own || (await hasDeciderPermission(u, r)));
      if (!own && !canDecide && !u.permissions.has('system:manage')) continue;
      out.push({
        id: r.id, kind: r.kind, project: hidden ? slug : project, env: r.env, target: r.target, fingerprint: r.fingerprint, reason: r.reason, settings: r.kind === 'settings' ? (r.payload as { next: ApprovalSettings }).next : null,
        requestedBy: requester ?? (token ? `token ${token}` : null), own, canDecide: canDecide && statusOf(r, now) === 'pending', canBreakGlass: canBreakGlass && statusOf(r, now) === 'pending', canRevoke,
        status: statusOf(r, now), createdAt: r.createdAt, expiresAt: r.expiresAt, decidedAt: r.decidedAt, validUntil: r.validUntil, breakGlass: r.breakGlass,
      });
    }
    return c.json({ approvals: out });
  });

  /** SEC-38: an approved release (by mistake, or a break-glass) can be ended before its 24 h run out. */
  app.post('/api/v1/approvals/:id/revoke', async (c) => {
    const u = ctx.user(c);
    requireEnterprise(ctx);
    const r = await byId(u.organizationId, c.req.param('id') ?? '');
    const now = ctx.now();
    if (r.kind !== 'release' || r.status !== 'approved' || !r.validUntil || r.validUntil <= now) throw fail(409, 'Only a valid release approval can be revoked', { code: 'approval_not_pending' });
    if (r.requestedByUserId !== u.id && !(await hasDeciderPermission(u, r))) throw fail(403, 'Your role cannot revoke this release', { code: 'forbidden_permission', permission: 'vault:write' });
    ctx.requireReauth(c);
    await db.update(approvalRequests).set({ validUntil: now }).where(and(eq(approvalRequests.organizationId, r.organizationId), eq(approvalRequests.id, r.id)));
    await ctx.audit({ organizationId: r.organizationId, ...ctx.actor(c), action: 'approval.cancel', targetId: r.id, projectId: r.projectId, env: r.env, toVersion: r.target, key: 'revoked' });
    return c.json({ id: r.id, revoked: true });
  });

  app.post('/api/v1/approvals/:id/approve', (c) => decide(c, c.req.param('id') ?? '', 'approve'));
  app.post('/api/v1/approvals/:id/reject', (c) => decide(c, c.req.param('id') ?? '', 'reject'));
  app.post('/api/v1/approvals/:id/cancel', (c) => decide(c, c.req.param('id') ?? '', 'cancel'));
  app.post('/api/v1/approvals/:id/break-glass', async (c) => {
    const b = await json(c);
    return decide(c, c.req.param('id') ?? '', 'break_glass', typeof b.reason === 'string' ? b.reason : undefined);
  });

  // --- releases (version → environment) -------------------------------------------------------------------------------
  // SEC-36d: the same version rule as manifests (core isVersion: v1.30.0, 1.30, 1.30.0+build…)
  const releaseArgs = (version: unknown, env: unknown) => {
    if (typeof version !== 'string' || !isVersion(version)) throw fail(400, 'version: a version such as 1.30.0', { code: 'approval_settings_invalid', field: 'version' });
    if (typeof env !== 'string' || !ENV.test(env)) throw fail(400, 'Environment name: letters, digits, . _ -', { code: 'invalid_env' });
    return { version, env };
  };

  /** For `envguard sync` (deploy token) and the web: is this release needed, approved, or waiting? */
  app.get('/api/v1/projects/:p/releases/check', async (c) => {
    const { version, env } = releaseArgs(c.req.query('version'), c.req.query('env'));
    // any token of the project may ask (the CLI asks on every check/sync – a refusal here would break deploys)
    const p = await ctx.project(c, ['env:read', 'env:report', 'vault:read', 'manifest:read', 'manifest:publish'], env);
    if (p.principal.env && p.principal.env !== env) throw fail(403, `Token is valid only for environment ${p.principal.env}`, { code: 'token_wrong_env' });
    if (!(await isProtected(ctx, p.organizationId, env))) return c.json({ required: false, approved: true });
    const ok = await approvedRelease(ctx, p.organizationId, p.id, env, version);
    const why = p.principal.kind === 'token' ? await releaseRefusal(ctx, { organizationId: p.organizationId, projectId: p.id, env, version, tokenId: p.principal.id }) : ok ? null : 'not approved';
    return c.json({ required: true, approved: !why, validUntil: why ? null : (ok?.validUntil ?? null), ...(why && ok ? { reason: why } : {}) });
  });

  /** Asks for a release approval; one open request per (project, environment, version) – asking again returns it. */
  app.post('/api/v1/projects/:p/releases', async (c) => {
    const b = await json(c);
    const { version, env } = releaseArgs(b.version, b.env);
    // SEC-36c: only who deploys there asks (a viewer must not pre-file a release a maintainer then approves for own CI)
    const p = await ctx.project(c, ['env:report', 'vault:read'], env);
    if (p.principal.env && p.principal.env !== env) throw fail(403, `Token is valid only for environment ${p.principal.env}`, { code: 'token_wrong_env' });
    if (!(await isProtected(ctx, p.organizationId, env))) return c.json({ required: false });
    // SEC-36b: the approver signs content, not a label – the version must be published (manifests are immutable)
    const m = await manifestOf(ctx, p.organizationId, p.id, version);
    if (!m) throw fail(404, `Version ${version} is not published – export --publish it first`, { code: 'manifest_not_found' });
    const now = ctx.now();
    const [open] = await db
      .select()
      .from(approvalRequests)
      .where(and(eq(approvalRequests.organizationId, p.organizationId), eq(approvalRequests.projectId, p.id), eq(approvalRequests.env, env), eq(approvalRequests.target, version), eq(approvalRequests.kind, 'release'), or(and(eq(approvalRequests.status, 'pending'), gt(approvalRequests.expiresAt, now)), and(eq(approvalRequests.status, 'approved'), gt(approvalRequests.validUntil, now)))))
      .limit(1);
    if (open) return c.json({ id: open.id, status: statusOf(open, now), created: false });
    const id = uuidv7();
    const byToken = p.principal.kind === 'token';
    await db.insert(approvalRequests).values({
      organizationId: p.organizationId, id, kind: 'release', projectId: p.id, env, target: version, fingerprint: m.sha256, reason: typeof b.reason === 'string' ? b.reason.slice(0, 500) : null,
      requestedByUserId: byToken ? null : p.principal.id, requestedByTokenId: byToken ? p.principal.id : null, createdAt: now, expiresAt: new Date(now.getTime() + PENDING_MS),
    });
    await ctx.audit({ organizationId: p.organizationId, ...ctx.actor(c), action: 'approval.request', targetId: id, projectId: p.id, env, toVersion: version });
    return c.json({ id, status: 'pending', created: true }, 201);
  });

}
