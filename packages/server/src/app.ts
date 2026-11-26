/**
 * REST API v1 (docs/ANALYSIS.md → Centrálny server a Web UI). Every route needs a token with the right scope;
 * a project is always looked up inside the token's organization, so another organization's project is simply "not found".
 * Responses never contain token hashes or the project's fingerprint_key; audit rows never contain values.
 */
import { and, desc, eq, gte, lt, type SQL } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { HTTPException } from 'hono/http-exception';
import { compareVersions, diffManifests, isVersion, manifestHash, parseManifest, type Manifest } from '@envguard/core';
import { findProject } from './admin.js';
import { ensureAuditPartitions } from './db/audit-partitions.js';
import type { Db } from './db/client.js';
import type { SqlClient } from './db/migrate.js';
import { AUDIT_ACTIONS, auditEvents, manifests, type Scope } from './db/schema.js';
import { authenticate, type AuthToken } from './tokens.js';

export interface AppOptions {
  db: Db;
  /** For DDL (audit partitions): a pool or a dedicated connection. */
  sql: SqlClient;
  now?: () => Date;
  log?: (line: string) => void;
}

type Env = { Variables: { token: AuthToken } };
const fail = (status: 400 | 401 | 403 | 404 | 409 | 413 | 415, message: string) => new HTTPException(status, { message });
const isUniqueViolation = (e: unknown): boolean => {
  for (let x = e as { code?: string; cause?: unknown } | undefined; x; x = x.cause as typeof x) if (x.code === '23505') return true;
  return false;
};

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** parseManifest checks presence only; a published version is immutable, so its shape is checked here. Unknown fields stay allowed. */
function shapeProblem(m: Manifest): string | null {
  if (typeof m.project !== 'string') return 'project must be a string';
  if (!isObject(m.vars)) return 'vars must be an object';
  for (const [key, spec] of Object.entries(m.vars)) {
    if (!isObject(spec) || typeof spec.kind !== 'string') return `vars.${key} must be an object with a kind`;
  }
  if (!Array.isArray(m.migrations)) return 'migrations must be an array';
  for (const [i, x] of (m.migrations as unknown[]).entries()) {
    if (!isObject(x) || typeof x.since !== 'string' || !isVersion(x.since)) return `migrations[${i}] needs since: <version>`;
    if ('rename' in x && (typeof x.rename !== 'string' || typeof x.to !== 'string')) return `migrations[${i}]: rename and to must be strings`;
    if ('remove' in x && typeof x.remove !== 'string') return `migrations[${i}]: remove must be a string`;
  }
  return null;
}

export function createApp(opts: AppOptions) {
  const now = opts.now ?? (() => new Date());
  const { db } = opts;
  const app = new Hono<Env>();

  // audit partitions: prepared once per month per process (DDL is not something to run on every request)
  const prepared = new Set<string>();
  const prepareAudit = async (at: Date) => {
    const month = `${at.getUTCFullYear()}-${at.getUTCMonth()}`;
    if (prepared.has(month)) return;
    await ensureAuditPartitions(opts.sql, at);
    prepared.add(month);
  };

  app.onError((e, c) => {
    if (e instanceof HTTPException) return c.json({ error: e.message }, e.status);
    // Drizzle wraps driver errors with the SQL and its parameters (token hashes…) – log only the innermost driver error
    let root: Error = e;
    while (root.cause instanceof Error) root = root.cause;
    opts.log?.(`envguard-server: internal error: ${root.name}: ${root.message}`);
    return c.json({ error: 'Internal error' }, 500);
  });
  app.notFound((c) => c.json({ error: 'Not found' }, 404));

  app.use('/api/v1/*', async (c, next) => {
    const token = await authenticate(db, c.req.header('authorization'), now());
    if (!token) throw fail(401, 'Missing, unknown or expired token');
    c.set('token', token);
    await next();
  });

  /** The project from the path, checked against the token's organization, project binding and scope. */
  async function project(c: Context<Env>, scope: Scope) {
    const token = c.get('token');
    if (!token.scopes.includes(scope)) throw fail(403, `Token lacks scope ${scope}`);
    const p = await findProject(db, token.organizationId, c.req.param('p') ?? '');
    if (!p) throw fail(404, 'Project not found');
    if (token.projectId && token.projectId !== p.id) throw fail(403, 'Token is not valid for this project');
    return { ...p, organizationId: token.organizationId, token };
  }

  async function loadManifest(organizationId: string, projectId: string, version: string): Promise<Manifest> {
    const [row] = await db
      .select({ manifest: manifests.manifest })
      .from(manifests)
      .where(and(eq(manifests.organizationId, organizationId), eq(manifests.projectId, projectId), eq(manifests.version, version)))
      .limit(1);
    if (!row) throw fail(404, `Manifest ${version} not found`);
    return parseManifest(JSON.stringify(row.manifest));
  }

  app.post('/api/v1/projects/:p/manifests', bodyLimit({ maxSize: 1024 * 1024, onError: () => { throw fail(413, 'Manifest larger than 1 MB'); } }), async (c) => {
    const p = await project(c, 'manifest:publish');
    if (!(c.req.header('content-type') ?? '').startsWith('application/json')) throw fail(415, 'Content-Type must be application/json');
    const text = await c.req.text();
    let m: Manifest;
    try {
      m = parseManifest(text);
    } catch (e) {
      throw fail(400, (e as Error).message);
    }
    const problem = shapeProblem(m);
    if (problem) throw fail(400, `Invalid manifest: ${problem}`);
    if (m.project !== p.slug) throw fail(400, `Manifest is for project ${JSON.stringify(m.project)}, not ${p.slug}`);
    if (typeof m.version !== 'string' || !isVersion(m.version)) throw fail(400, 'Manifest version is not a valid version');
    if ((await manifestHash(m)) !== m.sha256) throw fail(400, 'Manifest sha256 does not match its content (re-run envguard export)');

    const at = now();
    await prepareAudit(at);
    try {
      await db.transaction(async (tx) => {
        await tx.insert(manifests).values({
          organizationId: p.organizationId,
          projectId: p.id,
          version: m.version,
          manifest: JSON.parse(text) as unknown, // as published: unknown fields survive
          sha256: m.sha256,
          gitSha: m.gitSha ?? null,
          publishedByTokenId: p.token.id,
          publishedAt: at,
        });
        await tx.insert(auditEvents).values({
          organizationId: p.organizationId,
          occurredAt: at,
          actorType: 'token',
          actorId: p.token.id,
          action: 'publish',
          projectId: p.id,
          toVersion: m.version,
        });
      });
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      const [existing] = await db
        .select({ sha256: manifests.sha256 })
        .from(manifests)
        .where(and(eq(manifests.organizationId, p.organizationId), eq(manifests.projectId, p.id), eq(manifests.version, m.version)));
      if (existing?.sha256 !== m.sha256) throw fail(409, `Version ${m.version} is already published with different content – manifests are immutable, publish a new version`);
      return c.json({ project: p.slug, version: m.version, sha256: m.sha256, created: false }, 200);
    }
    return c.json({ project: p.slug, version: m.version, sha256: m.sha256, created: true }, 201);
  });

  app.get('/api/v1/projects/:p/manifests', async (c) => {
    const p = await project(c, 'manifest:read');
    const rows = await db
      .select({ version: manifests.version, sha256: manifests.sha256, gitSha: manifests.gitSha, publishedAt: manifests.publishedAt })
      .from(manifests)
      .where(and(eq(manifests.organizationId, p.organizationId), eq(manifests.projectId, p.id)));
    // ponytail: sorted in memory; add a semver sort-key column when lists need paging
    rows.sort((a, b) => compareVersions(a.version, b.version));
    return c.json({ project: p.slug, versions: rows });
  });

  app.get('/api/v1/projects/:p/manifests/:version', async (c) => {
    const p = await project(c, 'manifest:read');
    const [row] = await db
      .select({ manifest: manifests.manifest })
      .from(manifests)
      .where(and(eq(manifests.organizationId, p.organizationId), eq(manifests.projectId, p.id), eq(manifests.version, c.req.param('version'))))
      .limit(1);
    if (!row) throw fail(404, `Manifest ${c.req.param('version')} not found`);
    return c.json(row.manifest as object);
  });

  app.get('/api/v1/projects/:p/diff', async (c) => {
    const p = await project(c, 'manifest:read');
    const from = c.req.query('from');
    const to = c.req.query('to');
    if (!from || !to) throw fail(400, 'Query parameters from and to are required');
    if (!isVersion(from) || !isVersion(to)) throw fail(400, 'from and to must be versions such as 1.30.0');
    if (compareVersions(from, to) > 0) throw fail(400, `Cannot diff backwards: ${from} is newer than ${to}`);
    const [a, b] = [await loadManifest(p.organizationId, p.id, from), await loadManifest(p.organizationId, p.id, to)];
    return c.json(diffManifests(a, b));
  });

  app.get('/api/v1/projects/:p/audit', async (c) => {
    const p = await project(c, 'audit:read');
    const where: SQL[] = [eq(auditEvents.organizationId, p.organizationId), eq(auditEvents.projectId, p.id)];
    const action = c.req.query('action');
    if (action !== undefined) {
      if (!(AUDIT_ACTIONS as readonly string[]).includes(action)) throw fail(400, `Unknown action (one of ${AUDIT_ACTIONS.join(', ')})`);
      where.push(eq(auditEvents.action, action));
    }
    for (const [name, op] of [['since', gte], ['until', lt]] as const) {
      const v = c.req.query(name);
      if (v === undefined) continue;
      const d = new Date(v);
      if (Number.isNaN(d.getTime())) throw fail(400, `${name} must be an ISO date`);
      where.push(op(auditEvents.occurredAt, d));
    }
    const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 100) || 100, 1), 500);
    const events = await db
      .select({
        id: auditEvents.id,
        occurredAt: auditEvents.occurredAt,
        actorType: auditEvents.actorType,
        actorId: auditEvents.actorId,
        action: auditEvents.action,
        targetId: auditEvents.targetId,
        env: auditEvents.env,
        key: auditEvents.key,
        fromVersion: auditEvents.fromVersion,
        toVersion: auditEvents.toVersion,
        host: auditEvents.host,
      })
      .from(auditEvents)
      .where(and(...where))
      .orderBy(desc(auditEvents.occurredAt), desc(auditEvents.id))
      .limit(limit);
    return c.json({ project: p.slug, events });
  });

  return app;
}
