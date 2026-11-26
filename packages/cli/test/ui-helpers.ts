import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect } from 'vitest';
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

/** Server started by serve(); closed after each test of the importing file. */
let server: UiServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

/** Everything the server wrote to stderr in the current test. */
export const serverLog: string[] = [];

export async function serve(dir: string, sshRunner?: SshRunner) {
  serverLog.length = 0;
  const io = { ...ioFor(dir, sshRunner), stderr: (t: string) => void serverLog.push(t) };
  server = await startUi({ staticDir: tmpTree({ 'index.html': 'x' }), api: createApi(context(io)), log: (l) => serverLog.push(l) });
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

