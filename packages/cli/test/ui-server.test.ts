import { request } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { ApiError, startUi, type ApiHandler, type UiServer } from '../src/ui/server.js';
import { tmpTree } from './helpers.js';

let server: UiServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

const statics = () => tmpTree({ 'index.html': '<!doctype html><title>EnvGuard</title>', 'assets/app.js': 'console.log(1)', '../secret.txt': 'nope' });

async function start(api: ApiHandler = async () => ({ body: { ok: true } })) {
  server = await startUi({ staticDir: statics(), api });
  return server;
}

/** Raw request so tests can send odd Host headers and paths that fetch would normalise. */
function raw(s: UiServer, path: string, headers: Record<string, string> = {}, method = 'GET', body?: string) {
  return new Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: s.port, path, method, headers: { host: `127.0.0.1:${s.port}`, ...headers } }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data, headers: res.headers }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

describe('envguard ui server', () => {
  it('listens on 127.0.0.1 with a random port and a 32-byte token in the URL hash', async () => {
    const s = await start();
    expect(s.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/#token=[A-Za-z0-9_-]{43}$/);
    expect(s.port).toBeGreaterThan(0);
  });

  it('serves the app with a strict CSP and without CORS', async () => {
    const s = await start();
    const r = await raw(s, '/');
    expect(r.status).toBe(200);
    expect(r.body).toContain('<title>EnvGuard</title>');
    expect(r.headers['content-security-policy']).toContain("default-src 'self'");
    expect(r.headers['access-control-allow-origin']).toBeUndefined();
    expect((await raw(s, '/assets/app.js')).headers['content-type']).toContain('javascript');
    expect((await raw(s, '/inspector')).body).toContain('<title>EnvGuard</title>');
  });

  it('never serves files outside the UI directory', async () => {
    const s = await start();
    for (const p of ['/../secret.txt', '/%2e%2e/secret.txt', '/assets/..%2f..%2fsecret.txt', '/..%5csecret.txt']) {
      const r = await raw(s, p);
      expect(r.body, p).not.toContain('nope');
    }
  });

  it('requires the token on every API call', async () => {
    const s = await start();
    expect((await raw(s, '/api/info')).status).toBe(401);
    expect((await raw(s, '/api/info', { 'x-envguard-token': 'wrong' })).status).toBe(401);
    expect((await raw(s, `/api/info?token=${s.token}`)).status).toBe(401);
    const ok = await raw(s, '/api/info', { 'x-envguard-token': s.token });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toEqual({ ok: true });
  });

  it('rejects other Host headers (DNS rebinding)', async () => {
    const s = await start();
    expect((await raw(s, '/', { host: 'evil.example:80' })).status).toBe(421);
    expect((await raw(s, '/api/info', { host: `localhost:${s.port}`, 'x-envguard-token': s.token })).status).toBe(421);
  });

  it('POST needs JSON and has a size limit; API errors become JSON', async () => {
    const s = await start(async (req) => {
      if (req.path === '/api/fail') throw new ApiError(409, 'Conflict');
      return { body: { got: req.body } };
    });
    const h = { 'x-envguard-token': s.token };
    expect((await raw(s, '/api/x', { ...h, 'content-type': 'text/plain' }, 'POST', 'a')).status).toBe(415);
    expect((await raw(s, '/api/x', { ...h, 'content-type': 'application/json' }, 'POST', '{bad')).status).toBe(400);
    expect((await raw(s, '/api/x', { ...h, 'content-type': 'application/json' }, 'POST', JSON.stringify({ a: 'x'.repeat(70_000) }))).status).toBe(413);
    expect(JSON.parse((await raw(s, '/api/x', { ...h, 'content-type': 'application/json' }, 'POST', '{"a":1}')).body)).toEqual({ got: { a: 1 } });
    const f = await raw(s, '/api/fail', h);
    expect([f.status, JSON.parse(f.body)]).toEqual([409, { error: 'Conflict' }]);
    expect((await raw(s, '/', {}, 'POST')).status).toBe(405);
  });
});
