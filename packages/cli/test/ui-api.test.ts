import { appendFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SshRunner } from '../src/drivers/ssh.js';
import { VERSION } from '../src/version.js';
import { run, tmpTree } from './helpers.js';
import { localSh, SENTINEL, serve, uiProject } from './ui-helpers.js';

describe('GET /api/info', () => {
  it('lists versions and profiles without reading any target', async () => {
    const dir = await uiProject();
    const calls: number[] = [];
    const { get } = await serve(dir, localSh(calls));
    const r = await get('/api/info');
    expect(r.status).toBe(200);
    expect(r.body).toEqual({
      cliVersion: VERSION,
      project: 'shop-backend',
      versions: ['1.2.0', '1.30.0'],
      latest: '1.30.0',
      schemaWorking: true,
      profiles: [
        { name: 'local', target: 'file:./.env', confirm: false, env: 'local' },
        { name: 'prod', target: `ssh://deploy@app1:${join(dir, 'srv/.env')}`, confirm: true, env: 'prod' },
      ],
    });
    expect(calls).toEqual([]);
    expect((await get('/api/nope')).status).toBe(404);
  });
});

describe('GET /api/schema', () => {
  it('returns redacted manifests and the working copy', async () => {
    const dir = await uiProject();
    appendFileSync(join(dir, 'env.schema.yaml'), `APP_DEFAULT_SECRET:\n  kind: secret\n  default: ${SENTINEL}\n`);
    const calls: number[] = [];
    const { get } = await serve(dir, localSh(calls));
    const r = await get('/api/schema');
    expect(r.status).toBe(200);
    expect(r.body.manifests.map((m: { version: string }) => m.version)).toEqual(['1.2.0', '1.30.0']);
    expect(r.body.workingErrors).toEqual([]);
    expect(r.body.working).toMatchObject({ project: 'shop-backend', version: '1.30.0', createdAt: '2026-11-26T01:00:00.000Z' });
    expect(r.body.working.vars.APP_DEFAULT_SECRET.default).toBe('•••');
    expect(JSON.stringify(r.body)).not.toContain(SENTINEL);
    expect(calls).toEqual([]);
  });

  it('schema errors come back as workingErrors', async () => {
    const dir = await uiProject();
    appendFileSync(join(dir, 'env.schema.yaml'), 'BAD:\n  kind: nope\n');
    const r = await serve(dir).then((s) => s.get('/api/schema'));
    expect(r.status).toBe(200);
    expect(r.body.working).toBeNull();
    expect(r.body.workingErrors[0].line).toBeGreaterThanOrEqual(1);
    expect(r.body.workingErrors[0].path).toMatch(/^BAD/);
    expect(r.body.manifests).toHaveLength(2);
  });

  it('no exported manifest yet', async () => {
    const dir = tmpTree({ 'env.schema.yaml': 'APP_ENV: { kind: string }\n' });
    writeFileSync(join(dir, '.envguardrc'), 'project = demo\n');
    const { get } = await serve(dir);
    const r = await get('/api/schema');
    expect(r.body.manifests).toEqual([]);
    expect(r.body.working).toMatchObject({ project: 'demo', version: '0.0.0' });
    expect((await get('/api/info')).body.schemaWorking).toBe(true);
  });
});

describe('GET /api/schema edge cases', () => {
  it('an empty project in .envguardrc falls back to the latest manifest project', async () => {
    const dir = await uiProject();
    writeFileSync(join(dir, '.envguardrc'), 'project =\n');
    const r = await serve(dir).then((s) => s.get('/api/schema'));
    expect(r.status).toBe(200);
    expect(r.body.working.project).toBe('shop-backend');
    const bare = tmpTree({ 'env.schema.yaml': 'A: { kind: string }\n' });
    writeFileSync(join(bare, '.envguardrc'), 'project =\n');
    expect((await serve(bare).then((s) => s.get('/api/schema'))).body.working.project).toBe('local');
  });

  it('exported manifests never leak secret defaults (base and env override)', async () => {
    const dir = tmpTree({
      'env.schema.yaml': `S1:\n  kind: secret\n  default: ${SENTINEL}\n  env:\n    prod: { default: ${SENTINEL}-prod }\nS2:\n  kind: string\n  source: vault:x/y\n  default: ${SENTINEL}-src\n`,
    });
    writeFileSync(join(dir, '.envguardrc'), 'project = demo\n');
    expect((await run(['export', '--version', '1.0.0'], { cwd: dir })).code).toBe(0);
    expect(readFileSync(join(dir, 'env.manifest.json'), 'utf8')).toContain(SENTINEL); // the file itself holds it
    const r = await serve(dir).then((s) => s.get('/api/schema'));
    expect(JSON.stringify(r.body)).not.toContain(SENTINEL);
    expect(r.body.manifests).toHaveLength(1);
    expect(r.body.manifests[0].vars.S1.default).toBe('•••');
    expect(r.body.manifests[0].vars.S1.env.prod.default).toBe('•••');
    expect(r.body.manifests[0].vars.S2.default).toBe('•••');
    expect(r.body.working.vars.S1.env.prod.default).toBe('•••');
  });

  it('no env.schema.yaml', async () => {
    const dir = await uiProject();
    rmSync(join(dir, 'env.schema.yaml'));
    const { get } = await serve(dir);
    const r = await get('/api/schema');
    expect(r.status).toBe(200);
    expect(r.body.working).toBeNull();
    expect(r.body.workingErrors).toEqual([]);
    expect(r.body.manifests).toHaveLength(2);
    expect((await get('/api/info')).body.schemaWorking).toBe(false);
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
    expect(r.body.left).toEqual({ profile: 'local', target: 'file:./.env', exists: true, version: '1.30.0', confirm: false });
    expect(r.body.items.find((i: { key: string }) => i.key === 'MAIL_HOST')).toMatchObject({ renamedTo: 'SMTP_HOST', removedSince: null });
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

describe('API review fixes', () => {
  it('release diff: from defaults to the previous version; backwards is 400', async () => {
    const dir = await uiProject();
    const { get } = await serve(dir);
    expect((await get('/api/release-diff')).body).toMatchObject({ fromVersion: '1.2.0', toVersion: '1.30.0' });
    const back = await get('/api/release-diff?from=1.30.0&to=1.2.0');
    expect(back.status).toBe(400);
    // same shape as envguard-server's release diff, so the web maps both the same way
    expect(back.body).toEqual({ error: 'Cannot diff backwards: 1.30.0 is newer than 1.2.0', code: 'diff_backwards', from: '1.30.0', to: '1.2.0' });
    expect((await get('/api/release-diff?to=1.2.0')).status).toBe(400);
  });

  it('release diff actions follow the profile environment', async () => {
    const dir = await uiProject();
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(dir, 'env.schema.yaml'), `${(await import('node:fs')).readFileSync(join(dir, 'env.schema.yaml'), 'utf8')}SENTRY_DSN: { kind: url, required: false, env: { production: { required: true } } }\n`);
    expect((await run(['export', '--version', '1.30.0'], { cwd: dir })).code).toBe(0);
    appendFileSync(join(dir, '.envguardrc'), 'env = production\n'); // last section is [profile.prod]
    const { get } = await serve(dir);
    const action = async (q: string) => (await get(`/api/release-diff${q}`)).body.changes.find((c: { key: string }) => c.key === 'SENTRY_DSN').action;
    expect(await action('')).toBe('none');
    expect(await action('?profile=prod')).toBe('decision');
  });

  it('a broken profile is reported in /api/info instead of breaking it', async () => {
    const dir = await uiProject();
    appendFileSync(join(dir, '.envguardrc'), '\n[profile.broken]\ndriver = ssh\npath = relative/.env\nhost = h\n');
    const r = await serve(dir).then((s) => s.get('/api/info'));
    expect(r.status).toBe(200);
    expect(r.body.profiles.find((p: { name: string }) => p.name === 'broken')).toEqual({ name: 'broken', error: 'ssh profile path must be absolute: relative/.env' });
    expect(r.body.profiles.find((p: { name: string }) => p.name === 'local').target).toBe('file:./.env');
  });

  it('CLI diff refuses to go backwards (exit 2)', async () => {
    const dir = await uiProject();
    const r = await run(['diff', '--from', 'env.manifest.json', '--to', 'history/m-1.2.0.json'], { cwd: dir });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('Cannot diff backwards: 1.30.0 is newer than 1.2.0 (swap --from and --to)');
  });
});
