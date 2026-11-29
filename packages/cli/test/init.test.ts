import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadSchema } from '@envguardhq/core';
import { guessKind } from '../src/commands/init.js';
import { run, tmpTree } from './helpers.js';

const SENTINEL = 'sentinel-init-77aa';
const env = `APP_ENV=production
APP_DEBUG=false
APP_URL=https://shop.example.sk
APP_KEY=base64:q3J0eXBlcXdlcnR5dWlvcGFzZGZnaGprbHp4Y3Y=
DB_PORT=3306
DB_PASSWORD=${SENTINEL}
SESSION_LIFETIME=120
MAIL_FROM=hello@example.com
STRIPE_SECRET=${SENTINEL}
EMPTY=
my.dotted.key=1
`;

describe('guessKind', () => {
  it.each([
    ['DB_PORT', '3306', 'port'],
    ['PORT', '80', 'port'],
    ['WORKERS', '4', 'number'],
    ['RATIO', '0.5', 'number'],
    ['DEBUG', 'false', 'boolean'],
    ['APP_URL', 'https://x.sk', 'url'],
    ['DATABASE_URL', 'postgres://u:p@db/x', 'secret'], // SEC-16: a password in the URL
    ['MAIL_FROM', 'a@b.sk', 'email'],
    ['DB_PASSWORD', 'x', 'secret'],
    ['API_TOKEN', 'abc', 'secret'],
    ['APP_KEY', 'base64:abc', 'secret'],
    ['RANDOM', 'q3J0eXBlcXdlcnR5dWlvcGFzZGZnaGprbHp4Y3Y9', 'secret'],
    ['APP_NAME', 'Shop Backend', 'string'],
    ['EMPTY', '', 'string'],
  ])('%s=%s → %s', (key, value, kind) => {
    expect(guessKind(key, value)).toBe(kind);
  });
});

describe('envguard init', () => {
  it('creates a valid schema with guessed kinds and an .envguardrc, never copying values', async () => {
    const dir = tmpTree({ '.env': env });
    const r = await run(['init'], { cwd: dir });
    expect(r.code).toBe(0);
    const yaml = readFileSync(join(dir, 'env.schema.yaml'), 'utf8');
    expect(yaml).not.toContain(SENTINEL);
    expect(yaml).not.toContain('shop.example.sk');
    const { schema, errors } = loadSchema(yaml);
    expect(errors).toEqual([]);
    expect(Object.fromEntries(Object.entries(schema.vars).map(([k, v]) => [k, v.kind]))).toEqual({
      APP_ENV: 'string', APP_DEBUG: 'boolean', APP_URL: 'url', APP_KEY: 'secret', DB_PORT: 'port', DB_PASSWORD: 'secret',
      SESSION_LIFETIME: 'number', MAIL_FROM: 'email', STRIPE_SECRET: 'secret', EMPTY: 'string',
    });
    expect(schema.vars.EMPTY).toEqual({ kind: 'string', required: false });
    expect(r.stderr).toContain('skipped my.dotted.key');
    expect(readFileSync(join(dir, '.envguardrc'), 'utf8')).toMatch(/^project = .+\n[\s\S]*\[profile\.local\]\ndriver = file\npath = \.\/\.env\n/);
    expect(r.stdout + r.stderr).not.toContain(SENTINEL);
  });

  it('URLs with a password or a credential parameter are guessed as secret (SEC-16)', () => {
    for (const v of ['postgres://app:pw@db/prod', 'postgresql://db/app?user=app&password=x', 'https://h/x?sig=abc', 'redis://:pw@cache:6379', 'jdbc:mysql://u:pw@h/db']) expect(guessKind('SOME_URL', v), v).toBe('secret');
    for (const v of ['https://shop.example.sk', 'postgres://db:5432/app', 'https://user@host/x']) expect(guessKind('SOME_URL', v), v).toBe('url');
  });

  it('adds .envguardrc.local to .gitignore once (SEC-24)', async () => {
    const root = tmpTree({ '.env': 'A=1\n', '.gitignore': 'node_modules\n' });
    expect((await run(['init'], { cwd: root })).code).toBe(0);
    expect((await run(['init', '--force'], { cwd: root })).code).toBe(0);
    expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe('node_modules\n.envguardrc.local\n');
    const fresh = tmpTree({ '.env': 'A=1\n' });
    await run(['init'], { cwd: fresh });
    expect(readFileSync(join(fresh, '.gitignore'), 'utf8')).toBe('.envguardrc.local\n');
  });

  it('does not overwrite existing files without --force', async () => {
    const dir = tmpTree({ '.env': 'A=1\n', 'env.schema.yaml': 'mine\n' });
    const r = await run(['init'], { cwd: dir });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('env.schema.yaml already exists');
    expect(readFileSync(join(dir, 'env.schema.yaml'), 'utf8')).toBe('mine\n');
    expect((await run(['init', '--force'], { cwd: dir })).code).toBe(0);
    expect(readFileSync(join(dir, 'env.schema.yaml'), 'utf8')).toContain('A:\n  kind: number');
  });

  it('keeps an existing .envguardrc and works without a .env', async () => {
    const dir = tmpTree({ '.envguardrc': 'project = keep\n' });
    const r = await run(['init'], { cwd: dir });
    expect(r.code).toBe(0);
    expect(readFileSync(join(dir, '.envguardrc'), 'utf8')).toBe('project = keep\n');
    expect(loadSchema(readFileSync(join(dir, 'env.schema.yaml'), 'utf8')).errors).toEqual([]);
    writeFileSync(join(dir, 'x'), '');
  });
});
