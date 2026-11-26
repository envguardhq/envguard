/**
 * Local accounts (docs/ANALYSIS.md → Prihlásenie do administrácie): argon2id passwords, TOTP 2FA required for everyone,
 * server-side sessions in the __Host-eg_session cookie (HttpOnly, Secure, SameSite=Lax), CSRF token for changes,
 * idle timeout 1 h, absolute 12 h, re-authentication (TOTP) for sensitive actions.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { hash as argonHash, verify as argonVerify } from '@node-rs/argon2';
import { and, eq, isNull, ne } from 'drizzle-orm';
import { Secret, TOTP } from 'otpauth';
import type { Db } from './db/client.js';
import { sessions, users, type Role, type Scope } from './db/schema.js';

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
export const ROLE_PERMISSIONS: Record<Role, readonly string[]> = { viewer: VIEWER, operator: OPERATOR, maintainer: MAINTAINER, admin: ADMIN };

export type Permission = Scope | 'send' | 'vault:write' | 'vault:reveal' | 'tokens:manage' | 'project:create' | 'users:manage' | 'system:manage';

export interface Principal {
  kind: 'user' | 'token';
  organizationId: string;
  /** user id or token id */
  id: string;
  permissions: ReadonlySet<string>;
  projectId: string | null;
  env: string | null;
  session?: { id: string; csrf: string; reauthAt: Date | null; setupRequired: string[] };
  user?: { email: string; name: string; role: Role };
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
export async function createSession(db: Db, user: { organizationId: string; id: string }, now: Date, meta: { ip?: string; userAgent?: string }) {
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
    session: { id: row.s.id, csrf: row.s.csrfToken, reauthAt: row.s.reauthAt, setupRequired: setupRequired(row.u) },
    user: { email: row.u.email, name: row.u.name, role },
  };
}

/** Ends all sessions of a user, except `keep` (the session that made the change). */
export async function revokeSessions(db: Db, organizationId: string, userId: string, now: Date, keep?: string) {
  await db
    .update(sessions)
    .set({ revokedAt: now })
    .where(and(eq(sessions.organizationId, organizationId), eq(sessions.userId, userId), isNull(sessions.revokedAt), ...(keep ? [ne(sessions.id, keep)] : [])));
}
