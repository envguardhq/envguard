import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getValue, parse } from '@envguardhq/core';
import type { SshRunner } from '../src/drivers/ssh.js';
import type { Prompter } from '../src/prompter.js';
import { run, tmpTree } from './helpers.js';

const SENTINEL = 'sentinel-sync-c0ffee';
const schema = `
APP_KEY: { kind: secret, generate: base64:32, label: Application key }
MAILER: { kind: select, options: [smtp, ses, log], default: smtp, label: How e-mails are sent }
SMTP_HOST: { kind: string }
SMTP_PORT: { kind: port, default: 587 }
SMTP_PASSWORD: { kind: secret, required: false }
DATABASE_URL: { kind: url }
$migrations:
  - { since: 1.18.0, rename: MAIL_HOST, to: SMTP_HOST }
  - { since: 1.30.0, remove: LEGACY_CACHE, reason: Replaced by Redis }
`;
const rc = (dir: string) => `project = shop-backend
manifest = ./env.manifest.json

[profile.local]
path = ./.env

[profile.prod]
driver = ssh
host = deploy@app1.example.com
path = ${join(dir, 'srv/.env')}
confirm = true
`;
const oldEnv = `# envguard: version=1.2.0
# keep this comment
MAIL_HOST=mail.example.com
DATABASE_URL=postgres://shop:${SENTINEL}@db/shop
LEGACY_CACHE=memcached://x
`;

const localSh: SshRunner = async (_a, stdin) => {
  const r = spawnSync('/bin/sh', ['-s'], { input: stdin });
  return { code: r.status ?? 255, stdout: r.stdout, stderr: r.stderr.toString() };
};

async function project(env = oldEnv) {
  const dir = tmpTree({ 'env.schema.yaml': schema, '.env': env, 'srv/.env': env });
  writeFileSync(join(dir, '.envguardrc'), rc(dir));
  expect((await run(['export', '--version', '1.30.0'], { cwd: dir })).code).toBe(0);
  return dir;
}
const read = (dir: string, f = '.env') => readFileSync(join(dir, f), 'utf8');

function scripted(answers: (string | boolean)[], log: string[] = []): Prompter {
  const next = (q: string) => {
    log.push(q);
    if (!answers.length) throw new Error(`unexpected question: ${q}`);
    return answers.shift() as never;
  };
  return {
    select: async (m) => next(m),
    text: async (m, o) => {
      const a = next(m) as string;
      const problem = o.validate(a);
      if (problem) throw new Error(`invalid scripted answer for ${m}: ${problem}`);
      return a;
    },
    confirm: async (m) => next(m),
  };
}

describe('envguard sync – non-interactive', () => {
  it('the header names the configured project (client/project), not the manifest\'s', async () => {
    const dir = await project();
    writeFileSync(join(dir, '.envguardrc'), read(dir, '.envguardrc').replace('project = shop-backend', 'project = acme/shop-backend'));
    expect((await run(['sync'], { cwd: dir })).stdout).toMatch(/^┌  EnvGuard sync · acme\/shop-backend → /);
  });

  it('exits 3 and lists what needs input, writing nothing', async () => {
    const dir = await project();
    const r = await run(['sync'], { cwd: dir });
    expect(r.code).toBe(3);
    expect(r.stderr).toContain('needs input: MAILER, SMTP_PORT');
    expect(read(dir)).toBe(oldEnv);
    expect(readdirSync(dir).filter((f) => f.includes('.bak.'))).toEqual([]);
  });

  it('applies migrations, generates secrets, uses defaults and checks again (exit 0)', async () => {
    const dir = await project();
    const r = await run(['sync', '--accept-defaults'], { cwd: dir });
    expect(r.code).toBe(0);
    const text = read(dir);
    const doc = parse(text);
    expect(text.startsWith('# envguard: version=1.30.0 synced=2026-11-26T01:00Z\n# keep this comment\nSMTP_HOST=mail.example.com\n')).toBe(true);
    expect(text).toContain('# [envguard] deprecated since 1.30.0: Replaced by Redis\n# LEGACY_CACHE=memcached://x\n');
    expect(text).toContain('# --- added by envguard 1.30.0 (2026-11-26) ---\n# Application key\nAPP_KEY=');
    expect(text).toContain('# How e-mails are sent\n# envguard:default\nMAILER=smtp\n# envguard:default\nSMTP_PORT=587\n');
    const key = getValue(doc, 'APP_KEY') as string;
    expect(atob(key)).toHaveLength(32);
    expect(r.stdout).not.toContain(key);
    expect(r.stdout).not.toContain(SENTINEL);
    expect(r.stdout).toMatch(/APP_KEY {2}generated base64:32 · SET · [0-9a-f]{8}/);
    expect(r.stdout).toContain('Backup created .env.bak.20261126T010000Z');
    expect(r.stdout).toContain('✓ check OK (exit 0)');
    expect(readFileSync(join(dir, '.env.bak.20261126T010000Z'), 'utf8')).toBe(oldEnv);
  });

  it('takes --answers and --set (later wins) and masks secrets in the summary', async () => {
    const dir = await project();
    writeFileSync(join(dir, 'answers.json'), JSON.stringify({ MAILER: 'ses', SMTP_PORT: 2525, APP_KEY: SENTINEL }));
    const r = await run(['sync', '--answers', 'answers.json', '--set', 'SMTP_PORT=25', '--set', `SMTP_PASSWORD=${SENTINEL}`], { cwd: dir });
    expect(r.code).toBe(0);
    const doc = parse(read(dir));
    expect([getValue(doc, 'MAILER'), getValue(doc, 'SMTP_PORT'), getValue(doc, 'APP_KEY'), getValue(doc, 'SMTP_PASSWORD')]).toEqual(['ses', '25', SENTINEL, SENTINEL]);
    expect(r.stdout).toContain('MAILER  ses');
    expect(r.stdout).toMatch(/APP_KEY {2}given · SET · [0-9a-f]{8}/);
    expect(r.stdout).toMatch(/SMTP_PASSWORD {2}SET · [0-9a-f]{8}/);
    expect(r.stdout + r.stderr).not.toContain(SENTINEL);
  });

  it('never echoes the --answers argument (inline JSON with secrets by mistake) – QA-01', async () => {
    const dir = await project();
    const inline = JSON.stringify({ SMTP_PASSWORD: SENTINEL, DATABASE_URL: `postgres://a:${SENTINEL}@h/d` });
    const r = await run(['sync', '--non-interactive', '--answers', inline], { cwd: dir });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('Cannot read --answers file: ENOENT (expects a path to a JSON file)');
    expect(r.stdout + r.stderr).not.toContain(SENTINEL);
    // a file that is not valid JSON: neither its name nor its content
    writeFileSync(join(dir, `${SENTINEL}.json`), `{ "SMTP_PASSWORD": "${SENTINEL}"`);
    const bad = await run(['sync', '--answers', `${SENTINEL}.json`], { cwd: dir });
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain('Cannot read --answers file: not valid JSON');
    expect(bad.stdout + bad.stderr).not.toContain(SENTINEL);
    writeFileSync(join(dir, 'list.json'), JSON.stringify([SENTINEL]));
    const list = await run(['sync', '--answers', 'list.json'], { cwd: dir });
    expect(list.stderr).toContain('--answers file must contain a JSON object');
    expect(list.stdout + list.stderr).not.toContain(SENTINEL);
  });

  it('rejects invalid (exit 4) and unknown (exit 2) answers before touching anything', async () => {
    const dir = await project();
    const bad = await run(['sync', '--set', `SMTP_PORT=${SENTINEL}`], { cwd: dir });
    expect(bad.code).toBe(4);
    expect(bad.stderr).toContain('Invalid value for SMTP_PORT: Must be a port number (1-65535)');
    expect(bad.stderr).not.toContain(SENTINEL);
    expect((await run(['sync', '--set', 'NOPE=1'], { cwd: dir })).code).toBe(2);
    expect((await run(['sync', '--set', 'novalue'], { cwd: dir })).code).toBe(2);
    expect(read(dir)).toBe(oldEnv);
  });

  it('--dry-run shows the plan and writes nothing (no lock, no backup)', async () => {
    const dir = await project();
    const r = await run(['sync', '--accept-defaults', '--dry-run'], { cwd: dir });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('MAIL_HOST → SMTP_HOST  value carried over');
    expect(r.stdout).toContain('Dry run – nothing was written');
    expect(read(dir)).toBe(oldEnv);
    expect(readdirSync(dir).sort()).toEqual(['.env', '.envguardrc', 'env.manifest.json', 'env.schema.yaml', 'srv']);
  });

  it('--removed remove deletes deprecated keys; a second run is a no-op', async () => {
    const dir = await project();
    expect((await run(['sync', '--accept-defaults', '--removed', 'remove'], { cwd: dir })).code).toBe(0);
    expect(read(dir)).not.toContain('LEGACY_CACHE');
    const before = read(dir);
    const again = await run(['sync', '--accept-defaults'], { cwd: dir });
    expect(again.code).toBe(0);
    expect(again.stdout).toContain('Already up to date (v1.30.0) – nothing to write');
    expect(read(dir)).toBe(before);
  });

  it('a profile with confirm = true needs --confirm <name> without a terminal; works over ssh', async () => {
    const dir = await project();
    const no = await run(['sync', '--profile', 'prod', '--accept-defaults'], { cwd: dir, sshRunner: localSh });
    expect(no.code).toBe(2);
    expect(no.stderr).toContain('pass --confirm prod');
    expect((await run(['sync', '--profile', 'prod', '--accept-defaults', '--confirm', 'staging'], { cwd: dir, sshRunner: localSh })).code).toBe(2);
    const yes = await run(['sync', '--profile', 'prod', '--accept-defaults', '--confirm', 'prod'], { cwd: dir, sshRunner: localSh });
    expect(yes.code).toBe(0);
    expect(read(dir, 'srv/.env')).toContain('SMTP_HOST=mail.example.com');
    expect(existsSync(join(dir, 'srv/.env.lock.d'))).toBe(false);
  });

  it('refuses when an unterminated quote would swallow new lines (exit 1, file untouched)', async () => {
    const dir = await project(`BROKEN="${SENTINEL}\nMAIL_HOST=m\nDATABASE_URL=https://x\n`);
    const r = await run(['sync', '--accept-defaults', '--set', "SMTP_PASSWORD=#'"], { cwd: dir });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('unterminated quote on line 1');
    expect(read(dir)).toContain(`BROKEN="${SENTINEL}\nMAIL_HOST=m\n`);
    expect(r.stderr + r.stdout).not.toContain(SENTINEL);
  });

  it('updates an unchanged default only when accepted', async () => {
    const dir = await project('APP_KEY=k\nMAILER=smtp\nSMTP_HOST=h\n# envguard:default\nSMTP_PORT=25\nDATABASE_URL=https://x\n');
    expect((await run(['sync'], { cwd: dir })).code).toBe(0);
    expect(getValue(parse(read(dir)), 'SMTP_PORT')).toBe('25');
    expect((await run(['sync', '--accept-defaults'], { cwd: dir })).code).toBe(0);
    expect(getValue(parse(read(dir)), 'SMTP_PORT')).toBe('587');
  });
});

describe('envguard sync – interactive (scripted prompter)', () => {
  it('asks for decisions and values, then for confirmation', async () => {
    const dir = await project();
    const log: string[] = [];
    const r = await run(['sync'], { cwd: dir, isTTY: true, prompter: scripted(['comment', 'log', '2525', true], log) });
    expect(r.code).toBe(0);
    expect(log).toEqual([
      'Deprecated: LEGACY_CACHE',
      'MAILER – How e-mails are sent',
      'SMTP_PORT',
      `Write changes to file://${join(dir, '.env')}?`,
    ]);
    const doc = parse(read(dir));
    expect([getValue(doc, 'MAILER'), getValue(doc, 'SMTP_PORT')]).toEqual(['log', '2525']);
  });

  it('declining the confirmation writes nothing', async () => {
    const dir = await project();
    const r = await run(['sync', '--accept-defaults'], { cwd: dir, isTTY: true, prompter: scripted(['comment', false]) });
    expect(r.code).toBe(1);
    expect(read(dir)).toBe(oldEnv);
  });

  it('confirm = true asks to type the environment name', async () => {
    const dir = await project();
    const log: string[] = [];
    const r = await run(['sync', '--profile', 'prod', '--accept-defaults', '--removed', 'comment'], { cwd: dir, isTTY: true, sshRunner: localSh, prompter: scripted(['prod'], log) });
    expect(r.code).toBe(0);
    expect(log).toEqual([`Profile prod requires confirmation – type prod to write ssh://deploy@app1.example.com:${join(dir, 'srv/.env')}`]);
  });

  it('--non-interactive never prompts even on a terminal', async () => {
    const dir = await project();
    const r = await run(['sync', '--non-interactive'], { cwd: dir, isTTY: true, prompter: scripted([]) });
    expect(r.code).toBe(3);
  });
});

describe('envguard sync – review fixes', () => {
  it('rejects stray positional arguments like `sync prod` (exit 2)', async () => {
    const dir = await project();
    const r = await run(['sync', 'prod'], { cwd: dir });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('did you mean --profile prod?');
    expect((await run(['check', 'prod'], { cwd: dir })).code).toBe(2);
    // anything that is not a known profile name may be a secret (e.g. `--set KEY value`): never echoed
    for (const argv of [['sync', '--set', 'SMTP_PASSWORD', SENTINEL], ['check', SENTINEL], ['diff', '--from', 'env.manifest.json', 'x', 'y', SENTINEL]]) {
      const hidden = await run(argv, { cwd: dir });
      expect(hidden.code).toBe(2);
      expect(hidden.stdout + hidden.stderr).not.toContain(SENTINEL);
    }
    const hidden = await run(['sync', '--set', 'SMTP_PASSWORD', SENTINEL], { cwd: dir });
    expect(hidden.stderr).toContain('Unexpected argument (value hidden; did you mean --profile <name>?)');
  });

  it('a repeated deploy with the same --answers changes nothing and makes no backup', async () => {
    const dir = await project();
    writeFileSync(join(dir, 'a.json'), JSON.stringify({ MAILER: 'ses', SMTP_PORT: 25, APP_KEY: 'k', SMTP_HOST: 'mail.example.com', DATABASE_URL: `postgres://shop:${SENTINEL}@db/shop` }));
    expect((await run(['sync', '--answers', 'a.json'], { cwd: dir })).code).toBe(0);
    const before = read(dir);
    const backups = readdirSync(dir).filter((f) => f.includes('.bak.'));
    const again = await run(['sync', '--answers', 'a.json'], { cwd: dir, now: () => new Date('2026-11-26T05:00:00Z') });
    expect(again.code).toBe(0);
    expect(again.stdout).toContain('Already up to date');
    expect(read(dir)).toBe(before);
    expect(readdirSync(dir).filter((f) => f.includes('.bak.'))).toEqual(backups);
  });

  it('--set on a default-marked key drops the marker, so --accept-defaults will not revert it', async () => {
    const dir = await project('APP_KEY=k\nMAILER=smtp\nSMTP_HOST=h\n# envguard:default\nSMTP_PORT=587\nDATABASE_URL=https://x\n');
    expect((await run(['sync', '--set', 'SMTP_PORT=2525'], { cwd: dir })).code).toBe(0);
    expect(read(dir)).toContain('SMTP_HOST=h\nSMTP_PORT=2525\n');
    expect((await run(['sync', '--accept-defaults'], { cwd: dir })).code).toBe(0);
    expect(getValue(parse(read(dir)), 'SMTP_PORT')).toBe('2525');
  });

  it.each(['local', 'prod'])('first sync without a .env (%s) creates it with 0600 and no backup', async (profile) => {
    const dir = await project();
    const { rmSync, statSync } = await import('node:fs');
    const file = profile === 'local' ? join(dir, '.env') : join(dir, 'srv/.env');
    rmSync(file);
    const r = await run(['sync', '--profile', profile, '--accept-defaults', '--set', 'SMTP_HOST=h', '--set', 'DATABASE_URL=https://db', '--confirm', profile], { cwd: dir, sshRunner: localSh });
    expect(r.code).toBe(0);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(r.stdout).not.toContain('Backup created');
    expect((await run(['check', '--profile', profile, '--quiet'], { cwd: dir, sshRunner: localSh })).code).toBe(0);
  });

  it('--dry-run without answers shows the plan, marks what needs input and exits 3', async () => {
    const dir = await project();
    const r = await run(['sync', '--dry-run'], { cwd: dir });
    expect(r.code).toBe(3);
    expect(r.stdout).toContain('MAIL_HOST → SMTP_HOST  value carried over');
    expect(r.stdout).toContain('◻  MAILER  needs input');
    expect(r.stderr).toContain('needs input: MAILER, SMTP_PORT');
    expect(read(dir)).toBe(oldEnv);
  });

  it('a generate spec that contradicts its own pattern is a schema problem (exit 2)', async () => {
    const dir = tmpTree({ 'env.schema.yaml': 'APP_KEY:\n  kind: secret\n  generate: base64:32\n  pattern: "^base64:"\n', '.env': '' });
    writeFileSync(join(dir, '.envguardrc'), '[profile.local]\npath = ./.env\n');
    expect((await run(['export', '--version', '1.0.0'], { cwd: dir })).code).toBe(0);
    const r = await run(['sync'], { cwd: dir });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('APP_KEY generate base64:32 does not satisfy its own pattern');
  });

  it('on a terminal a matching --confirm skips the typed confirmation', async () => {
    const dir = await project();
    const r = await run(['sync', '--profile', 'prod', '--accept-defaults', '--removed', 'comment', '--confirm', 'prod'], { cwd: dir, isTTY: true, sshRunner: localSh, prompter: scripted([]) });
    expect(r.code).toBe(0);
  });
});

describe('forgotten --set', () => {
  it.each(['sync', 'check'])('%s KEY=value never echoes the value', async (cmd) => {
    const dir = await project();
    const r = await run([cmd, `DB_PASSWORD=${SENTINEL}`], { cwd: dir });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('did you mean --set DB_PASSWORD=…?');
    expect(r.stdout + r.stderr).not.toContain(SENTINEL);
  });
});
