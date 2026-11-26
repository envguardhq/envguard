import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { context } from '../src/context.js';
import type { SshRunner } from '../src/drivers/ssh.js';
import type { Io } from '../src/io.js';
import { createApi } from '../src/ui/api.js';
import { startUi, type UiServer } from '../src/ui/server.js';
import { run, tmpTree } from './helpers.js';

export const SENTINEL = 'sentinel-ui-77e1';
const schema12 = 'APP_KEY: { kind: secret }\nMAIL_HOST: { kind: string }\nLEGACY_CACHE: { kind: url }\nAPP_ENV: { kind: string }\n';
const schema130 = `APP_KEY: { kind: secret, generate: base64:32, label: Application key }
MAILER: { kind: select, options: [smtp, ses], default: smtp, label: How e-mails are sent }
SMTP_HOST: { kind: string }
APP_ENV: { kind: string }
PAYMENT_API_KEY: { kind: string, source: vault:payments/gateway }
$migrations:
  - { since: 1.18.0, rename: MAIL_HOST, to: SMTP_HOST }
  - { since: 1.30.0, remove: LEGACY_CACHE, reason: Replaced by Redis }
`;

export async function uiProject() {
  const dir = tmpTree({ 'history/schema.yaml': schema12, 'env.schema.yaml': schema130 });
  mkdirSync(join(dir, 'srv'));
  writeFileSync(
    join(dir, '.envguardrc'),
    `project = shop-backend\n\n[profile.local]\npath = ./.env\n\n[profile.prod]\ndriver = ssh\nhost = deploy@app1\npath = ${join(dir, 'srv/.env')}\nconfirm = true\n`,
  );
  writeFileSync(join(dir, '.env'), `# envguard: version=1.30.0\nAPP_KEY=${SENTINEL}\nMAILER=smtp\nSMTP_HOST=localhost\nAPP_ENV=local\nPAYMENT_API_KEY=${SENTINEL}\n`);
  writeFileSync(join(dir, 'srv/.env'), `# envguard: version=1.2.0\nAPP_KEY=${SENTINEL}\nMAIL_HOST=mail\nAPP_ENV=production\nLEGACY_CACHE=memcached://${SENTINEL}\n`);
  expect((await run(['export', '--version', '1.2.0', '--schema', 'history/schema.yaml', '--out', 'history/m-1.2.0.json', '--project', 'shop-backend'], { cwd: dir })).code).toBe(0);
  expect((await run(['export', '--version', '1.30.0'], { cwd: dir })).code).toBe(0);
  return dir;
}

export function ioFor(dir: string, sshRunner?: SshRunner): Io {
  return { cwd: dir, env: {}, home: join(dir, 'home'), platform: process.platform, stdout: () => {}, stderr: () => {}, isTTY: false, now: () => new Date('2026-11-26T01:00:00Z'), ...(sshRunner ? { sshRunner } : {}) };
}

export const localSh = (calls: number[] = []): SshRunner => async (_a, stdin) => {
  calls.push(1);
  const r = spawnSync('/bin/sh', ['-s'], { input: stdin });
  return { code: r.status ?? 255, stdout: r.stdout, stderr: r.stderr.toString() };
};

let server: UiServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

export async function serve(dir: string, sshRunner?: SshRunner) {
  server = await startUi({ staticDir: tmpTree({ 'index.html': 'x' }), api: createApi(context(ioFor(dir, sshRunner))) });
  const s = server;
  const get = async (path: string) => {
    const r = await fetch(`http://127.0.0.1:${s.port}${path}`, { headers: { 'x-envguard-token': s.token } });
    return { status: r.status, body: (await r.json()) as any };
  };
  const post = async (path: string, body: unknown) => {
    const r = await fetch(`http://127.0.0.1:${s.port}${path}`, { method: 'POST', headers: { 'x-envguard-token': s.token, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: (await r.json()) as any };
  };
  return { get, post };
}

describe('GET /api/info', () => {
  it('lists versions and profiles without reading any target', async () => {
    const dir = await uiProject();
    const calls: number[] = [];
    const { get } = await serve(dir, localSh(calls));
    const r = await get('/api/info');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      cliVersion: '0.0.0',
      project: 'shop-backend',
      versions: ['1.2.0', '1.30.0'],
      latest: '1.30.0',
      profiles: [
        { name: 'local', target: `file://${join(dir, '.env')}`, confirm: false, env: 'local' },
        { name: 'prod', target: `ssh://deploy@app1:${join(dir, 'srv/.env')}`, confirm: true, env: 'prod' },
      ],
    });
    expect(calls).toEqual([]);
    expect((await get('/api/nope')).status).toBe(404);
  });
});

describe('envguard ui command', () => {
  it('explains when the web files are missing (standalone binary)', async () => {
    // tests run from src/, where packages/cli/src/web never exists (the web app builds into dist/web)
    const r = await run(['ui', '--no-open']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('Web UI files not found');
  });
});

describe('GET /api/release-diff', () => {
  it('returns the diff with operator actions and specs (latest by default)', async () => {
    const dir = await uiProject();
    const { get } = await serve(dir);
    const r = await get('/api/release-diff?from=1.2.0');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ project: 'shop-backend', fromVersion: '1.2.0', toVersion: '1.30.0', actions: { auto: 2, decision: 1, external: 1, none: 1 } });
    const byKey = Object.fromEntries(r.body.changes.map((c: { key: string }) => [c.key, c]));
    expect(byKey.APP_KEY).toMatchObject({ type: 'changed', action: 'none' });
    expect(byKey.MAILER).toMatchObject({ type: 'added', action: 'decision', spec: { options: ['smtp', 'ses'], default: 'smtp', label: 'How e-mails are sent' } });
    expect(byKey.PAYMENT_API_KEY).toMatchObject({ action: 'external' });
    expect(byKey.SMTP_HOST).toMatchObject({ type: 'renamed', from: 'MAIL_HOST', action: 'auto' });
    expect(byKey.LEGACY_CACHE).toMatchObject({ type: 'removed', reason: 'Replaced by Redis', action: 'auto', spec: { kind: 'url' } });
    expect((await get('/api/release-diff?from=9.9.9')).status).toBe(404);
  });
});

describe('GET /api/compare', () => {
  it('compares local with a profile: secrets only as SET + fingerprint, never the value', async () => {
    const dir = await uiProject();
    const calls: number[] = [];
    const { get } = await serve(dir, localSh(calls));
    const r = await get('/api/compare?left=local&right=prod');
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).not.toContain(SENTINEL);
    expect(r.body.left).toEqual({ profile: 'local', target: `file://${join(dir, '.env')}`, exists: true, version: '1.30.0', confirm: false });
    expect(r.body.right).toMatchObject({ profile: 'prod', version: '1.2.0', confirm: true });
    const byKey = Object.fromEntries(r.body.items.map((i: { key: string }) => [i.key, i]));
    expect(byKey.APP_KEY).toMatchObject({ sensitive: true, same: true, left: { state: 'set', fingerprint: expect.stringMatching(/^[0-9a-f]{8}$/) } });
    expect(byKey.APP_KEY.left.fingerprint).toBe(byKey.APP_KEY.right.fingerprint);
    expect(byKey.APP_ENV).toMatchObject({ sensitive: false, left: { value: 'local' }, right: { value: 'production' } });
    expect(byKey.LEGACY_CACHE).toMatchObject({ removedSince: '1.30.0', left: { state: 'missing' } });
    expect(r.body.rightCheck).toMatchObject({ exitCode: 3, missing: ['MAILER', 'PAYMENT_API_KEY'], renamed: [{ from: 'MAIL_HOST', to: 'SMTP_HOST' }], deprecated: ['LEGACY_CACHE'] });
    expect(calls.length).toBeGreaterThan(0);
  });

  it('maps CLI errors to HTTP statuses without values', async () => {
    const dir = await uiProject();
    const down: SshRunner = async () => ({ code: 255, stdout: Buffer.alloc(0), stderr: 'ssh: connect to host app1: Connection refused' });
    const { get } = await serve(dir, down);
    expect((await get('/api/compare?right=prod')).status).toBe(502);
    expect((await get('/api/compare?right=nope')).status).toBe(400);
    expect((await get('/api/compare')).status).toBe(400);
  });
});
