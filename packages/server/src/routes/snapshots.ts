/**
 * Environment snapshots (docs/ANALYSIS.md → Centrálny server; Bezpečnosť → Odtlačky).
 * The CLI fetches its environment's fingerprint key (env:report, audited; SEC-06: derived from the project's
 * fingerprint_key, which never leaves the server), computes HMAC fingerprints locally and sends only key + state +
 * fingerprint. A request carrying a value is refused. A token bound to an env only reports/reads it.
 */
import { and, desc, eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { isVersion } from '@envguardhq/core';
import { projects, snapshots } from '../db/schema.js';
import { ENV, fail, type AppCtx, type Ctx, type Env } from '../http.js';
import { seesFingerprints } from './vault.js';
import { ANY_ENV } from '../access.js';
import { envFingerprintKey } from '../vault/vault.js';

const KEY = /^[A-Za-z_][A-Za-z0-9_.]{0,199}$/;
const STATES = ['set', 'empty', 'missing'] as const;
export interface SnapshotItem {
  key: string;
  state: (typeof STATES)[number];
  fingerprint?: string;
}

function parseItems(raw: unknown): SnapshotItem[] {
  if (!Array.isArray(raw) || raw.length > 2000) throw fail(400, 'items must be an array (max 2000)');
  const seen = new Set<string>();
  return raw.map((x, i) => {
    if (!x || typeof x !== 'object' || Array.isArray(x)) throw fail(400, `items[${i}] must be an object`);
    const o = x as Record<string, unknown>;
    const extra = Object.keys(o).filter((k) => !['key', 'state', 'fingerprint'].includes(k));
    // never accept anything that could be a value
    if (extra.length) throw fail(400, `items[${i}]: only key, state and fingerprint are accepted (got ${extra.join(', ')})`);
    if (typeof o.key !== 'string' || !KEY.test(o.key)) throw fail(400, `items[${i}].key is not a variable name`);
    if (seen.has(o.key)) throw fail(400, `items[${i}]: duplicate key ${o.key}`);
    seen.add(o.key);
    if (!STATES.includes(o.state as SnapshotItem['state'])) throw fail(400, `items[${i}].state must be ${STATES.join(', ')}`);
    if (o.fingerprint !== undefined && (o.state !== 'set' || typeof o.fingerprint !== 'string' || !/^[0-9a-f]{8}$/.test(o.fingerprint))) {
      throw fail(400, `items[${i}].fingerprint must be 8 hex characters, only for state set`);
    }
    return { key: o.key, state: o.state as SnapshotItem['state'], ...(o.fingerprint ? { fingerprint: o.fingerprint as string } : {}) };
  });
}

/** What a sync changed – variable names only, never values. Becomes audit rows sync / generate / rename / remove. */
interface SyncSummary {
  fromVersion: string | null;
  generated: string[];
  renamed: { from: string; to: string }[];
  removed: string[];
}
function parseSync(raw: unknown): SyncSummary | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw fail(400, 'sync must be an object');
  const o = raw as Record<string, unknown>;
  const extra = Object.keys(o).filter((k) => !['fromVersion', 'generated', 'renamed', 'removed'].includes(k));
  if (extra.length) throw fail(400, `sync: only fromVersion, generated, renamed and removed are accepted (got ${extra.join(', ')})`);
  const keys = (v: unknown, name: string): string[] => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.length > 500 || v.some((k) => typeof k !== 'string' || !KEY.test(k))) throw fail(400, `sync.${name} must be a list of variable names`);
    return v as string[];
  };
  const fromVersion = o.fromVersion === undefined || o.fromVersion === null ? null : String(o.fromVersion);
  if (fromVersion !== null && !isVersion(fromVersion)) throw fail(400, 'sync.fromVersion must be a version');
  const renamed = o.renamed === undefined ? [] : o.renamed;
  if (!Array.isArray(renamed) || renamed.length > 500 || renamed.some((r) => !r || typeof r !== 'object' || Object.keys(r).sort().join() !== 'from,to' || !KEY.test(String((r as { from: unknown }).from)) || !KEY.test(String((r as { to: unknown }).to)))) {
    throw fail(400, 'sync.renamed must be a list of { from, to } variable names');
  }
  return { fromVersion, generated: keys(o.generated, 'generated'), renamed: renamed as { from: string; to: string }[], removed: keys(o.removed, 'removed') };
}

export function snapshotRoutes(app: Hono<Env>, ctx: AppCtx) {
  const { db } = ctx;

  const envOf = (c: Ctx, binding: string | null, env = c.req.param('env') ?? '') => {
    if (!ENV.test(env)) throw fail(400, 'Environment name: letters, digits, . _ -', { code: 'invalid_env' });
    if (binding && binding !== env) throw fail(403, `Token is valid only for environment ${binding}`, { code: 'token_wrong_env', env: binding });
    return env;
  };

  app.get('/api/v1/projects/:p/fingerprint-key', async (c) => {
    const p = await ctx.project(c, 'env:report', c.req.query('env') ?? '');
    const env = envOf(c, p.principal.env, c.req.query('env') ?? '');
    const [row] = await db.select({ key: projects.fingerprintKey }).from(projects).where(and(eq(projects.organizationId, p.organizationId), eq(projects.id, p.id)));
    if (!row) throw fail(404, 'Project not found', { code: 'project_not_found' });
    await ctx.audit({ organizationId: p.organizationId, ...ctx.actor(c), action: 'fingerprint_key.read', projectId: p.id, env });
    return c.json({ key: envFingerprintKey(row.key, env).toString('hex'), env });
  });

  app.post('/api/v1/projects/:p/envs/:env/snapshots', bodyLimit({ maxSize: 512 * 1024, onError: () => { throw fail(413, 'Snapshot larger than 512 KB', { code: 'snapshot_too_large' }); } }), async (c) => {
    const p = await ctx.project(c, 'env:report', c.req.param('env'));
    const env = envOf(c, p.principal.env);
    const b = (await c.req.json().catch(() => undefined)) as Record<string, unknown> | undefined;
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw fail(400, 'Body must be a JSON object', { code: 'body_invalid' });
    const version = b.version === undefined || b.version === null ? null : String(b.version);
    if (version !== null && !isVersion(version)) throw fail(400, 'version must be a version such as 1.30.0');
    const host = b.host === undefined ? null : String(b.host).slice(0, 200);
    const items = parseItems(b.items);
    const sync = parseSync(b.sync);
    const at = ctx.now();
    await ctx.prepareAudit(at);
    const id = await db.transaction(async (tx) => {
      const [row] = await tx
        .insert(snapshots)
        .values({
          organizationId: p.organizationId,
          projectId: p.id,
          env,
          version,
          items,
          host,
          reportedByTokenId: p.principal.kind === 'token' ? p.principal.id : null,
          reportedByUserId: p.principal.kind === 'user' ? p.principal.id : null,
          createdAt: at,
        })
        .returning({ id: snapshots.id });
      await ctx.audit({ organizationId: p.organizationId, occurredAt: at, ...ctx.actor(c), action: 'snapshot', projectId: p.id, env, toVersion: version, host }, tx);
      if (sync) {
        const base = { organizationId: p.organizationId, occurredAt: at, ...ctx.actor(c), projectId: p.id, env, fromVersion: sync.fromVersion, toVersion: version, host };
        await ctx.audit({ ...base, action: 'sync' }, tx);
        for (const key of sync.generated) await ctx.audit({ ...base, action: 'generate', key }, tx);
        for (const r of sync.renamed) await ctx.audit({ ...base, action: 'rename', key: `${r.from} → ${r.to}` }, tx);
        for (const key of sync.removed) await ctx.audit({ ...base, action: 'remove', key }, tx);
      }
      return row?.id;
    });
    return c.json({ id, env, version, items: items.length }, 201);
  });

  const latest = async (organizationId: string, projectId: string, env: string) => {
    const [row] = await db
      .select({ id: snapshots.id, env: snapshots.env, version: snapshots.version, items: snapshots.items, host: snapshots.host, createdAt: snapshots.createdAt })
      .from(snapshots)
      .where(and(eq(snapshots.organizationId, organizationId), eq(snapshots.projectId, projectId), eq(snapshots.env, env)))
      .orderBy(desc(snapshots.createdAt), desc(snapshots.id))
      .limit(1);
    return row;
  };

  app.get('/api/v1/projects/:p/envs/:env/snapshots/latest', async (c) => {
    const p = await ctx.project(c, 'env:read', c.req.param('env'));
    const env = envOf(c, p.principal.env);
    const row = await latest(p.organizationId, p.id, env);
    if (!row) throw fail(404, 'No snapshot for this environment yet', { code: 'snapshot_not_found' });
    // SEC-06: fingerprints only for vault:reveal (see seesFingerprints in vault.ts) – states are enough for everyone else
    if (seesFingerprints(p, env)) return c.json(row);
    return c.json({ ...row, items: (row.items as SnapshotItem[]).map(({ key, state }) => ({ key, state })) });
  });

  /**
   * `envguard diff --reveal` records here BEFORE it shows values in the terminal (names only). A token bound to an
   * environment may record only that one. The CLI refuses to reveal when this call fails.
   */
  app.post('/api/v1/projects/:p/reveals', async (c) => {
    // recording what one saw needs only access to the project – any of these scopes
    const p = await ctx.project(c, ['manifest:read', 'env:read', 'env:report'], ANY_ENV);
    const b = (await c.req.json().catch(() => undefined)) as { envs?: unknown; keys?: unknown; host?: unknown } | undefined;
    const envs = Array.isArray(b?.envs) ? b.envs : [];
    const keys = Array.isArray(b?.keys) ? b.keys : [];
    if (!envs.length || envs.length > 2 || envs.some((e) => typeof e !== 'string' || !ENV.test(e))) throw fail(400, 'envs: one or two environment names');
    if (!keys.length || keys.length > 200 || keys.some((k) => typeof k !== 'string' || !KEY.test(k))) throw fail(400, 'keys: 1–200 variable names');
    if (p.principal.env && envs.some((e) => e !== p.principal.env)) throw fail(403, `Token is valid only for environment ${p.principal.env}`, { code: 'token_wrong_env' });
    // SEC-10: at most 200 distinct names per request. Not limited to keys the server knows: `diff --reveal` also shows
    // local-only variables and works before the first publish – the web marks the host of these rows as client-reported.
    const at = ctx.now();
    await ctx.prepareAudit(at);
    await db.transaction(async (tx) => {
      for (const env of envs as string[]) {
        for (const key of new Set(keys as string[])) {
          await ctx.audit({ organizationId: p.organizationId, occurredAt: at, ...ctx.actor(c), action: 'env.reveal', projectId: p.id, env, key, host: typeof b?.host === 'string' ? b.host.slice(0, 200) : null }, tx);
        }
      }
    });
    return c.json({ recorded: envs.length * new Set(keys).size }, 201);
  });

  /** Environments with their latest snapshot summary (overview, inspector). */
  app.get('/api/v1/projects/:p/envs', async (c) => {
    const p = await ctx.project(c, 'env:read', ANY_ENV);
    const rows = await db
      .selectDistinctOn([snapshots.env], { env: snapshots.env, version: snapshots.version, items: snapshots.items, host: snapshots.host, createdAt: snapshots.createdAt })
      .from(snapshots)
      .where(and(eq(snapshots.organizationId, p.organizationId), eq(snapshots.projectId, p.id)))
      .orderBy(snapshots.env, desc(snapshots.createdAt));
    const visible = rows.filter((r) => (!p.principal.env || r.env === p.principal.env) && p.can('env:read', r.env));
    return c.json({
      project: p.slug,
      envs: visible.map((r) => {
        const items = r.items as SnapshotItem[];
        return { env: r.env, version: r.version, host: r.host, reportedAt: r.createdAt, keys: items.length, missing: items.filter((i) => i.state === 'missing').map((i) => i.key) };
      }),
    });
  });
}
