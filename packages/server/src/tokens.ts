/**
 * API tokens (docs/ANALYSIS.md → Bezpečnosť → Tokeny): egp_ personal, egd_ deploy (bound to a project, optionally an env).
 * The token is 256 random bits, shown once; the server keeps only SHA-256 of it. A plain hash is enough here because the
 * input is high-entropy – the HMAC rule in CLAUDE.md is about fingerprints of (possibly weak) secret values.
 */
import { createHash, randomBytes } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { ROLE_PERMISSIONS } from './auth.js';
import type { Db } from './db/client.js';
import { tokens, users, type Role, type Scope } from './db/schema.js';

export type TokenType = 'pat' | 'deploy';
const PREFIX: Record<TokenType, string> = { pat: 'egp_', deploy: 'egd_' };
const FORMAT = /^eg([pd])_[A-Za-z0-9_-]{43}$/;

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export interface AuthToken {
  id: string;
  organizationId: string;
  type: TokenType;
  scopes: Scope[];
  projectId: string | null;
  env: string | null;
  /** pat only: the user it acts for. */
  user: { id: string; role: Role } | null;
}

export async function createToken(
  db: Db,
  input: { organizationId: string; type: TokenType; name: string; scopes: Scope[]; projectId?: string; env?: string; expiresAt?: Date; createdByUserId?: string },
): Promise<{ id: string; token: string }> {
  if (input.type === 'deploy' && (!input.projectId || !input.expiresAt)) throw new Error('A deploy token needs a project and an expiry');
  if (!input.scopes.length) throw new Error('A token needs at least one scope');
  const token = PREFIX[input.type] + randomBytes(32).toString('base64url');
  const [row] = await db
    .insert(tokens)
    .values({
      organizationId: input.organizationId,
      type: input.type,
      name: input.name,
      tokenHash: hashToken(token),
      scopes: input.scopes,
      projectId: input.projectId ?? null,
      env: input.env ?? null,
      expiresAt: input.expiresAt ?? null,
      createdByUserId: input.createdByUserId ?? null,
    })
    .returning({ id: tokens.id });
  return { id: (row as { id: string }).id, token };
}

/**
 * `Authorization: Bearer egd_…` → the token, or null (malformed, unknown, revoked, expired).
 * A personal token (egp_) acts for its creator (SEC-01): null when that user is disabled or unknown, and its scopes are
 * cut to what the user's current role allows. Deploy tokens are not bound to a person.
 */
export async function authenticate(db: Db, header: string | undefined, now: Date): Promise<AuthToken | null> {
  const token = /^Bearer (\S+)$/.exec(header ?? '')?.[1];
  const m = token ? FORMAT.exec(token) : null;
  if (!token || !m) return null;
  const [row] = await db
    .select({ t: tokens, userId: users.id, role: users.role, disabledAt: users.disabledAt })
    .from(tokens)
    .leftJoin(users, and(eq(users.organizationId, tokens.organizationId), eq(users.id, tokens.createdByUserId)))
    .where(eq(tokens.tokenHash, hashToken(token)))
    .limit(1);
  const t = row?.t;
  if (!row || !t || t.revokedAt || (t.expiresAt && t.expiresAt <= now)) return null;
  if (t.type !== (m[1] === 'p' ? 'pat' : 'deploy')) return null;
  let scopes = t.scopes as Scope[];
  let user: AuthToken['user'] = null;
  if (t.type === 'pat') {
    if (!row.userId || row.disabledAt) return null;
    const allowed = ROLE_PERMISSIONS[row.role as Role] ?? [];
    scopes = scopes.filter((s) => allowed.includes(s));
    user = { id: row.userId, role: row.role as Role };
  }
  await db.update(tokens).set({ lastUsedAt: now }).where(and(eq(tokens.organizationId, t.organizationId), eq(tokens.id, t.id)));
  return { id: t.id, organizationId: t.organizationId, type: t.type as TokenType, scopes, projectId: t.projectId, env: t.env, user };
}
