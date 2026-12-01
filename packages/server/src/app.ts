/**
 * REST API v1 + the team web (docs/ANALYSIS.md → Centrálny server a Web UI).
 * Who is calling: `Authorization: Bearer egp_/egd_…` (CLI, CI) or the __Host-eg_session cookie (web).
 * Cookie requests that change something need X-CSRF-Token and a same-origin Origin header.
 * A user who still has to change the password or set up 2FA can only reach /api/v1/auth/*.
 * A project is always looked up inside the caller's organization – another organization's project is "not found".
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';
import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { HTTPException } from 'hono/http-exception';
import { REAUTH_MS, SESSION_COOKIE, safeEqual, sessionPrincipal, type Principal } from './auth.js';
import { resolveProject } from './admin.js';
import { ensureAuditPartitions } from './db/audit-partitions.js';
import type { Db } from './db/client.js';
import type { SqlClient } from './db/migrate.js';
import { auditEvents } from './db/schema.js';
import { ApiError, STATUS_CODES, fail, type AppCtx, type Env } from './http.js';
import { authRoutes } from './routes/auth.js';
import { customerRoutes } from './routes/customers.js';
import { manageRoutes } from './routes/manage.js';
import { passkeyRoutes } from './routes/passkeys.js';
import { registryRoutes } from './routes/registry.js';
import { sendRoutes } from './routes/send.js';
import { snapshotRoutes } from './routes/snapshots.js';
import { vaultRoutes } from './routes/vault.js';
import { keyProviderFrom, type KeyProvider } from './vault/keys.js';
import { Vault, VaultError } from './vault/vault.js';
import type { BlobStore } from './blobstore.js';
import { authenticate } from './tokens.js';
import { clientIp, rateLimiter } from './ratelimit.js';
import { COMMUNITY, type ServerExtension } from './edition.js';
import { grantAllows, loadGrants, type EnvScope, type Grant } from './access.js';

export interface AppOptions {
  db: Db;
  /** For DDL (audit partitions): a pool or a dedicated connection. */
  sql: SqlClient;
  now?: () => Date;
  log?: (line: string) => void;
  /** Built web UI (packages/web → dist); served with the team-mode marker. */
  webDir?: string;
  /** The URL users open (behind a proxy); passkeys are bound to its host name. Default: the request's own host. */
  publicUrl?: string;
  /** Where the vault root key lives (file 0400 or ENVGUARD_ROOT_KEY). */
  keyProvider?: KeyProvider;
  /** Encrypts TOTP secrets at rest (serverKeyFrom). */
  serverKey: Uint8Array;
  /** Send ciphertexts (FileBlobStore under ENVGUARD_DATA_DIR/send in `serve`). */
  sendBlobs: BlobStore;
  /** ENVGUARD_TRUST_PROXY: take the client IP from X-Forwarded-For (only behind a proxy that sets it). Default: the socket address. */
  trustProxy?: boolean;
  /** Enterprise code (ee/server), passed in by its entrypoint – the core never imports it. */
  extension?: ServerExtension;
  /** Start the extension's background jobs (serve). Tests leave it off and call the jobs directly. */
  background?: boolean;
}

const PUBLIC = new Set(['/api/v1/auth/login', '/api/v1/auth/passkey/login/options', '/api/v1/auth/passkey/login/verify']);
/** Log lines carry client input (ids in driver errors…): control characters would let it forge lines (SEC-09). */
/** SEC-08: `Origin: null` (sandboxed iframe, file://) or garbage is simply not this origin. URL.parse needs Node 22.1. */
const hostOf = (origin: string) => {
  try {
    return new URL(origin).host;
  } catch {
    return null;
  }
};
const oneLine = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ');
/** Send recipient: no account, the link is the credential (routes/send.ts, rate-limited per IP). */
const PUBLIC_SEND = /^\/api\/v1\/s\/[^/]+\/(meta|open)$/;
/** The edition badge on the sign-in page: only the edition name, never licence details. */
const PUBLIC_EDITION = '/api/v1/edition';
// 'wasm-unsafe-eval': libsodium (Send encryption in the browser) is WebAssembly; it allows compiling WASM, not JS eval
const SECURITY = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  // round 6: a page that opens EnvGuard gets no handle on its window (no navigation tricks, no cross-window probing)
  'Cross-Origin-Opener-Policy': 'same-origin',
};
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ico': 'image/x-icon', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8',
};

export function createApp(opts: AppOptions) {
  const now = opts.now ?? (() => new Date());
  const log = opts.log ?? (() => {});
  const { db } = opts;
  const app = new Hono<Env>();

  // audit partitions: prepared once per month per process (DDL is not something to run on every request)
  const prepared = new Set<string>();
  const prepareAudit = async (at: Date) => {
    const month = `${at.getUTCFullYear()}-${at.getUTCMonth()}`;
    if (prepared.has(month)) return;
    await ensureAuditPartitions(opts.sql, at);
    prepared.add(month);
  };

  const vault = new Vault(db, opts.keyProvider ?? keyProviderFrom(process.env, process.cwd()), now);
  const ctx: AppCtx = {
    vault,
    db,
    sql: opts.sql,
    now,
    log,
    serverKey: opts.serverKey,
    prepareAudit,
    async audit(event, tx) {
      const occurredAt = event.occurredAt ?? now();
      if (!tx) await prepareAudit(occurredAt); // inside a transaction DDL on another connection could wait on it forever
      await (tx ?? db).insert(auditEvents).values({ ...event, occurredAt });
    },
    async project(c, permission, env?: EnvScope) {
      const principal = c.get('principal');
      const wanted = typeof permission === 'string' ? [permission] : permission;
      const refuse = () => {
        const perm = wanted.find((x) => !principal.permissions.has(x)) ?? wanted[0];
        return fail(403, principal.kind === 'token' ? `Token lacks scope ${perm}` : `Your role does not allow ${perm}`, { code: principal.kind === 'token' ? 'token_scope_missing' : 'forbidden_permission', permission: perm });
      };
      const global = wanted.some((x) => principal.permissions.has(x));
      // tokens and Community: the global role (or the token's scopes) decide before the project is even looked up
      const grantsApply = principal.kind === 'user' && ctx.edition().edition === 'enterprise';
      if (!global && !grantsApply) throw refuse();
      const ref = c.req.param('p') ?? '';
      const found = await resolveProject(db, principal.organizationId, ref, principal.projectId);
      // a grant-only caller names the project in full: a bare-name alias (or its ambiguity) would tell whether another
      // client, one they may not see, uses the same slug
      const p = !global && (found === 'ambiguous' || found?.viaAlias) ? undefined : found;
      // no project names to probe without access: a project-bound token meets the same 403 for another project and for a missing one
      const wrongProject = () => fail(403, 'Token is not valid for this project', { code: 'token_wrong_project' });
      // ambiguous is only a bare name (valid slug) of a global caller; the clients are never named
      if (p === 'ambiguous') throw principal.projectId ? wrongProject() : fail(409, `Project ${ref} exists for several clients; use <client>/${ref}`, { code: 'project_ambiguous' });
      if (!p) throw principal.projectId ? wrongProject() : global ? fail(404, 'Project not found', { code: 'project_not_found' }) : refuse();
      if (principal.projectId && principal.projectId !== p.id) throw wrongProject();
      const grants: Grant[] = grantsApply ? await loadGrants(db, principal.organizationId, principal.id, p.id) : [];
      if (!global && !wanted.some((x) => grantAllows(grants, x, p.id, env))) throw refuse();
      const can = (perm: string, at?: EnvScope) => principal.permissions.has(perm) || grantAllows(grants, perm, p.id, at);
      c.header('EnvGuard-Project', p.ref);
      return { ...p, organizationId: principal.organizationId, principal, can };
    },
    async grants(c) {
      const principal = c.get('principal');
      if (principal.kind !== 'user' || ctx.edition().edition !== 'enterprise') return [];
      return loadGrants(db, principal.organizationId, principal.id);
    },
    user(c, permission) {
      const p = c.get('principal');
      if (p.kind !== 'user' || !p.session || !p.user) throw fail(403, 'Sign in to the web to do this (tokens cannot)', { code: 'session_required' });
      if (permission && !p.permissions.has(permission)) throw fail(403, `Your role does not allow ${permission}`, { code: 'forbidden_permission', permission });
      return p as ReturnType<AppCtx['user']>;
    },
    requireReauth(c) {
      const s = c.get('principal').session;
      if (!s?.reauthAt || now().getTime() - s.reauthAt.getTime() > REAUTH_MS) throw fail(403, 'Confirm with a code from your authenticator app', { code: 'reauth_required', reauthRequired: true });
    },
    edition: () => opts.extension?.edition(now()) ?? COMMUNITY,
    publicUrl: opts.publicUrl ?? null,
    projectAccessChanged: async (c, organizationId, projectId, formerCustomerId) => opts.extension?.projectAccessChanged?.(ctx, c, organizationId, projectId, formerCustomerId),
    previewProjectMove: async (organizationId, projectId, to) => (await opts.extension?.previewProjectMove?.(ctx, organizationId, projectId, to)) ?? { gain: 0, lose: 0, tokens: 0 },
    intercept: async (action) => (opts.extension?.intercept ? opts.extension.intercept(ctx, action) : undefined),
    ip: (c) => clientIp(c, opts.trustProxy ?? false),
    actor(c) {
      const p = c.get('principal');
      return { actorType: p.kind, actorId: p.id };
    },
  };

  app.onError((e, c) => {
    if (e instanceof ApiError) return c.json({ error: e.message, code: STATUS_CODES[e.status], ...e.extra }, e.status);
    if (e instanceof VaultError) return c.json({ error: e.message, code: e.code ?? STATUS_CODES[e.status], ...e.extra }, e.status);
    if (e instanceof HTTPException) return c.json({ error: e.message, code: STATUS_CODES[e.status] ?? 'error' }, e.status);
    // Drizzle wraps driver errors with the SQL and its parameters (token hashes…) – log only the innermost driver error
    let root: Error = e;
    while (root.cause instanceof Error) root = root.cause;
    log(oneLine(`envguard-server: internal error: ${root.name}: ${root.message}`));
    return c.json({ error: 'Internal error', code: 'internal' }, 500);
  });

  app.use('/api/*', async (c, next) => {
    for (const [k, v] of Object.entries(SECURITY)) c.header(k, v);
    c.header('Cache-Control', 'no-store');
    await next();
  });

  // SEC-04: every sign-in attempt costs an argon2 hash or a stored challenge – limited per client IP (shared bucket)
  const signIn = rateLimiter(now);
  // Enterprise sign-ins (SSO, device) in their own bucket: an office behind one NAT signing in through SSO must not
  // use up the password limit that break-glass admins need
  const extSignInLimit = rateLimiter(now);
  app.use('/api/v1/*', async (c, next) => {
    const limiter = PUBLIC.has(c.req.path) ? signIn : opts.extension?.signInPath?.test(c.req.path) ? extSignInLimit : null;
    if (limiter && !limiter(ctx.ip(c) ?? 'unknown')) throw fail(429, 'Too many sign-in attempts – try again in a minute', { code: 'rate_limited' });
    await next();
  });

  app.use('/api/v1/*', async (c, next) => {
    const bearer = c.req.header('authorization');
    // a browser always sends Origin on a cross-origin POST/PUT/DELETE; CLI and curl send none.
    // Before the public paths too (round 6): a foreign page must not sign the victim into the attacker's account (login CSRF).
    if (bearer === undefined && !['GET', 'HEAD'].includes(c.req.method)) {
      const origin = c.req.header('origin');
      if (origin !== undefined && hostOf(origin) !== c.req.header('host')) throw fail(403, 'Cross-origin request refused', { code: 'cross_origin' });
    }
    if (PUBLIC.has(c.req.path) || PUBLIC_SEND.test(c.req.path) || c.req.path === PUBLIC_EDITION || opts.extension?.publicPath?.test(c.req.path)) return next();
    let principal: Principal | null = null;
    if (bearer !== undefined) {
      const t = await authenticate(db, bearer, now());
      if (t) principal = { kind: 'token', organizationId: t.organizationId, id: t.id, permissions: new Set(t.scopes), projectId: t.projectId, env: t.env, ...(t.user ? { tokenUser: t.user } : {}) };
    } else {
      principal = await sessionPrincipal(db, getCookie(c, SESSION_COOKIE), now());
      if (principal && !['GET', 'HEAD'].includes(c.req.method)) {
        if (!safeEqual(c.req.header('x-csrf-token') ?? '', principal.session?.csrf ?? '')) throw fail(403, 'Missing or wrong CSRF token – reload the page', { code: 'csrf_invalid' });
      }
      if (principal?.session?.setupRequired.length && !c.req.path.startsWith('/api/v1/auth/')) {
        throw fail(403, 'Finish setting up your account first', { code: 'setup_required', setupRequired: principal.session.setupRequired });
      }
    }
    if (!principal) throw fail(401, bearer !== undefined ? 'Missing, unknown or expired token' : 'Not signed in', { code: bearer !== undefined ? 'token_invalid' : 'not_signed_in' });
    c.set('principal', principal);
    await next();
  });

  app.get(PUBLIC_EDITION, (c) => c.json({ edition: ctx.edition().edition }));

  authRoutes(app, ctx);
  passkeyRoutes(app, ctx, opts.publicUrl);
  registryRoutes(app, ctx);
  manageRoutes(app, ctx);
  customerRoutes(app, ctx);
  snapshotRoutes(app, ctx);
  vaultRoutes(app, ctx, vault);
  sendRoutes(app, ctx, opts.sendBlobs);
  opts.extension?.routes?.(app, ctx);
  if (opts.background) opts.extension?.background?.(ctx); // ponytail: runs until the process ends (serve); return the stop if a caller ever needs it
  app.all('/api/*', (c) => c.json({ error: 'Not found', code: 'not_found' }, 404));

  // --- team web ----------------------------------------------------------------------------------------------------
  const webDir = opts.webDir;
  app.get('*', (c) => {
    if (!webDir || !existsSync(join(webDir, 'index.html'))) return c.text('EnvGuard server – the web UI is not built (pnpm build)', 404);
    let rel: string;
    try {
      rel = normalize(decodeURIComponent(c.req.path)).replace(/^([/\\])+/, '');
    } catch {
      return c.text('Bad path', 400);
    }
    const file = join(webDir, rel);
    if (rel !== '' && (rel.split(sep).includes('..') || !file.startsWith(webDir + sep))) return c.text('Forbidden', 403);
    const target = rel !== '' && existsSync(file) && statSync(file).isFile() ? file : join(webDir, 'index.html');
    for (const [k, v] of Object.entries(SECURITY)) c.header(k, v);
    const type = TYPES[extname(target)] ?? 'application/octet-stream';
    if (target.endsWith('index.html')) {
      c.header('Cache-Control', 'no-store');
      // the same bundle runs in local mode (envguard ui) and team mode; this marker picks team mode
      const html = readFileSync(target, 'utf8').replace('<head>', '<head><meta name="envguard-mode" content="team">');
      return c.body(html, 200, { 'Content-Type': type });
    }
    c.header('Cache-Control', 'public, max-age=31536000, immutable');
    return c.body(readFileSync(target), 200, { 'Content-Type': type });
  });

  return app;
}
