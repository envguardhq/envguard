import { statSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createSession, hashPassword } from '../src/auth.js';
import { auditEvents, sends, users } from '../src/db/schema.js';
import { MAX_SEND_BYTES, cleanupSends } from '../src/routes/send.js';
import { createToken } from '../src/tokens.js';
import { setup } from './helpers.js';

const ORIGIN = 'https://envguard.test';
/** Stand-in ciphertext with a marker that must never show up in a response, log or audit row. */
const CIPHER = new TextEncoder().encode(`CIPHERTEXT-SENTINEL-${'x'.repeat(200)}`);

async function world() {
  const t = await setup();
  const org = await t.org('A');
  const user = async (email: string, role: string, extra: Partial<typeof users.$inferInsert> = {}) => {
    const [u] = await t.db
      .insert(users)
      .values({ organizationId: org, email, name: email, role, passwordHash: await hashPassword('x'.repeat(12)), totpSecret: 'JBSWY3DPEHPK3PXP', totpEnabledAt: new Date('2026-11-01T00:00:00Z'), ...extra })
      .returning({ id: users.id });
    return (u as { id: string }).id;
  };
  /** A signed-in browser of `userId`: session cookie + CSRF, same origin. */
  const browser = async (userId: string) => {
    const cookie = `__Host-eg_session=${await createSession(t.db, { organizationId: org, id: userId }, t.clock.now, {})}`;
    const base = { host: new URL(ORIGIN).host, cookie };
    const me = await t.app.request(`${ORIGIN}/api/v1/auth/me`, { headers: base });
    const csrf = ((await me.json()) as { csrfToken: string }).csrfToken;
    return async (method: string, path: string, body?: Uint8Array, contentType = 'application/octet-stream') => {
      const res = await t.app.request(`${ORIGIN}${path}`, {
        method,
        headers: { ...base, ...(method !== 'GET' ? { 'x-csrf-token': csrf } : {}), ...(body ? { 'content-type': contentType } : {}) },
        ...(body ? { body } : {}),
      });
      const text = await res.text();
      t.responses.push(text);
      return { status: res.status, json: text ? (JSON.parse(text) as any) : undefined };
    };
  };
  /** The recipient: no cookie, no token. */
  const anon = async (method: string, path: string) => {
    const res = await t.app.request(`${ORIGIN}${path}`, { method });
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (res.headers.get('content-type')?.startsWith('application/json')) t.responses.push(new TextDecoder().decode(bytes));
    return { status: res.status, bytes, json: res.headers.get('content-type')?.startsWith('application/json') ? (JSON.parse(new TextDecoder().decode(bytes)) as any) : undefined };
  };
  const operator = await user('op@example.com', 'operator');
  return { ...t, org, user, browser, anon, operator, op: await browser(operator) };
}
const blobFile = (t: Awaited<ReturnType<typeof world>>, id: string) => join(t.sendBlobs.dir, id);
const exists = (f: string) => {
  try {
    return statSync(f);
  } catch {
    return null;
  }
};

describe('Send', () => {
  it('create → list → revoke; the blob is a 0600 file and goes away on revoke', async () => {
    const t = await world();
    const r = await t.op('POST', '/api/v1/send?hours=48&views=3', CIPHER);
    expect(r.status).toBe(201);
    expect(r.json).toMatchObject({ viewsLeft: 3, privateKey: false, password: false, expiresAt: '2026-11-28T07:00:00.000Z' });
    const id = r.json.id as string;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(exists(blobFile(t, id))?.mode! & 0o777).toBe(0o600);
    expect(exists(t.sendBlobs.dir)?.mode! & 0o777).toBe(0o700);

    const list = await t.op('GET', '/api/v1/send');
    expect(list.json.sends).toMatchObject([{ id, viewsLeft: 3, size: CIPHER.length, openedAt: null, revokedAt: null }]);
    // another user does not see it and cannot revoke it
    const other = await t.browser(await t.user('other@example.com', 'maintainer'));
    expect((await other('GET', '/api/v1/send')).json.sends).toEqual([]);
    expect((await other('DELETE', `/api/v1/send/${id}`)).status).toBe(404);

    expect((await t.op('DELETE', `/api/v1/send/${id}`)).status).toBe(200);
    expect(exists(blobFile(t, id))).toBeNull();
    expect((await t.anon('POST', `/api/v1/s/${id}/open`)).status).toBe(410);
    expect((await t.anon('GET', `/api/v1/s/${id}/meta`)).json).toMatchObject({ exists: true, viewsLeft: 0 });
    expect((await t.op('DELETE', `/api/v1/send/${id}`)).status).toBe(200); // idempotent, audited once
    const audit = (await t.db.select().from(auditEvents)).filter((e) => e.action.startsWith('send.'));
    expect(audit.map((e) => [e.action, e.actorType, e.actorId, e.targetId])).toEqual([
      ['send.create', 'user', t.operator, id],
      ['send.revoke', 'user', t.operator, id],
    ]);
  });

  it('meta does not consume; open consumes once, then 410; the blob is deleted after the last view', async () => {
    const t = await world();
    const { id } = (await t.op('POST', '/api/v1/send', CIPHER)).json;
    for (let i = 0; i < 3; i++) expect((await t.anon('GET', `/api/v1/s/${id}/meta`)).json).toEqual({ exists: true, expiresAt: '2026-11-27T07:00:00.000Z', expired: false, viewsLeft: 1, password: false, size: CIPHER.length });
    const first = await t.anon('POST', `/api/v1/s/${id}/open`);
    expect(first.status).toBe(200);
    expect(Buffer.from(first.bytes).equals(Buffer.from(CIPHER))).toBe(true);
    expect(exists(blobFile(t, id))).toBeNull();
    const second = await t.anon('POST', `/api/v1/s/${id}/open`);
    expect(second.status).toBe(410);
    expect(second.json.error).toMatch(/already used/);
    expect((await t.anon('GET', `/api/v1/s/${id}/meta`)).json).toMatchObject({ exists: true, viewsLeft: 0 });
    const [row] = await t.db.select().from(sends).where(eq(sends.id, id));
    expect(row?.openedAt?.toISOString()).toBe('2026-11-26T07:00:00.000Z');
    const opens = (await t.db.select().from(auditEvents)).filter((e) => e.action === 'send.open');
    expect(opens).toMatchObject([{ actorType: 'anonymous', actorId: null, targetId: id, organizationId: t.org }]);
    expect((await t.anon('GET', '/api/v1/s/00000000-0000-7000-8000-000000000000/meta')).json).toEqual({ exists: false });
    expect((await t.anon('POST', '/api/v1/s/00000000-0000-7000-8000-000000000000/open')).status).toBe(404);
    expect((await t.anon('POST', '/api/v1/s/..%2F..%2Fetc/open')).status).toBe(404);
  });

  it('several views: each open counts, the blob stays until the last one', async () => {
    const t = await world();
    const { id } = (await t.op('POST', '/api/v1/send?views=2', CIPHER)).json;
    expect((await t.anon('POST', `/api/v1/s/${id}/open`)).status).toBe(200);
    expect(exists(blobFile(t, id))).not.toBeNull();
    expect((await t.anon('GET', `/api/v1/s/${id}/meta`)).json.viewsLeft).toBe(1);
    expect((await t.anon('POST', `/api/v1/s/${id}/open`)).status).toBe(200);
    expect(exists(blobFile(t, id))).toBeNull();
    expect((await t.anon('POST', `/api/v1/s/${id}/open`)).status).toBe(410);
  });

  it('concurrent opens of a one-view link: exactly one gets the content', async () => {
    const t = await world();
    const { id } = (await t.op('POST', '/api/v1/send', CIPHER)).json;
    const all = await Promise.all(Array.from({ length: 6 }, () => t.anon('POST', `/api/v1/s/${id}/open`)));
    expect(all.map((r) => r.status).sort()).toEqual([200, 410, 410, 410, 410, 410]);
    expect((await t.db.select().from(auditEvents)).filter((e) => e.action === 'send.open')).toHaveLength(1);
  });

  it('expiry: an expired link cannot be opened and maintenance deletes its blob, later the row', async () => {
    const t = await world();
    const { id } = (await t.op('POST', '/api/v1/send?hours=1', CIPHER)).json;
    t.clock.now = new Date(t.clock.now.getTime() + 3_600_000);
    expect((await t.anon('GET', `/api/v1/s/${id}/meta`)).json).toMatchObject({ exists: true, expired: true, viewsLeft: 1 });
    expect((await t.anon('POST', `/api/v1/s/${id}/open`)).status).toBe(410);
    expect(exists(blobFile(t, id))).not.toBeNull();
    expect(await cleanupSends(t.db, t.sendBlobs, t.clock.now)).toBe(1);
    expect(exists(blobFile(t, id))).toBeNull();
    expect(await t.db.select().from(sends)).toHaveLength(1); // still listed for the sender
    await cleanupSends(t.db, t.sendBlobs, new Date(t.clock.now.getTime() + 31 * 86_400_000));
    expect(await t.db.select().from(sends)).toHaveLength(0);
  });

  it('private key: the server enforces 1 view, at most 24 h and the extra password', async () => {
    const t = await world();
    expect((await t.op('POST', '/api/v1/send?privateKey=1&password=1&views=2', CIPHER)).status).toBe(400);
    expect((await t.op('POST', '/api/v1/send?privateKey=1&password=1&hours=25', CIPHER)).json.error).toMatch(/only once and expires within 24 hours/);
    expect((await t.op('POST', '/api/v1/send?privateKey=1&hours=24&views=1', CIPHER)).json.error).toMatch(/needs an extra password/);
    const ok = await t.op('POST', '/api/v1/send?privateKey=1&password=1&hours=24&views=1', CIPHER);
    expect(ok.status).toBe(201);
    expect(ok.json).toMatchObject({ privateKey: true, password: true });
    expect((await t.op('POST', '/api/v1/send?privateKey=1&password=1', CIPHER)).status).toBe(201); // defaults: 24 h, 1 view
    // meta tells the recipient's page to ask for the password; nothing else about it is stored
    const m = await t.anon('GET', `/api/v1/s/${ok.json.id}/meta`);
    expect(m.json.password).toBe(true);
  });

  it('validates settings, size and content type', async () => {
    const t = await world();
    for (const q of ['hours=0', 'hours=169', 'views=0', 'views=11', 'views=x', 'privateKey=maybe']) expect((await t.op('POST', `/api/v1/send?${q}`, CIPHER)).status, q).toBe(400);
    expect((await t.op('POST', '/api/v1/send', CIPHER, 'application/json')).status).toBe(415);
    expect((await t.op('POST', '/api/v1/send', new Uint8Array(MAX_SEND_BYTES + 1))).status).toBe(413);
    expect((await t.op('DELETE', '/api/v1/send/not-a-uuid')).status).toBe(404);
    expect(await t.db.select().from(sends)).toHaveLength(0);
  });

  it('who may send: roles with send, personal tokens of such users; not viewers, deploy tokens or anonymous', async () => {
    const t = await world();
    const viewer = await t.browser(await t.user('viewer@example.com', 'viewer'));
    expect((await viewer('POST', '/api/v1/send', CIPHER)).status).toBe(403);
    expect((await t.app.request('/api/v1/send', { method: 'POST', body: CIPHER, headers: { 'content-type': 'application/octet-stream' } })).status).toBe(401);
    const p = await t.createProject('shop', t.org);
    const deploy = await createToken(t.db, { organizationId: t.org, type: 'deploy', name: 'd', scopes: ['manifest:read'], projectId: p.id, expiresAt: new Date('2027-01-01') });
    const pat = await createToken(t.db, { organizationId: t.org, type: 'pat', name: 'cli', scopes: ['manifest:read'], createdByUserId: t.operator });
    const viewerPat = await createToken(t.db, { organizationId: t.org, type: 'pat', name: 'v', scopes: ['manifest:read'], createdByUserId: (await t.db.select().from(users).where(eq(users.email, 'viewer@example.com')))[0]?.id as string });
    const post = (tok: string) => t.app.request('/api/v1/send?hours=2', { method: 'POST', body: CIPHER, headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/octet-stream' } });
    expect((await post(deploy.token)).status).toBe(403);
    expect((await post(viewerPat.token)).status).toBe(403);
    const r = await post(pat.token);
    expect(r.status).toBe(201);
    const { id } = (await r.json()) as { id: string };
    const list = await t.app.request('/api/v1/send', { headers: { authorization: `Bearer ${pat.token}` } });
    expect(((await list.json()) as { sends: { id: string }[] }).sends.map((s) => s.id)).toEqual([id]);
    const [audit] = (await t.db.select().from(auditEvents)).filter((e) => e.action === 'send.create');
    expect(audit).toMatchObject({ actorType: 'token', actorId: pat.id });
    // the operator is disabled: the token stops working at all (SEC-01: a PAT lives only as long as its creator)
    await t.db.update(users).set({ disabledAt: t.clock.now }).where(eq(users.id, t.operator));
    expect((await post(pat.token)).status).toBe(401);
  });

  it('the public endpoints are rate-limited per client', async () => {
    const t = await world();
    const codes = [];
    for (let i = 0; i < 31; i++) codes.push((await t.anon('GET', '/api/v1/s/00000000-0000-7000-8000-000000000000/meta')).status);
    expect(codes.slice(0, 30).every((c) => c === 200)).toBe(true);
    expect(codes[30]).toBe(429);
    t.clock.now = new Date(t.clock.now.getTime() + 61_000);
    expect((await t.anon('GET', '/api/v1/s/00000000-0000-7000-8000-000000000000/meta')).status).toBe(200);
  });

  it('the ciphertext never appears in a JSON response, a log line or the audit log', async () => {
    const t = await world();
    const { id } = (await t.op('POST', '/api/v1/send?views=2', CIPHER)).json;
    await t.op('GET', '/api/v1/send');
    await t.anon('GET', `/api/v1/s/${id}/meta`);
    await t.anon('POST', `/api/v1/s/${id}/open`);
    await t.op('DELETE', `/api/v1/send/${id}`);
    await t.anon('POST', `/api/v1/s/${id}/open`);
    // an internal error while storing must not log the body either
    const broken = t.sendBlobs.put.bind(t.sendBlobs);
    t.sendBlobs.put = async () => {
      throw new Error('disk full');
    };
    expect((await t.op('POST', '/api/v1/send', CIPHER)).status).toBe(500);
    t.sendBlobs.put = broken;
    const everything = [...t.responses, ...t.logs, JSON.stringify(await t.db.select().from(auditEvents)), JSON.stringify(await t.db.select().from(sends))].join('\n');
    expect(everything).not.toContain('CIPHERTEXT-SENTINEL');
    expect(t.logs.join('\n')).toMatch(/disk full/);
  });
});
