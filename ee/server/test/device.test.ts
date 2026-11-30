import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import sodium from 'libsodium-wrappers';
import { beforeAll, describe, expect, it } from 'vitest';
import type { ServerExtension } from '../../../packages/server/src/edition.js';
import { setup } from '../../../packages/server/test/helpers.js';
import { admin, browser, code } from '../../../packages/server/test/session.js';
import { run, tmpTree } from '../../../packages/cli/test/helpers.js';
import { DEVICE_PUBLIC, DEVICE_SIGN_IN, deviceRoutes } from '../src/device.js';

beforeAll(async () => {
  await sodium.ready;
});

async function world(opts: { interval?: number; edition?: 'enterprise' | 'community' } = {}) {
  const ext: ServerExtension = {
    edition: () => ({ edition: opts.edition ?? 'enterprise', license: { state: 'valid' } }),
    routes: (app, ctx) => deviceRoutes(app, ctx, { interval: opts.interval ?? 0 }),
    publicPath: DEVICE_PUBLIC,
    signInPath: DEVICE_SIGN_IN,
  };
  const t = await setup(undefined, undefined, { extension: ext, publicUrl: 'https://envguard.test' });
  const org = await t.org('A');
  const v = await admin(t, org, { role: 'viewer', email: 'v@example.com' });
  const b = browser(t);
  await b.login(v.email, v.password, code(v.secret, t.clock.now));
  const reauth = async () => {
    t.clock.now = new Date(t.clock.now.getTime() + 31_000);
    expect((await b.req('POST', '/api/v1/auth/reauth', { code: code(v.secret, t.clock.now) })).status).toBe(200);
  };
  const cli = browser(t); // the device: no session cookie, no Authorization
  const start = async () => (await cli.req('POST', '/api/v1/auth/device', { name: 'build-box' })).json;
  const poll = async (deviceCode: string) => cli.req('POST', '/api/v1/auth/device/token', { deviceCode });
  return { ...t, org, v, b, reauth, start, poll };
}

describe('device sign-in (envguard login --device)', () => {
  it('code → the user checks the device and confirms with 2FA → one personal token with at most their role', async () => {
    const w = await world();
    const s = await w.start();
    expect(s).toMatchObject({ userCode: expect.stringMatching(/^[B-DF-HJ-NP-TV-XZ]{4}-[B-DF-HJ-NP-TV-XZ]{4}$/), verificationUri: 'https://envguard.test/device', interval: 0, expiresIn: 600 });
    expect((await w.poll(s.deviceCode)).json.code).toBe('authorization_pending');
    expect((await w.b.req('POST', '/api/v1/auth/device/lookup', { userCode: 'BBBB-BBBB' })).json.code).toBe('device_code_unknown');
    expect((await w.b.req('POST', '/api/v1/auth/device/lookup', { userCode: s.userCode.toLowerCase() })).json).toMatchObject({ name: 'build-box' });
    expect((await w.b.req('POST', '/api/v1/auth/device/approve', { userCode: s.userCode })).json.code).toBe('reauth_required');
    await w.reauth();
    expect((await w.b.req('POST', '/api/v1/auth/device/approve', { userCode: s.userCode })).json).toMatchObject({ approved: true, scopes: ['manifest:read', 'env:read'] });
    const got = await w.poll(s.deviceCode);
    expect(got.json.token).toMatch(/^egp_[A-Za-z0-9_-]{43}$/);
    expect((await w.call('GET', '/api/v1/whoami', got.json.token)).json).toMatchObject({ kind: 'token', type: 'pat', scopes: ['manifest:read', 'env:read'] });
    expect((await w.poll(s.deviceCode)).json.code).toBe('expired_token'); // handed out once
    expect((await w.b.req('POST', '/api/v1/auth/device/approve', { userCode: s.userCode })).json.code).toBe('device_code_unknown');
  });

  it('deny, expiry and polling too fast', async () => {
    const w = await world({ interval: 5 });
    const a = await w.start();
    await w.b.req('POST', '/api/v1/auth/device/deny', { userCode: a.userCode });
    expect((await w.poll(a.deviceCode)).json.code).toBe('access_denied');
    const b = await w.start();
    expect((await w.poll(b.deviceCode)).json.code).toBe('authorization_pending');
    expect((await w.poll(b.deviceCode)).json.code).toBe('slow_down');
    w.clock.now = new Date(w.clock.now.getTime() + 11 * 60_000);
    expect((await w.poll(b.deviceCode)).json.code).toBe('expired_token');
    expect((await w.poll('made-up')).json.code).toBe('expired_token');
  });

  it('wrong codes are limited per user – deny counts too; Community has no device sign-in', async () => {
    const w = await world();
    for (let i = 0; i < 5; i++) await w.b.req('POST', '/api/v1/auth/device/deny', { userCode: `BBBB-BBB${'CDFGHJKLMN'[i]}` });
    for (let i = 5; i < 10; i++) await w.b.req('POST', '/api/v1/auth/device/lookup', { userCode: `BBBB-BBB${'CDFGHJKLMN'[i]}` });
    expect((await w.b.req('POST', '/api/v1/auth/device/lookup', { userCode: 'BBBB-BBBB' })).status).toBe(429);
    const c = await world({ edition: 'community' });
    expect((await browser(c).req('POST', '/api/v1/auth/device', {})).json.code).toBe('enterprise_required');
  });

  it('role none cannot approve a device login', async () => {
    const w = await world();
    const n = await admin(w, w.org, { role: 'none', email: 'n@example.com' });
    const nb = browser(w);
    await nb.login(n.email, n.password, code(n.secret, w.clock.now));
    w.clock.now = new Date(w.clock.now.getTime() + 31_000);
    expect((await nb.req('POST', '/api/v1/auth/reauth', { code: code(n.secret, w.clock.now) })).status).toBe(200);
    const s = await w.start();
    expect(await nb.req('POST', '/api/v1/auth/device/approve', { userCode: s.userCode })).toMatchObject({ status: 403, json: { code: 'cli_role_none' } });
    expect((await w.poll(s.deviceCode)).json.code).toBe('authorization_pending');
  });

  it('a user who has not finished the account setup (temporary password) cannot approve a device', async () => {
    const w = await world();
    const s = await w.start();
    const t = await admin(w, w.org, { role: 'viewer', email: 'new@example.com', totp: false });
    const nb = browser(w);
    await nb.login(t.email, t.password);
    expect((await nb.req('POST', '/api/v1/auth/device/lookup', { userCode: s.userCode })).json.code).toBe('setup_required');
  });

  it('envguard login --device: shows the code, receives the token, stores it 0600 – never prints it', async () => {
    const w = await world();
    const home = tmpTree({});
    const project = tmpTree({});
    let token = '';
    // the "user" confirms in the web as soon as the CLI shows the code (inside the CLI's own request here)
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const res = await w.app.request(String(input), init);
      if (String(input).endsWith('/api/v1/auth/device')) {
        const body = (await res.clone().json()) as { userCode: string };
        await w.reauth();
        await w.b.req('POST', '/api/v1/auth/device/approve', { userCode: body.userCode });
      }
      if (String(input).endsWith('/api/v1/auth/device/token')) token = ((await res.clone().json()) as { token?: string }).token ?? token;
      return res;
    }) as typeof globalThis.fetch;
    const r = await run(['login', '--device', '--registry', 'https://envguard.test'], { cwd: project, home, fetch });
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Open https:\/\/envguard\.test\/device and enter the code [A-Z]{4}-[A-Z]{4}/);
    expect(r.stdout).toMatch(/Logged in to https:\/\/envguard\.test as personal token device /);
    expect(token).toMatch(/^egp_/);
    expect(r.stdout + r.stderr).not.toContain(token);
    const rc = join(home, '.envguardrc');
    expect(existsSync(rc) && readFileSync(rc, 'utf8')).toContain(token);
  });
});
