/** JSON API for the local UI. Builds on the same core functions and drivers as the CLI. */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  changeAction, checkEnv, resolveSpec, compareEnvs, compareVersions, createFingerprinter, diffManifests, parse as parseEnv, parseManifest, readHeader,
  traceMigrations, type Manifest,
} from '@envguard/core';
import { profileNames } from '../config.js';
import { configPath, type Context } from '../context.js';
import { ExitCode } from '../exit-codes.js';
import { CliError } from '../io.js';
import { exitCodeOf } from '../commands/check.js';
import { openTarget } from '../target.js';
import { VERSION } from '../version.js';
import { ApiError, type ApiHandler } from './server.js';

const HTTP: Partial<Record<number, number>> = {
  [ExitCode.Usage]: 400,
  [ExitCode.InvalidValues]: 400,
  [ExitCode.SyncRequired]: 409,
  [ExitCode.ManifestNotFound]: 404,
  [ExitCode.TargetUnreachable]: 502,
};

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

/** `file:///home/x/app/.env` → `file:./.env` when the file is inside the project (shorter, like the design). */
export function displayTarget(ctx: Context, target: string): string {
  const prefix = `file://${ctx.root}/`;
  return target.startsWith(prefix) ? `file:./${target.slice(prefix.length)}` : target;
}

export function createApi(ctx: Context, opts: UiOptions = {}): ApiHandler {
  const profiles = () =>
    profileNames(ctx.config.values).map((name) => {
      try {
        const t = openTarget(ctx, name); // describes only – nothing is read here
        return { name, target: displayTarget(ctx, t.driver.describe()), confirm: t.confirm, env: t.env };
      } catch (e) {
        return { name, error: (e as Error).message }; // one broken profile must not break the UI
      }
    });

  const manifestFor = (version: string | null): Manifest => {
    const all = listManifests(ctx, opts);
    const m = version ? all.find((x) => compareVersions(x.version, version) === 0) : all[all.length - 1];
    if (!m) throw new ApiError(404, version ? `Manifest ${version} not found` : 'No manifest found – run envguard export');
    return m;
  };

  /** `from` defaults to the version before `to`; `profile` picks the environment for `env` overrides. */
  const releaseDiff = (fromVersion: string | null, toVersion: string | null, profile: string | null) => {
    const to = manifestFor(toVersion);
    const older = listManifests(ctx, opts).filter((m) => compareVersions(m.version, to.version) < 0);
    const from = fromVersion ? manifestFor(fromVersion) : older[older.length - 1];
    if (!from) throw new ApiError(400, `No version older than ${to.version} to compare with`);
    if (compareVersions(from.version, to.version) > 0) throw new ApiError(400, `Cannot diff backwards: ${from.version} is newer than ${to.version}`);
    const env = profile ? openTarget(ctx, profile).env : undefined;
    const resolved = (m: Manifest, key: string) => (m.vars[key] ? resolveSpec(m.vars[key], env) : undefined);
    const diff = diffManifests(from, to);
    const changes = diff.changes.map((ch) => {
      const spec = ch.type === 'removed' ? from.vars[ch.key] : to.vars[ch.key];
      const before = resolved(from, ch.type === 'renamed' ? (ch.from as string) : ch.key);
      return { ...ch, action: changeAction(ch, resolved(to, ch.key), before), spec: spec ?? null };
    });
    const count = (a: string) => changes.filter((c) => c.action === a).length;
    return { ...diff, changes, actions: { auto: count('auto'), decision: count('decision'), external: count('external'), none: count('none') } };
  };

  /** Reads both targets; secrets only as SET + a fingerprint with a one-time key for this comparison. */
  const compare = async (leftName: string, rightName: string) => {
    const manifest = manifestFor(null);
    const left = openTarget(ctx, leftName);
    const right = openTarget(ctx, rightName);
    const [l, r] = await Promise.all([left.driver.read(), right.driver.read()]);
    const [ld, rd] = [parseEnv(l.text), parseEnv(r.text)];
    const items = await compareEnvs(ld, rd, { manifest, fingerprint: await createFingerprinter() });
    const trace = traceMigrations(items.filter((i) => !manifest.vars[i.key]).map((i) => i.key), manifest.migrations);
    const renamedTo = new Map([...trace.renamed].map(([to, r]) => [r.from, to]));
    const check = checkEnv(manifest, rd, { env: right.env, defaults: right.defaults });
    const side = (t: typeof left, read: typeof l, doc: typeof ld) => ({
      profile: t.name, target: displayTarget(ctx, t.driver.describe()), exists: read.exists, version: readHeader(doc)?.version ?? null, confirm: t.confirm,
    });
    return {
      manifestVersion: manifest.version,
      left: side(left, l, ld),
      right: side(right, r, rd),
      items: items.map((i) => ({
        ...i,
        since: manifest.vars[i.key]?.since ?? null,
        removedSince: manifest.vars[i.key] ? null : (trace.removed.get(i.key)?.since ?? null),
        renamedTo: manifest.vars[i.key] ? null : (renamedTo.get(i.key) ?? null),
      })),
      rightCheck: {
        exitCode: exitCodeOf(check, false),
        summary: check.summary,
        needsInput: check.needsInput,
        missing: check.items.filter((i) => i.status === 'missing').map((i) => i.key),
        renamed: check.items.filter((i) => i.status === 'rename').map((i) => ({ from: i.from, to: i.key })),
        deprecated: check.items.filter((i) => i.status === 'deprecated').map((i) => i.key),
        invalid: check.items.filter((i) => i.status === 'invalid').map((i) => i.key),
      },
    };
  };

  const handle: ApiHandler = async ({ method, path, query }) => {
    if (method === 'GET' && path === '/api/release-diff') return { body: releaseDiff(query.get('from'), query.get('to'), query.get('profile')) };
    if (method === 'GET' && path === '/api/compare') {
      const leftName = query.get('left') ?? 'local';
      const rightName = query.get('right');
      if (!rightName) throw new ApiError(400, 'Missing ?right=<profile>');
      return { body: await compare(leftName, rightName) };
    }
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

  return async (req) => {
    try {
      return await handle(req);
    } catch (e) {
      if (e instanceof CliError) throw new ApiError(HTTP[e.code] ?? 500, e.message);
      throw e;
    }
  };
}
