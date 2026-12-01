import sodium from 'libsodium-wrappers';
import { eq } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { approvalRequests, auditEvents, customers, projects, roleGrants, users, vaultValues } from '../../../packages/server/src/db/schema.js';
import type { ServerExtension } from '../../../packages/server/src/edition.js';
import { manifestJson, setup } from '../../../packages/server/test/helpers.js';
import { admin, browser, code } from '../../../packages/server/test/session.js';
import { approvalRoutes, interceptApproval } from '../src/approvals.js';
import { grantRoutes } from '../src/grants.js';

beforeAll(async () => {
  await sodium.ready;
});
const SECRET = 'sk_live_four_eyes_sentinel_555';

async function world(state: 'valid' | 'expired' | 'none' = 'valid') {
  const lic = { state };
  const ext: ServerExtension = {
    edition: () => ({ edition: lic.state === 'none' ? 'community' : 'enterprise', license: { state: lic.state } }),
    routes(app, ctx) {
      grantRoutes(app, ctx);
      approvalRoutes(app, ctx);
    },
    intercept: interceptApproval,
  };
  const t = await setup(undefined, undefined, { extension: ext });
  const org = await t.org('A');
  const shop = await t.createProject('shop', org);
  const a = await admin(t, org);
  const m = await admin(t, org, { role: 'maintainer', email: 'm@example.com' });
  const m2 = await admin(t, org, { role: 'maintainer', email: 'm2@example.com' });
  const v = await admin(t, org, { role: 'viewer', email: 'v@example.com' });
  const people = { a, m, m2, v };
  const b = Object.fromEntries(await Promise.all(Object.entries(people).map(async ([k, p]) => {
    const br = browser(t);
    await br.login(p.email, p.password, code(p.secret, t.clock.now));
    return [k, br] as const;
  }))) as Record<keyof typeof people, ReturnType<typeof browser>>;
  let step = 1;
  const reauth = async (who: keyof typeof people) => {
    t.clock.now = new Date(t.clock.now.getTime() + 31_000);
    expect((await b[who].req('POST', '/api/v1/auth/reauth', { code: code(people[who].secret, t.clock.now) })).status).toBe(200);
    step++;
  };
  // vault ready, shop enabled
  await reauth('a');
  const s = await b.a.req('POST', '/api/v1/vault/setup/start');
  const groups = (s.json.bundle as string).split('-').slice(1);
  await b.a.req('POST', '/api/v1/vault/setup/confirm', { setupId: s.json.setupId, answers: Object.fromEntries((s.json.ask as number[]).map((i) => [String(i), groups[i - 1]])) });
  expect((await b.a.req('POST', '/api/v1/projects/shop/vault/enable')).status).toBe(200);
  const turnOn = async (envs = ['prod']) => {
    await reauth('a');
    return b.a.req('PUT', '/api/v1/approvals/settings', { enabled: true, envs });
  };
  /** Publishes the example manifest as `version` (a release approval needs the published content). */
  const publish = async (version: string) => {
    const { token } = await t.token({ organizationId: org, projectId: shop.id, scopes: ['manifest:publish'] });
    const r = await t.call('POST', '/api/v1/projects/shop/manifests', token, await manifestJson(version, 'shop'));
    expect(r.status).toBe(201);
  };
  return { ...t, lic, org, shop, people, b, reauth, turnOn, publish };
}

describe('four-eyes: vault writes', () => {
  it('off: writes happen at once; on: a protected write becomes a request, others still write', async () => {
    const w = await world();
    await w.reauth('m');
    expect((await w.b.m.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'prod', path: 'pay/key', value: 'sk_live_before_123' })).status).toBe(200);
    expect((await w.turnOn()).json).toEqual({ enabled: true, envs: ['prod'] });
    await w.reauth('m');
    const r = await w.b.m.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'prod', path: 'pay/key', value: SECRET, reason: 'rotate after leak' });
    expect(r.status).toBe(202);
    expect(r.json).toMatchObject({ pending: true, code: 'approval_pending', approval: { kind: 'vault.write', env: 'prod', path: 'pay/key' } });
    expect((await w.db.select().from(vaultValues).where(eq(vaultValues.path, 'pay/key'))).map((x) => x.version)).toEqual([1]);
    expect((await w.b.m.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'staging', path: 'pay/key', value: 'sk_test_123' })).status).toBe(200);
  });

  it('another maintainer approves (after 2FA): the value is written as the requester; nobody approves their own', async () => {
    const w = await world();
    await w.turnOn();
    await w.reauth('m');
    const { json } = await w.b.m.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'prod', path: 'pay/key', value: SECRET });
    const id = json.approval.id;
    expect((await w.b.m.req('POST', `/api/v1/approvals/${id}/approve`)).json.code).toBe('approval_own');
    expect((await w.b.v.req('POST', `/api/v1/approvals/${id}/approve`)).json.code).toBe('forbidden_permission');
    const list = await w.b.m2.req('GET', '/api/v1/approvals?status=pending');
    expect(list.json.approvals).toEqual([expect.objectContaining({ id, kind: 'vault.write', project: 'shop', env: 'prod', target: 'pay/key', requestedBy: 'm@example.com', canDecide: true, fingerprint: expect.stringMatching(/^[0-9a-f]{8,64}$/) })]);
    expect((await w.b.m2.req('POST', `/api/v1/approvals/${id}/approve`)).json.code).toBe('reauth_required');
    await w.reauth('m2');
    expect((await w.b.m2.req('POST', `/api/v1/approvals/${id}/approve`)).json).toEqual({ id, status: 'executed' });
    const [val] = await w.db.select().from(vaultValues).where(eq(vaultValues.path, 'pay/key'));
    expect(val?.fingerprint).toBe(list.json.approvals[0].fingerprint);
    // decided once: approving again is refused, the sealed value is gone
    expect((await w.b.m2.req('POST', `/api/v1/approvals/${id}/approve`)).json.code).toBe('approval_not_pending');
    const [req] = await w.db.select().from(approvalRequests).where(eq(approvalRequests.id, id));
    expect(req?.payloadSealed).toBeNull();
    const actions = (await w.db.select().from(auditEvents)).map((e) => e.action);
    expect(actions).toEqual(expect.arrayContaining(['approval.request', 'approval.approve', 'vault.write']));
  });

  it('reject, cancel and expiry end a request without writing', async () => {
    const w = await world();
    await w.turnOn();
    const ask = async () => {
      await w.reauth('m');
      return (await w.b.m.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'prod', path: 'pay/key', value: SECRET })).json.approval.id as string;
    };
    const r1 = await ask();
    await w.reauth('m2');
    expect((await w.b.m2.req('POST', `/api/v1/approvals/${r1}/reject`)).json.status).toBe('rejected');
    const r2 = await ask();
    expect((await w.b.m2.req('POST', `/api/v1/approvals/${r2}/cancel`)).json.code).toBe('approval_not_yours');
    expect((await w.b.m.req('POST', `/api/v1/approvals/${r2}/cancel`)).json.status).toBe('cancelled');
    const r3 = await ask();
    await w.db.update(approvalRequests).set({ expiresAt: new Date(w.clock.now.getTime() - 1000) }).where(eq(approvalRequests.id, r3)); // 24 h later
    await w.b.m2.req('GET', '/api/v1/approvals'); // any activity drops the sealed value of an expired request
    expect((await w.db.select().from(approvalRequests).where(eq(approvalRequests.id, r3)))[0]?.payloadSealed).toBeNull();
    await w.reauth('m2');
    expect((await w.b.m2.req('POST', `/api/v1/approvals/${r3}/approve`)).json).toMatchObject({ code: 'approval_not_pending', status: 'expired' });
    expect(await w.db.select().from(vaultValues)).toHaveLength(0);
  });

  it('break-glass: the requester writes at once with a reason, audited and logged', async () => {
    const w = await world();
    await w.turnOn();
    await w.reauth('m');
    const id = (await w.b.m.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'prod', path: 'pay/key', value: SECRET })).json.approval.id;
    expect((await w.b.m.req('POST', `/api/v1/approvals/${id}/break-glass`, { reason: 'short' })).json.code).toBe('break_glass_reason');
    expect((await w.b.m.req('POST', `/api/v1/approvals/${id}/break-glass`, { reason: 'payment outage, nobody reachable' })).json.status).toBe('executed');
    expect(await w.db.select().from(vaultValues)).toHaveLength(1);
    expect(w.logs.some((l) => l.includes('BREAK-GLASS'))).toBe(true);
    expect((await w.db.select().from(auditEvents)).find((e) => e.action === 'approval.break_glass')?.host).toBe('payment outage, nobody reachable');
  });

  it('break-glass needs the same permission as approving: a viewer cannot push their own release through', async () => {
    const w = await world();
    await w.turnOn();
    await w.publish('1.31.0');
    // a viewer cannot even ask (SEC-36c: only who deploys there asks)
    expect((await w.b.v.req('POST', '/api/v1/projects/shop/releases', { version: '1.31.0', env: 'prod' })).status).toBe(403);
    // a maintainer's own request: allowed as break-glass
    const own = await w.b.m.req('POST', '/api/v1/projects/shop/releases', { version: '1.31.0', env: 'prod' });
    await w.reauth('m');
    expect((await w.b.m.req('POST', `/api/v1/approvals/${own.json.id}/break-glass`, { reason: 'hotfix during an outage' })).json.status).toBe('approved');
    // F1: the break-glassed release really deploys with the maintainer's own CI token
    const mId = (await w.b.a.req('GET', '/api/v1/users')).json.users.find((u: { email: string }) => u.email === 'm@example.com').id;
    const ci = await w.token({ organizationId: w.org, projectId: w.shop.id, env: 'prod', scopes: ['vault:read', 'env:report'], createdByUserId: mId });
    expect((await w.call('GET', '/api/v1/projects/shop/releases/check?version=1.31.0&env=prod', ci.token)).json.approved).toBe(true);
  });

  it('the creator of a deploy token cannot approve the release that token asked for', async () => {
    const w = await world();
    await w.turnOn();
    const mId = (await w.b.a.req('GET', '/api/v1/users')).json.users.find((u: { email: string }) => u.email === 'm@example.com').id;
    await w.publish('1.30.0');
    const { token } = await w.token({ organizationId: w.org, projectId: w.shop.id, env: 'prod', scopes: ['vault:read', 'env:report'], createdByUserId: mId });
    const asked = await w.call('POST', '/api/v1/projects/shop/releases', token, JSON.stringify({ version: '1.30.0', env: 'prod' }));
    await w.reauth('m');
    expect((await w.b.m.req('POST', `/api/v1/approvals/${asked.json.id}/approve`)).json.code).toBe('approval_own');
    await w.reauth('m2');
    expect((await w.b.m2.req('POST', `/api/v1/approvals/${asked.json.id}/approve`)).json.status).toBe('approved');
  });

  it('SEC-36: a release approval is bound to published content, the requested paths and a second person', async () => {
    const w = await world();
    await w.reauth('a');
    await w.b.a.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'prod', path: 'payments/gateway', value: SECRET, force: true });
    await w.b.a.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'prod', path: 'payments/other', value: 'sk_other_value_1', force: true });
    await w.turnOn();
    const { token } = await w.token({ organizationId: w.org, projectId: w.shop.id, env: 'prod', scopes: ['vault:read', 'env:report'] });
    // unpublished: nothing to approve
    expect((await w.call('POST', '/api/v1/projects/shop/releases', token, JSON.stringify({ version: '9.0.0', env: 'prod' }))).json.code).toBe('manifest_not_found');
    await w.publish('v1.30.0'); // a version spelling core accepts (SEC-36d)
    expect((await w.call('GET', '/api/v1/projects/shop/releases/check?version=v1.30.0&env=prod', token)).json).toMatchObject({ required: true, approved: false });
    const asked = await w.call('POST', '/api/v1/projects/shop/releases', token, JSON.stringify({ version: 'v1.30.0', env: 'prod' }));
    expect(asked.status).toBe(201);
    await w.reauth('m');
    await w.b.m.req('POST', `/api/v1/approvals/${asked.json.id}/approve`);
    const read = (paths: string) => w.call('GET', `/api/v1/projects/shop/vault/values?env=prod&${paths}&version=v1.30.0`, token);
    expect((await read('path=payments/gateway')).json.values).toEqual({ 'payments/gateway': SECRET });
    // a path the approved version does not take from the vault: refused
    expect((await read('path=payments/other')).json.code).toBe('approval_pending');
    // the creator of the token approved it → not a second person
    const mId = (await w.b.a.req('GET', '/api/v1/users')).json.users.find((u: { email: string }) => u.email === 'm@example.com').id;
    const own = await w.token({ organizationId: w.org, projectId: w.shop.id, env: 'prod', scopes: ['vault:read'], createdByUserId: mId });
    expect((await w.call('GET', '/api/v1/projects/shop/vault/values?env=prod&path=payments/gateway&version=v1.30.0', own.token)).json.code).toBe('approval_pending');
  });

  it('SEC-37: a request of a disabled requester, or settings that changed meanwhile, is cancelled instead of executed', async () => {
    const w = await world();
    await w.turnOn();
    await w.reauth('m');
    const id = (await w.b.m.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'prod', path: 'payments/gateway', value: SECRET })).json.approval.id;
    await w.db.update(users).set({ disabledAt: w.clock.now }).where(eq(users.email, 'm@example.com'));
    await w.reauth('m2');
    expect((await w.b.m2.req('POST', `/api/v1/approvals/${id}/approve`)).json.code).toBe('approval_stale');
    expect(await w.db.select().from(vaultValues)).toHaveLength(0);
    // settings: "remove staging" requested, then qa added – the old request must not drop qa silently
    await w.turnOn(['prod', 'staging']);
    await w.reauth('a');
    const off = (await w.b.a.req('PUT', '/api/v1/approvals/settings', { enabled: true, envs: ['prod'] })).json.approval.id;
    await w.turnOn(['prod', 'staging', 'qa']);
    const a2 = await admin(w, w.org, { email: 'a2@example.com' });
    const b2 = browser(w);
    await b2.login(a2.email, a2.password, code(a2.secret, w.clock.now));
    w.clock.now = new Date(w.clock.now.getTime() + 31_000);
    await b2.req('POST', '/api/v1/auth/reauth', { code: code(a2.secret, w.clock.now) });
    expect((await b2.req('POST', `/api/v1/approvals/${off}/approve`)).json.code).toBe('approval_stale');
    expect((await w.b.a.req('GET', '/api/v1/approvals/settings')).json.envs).toEqual(['prod', 'qa', 'staging']);
  });

  it('SEC-38/39: an approved release can be revoked; a malformed path is refused before it becomes a request', async () => {
    const w = await world();
    await w.turnOn();
    await w.publish('1.30.0');
    const { token } = await w.token({ organizationId: w.org, projectId: w.shop.id, env: 'prod', scopes: ['vault:read', 'env:report'] });
    const asked = await w.call('POST', '/api/v1/projects/shop/releases', token, JSON.stringify({ version: '1.30.0', env: 'prod' }));
    await w.reauth('m');
    await w.b.m.req('POST', `/api/v1/approvals/${asked.json.id}/approve`);
    expect((await w.call('GET', '/api/v1/projects/shop/releases/check?version=1.30.0&env=prod', token)).json.approved).toBe(true);
    expect((await w.b.v.req('POST', `/api/v1/approvals/${asked.json.id}/revoke`)).status).toBe(403);
    expect((await w.b.m2.req('POST', `/api/v1/approvals/${asked.json.id}/revoke`)).json.code).toBe('reauth_required');
    await w.reauth('m2');
    expect((await w.b.m2.req('POST', `/api/v1/approvals/${asked.json.id}/revoke`)).json.revoked).toBe(true);
    expect((await w.call('GET', '/api/v1/projects/shop/releases/check?version=1.30.0&env=prod', token)).json.approved).toBe(false);
    await w.reauth('m');
    expect((await w.b.m.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'prod', path: 'pay key', value: 'x-value' })).json.code).toBe('invalid_path');
    expect(await w.db.select().from(approvalRequests).where(eq(approvalRequests.kind, 'vault.write'))).toHaveLength(0);
  });

  it('an environment grant decides only its environment', async () => {
    const w = await world();
    await w.turnOn(['prod', 'staging']);
    await w.reauth('a');
    const vId = (await w.b.a.req('GET', '/api/v1/users')).json.users.find((u: { email: string }) => u.email === 'v@example.com').id;
    await w.b.a.req('PUT', `/api/v1/users/${vId}/grants`, { project: 'shop', env: 'staging', role: 'maintainer' });
    await w.reauth('m');
    const prod = (await w.b.m.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'prod', path: 'k', value: 'v1-value' })).json.approval.id;
    const staging = (await w.b.m.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'staging', path: 'k', value: 'v2-value' })).json.approval.id;
    await w.reauth('v');
    expect((await w.b.v.req('POST', `/api/v1/approvals/${prod}/approve`)).json.code).toBe('forbidden_permission');
    expect((await w.b.v.req('POST', `/api/v1/approvals/${staging}/approve`)).json.status).toBe('executed');
  });

  it('the value never shows up in responses, logs or the audit', async () => {
    const w = await world();
    await w.turnOn();
    await w.reauth('m');
    const id = (await w.b.m.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'prod', path: 'pay/key', value: SECRET })).json.approval.id;
    await w.b.m2.req('GET', '/api/v1/approvals');
    await w.reauth('m2');
    await w.b.m2.req('POST', `/api/v1/approvals/${id}/approve`);
    const all = [...w.b.m.seen, ...w.b.m2.seen, ...w.logs, JSON.stringify(await w.db.select().from(auditEvents)), JSON.stringify(await w.db.select().from(approvalRequests))].join('\n');
    expect(all).not.toContain(SECRET);
  });
});

describe('four-eyes: releases and settings', () => {
  it('sync reads a protected vault only for an approved release; the deploy token asks, a maintainer approves', async () => {
    const w = await world();
    await w.reauth('a');
    await w.b.a.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'prod', path: 'payments/gateway', value: SECRET });
    await w.turnOn();
    const { token } = await w.token({ organizationId: w.org, projectId: w.shop.id, env: 'prod', scopes: ['vault:read', 'env:report', 'manifest:read'] });
    const values = (version?: string) => w.call('GET', `/api/v1/projects/shop/vault/values?env=prod&path=payments/gateway${version ? `&version=${version}` : ''}`, token);
    expect((await values('1.30.0')).json).toMatchObject({ code: 'approval_pending', version: '1.30.0' });
    expect((await values()).json.code).toBe('approval_pending'); // an old CLI sends no version
    expect((await w.call('GET', '/api/v1/projects/shop/releases/check?version=1.30.0&env=prod', token)).json).toEqual({ required: true, approved: false, validUntil: null });
    await w.publish('1.30.0');
    const asked = await w.call('POST', '/api/v1/projects/shop/releases', token, JSON.stringify({ version: '1.30.0', env: 'prod' }));
    expect(asked.status).toBe(201);
    expect((await w.call('POST', '/api/v1/projects/shop/releases', token, JSON.stringify({ version: '1.30.0', env: 'prod' }))).json).toMatchObject({ id: asked.json.id, created: false });
    expect((await w.call('POST', '/api/v1/projects/shop/releases', token, JSON.stringify({ version: '1.30.0', env: 'staging' }))).json.code).toBe('token_wrong_env');
    await w.reauth('m');
    expect((await w.b.m.req('POST', `/api/v1/approvals/${asked.json.id}/approve`)).json.status).toBe('approved');
    expect((await values('1.30.0')).json.values).toEqual({ 'payments/gateway': SECRET });
    expect((await values('1.31.0')).json.code).toBe('approval_pending'); // another version needs its own approval
    w.clock.now = new Date(w.clock.now.getTime() + 25 * 3_600_000);
    expect((await values('1.30.0')).json.code).toBe('approval_pending'); // a release approval runs out
  });

  it('weakening the settings is itself a request; strengthening applies at once; Community and expired licences', async () => {
    const w = await world();
    await w.turnOn(['prod']);
    expect((await w.turnOn(['prod', 'staging'])).json).toEqual({ enabled: true, envs: ['prod', 'staging'] });
    await w.reauth('a');
    const off = await w.b.a.req('PUT', '/api/v1/approvals/settings', { enabled: false });
    expect(off.status).toBe(202);
    expect((await w.b.a.req('GET', '/api/v1/approvals/settings')).json).toMatchObject({ enabled: true });
    expect((await w.b.m.req('POST', `/api/v1/approvals/${off.json.approval.id}/approve`)).json.code).toBe('forbidden_permission'); // settings: system:manage
    const a2 = await admin(w, w.org, { email: 'a2@example.com' });
    const b2 = browser(w);
    await b2.login(a2.email, a2.password, code(a2.secret, w.clock.now));
    w.clock.now = new Date(w.clock.now.getTime() + 31_000);
    await b2.req('POST', '/api/v1/auth/reauth', { code: code(a2.secret, w.clock.now) });
    expect((await b2.req('POST', `/api/v1/approvals/${off.json.approval.id}/approve`)).json.status).toBe('executed');
    expect((await w.b.a.req('GET', '/api/v1/approvals/settings')).json).toMatchObject({ enabled: false });
    // expired licence: still on for writes (safer), settings read-only
    await w.turnOn();
    w.lic.state = 'expired';
    await w.reauth('m');
    expect((await w.b.m.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'prod', path: 'k', value: 'some-value' })).status).toBe(202);
    await w.reauth('a');
    expect((await w.b.a.req('PUT', '/api/v1/approvals/settings', { enabled: true, envs: ['prod', 'qa'] })).status).toBe(200); // protecting more stays possible
    expect((await w.b.a.req('PUT', '/api/v1/approvals/settings', { enabled: false })).json.code).toBe('license_expired');
    // no licence: four-eyes is off
    w.lic.state = 'none';
    await w.reauth('m');
    expect((await w.b.m.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'prod', path: 'k', value: 'some-value' })).status).toBe(200);
  });
});

describe('four-eyes: customers', () => {
  /** shop (ACME) and beta-app (Beta s.r.o.), a pending release request on each, a user with role none and a maintainer grant on ACME. */
  async function clients() {
    const ext: ServerExtension = { edition: () => ({ edition: 'enterprise', license: { state: 'valid' } }), routes: (app, ctx) => approvalRoutes(app, ctx) };
    const t = await setup(undefined, undefined, { extension: ext });
    const org = await t.org('A');
    const shop = await t.createProject('shop', org);
    const betaApp = await t.createProject('beta-app', org);
    const cs = await t.db.insert(customers).values([{ organizationId: org, slug: 'acme', name: 'ACME' }, { organizationId: org, slug: 'beta', name: 'Beta s.r.o.' }]).returning({ id: customers.id });
    const [acme, beta] = cs.map((c) => c.id) as [string, string];
    await t.db.update(projects).set({ customerId: acme }).where(eq(projects.id, shop.id));
    await t.db.update(projects).set({ customerId: beta }).where(eq(projects.id, betaApp.id));
    const login = async (p: Awaited<ReturnType<typeof admin>>) => {
      const br = browser(t);
      await br.login(p.email, p.password, code(p.secret, t.clock.now));
      return br;
    };
    const a = await admin(t, org);
    const n = await admin(t, org, { role: 'none', email: 'n@example.com' });
    const [nu] = await t.db.select({ id: users.id }).from(users).where(eq(users.email, n.email));
    const [au] = await t.db.select({ id: users.id }).from(users).where(eq(users.email, a.email));
    await t.db.insert(roleGrants).values({ organizationId: org, userId: (nu as { id: string }).id, customerId: acme, role: 'maintainer' });
    const expiresAt = new Date(t.clock.now.getTime() + 3_600_000);
    for (const p of [shop, betaApp]) {
      await t.db.insert(approvalRequests).values({ organizationId: org, kind: 'release', projectId: p.id, env: 'prod', target: '1.0.0', requestedByUserId: (au as { id: string }).id, expiresAt });
    }
    return { t, org, shop, beta, nId: (nu as { id: string }).id, expiresAt, b: { a: await login(a), n: await login(n) } };
  }
  const projectsOf = (r: { json: { approvals: { project: string }[] } }) => r.json.approvals.map((x) => x.project);

  it('role none lists only granted projects and customers (approvals)', async () => {
    const w = await clients();
    const r = await w.b.n.req('GET', '/api/v1/approvals');
    expect(projectsOf(r)).toEqual(['acme/shop']);
    for (const s of ['beta-app', 'Beta s.r.o.']) expect(JSON.stringify(r.json)).not.toContain(s);
    expect(projectsOf(await w.b.n.req('GET', '/api/v1/approvals?customer=beta'))).toEqual([]);
  });

  it('audit and approvals filter by customer (approvals)', async () => {
    const w = await clients();
    // the project by its full name (client/project)
    expect(projectsOf(await w.b.a.req('GET', '/api/v1/approvals')).sort()).toEqual(['acme/shop', 'beta/beta-app']);
    expect(projectsOf(await w.b.a.req('GET', '/api/v1/approvals?customer=acme'))).toEqual(['acme/shop']);
    expect(projectsOf(await w.b.a.req('GET', '/api/v1/approvals?customer=beta'))).toEqual(['beta/beta-app']);
    // an unknown customer is an empty list, not a 404: no probing for customer names
    expect(await w.b.a.req('GET', '/api/v1/approvals?customer=nope')).toMatchObject({ status: 200, json: { approvals: [] } });
    expect(await w.b.a.req('GET', '/api/v1/approvals?customer=a%00b')).toMatchObject({ status: 200, json: { approvals: [] } }); // never reaches SQL as a NUL
  });

  it('a requester who lost the project (moved to another client) sees the short slug, never the new client', async () => {
    const w = await clients();
    await w.t.db.insert(approvalRequests).values({ organizationId: w.org, kind: 'release', projectId: w.shop.id, env: 'staging', target: '2.0.0', requestedByUserId: w.nId, expiresAt: w.expiresAt });
    await w.t.db.update(projects).set({ customerId: w.beta }).where(eq(projects.id, w.shop.id)); // the ACME grant no longer covers it
    const r = await w.b.n.req('GET', '/api/v1/approvals');
    expect(r.json.approvals.map((x: { project: string; own: boolean }) => [x.project, x.own])).toEqual([['shop', true]]);
    expect(JSON.stringify(r.json)).not.toContain('beta');
    // the client filter does not tell where it went either
    expect(projectsOf(await w.b.n.req('GET', '/api/v1/approvals?customer=beta'))).toEqual([]);
  });
});
