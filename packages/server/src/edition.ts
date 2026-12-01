/**
 * Edition of this server (docs/ANALYSIS.md → Enterprise funkcie). The AGPL core never imports ee/: the Enterprise
 * entrypoint (ee/server) passes a ServerExtension into main()/createApp(). Without one the server is Community.
 */
import type { Hono } from 'hono';
import type { AppCtx, Ctx, Env } from './http.js';
import type { KeyWrapper } from './vault/keys.js';

export type LicenseState = 'none' | 'invalid' | 'valid' | 'grace' | 'expired';
export type LicenseProblem = 'malformed' | 'bad_signature' | 'no_trusted_keys' | 'unsupported_version' | 'wrong_edition' | 'unreadable';

/** Shown to admins only (system:manage) – customer and user limit are not for everyone. */
export interface LicenseInfo {
  state: LicenseState;
  problem?: LicenseProblem;
  id?: string;
  customer?: string;
  expiresAt?: string;
  graceUntil?: string;
  /** Licensed users; absent = no limit. */
  users?: number;
  /** Where the server reads the licence (file path or ENVGUARD_LICENSE). */
  source?: string;
}

export interface EditionInfo {
  /** Enterprise while a licence is valid, in grace or expired (expired = Enterprise settings read-only, nothing stops). */
  edition: 'community' | 'enterprise';
  /** Absent: this build has no Enterprise code. */
  license?: LicenseInfo;
}

export interface ServerExtension {
  /** The edition at `now` – the licence may expire while the server runs. */
  edition(now: Date): EditionInfo;
  /** Enterprise API routes; mounted after sign-in/CSRF checks, before the /api 404. */
  routes?(app: Hono<Env>, ctx: AppCtx): void;
  /** Paths of those routes that need no session (SSO sign-in, its provider list). */
  publicPath?: RegExp;
  /** Of those, the ones that count against the sign-in rate limit per IP (a sign-in attempt, not a page load). */
  signInPath?: RegExp;
  /**
   * Four-eyes: a core action about to happen. undefined = go ahead; a Response = the extension took it over (stored
   * it for approval, or refused it) and that answer is sent instead. Called after the core's own checks passed.
   */
  intercept?(ctx: AppCtx, action: Intercepted): Promise<Response | undefined>;
  /** A project's customer changed: grants through the old customer no longer reach it (Enterprise revokes deploy tokens beyond them). */
  projectAccessChanged?(ctx: AppCtx, c: Ctx, organizationId: string, projectId: string, formerCustomerId: string | null): Promise<void>;
  /** What moving the project to `toCustomerId` (null = no customer) would do – computed, nothing written. Without it: zeros. */
  previewProjectMove?(ctx: AppCtx, organizationId: string, projectId: string, toCustomerId: string | null): Promise<MoveImpact>;
  /** The KMS that wraps the vault root key (backup C), built from ENVGUARD_KMS*; null = none configured. */
  keyWrapper?(): KeyWrapper | null;
  /** Background jobs (audit export) – started by `serve` only, never in tests; returns a stop function. */
  background?(ctx: AppCtx): () => void;
}

/** Counts only (no names): users who gain or lose sight of the project through grants, deploy tokens revoked (SEC-42). */
export interface MoveImpact {
  gain: number;
  lose: number;
  tokens: number;
}

export type Intercepted =
  /** A new vault value (also a rollback, which writes the old value as a new version) – value is the plaintext. */
  | { kind: 'vault.write'; c: Ctx; organizationId: string; projectId: string; env: string; path: string; value: string; userId: string; rollbackOf?: number }
  /** `envguard sync` reads vault values with a deploy token; version = the manifest version being deployed. */
  | { kind: 'vault.read'; c: Ctx; organizationId: string; projectId: string; env: string; version: string | null; paths: string[] };


export const COMMUNITY: EditionInfo = { edition: 'community' };
export const AUDIT_DAYS = 90;

/** Audit retention in days, null = keep everything. Enterprise keeps it after expiry too: a lapsed licence never deletes data. */
export const auditRetentionDays = (e: EditionInfo): number | null => (e.edition === 'enterprise' ? null : AUDIT_DAYS);

/** Mirrors ee/server/src/guard.ts requireWritable (not reducing): why Enterprise settings cannot be changed now, or null. */
export function enterpriseWritable(e: EditionInfo): null | 'enterprise_required' | 'license_expired' {
  if (e.edition !== 'enterprise') return 'enterprise_required';
  return e.license?.state === 'expired' ? 'license_expired' : null;
}
