import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { canonicalJson, compileManifest, loadSchema, parseManifest, sha256Hex } from '../src/index.js';

const example = readFileSync(join(import.meta.dirname, '../../../examples/shop-backend/env.schema.yaml'), 'utf8');
const { schema } = loadSchema(example);
const meta = { project: 'shop-backend', version: '1.30.0', gitSha: 'abc1234', createdAt: '2026-11-26T01:00:00Z' };

describe('compileManifest', () => {
  it('compiles schema + metadata into a manifest', async () => {
    const m = await compileManifest(schema, meta);
    expect(m).toMatchObject({ manifestVersion: 1, project: 'shop-backend', version: '1.30.0', gitSha: 'abc1234', createdAt: meta.createdAt });
    expect(m.vars.APP_KEY).toEqual(schema.vars.APP_KEY);
    expect(m.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('sorts migrations by semver', async () => {
    const { schema: s } = loadSchema('A: {kind: string}\n$migrations:\n  - {since: 1.30.0, remove: X}\n  - {since: 1.4.0, remove: Y}\n  - {since: 1.18.0, rename: Z, to: A}\n');
    expect((await compileManifest(s, meta)).migrations.map((m) => m.since)).toEqual(['1.4.0', '1.18.0', '1.30.0']);
  });

  it('hash ignores createdAt and key order, but not content', async () => {
    const a = await compileManifest(schema, meta);
    const b = await compileManifest(schema, { ...meta, createdAt: '2030-01-01T00:00:00Z' });
    const reordered = { vars: Object.fromEntries(Object.entries(schema.vars).reverse()), migrations: schema.migrations };
    const c = await compileManifest(reordered, meta);
    const d = await compileManifest({ ...schema, vars: { ...schema.vars, NEW: { kind: 'string' } } }, meta);
    expect(b.sha256).toBe(a.sha256);
    expect(c.sha256).toBe(a.sha256);
    expect(d.sha256).not.toBe(a.sha256);
  });

  it('omits gitSha when not given and rejects a bad version', async () => {
    const { gitSha: _, ...noSha } = meta;
    expect(await compileManifest(schema, noSha)).not.toHaveProperty('gitSha');
    await expect(compileManifest(schema, { ...meta, version: 'next' })).rejects.toThrow(/Invalid version/);
  });

  it('canonical JSON sorts keys recursively; sha256Hex matches a known vector', async () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { y: 1, x: 2 }], c: null } })).toBe('{"a":{"c":null,"d":[3,{"x":2,"y":1}]},"b":1}');
    expect(await sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

describe('parseManifest', () => {
  it('round-trips a compiled manifest and ignores unknown fields', async () => {
    const m = await compileManifest(schema, meta);
    expect(parseManifest(JSON.stringify(m))).toEqual(m);
    expect(parseManifest(JSON.stringify({ ...m, futureField: { x: 1 }, manifestVersion: 1.4 })).version).toBe('1.30.0');
  });

  it('rejects a newer major format and broken input', async () => {
    const m = await compileManifest(schema, meta);
    expect(() => parseManifest(JSON.stringify({ ...m, manifestVersion: 2 }))).toThrow(/manifestVersion 2 is newer/);
    expect(() => parseManifest('{nope')).toThrow(/not valid JSON/);
    expect(() => parseManifest('{"manifestVersion":1}')).toThrow(/missing/);
  });

  it('description is part of the manifest and its hash', async () => {
    const withDesc = await compileManifest(loadSchema('A:\n  kind: string\n  description: Why.\n').schema, meta);
    const without = await compileManifest(loadSchema('A:\n  kind: string\n').schema, meta);
    expect(withDesc.vars.A?.description).toBe('Why.');
    expect(withDesc.sha256).not.toBe(without.sha256);
  });
});
