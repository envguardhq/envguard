/**
 * Local accounts (docs/ANALYSIS.md → Prihlásenie do administrácie): argon2id passwords, TOTP 2FA required for everyone,
 * server-side sessions in the __Host-eg_session cookie (HttpOnly, Secure, SameSite=Lax), CSRF token for changes,
 * idle timeout 1 h, absolute 12 h, re-authentication (TOTP) for sensitive actions.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { hash as argonHash, verify as argonVerify } from '@node-rs/argon2';
import { and, eq, isNotNull, isNull, ne, sql } from 'drizzle-orm';
import { Secret, TOTP } from 'otpauth';
import type { Db } from './db/client.js';
import { identities, organizations, passkeys, roleGrants, sessions, users, type Role, type Scope, type SignInMethod } from './db/schema.js';
import { fail } from './http.js';
import { open, ready, seal } from './vault/crypto.js';

export const SESSION_COOKIE = '__Host-eg_session';
export const IDLE_MS = 60 * 60 * 1000;
export const MAX_MS = 12 * 60 * 60 * 1000;
export const REAUTH_MS = 5 * 60 * 1000;
export const MAX_FAILED = 5;
export const LOCK_MS = 15 * 60 * 1000;
export const MIN_PASSWORD = 12;

/** What a role may do. Token scopes are a subset of the same names. */
const VIEWER = ['manifest:read', 'env:read'];
const OPERATOR = [...VIEWER, 'env:report', 'vault:read', 'send'];
const MAINTAINER = [...OPERATOR, 'manifest:publish', 'audit:read', 'vault:write', 'vault:reveal', 'tokens:manage', 'project:create'];
const ADMIN = [...MAINTAINER, 'users:manage', 'system:manage'];
export const ROLE_PERMISSIONS: Record<Role, readonly string[]> = { viewer: VIEWER, operator: OPERATOR, maintainer: MAINTAINER, admin: ADMIN, none: [] };

export type Permission = Scope | 'send' | 'vault:write' | 'vault:reveal' | 'tokens:manage' | 'project:create' | 'users:manage' | 'system:manage';

export interface Principal {
  kind: 'user' | 'token';
  organizationId: string;
  /** user id or token id */
  id: string;
  permissions: ReadonlySet<string>;
  projectId: string | null;
  env: string | null;
  session?: { id: string; csrf: string; reauthAt: Date | null; setupRequired: string[]; method: SignInMethod; identityId: string | null };
  user?: { email: string; name: string; role: Role };
  /** A personal token (egp_): the active user it acts for (Send is gated by this user's role, not by token scopes). */
  tokenUser?: { id: string; role: Role };
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
export const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

// --- passwords -------------------------------------------------------------------------------------------------
export const hashPassword = (password: string) => argonHash(password);
export const verifyPassword = (hash: string, password: string) => argonVerify(hash, password).catch(() => false);
/** Same work as a real check, so an unknown e-mail takes as long as a wrong password. */
let dummy: Promise<string> | undefined;
export const burnPasswordCheck = async (password: string) => verifyPassword(await (dummy ??= argonHash(randomBytes(16).toString('hex'))), password);
/** One-time password for a new account: shown once, must be changed at the first login. */
export const temporaryPassword = () => randomBytes(15).toString('base64url');

// --- TOTP ------------------------------------------------------------------------------------------------------
export const newTotpSecret = () => new Secret({ size: 20 }).base32;
export function totpUri(secret: string, email: string): string {
  return new TOTP({ issuer: 'EnvGuard', label: email, secret: Secret.fromBase32(secret) }).toString();
}
/** The accepted time step, or null. ±1 step of clock drift; a step at or before `lastStep` is a replay. */
export function checkTotp(secret: string, code: string, now: Date, lastStep: number | null): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const totp = new TOTP({ secret: Secret.fromBase32(secret) });
  const delta = totp.validate({ token: code, timestamp: now.getTime(), window: 1 });
  if (delta === null) return null;
  const step = Math.floor(now.getTime() / 30_000) + delta;
  return lastStep !== null && step <= lastStep ? null : step;
}

// --- sessions --------------------------------------------------------------------------------------------------
export async function createSession(db: Db, user: { organizationId: string; id: string }, now: Date, meta: { ip?: string | null; userAgent?: string; method?: SignInMethod; identityId?: string; idTokenSealed?: string | undefined }) {
  const value = randomBytes(32).toString('base64url');
  const csrf = randomBytes(24).toString('base64url');
  await db.insert(sessions).values({
    organizationId: user.organizationId,
    userId: user.id,
    tokenHash: sha256(value),
    csrfToken: csrf,
    lastSeenAt: now,
    expiresAt: new Date(now.getTime() + MAX_MS),
    ip: meta.ip ?? null,
    userAgent: meta.userAgent?.slice(0, 300) ?? null,
    method: meta.method ?? 'password',
    identityId: meta.identityId ?? null,
    idTokenSealed: meta.idTokenSealed ?? null,
  });
  return value;
}

export function setupRequired(u: { mustChangePassword: boolean; totpEnabledAt: Date | null }): string[] {
  return [...(u.mustChangePassword ? ['password'] : []), ...(u.totpEnabledAt ? [] : ['totp'])];
}

/** Cookie value → principal, or null (unknown, revoked, idle, expired, user disabled). Touches last_seen_at. */
export async function sessionPrincipal(db: Db, value: string | undefined, now: Date): Promise<Principal | null> {
  if (!value || !/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
  const [row] = await db
    .select({ s: sessions, u: users })
    .from(sessions)
    .innerJoin(users, and(eq(users.organizationId, sessions.organizationId), eq(users.id, sessions.userId)))
    .where(and(eq(sessions.tokenHash, sha256(value)), isNull(sessions.revokedAt)))
    .limit(1);
  if (!row || row.u.disabledAt) return null;
  if (row.s.expiresAt <= now || now.getTime() - row.s.lastSeenAt.getTime() > IDLE_MS) return null;
  if (now.getTime() - row.s.lastSeenAt.getTime() > 60_000) {
    await db.update(sessions).set({ lastSeenAt: now }).where(and(eq(sessions.organizationId, row.s.organizationId), eq(sessions.id, row.s.id)));
  }
  const role = row.u.role as Role;
  return {
    kind: 'user',
    organizationId: row.u.organizationId,
    id: row.u.id,
    permissions: new Set(ROLE_PERMISSIONS[role]),
    projectId: null,
    env: null,
    // an SSO session: the IdP did the MFA, and the account may have no usable password – no local setup steps
    session: { id: row.s.id, csrf: row.s.csrfToken, reauthAt: row.s.reauthAt, setupRequired: row.s.method === 'sso' ? [] : setupRequired(row.u), method: row.s.method as SignInMethod, identityId: row.s.identityId },
    user: { email: row.u.email, name: row.u.name, role },
  };
}

/**
 * One failed sign-in or step-up (SEC-02/03): a single atomic UPDATE, so concurrent attempts each count. The 5th locks
 * the account for LOCK_MS and restarts the counter; a lock is never cleared here (a late parallel attempt must not undo
 * it). Returns the lock end when the account is locked now, else null. Callers skip this while the account is already locked.
 */
export async function recordFailure(db: Db, user: { organizationId: string; id: string }, now: Date): Promise<Date | null> {
  const next = sql`${users.failedLogins} + 1`;
  const [row] = await db
    .update(users)
    .set({
      failedLogins: sql`case when ${next} >= ${MAX_FAILED} then 0 else ${next} end`,
      lockedUntil: sql`case when ${next} >= ${MAX_FAILED} then ${new Date(now.getTime() + LOCK_MS).toISOString()}::timestamptz else ${users.lockedUntil} end`,
    })
    .where(and(eq(users.organizationId, user.organizationId), eq(users.id, user.id)))
    .returning({ lockedUntil: users.lockedUntil });
  return row?.lockedUntil && row.lockedUntil > now ? row.lockedUntil : null;
}

export const isLocked = (u: { lockedUntil: Date | null }, now: Date) => !!u.lockedUntil && u.lockedUntil > now;
export function lockedError(lockedUntil: Date | null, now: Date) {
  const minutes = Math.max(1, Math.ceil(((lockedUntil?.getTime() ?? now.getTime()) - now.getTime()) / 60_000));
  return fail(429, `Too many failed attempts – try again in ${minutes} min`, { code: 'login_locked', retryAfterMinutes: minutes });
}

/** Deletes all passkeys of a user (SEC-25: a password/2FA reset must also remove a passkey an attacker added). Returns their ids. */
/**
 * A password or 2FA reset (SEC-25) wipes every other way in: passkeys and – Enterprise – linked SSO accounts (an IdP
 * account linked by whoever held the session must not survive the reset). Returns the removed passkey ids.
 */
export async function removePasskeys(db: Db, organizationId: string, userId: string): Promise<string[]> {
  await db.delete(identities).where(and(eq(identities.organizationId, organizationId), eq(identities.userId, userId)));
  const rows = await db.delete(passkeys).where(and(eq(passkeys.organizationId, organizationId), eq(passkeys.userId, userId))).returning({ id: passkeys.id });
  return rows.map((r) => r.id);
}

/** Ends all sessions of a user, except `keep` (the session that made the change). */
export async function revokeSessions(db: Db, organizationId: string, userId: string, now: Date, keep?: string) {
  await db
    .update(sessions)
    .set({ revokedAt: now })
    .where(and(eq(sessions.organizationId, organizationId), eq(sessions.userId, userId), isNull(sessions.revokedAt), ...(keep ? [ne(sessions.id, keep)] : [])));
}

/** TOTP secrets at rest (QA-19): XChaCha20-Poly1305 with the server key, bound to the user row ("<nonce>.<ciphertext>"). */
const totpAad = (organizationId: string, userId: string) => `envguard:v1:totp:${organizationId}:${userId}`;

export async function sealTotp(key: Uint8Array, organizationId: string, userId: string, secret: string): Promise<string> {
  await ready;
  const s = seal(key, secret, totpAad(organizationId, userId));
  return `${s.nonce}.${s.ciphertext}`;
}

/** Throws when the server key or the row does not match. */
export async function openTotp(key: Uint8Array, organizationId: string, userId: string, sealed: string): Promise<string> {
  await ready;
  const [nonce = '', ciphertext = ''] = sealed.split('.');
  return new TextDecoder().decode(open(key, { nonce, ciphertext }, totpAad(organizationId, userId)));
}

/** Server start: encrypts plaintext TOTP secrets left from before QA-19 and clears them. Returns how many. */
export async function sealPlainTotpSecrets(db: Db, key: Uint8Array): Promise<number> {
  return db.transaction(async (tx) => {
    const rows = await tx.select({ organizationId: users.organizationId, id: users.id, secret: users.totpSecret }).from(users).where(isNotNull(users.totpSecret)).for('update');
    for (const r of rows) {
      await tx.update(users).set({ totpSecretSealed: await sealTotp(key, r.organizationId, r.id, r.secret as string), totpSecret: null }).where(and(eq(users.organizationId, r.organizationId), eq(users.id, r.id)));
    }
    return rows.length;
  });
}

/**
 * Enterprise "SSO only": a password or passkey sign-in is refused for everyone but admins (break-glass). Ask only after
 * the credentials were right, so the answer tells nothing to someone guessing. Community never enforces.
 */
export async function ssoEnforced(db: Db, organizationId: string, enterprise: boolean): Promise<boolean> {
  if (!enterprise) return false;
  const [o] = await db.select({ at: organizations.ssoEnforcedAt }).from(organizations).where(eq(organizations.id, organizationId));
  return Boolean(o?.at);
}

/**
 * Must this user sign in through SSO? "SSO only" for the organization, or – Enterprise – an SSO grant: those are synced
 * at every SSO sign-in, so a password or passkey would keep access the IdP groups no longer give. Callers exempt admins.
 */
export async function ssoRequired(db: Db, organizationId: string, userId: string, enterprise: boolean): Promise<boolean> {
  if (await ssoEnforced(db, organizationId, enterprise)) return true;
  if (!enterprise) return false;
  const [g] = await db.select({ id: roleGrants.id }).from(roleGrants).where(and(eq(roleGrants.organizationId, organizationId), eq(roleGrants.userId, userId), eq(roleGrants.source, 'sso'))).limit(1);
  return Boolean(g);
}
