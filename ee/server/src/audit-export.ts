/**
 * Audit export to a SIEM (docs/ANALYSIS.md → Enterprise funkcie): HTTPS webhook, batches of events after a cursor,
 * sent by a background job – never inside a request. Each batch is signed: X-EnvGuard-Signature = "v1=" + hex
 * HMAC-SHA256(secret, timestamp + "." + body). The secret is shown once; it and the optional auth header
 * value (Splunk HEC, Datadog…) are sealed with the server key. The audit log never holds secret values, nor does this.
 */
import { createHmac } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { and, asc, eq, gt, lte, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { Hono } from 'hono';
import sodium from 'libsodium-wrappers';
import { UUID, auditEvents, auditExports, customers, fail, open, projects, seal, users, uuidv7, type AppCtx, type Ctx, type Env } from '@envguardhq/server';
import { requireEnterprise, requireWritable } from './guard.js';

const BATCH = 500;
const MAX_BATCHES = 20;
const EVERY_MS = 30_000;
/**
 * SEC-40: occurred_at is taken before an event's transaction commits – a slow one can land behind newer events. Only
 * events older than this are sent, so none slips behind the cursor (at-least-once holds).
 */
const SETTLE_MS = 60_000;
const HEADER = /^[A-Za-z0-9-]{1,64}$/;
/** Never overridable: they carry the signature, the body type or would let the export impersonate the request. */
const RESERVED = new Set(['content-type', 'content-length', 'host', 'x-envguard-signature', 'x-envguard-timestamp']);

type Export = typeof auditExports.$inferSelect;
const aad = (e: { organizationId: string; id: string }, what: 'secret' | 'header') => `audit-export:${what}:${e.organizationId}:${e.id}`;

/**
 * Standard HMAC-SHA256 with the secret string as key, so any receiver can verify with its own library. node:crypto
 * as for the fingerprints (vault.ts) – libsodium (non-sumo) has only HMAC-SHA512-256, which SIEMs cannot check.
 */
export function signature(secret: string, timestamp: number, body: string): string {
  return `v1=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

const httpsUrl = (v: unknown): string | null => {
  try {
    const u = typeof v === 'string' ? new URL(v) : null;
    return u && u.protocol === 'https:' && !u.username && !u.password && !u.hash ? u.href : null;
  } catch {
    return null;
  }
};

/**
 * SEC-29: never this server itself or the cloud metadata service – loopback, link-local (169.254.0.0/16, fe80::/10),
 * unspecified. Private networks stay allowed: an on-prem SIEM usually lives there.
 */
export function forbiddenAddress(ip: string): boolean {
  const v6 = ip.toLowerCase();
  // IPv4-mapped IPv6: dotted (::ffff:127.0.0.1) or as the URL parser writes it in hex (::ffff:7f00:1)
  const mapped = /^(?:0{1,4}:){0,5}:?ffff:(.+)$/.exec(v6.replace(/^::/, ''))?.[1] ?? (v6.startsWith('::ffff:') ? v6.slice(7) : null);
  if (mapped) {
    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
    const v4 = hex ? [parseInt(hex[1] as string, 16) >> 8, parseInt(hex[1] as string, 16) & 255, parseInt(hex[2] as string, 16) >> 8, parseInt(hex[2] as string, 16) & 255].join('.') : mapped;
    if (isIP(v4) === 4) return forbiddenAddress(v4);
  }
  if (isIP(ip) === 4) return /^(127\.|0\.|169\.254\.)/.test(ip);
  return v6 === '::1' || v6 === '::' || /^fe[89ab]/.test(v6) || /^(0{1,4}:){7}0{0,3}1$/.test(v6);
}

/** Checked when saved and again before every send (DNS may change); resolve errors are left to the fetch. */
async function targetAllowed(url: string): Promise<boolean> {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) return !forbiddenAddress(host);
  if (/^localhost$|\.localhost$/i.test(host)) return false;
  const addrs = await lookup(host, { all: true }).catch(() => []);
  return !addrs.some((a) => forbiddenAddress(a.address));
}

async function post(ctx: AppCtx, e: Export, body: string, f: typeof fetch): Promise<{ ok: boolean; status: string }> {
  if (!(await targetAllowed(e.url))) return { ok: false, status: 'target not allowed (loopback or link-local)' };
  let secret: string;
  let header: string | null = null;
  try {
    secret = sodium.to_string(open(ctx.serverKey, JSON.parse(e.secretSealed), aad(e, 'secret')));
    if (e.headerName && e.headerValueSealed) header = sodium.to_string(open(ctx.serverKey, JSON.parse(e.headerValueSealed), aad(e, 'header')));
  } catch {
    return { ok: false, status: 'secret unreadable (server key changed?)' }; // SEC-40: shown at the export, not a silent stop
  }
  const ts = Math.floor(ctx.now().getTime() / 1000);
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-envguard-timestamp': String(ts), 'x-envguard-signature': signature(secret, ts, body) };
  if (e.headerName && header !== null) headers[e.headerName] = header;
  try {
    // no redirects: a 3xx must not carry the batch (and the auth header) somewhere else
    const res = await f(e.url, { method: 'POST', headers, body, redirect: 'manual', signal: AbortSignal.timeout(10_000) });
    await res.body?.cancel().catch(() => {}); // the receiver's answer is never stored or logged
    return { ok: res.status >= 200 && res.status < 300, status: `HTTP ${res.status}` };
  } catch (err) {
    // coarse on purpose: ECONNREFUSED vs ENOTFOUND vs TLS errors would map the network behind the server
    return { ok: false, status: (err as Error).name === 'TimeoutError' ? 'timeout' : 'unreachable' };
  }
}

const projectCustomer = alias(customers, 'project_customer');

/** One delivery round over every enabled export (all organizations). Returns how many events were delivered. */
export async function deliverAuditExports(ctx: AppCtx, f: typeof fetch = fetch): Promise<number> {
  if (ctx.edition().edition !== 'enterprise') return 0;
  const exports = await ctx.db.select().from(auditExports).where(eq(auditExports.enabled, true));
  let delivered = 0;
  for (const e of exports as Export[]) {
    let cur = { at: e.cursorAt, id: e.cursorId };
    for (let i = 0; i < MAX_BATCHES; i++) {
      const after = cur.id
        ? or(gt(auditEvents.occurredAt, cur.at), and(eq(auditEvents.occurredAt, cur.at), gt(auditEvents.id, cur.id)))
        : gt(auditEvents.occurredAt, cur.at);
      const rows = await ctx.db
        // customer: the event's own client, else the project's current client – same-slug projects of two clients stay apart
        .select({ ev: auditEvents, actor: users.email, project: projects.slug, customer: sql<string | null>`coalesce(${customers.slug}, ${projectCustomer.slug})` })
        .from(auditEvents)
        .leftJoin(users, and(eq(users.organizationId, auditEvents.organizationId), eq(users.id, auditEvents.actorId)))
        .leftJoin(projects, and(eq(projects.organizationId, auditEvents.organizationId), eq(projects.id, auditEvents.projectId)))
        .leftJoin(customers, and(eq(customers.organizationId, auditEvents.organizationId), eq(customers.id, auditEvents.customerId)))
        .leftJoin(projectCustomer, and(eq(projectCustomer.organizationId, projects.organizationId), eq(projectCustomer.id, projects.customerId)))
        .where(and(eq(auditEvents.organizationId, e.organizationId), after, lte(auditEvents.occurredAt, new Date(ctx.now().getTime() - SETTLE_MS))))
        .orderBy(asc(auditEvents.occurredAt), asc(auditEvents.id))
        .limit(BATCH);
      if (!rows.length) break;
      const events = rows.map(({ ev, actor, project, customer }) => ({
        id: ev.id, occurredAt: ev.occurredAt, action: ev.action, actor: { type: ev.actorType, id: ev.actorId, email: actor ?? null },
        targetId: ev.targetId, project: project ?? null, customer: customer ?? null, env: ev.env, key: ev.key, fromVersion: ev.fromVersion, toVersion: ev.toVersion, host: ev.host,
      }));
      const r = await post(ctx, e, JSON.stringify({ source: 'envguard', organizationId: e.organizationId, events }), f);
      const one = and(eq(auditExports.organizationId, e.organizationId), eq(auditExports.id, e.id));
      if (!r.ok) {
        await ctx.db.update(auditExports).set({ lastError: r.status, failures: e.failures + 1 }).where(one);
        break; // the same batch again next round – a receiver sees an event at least once
      }
      const last = rows.at(-1)!.ev;
      cur = { at: last.occurredAt, id: last.id };
      await ctx.db.update(auditExports).set({ cursorAt: cur.at, cursorId: cur.id, lastSuccessAt: ctx.now(), lastError: null, failures: 0 }).where(one);
      delivered += rows.length;
      if (rows.length < BATCH) break;
    }
  }
  return delivered;
}

export function auditExportJob(ctx: AppCtx): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    deliverAuditExports(ctx)
      .catch((err: Error) => ctx.log(`envguard-server: audit export failed: ${err.name}`))
      .finally(() => (running = false));
  }, EVERY_MS);
  timer.unref();
  return () => clearInterval(timer);
}

export function auditExportRoutes(app: Hono<Env>, ctx: AppCtx, f: typeof fetch = fetch) {
  const { db } = ctx;
  const view = (e: Export) => ({
    id: e.id, name: e.name, url: e.url, headerName: e.headerName, hasHeaderValue: Boolean(e.headerValueSealed), enabled: e.enabled,
    cursorAt: e.cursorAt, lastSuccessAt: e.lastSuccessAt, lastError: e.lastError, failures: e.failures,
  });
  const json = async (c: Ctx) => {
    const b = (await c.req.json().catch(() => undefined)) as Record<string, unknown> | undefined;
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw fail(400, 'Body must be a JSON object', { code: 'body_invalid' });
    return b;
  };
  const bad = (field: string, why: string) => fail(400, `${field}: ${why}`, { code: 'audit_export_invalid', field });
  const byId = async (organizationId: string, id: string) => {
    const [e] = UUID.test(id) ? await db.select().from(auditExports).where(and(eq(auditExports.organizationId, organizationId), eq(auditExports.id, id))) : [];
    if (!e) throw fail(404, 'Export not found', { code: 'audit_export_not_found' });
    return e as Export;
  };
  /** name / url / header from a body; `partial` for PATCH. headerValue: string = set, null = clear. */
  const fields = (b: Record<string, unknown>, partial: boolean, e: { organizationId: string; id: string }) => {
    const out: Partial<typeof auditExports.$inferInsert> = {};
    if (!partial || b.name !== undefined) {
      if (typeof b.name !== 'string' || !b.name.trim() || b.name.length > 80) throw bad('name', '1–80 characters');
      out.name = b.name.trim();
    }
    if (!partial || b.url !== undefined) {
      const url = httpsUrl(b.url);
      if (!url) throw bad('url', 'an https:// URL without credentials or fragment');
      out.url = url;
    }
    if (b.headerName !== undefined) {
      if (b.headerName !== null && (typeof b.headerName !== 'string' || !HEADER.test(b.headerName) || RESERVED.has(b.headerName.toLowerCase()))) throw bad('headerName', 'a header name (not Content-Type or X-EnvGuard-*)');
      out.headerName = b.headerName as string | null;
      if (b.headerName === null) out.headerValueSealed = null;
    }
    if (b.headerValue !== undefined) {
      if (b.headerValue !== null && (typeof b.headerValue !== 'string' || !b.headerValue || b.headerValue.length > 2000 || /[\r\n]/.test(b.headerValue))) throw bad('headerValue', '1–2000 characters, one line');
      out.headerValueSealed = b.headerValue === null ? null : JSON.stringify(seal(ctx.serverKey, b.headerValue as string, aad(e, 'header')));
    }
    if (b.enabled !== undefined) {
      if (typeof b.enabled !== 'boolean') throw bad('enabled', 'true or false');
      out.enabled = b.enabled;
    }
    return out;
  };

  app.get('/api/v1/audit/exports', async (c) => {
    const u = ctx.user(c, 'system:manage');
    requireEnterprise(ctx);
    const rows = await db.select().from(auditExports).where(eq(auditExports.organizationId, u.organizationId)).orderBy(auditExports.name);
    return c.json({ exports: rows.map((r) => view(r as Export)) });
  });

  /** Creates the export; the signing secret is in this answer only. Events from now on are sent (no backfill). */
  app.post('/api/v1/audit/exports', async (c) => {
    const u = ctx.user(c, 'system:manage');
    requireWritable(ctx);
    ctx.requireReauth(c);
    const id = uuidv7();
    const key = { organizationId: u.organizationId, id };
    const out = fields(await json(c), false, key);
    if (out.url && !(await targetAllowed(out.url))) throw bad('url', 'not this server or a link-local address (cloud metadata)');
    const secret = `egs_${sodium.to_base64(sodium.randombytes_buf(32))}`;
    const now = ctx.now();
    const [row] = await db
      .insert(auditExports)
      .values({ ...(out as typeof auditExports.$inferInsert), ...key, secretSealed: JSON.stringify(seal(ctx.serverKey, secret, aad(key, 'secret'))), cursorAt: now, createdAt: now })
      .returning();
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'audit_export.set', targetId: id, key: out.name ?? null });
    return c.json({ export: view(row as Export), secret }, 201);
  });

  app.patch('/api/v1/audit/exports/:id', async (c) => {
    const u = ctx.user(c, 'system:manage');
    requireEnterprise(ctx);
    ctx.requireReauth(c);
    const e = await byId(u.organizationId, c.req.param('id') ?? '');
    const b = await json(c);
    requireWritable(ctx, Object.keys(b).length === 1 && b.enabled === false); // switching it off stays possible (SEC-33)
    const set = fields(b, true, e);
    if (set.url && !(await targetAllowed(set.url))) throw bad('url', 'not this server or a link-local address (cloud metadata)');
    // SEC-41: the stored auth header (a Splunk/Datadog token) never follows the export to another host
    if (set.url && new URL(set.url).origin !== new URL(e.url).origin && b.headerValue === undefined) set.headerValueSealed = null;
    const [row] = Object.keys(set).length ? await db.update(auditExports).set(set).where(and(eq(auditExports.organizationId, e.organizationId), eq(auditExports.id, e.id))).returning() : [e];
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'audit_export.set', targetId: e.id, key: (row as Export).name });
    return c.json({ export: view(row as Export) });
  });

  app.delete('/api/v1/audit/exports/:id', async (c) => {
    const u = ctx.user(c, 'system:manage');
    requireWritable(ctx, true);
    ctx.requireReauth(c);
    const e = await byId(u.organizationId, c.req.param('id') ?? '');
    await db.delete(auditExports).where(and(eq(auditExports.organizationId, e.organizationId), eq(auditExports.id, e.id)));
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'audit_export.remove', targetId: e.id, key: e.name });
    return c.json({ removed: true });
  });

  /** Sends one test event now (the cursor does not move) and answers the HTTP status – nothing of the reply's body. */
  app.post('/api/v1/audit/exports/:id/test', async (c) => {
    const u = ctx.user(c, 'system:manage');
    requireEnterprise(ctx);
    ctx.requireReauth(c); // SEC-41: sends the stored auth header to the target
    const e = await byId(u.organizationId, c.req.param('id') ?? '');
    const body = JSON.stringify({ source: 'envguard', organizationId: e.organizationId, test: true, events: [{ id: uuidv7(), occurredAt: ctx.now(), action: 'audit_export.test', actor: { type: 'user', id: u.id, email: u.user.email } }] });
    const r = await post(ctx, e, body, f);
    return c.json({ ok: r.ok, status: r.status });
  });
}
