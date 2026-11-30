/**
 * `envguard login --device` (docs/ANALYSIS.md → Príkaz login; Enterprise): the CLI gets a short user code, the user
 * signs in to the web (password + 2FA or company SSO), checks the device and confirms with a fresh 2FA/SSO step; the
 * CLI then picks up an ordinary personal token (egp_…) with at most the user's global role. Like RFC 8628, own API.
 */
import { createHash, randomBytes, randomInt } from 'node:crypto';
import type { Hono } from 'hono';
import { SCOPES, createToken, fail, type AppCtx, type Ctx, type Env, type Scope } from '@envguardhq/server';
import { requireEnterprise } from './guard.js';

export const DEVICE_PUBLIC = /^\/api\/v1\/auth\/device(\/token)?$/;
/** Starting counts as a sign-in attempt (rate limit per IP); polling does not. */
export const DEVICE_SIGN_IN = /^\/api\/v1\/auth\/device$/;
const LIFETIME_MS = 10 * 60_000;
const TOKEN_DAYS = 90;
/** No vowels, no look-alikes: 20^8 ≈ 2.6·10^10 codes, valid 10 minutes, wrong guesses limited per user. */
const ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ';
const MAX_PENDING = 1000;
/** Per client IP – a few addresses must not fill the global table and block device sign-in for everyone. */
const MAX_PENDING_PER_IP = 20;
const MAX_WRONG = 10;
/** Personal tokens never get vault:read (it needs one environment – a deploy token). */
const PAT_SCOPES = SCOPES.filter((s) => s !== 'vault:read');

interface Pending {
  userCode: string;
  name: string;
  ip: string | null;
  createdAt: number;
  expiresAt: number;
  nextPoll: number;
  status: 'pending' | 'approved' | 'denied';
  token?: string;
}

export interface DeviceOptions {
  /** Seconds between polls (RFC 8628 default 5); tests use 0. */
  interval?: number;
}

const hash = (deviceCode: string) => createHash('sha256').update(deviceCode).digest('hex');
const userCode = () => Array.from({ length: 8 }, (_, i) => (i === 4 ? '-' : '') + ALPHABET[randomInt(ALPHABET.length)]).join('');
const normal = (v: unknown) => (typeof v === 'string' ? v.toUpperCase().replace(/[^A-Z]/g, '') : '');

export function deviceRoutes(app: Hono<Env>, ctx: AppCtx, opts: DeviceOptions = {}) {
  const interval = opts.interval ?? 5;
  // ponytail: in memory – one server process; move to a table (organization_id after approval) with HA (F4c)
  const pending = new Map<string, Pending>(); // key: SHA-256 of the device code (the code itself is never kept)
  const wrong = new Map<string, { n: number; until: number }>(); // user id → wrong codes in the last 10 minutes
  const sweep = (now: number) => {
    for (const [k, p] of pending) if (p.expiresAt <= now) pending.delete(k);
  };
  const byUserCode = (code: string) => [...pending.values()].find((p) => p.status === 'pending' && p.userCode.replace('-', '') === code);

  app.post('/api/v1/auth/device', async (c) => {
    requireEnterprise(ctx);
    const now = ctx.now().getTime();
    sweep(now);
    const ip = ctx.ip(c);
    if (pending.size >= MAX_PENDING || [...pending.values()].filter((p) => p.ip === ip).length >= MAX_PENDING_PER_IP) {
      throw fail(429, 'Too many device sign-ins in progress – try again in a few minutes', { code: 'rate_limited' });
    }
    const b = (await c.req.json().catch(() => ({}))) as { name?: unknown };
    const name = typeof b.name === 'string' ? b.name.replace(/[^\w .@-]/g, '').slice(0, 60) || 'CLI' : 'CLI';
    const deviceCode = randomBytes(32).toString('base64url');
    const p: Pending = { userCode: userCode(), name, ip, createdAt: now, expiresAt: now + LIFETIME_MS, nextPoll: now, status: 'pending' };
    pending.set(hash(deviceCode), p);
    const base = (ctx.publicUrl ?? new URL(c.req.url).origin).replace(/\/+$/, '');
    return c.json({ deviceCode, userCode: p.userCode, verificationUri: `${base}/device`, expiresIn: LIFETIME_MS / 1000, interval });
  });

  /** The CLI polls; the token is handed out once, then the request is gone. */
  app.post('/api/v1/auth/device/token', async (c) => {
    const b = (await c.req.json().catch(() => ({}))) as { deviceCode?: unknown };
    const key = typeof b.deviceCode === 'string' ? hash(b.deviceCode) : '';
    const p = pending.get(key);
    const now = ctx.now().getTime();
    if (!p || p.expiresAt <= now) {
      pending.delete(key);
      throw fail(400, 'The device code expired – run envguard login --device again', { code: 'expired_token' });
    }
    if (p.status === 'denied') {
      pending.delete(key);
      throw fail(400, 'The sign-in was denied in the web', { code: 'access_denied' });
    }
    if (p.status === 'approved' && p.token) {
      pending.delete(key);
      return c.json({ token: p.token, expiresInDays: TOKEN_DAYS });
    }
    if (now < p.nextPoll) {
      p.nextPoll = now + (interval + 5) * 1000;
      throw fail(400, 'Polling too fast', { code: 'slow_down' });
    }
    p.nextPoll = now + interval * 1000;
    throw fail(400, 'Waiting for the user to confirm in the web', { code: 'authorization_pending' });
  });

  /**
   * The signed-in user with a finished account setup (a temporary password must not mint a token) and a limited
   * number of wrong codes – in lookup, approve and deny alike (none of them is a free guessing oracle).
   */
  const signedIn = (c: Ctx) => {
    const u = ctx.user(c);
    requireEnterprise(ctx);
    if (u.session.setupRequired.length) throw fail(403, 'Finish setting up your account first', { code: 'setup_required', setupRequired: u.session.setupRequired });
    const now = ctx.now().getTime();
    sweep(now);
    const w = wrong.get(u.id);
    if (w && w.until > now && w.n >= MAX_WRONG) throw fail(429, 'Too many wrong codes – wait a few minutes', { code: 'rate_limited' });
    return u;
  };
  const findOrCount = (u: { id: string }, code: unknown) => {
    const p = byUserCode(normal(code));
    if (p && p.expiresAt > ctx.now().getTime()) return p;
    const now = ctx.now().getTime();
    const w = wrong.get(u.id);
    wrong.set(u.id, w && w.until > now ? { n: w.n + 1, until: w.until } : { n: 1, until: now + LIFETIME_MS });
    throw fail(404, 'No device is waiting for this code (or it expired)', { code: 'device_code_unknown' });
  };

  /** The signed-in user checks which device asks before confirming it. */
  app.post('/api/v1/auth/device/lookup', async (c) => {
    const u = signedIn(c);
    const b = (await c.req.json().catch(() => ({}))) as { userCode?: unknown };
    const p = findOrCount(u, b.userCode);
    return c.json({ name: p.name, ip: p.ip, createdAt: new Date(p.createdAt), expiresAt: new Date(p.expiresAt) });
  });

  /** Confirm (a fresh 2FA/SSO step) → a personal token for the device; or deny. */
  app.post('/api/v1/auth/device/:decision{approve|deny}', async (c) => {
    const u = signedIn(c);
    const approve = c.req.param('decision') === 'approve';
    if (approve) ctx.requireReauth(c);
    const b = (await c.req.json().catch(() => ({}))) as { userCode?: unknown };
    const p = findOrCount(u, b.userCode);
    if (!approve) {
      p.status = 'denied';
      return c.json({ denied: true });
    }
    if (u.user.role === 'none') throw fail(403, 'Your role gives no access from the CLI – use the web', { code: 'cli_role_none' });
    const scopes = PAT_SCOPES.filter((s) => u.permissions.has(s)) as Scope[];
    if (!scopes.length) throw fail(403, 'Your role allows no token', { code: 'forbidden_permission', permission: 'manifest:read' });
    p.status = 'approved'; // claimed before the await: a parallel approve or deny finds it decided
    const t = await createToken(ctx.db, { organizationId: u.organizationId, type: 'pat', name: `device ${p.name}`.slice(0, 80), scopes, expiresAt: new Date(ctx.now().getTime() + TOKEN_DAYS * 86_400_000), createdByUserId: u.id });
    p.status = 'approved';
    p.token = t.token;
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'token.create', targetId: t.id, key: 'device', host: p.ip });
    return c.json({ approved: true, name: p.name, scopes });
  });
}
