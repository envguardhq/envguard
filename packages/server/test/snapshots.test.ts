import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { auditEvents, projects } from '../src/db/schema.js';
import { manifestJson, setup } from './helpers.js';

const base = '/api/v1/projects/shop';
const items = [
  { key: 'APP_KEY', state: 'set', fingerprint: 'a1b2c3d4' },
  { key: 'LOG_LEVEL', state: 'set', fingerprint: '0f0f0f0f' },
  { key: 'MAILER', state: 'missing' },
  { key: 'SENTRY_DSN', state: 'empty' },
];

async function world() {
  const t = await setup();
  const org = await t.org('A');
  const p = await t.createProject('shop', org);
  const prod = await t.token({ organizationId: org, projectId: p.id, env: 'prod', scopes: ['env:report', 'env:read'] });
  const any = await t.token({ organizationId: org, projectId: p.id, scopes: ['env:report', 'env:read'] });
  return { ...t, org, p, prod: prod.token, any: any.token };
}

describe('snapshots', () => {
  it('a prod token reports and reads prod only; staging is refused', async () => {
    const t = await world();
    const r = await t.call('POST', `${base}/envs/prod/snapshots`, t.prod, JSON.stringify({ version: '1.30.0', host: 'app1', items }));
    expect(r.status).toBe(201);
    expect((await t.call('POST', `${base}/envs/staging/snapshots`, t.prod, JSON.stringify({ items }))).status).toBe(403);
    expect((await t.call('GET', `${base}/envs/staging/snapshots/latest`, t.prod)).status).toBe(403);
    const latest = await t.call('GET', `${base}/envs/prod/snapshots/latest`, t.prod);
    // SEC-06: a token never reads fingerprints back (only vault:reveal does) – states only
    expect(latest.json).toMatchObject({ env: 'prod', version: '1.30.0', host: 'app1', items: items.map(({ key, state }) => ({ key, state })) });
    // an unbound token may report any environment; the list shows the latest per environment
    await t.call('POST', `${base}/envs/staging/snapshots`, t.any, JSON.stringify({ version: '1.30.0', items: items.slice(0, 2) }));
    t.clock.now = new Date(t.clock.now.getTime() + 60_000);
    await t.call('POST', `${base}/envs/prod/snapshots`, t.any, JSON.stringify({ version: '1.31.0', items }));
    const envs = await t.call('GET', `${base}/envs`, t.any);
    expect(envs.json.envs.map((e: { env: string; version: string }) => [e.env, e.version])).toEqual([['prod', '1.31.0'], ['staging', '1.30.0']]);
    expect(envs.json.envs[0].missing).toEqual(['MAILER']);
    expect((await t.call('GET', `${base}/envs`, t.prod)).json.envs.map((e: { env: string }) => e.env)).toEqual(['prod']);
    const audit = (await t.db.select().from(auditEvents)).filter((e) => e.action === 'snapshot');
    expect(audit.map((e) => e.env).sort()).toEqual(['prod', 'prod', 'staging']);
  });

  it('refuses anything that could carry a value', async () => {
    const t = await world();
    const post = (body: unknown) => t.call('POST', `${base}/envs/prod/snapshots`, t.prod, JSON.stringify(body));
    expect((await post({ items: [{ key: 'DB_PASSWORD', state: 'set', value: 'hunter2' }] })).json.error).toMatch(/only key, state and fingerprint/);
    expect((await post({ items: [{ key: 'X', state: 'set', fingerprint: 'hunter2hunter2' }] })).status).toBe(400);
    expect((await post({ items: [{ key: 'X', state: 'missing', fingerprint: 'a1b2c3d4' }] })).status).toBe(400);
    expect((await post({ items: [{ key: 'X', state: 'leaked' }] })).status).toBe(400);
    expect((await post({ items: [{ key: 'X', state: 'set' }, { key: 'X', state: 'set' }] })).status).toBe(400);
    expect((await post({ version: 'latest', items: [] })).status).toBe(400);
    expect((await t.call('POST', `${base}/envs/bad env/snapshots`, t.prod, JSON.stringify({ items: [] }))).status).toBe(400);
  });

  it('the fingerprint key goes only to env:report, one key per environment (SEC-06), and every read is audited', async () => {
    const t = await world();
    const [row] = await t.db.select().from(projects);
    const envKey = (env: string) => createHmac('sha256', Buffer.from(row!.fingerprintKey, 'hex')).update(`envguard:v1:fingerprint:${env}`).digest('hex');
    const r = await t.call('GET', `${base}/fingerprint-key?env=prod`, t.prod);
    expect(r.json).toEqual({ key: envKey('prod'), env: 'prod' });
    expect(r.json.key).not.toBe(row?.fingerprintKey); // the project key itself never leaves the server
    // a token bound to prod never gets another environment's key; the environment is required and validated
    expect((await t.call('GET', `${base}/fingerprint-key?env=staging`, t.prod)).json).toMatchObject({ code: 'token_wrong_env' });
    expect((await t.call('GET', `${base}/fingerprint-key`, t.prod)).json).toMatchObject({ code: 'invalid_env' });
    expect((await t.call('GET', `${base}/fingerprint-key?env=bad%20env`, t.any)).status).toBe(400);
    const staging = await t.call('GET', `${base}/fingerprint-key?env=staging`, t.any);
    expect(staging.json).toEqual({ key: envKey('staging'), env: 'staging' });
    expect(staging.json.key).not.toBe(r.json.key);
    const { token: reader } = await t.token({ organizationId: t.org, projectId: t.p.id, scopes: ['env:read', 'manifest:read'] });
    expect((await t.call('GET', `${base}/fingerprint-key?env=prod`, reader)).status).toBe(403);
    const audit = (await t.db.select().from(auditEvents)).filter((e) => e.action === 'fingerprint_key.read');
    expect(audit).toMatchObject([{ env: 'prod', projectId: t.p.id, actorType: 'token' }, { env: 'staging', projectId: t.p.id, actorType: 'token' }]);
  });

  it('a sync summary becomes audit rows (names only); anything else in it is refused', async () => {
    const t = await world();
    const post = (sync: unknown) => t.call('POST', `${base}/envs/prod/snapshots`, t.prod, JSON.stringify({ version: '1.30.0', host: 'app1', items, sync }));
    expect((await post({ fromVersion: '1.2.0', generated: ['APP_KEY'], renamed: [{ from: 'MAIL_HOST', to: 'SMTP_HOST' }], removed: ['LEGACY_CACHE'] })).status).toBe(201);
    const rows = (await t.db.select().from(auditEvents)).filter((e) => e.action !== 'snapshot');
    expect(rows.map((e) => [e.action, e.key, e.env, e.fromVersion, e.toVersion, e.host])).toEqual([
      ['sync', null, 'prod', '1.2.0', '1.30.0', 'app1'],
      ['generate', 'APP_KEY', 'prod', '1.2.0', '1.30.0', 'app1'],
      ['rename', 'MAIL_HOST → SMTP_HOST', 'prod', '1.2.0', '1.30.0', 'app1'],
      ['remove', 'LEGACY_CACHE', 'prod', '1.2.0', '1.30.0', 'app1'],
    ]);
    for (const bad of [{ values: { APP_KEY: 'x' } }, { generated: ['APP_KEY=secret'] }, { renamed: [{ from: 'A', to: 'B', value: 'x' }] }, { fromVersion: 'old' }, []]) {
      expect((await post(bad)).status, JSON.stringify(bad)).toBe(400);
    }
  });

  it('reveal records: names only, a token bound to prod may record only prod', async () => {
    const t = await world();
    await t.call('POST', `${base}/envs/prod/snapshots`, t.prod, JSON.stringify({ items: [{ key: 'PAYMENT_API_KEY', state: 'set', fingerprint: 'a1b2c3d4' }] }));
    const post = (token: string, body: unknown) => t.call('POST', `${base}/reveals`, token, JSON.stringify(body));
    expect((await post(t.any, { envs: ['local', 'prod'], keys: ['PAYMENT_API_KEY'], host: 'laptop' })).status).toBe(201);
    expect((await post(t.prod, { envs: ['local', 'prod'], keys: ['PAYMENT_API_KEY'] })).status).toBe(403);
    expect((await post(t.any, { envs: ['prod'], keys: ['PAYMENT_API_KEY=sk_live_x'] })).status).toBe(400);
    expect((await post(t.any, { envs: [], keys: ['A'] })).status).toBe(400);
    const rows = (await t.db.select().from(auditEvents)).filter((e) => e.action === 'env.reveal');
    expect(rows.map((e) => [e.env, e.key, e.host])).toEqual([['local', 'PAYMENT_API_KEY', 'laptop'], ['prod', 'PAYMENT_API_KEY', 'laptop']]);
  });

  it('reveal records: at most 200 distinct names per request, duplicates once; local-only names allowed (SEC-10)', async () => {
    const t = await world();
    const post = (body: unknown) => t.call('POST', `${base}/reveals`, t.any, JSON.stringify(body));
    // no manifest published and no snapshot yet: `diff --reveal` of local variables must still be recorded
    expect((await post({ envs: ['local'], keys: ['ONLY_LOCAL', 'ONLY_LOCAL'] })).json).toMatchObject({ recorded: 1 });
    expect((await post({ envs: ['prod'], keys: Array.from({ length: 201 }, (_, i) => `K${i}`) })).status).toBe(400);
    expect((await post({ envs: ['prod', 'local'], keys: Array.from({ length: 200 }, (_, i) => `K${i}`) })).json).toMatchObject({ recorded: 400 });
    const rows = (await t.db.select().from(auditEvents)).filter((e) => e.action === 'env.reveal');
    expect(rows).toHaveLength(401);
  });

});
