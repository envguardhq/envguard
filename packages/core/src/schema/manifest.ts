/** Compiles a loaded schema into an immutable env.manifest.json (docs/ANALYSIS.md → Manifest a verziovanie). */
import { compareVersions, isVersion } from '../semver.js';
import type { Schema } from './load.js';
import type { Manifest } from './types.js';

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
    vars: schema.vars,
    migrations: [...schema.migrations].sort((a, b) => compareVersions(a.since, b.since)),
  };
  return { ...body, sha256: await manifestHash(body) };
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
  return { ...m, migrations: m.migrations ?? [] } as Manifest;
}
