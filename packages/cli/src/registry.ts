/**
 * Talking to envguard-server (the registry). URL from `registry` and token from `token` in the .envguardrc cascade
 * (~/.envguardrc, ENVGUARD_REGISTRY / ENVGUARD_TOKEN, --registry). The token never appears in output or errors.
 * Exit codes: unreachable → 6, 401/403 → 8, manifest/version not found → 7.
 */
import { hostname } from 'node:os';
import { createFingerprinter, entriesOf, getValue, parseManifest, parseProjectRef, type EnvDocument, type Manifest } from '@envguardhq/core';
import type { Context } from './context.js';
import { ExitCode } from './exit-codes.js';
import { CliError } from './io.js';

export interface Registry {
  url: string;
  token: string;
  fetch: typeof fetch;
  /** Soft notices (called on every occurrence; registryOf dedupes per run); stderr only, never stdout. */
  warn?: (message: string) => void;
}

/** Messages already shown in this run – several Registry objects (check, then sync, …) share the one-time notice. */
const warned = new WeakMap<Context, Set<string>>();

/** Text from the server as it may reach a terminal: without C0/C1 control characters (a hostile registry could retitle, erase or fake output). */
export const printable = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f]/g, '');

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

/**
 * The token is sent only over https://, plain http:// only to this machine (local docker: http://localhost:8080).
 * Anything else is a usage error (exit 2) – a cloned project .envguardrc must not send a token over the network in clear.
 */
export function checkRegistryUrl(url: string): void {
  let u: URL | undefined;
  try {
    u = /^https?:\/\//i.test(url) ? new URL(url) : undefined;
  } catch {
    u = undefined;
  }
  if (!u) throw new CliError(ExitCode.Usage, `registry must be an https:// URL (got ${url})`);
  const loopback = u.hostname === 'localhost' || u.hostname === '[::1]' || /^127(\.\d{1,3}){3}$/.test(u.hostname);
  if (u.protocol === 'http:' && !loopback) {
    throw new CliError(ExitCode.Usage, `registry must use https:// (got ${url}); plain http:// is allowed only for localhost, 127.0.0.0/8 and [::1]`);
  }
}

/** fetch options for every registry request: the Bearer token never follows a redirect. */
export const NO_REDIRECT = { redirect: 'error' } as const;

/** Why a registry request failed, without the URL query or the token. */
export function fetchFailure(e: unknown): string {
  const err = e as Error & { cause?: { code?: string; message?: string } };
  if (err.name === 'TimeoutError') return 'timeout';
  if (err.cause?.message === 'unexpected redirect') return 'it answered with a redirect; set registry to the final https:// URL';
  return err.cause?.code ?? err.message;
}

/** The configured registry, or undefined when there is no URL. A URL without a token is a usage error. */
export function registryOf(ctx: Context): Registry | undefined {
  const url = ctx.config.values.get('registry')?.value;
  if (!url) return undefined;
  checkRegistryUrl(url);
  const token = tokenFor(ctx, url);
  if (!token) throw new CliError(ExitCode.AuthFailed, 'No token for the registry: run envguard login, or set ENVGUARD_TOKEN');
  const warn = (m: string) => {
    const seen = warned.get(ctx) ?? new Set<string>();
    warned.set(ctx, seen);
    if (!seen.has(m)) ctx.io.stderr(`warning: ${m}\n`);
    seen.add(m);
  };
  return { url: url.replace(/\/+$/, ''), token, fetch: ctx.io.fetch ?? globalThis.fetch, warn };
}

export async function call<T>(reg: Registry, method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await reg.fetch(`${reg.url}${path}`, {
      method,
      headers: { Authorization: `Bearer ${reg.token}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
      ...NO_REDIRECT,
    });
  } catch (e) {
    throw new CliError(ExitCode.TargetUnreachable, `Registry ${reg.url} is not reachable (${fetchFailure(e)})`);
  }
  const text = await res.text();
  // the name as sent in /api/v1/projects/<name>; undefined for other paths or a malformed escape
  const sent = (() => {
    try {
      const m = /^\/api\/v1\/projects\/([^/?]+)/.exec(path);
      return m ? decodeURIComponent(m[1]!) : undefined;
    } catch {
      return undefined;
    }
  })();
  const canonical = res.headers.get('envguard-project');
  // only a valid full name is echoed: a header from a hostile registry could carry terminal control sequences
  if (sent && canonical && canonical !== sent && parseProjectRef(canonical)) reg.warn?.(`project ${sent} is now ${canonical} – set project = ${canonical} in .envguardrc`);
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = {};
  }
  const error = (data as { error?: unknown }).error;
  const msg = typeof error === 'string' ? printable(error) : `HTTP ${res.status}`;
  // four-eyes (Enterprise): a protected environment's vault values need an approved release – its own exit code
  if ((data as { code?: unknown }).code === 'approval_pending') throw new CliError(ExitCode.ApprovalPending, `Registry: ${msg}. Ask for approval with envguard sync (without --dry-run) or in the web (Approvals).`);
  if (res.status === 401 || res.status === 403) throw new CliError(ExitCode.AuthFailed, `Registry refused the token: ${msg}`);
  if (res.status === 404) {
    // a reverse proxy that decodes %2F turns acme%2Fshop into two segments: a 404 from the proxy (no JSON code) or from the
    // server's catch-all (bare `not_found` – every route's own 404 names a specific code)
    const code = (data as { code?: unknown }).code;
    const hint = sent?.includes('/') && (code === undefined || code === 'not_found') ? ' (a reverse proxy may decode %2F in the URL – Apache: AllowEncodedSlashes NoDecode)' : '';
    throw new CliError(ExitCode.ManifestNotFound, `Registry: ${msg}${hint}`);
  }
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
  // one key per environment (SEC-06): a staging token never learns the key that fingerprints prod
  const res = await call<{ key?: unknown; env?: unknown }>(reg, 'GET', `${p(project)}/fingerprint-key?env=${encodeURIComponent(env)}`);
  if (typeof res.key !== 'string' || !/^[0-9a-f]{64}$/i.test(res.key)) throw new CliError(ExitCode.TargetUnreachable, 'Registry returned no valid fingerprint key');
  if (res.env !== undefined && res.env !== env) throw new CliError(ExitCode.TargetUnreachable, `Registry returned the fingerprint key of another environment (${printable(String(res.env))}, expected ${env})`);
  const fp = await createFingerprinter(Uint8Array.from(Buffer.from(res.key, 'hex')));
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
export async function vaultValues(reg: Registry, project: string, env: string, paths: string[], version?: string): Promise<Record<string, string | null>> {
  // the version lets the server check a four-eyes release approval (Enterprise) for a protected environment
  const v = version ? `&version=${encodeURIComponent(version)}` : '';
  return (await call<{ values: Record<string, string | null> }>(reg, 'GET', `${p(project)}/vault/values${query(env, paths)}${v}`)).values;
}

/**
 * Four-eyes (Enterprise): deploying `version` to `env` may need an approved release. When it is missing, asks for one
 * (asking again returns the open request) and stops with exit 9. No registry or token, a Community or older server
 * (404) or an unreachable one: nothing to check here – the server still refuses protected vault values without approval.
 */
export async function releaseGate(ctx: Context, project: string, env: string, version: string, warn: (message: string) => void): Promise<void> {
  const url = ctx.config.values.get('registry')?.value;
  if (!url || !/^https?:\/\//.test(url) || !tokenFor(ctx, url)) return;
  const reg = registryOf(ctx);
  if (!reg) return;
  let check: { required?: boolean; approved?: boolean };
  try {
    check = await call(reg, 'GET', `${p(project)}/releases/check?version=${encodeURIComponent(version)}&env=${encodeURIComponent(env)}`);
  } catch (e) {
    if (e instanceof CliError && e.code === ExitCode.ManifestNotFound) return;
    if (e instanceof CliError && e.code === ExitCode.TargetUnreachable) return warn(`release approval not checked: ${e.message}`);
    throw e;
  }
  if (!check.required || check.approved) return;
  const reason = (check as { reason?: unknown }).reason;
  const why = typeof reason === 'string' ? printable(reason) : undefined;
  let r: { id?: string };
  try {
    r = await call<{ id?: string }>(reg, 'POST', `${p(project)}/releases`, { version, env });
  } catch (e) {
    // a token that may not ask (only env:report / vault:read do) – still "waits for approval", not an auth failure;
    // an unpublished version stays exit 7 (publish it first)
    if (e instanceof CliError && e.code === ExitCode.AuthFailed) {
      throw new CliError(ExitCode.ApprovalPending, `Release ${version} → ${env} waits for approval${why ? ` (${why})` : ''}; this token may not ask for it – a deploy token with env:report or vault:read for ${env} does.`);
    }
    throw e;
  }
  throw new CliError(ExitCode.ApprovalPending, `Release ${version} → ${env} waits for approval${why ? ` (${why})` : ''} (request ${printable(String(r.id ?? '?'))}). A second person approves it in the web (Approvals); then run this again.`);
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
