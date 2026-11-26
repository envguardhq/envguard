/** Compiles a loaded schema into an immutable env.manifest.json (docs/ANALYSIS.md → Manifest a verziovanie). */
import { compareVersions, isVersion } from '../semver.js';
import { varNameProblem, type Schema } from './load.js';
import type { Manifest, VarSpec } from './types.js';

export const MANIFEST_VERSION = 1;

/** JSON with object keys sorted recursively – stable input for hashing. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export interface ManifestMeta {
  project: string;
  version: string;
  gitSha?: string;
  /** ISO timestamp; passed in so that core stays deterministic. */
  createdAt: string;
}

/** Hash of the manifest content; `sha256` and `createdAt` are excluded so a rebuild of the same version hashes the same. */
export function manifestHash(m: Omit<Manifest, 'sha256'>): Promise<string> {
  const { createdAt: _c, ...content } = m as Manifest;
  const { sha256: _s, ...rest } = content;
  return sha256Hex(canonicalJson(rest));
}

export async function compileManifest(schema: Schema, meta: ManifestMeta): Promise<Manifest> {
  if (!isVersion(meta.version)) throw new Error(`Invalid version: ${JSON.stringify(meta.version)} (expected e.g. 1.30.0)`);
  if (!meta.project) throw new Error('Missing project name');
  const body: Omit<Manifest, 'sha256'> = {
    manifestVersion: MANIFEST_VERSION,
    project: meta.project,
    version: meta.version,
    ...(meta.gitSha ? { gitSha: meta.gitSha } : {}),
    createdAt: meta.createdAt,
    vars: nullProto(schema.vars),
    migrations: [...schema.migrations].sort((a, b) => compareVersions(a.since, b.since)),
  };
  return { ...body, sha256: await manifestHash(body) };
}

/** Copy without a prototype, so `vars[key]` never finds `constructor`, `toString`, … (SEC-18). */
function nullProto<T>(record: Record<string, T>): Record<string, T> {
  return Object.assign(Object.create(null) as Record<string, T>, record);
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/**
 * Shape check for a manifest from outside (file, registry). Unknown fields stay allowed (decision 3);
 * names and the version must be well-formed because they end up in a written .env.
 */
function shapeProblem(m: Record<string, unknown>): string | null {
  if (typeof m.project !== 'string') return 'project must be a string';
  if (typeof m.version !== 'string' || !isVersion(m.version)) return 'version is not a valid version';
  if (!isObject(m.vars)) return 'vars must be an object';
  for (const [key, spec] of Object.entries(m.vars)) {
    const problem = varNameProblem(key);
    if (problem) return `vars: ${JSON.stringify(key)}: ${problem}`;
    if (!isObject(spec) || typeof spec.kind !== 'string') return `vars.${key} must be an object with a kind`;
  }
  if (m.migrations === undefined) return null;
  if (!Array.isArray(m.migrations)) return 'migrations must be an array';
  for (const [i, x] of (m.migrations as unknown[]).entries()) {
    if (!isObject(x) || typeof x.since !== 'string' || !isVersion(x.since)) return `migrations[${i}] needs since: <version>`;
    if ('rename' in x && (varNameProblem(x.rename) || varNameProblem(x.to))) return `migrations[${i}]: rename and to must be variable names`;
    if ('remove' in x && varNameProblem(x.remove)) return `migrations[${i}]: remove must be a variable name`;
  }
  return null;
}

/** Reads env.manifest.json. Unknown fields are ignored; only a newer major `manifestVersion` is rejected. */
export function parseManifest(text: string): Manifest {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('Manifest is not valid JSON');
  }
  const m = data as Partial<Manifest> | null;
  const format = Number(m?.manifestVersion);
  if (!m || !Number.isFinite(format)) throw new Error('Manifest is missing manifestVersion');
  if (Math.floor(format) > MANIFEST_VERSION) {
    throw new Error(`Manifest format manifestVersion ${m.manifestVersion} is newer than supported (${MANIFEST_VERSION}); upgrade envguard`);
  }
  for (const field of ['project', 'version', 'vars'] as const) {
    if (m[field] === undefined) throw new Error(`Manifest is missing ${field}`);
  }
  const problem = shapeProblem(m as Record<string, unknown>);
  if (problem) throw new Error(`Invalid manifest: ${problem}`);
  return { ...m, vars: nullProto(m.vars as Record<string, VarSpec>), migrations: m.migrations ?? [] } as Manifest;
}
