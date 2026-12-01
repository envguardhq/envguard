/**
 * Database schema (docs/ANALYSIS.md → Centrálny server, Migrácie databázy).
 * Rules: UUIDv7 ids from the app (src/ids.ts), organization_id in every table and first in every
 * tenant index, text + CHECK instead of PG enums. audit_events is partitioned by month – drizzle-kit
 * cannot express PARTITION BY, so that clause is hand-written in the migration (see migrations/).
 */
import { sql } from 'drizzle-orm';
import { boolean, check, foreignKey, index, integer, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { uuidv7 } from '../ids.js';

export const TOKEN_TYPES = ['pat', 'deploy'] as const;
export const SCOPES = ['manifest:publish', 'manifest:read', 'env:report', 'env:read', 'audit:read', 'vault:read'] as const;
/** `none` = no global access; the user sees only what grants give (Enterprise). */
export const ROLES = ['admin', 'maintainer', 'operator', 'viewer', 'none'] as const;
/** Roles a per-project / per-environment grant can give (Enterprise). Admin stays a global role. */
export const GRANT_ROLES = ['maintainer', 'operator', 'viewer'] as const;
/** A grant is set by hand ('manual') or synced from the SSO groups of one provider ('sso'). */
export const GRANT_SOURCES = ['manual', 'sso'] as const;
/** How a session was signed in. An SSO session skips the local 2FA setup (the IdP does MFA); a password one never does. */
export const SIGN_IN_METHODS = ['password', 'passkey', 'sso'] as const;
export type SignInMethod = (typeof SIGN_IN_METHODS)[number];
export const AUDIT_ACTIONS = [
  'publish', 'sync', 'generate', 'rename', 'remove',
  'token.create', 'token.revoke',
  'login', 'login.failed', 'logout', 'reauth', 'totp.enroll', 'totp.reset', 'password.change', 'passkey.add', 'passkey.remove', 'session.revoke',
  'user.create', 'user.update', 'project.create',
  'snapshot', 'fingerprint_key.read', 'env.reveal',
  'vault.setup', 'vault.recover', 'vault.recovery_test', 'vault.write', 'vault.reveal', 'vault.read', 'vault.rollback', 'vault.kms_wrap',
  'send.create', 'send.open', 'send.revoke',
  'grant.set', 'grant.remove',
  'sso.provider.set', 'sso.provider.remove', 'sso.enforce', 'sso.link',
  'approval.request', 'approval.approve', 'approval.reject', 'approval.cancel', 'approval.break_glass', 'approval.settings',
  'audit_export.set', 'audit_export.remove',
  'scim.token.create', 'scim.token.revoke', 'scim.user.create', 'scim.user.update', 'scim.user.disable',
  'license.set',
  'customer.create', 'customer.update', 'customer.delete', 'project.update', 'project.delete',
] as const;
export type Role = (typeof ROLES)[number];
export type GrantRole = (typeof GRANT_ROLES)[number];
export type Scope = (typeof SCOPES)[number];
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

const list = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(', '));
const id = () => uuid('id').notNull().$defaultFn(() => uuidv7());
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

export const organizations = pgTable('organizations', {
  id: uuid('id').primaryKey().$defaultFn(() => uuidv7()),
  name: text('name').notNull(),
  createdAt: createdAt(),
  /** Enterprise: since when only SSO signs in (local accounts stay for admins as break-glass). */
  ssoEnforcedAt: timestamp('sso_enforced_at', { withTimezone: true }),
  /** Enterprise four-eyes: the protected environments; null = approvals off. */
  approvalEnvs: text('approval_envs').array(),
});

/** A customer (client) groups projects inside one organization; its name is never a tenant boundary. */
export const customers = pgTable(
  'customers',
  {
    organizationId: uuid('organization_id').notNull().references(() => organizations.id),
    id: id(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex('customers_org_slug').on(t.organizationId, t.slug),
    check('customers_slug', sql`${t.slug} ~ '^[a-z0-9][a-z0-9._-]{0,99}$'`),
  ],
);

export const projects = pgTable(
  'projects',
  {
    organizationId: uuid('organization_id').notNull().references(() => organizations.id),
    id: id(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    /** Random HMAC key (hex); never leaves the server – only per-environment keys derived from it do (SEC-06). */
    fingerprintKey: text('fingerprint_key').notNull(),
    /** The vault is switched on per project (docs/ANALYSIS.md → Vault: „zapínať vault per projekt“). */
    vaultEnabledAt: timestamp('vault_enabled_at', { withTimezone: true }),
    /** Optional grouping under a customer; null = no customer. */
    customerId: uuid('customer_id'),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    foreignKey({ columns: [t.organizationId, t.customerId], foreignColumns: [customers.organizationId, customers.id] }),
    // a slug is unique per client; projects without a client share one (nil) namespace
    uniqueIndex('projects_org_customer_slug').on(t.organizationId, sql`coalesce(${t.customerId}, '00000000-0000-0000-0000-000000000000'::uuid)`, t.slug),
    index('projects_org_customer').on(t.organizationId, t.customerId),
    check('projects_slug', sql`${t.slug} ~ '^[a-z0-9][a-z0-9._-]{0,99}$'`),
    check('projects_fingerprint_key', sql`${t.fingerprintKey} ~ '^[0-9a-f]{64}$'`),
  ],
);

export const tokens = pgTable(
  'tokens',
  {
    organizationId: uuid('organization_id').notNull().references(() => organizations.id),
    id: id(),
    type: text('type').notNull(),
    name: text('name').notNull(),
    /** SHA-256 (hex) of the whole token. The token itself is shown once and never stored. */
    tokenHash: text('token_hash').notNull(),
    scopes: text('scopes').array().notNull(),
    projectId: uuid('project_id'),
    env: text('env'),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdByUserId: uuid('created_by_user_id'),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    foreignKey({ columns: [t.organizationId, t.projectId], foreignColumns: [projects.organizationId, projects.id] }),
    // global on purpose: a request is matched to its token (and so to its organization) by the hash alone
    uniqueIndex('tokens_hash').on(t.tokenHash),
    check('tokens_type', sql`${t.type} in (${list(TOKEN_TYPES)})`),
    check('tokens_scopes', sql`${t.scopes} <@ array[${list(SCOPES)}]::text[]`),
    check('tokens_deploy_project', sql`${t.type} <> 'deploy' or ${t.projectId} is not null`),
    check('tokens_hash_hex', sql`${t.tokenHash} ~ '^[0-9a-f]{64}$'`),
  ],
);

export const manifests = pgTable(
  'manifests',
  {
    organizationId: uuid('organization_id').notNull(),
    id: id(),
    projectId: uuid('project_id').notNull(),
    version: text('version').notNull(),
    /** The manifest exactly as published (unknown fields kept). */
    manifest: jsonb('manifest').notNull(),
    sha256: text('sha256').notNull(),
    gitSha: text('git_sha'),
    publishedByTokenId: uuid('published_by_token_id'),
    publishedAt: timestamp('published_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    foreignKey({ columns: [t.organizationId, t.projectId], foreignColumns: [projects.organizationId, projects.id] }),
    uniqueIndex('manifests_org_project_version').on(t.organizationId, t.projectId, t.version),
  ],
);

/** Partitioned by month on occurred_at (hand-written in the migration). Never holds a value. */
export const auditEvents = pgTable(
  'audit_events',
  {
    organizationId: uuid('organization_id').notNull(),
    id: id(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull(),
    actorType: text('actor_type').notNull(),
    actorId: uuid('actor_id'),
    action: text('action').notNull(),
    /** What the action was about when it is not a project/version, e.g. the token for token.create. */
    targetId: uuid('target_id'),
    projectId: uuid('project_id'),
    customerId: uuid('customer_id'),
    env: text('env'),
    key: text('key'),
    fromVersion: text('from_version'),
    toVersion: text('to_version'),
    host: text('host'),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.occurredAt, t.id] }),
    index('audit_events_org_project_time').on(t.organizationId, t.projectId, t.occurredAt),
    // Unqualified column names: PostgreSQL rejects "audit_events"."action" in a CHECK added to a table that already has partitions (QA-18).
    check('audit_events_actor_type', sql`actor_type in ('user', 'token', 'system', 'anonymous')`),
    check('audit_events_action', sql`action in (${list(AUDIT_ACTIONS)})`),
  ],
);

export const users = pgTable(
  'users',
  {
    organizationId: uuid('organization_id').notNull().references(() => organizations.id),
    id: id(),
    /** Stored lower-case; login is by e-mail. */
    email: text('email').notNull(),
    name: text('name').notNull(),
    role: text('role').notNull(),
    /** argon2id (PHC string). Never leaves the server. */
    passwordHash: text('password_hash').notNull(),
    mustChangePassword: boolean('must_change_password').notNull().default(false),
    /** Legacy plaintext base32 TOTP secret: encrypted into totp_secret_sealed and cleared at server start (QA-19). Never written. */
    totpSecret: text('totp_secret'),
    /** TOTP secret sealed with the server key (XChaCha20-Poly1305, AAD = user id); active once totp_enabled_at is set. */
    totpSecretSealed: text('totp_secret_sealed'),
    totpEnabledAt: timestamp('totp_enabled_at', { withTimezone: true }),
    /** Last accepted TOTP time step – a code is never accepted twice. */
    totpLastStep: integer('totp_last_step'),
    failedLogins: integer('failed_logins').notNull().default(0),
    lockedUntil: timestamp('locked_until', { withTimezone: true }),
    disabledAt: timestamp('disabled_at', { withTimezone: true }),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
    createdAt: createdAt(),
    /** Enterprise SCIM: the IdP's id for this user (set when the IdP provisioned it). */
    scimExternalId: text('scim_external_id'),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    // global on purpose: login finds the user (and so the organization) by e-mail
    uniqueIndex('users_email').on(t.email),
    check('users_role', sql`${t.role} in (${list(ROLES)})`),
    check('users_email_lower', sql`${t.email} = lower(${t.email})`),
  ],
);

/**
 * Enterprise: a role for one project (env null = every environment of it) or one environment. Grants only add to the
 * user's global role (users.role); the core applies them only while the server runs as Enterprise (src/access.ts).
 */
export const roleGrants = pgTable(
  'role_grants',
  {
    organizationId: uuid('organization_id').notNull(),
    id: id(),
    userId: uuid('user_id').notNull(),
    /** Exactly one of project_id / customer_id is set (role_grants_target); a customer grant covers all its projects. */
    projectId: uuid('project_id'),
    customerId: uuid('customer_id'),
    env: text('env'),
    role: text('role').notNull(),
    source: text('source').notNull().default('manual'),
    /** The SSO provider that synced this grant (source = 'sso'); null for manual grants. */
    providerId: uuid('provider_id'),
    createdByUserId: uuid('created_by_user_id'),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    foreignKey({ columns: [t.organizationId, t.userId], foreignColumns: [users.organizationId, users.id] }),
    foreignKey({ columns: [t.organizationId, t.projectId], foreignColumns: [projects.organizationId, projects.id] }),
    foreignKey({ columns: [t.organizationId, t.customerId], foreignColumns: [customers.organizationId, customers.id] }),
    // one grant per user, source, project-or-customer and scope; '' / the nil uuid stand for "none" (a NULL would not be unique)
    uniqueIndex('role_grants_scope').on(
      t.organizationId, t.userId, t.source, sql`coalesce(${t.providerId}, '00000000-0000-0000-0000-000000000000')`, sql`coalesce(${t.projectId}, ${t.customerId})`, sql`coalesce(${t.env}, '')`,
    ),
    check('role_grants_target', sql`(${t.projectId} is null) <> (${t.customerId} is null)`),
    check('role_grants_source', sql`${t.source} in (${list(GRANT_SOURCES)}) and (${t.source} = 'sso') = (${t.providerId} is not null)`),
    check('role_grants_role', sql`${t.role} in (${list(GRANT_ROLES)})`),
    check('role_grants_env', sql`${t.env} ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'`),
  ],
);

/**
 * Enterprise SSO (OIDC). The client secret is sealed with the server key (AAD = organization + provider id) and never
 * returned. role_map: [{ group, role }] – the highest matching role wins; default_role null = no matching group, no access.
 */
export const ssoProviders = pgTable(
  'sso_providers',
  {
    organizationId: uuid('organization_id').notNull().references(() => organizations.id),
    id: id(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    issuer: text('issuer').notNull(),
    clientId: text('client_id').notNull(),
    clientSecretSealed: text('client_secret_sealed').notNull(),
    groupClaim: text('group_claim').notNull().default('groups'),
    roleMap: jsonb('role_map').notNull().default([]),
    defaultRole: text('default_role'),
    linkByEmail: boolean('link_by_email').notNull().default(false),
    /** The IdP vouches for the e-mail claim even without email_verified (Entra ID): JIT and SCIM linking may use it. */
    trustEmail: boolean('trust_email').notNull().default(false),
    enabled: boolean('enabled').notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex('sso_providers_slug').on(t.organizationId, t.slug),
    check('sso_providers_slug_format', sql`${t.slug} ~ '^[a-z0-9][a-z0-9-]{0,39}$'`),
    check('sso_providers_issuer_https', sql`${t.issuer} ~ '^https://'`),
    check('sso_providers_default_role', sql`${t.defaultRole} in (${list(GRANT_ROLES)})`),
  ],
);

/** A user's account at an SSO provider: matched by (provider, sub) only – never by e-mail alone. */
export const identities = pgTable(
  'identities',
  {
    organizationId: uuid('organization_id').notNull(),
    id: id(),
    userId: uuid('user_id').notNull(),
    providerId: uuid('provider_id').notNull(),
    subject: text('subject').notNull(),
    email: text('email'),
    createdAt: createdAt(),
    lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    foreignKey({ columns: [t.organizationId, t.userId], foreignColumns: [users.organizationId, users.id] }),
    foreignKey({ columns: [t.organizationId, t.providerId], foreignColumns: [ssoProviders.organizationId, ssoProviders.id] }).onDelete('cascade'),
    uniqueIndex('identities_subject').on(t.organizationId, t.providerId, t.subject),
    index('identities_user').on(t.organizationId, t.userId),
    // one IdP account per user and provider – enforced by the database too (parallel link flows)
    uniqueIndex('identities_user_provider').on(t.organizationId, t.providerId, t.userId),
  ],
);

export const APPROVAL_KINDS = ['vault.write', 'release', 'settings'] as const;
export const APPROVAL_STATUSES = ['pending', 'approved', 'rejected', 'cancelled', 'executed'] as const;
export type ApprovalKind = (typeof APPROVAL_KINDS)[number];

/**
 * Enterprise four-eyes: a change waiting for a second person. vault.write keeps the new value sealed with the project's
 * vault key (AAD = organization, project, environment, path, request) until it is approved and written, or the request ends. A pending request past
 * expires_at counts as expired. A release approval (version → environment) lets `sync` read the vault until valid_until.
 */
export const approvalRequests = pgTable(
  'approval_requests',
  {
    organizationId: uuid('organization_id').notNull().references(() => organizations.id),
    id: id(),
    kind: text('kind').notNull(),
    projectId: uuid('project_id'),
    env: text('env'),
    /** vault.write: the vault path; release: the manifest version. */
    target: text('target'),
    payloadSealed: text('payload_sealed'),
    /** settings: the requested settings (no secret). */
    payload: jsonb('payload'),
    /** vault.write: HMAC fingerprint of the new value (environment key) – the approver compares, never sees the value. */
    fingerprint: text('fingerprint'),
    reason: text('reason'),
    requestedByUserId: uuid('requested_by_user_id'),
    requestedByTokenId: uuid('requested_by_token_id'),
    status: text('status').notNull().default('pending'),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    decidedByUserId: uuid('decided_by_user_id'),
    decidedAt: timestamp('decided_at', { withTimezone: true }),
    validUntil: timestamp('valid_until', { withTimezone: true }),
    breakGlass: boolean('break_glass').notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    foreignKey({ columns: [t.organizationId, t.projectId], foreignColumns: [projects.organizationId, projects.id] }),
    index('approval_requests_org_status').on(t.organizationId, t.status, t.createdAt),
    index('approval_requests_release').on(t.organizationId, t.projectId, t.env, t.target),
    check('approval_requests_kind', sql`${t.kind} in (${list(APPROVAL_KINDS)})`),
    check('approval_requests_status', sql`${t.status} in (${list(APPROVAL_STATUSES)})`),
  ],
);

/**
 * Enterprise: the audit log streamed to a SIEM over HTTPS. Events after the cursor (occurred_at, id) are sent in
 * batches by a background job, never in a request. Signing secret and the optional auth header value are sealed with
 * the server key (AAD = organization + export id); the signing secret is shown once when the export is created.
 */
export const auditExports = pgTable(
  'audit_exports',
  {
    organizationId: uuid('organization_id').notNull().references(() => organizations.id),
    id: id(),
    name: text('name').notNull(),
    url: text('url').notNull(),
    secretSealed: text('secret_sealed').notNull(),
    headerName: text('header_name'),
    headerValueSealed: text('header_value_sealed'),
    enabled: boolean('enabled').notNull().default(true),
    cursorAt: timestamp('cursor_at', { withTimezone: true }).notNull(),
    cursorId: uuid('cursor_id'),
    lastSuccessAt: timestamp('last_success_at', { withTimezone: true }),
    lastError: text('last_error'),
    failures: integer('failures').notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    check('audit_exports_url_https', sql`${t.url} ~ '^https://'`),
    check('audit_exports_header_name', sql`${t.headerName} ~ '^[A-Za-z0-9-]{1,64}$'`),
  ],
);

/** Enterprise SCIM: bearer tokens of the IdP's provisioning client (egc_…, only the SHA-256 is stored). */
export const scimTokens = pgTable(
  'scim_tokens',
  {
    organizationId: uuid('organization_id').notNull().references(() => organizations.id),
    id: id(),
    name: text('name').notNull(),
    tokenHash: text('token_hash').notNull(),
    createdByUserId: uuid('created_by_user_id'),
    createdAt: createdAt(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => [primaryKey({ columns: [t.organizationId, t.id] }), uniqueIndex('scim_tokens_hash').on(t.tokenHash), check('scim_tokens_hash_hex', sql`${t.tokenHash} ~ '^[0-9a-f]{64}$'`)],
);

export const sessions = pgTable(
  'sessions',
  {
    organizationId: uuid('organization_id').notNull(),
    id: id(),
    userId: uuid('user_id').notNull(),
    /** SHA-256 (hex) of the cookie value; the cookie value itself is never stored. */
    tokenHash: text('token_hash').notNull(),
    csrfToken: text('csrf_token').notNull(),
    createdAt: createdAt(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    reauthAt: timestamp('reauth_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    ip: text('ip'),
    userAgent: text('user_agent'),
    method: text('method').notNull().default('password'),
    /** SSO sessions: the identity that signed in (an SSO re-authentication must come back with the same one). */
    identityId: uuid('identity_id'),
    /** SSO sessions: the IdP's ID token, sealed – the id_token_hint when signing out at the IdP too (RP-initiated logout). */
    idTokenSealed: text('id_token_sealed'),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    foreignKey({ columns: [t.organizationId, t.userId], foreignColumns: [users.organizationId, users.id] }),
    uniqueIndex('sessions_token_hash').on(t.tokenHash),
    check('sessions_method', sql`${t.method} in (${list(SIGN_IN_METHODS)})`),
    index('sessions_org_user').on(t.organizationId, t.userId),
    check('sessions_token_hash_hex', sql`${t.tokenHash} ~ '^[0-9a-f]{64}$'`),
  ],
);

/**
 * Last known state of an environment, reported by the CLI after sync/check (env:report).
 * Per key only a state and an HMAC fingerprint (the environment's fingerprint key, computed by the CLI) – never a value.
 */
export const snapshots = pgTable(
  'snapshots',
  {
    organizationId: uuid('organization_id').notNull(),
    id: id(),
    projectId: uuid('project_id').notNull(),
    env: text('env').notNull(),
    version: text('version'),
    /** [{ key, state: set|empty|missing, fingerprint? }] */
    items: jsonb('items').notNull(),
    host: text('host'),
    /** Which key fingerprinted the items: 1 = project fingerprint_key (before SEC-06), 2 = the environment's key. */
    fingerprintScheme: integer('fingerprint_scheme').notNull().default(2),
    reportedByTokenId: uuid('reported_by_token_id'),
    reportedByUserId: uuid('reported_by_user_id'),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    foreignKey({ columns: [t.organizationId, t.projectId], foreignColumns: [projects.organizationId, projects.id] }),
    index('snapshots_org_project_env_time').on(t.organizationId, t.projectId, t.env, t.createdAt),
    check('snapshots_env', sql`${t.env} ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'`),
    check('snapshots_fingerprint_scheme', sql`${t.fingerprintScheme} in (1, 2)`),
  ],
);

/**
 * Vault of an organization (docs/ANALYSIS.md → Vault, Záloha a obnova koreňového kľúča).
 * The root key itself is never in the database – only key_check, a keyed BLAKE2b of it, to verify a recovered key.
 */
export const vaultConfig = pgTable(
  'vault_config',
  {
    organizationId: uuid('organization_id').notNull().references(() => organizations.id),
    id: id(),
    backupMethod: text('backup_method').notNull(),
    keyCheck: text('key_check').notNull(),
    /** Backup C: the root key wrapped by an external KMS (kms_key_ref says by which key; unwrapping uses it, never the env). */
    kmsProvider: text('kms_provider'),
    kmsKeyRef: text('kms_key_ref'),
    wrappedRootKey: text('wrapped_root_key'),
    /** Another backup (bundle/Shamir) was made alongside KMS. */
    emergencyBundle: boolean('emergency_bundle').notNull().default(false),
    confirmedAt: timestamp('confirmed_at', { withTimezone: true }).notNull(),
    lastRecoveryTestAt: timestamp('last_recovery_test_at', { withTimezone: true }),
    createdByUserId: uuid('created_by_user_id'),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex('vault_config_org').on(t.organizationId),
    check('vault_config_backup_method', sql`${t.backupMethod} in ('bundle', 'shamir', 'kms')`),
    check('vault_config_key_check', sql`${t.keyCheck} ~ '^[0-9a-f]{64}$'`),
    check('vault_config_kms_provider', sql`${t.kmsProvider} in ('aws', 'transit', 'azure')`),
    check('vault_config_kms_complete', sql`(${t.backupMethod} = 'kms') = (${t.kmsProvider} is not null and ${t.kmsKeyRef} is not null and ${t.wrappedRootKey} is not null)`),
  ],
);

/** Project keys, each wrapped (XChaCha20-Poly1305) by the root key. Several versions allow a later rotation. */
export const vaultKeys = pgTable(
  'vault_keys',
  {
    organizationId: uuid('organization_id').notNull(),
    id: id(),
    projectId: uuid('project_id').notNull(),
    keyVersion: integer('key_version').notNull(),
    wrappedKey: text('wrapped_key').notNull(),
    nonce: text('nonce').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    foreignKey({ columns: [t.organizationId, t.projectId], foreignColumns: [projects.organizationId, projects.id] }),
    uniqueIndex('vault_keys_org_project_version').on(t.organizationId, t.projectId, t.keyVersion),
  ],
);

/**
 * Secret values: one row per version. Encrypted with the project key (key_version), the AAD binds organization,
 * project, environment, path and version – a ciphertext moved to another row does not decrypt.
 */
export const vaultValues = pgTable(
  'vault_values',
  {
    organizationId: uuid('organization_id').notNull(),
    id: id(),
    projectId: uuid('project_id').notNull(),
    env: text('env').notNull(),
    path: text('path').notNull(),
    version: integer('version').notNull(),
    ciphertext: text('ciphertext').notNull(),
    nonce: text('nonce').notNull(),
    keyVersion: integer('key_version').notNull(),
    /** HMAC fingerprint with the environment's fingerprint key – compared with snapshots, never reversible to the value. */
    fingerprint: text('fingerprint').notNull(),
    /** 1 = project fingerprint_key (before SEC-06; recomputed when the vault is unlocked), 2 = the environment's key. */
    fingerprintScheme: integer('fingerprint_scheme').notNull().default(2),
    createdByUserId: uuid('created_by_user_id'),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    foreignKey({ columns: [t.organizationId, t.projectId], foreignColumns: [projects.organizationId, projects.id] }),
    uniqueIndex('vault_values_org_project_env_path_version').on(t.organizationId, t.projectId, t.env, t.path, t.version),
    check('vault_values_path', sql`${t.path} ~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$'`),
    check('vault_values_env', sql`${t.env} ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'`),
    check('vault_values_fingerprint_scheme', sql`${t.fingerprintScheme} in (1, 2)`),
  ],
);

/** Passkeys (WebAuthn). Only the public key is stored; a passkey login counts as both factors (user verification required). */
export const passkeys = pgTable(
  'passkeys',
  {
    organizationId: uuid('organization_id').notNull(),
    id: id(),
    userId: uuid('user_id').notNull(),
    credentialId: text('credential_id').notNull(),
    publicKey: text('public_key').notNull(),
    counter: integer('counter').notNull().default(0),
    transports: text('transports').array(),
    name: text('name').notNull(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    foreignKey({ columns: [t.organizationId, t.userId], foreignColumns: [users.organizationId, users.id] }),
    uniqueIndex('passkeys_org_credential').on(t.organizationId, t.credentialId),
    index('passkeys_org_user').on(t.organizationId, t.userId),
  ],
);

/**
 * EnvGuard Send (docs/ANALYSIS.md → Jednorazové odoslanie). Only settings and state – the ciphertext is in the BlobStore,
 * the key only in the link's #fragment. The server never sees a file name, a type or content.
 */
export const sends = pgTable(
  'sends',
  {
    organizationId: uuid('organization_id').notNull(),
    id: id(),
    createdByUserId: uuid('created_by_user_id').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    viewsLeft: integer('views_left').notNull(),
    /** Ciphertext size in bytes. */
    size: integer('size').notNull(),
    privateKey: boolean('private_key').notNull().default(false),
    /** Only whether an extra password is used – never the password. */
    password: boolean('password').notNull().default(false),
    openedAt: timestamp('opened_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    foreignKey({ columns: [t.organizationId, t.createdByUserId], foreignColumns: [users.organizationId, users.id] }),
    // global on purpose: the public recipient page knows only the id (like tokens_hash)
    uniqueIndex('sends_id').on(t.id),
    index('sends_org_user_time').on(t.organizationId, t.createdByUserId, t.createdAt),
    check('sends_views_left', sql`${t.viewsLeft} between 0 and 10`),
    check('sends_size', sql`${t.size} > 0`),
  ],
);
