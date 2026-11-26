/**
 * Talking to envguard-server (the registry). URL from `registry` and token from `token` in the .envguardrc cascade
 * (~/.envguardrc, ENVGUARD_REGISTRY / ENVGUARD_TOKEN, --registry). The token never appears in output or errors.
 * Exit codes: unreachable → 6, 401/403 → 8, manifest/version not found → 7.
 */
import { hostname } from 'node:os';
import { createFingerprinter, entriesOf, getValue, parseManifest, type EnvDocument, type Manifest } from '@envguard/core';
import type { Context } from './context.js';
import { ExitCode } from './exit-codes.js';
import { CliError } from './io.js';

export interface Registry {
  url: string;
  token: string;
  fetch: typeof fetch;
}

/** `https://envguard.firma.sk/x` → `//envguard.firma.sk/x/` (the npm-style key prefix, always with a trailing slash). */
export const registryKey = (url: string) => `//${url.replace(/^https?:\/\//, '').replace(/\/*$/, '/')}`;

/**
 * The token for a registry (docs/ANALYSIS.md → Kaskádová konfigurácia): ENVGUARD_TOKEN wins (CI); otherwise the
 * npm-style `//host/path/:_authToken` whose path is the longest prefix of the registry URL; otherwise a plain `token`.
 */
export function tokenFor(ctx: Context, url: string): string | undefined {
  const plain = ctx.config.values.get('token');
  if (plain?.origin.startsWith('env:')) return plain.value;
  const want = registryKey(url);
  let best: { len: number; value: string } | undefined;
  for (const [key, v] of ctx.config.values) {
    if (!key.startsWith('//') || !key.endsWith(':_authToken')) continue;
    const prefix = key.slice(0, -':_authToken'.length).replace(/\/*$/, '/');
    if (want.startsWith(prefix) && (!best || prefix.length > best.len)) best = { len: prefix.length, value: v.value };
  }
  return best?.value ?? plain?.value;
}

/** The configured registry, or undefined when there is no URL. A URL without a token is a usage error. */
export function registryOf(ctx: Context): Registry | undefined {
  const url = ctx.config.values.get('registry')?.value;
  if (!url) return undefined;
  if (!/^https?:\/\//.test(url)) throw new CliError(ExitCode.Usage, `registry must be an http(s) URL (got ${url})`);
  const token = tokenFor(ctx, url);
  if (!token) throw new CliError(ExitCode.AuthFailed, 'No token for the registry: run envguard login, or set ENVGUARD_TOKEN');
  return { url: url.replace(/\/+$/, ''), token, fetch: ctx.io.fetch ?? globalThis.fetch };
}

export async function call<T>(reg: Registry, method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await reg.fetch(`${reg.url}${path}`, {
      method,
      headers: { Authorization: `Bearer ${reg.token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    throw new CliError(ExitCode.TargetUnreachable, `Registry ${reg.url} is not reachable (${(e as Error).name === 'TimeoutError' ? 'timeout' : ((e as { cause?: { code?: string } }).cause?.code ?? (e as Error).message)})`);
  }
  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = {};
  }
  const error = (data as { error?: unknown }).error;
  const msg = typeof error === 'string' ? error : `HTTP ${res.status}`;
  if (res.status === 401 || res.status === 403) throw new CliError(ExitCode.AuthFailed, `Registry refused the token: ${msg}`);
  if (res.status === 404) throw new CliError(ExitCode.ManifestNotFound, `Registry: ${msg}`);
  if (res.status === 423) throw new CliError(ExitCode.TargetUnreachable, `Registry: ${msg}`);
  if (!res.ok) throw new CliError(res.status >= 500 ? ExitCode.TargetUnreachable : ExitCode.Usage, `Registry: ${msg}`);
  return (path.includes('/manifests/') && method === 'GET' ? text : data) as T;
}

const p = (project: string) => `/api/v1/projects/${encodeURIComponent(project)}`;

/** A manifest from the registry; without a version the newest one. */
export async function fetchManifest(reg: Registry, project: string, version?: string): Promise<Manifest> {
  let v = version;
  if (!v) {
    const list = await call<{ versions: { version: string }[] }>(reg, 'GET', `${p(project)}/manifests`);
    v = list.versions.at(-1)?.version;
    if (!v) throw new CliError(ExitCode.ManifestNotFound, `Registry has no manifest for ${project} yet (envguard export --publish)`);
  }
  const text = await call<string>(reg, 'GET', `${p(project)}/manifests/${encodeURIComponent(v)}`);
  return parseManifest(text);
}

export async function publishManifest(reg: Registry, project: string, text: string): Promise<{ created: boolean; version: string }> {
  return call(reg, 'POST', `${p(project)}/manifests`, text);
}

/** Sends key + state + HMAC fingerprint (project key, computed here) – never a value. */
export interface SyncSummary {
  fromVersion?: string;
  generated: string[];
  renamed: { from: string; to: string }[];
  removed: string[];
}

export async function reportSnapshot(reg: Registry, project: string, env: string, doc: EnvDocument, manifest: Manifest, sync?: SyncSummary): Promise<number> {
  const { key } = await call<{ key: string }>(reg, 'GET', `${p(project)}/fingerprint-key`);
  const fp = await createFingerprinter(Uint8Array.from(Buffer.from(key, 'hex')));
  const values = new Map([...entriesOf(doc).keys()].map((k) => [k, getValue(doc, k)]));
  const keys = [...new Set([...Object.keys(manifest.vars), ...values.keys()])].filter((k) => /^[A-Za-z_][A-Za-z0-9_.]{0,199}$/.test(k)).sort();
  const items = await Promise.all(
    keys.map(async (k) => {
      const v = values.get(k);
      if (v === undefined) return { key: k, state: 'missing' };
      if (v === '') return { key: k, state: 'empty' };
      return { key: k, state: 'set', fingerprint: await fp(v) };
    }),
  );
  await call(reg, 'POST', `${p(project)}/envs/${encodeURIComponent(env)}/snapshots`, { version: manifest.version, host: hostname(), items, ...(sync ? { sync } : {}) });
  return items.length;
}

/** Variables whose value comes from the vault (`source: vault:<path>`). */
export function vaultSources(manifest: Manifest, keys: Iterable<string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const k of keys) {
    const src = manifest.vars[k]?.source;
    if (typeof src === 'string' && src.startsWith('vault:') && src.length > 6) out.set(k, src.slice(6));
  }
  return out;
}

const query = (env: string, paths: string[]) => `?env=${encodeURIComponent(env)}${paths.map((x) => `&path=${encodeURIComponent(x)}`).join('')}`;

/** Which paths have a value for this environment (no values). */
export async function vaultExists(reg: Registry, project: string, env: string, paths: string[]): Promise<Record<string, boolean>> {
  return (await call<{ exists: Record<string, boolean> }>(reg, 'GET', `${p(project)}/vault/exists${query(env, paths)}`)).exists;
}

/** Values for `sync` – held in memory only, never printed. A token bound to this environment is required. */
export async function vaultValues(reg: Registry, project: string, env: string, paths: string[]): Promise<Record<string, string | null>> {
  return (await call<{ values: Record<string, string | null> }>(reg, 'GET', `${p(project)}/vault/values${query(env, paths)}`)).values;
}

/**
 * The registry to read the vault from, or undefined when this run does not use the vault: no registry, no token,
 * or a token without vault:read. The vault is optional (docs/ANALYSIS.md → Vault): without vault:read sync asks
 * for the value as before. Only a token that has vault:read and is then refused, locked or unreachable stops a sync.
 */
export async function vaultAccess(ctx: Context): Promise<Registry | undefined> {
  const url = ctx.config.values.get('registry')?.value;
  if (!url || !/^https?:\/\//.test(url) || !tokenFor(ctx, url)) return undefined;
  const reg = registryOf(ctx);
  if (!reg) return undefined;
  const who = await call<{ kind: string; scopes?: string[] }>(reg, 'GET', '/api/v1/whoami');
  return who.kind === 'token' && who.scopes?.includes('vault:read') ? reg : undefined;
}
