/** Login, logout, first-login setup (new password, TOTP enrollment), re-authentication. */
import { and, desc, eq, gt, isNull, ne } from 'drizzle-orm';
import type { Hono } from 'hono';
import { deleteCookie, setCookie } from 'hono/cookie';
import QRCode from 'qrcode';
import {
  IDLE_MS, LOCK_MS, MAX_FAILED, MAX_MS, MIN_PASSWORD, SESSION_COOKIE, burnPasswordCheck, checkTotp, createSession, hashPassword,
  newTotpSecret, revokeSessions, setupRequired, totpUri, verifyPassword,
} from '../auth.js';
import { sessions, users } from '../db/schema.js';
import { fail, type AppCtx, type Ctx, type Env } from '../http.js';

async function body(c: Ctx): Promise<Record<string, unknown>> {
  const data = await c.req.json().catch(() => undefined);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw fail(400, 'Body must be a JSON object', { code: 'body_invalid' });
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
    const wrong = () => fail(401, 'Wrong e-mail, password or code', { code: 'login_failed' });
    if (!u) {
      await burnPasswordCheck(password);
      throw wrong();
    }
    if (u.lockedUntil && u.lockedUntil > now) {
      const minutes = Math.ceil((u.lockedUntil.getTime() - now.getTime()) / 60_000);
      throw fail(429, `Too many failed attempts – try again in ${minutes} min`, { code: 'login_locked', retryAfterMinutes: minutes });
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
      if (!code) throw fail(401, 'Enter the code from your authenticator app', { code: 'totp_required', totpRequired: true });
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

  /** First-login setup and the own account page (UX-06); outside setup it needs a fresh 2FA confirmation. */
  app.post('/api/v1/auth/password', async (c) => {
    const u = ctx.user(c);
    if (!u.session.setupRequired.length) ctx.requireReauth(c);
    const b = await body(c);
    const [row] = await db.select().from(users).where(byId(u.organizationId, u.id));
    if (!row || typeof b.current !== 'string' || !(await verifyPassword(row.passwordHash, b.current))) throw fail(400, 'Current password is wrong', { code: 'password_wrong' });
    if (typeof b.password !== 'string' || b.password.length < MIN_PASSWORD) throw fail(400, `The new password needs at least ${MIN_PASSWORD} characters`, { code: 'password_too_short', min: MIN_PASSWORD });
    if (b.password === b.current) throw fail(400, 'The new password must differ from the current one', { code: 'password_unchanged' });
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
    if (!row) throw fail(404, 'User not found', { code: 'user_not_found' });
    if (row.totpEnabledAt) throw fail(409, 'Two-factor authentication is already active (reset it first)', { code: 'totp_already_active' });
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
    if (!row?.totpSecret || row.totpEnabledAt) throw fail(409, 'Start the setup first', { code: 'totp_setup_not_started' });
    const step = checkTotp(row.totpSecret, String(b.code ?? ''), ctx.now(), null);
    if (step === null) throw fail(400, 'The code does not match – check the time on your phone and try the next code', { code: 'totp_mismatch' });
    await db.update(users).set({ totpEnabledAt: ctx.now(), totpLastStep: step }).where(byId(u.organizationId, u.id));
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'totp.enroll' });
    return c.json({ ok: true });
  });

  app.post('/api/v1/auth/reauth', async (c) => {
    const u = ctx.user(c);
    const b = await body(c);
    const [row] = await db.select().from(users).where(byId(u.organizationId, u.id));
    if (!row?.totpSecret || !row.totpEnabledAt) throw fail(409, 'Set up two-factor authentication first', { code: 'totp_not_enabled' });
    const now = ctx.now();
    const step = checkTotp(row.totpSecret, String(b.code ?? ''), now, row.totpLastStep);
    if (step === null) {
      // valid without the replay check = already used (for login or an earlier confirmation)
      if (checkTotp(row.totpSecret, String(b.code ?? ''), now, null) !== null) throw fail(400, 'This code was already used – wait for the next one', { code: 'totp_replayed' });
      throw fail(400, 'The code does not match', { code: 'totp_mismatch' });
    }
    await db.update(users).set({ totpLastStep: step }).where(byId(u.organizationId, u.id));
    await db.update(sessions).set({ reauthAt: now }).where(and(eq(sessions.organizationId, u.organizationId), eq(sessions.id, u.session.id)));
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'reauth' });
    return c.json({ ok: true, validUntil: new Date(now.getTime() + 5 * 60_000) });
  });

  // --- own account (UX-06) ---------------------------------------------------------------------------------------
  const own = (u: { organizationId: string; id: string }) => and(eq(sessions.organizationId, u.organizationId), eq(sessions.userId, u.id), isNull(sessions.revokedAt));

  /** The signed-in user's active sessions (never the cookie value or its hash). */
  app.get('/api/v1/auth/sessions', async (c) => {
    const u = ctx.user(c);
    const now = ctx.now();
    const rows = await db
      .select({ id: sessions.id, createdAt: sessions.createdAt, lastSeenAt: sessions.lastSeenAt, expiresAt: sessions.expiresAt, ip: sessions.ip, userAgent: sessions.userAgent })
      .from(sessions)
      .where(and(own(u), gt(sessions.expiresAt, now), gt(sessions.lastSeenAt, new Date(now.getTime() - IDLE_MS))))
      .orderBy(desc(sessions.lastSeenAt));
    return c.json({ sessions: rows.map((r) => ({ ...r, ip: r.ip || null, userAgent: r.userAgent || null, current: r.id === u.session.id })) });
  });

  app.delete('/api/v1/auth/sessions/:id', async (c) => {
    const u = ctx.user(c);
    const id = c.req.param('id');
    if (id === u.session.id) throw fail(400, 'This is the current session – sign out instead', { code: 'session_current' });
    const done = /^[0-9a-f-]{36}$/i.test(id) ? await db.update(sessions).set({ revokedAt: ctx.now() }).where(and(own(u), eq(sessions.id, id))).returning({ id: sessions.id }) : [];
    if (!done.length) throw fail(404, 'Session not found or already ended', { code: 'session_not_found' });
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'session.revoke', targetId: id });
    return c.json({ ok: true });
  });

  app.post('/api/v1/auth/sessions/revoke-others', async (c) => {
    const u = ctx.user(c);
    const done = await db.update(sessions).set({ revokedAt: ctx.now() }).where(and(own(u), ne(sessions.id, u.session.id))).returning({ id: sessions.id });
    if (done.length) await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'session.revoke' });
    return c.json({ revoked: done.length });
  });

  /** Own 2FA reset (lost phone, new app): fresh confirmation + password; then enrollment as at the first login. */
  app.post('/api/v1/auth/totp/reset', async (c) => {
    const u = ctx.user(c);
    const b = await body(c);
    const [row] = await db.select().from(users).where(byId(u.organizationId, u.id));
    if (!row?.totpEnabledAt) throw fail(409, 'Two-factor authentication is not active', { code: 'totp_not_enabled' });
    ctx.requireReauth(c);
    if (typeof b.password !== 'string' || !(await verifyPassword(row.passwordHash, b.password))) throw fail(400, 'Current password is wrong', { code: 'password_wrong' });
    await db.update(users).set({ totpSecret: null, totpEnabledAt: null, totpLastStep: null }).where(byId(u.organizationId, u.id));
    const now = ctx.now();
    await revokeSessions(db, u.organizationId, u.id, now, u.session.id);
    await db.update(sessions).set({ reauthAt: null }).where(and(eq(sessions.organizationId, u.organizationId), eq(sessions.id, u.session.id)));
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'totp.reset' });
    return c.json({ ok: true, setupRequired: setupRequired({ ...row, totpEnabledAt: null }) });
  });
}
