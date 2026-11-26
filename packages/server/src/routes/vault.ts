/**
 * Vault API. Plaintext leaves the server only in two ways, both audited and `no-store`:
 * - reveal: a signed-in user with vault:reveal and a fresh 2FA confirmation (the page shows it for 30 s);
 * - sync: a token with vault:read bound to exactly the requested environment (never a session, never an unbound token).
 */
import { and, desc, eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { compareVersions, parseManifest } from '@envguard/core';
import { manifests, projects, snapshots, users, vaultValues } from '../db/schema.js';
import { fail, type AppCtx, type Ctx, type Env } from '../http.js';
import type { Vault } from '../vault/vault.js';
import type { SnapshotItem } from './snapshots.js';

async function body(c: Ctx): Promise<Record<string, unknown>> {
  const data = await c.req.json().catch(() => undefined);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw fail(400, 'Body must be a JSON object');
  return data as Record<string, unknown>;
}
const str = (v: unknown, name: string) => {
  if (typeof v !== 'string' || !v) throw fail(400, `${name} is required`);
  return v;
};

export function vaultRoutes(app: Hono<Env>, ctx: AppCtx, vault: Vault) {
  const { db } = ctx;

  app.get('/api/v1/vault', async (c) => {
    const u = ctx.user(c);
    const s = await vault.state(u.organizationId);
    const ps = await db.select({ slug: projects.slug, enabledAt: projects.vaultEnabledAt }).from(projects).where(eq(projects.organizationId, u.organizationId)).orderBy(projects.slug);
    return c.json({
      state: s.state,
      problem: s.problem ?? null,
      provider: vault.provider.describe(),
      backupMethod: s.config?.backupMethod ?? null,
      confirmedAt: s.config?.confirmedAt ?? null,
      lastRecoveryTestAt: s.config?.lastRecoveryTestAt ?? null,
      encryption: 'XChaCha20-Poly1305 (libsodium)',
      projects: ps.map((p) => ({ slug: p.slug, enabled: p.enabledAt !== null })),
    });
  });

  app.post('/api/v1/vault/setup/start', async (c) => {
    const u = ctx.user(c, 'system:manage');
    ctx.requireReauth(c);
    const b = (await c.req.json().catch(() => ({}))) as { method?: string };
    if (b.method !== undefined && b.method !== 'bundle' && b.method !== 'shamir') throw fail(400, 'method must be bundle (A) or shamir (B)');
    return c.json(await vault.startSetup(u.organizationId, u.id, (b.method as 'bundle' | 'shamir' | undefined) ?? 'bundle'));
  });

  app.post('/api/v1/vault/setup/confirm', async (c) => {
    const u = ctx.user(c, 'system:manage');
    ctx.requireReauth(c);
    const b = await body(c);
    const answers = b.answers && typeof b.answers === 'object' ? (b.answers as Record<string, string>) : {};
    await vault.confirmSetup(u.organizationId, u.id, str(b.setupId, 'setupId'), answers, typeof b.shares === 'string' ? b.shares : undefined);
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'vault.setup' });
    return c.json({ state: 'ready' });
  });

  app.post('/api/v1/vault/recovery-test', async (c) => {
    const u = ctx.user(c, 'system:manage');
    const b = await body(c);
    await vault.recoveryTest(u.organizationId, str(b.bundle, 'bundle'));
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'vault.recovery_test' });
    return c.json({ ok: true });
  });

  app.post('/api/v1/projects/:p/vault/enable', async (c) => {
    const p = await ctx.project(c, 'system:manage');
    ctx.user(c);
    ctx.requireReauth(c);
    await vault.enableProject(p.organizationId, p.id);
    await ctx.audit({ organizationId: p.organizationId, ...ctx.actor(c), action: 'vault.setup', projectId: p.id });
    return c.json({ enabled: true });
  });

  /** Paths with their latest version and whether each environment's last snapshot already has that value. */
  app.get('/api/v1/projects/:p/vault', async (c) => {
    const p = await ctx.project(c, 'vault:read');
    ctx.user(c);
    const rows = await db
      .select({ env: vaultValues.env, path: vaultValues.path, version: vaultValues.version, fingerprint: vaultValues.fingerprint, createdAt: vaultValues.createdAt, by: users.email })
      .from(vaultValues)
      .leftJoin(users, and(eq(users.organizationId, vaultValues.organizationId), eq(users.id, vaultValues.createdByUserId)))
      .where(and(eq(vaultValues.organizationId, p.organizationId), eq(vaultValues.projectId, p.id)))
      .orderBy(vaultValues.path, vaultValues.env, desc(vaultValues.version));
    const latest = rows.filter((r, i) => i === 0 || rows[i - 1]?.path !== r.path || rows[i - 1]?.env !== r.env);

    // which variables use which path (newest manifest) and what each environment reported last
    const ms = await db.select({ version: manifests.version, manifest: manifests.manifest }).from(manifests).where(and(eq(manifests.organizationId, p.organizationId), eq(manifests.projectId, p.id)));
    const newest = ms.sort((a, b) => compareVersions(a.version, b.version)).at(-1);
    const usedBy = new Map<string, string[]>();
    if (newest) {
      for (const [key, spec] of Object.entries(parseManifest(JSON.stringify(newest.manifest)).vars)) {
        const src = spec.source;
        if (typeof src === 'string' && src.startsWith('vault:')) usedBy.set(src.slice(6), [...(usedBy.get(src.slice(6)) ?? []), key]);
      }
    }
    const snaps = await db
      .selectDistinctOn([snapshots.env], { env: snapshots.env, items: snapshots.items, createdAt: snapshots.createdAt })
      .from(snapshots)
      .where(and(eq(snapshots.organizationId, p.organizationId), eq(snapshots.projectId, p.id)))
      .orderBy(snapshots.env, desc(snapshots.createdAt));
    const [proj] = await db.select({ enabledAt: projects.vaultEnabledAt }).from(projects).where(and(eq(projects.organizationId, p.organizationId), eq(projects.id, p.id)));
    return c.json({
      project: p.slug,
      enabled: proj?.enabledAt != null,
      manifestVersion: newest?.version ?? null,
      unused: [...usedBy.keys()].filter((path) => !latest.some((r) => r.path === path)).map((path) => ({ path, usedBy: usedBy.get(path) })),
      items: latest.map((r) => {
        const keys = usedBy.get(r.path) ?? [];
        const snap = snaps.find((s) => s.env === r.env);
        const seen = keys.map((k) => (snap?.items as SnapshotItem[] | undefined)?.find((i) => i.key === k)?.fingerprint).filter(Boolean);
        const deployed = !snap || !keys.length ? 'unknown' : seen.length && seen.every((f) => f === r.fingerprint) ? 'current' : 'stale';
        return { ...r, usedBy: keys, deployed };
      }),
    });
  });

  app.put('/api/v1/projects/:p/vault/value', async (c) => {
    const p = await ctx.project(c, 'vault:write');
    const u = ctx.user(c);
    const b = await body(c);
    const env = str(b.env, 'env');
    const path = str(b.path, 'path');
    if (typeof b.value !== 'string' || !b.value) throw fail(400, 'value is required');
    const r = await vault.write(p.organizationId, p.id, env, path, b.value, u.id);
    await ctx.audit({ organizationId: p.organizationId, ...ctx.actor(c), action: 'vault.write', projectId: p.id, env, key: path, toVersion: null });
    return c.json({ env, path, version: r.version, fingerprint: r.fingerprint });
  });

  app.get('/api/v1/projects/:p/vault/versions', async (c) => {
    const p = await ctx.project(c, 'vault:read');
    ctx.user(c);
    const env = str(c.req.query('env'), 'env');
    const path = str(c.req.query('path'), 'path');
    const rows = await db
      .select({ version: vaultValues.version, fingerprint: vaultValues.fingerprint, keyVersion: vaultValues.keyVersion, createdAt: vaultValues.createdAt, by: users.email })
      .from(vaultValues)
      .leftJoin(users, and(eq(users.organizationId, vaultValues.organizationId), eq(users.id, vaultValues.createdByUserId)))
      .where(and(eq(vaultValues.organizationId, p.organizationId), eq(vaultValues.projectId, p.id), eq(vaultValues.env, env), eq(vaultValues.path, path)))
      .orderBy(desc(vaultValues.version));
    return c.json({ env, path, versions: rows });
  });

  app.post('/api/v1/projects/:p/vault/rollback', async (c) => {
    const p = await ctx.project(c, 'vault:write');
    const u = ctx.user(c);
    const b = await body(c);
    const env = str(b.env, 'env');
    const path = str(b.path, 'path');
    const r = await vault.rollback(p.organizationId, p.id, env, path, Number(b.version), u.id);
    await ctx.audit({ organizationId: p.organizationId, ...ctx.actor(c), action: 'vault.rollback', projectId: p.id, env, key: path });
    return c.json({ version: r.version, fingerprint: r.fingerprint });
  });

  app.post('/api/v1/projects/:p/vault/reveal', async (c) => {
    const p = await ctx.project(c, 'vault:reveal');
    ctx.user(c);
    ctx.requireReauth(c);
    const b = await body(c);
    const env = str(b.env, 'env');
    const path = str(b.path, 'path');
    const r = await vault.read(p.organizationId, p.id, env, path, b.version === undefined ? undefined : Number(b.version));
    if (!r) throw fail(404, 'No such value');
    await ctx.audit({ organizationId: p.organizationId, ...ctx.actor(c), action: 'vault.reveal', projectId: p.id, env, key: path });
    return c.json({ value: r.value, version: r.version });
  });

  /** For `envguard sync`: values of the given paths for the token's own environment. */
  const syncEnv = (c: Ctx, p: { principal: { kind: string; env: string | null } }) => {
    const env = str(c.req.query('env'), 'env');
    if (p.principal.kind !== 'token') throw fail(403, 'Vault values for sync are read with a deploy token (vault:read for one environment)');
    if (!p.principal.env) throw fail(403, 'This token is not bound to an environment – vault:read needs one');
    if (p.principal.env !== env) throw fail(403, `Token is valid only for environment ${p.principal.env}`);
    const paths = c.req.queries('path') ?? [];
    if (!paths.length || paths.length > 100) throw fail(400, 'Pass 1–100 path parameters');
    return { env, paths };
  };

  app.get('/api/v1/projects/:p/vault/values', async (c) => {
    const p = await ctx.project(c, 'vault:read');
    const { env, paths } = syncEnv(c, p);
    const values: Record<string, string | null> = {};
    for (const path of paths) {
      const r = await vault.read(p.organizationId, p.id, env, path);
      values[path] = r?.value ?? null;
      if (r) await ctx.audit({ organizationId: p.organizationId, ...ctx.actor(c), action: 'vault.read', projectId: p.id, env, key: path });
    }
    return c.json({ env, values });
  });

  /** For `envguard check`: which paths have a value (no values, no audit). */
  app.get('/api/v1/projects/:p/vault/exists', async (c) => {
    const p = await ctx.project(c, 'vault:read');
    const { env, paths } = syncEnv(c, p);
    const rows = await db
      .selectDistinct({ path: vaultValues.path })
      .from(vaultValues)
      .where(and(eq(vaultValues.organizationId, p.organizationId), eq(vaultValues.projectId, p.id), eq(vaultValues.env, env)));
    const have = new Set(rows.map((r) => r.path));
    return c.json({ env, exists: Object.fromEntries(paths.map((x) => [x, have.has(x)])) });
  });
}

