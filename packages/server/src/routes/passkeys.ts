/**
 * Passkeys (WebAuthn, @simplewebauthn/server). Registration needs a fresh 2FA confirmation; a passkey then signs in
 * (user verification required, so it counts as both factors) and confirms sensitive actions instead of a TOTP code.
 * RP ID = the host name the browser uses (ENVGUARD_PUBLIC_URL overrides it behind a proxy).
 */
import { randomBytes } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { setCookie } from 'hono/cookie';
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { MAX_MS, SESSION_COOKIE, createSession, isLocked, lockedError, recordFailure, setupRequired, ssoRequired } from '../auth.js';
import { passkeys, sessions, users } from '../db/schema.js';
import { UUID, fail, type AppCtx, type Ctx, type Env } from '../http.js';

interface Challenge {
  challenge: string;
  kind: 'register' | 'login' | 'reauth';
  organizationId?: string;
  userId?: string;
  expires: number;
}
const TTL_MS = 5 * 60_000;
/** SEC-04: sign-in options are public – the store of pending challenges must not grow without bound (~1.5 KB each). */
export const MAX_CHALLENGES = 10_000;

export function passkeyRoutes(app: Hono<Env>, ctx: AppCtx, publicUrl?: string) {
  const { db } = ctx;
  // ponytail: challenges in this process (5 min) – with several instances use sticky sessions or move them to PostgreSQL
  const challenges = new Map<string, Challenge>();
  const remember = (c: Omit<Challenge, 'expires'>) => {
    const now = ctx.now().getTime();
    for (const [k, v] of challenges) if (v.expires < now) challenges.delete(k);
    if (challenges.size >= MAX_CHALLENGES) throw fail(429, 'Too many pending passkey requests – try again in a few minutes', { code: 'rate_limited' });
    const id = randomBytes(18).toString('base64url');
    challenges.set(id, { ...c, expires: now + TTL_MS });
    return id;
  };
  const take = (id: unknown, kind: Challenge['kind']) => {
    const ch = typeof id === 'string' ? challenges.get(id) : undefined;
    if (typeof id === 'string') challenges.delete(id);
    if (!ch || ch.kind !== kind || ch.expires < ctx.now().getTime()) throw fail(400, 'The passkey request expired – try again', { code: 'passkey_expired' });
    return ch;
  };
  const rp = (c: Ctx) => {
    const url = new URL(publicUrl ?? `${c.req.header('x-forwarded-proto') ?? new URL(c.req.url).protocol.replace(':', '')}://${c.req.header('host') ?? new URL(c.req.url).host}`);
    return { rpID: url.hostname, origin: url.origin };
  };
  const body = async (c: Ctx) => {
    const b = (await c.req.json().catch(() => undefined)) as Record<string, unknown> | undefined;
    if (!b || typeof b !== 'object') throw fail(400, 'Body must be a JSON object', { code: 'body_invalid' });
    return b;
  };
  const credentialsOf = (organizationId: string, userId: string) => db.select().from(passkeys).where(and(eq(passkeys.organizationId, organizationId), eq(passkeys.userId, userId)));

  /** Verifies an assertion for one of the user's passkeys and bumps its counter. */
  async function assert(c: Ctx, ch: Challenge, response: AuthenticationResponseJSON, organizationId: string, userId: string): Promise<boolean> {
    const [cred] = await db.select().from(passkeys).where(and(eq(passkeys.organizationId, organizationId), eq(passkeys.userId, userId), eq(passkeys.credentialId, String(response?.id ?? ''))));
    if (!cred) return false;
    const { rpID, origin } = rp(c);
    const r = await verifyAuthenticationResponse({
      response,
      expectedChallenge: ch.challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: true,
      credential: { id: cred.credentialId, publicKey: Buffer.from(cred.publicKey, 'base64url'), counter: cred.counter, ...(cred.transports ? { transports: cred.transports as never } : {}) },
    }).catch(() => ({ verified: false as const, authenticationInfo: undefined }));
    if (!r.verified) return false;
    await db.update(passkeys).set({ counter: r.authenticationInfo.newCounter, lastUsedAt: ctx.now() }).where(and(eq(passkeys.organizationId, organizationId), eq(passkeys.id, cred.id)));
    return true;
  }

  // --- registration (signed in, after a fresh 2FA confirmation) ------------------------------------------------------
  app.post('/api/v1/auth/passkey/register/options', async (c) => {
    const u = ctx.user(c);
    if (u.session.setupRequired.length) throw fail(403, 'Finish setting up your account first', { code: 'setup_required' });
    ctx.requireReauth(c);
    const existing = await credentialsOf(u.organizationId, u.id);
    const options = await generateRegistrationOptions({
      rpName: 'EnvGuard',
      rpID: rp(c).rpID,
      userName: u.user.email,
      userDisplayName: u.user.name,
      userID: new TextEncoder().encode(u.id),
      attestationType: 'none',
      excludeCredentials: existing.map((x) => ({ id: x.credentialId })),
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
    });
    return c.json({ challengeId: remember({ challenge: options.challenge, kind: 'register', organizationId: u.organizationId, userId: u.id }), options });
  });

  app.post('/api/v1/auth/passkey/register/verify', async (c) => {
    const u = ctx.user(c);
    const b = await body(c);
    const ch = take(b.challengeId, 'register');
    if (ch.userId !== u.id) throw fail(400, 'The passkey request belongs to another session', { code: 'passkey_wrong_session' });
    const { rpID, origin } = rp(c);
    const r = await verifyRegistrationResponse({ response: b.response as RegistrationResponseJSON, expectedChallenge: ch.challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true }).catch((e: Error) => {
      throw fail(400, `The passkey was not accepted: ${e.message}`, { code: 'passkey_rejected' });
    });
    if (!r.verified) throw fail(400, 'The passkey was not accepted', { code: 'passkey_rejected' });
    const cred = r.registrationInfo.credential;
    const name = typeof b.name === 'string' && b.name.trim() ? b.name.trim().slice(0, 60) : 'Passkey';
    const [row] = await db
      .insert(passkeys)
      .values({ organizationId: u.organizationId, userId: u.id, credentialId: cred.id, publicKey: Buffer.from(cred.publicKey).toString('base64url'), counter: cred.counter, transports: cred.transports ?? null, name })
      .returning({ id: passkeys.id });
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'passkey.add', targetId: row?.id ?? null });
    return c.json({ id: row?.id, name }, 201);
  });

  app.get('/api/v1/auth/passkeys', async (c) => {
    const u = ctx.user(c);
    const rows = await credentialsOf(u.organizationId, u.id);
    return c.json({ passkeys: rows.map((x) => ({ id: x.id, name: x.name, createdAt: x.createdAt, lastUsedAt: x.lastUsedAt })) });
  });

  app.delete('/api/v1/auth/passkeys/:id', async (c) => {
    const u = ctx.user(c);
    ctx.requireReauth(c);
    const id = c.req.param('id');
    const [row] = UUID.test(id)
      ? await db.delete(passkeys).where(and(eq(passkeys.organizationId, u.organizationId), eq(passkeys.userId, u.id), eq(passkeys.id, id))).returning({ id: passkeys.id })
      : [];
    if (!row) throw fail(404, 'Passkey not found', { code: 'passkey_not_found' });
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'passkey.remove', targetId: row.id });
    return c.json({ removed: true });
  });

  // --- sign-in (public) ----------------------------------------------------------------------------------------------
  app.post('/api/v1/auth/passkey/login/options', async (c) => {
    const b = await body(c);
    const email = typeof b.email === 'string' ? b.email.trim().toLowerCase() : '';
    const [u] = email ? await db.select({ id: users.id, organizationId: users.organizationId }).from(users).where(eq(users.email, email)).limit(1) : [];
    const creds = u ? await credentialsOf(u.organizationId, u.id) : [];
    // an unknown e-mail gets the same answer shape (no credentials listed) – nothing to learn from it
    const options = await generateAuthenticationOptions({ rpID: rp(c).rpID, userVerification: 'required', allowCredentials: creds.map((x) => ({ id: x.credentialId })) });
    return c.json({ challengeId: remember({ challenge: options.challenge, kind: 'login', ...(u ? { organizationId: u.organizationId, userId: u.id } : {}) }), options });
  });

  app.post('/api/v1/auth/passkey/login/verify', async (c) => {
    const b = await body(c);
    const ch = take(b.challengeId, 'login');
    const now = ctx.now();
    const wrong = () => fail(401, 'The passkey was not accepted', { code: 'passkey_rejected' });
    if (!ch.userId || !ch.organizationId) throw wrong();
    const [u] = await db.select().from(users).where(and(eq(users.organizationId, ch.organizationId), eq(users.id, ch.userId)));
    if (!u || u.disabledAt) throw wrong();
    // ponytail: passkey sign-in keeps 429 for a locked account and lists the user's credentials in the options (SEC-07, accepted)
    if (isLocked(u, now)) throw lockedError(u.lockedUntil, now);
    if (!(await assert(c, ch, b.response as AuthenticationResponseJSON, u.organizationId, u.id))) {
      await recordFailure(db, u, now);
      await ctx.audit({ organizationId: u.organizationId, actorType: 'user', actorId: u.id, action: 'login.failed' });
      throw wrong();
    }
    await db.update(users).set({ failedLogins: 0, lockedUntil: null, lastLoginAt: now }).where(and(eq(users.organizationId, u.organizationId), eq(users.id, u.id)));
    if (u.role !== 'admin' && (await ssoRequired(db, u.organizationId, u.id, ctx.edition().edition === 'enterprise'))) throw fail(403, 'Sign in with your company SSO', { code: 'sso_required' });
    const value = await createSession(db, u, now, { ip: ctx.ip(c), userAgent: c.req.header('user-agent') ?? '', method: 'passkey' });
    setCookie(c, SESSION_COOKIE, value, { path: '/', secure: true, httpOnly: true, sameSite: 'Lax', maxAge: MAX_MS / 1000 });
    await ctx.audit({ organizationId: u.organizationId, actorType: 'user', actorId: u.id, action: 'login', host: 'passkey' });
    return c.json({ ok: true, setupRequired: setupRequired(u) });
  });

  // --- re-authentication with a passkey instead of a TOTP code ------------------------------------------------------
  app.post('/api/v1/auth/reauth/passkey/options', async (c) => {
    const u = ctx.user(c);
    const creds = await credentialsOf(u.organizationId, u.id);
    if (!creds.length) throw fail(409, 'No passkey registered', { code: 'passkey_none' });
    const options = await generateAuthenticationOptions({ rpID: rp(c).rpID, userVerification: 'required', allowCredentials: creds.map((x) => ({ id: x.credentialId })) });
    return c.json({ challengeId: remember({ challenge: options.challenge, kind: 'reauth', organizationId: u.organizationId, userId: u.id }), options });
  });

  app.post('/api/v1/auth/reauth/passkey/verify', async (c) => {
    const u = ctx.user(c);
    const b = await body(c);
    const ch = take(b.challengeId, 'reauth');
    if (ch.userId !== u.id || !(await assert(c, ch, b.response as AuthenticationResponseJSON, u.organizationId, u.id))) throw fail(400, 'The passkey was not accepted', { code: 'passkey_rejected' });
    await db.update(sessions).set({ reauthAt: ctx.now() }).where(and(eq(sessions.organizationId, u.organizationId), eq(sessions.id, u.session.id)));
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'reauth', host: 'passkey' });
    return c.json({ ok: true });
  });
}
