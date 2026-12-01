import { createHmac } from 'node:crypto';
import sodium from 'libsodium-wrappers';
import { beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { AppCtx } from '../../../packages/server/src/http.js';
import type { ServerExtension } from '../../../packages/server/src/edition.js';
import { auditExports, customers, projects, roleGrants, users } from '../../../packages/server/src/db/schema.js';
import { setup } from '../../../packages/server/test/helpers.js';
import { admin, browser, code } from '../../../packages/server/test/session.js';
import { auditExportRoutes, deliverAuditExports, forbiddenAddress, signature } from '../src/audit-export.js';

beforeAll(async () => {
  await sodium.ready;
});

/** A SIEM endpoint: records what it got; `answer` decides the status. */
function receiver() {
  const got: { url: string; headers: Record<string, string>; body: string }[] = [];
  const r = {
    got,
    answer: 200,
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      got.push({ url: String(input), headers: Object.fromEntries(new Headers(init?.headers).entries()), body: String(init?.body ?? '') });
      return new Response(r.answer === 302 ? null : 'receiver detail that must not be stored', { status: r.answer, headers: r.answer === 302 ? { location: 'https://elsewhere.test/' } : {} });
    }) as typeof fetch,
  };
  return r;
}

async function world(state: 'valid' | 'none' = 'valid') {
  const rcv = receiver();
  const lic = { state: state as 'valid' | 'none' | 'expired' };
  let captured: AppCtx | undefined;
  const ext: ServerExtension = {
    edition: () => ({ edition: lic.state === 'none' ? 'community' : 'enterprise', license: { state: lic.state } }),
    routes(app, ctx) {
      captured = ctx;
      auditExportRoutes(app, ctx, rcv.fetch);
    },
  };
  const t = await setup(undefined, undefined, { extension: ext });
  const org = await t.org('A');
  const a = await admin(t, org);
  const b = browser(t);
  await b.login(a.email, a.password, code(a.secret, t.clock.now));
  t.clock.now = new Date(t.clock.now.getTime() + 31_000);
  await b.req('POST', '/api/v1/auth/reauth', { code: code(a.secret, t.clock.now) });
  const deliver = () => deliverAuditExports(captured as AppCtx, rcv.fetch);
  return { ...t, rcv, lic, org, a, b, deliver, ctx: () => captured as AppCtx };
}

describe('audit export (SIEM webhook)', () => {
  it('the secret is shown once and sealed; batches are signed; the cursor moves only on success', async () => {
    const w = await world();
    const created = await w.b.req('POST', '/api/v1/audit/exports', { name: 'Splunk', url: 'https://siem.test/hook', headerName: 'Authorization', headerValue: 'Splunk hec-token-sentinel' });
    expect(created.status).toBe(201);
    const secret: string = created.json.secret;
    expect(secret).toMatch(/^egs_/);
    expect(JSON.stringify((await w.b.req('GET', '/api/v1/audit/exports')).json)).not.toContain(secret);
    const [row] = await w.db.select().from(auditExports);
    expect(JSON.stringify(row)).not.toContain(secret);
    expect(JSON.stringify(row)).not.toContain('hec-token-sentinel');

    // events after the export exists
    w.clock.now = new Date(w.clock.now.getTime() + 1000);
    await w.b.req('POST', '/api/v1/projects', { slug: 'shop' });
    expect(await w.deliver()).toBe(0); // SEC-40: not yet – an event is sent once it has settled (60 s)
    w.clock.now = new Date(w.clock.now.getTime() + 61_000);
    w.rcv.answer = 500;
    expect(await w.deliver()).toBe(0);
    expect((await w.b.req('GET', '/api/v1/audit/exports')).json.exports[0]).toMatchObject({ lastError: 'HTTP 500', failures: 1 });
    w.rcv.answer = 200;
    expect(await w.deliver()).toBeGreaterThan(0);
    const last = w.rcv.got.at(-1)!;
    const body = JSON.parse(last.body);
    expect(body.events.map((e: { action: string }) => e.action)).toContain('project.create');
    expect(body.events.map((e: { action: string }) => e.action)).not.toContain('login'); // before the export existed
    expect(last.headers.authorization).toBe('Splunk hec-token-sentinel');
    const ts = last.headers['x-envguard-timestamp'];
    expect(last.headers['x-envguard-signature']).toBe(`v1=${createHmac('sha256', secret).update(`${ts}.${last.body}`).digest('hex')}`);
    expect(signature(secret, Number(ts), last.body)).toBe(last.headers['x-envguard-signature']);
    // the same events are not sent twice after success; the receiver's text is never kept
    expect(await w.deliver()).toBe(0);
    expect(JSON.stringify(await w.db.select().from(auditExports))).not.toContain('receiver detail');
  });

  it('many events go out in batches of 500, in order, each exactly once', async () => {
    const w = await world();
    await w.b.req('POST', '/api/v1/audit/exports', { name: 'SIEM', url: 'https://siem.test/hook' });
    const at = new Date(w.clock.now.getTime() + 1000);
    await w.ctx().prepareAudit(at);
    for (let i = 0; i < 1100; i++) await w.ctx().audit({ organizationId: w.org, actorType: 'user', actorId: null, action: 'publish', toVersion: `1.0.${i}`, occurredAt: at });
    w.clock.now = new Date(at.getTime() + 61_000);
    expect(await w.deliver()).toBe(1100);
    expect(w.rcv.got.map((g) => JSON.parse(g.body).events.length)).toEqual([500, 500, 100]);
    const versions = w.rcv.got.flatMap((g) => JSON.parse(g.body).events.map((e: { toVersion: string }) => e.toVersion));
    expect(new Set(versions).size).toBe(1100);
  });

  it('each event names its customer by slug (null without one)', async () => {
    const w = await world();
    await w.b.req('POST', '/api/v1/audit/exports', { name: 'SIEM', url: 'https://siem.test/hook' });
    const [cu] = await w.db.insert(customers).values({ organizationId: w.org, slug: 'acme', name: 'ACME' }).returning({ id: customers.id });
    const at = new Date(w.clock.now.getTime() + 1000);
    await w.ctx().prepareAudit(at);
    await w.ctx().audit({ organizationId: w.org, actorType: 'user', actorId: null, action: 'grant.set', customerId: cu!.id, toVersion: 'viewer', occurredAt: at });
    await w.ctx().audit({ organizationId: w.org, actorType: 'user', actorId: null, action: 'project.create', occurredAt: at });
    // a client project keeps its short slug in the export (customer apart) – the format does not change with client/project names
    const shop = await w.createProject('shop', w.org);
    await w.db.update(projects).set({ customerId: cu!.id }).where(eq(projects.id, shop.id));
    await w.ctx().audit({ organizationId: w.org, actorType: 'user', actorId: null, action: 'publish', projectId: shop.id, customerId: cu!.id, toVersion: '1.0.0', occurredAt: at });
    w.clock.now = new Date(at.getTime() + 61_000);
    expect(await w.deliver()).toBe(3);
    const events = JSON.parse(w.rcv.got.at(-1)!.body).events as { action: string; project: string | null; customer: string | null }[];
    expect(events.map((e) => [e.action, e.project, e.customer]).sort()).toEqual([['grant.set', null, 'acme'], ['project.create', null, null], ['publish', 'shop', 'acme']]);
  });

  it('same-slug projects of two clients tell apart by customer even when the event names no client', async () => {
    const w = await world();
    await w.b.req('POST', '/api/v1/audit/exports', { name: 'SIEM', url: 'https://siem.test/hook' });
    const at = new Date(w.clock.now.getTime() + 1000);
    await w.ctx().prepareAudit(at);
    for (const slug of ['acme', 'globex']) {
      const [cu] = await w.db.insert(customers).values({ organizationId: w.org, slug, name: slug }).returning({ id: customers.id });
      // the bare-name rule lives in the API; the raw DB allows two `shop` rows in different clients
      const p = await w.createProject(`tmp-${slug}`, w.org);
      await w.db.update(projects).set({ slug: 'shop', customerId: cu!.id }).where(eq(projects.id, p.id));
      // an ordinary event: vault.reveal sets no customerId
      await w.ctx().audit({ organizationId: w.org, actorType: 'user', actorId: null, action: 'vault.reveal', projectId: p.id, env: 'prod', key: 'K', occurredAt: at });
    }
    w.clock.now = new Date(at.getTime() + 61_000);
    expect(await w.deliver()).toBe(2);
    const events = JSON.parse(w.rcv.got.at(-1)!.body).events as { action: string; project: string | null; customer: string | null }[];
    expect(events.map((e) => [e.action, e.project, e.customer]).sort()).toEqual([['vault.reveal', 'shop', 'acme'], ['vault.reveal', 'shop', 'globex']]);
  });

  it('deleting a client: customer.delete and the grant.remove rows carry its slug in key (customer is gone by then)', async () => {
    const w = await world();
    await w.b.req('POST', '/api/v1/audit/exports', { name: 'SIEM', url: 'https://siem.test/hook' });
    w.clock.now = new Date(w.clock.now.getTime() + 1000); // events after the export's cursor
    expect((await w.b.req('POST', '/api/v1/customers', { slug: 'acme', name: 'ACME' })).status).toBe(201);
    const [cu] = await w.db.select({ id: customers.id }).from(customers);
    const [me] = await w.db.select({ id: users.id }).from(users);
    await w.db.insert(roleGrants).values({ organizationId: w.org, userId: me!.id, customerId: cu!.id, role: 'viewer' });
    expect((await w.b.req('DELETE', '/api/v1/customers/acme')).status).toBe(200);
    w.clock.now = new Date(w.clock.now.getTime() + 61_000);
    await w.deliver();
    const events = w.rcv.got.flatMap((g) => JSON.parse(g.body).events) as { action: string; customer: string | null; key: string | null }[];
    const gone = events.filter((e) => e.action === 'customer.delete' || e.action === 'grant.remove');
    expect(gone.map((e) => [e.action, e.customer, e.key]).sort()).toEqual([['customer.delete', null, 'acme'], ['grant.remove', null, 'acme']]);
    // the web audit view names the deleted client from the same key
    const audit = (await w.b.req('GET', '/api/v1/audit')).json.events as { action: string; customer: string | null; key: string | null }[];
    expect(audit.filter((e) => e.action === 'customer.delete').map((e) => [e.customer, e.key])).toEqual([[null, 'acme']]);
  });

  it('refuses http, credentials in the URL and reserved headers; a redirect is a failure, never followed', async () => {
    const w = await world();
    for (const [field, body] of [
      ['url', { name: 'x', url: 'http://siem.test/hook' }],
      ['url', { name: 'x', url: 'https://u:p@siem.test/hook' }],
      ['headerName', { name: 'x', url: 'https://siem.test/hook', headerName: 'X-EnvGuard-Signature', headerValue: 'v' }],
      ['headerValue', { name: 'x', url: 'https://siem.test/hook', headerName: 'X-Token', headerValue: 'a\r\nInjected: 1' }],
      // SEC-29: not the server itself nor the cloud metadata service (private networks stay allowed – on-prem SIEM)
      ['url', { name: 'x', url: 'https://127.0.0.1:5432/' }],
      ['url', { name: 'x', url: 'https://169.254.169.254/latest/meta-data/' }],
      ['url', { name: 'x', url: 'https://[::1]/' }],
      ['url', { name: 'x', url: 'https://localhost/' }],
      ['url', { name: 'x', url: 'https://[::ffff:127.0.0.1]/' }],
      ['url', { name: 'x', url: 'https://[::ffff:169.254.169.254]/' }],
      ['url', { name: 'x', url: 'https://[0:0:0:0:0:0:0:1]/' }],
    ] as const) {
      expect((await w.b.req('POST', '/api/v1/audit/exports', body)).json, JSON.stringify(body)).toMatchObject({ code: 'audit_export_invalid', field });
    }
    const e = (await w.b.req('POST', '/api/v1/audit/exports', { name: 'x', url: 'https://siem.test/hook' })).json.export;
    w.rcv.answer = 302;
    expect((await w.b.req('POST', `/api/v1/audit/exports/${e.id}/test`)).json).toEqual({ ok: false, status: 'HTTP 302' });
    expect(w.rcv.got).toHaveLength(1);
  });

  it('SEC-41: the stored auth header does not follow the export to another host', async () => {
    const w = await world();
    const e = (await w.b.req('POST', '/api/v1/audit/exports', { name: 'x', url: 'https://siem.test/hook', headerName: 'Authorization', headerValue: 'Splunk hec-sentinel' })).json.export;
    await w.b.req('PATCH', `/api/v1/audit/exports/${e.id}`, { url: 'https://attacker.test/' });
    await w.b.req('POST', `/api/v1/audit/exports/${e.id}/test`);
    expect(w.rcv.got.at(-1)?.url).toBe('https://attacker.test/');
    expect(w.rcv.got.at(-1)?.headers.authorization).toBeUndefined();
  });

  it('forbidden targets: loopback, link-local, mapped IPv4; private ranges allowed', () => {
    for (const ip of ['127.0.0.1', '127.9.9.9', '0.0.0.0', '169.254.169.254', '::1', '::', 'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:a9fe:a9fe', '0:0:0:0:0:ffff:7f00:1']) expect(forbiddenAddress(ip), ip).toBe(true);
    expect(forbiddenAddress('::ffff:a00:5')).toBe(false); // 10.0.0.5 mapped – private, allowed
    for (const ip of ['10.0.0.5', '192.168.1.10', '172.16.0.1', '8.8.8.8', '2001:db8::1']) expect(forbiddenAddress(ip), ip).toBe(false);
  });

  it('SEC-33: with an expired licence an export can be switched off or deleted, not changed', async () => {
    const w = await world();
    const e = (await w.b.req('POST', '/api/v1/audit/exports', { name: 'x', url: 'https://siem.test/hook' })).json.export;
    w.lic.state = 'expired';
    expect((await w.b.req('PATCH', `/api/v1/audit/exports/${e.id}`, { url: 'https://other.test/' })).json.code).toBe('license_expired');
    expect((await w.b.req('PATCH', `/api/v1/audit/exports/${e.id}`, { enabled: false })).status).toBe(200);
    expect((await w.b.req('DELETE', `/api/v1/audit/exports/${e.id}`)).status).toBe(200);
  });

  it('only admins, only Enterprise; Community sends nothing', async () => {
    const w = await world();
    await w.b.req('POST', '/api/v1/audit/exports', { name: 'x', url: 'https://siem.test/hook' });
    const m = await admin(w, w.org, { role: 'maintainer', email: 'm@example.com' });
    const mb = browser(w);
    await mb.login(m.email, m.password, code(m.secret, w.clock.now));
    expect((await mb.req('GET', '/api/v1/audit/exports')).status).toBe(403);
    w.lic.state = 'none';
    await w.b.req('POST', '/api/v1/projects', { slug: 'shop' });
    expect(await w.deliver()).toBe(0);
    expect((await w.b.req('GET', '/api/v1/audit/exports')).json.code).toBe('enterprise_required');
  });
});
