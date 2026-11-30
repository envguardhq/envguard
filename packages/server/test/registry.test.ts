import { describe, expect, it } from 'vitest';
import { manifestHash, parseManifest } from '@envguardhq/core';
import { hashToken } from '../src/tokens.js';
import { auditEvents, projects } from '../src/db/schema.js';
import { MANIFEST_1_2, manifestJson, setup } from './helpers.js';

const ALL = ['manifest:publish', 'manifest:read', 'audit:read'] as const;
const base = '/api/v1/projects/shop-backend';

async function world() {
  const t = await setup();
  const org = await t.org('A');
  const p = await t.createProject('shop-backend', org);
  const { token } = await t.token({ organizationId: org, projectId: p.id, scopes: [...ALL], expiresAt: new Date('2028-01-01T00:00:00Z') });
  return { ...t, orgId: org, project: p, tok: token };
}

describe('auth and isolation', () => {
  it('401 without a valid token, 403 without the scope', async () => {
    const t = await world();
    expect((await t.call('GET', `${base}/manifests`)).status).toBe(401);
    expect((await t.call('GET', `${base}/manifests`, 'egd_nope')).status).toBe(401);
    const { token: readOnly } = await t.token({ organizationId: t.orgId, projectId: t.project.id, scopes: ['manifest:read'] });
    const r = await t.call('POST', `${base}/manifests`, readOnly, MANIFEST_1_2);
    expect(r.status).toBe(403);
    expect(r.json.error).toMatch(/manifest:publish/);
    expect((await t.call('GET', `${base}/audit`, readOnly)).status).toBe(403);
  });

  it('a token from organization B never sees organization A – even for the same project slug', async () => {
    const t = await world();
    await t.call('POST', `${base}/manifests`, t.tok, MANIFEST_1_2);
    const orgB = await t.org('B');
    const pB = await t.createProject('shop-backend', orgB);
    await t.createProject('only-in-b', orgB);
    // a deploy token: a PAT needs an active creator (SEC-01) and this test is about the organization boundary
    const { token: tokB } = await t.token({ organizationId: orgB, projectId: pB.id, scopes: [...ALL] });
    const list = await t.call('GET', `${base}/manifests`, tokB);
    expect(list.status).toBe(200);
    expect(list.json.versions).toEqual([]); // B's own empty project, not A's
    expect((await t.call('GET', `${base}/manifests/1.2.0`, tokB)).status).toBe(404);
    expect((await t.call('GET', `${base}/audit`, tokB)).json.events).toEqual([]);
    // and A's project-bound token cannot reach a project that exists only in B – it answers as for a project that exists nowhere
    const foreign = await t.call('GET', '/api/v1/projects/only-in-b/manifests', t.tok);
    expect([foreign.status, foreign.json.code]).toEqual([403, 'token_wrong_project']);
    expect(foreign.json).toEqual((await t.call('GET', '/api/v1/projects/nowhere/manifests', t.tok)).json);
    expect(pB.id).not.toBe(t.project.id);
  });

  it('a deploy token bound to one project cannot use another project of the same organization', async () => {
    const t = await world();
    await t.createProject('other', t.orgId);
    const r = await t.call('GET', '/api/v1/projects/other/manifests', t.tok);
    expect(r.status).toBe(403);
  });
});

describe('manifest registry', () => {
  it('publish → 201, same content again → 200 (idempotent), different content for the version → 409', async () => {
    const t = await world();
    const first = await t.call('POST', `${base}/manifests`, t.tok, MANIFEST_1_2);
    expect(first.status).toBe(201);
    expect(first.json).toMatchObject({ project: 'shop-backend', version: '1.2.0', created: true });
    const again = await t.call('POST', `${base}/manifests`, t.tok, MANIFEST_1_2);
    expect(again.status).toBe(200);
    expect(again.json.created).toBe(false);
    const other = await manifestJson('1.2.0');
    const conflict = await t.call('POST', `${base}/manifests`, t.tok, other);
    expect(conflict.status).toBe(409);
    expect(conflict.json.error).toMatch(/immutable/);
    // only the first publish is in the audit log
    expect((await t.db.select().from(auditEvents)).length).toBe(1);
  });

  it('rejects bad manifests with 400/413/415', async () => {
    const t = await world();
    const post = (body: string, headers?: Record<string, string>) => t.call('POST', `${base}/manifests`, t.tok, body, headers);
    expect((await post('{nope')).status).toBe(400);
    expect((await post(JSON.stringify({ ...JSON.parse(MANIFEST_1_2), manifestVersion: 2 }))).json.error).toMatch(/newer than supported/);
    expect((await post(JSON.stringify({ ...JSON.parse(MANIFEST_1_2), sha256: '0'.repeat(64) }))).json.error).toMatch(/sha256 does not match/);
    expect((await post(await manifestJson('1.3.0', 'someone-else'))).json.error).toMatch(/not shop-backend/);
    expect((await post(await manifestJson('1.3.0', 'shop-backend', { padding: 'x'.repeat(1024 * 1024) }))).status).toBe(413);
    expect((await post(MANIFEST_1_2, { 'content-type': 'text/plain' })).status).toBe(415);
  });

  it('rejects a manifest with a valid sha256 but a broken shape (versions are immutable, so it would stay broken)', async () => {
    const t = await world();
    const bad = async (patch: Record<string, unknown>) => {
      const { sha256: _s, ...m } = JSON.parse(await manifestJson('1.3.0'));
      const body = { ...m, ...patch };
      return t.call('POST', `${base}/manifests`, t.tok, JSON.stringify({ ...body, sha256: await manifestHash(body) }));
    };
    for (const patch of [
      { vars: [] },
      { vars: { X: 5 } },
      { vars: { X: { label: 'no kind' } } },
      { vars: { X: { kind: 7 } } },
      { migrations: {} },
      { migrations: [5] },
      { migrations: [{ since: 'soon', rename: 'A', to: 'B' }] },
      { migrations: [{ since: '1.2.0', rename: 'A' }] },
      { migrations: [{ since: '1.2.0', remove: 5 }] },
      { project: 5 },
    ]) {
      const r = await bad(patch);
      expect([r.status, JSON.stringify(patch)]).toEqual([400, JSON.stringify(patch)]);
    }
    // unknown fields (also inside a var or a migration) are still accepted – decision 3
    const ok = await bad({ vars: { X: { kind: 'string', future: true } }, migrations: [{ since: '1.3.0', remove: 'OLD', note: 'x' }, { since: '1.3.0', split: 'A' }], extra: 1 });
    expect(ok.status).toBe(201);
    await t.call('POST', `${base}/manifests`, t.tok, MANIFEST_1_2);
    const d = await t.call('GET', `${base}/diff?from=1.2.0&to=1.3.0`, t.tok); // the migrations are applied, the unknown kind is ignored
    expect(d.status).toBe(200);
  });

  it('a published manifest comes back with the same hash (jsonb round trip)', async () => {
    const t = await world();
    for (const body of [MANIFEST_1_2, await manifestJson('1.30.0', 'shop-backend', { futureField: { z: [1, 'ä', null] } })]) {
      const sent = parseManifest(body);
      await t.call('POST', `${base}/manifests`, t.tok, body);
      const got = await t.call('GET', `${base}/manifests/${sent.version}`, t.tok);
      expect(await manifestHash(parseManifest(got.text))).toBe(sent.sha256);
      expect(parseManifest(got.text).sha256).toBe(sent.sha256);
    }
  });

  it('lists versions in semver order and returns a manifest as published (unknown fields kept)', async () => {
    const t = await world();
    for (const v of ['1.10.0', '1.2.0', '1.9.0']) expect((await t.call('POST', `${base}/manifests`, t.tok, await manifestJson(v, 'shop-backend', { futureField: { a: 1 } }))).status).toBe(201);
    const list = await t.call('GET', `${base}/manifests`, t.tok);
    expect(list.json.versions.map((v: { version: string }) => v.version)).toEqual(['1.2.0', '1.9.0', '1.10.0']);
    const one = await t.call('GET', `${base}/manifests/1.9.0`, t.tok);
    expect(one.json).toMatchObject({ version: '1.9.0', futureField: { a: 1 } });
    expect((await t.call('GET', `${base}/manifests/7.0.0`, t.tok)).status).toBe(404);
  });

  it('release diff uses core (migrations included); backwards → 400, unknown version → 404', async () => {
    const t = await world();
    await t.call('POST', `${base}/manifests`, t.tok, MANIFEST_1_2);
    await t.call('POST', `${base}/manifests`, t.tok, await manifestJson('1.30.0'));
    const d = await t.call('GET', `${base}/diff?from=1.2.0&to=1.30.0`, t.tok);
    expect(d.status).toBe(200);
    expect(d.json).toMatchObject({ project: 'shop-backend', fromVersion: '1.2.0', toVersion: '1.30.0' });
    expect(d.json.changes.some((c: { type: string; from?: string; key: string }) => c.type === 'renamed' && c.from === 'MAIL_HOST' && c.key === 'SMTP_HOST')).toBe(true);
    expect((await t.call('GET', `${base}/diff?from=1.30.0&to=1.2.0`, t.tok)).status).toBe(400);
    expect((await t.call('GET', `${base}/diff?from=1.2.0&to=1.31.0`, t.tok)).status).toBe(404);
    expect((await t.call('GET', `${base}/diff?from=1.2.0`, t.tok)).status).toBe(400);
  });
});

describe('audit', () => {
  it('publish writes one event with the token as actor; filters by action and time; audit:read required', async () => {
    const t = await world();
    await t.call('POST', `${base}/manifests`, t.tok, MANIFEST_1_2);
    t.clock.now = new Date('2026-12-02T08:00:00Z'); // next month: its partition was prepared in advance
    await t.call('POST', `${base}/manifests`, t.tok, await manifestJson('1.30.0'));
    t.clock.now = new Date('2027-03-02T08:00:00Z'); // far month: prepared on the first write
    await t.call('POST', `${base}/manifests`, t.tok, await manifestJson('1.31.0'));

    const all = await t.call('GET', `${base}/audit`, t.tok);
    expect(all.json.events.map((e: { toVersion: string }) => e.toVersion)).toEqual(['1.31.0', '1.30.0', '1.2.0']);
    expect(all.json.events[0]).toMatchObject({ actorType: 'token', action: 'publish' });
    const dec = await t.call('GET', `${base}/audit?since=2026-12-01T00:00:00Z&until=2027-01-01T00:00:00Z`, t.tok);
    expect(dec.json.events.map((e: { toVersion: string }) => e.toVersion)).toEqual(['1.30.0']);
    expect((await t.call('GET', `${base}/audit?action=sync`, t.tok)).json.events).toEqual([]);
    expect((await t.call('GET', `${base}/audit?action=drop`, t.tok)).status).toBe(400);
    expect((await t.call('GET', `${base}/audit?since=yesterday`, t.tok)).status).toBe(400);
  });
});

describe('nothing secret leaves the server', () => {
  it('no response contains a token, a token hash or a project fingerprint_key', async () => {
    const t = await world();
    await t.call('POST', `${base}/manifests`, t.tok, MANIFEST_1_2);
    await t.call('POST', `${base}/manifests`, t.tok, MANIFEST_1_2);
    await t.call('POST', `${base}/manifests`, t.tok, await manifestJson('1.2.0'));
    await t.call('GET', `${base}/manifests`, t.tok);
    await t.call('GET', `${base}/manifests/1.2.0`, t.tok);
    await t.call('GET', `${base}/audit`, t.tok);
    await t.call('GET', `${base}/nope`, t.tok);
    await t.call('GET', `${base}/manifests`, `${t.tok}x`);
    const [p] = await t.db.select().from(projects);
    const all = t.responses.join('\n');
    for (const secret of [t.tok, t.tok.slice(4), hashToken(t.tok), p?.fingerprintKey as string]) expect(all).not.toContain(secret);
    expect(t.logs).toEqual([]);
  });

  it('an internal error answers a generic 500 and the log has no query parameters (token hash)', async () => {
    const t = await world();
    await t.pg.query('drop table tokens cascade'); // the token lookup fails with the hash as a query parameter
    const r = await t.call('GET', `${base}/manifests`, t.tok);
    expect(r.status).toBe(500);
    expect(r.json).toEqual({ error: 'Internal error', code: 'internal' });
    expect(t.logs.length).toBe(1);
    expect(t.logs[0]).toMatch(/tokens/); // the driver's message is kept – it names the problem
    for (const secret of [t.tok, t.tok.slice(4), hashToken(t.tok)]) expect(t.logs.join('\n')).not.toContain(secret);
  });
});
