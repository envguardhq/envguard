import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseManifest } from '@envguardhq/core';
import { run, tmpTree } from './helpers.js';

const example = readFileSync(join(import.meta.dirname, '../../../examples/shop-backend/env.schema.yaml'), 'utf8');

describe('envguard export', () => {
  it('compiles the schema into the manifest path from .envguardrc', async () => {
    const dir = tmpTree({ 'env.schema.yaml': example, '.envguardrc': 'project = shop-backend\nmanifest = ./dist/env.manifest.json\n', 'sub/x': '' });
    const r = await run(['export', '--version', '1.30.0', '--git-sha', 'abc1234'], { cwd: join(dir, 'sub') });
    expect(r.code).toBe(0);
    const m = parseManifest(readFileSync(join(dir, 'dist/env.manifest.json'), 'utf8'));
    expect(m).toMatchObject({ project: 'shop-backend', version: '1.30.0', gitSha: 'abc1234', createdAt: '2026-11-26T01:00:00.000Z' });
    expect(Object.keys(m.vars)).toContain('PAYMENT_API_KEY');
    expect(r.stdout).toContain(`Wrote ${join(dir, 'dist/env.manifest.json')} (shop-backend 1.30.0, 11 variables, sha256 ${m.sha256.slice(0, 12)})`);
  });

  it('takes the version from package.json and the git sha from CI variables', async () => {
    const dir = tmpTree({ 'env.schema.yaml': 'A: { kind: string }\n', 'package.json': '{"name":"x","version":"2.1.0"}' });
    const r = await run(['export', '--out', 'm.json'], { cwd: dir, env: { GITHUB_SHA: 'deadbeef' } });
    expect(r.code).toBe(0);
    expect(parseManifest(readFileSync(join(dir, 'm.json'), 'utf8'))).toMatchObject({ version: '2.1.0', gitSha: 'deadbeef', project: dir.split('/').pop() });
  });

  it('exits 2 without a version or with an invalid schema (problems with line numbers)', async () => {
    const dir = tmpTree({ 'env.schema.yaml': 'A: { kind: string }\n' });
    expect((await run(['export'], { cwd: dir })).stderr).toContain('--version');
    const bad = tmpTree({ 'env.schema.yaml': 'A:\n  kind: nope\nB:\n  kind: string\n  default: 08\n' });
    const r = await run(['export', '--version', '1.0.0'], { cwd: bad });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain(`${join(bad, 'env.schema.yaml')}:2:9: error: A.kind: Unknown kind "nope"`);
    expect(r.stderr).toContain(':5:12: warning: B.default: Unquoted 08');
    expect(existsSync(join(bad, 'env.manifest.json'))).toBe(false);
  });

  it('warns when overwriting the same version with different content', async () => {
    const dir = tmpTree({ 'env.schema.yaml': 'A: { kind: string }\n' });
    await run(['export', '--version', '1.0.0'], { cwd: dir });
    expect((await run(['export', '--version', '1.0.0'], { cwd: dir })).stderr).toBe('');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(dir, 'env.schema.yaml'), 'A: { kind: url }\n');
    expect((await run(['export', '--version', '1.0.0'], { cwd: dir })).stderr).toContain('warning: env.manifest.json already had version 1.0.0 with different content');
  });
});
