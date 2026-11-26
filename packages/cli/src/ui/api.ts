/** JSON API for the local UI. Builds on the same core functions and drivers as the CLI. */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compareVersions, parseManifest, type Manifest } from '@envguard/core';
import { profileNames } from '../config.js';
import { configPath, type Context } from '../context.js';
import { openTarget } from '../target.js';
import { VERSION } from '../version.js';
import { ApiError, type ApiHandler } from './server.js';

export interface UiOptions {
  /** directories with older manifests (Release Diff); default: <project>/history */
  manifestDirs?: string[];
}

/** Project manifest + manifests found in the history directories, one per version, sorted by semver. */
export function listManifests(ctx: Context, opts: UiOptions): Manifest[] {
  const byVersion = new Map<string, Manifest>();
  const add = (file: string) => {
    try {
      const m = parseManifest(readFileSync(file, 'utf8'));
      if (!byVersion.has(m.version)) byVersion.set(m.version, m);
    } catch {
      // not a manifest – ignore
    }
  };
  const main = configPath(ctx, undefined, 'manifest', 'env.manifest.json');
  if (existsSync(main)) add(main);
  for (const dir of opts.manifestDirs ?? [join(ctx.root, 'history')]) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir).filter((n) => n.endsWith('.json')).sort()) add(join(dir, f));
  }
  return [...byVersion.values()].sort((a, b) => compareVersions(a.version, b.version));
}

export function createApi(ctx: Context, opts: UiOptions = {}): ApiHandler {
  const profiles = () =>
    profileNames(ctx.config.values).map((name) => {
      const t = openTarget(ctx, name); // describes only – nothing is read here
      return { name, target: t.driver.describe(), confirm: t.confirm, env: t.env };
    });

  return async ({ method, path }) => {
    if (method === 'GET' && path === '/api/info') {
      const manifests = listManifests(ctx, opts);
      const latest = manifests[manifests.length - 1];
      return {
        body: {
          cliVersion: VERSION,
          project: latest?.project ?? ctx.config.values.get('project')?.value ?? null,
          versions: manifests.map((m) => m.version),
          latest: latest?.version ?? null,
          profiles: profiles(),
        },
      };
    }
    throw new ApiError(404, `Unknown API endpoint: ${method} ${path}`);
  };
}
