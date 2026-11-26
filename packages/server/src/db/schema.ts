/**
 * Database schema (docs/ANALYSIS.md → Centrálny server, Migrácie databázy).
 * Rules: UUIDv7 ids from the app (src/ids.ts), organization_id in every table and first in every
 * tenant index, text + CHECK instead of PG enums. audit_events is partitioned by month – drizzle-kit
 * cannot express PARTITION BY, so that clause is hand-written in the migration (see migrations/).
 */
import { sql } from 'drizzle-orm';
import { check, foreignKey, index, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { uuidv7 } from '../ids.js';

export const TOKEN_TYPES = ['pat', 'deploy'] as const;
export const SCOPES = ['manifest:publish', 'manifest:read', 'env:report', 'env:read', 'audit:read'] as const;
export const AUDIT_ACTIONS = ['publish', 'sync', 'generate', 'rename', 'remove', 'token.create', 'token.revoke'] as const;
export type Scope = (typeof SCOPES)[number];
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

const list = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(', '));
const id = () => uuid('id').notNull().$defaultFn(() => uuidv7());
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

export const organizations = pgTable('organizations', {
  id: uuid('id').primaryKey().$defaultFn(() => uuidv7()),
  name: text('name').notNull(),
  createdAt: createdAt(),
});

export const projects = pgTable(
  'projects',
  {
    organizationId: uuid('organization_id').notNull().references(() => organizations.id),
    id: id(),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    /** Random HMAC key for snapshot fingerprints (hex). Never leaves the server. */
    fingerprintKey: text('fingerprint_key').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex('projects_org_slug').on(t.organizationId, t.slug),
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
    env: text('env'),
    key: text('key'),
    fromVersion: text('from_version'),
    toVersion: text('to_version'),
    host: text('host'),
  },
  (t) => [
    primaryKey({ columns: [t.organizationId, t.occurredAt, t.id] }),
    index('audit_events_org_project_time').on(t.organizationId, t.projectId, t.occurredAt),
    check('audit_events_actor_type', sql`${t.actorType} in ('user', 'token', 'system')`),
    check('audit_events_action', sql`${t.action} in (${list(AUDIT_ACTIONS)})`),
  ],
);
