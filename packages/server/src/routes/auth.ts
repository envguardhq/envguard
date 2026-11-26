/** Login, logout, first-login setup (new password, TOTP enrollment), re-authentication. */
import { and, eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { deleteCookie, setCookie } from 'hono/cookie';
import QRCode from 'qrcode';
import {
  LOCK_MS, MAX_FAILED, MAX_MS, MIN_PASSWORD, SESSION_COOKIE, burnPasswordCheck, checkTotp, createSession, hashPassword,
  newTotpSecret, revokeSessions, setupRequired, totpUri, verifyPassword,
} from '../auth.js';
import { sessions, users } from '../db/schema.js';
import { fail, type AppCtx, type Ctx, type Env } from '../http.js';

async function body(c: Ctx): Promise<Record<string, unknown>> {
  const data = await c.req.json().catch(() => undefined);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw fail(400, 'Body must be a JSON object');
  return data as Record<string, unknown>;
}

export function authRoutes(app: Hono<Env>, ctx: AppCtx) {
  const { db } = ctx;
  const byId = (organizationId: string, id: string) => and(eq(users.organizationId, organizationId), eq(users.id, id));

  app.post('/api/v1/auth/login', async (c) => {
    const b = await body(c);
    const email = typeof b.email === 'string' ? b.email.trim().toLowerCase() : '';
    const password = typeof b.password === 'string' ? b.password : '';
    const code = typeof b.code === 'string' ? b.code.trim() : undefined;
    const now = ctx.now();
    const [u] = email ? await db.select().from(users).where(eq(users.email, email)).limit(1) : [];
    const wrong = () => fail(401, 'Wrong e-mail, password or code');
    if (!u) {
      await burnPasswordCheck(password);
      throw wrong();
    }
    if (u.lockedUntil && u.lockedUntil > now) {
      throw fail(429, `Too many failed attempts – try again in ${Math.ceil((u.lockedUntil.getTime() - now.getTime()) / 60_000)} min`);
    }
    const failed = async () => {
      const n = u.failedLogins + 1;
      await db.update(users).set({ failedLogins: n >= MAX_FAILED ? 0 : n, lockedUntil: n >= MAX_FAILED ? new Date(now.getTime() + LOCK_MS) : null }).where(byId(u.organizationId, u.id));
      await ctx.audit({ organizationId: u.organizationId, actorType: 'user', actorId: u.id, action: 'login.failed' });
      return wrong();
    };
    if (!(await verifyPassword(u.passwordHash, password)) || u.disabledAt) throw await failed();
    let step: number | null = null;
    if (u.totpEnabledAt && u.totpSecret) {
      if (!code) throw fail(401, 'Enter the code from your authenticator app', { totpRequired: true });
      step = checkTotp(u.totpSecret, code, now, u.totpLastStep);
      if (step === null) throw await failed();
    }
    await db.update(users).set({ failedLogins: 0, lockedUntil: null, lastLoginAt: now, ...(step !== null ? { totpLastStep: step } : {}) }).where(byId(u.organizationId, u.id));
    const value = await createSession(db, u, now, { ip: c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? '', userAgent: c.req.header('user-agent') ?? '' });
    setCookie(c, SESSION_COOKIE, value, { path: '/', secure: true, httpOnly: true, sameSite: 'Lax', maxAge: MAX_MS / 1000 });
    await ctx.audit({ organizationId: u.organizationId, actorType: 'user', actorId: u.id, action: 'login' });
    return c.json({ ok: true, setupRequired: setupRequired(u) });
  });

  app.get('/api/v1/auth/me', async (c) => {
    const u = ctx.user(c);
    return c.json({
      user: { id: u.id, ...u.user },
      permissions: [...u.permissions].sort(),
      csrfToken: u.session.csrf,
      setupRequired: u.session.setupRequired,
      reauthValidUntil: u.session.reauthAt ? new Date(u.session.reauthAt.getTime() + 5 * 60_000) : null,
    });
  });

  app.post('/api/v1/auth/logout', async (c) => {
    const u = ctx.user(c);
    await db.update(sessions).set({ revokedAt: ctx.now() }).where(and(eq(sessions.organizationId, u.organizationId), eq(sessions.id, u.session.id)));
    deleteCookie(c, SESSION_COOKIE, { path: '/', secure: true });
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'logout' });
    return c.json({ ok: true });
  });

  app.post('/api/v1/auth/password', async (c) => {
    const u = ctx.user(c);
    const b = await body(c);
    const [row] = await db.select().from(users).where(byId(u.organizationId, u.id));
    if (!row || typeof b.current !== 'string' || !(await verifyPassword(row.passwordHash, b.current))) throw fail(400, 'Current password is wrong');
    if (typeof b.password !== 'string' || b.password.length < MIN_PASSWORD) throw fail(400, `The new password needs at least ${MIN_PASSWORD} characters`);
    if (b.password === b.current) throw fail(400, 'The new password must differ from the current one');
    await db.update(users).set({ passwordHash: await hashPassword(b.password), mustChangePassword: false }).where(byId(u.organizationId, u.id));
    // other sessions of this user end; this one stays
    await revokeSessions(db, u.organizationId, u.id, ctx.now(), u.session.id);
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'password.change' });
    return c.json({ ok: true });
  });

  /** Starts enrollment: a new secret, shown only now (QR + text). Not possible once TOTP is active. */
  app.post('/api/v1/auth/totp/setup', async (c) => {
    const u = ctx.user(c);
    const [row] = await db.select().from(users).where(byId(u.organizationId, u.id));
    if (!row) throw fail(404, 'User not found');
    if (row.totpEnabledAt) throw fail(409, 'Two-factor authentication is already active (an admin can reset it)');
    const secret = newTotpSecret();
    await db.update(users).set({ totpSecret: secret }).where(byId(u.organizationId, u.id));
    const uri = totpUri(secret, row.email);
    c.header('Cache-Control', 'no-store');
    return c.json({ secret, uri, qrSvg: await QRCode.toString(uri, { type: 'svg', margin: 1 }) });
  });

  app.post('/api/v1/auth/totp/enable', async (c) => {
    const u = ctx.user(c);
    const b = await body(c);
    const [row] = await db.select().from(users).where(byId(u.organizationId, u.id));
    if (!row?.totpSecret || row.totpEnabledAt) throw fail(409, 'Start the setup first');
    const step = checkTotp(row.totpSecret, String(b.code ?? ''), ctx.now(), null);
    if (step === null) throw fail(400, 'The code does not match – check the time on your phone and try the next code');
    await db.update(users).set({ totpEnabledAt: ctx.now(), totpLastStep: step }).where(byId(u.organizationId, u.id));
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'totp.enroll' });
    return c.json({ ok: true });
  });

  app.post('/api/v1/auth/reauth', async (c) => {
    const u = ctx.user(c);
    const b = await body(c);
    const [row] = await db.select().from(users).where(byId(u.organizationId, u.id));
    if (!row?.totpSecret || !row.totpEnabledAt) throw fail(409, 'Set up two-factor authentication first');
    const now = ctx.now();
    const step = checkTotp(row.totpSecret, String(b.code ?? ''), now, row.totpLastStep);
    if (step === null) throw fail(400, 'The code does not match');
    await db.update(users).set({ totpLastStep: step }).where(byId(u.organizationId, u.id));
    await db.update(sessions).set({ reauthAt: now }).where(and(eq(sessions.organizationId, u.organizationId), eq(sessions.id, u.session.id)));
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'reauth' });
    return c.json({ ok: true, validUntil: new Date(now.getTime() + 5 * 60_000) });
  });
}
