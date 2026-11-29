/** JSON API for the local UI. Builds on the same core functions and drivers as the CLI. */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  annotateDiff, checkEnv, compileManifest, DiffBackwardsError, loadSchema, redactSensitiveDefaults, resolveSpec, compareEnvs, compareVersions, createFingerprinter, diffManifests, parse as parseEnv, parseManifest, readHeader,
  isSensitive, traceMigrations, validateValue, validateValueCode, type Manifest,
} from '@envguardhq/core';
import { profileNames } from '../config.js';
import { configPath, schemaPath, type Context } from '../context.js';
import { ExitCode } from '../exit-codes.js';
import { CliError } from '../io.js';
import { exitCodeOf } from '../commands/check.js';
import { buildSync, generatedValues, prepareSync, writeSync, type PreparedSync, type Removed, type SyncSettings } from '../sync-core.js';
import { randomBytes } from 'node:crypto';
import { basename } from 'node:path';
import { openTarget, type Target } from '../target.js';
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

interface StoredPlan {
  target: Target;
  manifest: Manifest;
  prepared: PreparedSync;
  settings: SyncSettings;
  created: number;
}
const PLAN_TTL_MS = 10 * 60 * 1000;
const MAX_PLANS = 20;

export type UiApi = ApiHandler & { dispose(): void };

export function createApi(ctx: Context, opts: UiOptions = {}): UiApi {
  /** Sync plans hold the file content (with secrets) – random ids, short TTL, small cap, cleared on dispose(). */
  const plans = new Map<string, StoredPlan>();
  const prune = () => {
    const now = Date.now();
    for (const [id, p] of plans) if (now - p.created > PLAN_TTL_MS) plans.delete(id);
    while (plans.size >= MAX_PLANS) plans.delete(plans.keys().next().value as string);
  };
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
    if (compareVersions(from.version, to.version) > 0) {
      const e = new DiffBackwardsError(from.version, to.version);
      throw new ApiError(400, e.message, { code: e.code, from: e.from, to: e.to });
    }
    return annotateDiff(from, to, profile ? openTarget(ctx, profile).env : undefined);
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

  const syncPlan = async (profile: unknown) => {
    if (typeof profile !== 'string') throw new ApiError(400, 'Missing profile');
    const target = openTarget(ctx, profile);
    const manifest = manifestFor(null);
    const settings: SyncSettings = { env: target.env, defaults: target.defaults };
    const prepared = await prepareSync(target, manifest, settings);
    prune();
    const planId = randomBytes(16).toString('base64url');
    plans.set(planId, { target, manifest, prepared, settings, created: Date.now() });
    const { plan, doc } = prepared;
    const pending = plan.renames.length + plan.removals.length + plan.generate.length + plan.ask.length + plan.updateDefaults.length;
    return {
      planId,
      profile,
      target: displayTarget(ctx, target.driver.describe()),
      confirm: target.confirm,
      fromVersion: plan.fromVersion ?? null,
      toVersion: plan.toVersion,
      upToDate: pending === 0 && readHeader(doc)?.version === manifest.version,
      renames: plan.renames,
      removals: plan.removals,
      removedAction: plan.removedAction,
      generate: plan.generate.map((g) => ({ key: g.key, generate: g.spec.generate, label: g.spec.label ?? null })),
      ask: plan.ask.map((a) => ({
        key: a.key, kind: a.spec.kind, reason: a.reason, message: a.message ?? null, label: a.spec.label ?? null, hint: a.spec.hint ?? null,
        placeholder: a.spec.placeholder ?? null, options: a.spec.options ?? null, pattern: a.spec.pattern ?? null,
        default: isSensitive(a.spec) ? null : (a.default ?? null), sensitive: isSensitive(a.spec),
      })),
      updateDefaults: plan.updateDefaults,
      invalidLines: plan.invalidLines,
    };
  };

  const syncApply = async (body: unknown) => {
    const b = (body ?? {}) as { planId?: unknown; answers?: unknown; updateDefaults?: unknown; removed?: unknown; confirm?: unknown };
    const stored = typeof b.planId === 'string' ? plans.get(b.planId) : undefined;
    if (!stored || Date.now() - stored.created > PLAN_TTL_MS) throw new ApiError(410, 'This sync plan expired – load it again');
    const { plan } = stored.prepared;
    const answers = (b.answers ?? {}) as Record<string, unknown>;
    if (typeof answers !== 'object' || Array.isArray(answers)) throw new ApiError(400, 'answers must be an object');
    const asked = new Map(plan.ask.map((a) => [a.key, a]));
    for (const [k, val] of Object.entries(answers)) {
      if (!asked.has(k)) throw new ApiError(400, `Unknown answer: ${k}`);
      if (typeof val !== 'string') throw new ApiError(400, `Answer for ${k} must be a string`);
    }
    const missing = plan.ask.filter((a) => answers[a.key] === undefined).map((a) => a.key);
    if (missing.length) throw new ApiError(400, `Needs input: ${missing.join(', ')}`);
    for (const a of plan.ask) {
      const problem = validateValueCode(a.spec, answers[a.key] as string);
      // code + problem ({ code, params }, never the value) let the web translate it (QA-08)
      if (problem) throw new ApiError(400, `Invalid value for ${a.key}: ${validateValue(a.spec, answers[a.key] as string)}`, { code: 'answer_invalid', key: a.key, problem });
    }
    const updates = Array.isArray(b.updateDefaults) ? b.updateDefaults : [];
    const offered = new Map(plan.updateDefaults.map((u) => [u.key, u.to]));
    if (updates.some((k) => typeof k !== 'string' || !offered.has(k))) throw new ApiError(400, 'updateDefaults may only list keys offered by the plan');
    if (b.removed !== undefined && !['comment', 'remove', 'keep'].includes(b.removed as string)) throw new ApiError(400, 'removed must be comment, remove or keep');
    const name = stored.target.name;
    if (stored.target.confirm && b.confirm !== name) throw new ApiError(400, `Profile ${name} requires confirmation: type ${name}`);

    plans.delete(b.planId as string); // one write per plan
    if (b.removed) plan.removedAction = b.removed as Removed;
    const values: Record<string, string> = { ...generatedValues(plan, {}) };
    for (const a of plan.ask) values[a.key] = answers[a.key] as string;
    for (const k of updates as string[]) values[k] = offered.get(k) as string;
    const where = stored.target.driver.describe();
    const built = buildSync(stored.prepared, stored.manifest, values, {}, stored.settings, ctx.io.now(), where);
    if (!built.changed) return { ok: true, written: false };
    const result = await writeSync(stored.target, stored.prepared, built.text, stored.manifest, stored.settings);
    return {
      ok: true,
      written: true,
      backup: result.backupPath ? basename(result.backupPath) : null,
      check: { exitCode: result.code, summary: result.check.summary },
    };
  };

  const handle: ApiHandler = async ({ method, path, query, body }) => {
    if (method === 'POST' && path === '/api/sync/plan') return { body: await syncPlan((body as { profile?: unknown } | undefined)?.profile) };
    if (method === 'POST' && path === '/api/sync/apply') {
      try {
        return { body: await syncApply(body) };
      } catch (e) {
        // the file changed since the plan, or the edit would be unsafe: ask for a fresh plan
        if (e instanceof CliError && e.code === ExitCode.Unexpected) throw new ApiError(409, e.message);
        throw e;
      }
    }
    if (method === 'GET' && path === '/api/release-diff') return { body: releaseDiff(query.get('from'), query.get('to'), query.get('profile')) };
    if (method === 'GET' && path === '/api/compare') {
      const leftName = query.get('left') ?? 'local';
      const rightName = query.get('right');
      if (!rightName) throw new ApiError(400, 'Missing ?right=<profile>');
      return { body: await compare(leftName, rightName) };
    }
    if (method === 'GET' && path === '/api/schema') {
      // never opens a target or the registry; secret defaults are redacted before they leave the process
      const manifests = listManifests(ctx, opts);
      const latest = manifests[manifests.length - 1];
      let working: Manifest | null = null;
      let workingErrors: { line: number; col: number; path: string; message: string }[] = [];
      const file = schemaPath(ctx);
      if (existsSync(file)) {
        const loaded = loadSchema(readFileSync(file, 'utf8'));
        workingErrors = loaded.errors.map(({ line, col, path, message }) => ({ line, col, path, message }));
        if (!workingErrors.length) {
          // `||`: an empty `project =` must fall back instead of making compileManifest throw
          const project = ctx.config.values.get('project')?.value || latest?.project || 'local';
          working = redactSensitiveDefaults(await compileManifest(loaded.schema, { project, version: latest?.version ?? '0.0.0', createdAt: ctx.io.now().toISOString() }));
        }
      }
      return { body: { manifests: manifests.map(redactSensitiveDefaults), working, workingErrors } };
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
          schemaWorking: existsSync(schemaPath(ctx)),
          profiles: profiles(),
        },
      };
    }
    throw new ApiError(404, `Unknown API endpoint: ${method} ${path}`);
  };

  const api: ApiHandler = async (req) => {
    try {
      return await handle(req);
    } catch (e) {
      if (e instanceof CliError) throw new ApiError(HTTP[e.code] ?? 500, e.message);
      throw e;
    }
  };
  return Object.assign(api, { dispose: () => plans.clear() });
}
