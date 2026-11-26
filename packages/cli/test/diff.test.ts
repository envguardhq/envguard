import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SshRunner } from '../src/drivers/ssh.js';
import { run, tmpTree } from './helpers.js';

const SENTINEL = 'sentinel-diff-a1b2';
const v12 = 'APP_KEY: { kind: secret }\nMAIL_HOST: { kind: string }\nLEGACY_CACHE: { kind: url }\nSESSION_TTL: { kind: number, default: 3600 }\nAPP_ENV: { kind: string }\n';
const v130 = `APP_KEY: { kind: secret }
SMTP_HOST: { kind: string }
SESSION_TTL: { kind: number, default: 7200, min: 300 }
MAILER: { kind: select, options: [smtp, ses], default: smtp }
APP_ENV: { kind: string }
DATABASE_URL: { kind: url }
$migrations:
  - { since: 1.18.0, rename: MAIL_HOST, to: SMTP_HOST }
  - { since: 1.30.0, remove: LEGACY_CACHE, reason: Replaced by Redis }
`;
const localSh: SshRunner = async (_a, stdin) => {
  const r = spawnSync('/bin/sh', ['-s'], { input: stdin });
  return { code: r.status ?? 255, stdout: r.stdout, stderr: r.stderr.toString() };
};

async function project() {
  const dir = tmpTree({ 'old/env.schema.yaml': v12, 'env.schema.yaml': v130 });
  writeFileSync(join(dir, '.envguardrc'), `[profile.local]\npath = ./.env\n\n[profile.prod]\ndriver = ssh\nhost = deploy@app1\npath = ${join(dir, 'srv/.env')}\n`);
  writeFileSync(join(dir, '.env'), `APP_KEY=${SENTINEL}\nAPP_ENV=local\nSMTP_HOST=localhost\nDATABASE_URL=postgres://shop:${SENTINEL}@localhost/shop\nEXTRA=${SENTINEL}\n`);
  const { mkdirSync } = await import('node:fs');
  mkdirSync(join(dir, 'srv'));
  writeFileSync(join(dir, 'srv/.env'), `APP_KEY=${SENTINEL}\nAPP_ENV=production\nDATABASE_URL=postgres://shop:other@db1/shop\n`);
  expect((await run(['export', '--version', '1.2.0', '--schema', 'old/env.schema.yaml', '--out', 'old/m.json'], { cwd: dir })).code).toBe(0);
  expect((await run(['export', '--version', '1.30.0'], { cwd: dir })).code).toBe(0);
  return dir;
}

describe('envguard diff', () => {
  it('version vs. version from manifest files', async () => {
    const dir = await project();
    const r = await run(['diff', '--from', 'old/m.json'], { cwd: dir });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`◆ EnvGuard · ${dir.split('/').pop()}  v1.2.0 → v1.30.0

  + DATABASE_URL   added    url
  + MAILER         added    select
  ~ SESSION_TTL    changed  default: 3600 → 7200, min: – → 300
  → MAIL_HOST      renamed  → SMTP_HOST (since v1.18.0)
  - LEGACY_CACHE   removed  since v1.30.0 · Replaced by Redis

  2 added · 1 changed · 1 renamed · 1 removed · 2 unchanged
`);
    const json = JSON.parse((await run(['diff', '--from', 'old/m.json', '--to', 'env.manifest.json', '--json'], { cwd: dir })).stdout);
    expect(json.summary).toEqual({ added: 2, changed: 1, renamed: 1, removed: 1, unchanged: 2 });
  });

  it('local vs. profile: values side by side, secrets only as SET, URL passwords masked', async () => {
    const dir = await project();
    const r = await run(['diff', 'prod'], { cwd: dir, sshRunner: localSh });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('= APP_KEY        SET');
    expect(r.stdout).toContain('≠ APP_ENV        local');
    expect(r.stdout).toMatch(/≠ APP_ENV +local +production/);
    expect(r.stdout).toMatch(/≠ DATABASE_URL +postgres:\/\/shop:•••@localhost\/shop +postgres:\/\/shop:•••@db1\/shop/);
    expect(r.stdout).toMatch(/≠ EXTRA +SET +MISSING/);
    expect(r.stdout + r.stderr).not.toContain(SENTINEL);
    expect(r.stdout).not.toContain('other');
  });

  it('profile vs. profile as JSON without values of secrets', async () => {
    const dir = await project();
    const r = await run(['diff', 'local', 'prod', '--json'], { cwd: dir, sshRunner: localSh });
    const json = JSON.parse(r.stdout);
    expect(json.items.find((i: { key: string }) => i.key === 'APP_KEY')).toMatchObject({ sensitive: true, same: true, left: { state: 'set' } });
    expect(r.stdout).not.toContain(SENTINEL);
  });

  it('usage errors and missing manifests', async () => {
    const dir = await project();
    expect((await run(['diff'], { cwd: dir })).code).toBe(2);
    expect((await run(['diff', 'a', 'b', 'c'], { cwd: dir })).code).toBe(2);
    expect((await run(['diff', '--from', '1.2.0'], { cwd: dir })).code).toBe(7);
    expect((await run(['diff', '--from', 'old/m.json', 'prod'], { cwd: dir })).code).toBe(2);
    expect((await run(['diff', 'nope'], { cwd: dir })).code).toBe(2);
  });
});
