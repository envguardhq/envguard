/**
 * Vault API. Plaintext leaves the server only in two ways, both audited and `no-store`:
 * - reveal: a signed-in user with vault:reveal and a fresh 2FA confirmation (the page shows it for 30 s);
 * - sync: a token with vault:read bound to exactly the requested environment (never a session, never an unbound token).
 * Writing and rollback also need a fresh 2FA confirmation (UX-03) and a value the newest manifest accepts, or force: true (QA-05).
 */
import { and, desc, eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { compareVersions, parseManifest, resolveSpec, validateValue, validateValueCode, type VarSpec } from '@envguardhq/core';
import { customers, manifests, projects, snapshots, users, vaultValues } from '../db/schema.js';
import { fail, type AppCtx, type Ctx, type Env, type ProjectAccess } from '../http.js';
import { ANY_ENV, visibleProjectIds } from '../access.js';
import { projectRefSql } from '../admin.js';
import { ROLE_PERMISSIONS } from '../auth.js';
import { enterpriseWritable, type EditionInfo } from '../edition.js';
import { PATH, type Vault } from '../vault/vault.js';
import type { SnapshotItem } from './snapshots.js';

async function body(c: Ctx): Promise<Record<string, unknown>> {
  const data = await c.req.json().catch(() => undefined);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw fail(400, 'Body must be a JSON object', { code: 'body_invalid' });
  return data as Record<string, unknown>;
}
/** SEC-09: a value version is a positive int4 – anything else is a 400, never a database error. */
const versionOf = (v: unknown): number => {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 2147483647) throw fail(400, 'version must be a positive integer', { code: 'invalid_version' });
  return v;
};
const str = (v: unknown, name: string) => {
  if (typeof v !== 'string' || !v) throw fail(400, `${name} is required`, { code: 'field_required', field: name });
  return v;
};

/**
 * SEC-06: whoever has env:report gets the environment's fingerprint key, so a fingerprint plus that key lets them test
 * guesses of weak secrets offline. Fingerprints are therefore shown only to principals who may reveal the value anyway.
 */
export const seesFingerprints = (p: Pick<ProjectAccess, 'can'>, env: string) => p.can('vault:reveal', env);

export function vaultRoutes(app: Hono<Env>, ctx: AppCtx, vault: Vault) {
  const { db } = ctx;

  /** The newest manifest of the project (or undefined). */
  const newestManifest = async (p: { id: string; organizationId: string }) => {
    const ms = await db.select({ version: manifests.version, manifest: manifests.manifest }).from(manifests).where(and(eq(manifests.organizationId, p.organizationId), eq(manifests.projectId, p.id)));
    return ms.sort((a, b) => compareVersions(a.version, b.version)).at(-1);
  };
  /**
   * QA-05: a value is checked against every variable of the newest manifest with `source: vault:<path>` (spec for `env`, as sync
   * does). Invalid → 422 unless `force` – the reasons come from core's validateValue and never contain the value.
   */
  const checkValue = async (p: { id: string; organizationId: string }, env: string, path: string, value: string, force: boolean) => {
    if (force) return;
    const newest = await newestManifest(p);
    if (!newest) return;
    const bad = Object.entries(parseManifest(JSON.stringify(newest.manifest)).vars)
      .filter(([, spec]) => spec.source === `vault:${path}`)
      .map(([key, spec]) => [key, resolveSpec(spec as VarSpec, env)] as const)
      .filter(([, spec]) => validateValueCode(spec, value) !== null);
    if (bad.length) {
      // reasons: English (API); problems: { code, params } for the web's reason_<code> texts (QA-08)
      throw fail(422, `The value is not valid for ${bad.map(([k]) => k).join(', ')} – send force: true to save it anyway`, {
        code: 'vault_value_invalid', variables: bad.map(([k]) => k), reasons: bad.map(([, s]) => validateValue(s, value)), problems: bad.map(([, s]) => validateValueCode(s, value)), manifestVersion: newest.version,
      });
    }
  };

  /** Can the admin set up backup C now, and if not why: licence, no ENVGUARD_KMS, or invalid ENVGUARD_KMS settings. */
  const kmsSetup = (edition: EditionInfo) => {
    const w = vault.wrapper;
    const reason = enterpriseWritable(edition) ?? (!w ? 'kms_not_configured' : w.misconfigured ? 'kms_misconfigured' : null);
    return { available: reason === null, reason, describe: w?.describe() ?? null };
  };

  app.get('/api/v1/vault', async (c) => {
    const u = ctx.user(c);
    // SEC-13: the vault's state, backup method and projects are not for every role (an Enterprise grant with vault:read counts)
    const granted = (await ctx.grants(c)).some((g) => ROLE_PERMISSIONS[g.role].includes('vault:read'));
    if (!u.permissions.has('vault:read') && !u.permissions.has('system:manage') && !granted) throw fail(403, 'Your role does not allow vault:read', { code: 'forbidden_permission', permission: 'vault:read' });
    const s = await vault.state(u.organizationId);
    const admin = u.permissions.has('system:manage'); // round 6: the key file path and lock reason are server internals
    const visible = await visibleProjectIds(db, u, ctx.edition().edition === 'enterprise');
    const ps = (
      await db
        .select({ id: projects.id, slug: projects.slug, ref: projectRefSql, enabledAt: projects.vaultEnabledAt, customer: customers.slug })
        .from(projects)
        .leftJoin(customers, and(eq(customers.organizationId, projects.organizationId), eq(customers.id, projects.customerId)))
        .where(eq(projects.organizationId, u.organizationId))
        .orderBy(projects.slug)
    ).filter((p) => visible === 'all' || visible.has(p.id));
    return c.json({
      state: s.state,
      problem: admin ? (s.problem ?? null) : null,
      lockReason: s.lockReason ?? null, // a machine reason, not secret: the web picks the right advice
      unlockedFrom: admin ? (s.unlockedFrom ?? null) : null,
      kmsProblem: admin ? (s.kmsProblem ?? null) : null,
      provider: admin ? (s.config?.backupMethod === 'kms' ? `${s.config.kmsProvider} KMS · ${s.config.kmsKeyRef}` : vault.provider.describe()) : null,
      backupMethod: s.config?.backupMethod ?? null,
      confirmedAt: s.config?.confirmedAt ?? null,
      lastRecoveryTestAt: s.config?.lastRecoveryTestAt ?? null,
      kms: admin && s.config?.backupMethod === 'kms' ? { provider: s.config.kmsProvider, keyRef: s.config.kmsKeyRef } : null,
      emergencyBundle: admin && s.config?.backupMethod === 'kms' ? s.config.emergencyBundle : null,
      kmsSetup: admin ? kmsSetup(ctx.edition()) : { available: false, reason: null, describe: null },
      encryption: 'XChaCha20-Poly1305 (libsodium)',
      projects: ps.map((p) => ({ slug: p.slug, ref: p.ref, enabled: p.enabledAt !== null, customer: p.customer })),
    });
  });

  app.post('/api/v1/vault/setup/start', async (c) => {
    const u = ctx.user(c, 'system:manage');
    ctx.requireReauth(c);
    const b = (await c.req.json().catch(() => ({}))) as { method?: string; emergencyBundle?: unknown };
    if (b.method !== undefined && b.method !== 'bundle' && b.method !== 'shamir' && b.method !== 'kms') throw fail(400, 'method must be bundle (A), shamir (B) or kms (C)', { code: 'invalid_method' });
    if (b.emergencyBundle !== undefined && typeof b.emergencyBundle !== 'boolean') throw fail(400, 'emergencyBundle must be true or false', { code: 'invalid_method' });
    if (b.method === 'kms') {
      const blocked = enterpriseWritable(ctx.edition());
      if (blocked) throw fail(403, blocked === 'license_expired' ? 'The licence has expired – KMS backup can be set up again after renewal' : 'KMS backup needs an Enterprise licence', { code: blocked });
    }
    return c.json(await vault.startSetup(u.organizationId, u.id, b.method ?? 'bundle', b.emergencyBundle === undefined ? {} : { emergencyBundle: b.emergencyBundle }));
  });

  app.post('/api/v1/vault/setup/confirm', async (c) => {
    const u = ctx.user(c, 'system:manage');
    ctx.requireReauth(c);
    const b = await body(c);
    const answers = b.answers && typeof b.answers === 'object' ? (b.answers as Record<string, string>) : {};
    await vault.confirmSetup(u.organizationId, u.id, str(b.setupId, 'setupId'), answers, typeof b.shares === 'string' ? b.shares : undefined);
    // backup C: the audit names the KMS key, never the key or the blob
    const kms = vault.wrapper && (await vault.state(u.organizationId)).config?.backupMethod === 'kms' ? { key: `${vault.wrapper.provider} ${vault.wrapper.keyRef}` } : {};
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'vault.setup', ...kms });
    return c.json({ state: 'ready' });
  });

  app.post('/api/v1/vault/recovery-test', async (c) => {
    const u = ctx.user(c, 'system:manage');
    const b = await body(c);
    await vault.recoveryTest(u.organizationId, str(b.bundle, 'bundle'));
    await ctx.audit({ organizationId: u.organizationId, ...ctx.actor(c), action: 'vault.recovery_test' });
    return c.json({ ok: true, code: 'recovery_key_matches', changed: false });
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
    const p = await ctx.project(c, 'vault:read', ANY_ENV);
    ctx.user(c);
    await vault.upgradeFingerprints(p.organizationId, p.id);
    const all = await db
      .select({ env: vaultValues.env, path: vaultValues.path, version: vaultValues.version, fingerprint: vaultValues.fingerprint, scheme: vaultValues.fingerprintScheme, createdAt: vaultValues.createdAt, by: users.email })
      .from(vaultValues)
      .leftJoin(users, and(eq(users.organizationId, vaultValues.organizationId), eq(users.id, vaultValues.createdByUserId)))
      .where(and(eq(vaultValues.organizationId, p.organizationId), eq(vaultValues.projectId, p.id)))
      .orderBy(vaultValues.path, vaultValues.env, desc(vaultValues.version));
    const rows = all.filter((r) => p.can('vault:read', r.env)); // an environment grant sees only its environments
    const latest = rows.filter((r, i) => i === 0 || rows[i - 1]?.path !== r.path || rows[i - 1]?.env !== r.env);

    // which variables use which path (newest manifest) and what each environment reported last
    const newest = await newestManifest(p);
    const usedBy = new Map<string, string[]>();
    if (newest) {
      for (const [key, spec] of Object.entries(parseManifest(JSON.stringify(newest.manifest)).vars)) {
        const src = spec.source;
        if (typeof src === 'string' && src.startsWith('vault:')) usedBy.set(src.slice(6), [...(usedBy.get(src.slice(6)) ?? []), key]);
      }
    }
    const snaps = await db
      .selectDistinctOn([snapshots.env], { env: snapshots.env, items: snapshots.items, scheme: snapshots.fingerprintScheme, createdAt: snapshots.createdAt })
      .from(snapshots)
      .where(and(eq(snapshots.organizationId, p.organizationId), eq(snapshots.projectId, p.id)))
      .orderBy(snapshots.env, desc(snapshots.createdAt));
    const [proj] = await db.select({ enabledAt: projects.vaultEnabledAt }).from(projects).where(and(eq(projects.organizationId, p.organizationId), eq(projects.id, p.id)));
    return c.json({
      project: p.ref,
      enabled: proj?.enabledAt != null,
      manifestVersion: newest?.version ?? null,
      unused: [...usedBy.keys()].filter((path) => !latest.some((r) => r.path === path)).map((path) => ({ path, usedBy: usedBy.get(path) })),
      items: latest.map(({ scheme, ...r }) => {
        const keys = usedBy.get(r.path) ?? [];
        const snap = snaps.find((s) => s.env === r.env);
        const seen = keys.map((k) => (snap?.items as SnapshotItem[] | undefined)?.find((i) => i.key === k)?.fingerprint).filter(Boolean);
        // fingerprints of different schemes (SEC-06: project key vs environment key) are never compared
        const deployed = !snap || !keys.length || snap.scheme !== scheme ? 'unknown' : seen.length && seen.every((f) => f === r.fingerprint) ? 'current' : 'stale';
        return { ...r, fingerprint: seesFingerprints(p, r.env) ? r.fingerprint : null, usedBy: keys, deployed };
      }),
    });
  });

  app.put('/api/v1/projects/:p/vault/value', async (c) => {
    const b = await body(c);
    const env = str(b.env, 'env');
    const p = await ctx.project(c, 'vault:write', env);
    const u = ctx.user(c);
    ctx.requireReauth(c);
    const path = str(b.path, 'path');
    if (typeof b.value !== 'string' || !b.value) throw fail(400, 'value is required', { code: 'field_required', field: 'value' });
    await checkValue(p, env, path, b.value, b.force === true);
    // SEC-39: a malformed path is refused here, not as an un-approvable four-eyes request
    if (!PATH.test(path)) throw fail(400, 'Path: letters, digits and . _ / - (e.g. payments/gateway)', { code: 'invalid_path' });
    const taken = await ctx.intercept({ kind: 'vault.write', c, organizationId: p.organizationId, projectId: p.id, env, path, value: b.value, userId: u.id });
    if (taken) return taken;
    const r = await vault.write(p.organizationId, p.id, env, path, b.value, u.id);
    await ctx.audit({ organizationId: p.organizationId, ...ctx.actor(c), action: 'vault.write', projectId: p.id, env, key: path, fromVersion: r.version > 1 ? String(r.version - 1) : null, toVersion: String(r.version) });
    return c.json({ env, path, version: r.version, fingerprint: r.fingerprint });
  });

  app.get('/api/v1/projects/:p/vault/versions', async (c) => {
    const env = str(c.req.query('env'), 'env');
    const p = await ctx.project(c, 'vault:read', env);
    ctx.user(c);
    const path = str(c.req.query('path'), 'path');
    await vault.upgradeFingerprints(p.organizationId, p.id);
    const rows = await db
      .select({ version: vaultValues.version, fingerprint: vaultValues.fingerprint, keyVersion: vaultValues.keyVersion, createdAt: vaultValues.createdAt, by: users.email })
      .from(vaultValues)
      .leftJoin(users, and(eq(users.organizationId, vaultValues.organizationId), eq(users.id, vaultValues.createdByUserId)))
      .where(and(eq(vaultValues.organizationId, p.organizationId), eq(vaultValues.projectId, p.id), eq(vaultValues.env, env), eq(vaultValues.path, path)))
      .orderBy(desc(vaultValues.version));
    return c.json({ env, path, versions: seesFingerprints(p, env) ? rows : rows.map((r) => ({ ...r, fingerprint: null })) });
  });

  app.post('/api/v1/projects/:p/vault/rollback', async (c) => {
    const b = await body(c);
    const env = str(b.env, 'env');
    const p = await ctx.project(c, 'vault:write', env);
    const u = ctx.user(c);
    ctx.requireReauth(c);
    const path = str(b.path, 'path');
    const target = versionOf(b.version);
    const old = await vault.read(p.organizationId, p.id, env, path, target);
    if (!old) throw fail(404, `Version ${b.version} not found`, { code: 'version_not_found' });
    await checkValue(p, env, path, old.value, b.force === true);
    // SEC-39: a malformed path is refused here, not as an un-approvable four-eyes request
    if (!PATH.test(path)) throw fail(400, 'Path: letters, digits and . _ / - (e.g. payments/gateway)', { code: 'invalid_path' });
    const taken = await ctx.intercept({ kind: 'vault.write', c, organizationId: p.organizationId, projectId: p.id, env, path, value: old.value, userId: u.id, rollbackOf: target });
    if (taken) return taken;
    // the restored value is stored as a new version (= the current one + 1)
    const r = await vault.write(p.organizationId, p.id, env, path, old.value, u.id);
    await ctx.audit({ organizationId: p.organizationId, ...ctx.actor(c), action: 'vault.rollback', projectId: p.id, env, key: path, fromVersion: String(r.version - 1), toVersion: String(target) });
    return c.json({ version: r.version, fingerprint: r.fingerprint });
  });

  app.post('/api/v1/projects/:p/vault/reveal', async (c) => {
    const b = await body(c);
    const env = str(b.env, 'env');
    const p = await ctx.project(c, 'vault:reveal', env);
    ctx.user(c);
    ctx.requireReauth(c);
    const path = str(b.path, 'path');
    const r = await vault.read(p.organizationId, p.id, env, path, b.version === undefined ? undefined : versionOf(b.version));
    if (!r) throw fail(404, 'No such value', { code: 'value_not_found' });
    await ctx.audit({ organizationId: p.organizationId, ...ctx.actor(c), action: 'vault.reveal', projectId: p.id, env, key: path, toVersion: String(r.version) });
    return c.json({ value: r.value, version: r.version });
  });

  /** For `envguard sync`: values of the given paths for the token's own environment. */
  const syncEnv = (c: Ctx, p: { principal: { kind: string; env: string | null } }) => {
    const env = str(c.req.query('env'), 'env');
    if (p.principal.kind !== 'token') throw fail(403, 'Vault values for sync are read with a deploy token (vault:read for one environment)', { code: 'deploy_token_required' });
    if (!p.principal.env) throw fail(403, 'This token is not bound to an environment – vault:read needs one', { code: 'token_env_unbound' });
    if (p.principal.env !== env) throw fail(403, `Token is valid only for environment ${p.principal.env}`, { code: 'token_wrong_env', env: p.principal.env });
    const paths = c.req.queries('path') ?? [];
    if (!paths.length || paths.length > 100) throw fail(400, 'Pass 1–100 path parameters', { code: 'invalid_paths' });
    return { env, paths };
  };

  app.get('/api/v1/projects/:p/vault/values', async (c) => {
    const p = await ctx.project(c, 'vault:read');
    const { env, paths } = syncEnv(c, p);
    // the CLI sends the manifest version it deploys (four-eyes: an approved release for a protected environment)
    const version = c.req.query('version') ?? null;
    const taken = await ctx.intercept({ kind: 'vault.read', c, organizationId: p.organizationId, projectId: p.id, env, version, paths });
    if (taken) return taken;
    const values: Record<string, string | null> = {};
    for (const path of paths) {
      const r = await vault.read(p.organizationId, p.id, env, path);
      values[path] = r?.value ?? null;
      if (r) await ctx.audit({ organizationId: p.organizationId, ...ctx.actor(c), action: 'vault.read', projectId: p.id, env, key: path, toVersion: String(r.version) });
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

