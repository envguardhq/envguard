/** Login, logout, first-login setup (new password, TOTP enrollment), re-authentication. */
import { and, desc, eq, gt, isNull, ne } from 'drizzle-orm';
import type { Hono } from 'hono';
import { deleteCookie, setCookie } from 'hono/cookie';
import QRCode from 'qrcode';
import {
  IDLE_MS, MAX_MS, MIN_PASSWORD, SESSION_COOKIE, burnPasswordCheck, checkTotp, createSession, hashPassword, isLocked, lockedError,
  ROLE_PERMISSIONS, newTotpSecret, ssoRequired, openTotp, recordFailure, removePasskeys, revokeSessions, sealTotp, setupRequired, totpUri, verifyPassword,
} from '../auth.js';
import { identities, sessions, ssoProviders, users, type GrantRole } from '../db/schema.js';
import { UUID, fail, type AppCtx, type Ctx, type Env } from '../http.js';
import { GLOBAL_ONLY, grantsWithSlugs } from '../access.js';

async function body(c: Ctx): Promise<Record<string, unknown>> {
  const data = await c.req.json().catch(() => undefined);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw fail(400, 'Body must be a JSON object', { code: 'body_invalid' });
  return data as Record<string, unknown>;
}

export function authRoutes(app: Hono<Env>, ctx: AppCtx) {
  const { db } = ctx;
  const byId = (organizationId: string, id: string) => and(eq(users.organizationId, organizationId), eq(users.id, id));
  const totpSecret = (row: { organizationId: string; id: string; totpSecretSealed: string | null }) =>
    row.totpSecretSealed
      ? openTotp(ctx.serverKey, row.organizationId, row.id, row.totpSecretSealed).catch(() => {
          throw fail(500, 'The two-factor secret cannot be decrypted – the server key (ENVGUARD_SERVER_KEY or server.key) is not the one it was sealed with; an admin can run envguard-server reset-2fa', { code: 'server_key_mismatch' });
        })
      : Promise.resolve(null);

  /**
   * SEC-02: a step-up check of a signed-in user (TOTP code, current password) failed. It counts toward the same lock as
   * sign-in; when the lock triggers, every session of the user ends (the caller may hold a stolen one). `where` marks
   * the step in the audit row (login.failed with host = where – there is no reauth.failed action without a migration).
   */
  const stepUpFailed = async (c: Ctx, u: { organizationId: string; id: string }, where: string) => {
    const now = ctx.now();
    const lockedUntil = await recordFailure(db, u, now);
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'login.failed', host: where });
    if (!lockedUntil) return;
    await revokeSessions(db, u.organizationId, u.id, now);
    throw lockedError(lockedUntil, now);
  };
  /** Locked (by sign-in or step-up failures) → no step-up checks either. */
  const notLocked = (row: { lockedUntil: Date | null }) => {
    if (isLocked(row, ctx.now())) throw lockedError(row.lockedUntil, ctx.now());
  };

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
    const passwordOk = await verifyPassword(u.passwordHash, password);
    // SEC-07: a locked account answers like a wrong password unless the password is right (no account probing);
    // attempts during the lock are audited but not counted (counting would let anyone extend the lock forever)
    if (isLocked(u, now)) {
      if (passwordOk && !u.disabledAt) throw lockedError(u.lockedUntil, now);
      await ctx.audit({ organizationId: u.organizationId, actorType: 'user', actorId: u.id, action: 'login.failed' });
      throw wrong();
    }
    const failed = async () => {
      await recordFailure(db, u, now);
      await ctx.audit({ organizationId: u.organizationId, actorType: 'user', actorId: u.id, action: 'login.failed' });
      return wrong();
    };
    if (!passwordOk || u.disabledAt) throw await failed();
    if (u.role !== 'admin' && (await ssoRequired(db, u.organizationId, u.id, ctx.edition().edition === 'enterprise'))) throw fail(403, 'Sign in with your company SSO', { code: 'sso_required' });
    let step: number | null = null;
    if (u.totpEnabledAt) {
      if (!code) throw fail(401, 'Enter the code from your authenticator app', { code: 'totp_required', totpRequired: true });
      const secret = await totpSecret(u);
      step = secret === null ? null : checkTotp(secret, code, now, u.totpLastStep);
      if (step === null) throw await failed();
    }
    await db.update(users).set({ failedLogins: 0, lockedUntil: null, lastLoginAt: now, ...(step !== null ? { totpLastStep: step } : {}) }).where(byId(u.organizationId, u.id));
    const value = await createSession(db, u, now, { ip: ctx.ip(c), userAgent: c.req.header('user-agent') ?? '' });
    setCookie(c, SESSION_COOKIE, value, { path: '/', secure: true, httpOnly: true, sameSite: 'Lax', maxAge: MAX_MS / 1000 });
    await ctx.audit({ organizationId: u.organizationId, actorType: 'user', actorId: u.id, action: 'login' });
    return c.json({ ok: true, setupRequired: setupRequired(u) });
  });

  app.get('/api/v1/auth/me', async (c) => {
    const u = ctx.user(c);
    // Enterprise: what the user may do in single projects / environments on top of the global role (the web's menu)
    const enterprise = ctx.edition().edition === 'enterprise';
    const grants = enterprise ? await grantsWithSlugs(ctx.db, u.organizationId, u.id) : [];
    // SSO accounts linked to this user: the 2FA dialog offers "confirm through <IdP>" (re-authentication)
    const sso = enterprise
      ? await db
          .select({ slug: ssoProviders.slug, name: ssoProviders.name })
          .from(identities)
          .innerJoin(ssoProviders, and(eq(ssoProviders.organizationId, identities.organizationId), eq(ssoProviders.id, identities.providerId)))
          .where(and(eq(identities.organizationId, u.organizationId), eq(identities.userId, u.id), eq(ssoProviders.enabled, true)))
      : [];
    // an account created through SSO has neither a known password nor 2FA: the web offers only the IdP to confirm
    const [own] = await db.select({ totpEnabledAt: users.totpEnabledAt }).from(users).where(and(eq(users.organizationId, u.organizationId), eq(users.id, u.id)));
    return c.json({
      sso,
      totp: Boolean(own?.totpEnabledAt),
      grants: grants.map(({ id: _, ...g }) => ({ ...g, permissions: ROLE_PERMISSIONS[g.role as GrantRole].filter((x) => !GLOBAL_ONLY.has(x)) })),
      user: { id: u.id, ...u.user },
      permissions: [...u.permissions].sort(),
      csrfToken: u.session.csrf,
      setupRequired: u.session.setupRequired,
      reauthValidUntil: u.session.reauthAt ? new Date(u.session.reauthAt.getTime() + 5 * 60_000) : null,
      signInMethod: u.session.method,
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
    if (!row) throw fail(404, 'User not found', { code: 'user_not_found' });
    notLocked(row);
    if (typeof b.current !== 'string' || !(await verifyPassword(row.passwordHash, b.current))) {
      await stepUpFailed(c, u, 'password.change');
      throw fail(400, 'Current password is wrong', { code: 'password_wrong' });
    }
    if (typeof b.password !== 'string' || b.password.length < MIN_PASSWORD) throw fail(400, `The new password needs at least ${MIN_PASSWORD} characters`, { code: 'password_too_short', min: MIN_PASSWORD });
    if (b.password === b.current) throw fail(400, 'The new password must differ from the current one', { code: 'password_unchanged' });
    await db.update(users).set({ passwordHash: await hashPassword(b.password), mustChangePassword: false }).where(byId(u.organizationId, u.id));
    // other sessions of this user end; this one stays
    await revokeSessions(db, u.organizationId, u.id, ctx.now(), u.session.id);
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'password.change' });
    return c.json({ ok: true });
  });

  /** Starts enrollment: a new secret, shown only now (QR + text). Not possible once TOTP is active. */
  /** SEC-25: an account waiting for a new password (admin reset) enrolls TOTP only after the password step. */
  const passwordFirst = (u: { session: { setupRequired: string[] } }) => {
    if (u.session.setupRequired.includes('password')) throw fail(403, 'Change your password first', { code: 'setup_required', setupRequired: u.session.setupRequired });
  };
  /**
   * SEC-30: enrolling TOTP outside the first-login setup adds a credential that then passes every re-authentication –
   * so it needs one itself (an SSO session confirms through the IdP). In the setup step the session is fresh anyway.
   */
  const enrolFresh = (c: Ctx, u: { session: { setupRequired: string[] } }) => {
    if (!u.session.setupRequired.includes('totp')) ctx.requireReauth(c);
  };

  app.post('/api/v1/auth/totp/setup', async (c) => {
    const u = ctx.user(c);
    passwordFirst(u);
    const [row] = await db.select().from(users).where(byId(u.organizationId, u.id));
    if (!row) throw fail(404, 'User not found', { code: 'user_not_found' });
    if (row.totpEnabledAt) throw fail(409, 'Two-factor authentication is already active (reset it first)', { code: 'totp_already_active' });
    enrolFresh(c, u);
    // one pending secret until 2FA is on: a second start (double render, two tabs) gets the same one – else the QR on
    // the page could show a secret another request has already replaced, and no code from the app would match
    const fresh = newTotpSecret();
    const [won] = await db
      .update(users)
      .set({ totpSecretSealed: await sealTotp(ctx.serverKey, u.organizationId, u.id, fresh) })
      .where(and(byId(u.organizationId, u.id), isNull(users.totpSecretSealed), isNull(users.totpEnabledAt)))
      .returning({ id: users.id });
    const [pending] = won ? [] : await db.select().from(users).where(byId(u.organizationId, u.id));
    if (pending?.totpEnabledAt) throw fail(409, 'Two-factor authentication is already active (reset it first)', { code: 'totp_already_active' });
    let secret = won ? fresh : pending ? await totpSecret(pending).catch(() => null) : null;
    if (!secret) {
      // the pending secret was sealed with another server key: never enabled, so it is simply replaced
      await db.update(users).set({ totpSecretSealed: await sealTotp(ctx.serverKey, u.organizationId, u.id, fresh) }).where(and(byId(u.organizationId, u.id), isNull(users.totpEnabledAt)));
      secret = fresh;
    }
    const uri = totpUri(secret, row.email);
    c.header('Cache-Control', 'no-store');
    return c.json({ secret, uri, qrSvg: await QRCode.toString(uri, { type: 'svg', margin: 1 }) });
  });

  app.post('/api/v1/auth/totp/enable', async (c) => {
    const u = ctx.user(c);
    passwordFirst(u);
    enrolFresh(c, u);
    const b = await body(c);
    const [row] = await db.select().from(users).where(byId(u.organizationId, u.id));
    const secret = row && !row.totpEnabledAt ? await totpSecret(row) : null;
    if (!row || secret === null) throw fail(409, 'Start the setup first', { code: 'totp_setup_not_started' });
    notLocked(row);
    const step = checkTotp(secret, String(b.code ?? ''), ctx.now(), null);
    if (step === null) {
      await stepUpFailed(c, u, 'totp.enroll');
      throw fail(400, 'The code does not match – check the time on your phone and try the next code', { code: 'totp_mismatch' });
    }
    await db.update(users).set({ totpEnabledAt: ctx.now(), totpLastStep: step }).where(byId(u.organizationId, u.id));
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'totp.enroll' });
    return c.json({ ok: true });
  });

  app.post('/api/v1/auth/reauth', async (c) => {
    const u = ctx.user(c);
    const b = await body(c);
    const [row] = await db.select().from(users).where(byId(u.organizationId, u.id));
    const secret = row?.totpEnabledAt ? await totpSecret(row) : null;
    if (!row || secret === null) throw fail(409, 'Set up two-factor authentication first', { code: 'totp_not_enabled' });
    notLocked(row);
    const now = ctx.now();
    const step = checkTotp(secret, String(b.code ?? ''), now, row.totpLastStep);
    if (step === null) {
      // valid without the replay check = already used (for login or an earlier confirmation) – not a guess, not counted
      if (checkTotp(secret, String(b.code ?? ''), now, null) !== null) throw fail(400, 'This code was already used – wait for the next one', { code: 'totp_replayed' });
      await stepUpFailed(c, u, 'reauth');
      throw fail(400, 'The code does not match', { code: 'totp_mismatch' });
    }
    await db.update(users).set({ totpLastStep: step, failedLogins: 0 }).where(byId(u.organizationId, u.id));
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
    const done = UUID.test(id) ? await db.update(sessions).set({ revokedAt: ctx.now() }).where(and(own(u), eq(sessions.id, id))).returning({ id: sessions.id }) : [];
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
    // F2: from an SSO session the reset would remove the very identity this session signed in with (no re-enrolment
    // possible, provider clean-up would miss the session) – reset from a password session instead
    if (u.session.method === 'sso') throw fail(409, 'Sign in with your password to reset two-factor authentication', { code: 'sso_session_reset' });
    // SEC-35: the reset also removes the SSO link – with "SSO only" a non-admin could never sign in again
    if (row.role !== 'admin' && (await ssoRequired(db, u.organizationId, u.id, ctx.edition().edition === 'enterprise'))) {
      throw fail(409, 'With SSO only, a reset would lock your account out – ask an admin', { code: 'sso_enforced_reset' });
    }
    ctx.requireReauth(c);
    notLocked(row);
    if (typeof b.password !== 'string' || !(await verifyPassword(row.passwordHash, b.password))) {
      await stepUpFailed(c, u, 'totp.reset');
      throw fail(400, 'Current password is wrong', { code: 'password_wrong' });
    }
    await db.update(users).set({ totpSecret: null, totpSecretSealed: null, totpEnabledAt: null, totpLastStep: null }).where(byId(u.organizationId, u.id));
    const now = ctx.now();
    for (const id of await removePasskeys(db, u.organizationId, u.id)) await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'passkey.remove', targetId: id });
    await revokeSessions(db, u.organizationId, u.id, now, u.session.id);
    await db.update(sessions).set({ reauthAt: null }).where(and(eq(sessions.organizationId, u.organizationId), eq(sessions.id, u.session.id)));
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'totp.reset' });
    return c.json({ ok: true, setupRequired: setupRequired({ ...row, totpEnabledAt: null }) });
  });
}
