/**
 * Local web UI server (docs/ANALYSIS.md → Environment Inspector, lokálny režim):
 * node:http on 127.0.0.1 only, random port, a one-time token per run.
 * - The page URL carries a one-time code in the hash (#code=…, 2 min, SEC-20) – never the token itself, so it is not in
 *   the argv of `open`/`xdg-open` for long. The page exchanges it once (POST /api/session) for the token and sends that
 *   as `X-Envguard-Token`.
 * - Every /api/* request needs the token (constant-time compare) and the exact Host header (DNS rebinding).
 * - No CORS headers, JSON bodies only (64 KB max), CSP default-src 'self' – the page loads nothing external.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize, sep } from 'node:path';

export type ApiHandler = (req: { method: string; path: string; query: URLSearchParams; body: unknown }) => Promise<{ status?: number; body: unknown }>;

export interface UiServer {
  url: string;
  token: string;
  port: number;
  close(): Promise<void>;
}

export class ApiError extends Error {
  readonly status: number;
  /** extra JSON fields for the client, e.g. { code: 'diff_backwards', from, to } like envguard-server */
  readonly extra: Record<string, unknown>;
  constructor(status: number, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ico': 'image/x-icon',
};
const SECURITY = {
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};
const MAX_BODY = 64 * 1024;

function send(res: ServerResponse, status: number, body: string | Buffer, type: string): void {
  res.writeHead(status, { ...SECURITY, 'Content-Type': type });
  res.end(body);
}
const json = (res: ServerResponse, status: number, body: unknown) => send(res, status, JSON.stringify(body), TYPES['.json'] as string);

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size <= MAX_BODY) chunks.push(c); // keep draining, answer 413 at the end
    });
    req.on('end', () => {
      if (size > MAX_BODY) return reject(new ApiError(413, 'Request body too large'));
      if (!chunks.length) return resolve(undefined);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new ApiError(400, 'Body must be JSON'));
      }
    });
    req.on('error', reject);
  });
}

function tokenOk(header: string | string[] | undefined, token: string): boolean {
  if (typeof header !== 'string') return false;
  const a = Buffer.from(header);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Serves a file from `root`, never outside it; unknown paths fall back to index.html (single-page app). */
function serveStatic(res: ServerResponse, root: string, path: string): void {
  let rel: string;
  try {
    rel = normalize(decodeURIComponent(path)).replace(/^([/\\])+/, '');
  } catch {
    return send(res, 400, 'Bad path', 'text/plain');
  }
  const file = join(root, rel);
  if (rel !== '' && (rel.split(sep).includes('..') || !file.startsWith(root + sep))) return send(res, 403, 'Forbidden', 'text/plain');
  const target = existsSync(file) && statSync(file).isFile() ? file : join(root, 'index.html');
  if (!existsSync(target)) return send(res, 404, 'Not found', 'text/plain');
  send(res, 200, readFileSync(target), TYPES[extname(target)] ?? 'application/octet-stream');
}

const CODE_TTL_MS = 2 * 60_000;

export async function startUi(opts: { staticDir: string; api: ApiHandler; port?: number; token?: string; log?: (line: string) => void; now?: () => number }): Promise<UiServer> {
  const token = opts.token ?? randomBytes(32).toString('base64url');
  const now = opts.now ?? Date.now;
  let code: string | null = randomBytes(32).toString('base64url');
  const codeUntil = now() + CODE_TTL_MS;
  let host = '';

  const server = createServer(async (req, res) => {
    try {
      if (req.headers.host !== host) return send(res, 421, 'Misdirected request', 'text/plain');
      const url = new URL(req.url ?? '/', `http://${host}`);
      if (!url.pathname.startsWith('/api/')) {
        if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed', 'text/plain');
        return serveStatic(res, opts.staticDir, url.pathname);
      }
      if (url.pathname === '/api/session' && req.method === 'POST') {
        // the one-time code from the URL → the token; same origin, JSON only (no simple cross-site form post)
        if (req.headers.origin !== undefined && req.headers.origin !== `http://${host}`) return json(res, 403, { error: 'Cross-origin request refused' });
        if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return json(res, 415, { error: 'Content-Type must be application/json' });
        const b = (await readBody(req)) as { code?: unknown } | undefined;
        const valid = code !== null && now() <= codeUntil && typeof b?.code === 'string' && tokenOk(b.code, code);
        if (!valid) return json(res, 401, { error: 'This link was already used or has expired – restart envguard ui', code: 'ui_code_invalid' });
        code = null; // single use
        return json(res, 200, { token });
      }
      if (!tokenOk(req.headers['x-envguard-token'], token)) return json(res, 401, { error: 'Missing or wrong token – open the URL printed by envguard ui' });
      if (req.method === 'POST' && !String(req.headers['content-type'] ?? '').startsWith('application/json')) {
        return json(res, 415, { error: 'Content-Type must be application/json' });
      }
      const body = req.method === 'POST' ? await readBody(req) : undefined;
      const out = await opts.api({ method: req.method ?? 'GET', path: url.pathname, query: url.searchParams, body });
      json(res, out.status ?? 200, out.body);
    } catch (e) {
      if (res.headersSent) return;
      // ApiError messages come from our own checks and never contain values
      if (e instanceof ApiError) return json(res, e.status, { error: e.message, ...e.extra });
      opts.log?.(`envguard ui: internal error: ${(e as Error).name}: ${(e as Error).message}`);
      json(res, 500, { error: 'Internal error – details are in the envguard ui terminal' });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 0, '127.0.0.1', () => resolve());
  });
  const { address, port } = server.address() as AddressInfo;
  if (address !== '127.0.0.1') throw new Error(`UI server bound to ${address}, expected 127.0.0.1`);
  host = `127.0.0.1:${port}`;
  return {
    url: `http://${host}/#code=${code}`,
    token,
    port,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections(); // an open browser tab keeps connections alive – do not wait for it
      }),
  };
}
