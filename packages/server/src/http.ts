import type { Context } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { Principal } from './auth.js';
import type { Db } from './db/client.js';
import type { SqlClient } from './db/migrate.js';
import type { auditEvents } from './db/schema.js';
import type { EditionInfo, Intercepted, MoveImpact } from './edition.js';
import type { Vault } from './vault/vault.js';
import type { EnvScope, Grant } from './access.js';

export type Env = { Variables: { principal: Principal } };
export type Ctx = Context<Env>;

type Status = 400 | 401 | 403 | 404 | 409 | 410 | 413 | 415 | 422 | 423 | 429 | 500 | 502;
/** The `code` of an error that sets none – every error answer has one; the web translates by code, `error` is the English fallback. */
export const STATUS_CODES: Record<number, string> = {
  400: 'invalid_request', 401: 'unauthenticated', 403: 'forbidden', 404: 'not_found', 409: 'conflict', 410: 'gone',
  413: 'too_large', 415: 'unsupported_media_type', 422: 'invalid_value', 423: 'locked', 429: 'rate_limited', 500: 'internal', 502: 'bad_gateway',
};
/** An expected error: its message goes to the client as { error, code }, plus optional extra fields (`code` among them). */
export class ApiError extends HTTPException {
  readonly extra: Record<string, unknown>;
  constructor(status: Status, message: string, extra: Record<string, unknown> = {}) {
    super(status, { message });
    this.extra = extra;
  }
}
/** Environment name: it reaches file names, URLs and `envguard sync --profile <env>` commands shown on the page. */
export const ENV = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const fail = (status: Status, message: string, extra?: Record<string, unknown>) => new ApiError(status, message, extra);

export const isUniqueViolation = (e: unknown): boolean => {
  for (let x = e as { code?: string; cause?: unknown } | undefined; x; x = x.cause as typeof x) if (x.code === '23505') return true;
  return false;
};

export type AuditInput = Omit<typeof auditEvents.$inferInsert, 'organizationId' | 'occurredAt' | 'id'> & { organizationId: string; occurredAt?: Date };

export interface ProjectAccess {
  id: string;
  slug: string;
  /** The full name `<client>/<project>` (bare slug without a client). */
  ref: string;
  customerId: string | null;
  /** Found by the bare slug of a client project (the old name). */
  viaAlias: boolean;
  organizationId: string;
  principal: Principal;
  /** The permission in `env` of this project (global role, token scopes or a grant). */
  can(permission: string, env?: EnvScope): boolean;
}

export interface AppCtx {
  db: Db;
  sql: SqlClient;
  now: () => Date;
  log: (line: string) => void;
  /** Encrypts TOTP secrets (serverKeyFrom in vault/keys.ts). */
  serverKey: Uint8Array;
  /** Creates the audit partition for `at` if this process has not yet. Call it before a transaction that writes audit. */
  prepareAudit(at: Date): Promise<void>;
  /** Writes one audit row (in `tx` when given – then call prepareAudit before the transaction). Never pass a value. */
  audit(event: AuditInput, tx?: Pick<Db, 'insert'>): Promise<void>;
  /**
   * The project from :p, checked against the principal's organization, project binding and permission (one of a list).
   * `env`: where the permission is needed – undefined = the whole project, a name = that environment, ANY_ENV = at
   * least one (lists then filter with `can`). Enterprise role grants count here (src/access.ts); the global role always does.
   */
  project(c: Ctx, permission: string | readonly string[], env?: EnvScope): Promise<ProjectAccess>;
  /** The signed-in user's role grants (Enterprise); [] for tokens and in Community. */
  grants(c: Ctx): Promise<Grant[]>;
  /** A signed-in user with the permission (tokens are refused). */
  user(c: Ctx, permission?: string): Principal & { kind: 'user'; session: NonNullable<Principal['session']>; user: NonNullable<Principal['user']> };
  /** The user re-authenticated (TOTP) within the last minutes, or 403 { reauthRequired: true }. */
  requireReauth(c: Ctx): void;
  /** The vault (Enterprise four-eyes writes an approved value through it). */
  vault: Vault;
  /** Four-eyes hook (Enterprise): a Response = the action was taken over (stored for approval or refused); send it. */
  intercept(action: Intercepted): Promise<Response | undefined>;
  /** Call after a project's customer changed (no-op without the Enterprise extension). */
  projectAccessChanged(c: Ctx, organizationId: string, projectId: string, formerCustomerId: string | null): Promise<void>;
  /** The impact of moving a project to another customer (zeros without the Enterprise extension). */
  previewProjectMove(organizationId: string, projectId: string, toCustomerId: string | null): Promise<MoveImpact>;
  /** ENVGUARD_PUBLIC_URL – the only trusted base for links that leave the server (SSO redirect URI); null when unset. */
  publicUrl: string | null;
  /** Community, or what the Enterprise extension says now (licence state). */
  edition(): EditionInfo;
  /** The client's IP (socket, or X-Forwarded-For behind a trusted proxy – ENVGUARD_TRUST_PROXY); null when unknown. */
  ip(c: Ctx): string | null;
  /** Audit actor fields for the current principal. */
  actor(c: Ctx): { actorType: 'user' | 'token'; actorId: string };
}
