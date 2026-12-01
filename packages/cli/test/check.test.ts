import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SshRunner } from '../src/drivers/ssh.js';
import { run, tmpTree } from './helpers.js';

const SENTINEL = 'sentinel-check-31f0';
const schema = `
APP_KEY: { kind: secret, generate: base64:32 }
MAILER: { kind: select, options: [smtp, ses, log], default: smtp, label: How e-mails are sent }
SMTP_HOST: { kind: string }
SMTP_PORT: { kind: port, default: 587 }
PAYMENT_API_KEY: { kind: string, source: vault:payments/gateway }
SENTRY_DSN: { kind: url, required: false, env: { prod: { required: true } } }
$migrations:
  - { since: 1.18.0, rename: MAIL_HOST, to: SMTP_HOST }
  - { since: 1.30.0, remove: LEGACY_CACHE, reason: Replaced by Redis }
`;
const rc = `project = shop-backend
manifest = ./dist/env.manifest.json

[profile.local]
driver = file
path = ./.env

[profile.prod]
driver = ssh
host = deploy@app1.example.com
path = __PROD__
`;
const oldEnv = `# envguard: version=1.2.0
MAIL_HOST=mail.example.com
PAYMENT_API_KEY=${SENTINEL}
LEGACY_CACHE=memcached://${SENTINEL}
`;
const goodEnv = `APP_KEY=${SENTINEL}\nMAILER=smtp\nSMTP_HOST=mail\nSMTP_PORT=587\nPAYMENT_API_KEY=${SENTINEL}\n`;

const localSh: SshRunner = async (_args, stdin) => {
  const r = spawnSync('/bin/sh', ['-s'], { input: stdin });
  return { code: r.status ?? 255, stdout: r.stdout, stderr: r.stderr.toString() };
};

async function project(env: string) {
  const dir = tmpTree({ 'env.schema.yaml': schema, '.envguardrc': rc, '.env': env, 'srv/.env': env });
  const { writeFileSync } = await import('node:fs');
  writeFileSync(join(dir, '.envguardrc'), rc.replace('__PROD__', join(dir, 'srv/.env')));
  expect((await run(['export', '--version', '1.30.0'], { cwd: dir })).code).toBe(0);
  return dir;
}

describe('envguard check', () => {
  it('reports what sync has to do, in the design format, with exit 3', async () => {
    const dir = await project(oldEnv);
    const r = await run(['check', '--to', '1.30.0'], { cwd: dir });
    expect(r.code).toBe(3);
    expect(r.stdout).toBe(`◆ EnvGuard · shop-backend
  target   file://${join(dir, '.env')}
  version  v1.2.0 → v1.30.0

  ✗ APP_KEY          missing    secret · will be generated
  ✗ MAILER           missing    select · needs a decision
  → MAIL_HOST        rename     → SMTP_HOST
  ✗ SMTP_PORT        missing    port · default available
  ! LEGACY_CACHE     deprecated since v1.30.0 · Replaced by Redis
  ✓ 2 more variables OK

  3 missing · 1 migration · 1 deprecated
  Next: envguard sync --profile local --to 1.30.0
  exit 3 (sync required)
`);
    expect(r.stdout + r.stderr).not.toContain(SENTINEL);
  });

  it('the header names the configured project (client/project), not the manifest\'s; --json keeps the manifest field', async () => {
    const dir = await project(oldEnv);
    writeFileSync(join(dir, '.envguardrc'), readFileSync(join(dir, '.envguardrc'), 'utf8').replace('project = shop-backend', 'project = acme/shop-backend'));
    expect((await run(['check', '--to', '1.30.0'], { cwd: dir })).stdout).toMatch(/^◆ EnvGuard · acme\/shop-backend\n/);
    expect(JSON.parse((await run(['check', '--to', '1.30.0', '--json'], { cwd: dir })).stdout).project).toBe('shop-backend');
  });

  it('--json has needsInput, no values, and nothing else on stdout', async () => {
    const dir = await project(oldEnv);
    const r = await run(['check', '--json'], { cwd: dir });
    const json = JSON.parse(r.stdout);
    expect(json).toMatchObject({ ok: false, exitCode: 3, target: `file://${join(dir, '.env')}`, fromVersion: '1.2.0', toVersion: '1.30.0', needsInput: ['MAILER', 'SMTP_PORT'] });
    expect(json.summary).toMatchObject({ missing: 3, invalid: 0, deprecated: 1, renamed: 1 });
    expect(json.items).toContainEqual({ key: 'SMTP_HOST', status: 'rename', kind: 'string', from: 'MAIL_HOST', autoFix: true });
    expect(r.stdout).not.toContain(SENTINEL);
  });

  it('exit 0 when up to date, 5 for deprecations only with --strict, quiet prints nothing', async () => {
    const dir = await project(goodEnv);
    const ok = await run(['check'], { cwd: dir });
    expect(ok.code).toBe(0);
    expect(ok.stdout).toContain('  ✓ 6 variables OK\n\n  up to date\n  exit 0 (OK)\n');
    const dep = await project(`${goodEnv}LEGACY_CACHE=x\n`);
    expect((await run(['check'], { cwd: dep })).code).toBe(0);
    expect((await run(['check', '--strict'], { cwd: dep })).code).toBe(5);
    const quiet = await run(['check', '--quiet'], { cwd: dep });
    expect(quiet.stdout).toBe('');
  });

  it('invalid values win over missing ones (exit 4) and are named without the value', async () => {
    const dir = await project(`SMTP_PORT=${SENTINEL}\n`);
    const r = await run(['check'], { cwd: dir });
    expect(r.code).toBe(4);
    expect(r.stdout).toContain('✗ SMTP_PORT        invalid    port · line 1: Must be a port number (1-65535)');
    expect(r.stdout).not.toContain(SENTINEL);
  });

  it('defaults = skip and env overrides follow the profile', async () => {
    const dir = await project(goodEnv.replace('MAILER=smtp\n', '').replace('SMTP_PORT=587\n', ''));
    expect((await run(['check', '--defaults', 'skip'], { cwd: dir })).code).toBe(0);
    expect((await run(['check', '--defaults', 'write'], { cwd: dir })).code).toBe(3);
    expect((await run(['check', '--defaults', 'maybe'], { cwd: dir })).code).toBe(2);
  });

  it('works over ssh (script run locally) and uses the profile name for env overrides', async () => {
    const dir = await project(goodEnv);
    const r = await run(['check', '--profile', 'prod', '--json'], { cwd: dir, sshRunner: localSh });
    expect(JSON.parse(r.stdout)).toMatchObject({ target: `ssh://deploy@app1.example.com:${join(dir, 'srv/.env')}`, needsInput: ['SENTRY_DSN'] });
    expect(r.code).toBe(3);
  });

  it('exit 6 when the target is unreachable, 7 without the manifest or with another version, 2 for an unknown profile', async () => {
    const dir = await project(goodEnv);
    const down: SshRunner = async () => ({ code: 255, stdout: Buffer.alloc(0), stderr: 'ssh: connect to host app1 port 22: Connection refused\n' });
    const r6 = await run(['check', '--profile', 'prod'], { cwd: dir, sshRunner: down });
    expect(r6.code).toBe(6);
    expect(r6.stderr).toContain('Connection refused');
    expect((await run(['check', '--to', '1.31.0'], { cwd: dir })).code).toBe(7);
    expect((await run(['check', '--manifest', 'nope.json'], { cwd: dir })).code).toBe(7);
    expect((await run(['check', '--profile', 'qa'], { cwd: dir })).code).toBe(2);
  });

  it('reports broken lines as warnings without their content', async () => {
    const dir = await project(`${goodEnv}${SENTINEL} broken\n`);
    const r = await run(['check'], { cwd: dir });
    expect(r.stdout).toContain('! Line 6 is not a valid KEY=value entry; it will be kept unchanged');
    expect(r.stdout).not.toContain(SENTINEL);
    expect(readFileSync(join(dir, '.env'), 'utf8')).toContain(SENTINEL);
  });
});

describe('profile env name', () => {
  it('`env =` in the profile selects schema overrides (flag > profile > profile name)', async () => {
    const dir = await project(goodEnv);
    const { appendFileSync } = await import('node:fs');
    appendFileSync(join(dir, '.envguardrc'), '\n[profile.live]\npath = ./.env\nenv = prod\n');
    expect(JSON.parse((await run(['check', '--profile', 'live', '--json'], { cwd: dir })).stdout).needsInput).toEqual(['SENTRY_DSN']);
    expect((await run(['check', '--profile', 'live', '--env', 'dev', '--quiet'], { cwd: dir })).code).toBe(0);
    expect((await run(['check', '--profile', 'local', '--quiet'], { cwd: dir })).code).toBe(0);
  });

  it('demo examples/shop-backend: the SENTRY_DSN override applies to the prod profile used by seed, tokens and snapshots (QA-04)', async () => {
    const example = join(import.meta.dirname, '../../../examples/shop-backend');
    // the example .envguardrc names the same environment the demo seed binds tokens and snapshots to
    expect(readFileSync(join(example, '.envguardrc'), 'utf8')).toMatch(/^env\s*=\s*prod\b/m);
    const dir = tmpTree({
      'env.schema.yaml': readFileSync(join(example, 'env.schema.yaml'), 'utf8'),
      // like scripts/local.mjs (playground) and scripts/team-e2e.mjs
      '.envguardrc': 'project = shop-backend\nmanifest = ./env.manifest.json\n\n[profile.prod]\npath = ./prod.env\nenv = prod\n\n[profile.staging]\npath = ./prod.env\nenv = staging\n',
      'prod.env': `# envguard: version=1.30.0\nAPP_KEY=base64:${SENTINEL}\nAPP_ENV=production\nDATABASE_URL=postgres://shop:${SENTINEL}@db/shop\nSMTP_HOST=mail\nPAYMENT_API_KEY=sk_live_${SENTINEL}\n`,
    });
    expect((await run(['export', '--version', '1.30.0'], { cwd: dir })).code).toBe(0);
    const prod = await run(['check', '--profile', 'prod', '--json'], { cwd: dir });
    expect(JSON.parse(prod.stdout).needsInput).toContain('SENTRY_DSN');
    expect(prod.stdout + prod.stderr).not.toContain(SENTINEL);
    const staging = await run(['check', '--profile', 'staging', '--json'], { cwd: dir });
    expect(JSON.parse(staging.stdout).needsInput).not.toContain('SENTRY_DSN');
  });

  it('warns about env.<name> overrides that match no profile environment; exit 5 only with --strict (QA-04)', async () => {
    const dir = await project(goodEnv);
    const { appendFileSync } = await import('node:fs');
    appendFileSync(join(dir, 'env.schema.yaml'), 'ALERTS: { kind: string, required: false, env: { production: { required: true } } }\n');
    expect((await run(['export', '--version', '1.30.0'], { cwd: dir })).code).toBe(0);
    const warning = 'ALERTS: env.production matches no profile environment (local, prod)';
    const text = await run(['check'], { cwd: dir });
    expect(text.code).toBe(0);
    expect(text.stdout).toContain(warning);
    expect(JSON.parse((await run(['check', '--json'], { cwd: dir })).stdout).warnings).toContain(warning);
    expect((await run(['check', '--strict', '--quiet'], { cwd: dir })).code).toBe(5);
    appendFileSync(join(dir, '.envguardrc'), '\n[profile.live]\npath = ./.env\nenv = production\n');
    expect((await run(['check', '--strict', '--quiet'], { cwd: dir })).code).toBe(0);
  });

  it('envguard --version prints the CLI version', async () => {
    const r = await run(['--version']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/^\d+\.\d+\.\d+\n$/);
  });
});
