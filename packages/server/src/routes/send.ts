/**
 * EnvGuard Send (docs/ANALYSIS.md → Jednorazové odoslanie súboru alebo kľúča; Certifikáty a súkromné kľúče).
 * The sender's browser (or envguard send) encrypts with libsodium; the server stores only the ciphertext (BlobStore)
 * and settings. File name, type and content are inside the ciphertext; the key is only in the link's #k= fragment.
 * The recipient endpoints under /api/v1/s/ are public: loading /meta never consumes the link (Slack/Teams previews),
 * only POST /open does – atomically, in one UPDATE.
 * Who may send: a signed-in user with `send`, or a personal token (egp_) acting for the user who created it, as long as
 * that user is active and the role allows `send` (token scopes do not gate Send – it is not project data).
 * Extra password: Argon2id in the sender's browser/CLI wraps the key in the link (#p=); the server only stores the flag
 * and requires it for private keys.
 */
import { and, desc, eq, gt, isNull, lt, lte, sql } from 'drizzle-orm';
import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getConnInfo } from '@hono/node-server/conninfo';
import { ROLE_PERMISSIONS } from '../auth.js';
import type { BlobStore } from '../blobstore.js';
import type { Db } from '../db/client.js';
import { sends, tokens, users, type Role } from '../db/schema.js';
import { fail, type AppCtx, type Ctx, type Env } from '../http.js';
import { uuidv7 } from '../ids.js';

/** Content up to 10 MB plus the envelope (nonce, tag, encrypted name and type). */
export const MAX_SEND_BYTES = 10 * 1024 * 1024 + 64 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HOUR = 3_600_000;
/** Unopened sends stay listed this long after they expire, then the row goes too. */
const KEEP_EXPIRED_MS = 30 * 86_400_000;

/** ponytail: in-memory, per process, keyed by the socket address – behind a reverse proxy all clients share one bucket; trust X-Forwarded-For from a configured proxy (or move to PostgreSQL) when that matters. */
const RATE = { max: 30, windowMs: 60_000 };
function rateLimiter(now: () => Date) {
  const hits = new Map<string, { n: number; until: number }>();
  return (ip: string) => {
    const t = now().getTime();
    if (hits.size > 10_000) for (const [k, v] of hits) if (v.until <= t) hits.delete(k);
    const h = hits.get(ip);
    if (!h || h.until <= t) {
      hits.set(ip, { n: 1, until: t + RATE.windowMs });
      return true;
    }
    h.n += 1;
    return h.n <= RATE.max;
  };
}
const ipOf = (c: Ctx) => {
  try {
    return getConnInfo(c).remote.address ?? 'unknown';
  } catch {
    return 'unknown'; // app.request in tests has no socket
  }
};

const intParam = (c: Ctx, name: string, fallback: number) => {
  const raw = c.req.query(name) ?? c.req.header(`x-send-${name}`);
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d{1,4}$/.test(raw)) throw fail(400, `${name} must be a whole number`);
  return Number(raw);
};
const flagParam = (c: Ctx, name: string) => {
  const raw = c.req.query(name) ?? c.req.header(`x-send-${name}`);
  if (raw === undefined || raw === '' || raw === '0' || raw === 'false') return false;
  if (raw === '1' || raw === 'true') return true;
  throw fail(400, `${name} must be 1/true or 0/false`);
};

/** Deletes blobs of expired sends (used and revoked ones are deleted right away) and old rows. Daily maintenance. */
export async function cleanupSends(db: Db, blobs: BlobStore, now: Date): Promise<number> {
  const expired = await db.select({ id: sends.id }).from(sends).where(lte(sends.expiresAt, now));
  for (const { id } of expired) await blobs.delete(id);
  await db.delete(sends).where(lt(sends.expiresAt, new Date(now.getTime() - KEEP_EXPIRED_MS)));
  return expired.length;
}

export function sendRoutes(app: Hono<Env>, ctx: AppCtx, blobs: BlobStore) {
  const { db } = ctx;

  /** The user behind the request: a web session, or a personal token of an active user whose role allows send. */
  const sender = async (c: Ctx) => {
    const p = c.get('principal');
    if (p.kind === 'user') {
      const u = ctx.user(c, 'send');
      return { organizationId: u.organizationId, userId: u.id };
    }
    const [row] = await db
      .select({ type: tokens.type, userId: users.id, role: users.role, disabledAt: users.disabledAt })
      .from(tokens)
      .innerJoin(users, and(eq(users.organizationId, tokens.organizationId), eq(users.id, tokens.createdByUserId)))
      .where(and(eq(tokens.organizationId, p.organizationId), eq(tokens.id, p.id)));
    if (!row || row.type !== 'pat' || row.disabledAt || !ROLE_PERMISSIONS[row.role as Role]?.includes('send')) {
      throw fail(403, 'Send needs a personal token (egp_) of an active user whose role allows send', { code: 'personal_token_required' });
    }
    return { organizationId: p.organizationId, userId: row.userId };
  };

  const MAX_MB = Math.floor(MAX_SEND_BYTES / 1024 / 1024);
  app.post('/api/v1/send', bodyLimit({ maxSize: MAX_SEND_BYTES, onError: () => { throw fail(413, `Send is limited to ${MAX_MB} MB`, { code: 'send_too_large' }); } }), async (c) => {
    const s = await sender(c);
    if ((c.req.header('content-type') ?? '').split(';')[0]?.trim() !== 'application/octet-stream') throw fail(415, 'Body must be the ciphertext as application/octet-stream', { code: 'content_type_invalid' });
    const privateKey = flagParam(c, 'privateKey');
    const password = flagParam(c, 'password');
    const hours = intParam(c, 'hours', 24);
    const views = intParam(c, 'views', 1);
    if (hours < 1 || hours > 168) throw fail(400, 'hours must be 1–168 (1 hour to 7 days)');
    if (views < 1 || views > 10) throw fail(400, 'views must be 1–10');
    if (privateKey && (views !== 1 || hours > 24)) throw fail(400, 'A private key can be opened only once and expires within 24 hours', { code: 'private_key_limits' });
    // the password itself never reaches the server (it wraps the key in the link); the flag makes the recipient's page ask
    if (privateKey && !password) throw fail(400, 'A private key needs an extra password (sent to the recipient over another channel)', { code: 'private_key_needs_password' });
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    if (!bytes.length) throw fail(400, 'Empty body');

    const at = ctx.now();
    const id = uuidv7(at.getTime());
    const expiresAt = new Date(at.getTime() + hours * HOUR);
    await blobs.put(id, bytes);
    try {
      await ctx.prepareAudit(at);
      await db.transaction(async (tx) => {
        await tx.insert(sends).values({ organizationId: s.organizationId, id, createdByUserId: s.userId, expiresAt, viewsLeft: views, size: bytes.length, privateKey, password, createdAt: at });
        await ctx.audit({ organizationId: s.organizationId, occurredAt: at, ...ctx.actor(c), action: 'send.create', targetId: id }, tx);
      });
    } catch (e) {
      await blobs.delete(id);
      throw e;
    }
    return c.json({ id, expiresAt, viewsLeft: views, privateKey, password }, 201);
  });

  app.get('/api/v1/send', async (c) => {
    const s = await sender(c);
    const rows = await db
      .select({ id: sends.id, createdAt: sends.createdAt, expiresAt: sends.expiresAt, viewsLeft: sends.viewsLeft, size: sends.size, privateKey: sends.privateKey, password: sends.password, openedAt: sends.openedAt, revokedAt: sends.revokedAt })
      .from(sends)
      .where(and(eq(sends.organizationId, s.organizationId), eq(sends.createdByUserId, s.userId)))
      .orderBy(desc(sends.createdAt), desc(sends.id))
      .limit(100);
    return c.json({ sends: rows });
  });

  app.delete('/api/v1/send/:id', async (c) => {
    const s = await sender(c);
    const id = c.req.param('id');
    if (!UUID.test(id)) throw fail(404, 'Send not found', { code: 'send_not_found' });
    const at = ctx.now();
    await ctx.prepareAudit(at);
    const revoked = await db.transaction(async (tx) => {
      const rows = await tx
        .update(sends)
        .set({ revokedAt: at })
        .where(and(eq(sends.organizationId, s.organizationId), eq(sends.createdByUserId, s.userId), eq(sends.id, id), isNull(sends.revokedAt)))
        .returning({ id: sends.id });
      if (rows.length) await ctx.audit({ organizationId: s.organizationId, occurredAt: at, ...ctx.actor(c), action: 'send.revoke', targetId: id }, tx);
      return rows.length > 0;
    });
    if (!revoked) {
      const [own] = await db.select({ id: sends.id }).from(sends).where(and(eq(sends.organizationId, s.organizationId), eq(sends.createdByUserId, s.userId), eq(sends.id, id)));
      if (!own) throw fail(404, 'Send not found', { code: 'send_not_found' });
    }
    await blobs.delete(id);
    return c.json({ id, revoked: true });
  });

  // --- public: the recipient ---------------------------------------------------------------------------------------
  const allow = rateLimiter(ctx.now);
  app.use('/api/v1/s/*', async (c, next) => {
    if (!allow(ipOf(c))) throw fail(429, 'Too many requests – try again in a minute', { code: 'rate_limited' });
    await next();
  });

  app.get('/api/v1/s/:id/meta', async (c) => {
    const id = c.req.param('id');
    const [row] = UUID.test(id)
      ? await db.select({ expiresAt: sends.expiresAt, viewsLeft: sends.viewsLeft, revokedAt: sends.revokedAt, password: sends.password, size: sends.size }).from(sends).where(eq(sends.id, id))
      : [];
    if (!row) return c.json({ exists: false });
    const expired = row.expiresAt <= ctx.now();
    return c.json({ exists: true, expiresAt: row.expiresAt, expired, viewsLeft: row.revokedAt ? 0 : row.viewsLeft, password: row.password, size: row.size });
  });

  app.post('/api/v1/s/:id/open', async (c) => {
    const id = c.req.param('id');
    if (!UUID.test(id)) throw fail(404, 'Link not found', { code: 'link_not_found' });
    // read before consuming: a concurrent last open deletes the blob only after its own UPDATE succeeded
    const bytes = await blobs.get(id);
    const at = ctx.now();
    await ctx.prepareAudit(at);
    const row = bytes
      ? await db.transaction(async (tx) => {
          const [r] = await tx
            .update(sends)
            .set({ viewsLeft: sql`${sends.viewsLeft} - 1`, openedAt: sql`coalesce(${sends.openedAt}, ${at.toISOString()}::timestamptz)` })
            .where(and(eq(sends.id, id), gt(sends.viewsLeft, 0), isNull(sends.revokedAt), gt(sends.expiresAt, at)))
            .returning({ organizationId: sends.organizationId, viewsLeft: sends.viewsLeft });
          if (r) await ctx.audit({ organizationId: r.organizationId, occurredAt: at, actorType: 'anonymous', actorId: null, action: 'send.open', targetId: id }, tx);
          return r;
        })
      : undefined;
    if (!row || !bytes) {
      const [exists] = await db.select({ id: sends.id }).from(sends).where(eq(sends.id, id));
      if (!exists) throw fail(404, 'Link not found', { code: 'link_not_found' });
      throw fail(410, 'This link was already used, has expired or was revoked', { code: 'link_gone' });
    }
    if (row.viewsLeft === 0) await blobs.delete(id);
    return c.body(bytes, 200, { 'Content-Type': 'application/octet-stream', 'X-Views-Left': String(row.viewsLeft) });
  });
}
