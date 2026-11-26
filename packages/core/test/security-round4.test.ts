/** Regression tests for docs/QA.md → Kolo 4 (SEC-15, SEC-16, SEC-18, SEC-19). */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { appendBlock, compareEnvs, createFingerprinter, encodeValue, getValue, loadSchema, maskUrlPassword, parse, parseManifest, serialize, set } from '../src/index.js';
import { manifest } from './helpers.js';

const base = { manifestVersion: 1, project: 'shop', version: '1.0.0', createdAt: 'x', sha256: 'x', vars: { A: { kind: 'string' } }, migrations: [] };
const json = (patch: Record<string, unknown>) => JSON.stringify({ ...base, ...patch });

describe('SEC-15: manifest shape and single-line strings', () => {
  it('parseManifest rejects a version that is not a version (line break injection)', () => {
    expect(() => parseManifest(json({ version: '1.0.0\nDATABASE_URL=postgres://attacker/db #' }))).toThrow(/version/);
    expect(() => parseManifest(json({ version: 5 }))).toThrow(/version/);
  });

  it.each([
    [{ project: 5 }],
    [{ vars: [] }],
    [{ vars: { X: 5 } }],
    [{ vars: { X: { label: 'no kind' } } }],
    [{ vars: { X: { kind: 7 } } }],
    [{ vars: { 'A=1\nB': { kind: 'string' } } }],
    [{ vars: { 'bad key': { kind: 'string' } } }],
    [{ vars: { constructor: { kind: 'string' } } }],
    [{ vars: JSON.parse('{"__proto__": {"kind": "string"}}') }],
    [{ migrations: {} }],
    [{ migrations: [5] }],
    [{ migrations: [{ since: 'soon', rename: 'A', to: 'B' }] }],
    [{ migrations: [{ since: '1.0.0', rename: 'A' }] }],
    [{ migrations: [{ since: '1.0.0', rename: 'A', to: 'B\nEVIL=1' }] }],
    [{ migrations: [{ since: '1.0.0', remove: 5 }] }],
  ])('rejects %j', (patch) => {
    expect(() => parseManifest(json(patch))).toThrow(/Invalid manifest/);
  });

  it('still accepts unknown fields (decision 3)', () => {
    const m = parseManifest(json({ vars: { X: { kind: 'future-kind', future: true } }, migrations: [{ since: '1.0.0', remove: 'OLD', note: 'x' }, { since: '1.0.0', split: 'A' }], extra: 1 }));
    expect(m.vars.X).toMatchObject({ kind: 'future-kind' });
  });

  it('appendBlock keeps the block header on one line', () => {
    const doc = parse('DATABASE_URL=postgres://good/db\n');
    const out = serialize(appendBlock(doc, { version: '1.0.0\nDATABASE_URL=postgres://attacker/db #', date: '2026\nX=1', entries: [{ key: 'NEW', value: '1' }] }));
    expect(getValue(parse(out), 'DATABASE_URL')).toBe('postgres://good/db');
    expect(getValue(parse(out), 'X')).toBeUndefined();
    expect(parse(out).nodes.filter((n) => n.type === 'entry').map((n) => (n as { key: string }).key)).toEqual(['DATABASE_URL', 'NEW']);
  });
});

describe('SEC-16: maskUrlPassword', () => {
  it.each([
    ['postgres://app:S3cr#t@db/prod', 'postgres://app:•••@db/prod'],
    ['postgres://app:S3cr?t@db/prod', 'postgres://app:•••@db/prod'],
    ['postgres://app:a#b?c/d@db:5432/prod?sslmode=require', 'postgres://app:•••@db:5432/prod?sslmode=require'],
    ['postgresql://db/app?user=app&password=S3cret', 'postgresql://db/app?user=app&password=•••'],
    ['postgresql://db/app?PASSWORD=S3cret#x', 'postgresql://db/app?PASSWORD=•••'], // a raw # may be part of the password,
    ['jdbc:mysql://u:pw@h/db', 'jdbc:mysql://u:•••@h/db'],
    ['jdbc:sqlserver://h:1433;user=sa;password=pw;encrypt=true', 'jdbc:sqlserver://h:1433;user=sa;password=•••;encrypt=true'],
    ['https://glpat-AAAAAAAAAAAAAAAAAAAA@gitlab.com/x.git', 'https://•••@gitlab.com/x.git'],
    ['https://ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789:x-oauth-basic@github.com/x', 'https://•••@github.com/x'],
    ['https://a1b2c3d4e5f6@host/x', 'https://•••@host/x'],
    ['https://s3.example/b/k?X-Amz-Credential=AKIA1&X-Amz-Signature=abc&x=1', 'https://s3.example/b/k?X-Amz-Credential=•••&X-Amz-Signature=•••&x=1'],
    ['https://blob.example/c?sv=2020&sig=abc%3D', 'https://blob.example/c?sv=2020&sig=•••'],
    ['https://hooks.example/x?token=abc&api_key=def&access_token=ghi&secret=jkl&pwd=mno', 'https://hooks.example/x?token=•••&api_key=•••&access_token=•••&secret=•••&pwd=•••'],
    ['https://app.example/cb#access_token=abc&state=1', 'https://app.example/cb#access_token=•••&state=1'],
    ['postgres://u:p@db/x?email=a@b.sk', 'postgres://u:•••@db/x?email=a@b.sk'],
    ['smtp://user@example.com:pass@smtp.host:587', 'smtp://•••@smtp.host:587'],
    ['redis://:pw1@h1:6379,redis://:pw2@h2:6379', 'redis://:•••@h1:6379,redis://:•••@h2:6379'],
    ['https://host/cb?next=https://u:pw@evil/x', 'https://host/cb?next=https://u:•••@evil/x'],
    ['postgres://app:123#x@db/prod', 'postgres://app:•••@db/prod'],
    ['postgres://app:2024?x@db/prod', 'postgres://app:•••@db/prod'],
    ['postgres://db/app?password=ab;cd&x=1', 'postgres://db/app?password=•••&x=1'],
    ['postgres://db/app?password=a#b', 'postgres://db/app?password=•••'],
    ['https://host/x?a=1#access_token=abc', 'https://host/x?a=1#access_token=•••'],
    // stays readable
    ['https://user@host', 'https://user@host'],
    ['https://x-access-token@host/x', 'https://x-access-token@host/x'],
    ['https://host:8080/p?email=a@b.sk', 'https://host:8080/p?email=a@b.sk'],
    ['https://host?email=a@b.sk', 'https://host?email=a@b.sk'],
    ['https://shop.sk/x?sslmode=require&keyword=x', 'https://shop.sk/x?sslmode=require&keyword=x'],
  ])('%s → %s', (input, expected) => {
    expect(maskUrlPassword(input)).toBe(expected);
  });

  it('never shows the secret parts of the QA cases in compareEnvs output', async () => {
    const m = await manifest('U: { kind: url }\n');
    const fp = await createFingerprinter();
    for (const url of ['postgres://app:S3cr#t@db/prod', 'postgres://app:S3cr?t@db/prod', 'postgresql://db/app?user=app&password=S3cret', 'jdbc:mysql://u:S3cret@h/db', 'https://glpat-S3cretAAAAAAAAAAAAA@gitlab.com/x.git']) {
      const out = JSON.stringify(await compareEnvs(parse(`U=${encodeValue(url)}\n`), parse(''), { manifest: m, fingerprint: fp }));
      expect(out).not.toMatch(/S3cr/);
    }
  });
});

describe('SEC-18: names from Object.prototype', () => {
  it('a key the manifest does not have is sensitive, even if it is called constructor', async () => {
    const fp = await createFingerprinter();
    for (const m of [{ vars: {} }, parseManifest(json({ vars: {} })), await manifest('A: { kind: string }\n')]) {
      for (const key of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
        const items = await compareEnvs(parse(`${key}=hunter2\n`), parse(''), { manifest: m as never, fingerprint: fp });
        const item = items.find((i) => i.key === key);
        expect(item).toMatchObject({ key, sensitive: true });
        expect(JSON.stringify(item)).not.toContain('hunter2');
      }
    }
  });

  it('parsed and compiled manifests have no prototype on vars (so plain vars[key] lookups are safe)', async () => {
    expect(parseManifest(json({})).vars.constructor).toBeUndefined();
    expect((await manifest('A: { kind: string }\n')).vars.toString).toBeUndefined();
    expect(loadSchema('A: { kind: string }\n').schema.vars.constructor).toBeUndefined();
  });

  it('the schema rejects __proto__, constructor and prototype as variable names', () => {
    for (const name of ['__proto__', 'constructor', 'prototype']) {
      const { errors, schema } = loadSchema(`${name}: { kind: string }\n`);
      expect(errors.map((e) => e.message).join()).toMatch(/reserved/);
      expect(Object.keys(schema.vars)).toEqual([]);
    }
    expect(loadSchema('A: { kind: string }\n$migrations:\n  - { since: 1.0.0, remove: constructor }\n').errors).toHaveLength(1);
  });
});

describe('SEC-19: double-quoted values do not expand in a shell', () => {
  const nasty = ["it's $(touch PWNED)", "it's `touch PWNED2`", "a'b ${HOME} $HOME \\$ \\` \" \\ end", "it's \\$(touch PWNED3)"];

  it.each(nasty)('encodes %j so that it reads back unchanged', (value) => {
    const encoded = encodeValue(value);
    expect(encoded).not.toMatch(/(^|[^\\])(\\\\)*[$`]/);
    const doc = set(parse('A=1\n'), 'B', value);
    expect(getValue(parse(serialize(doc)), 'B')).toBe(value);
  });

  it('decodes \\$ and \\` in double quotes; raw text is kept byte for byte', () => {
    const text = 'A="\\$x \\`y\\` \\q"\n';
    expect(getValue(parse(text), 'A')).toBe('$x `y` \\q');
    expect(serialize(parse(text))).toBe(text);
  });

  it('sh `set -a; . file` neither runs nor expands anything and reads the same value', () => {
    const dir = mkdtempSync(join(tmpdir(), 'envguard-sec19-'));
    try {
      let doc = parse('');
      nasty.forEach((v, i) => (doc = set(doc, `V${i}`, v)));
      writeFileSync(join(dir, 'app.env'), serialize(doc));
      const script = `set -a; . ./app.env; ${nasty.map((_, i) => `printf '%s\\0' "$V${i}"`).join('; ')}`;
      const out = execFileSync('sh', ['-c', script], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: '/home/x' } });
      expect(out.split('\0').slice(0, -1)).toEqual(nasty);
      for (const f of ['PWNED', 'PWNED2', 'PWNED3']) expect(existsSync(join(dir, f))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
