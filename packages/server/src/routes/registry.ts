/** Manifest registry: publish (immutable versions), list (semver), detail, release diff. */
import { and, eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { compareVersions, diffManifests, isVersion, manifestHash, parseManifest, type Manifest } from '@envguardhq/core';
import { manifests } from '../db/schema.js';
import { fail, isUniqueViolation, type AppCtx, type Env } from '../http.js';

/** Everything a published manifest must pass: format, shape, version and its own sha256. */
export async function checkManifest(text: string): Promise<Manifest> {
  const m = parseManifest(text); // format, shape and version (core, shared with the CLI)
  if ((await manifestHash(m)) !== m.sha256) throw new Error('Manifest sha256 does not match its content (re-run envguard export)');
  return m;
}

export function registryRoutes(app: Hono<Env>, ctx: AppCtx) {
  const { db } = ctx;
  async function loadManifest(organizationId: string, projectId: string, version: string): Promise<Manifest> {
    const [row] = await db
      .select({ manifest: manifests.manifest })
      .from(manifests)
      .where(and(eq(manifests.organizationId, organizationId), eq(manifests.projectId, projectId), eq(manifests.version, version)))
      .limit(1);
    if (!row) throw fail(404, `Manifest ${version} not found`, { code: 'manifest_not_found' });
    return parseManifest(JSON.stringify(row.manifest));
  }

  app.post('/api/v1/projects/:p/manifests', bodyLimit({ maxSize: 1024 * 1024, onError: () => { throw fail(413, 'Manifest larger than 1 MB', { code: 'manifest_too_large' }); } }), async (c) => {
    const p = await ctx.project(c, 'manifest:publish');
    if (!(c.req.header('content-type') ?? '').startsWith('application/json')) throw fail(415, 'Content-Type must be application/json', { code: 'content_type_invalid' });
    const text = await c.req.text();
    let m: Manifest;
    try {
      m = await checkManifest(text);
    } catch (e) {
      throw fail(400, (e as Error).message, { code: 'manifest_invalid' });
    }
    // the :p path decides the project; a manifest named by the bare slug (before clients) stays valid
    if (m.project !== p.ref && m.project !== p.slug) throw fail(400, `Manifest is for project ${JSON.stringify(m.project)}, not ${p.ref}`, { code: 'manifest_wrong_project' });

    const at = ctx.now();
    await ctx.prepareAudit(at);
        try {
      await db.transaction(async (tx) => {
        await tx.insert(manifests).values({
          organizationId: p.organizationId,
          projectId: p.id,
          version: m.version,
          manifest: JSON.parse(text) as unknown, // as published: unknown fields survive
          sha256: m.sha256,
          gitSha: m.gitSha ?? null,
          publishedByTokenId: p.principal.kind === 'token' ? p.principal.id : null,
          publishedAt: at,
        });
        await ctx.audit({ organizationId: p.organizationId, occurredAt: at, ...ctx.actor(c), action: 'publish', projectId: p.id, toVersion: m.version }, tx);
      });
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      const [existing] = await db
        .select({ sha256: manifests.sha256 })
        .from(manifests)
        .where(and(eq(manifests.organizationId, p.organizationId), eq(manifests.projectId, p.id), eq(manifests.version, m.version)));
      if (existing?.sha256 !== m.sha256) throw fail(409, `Version ${m.version} is already published with different content – manifests are immutable, publish a new version`, { code: 'manifest_conflict' });
      return c.json({ project: p.slug, version: m.version, sha256: m.sha256, created: false }, 200);
    }
    return c.json({ project: p.slug, version: m.version, sha256: m.sha256, created: true }, 201);
  });

  app.get('/api/v1/projects/:p/manifests', async (c) => {
    const p = await ctx.project(c, 'manifest:read');
    const rows = await db
      .select({ version: manifests.version, sha256: manifests.sha256, gitSha: manifests.gitSha, publishedAt: manifests.publishedAt })
      .from(manifests)
      .where(and(eq(manifests.organizationId, p.organizationId), eq(manifests.projectId, p.id)));
    // ponytail: sorted in memory; add a semver sort-key column when lists need paging
    rows.sort((a, b) => compareVersions(a.version, b.version));
    return c.json({ project: p.slug, versions: rows });
  });

  app.get('/api/v1/projects/:p/manifests/:version', async (c) => {
    const p = await ctx.project(c, 'manifest:read');
    const [row] = await db
      .select({ manifest: manifests.manifest })
      .from(manifests)
      .where(and(eq(manifests.organizationId, p.organizationId), eq(manifests.projectId, p.id), eq(manifests.version, c.req.param('version'))))
      .limit(1);
    if (!row) throw fail(404, `Manifest ${c.req.param('version')} not found`, { code: 'manifest_not_found' });
    return c.json(row.manifest as object);
  });

  app.get('/api/v1/projects/:p/diff', async (c) => {
    const p = await ctx.project(c, 'manifest:read');
    const from = c.req.query('from');
    const to = c.req.query('to');
    if (!from || !to) throw fail(400, 'Query parameters from and to are required', { code: 'versions_required' });
    if (!isVersion(from) || !isVersion(to)) throw fail(400, 'from and to must be versions such as 1.30.0', { code: 'version_invalid' });
    if (compareVersions(from, to) > 0) throw fail(400, `Cannot diff backwards: ${from} is newer than ${to}`, { code: 'diff_backwards', from, to });
    const [a, b] = [await loadManifest(p.organizationId, p.id, from), await loadManifest(p.organizationId, p.id, to)];
    return c.json(diffManifests(a, b));
  });

}
