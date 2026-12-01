import { and, eq } from 'drizzle-orm';
import sodium from 'libsodium-wrappers';
import { beforeAll, describe, expect, it } from 'vitest';
import { approvalRequests, auditEvents, customers, manifests, projects, roleGrants, snapshots, tokens, users, vaultKeys, vaultValues } from '../src/db/schema.js';
import type { ServerExtension } from '../src/edition.js';
import { setup } from './helpers.js';
import { admin, browser, code } from './session.js';

const KEY = 'a'.repeat(64);

/** acme/shop, globex/web, blog without a client; a signed-in admin with TOTP (`reauth()` = a fresh 2FA). */
async function world(extra: Partial<ServerExtension> = {}) {
  const ext: ServerExtension = { edition: () => ({ edition: 'enterprise', license: { state: 'valid' } }), ...extra };
  const t = await setup(undefined, undefined, { extension: ext });
  const org = await t.org('A');
  const client = async (slug: string) => {
    const [c] = await t.db.insert(customers).values({ organizationId: org, slug, name: slug.toUpperCase() }).returning({ id: customers.id });
    return (c as { id: string }).id;
  };
  const acme = await client('acme');
  const globex = await client('globex');
  const add = async (slug: string, customerId: string | null) => {
    const [p] = await t.db.insert(projects).values({ organizationId: org, slug, name: slug, fingerprintKey: KEY, customerId }).returning({ id: projects.id });
    return (p as { id: string }).id;
  };
  const shop = await add('shop', acme);
  await add('web', globex);
  const blog = await add('blog', null);
  const a = await admin(t, org);
  const b = browser(t);
  await b.login(a.email, a.password, code(a.secret, t.clock.now));
  const reauth = async () => {
    t.clock.now = new Date(t.clock.now.getTime() + 31_000);
    expect((await b.req('POST', '/api/v1/auth/reauth', { code: code(a.secret, t.clock.now) })).status).toBe(200);
  };
  const audit = (action: string) => t.db.select().from(auditEvents).where(and(eq(auditEvents.organizationId, org), eq(auditEvents.action, action)));
  return { ...t, org, acme, globex, add, shop, blog, b, a, reauth, audit };
}

describe('rename a project', () => {
  beforeAll(async () => {
    await sodium.ready;
  });

  it('needs a fresh 2FA, answers with the new name, and the old full name is gone', async () => {
    const w = await world();
    expect(await w.b.req('PATCH', '/api/v1/projects/acme%2Fshop', { slug: 'eshop' })).toMatchObject({ status: 403, json: { code: 'reauth_required' } });
    await w.reauth();
    const res = await w.app.request('https://envguard.test/api/v1/projects/acme%2Fshop', {
      method: 'PATCH',
      headers: { host: 'envguard.test', cookie: w.b.cookie, 'x-csrf-token': (await w.b.req('GET', '/api/v1/auth/me')).json.csrfToken, 'content-type': 'application/json' },
      body: JSON.stringify({ slug: 'eshop' }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ref: 'acme/eshop', slug: 'eshop' });
    expect(res.headers.get('envguard-project')).toBe('acme/eshop');
    expect(await w.b.req('GET', '/api/v1/projects/acme%2Fshop/move-preview')).toMatchObject({ status: 404, json: { code: 'project_not_found' } });
  });

  it('a deploy token bound to the project keeps working under the new name, and the audit records the slugs', async () => {
    const w = await world();
    const deploy = (await w.token({ organizationId: w.org, projectId: w.shop, scopes: ['manifest:read'] })).token;
    await w.reauth();
    expect((await w.b.req('PATCH', '/api/v1/projects/acme%2Fshop', { slug: 'eshop' })).status).toBe(200);
    expect((await w.call('GET', '/api/v1/projects/acme%2Feshop/manifests', deploy)).status).toBe(200);
    expect(await w.audit('project.update')).toEqual(expect.arrayContaining([expect.objectContaining({ key: 'slug', fromVersion: 'shop', toVersion: 'eshop', projectId: w.shop })]));
  });

  it('the same slug needs no 2FA and writes no audit row', async () => {
    const w = await world();
    expect(await w.b.req('PATCH', '/api/v1/projects/acme%2Fshop', { slug: 'shop' })).toMatchObject({ status: 200, json: { ref: 'acme/shop' } });
    expect((await w.audit('project.update')).filter((e) => e.key === 'slug')).toEqual([]);
  });

  it('an invalid slug is 400 slug_invalid, on PATCH and on the preview', async () => {
    const w = await world();
    await w.reauth();
    expect(await w.b.req('PATCH', '/api/v1/projects/acme%2Fshop', { slug: 'Bad Slug' })).toMatchObject({ status: 400, json: { code: 'slug_invalid' } });
    expect(await w.b.req('GET', '/api/v1/projects/acme%2Fshop/move-preview?slug=Bad%20Slug')).toMatchObject({ status: 400, json: { code: 'slug_invalid' } });
  });

  it('a taken name is project_exists; a bare name used by client projects is project_name_taken_by_alias', async () => {
    const w = await world();
    await w.add('web', w.acme);
    expect(await w.b.req('GET', '/api/v1/projects/acme%2Fshop/move-preview?slug=web')).toMatchObject({ status: 409, json: { code: 'project_exists' } });
    await w.reauth();
    expect(await w.b.req('PATCH', '/api/v1/projects/acme%2Fshop', { slug: 'web' })).toMatchObject({ status: 409, json: { code: 'project_exists' } });
    // globex/web exists, blog has no client: blog cannot become web
    expect(await w.b.req('PATCH', '/api/v1/projects/blog', { slug: 'web' })).toMatchObject({ status: 409, json: { code: 'project_name_taken_by_alias' } });
    expect((await w.db.select({ slug: projects.slug }).from(projects).where(eq(projects.id, w.shop)))[0]?.slug).toBe('shop');
  });

  it('the preview names the project the old bare name will lead to (oldNameGoesTo)', async () => {
    const w = await world();
    await w.add('blog', w.acme);
    expect(await w.b.req('GET', '/api/v1/projects/blog/move-preview?slug=diary')).toMatchObject({ status: 200, json: { newRef: 'diary', oldNameGoesTo: 'acme/blog' } });
    // a plain move changes no slug, even when the bare name has an heir
    expect(await w.b.req('GET', '/api/v1/projects/blog/move-preview?customer=globex')).toMatchObject({ json: { newRef: 'globex/blog', oldNameGoesTo: null } });
    expect(await w.b.req('GET', '/api/v1/projects/blog/move-preview?customer=')).toMatchObject({ json: { oldNameGoesTo: null } });
    await w.add('blog', w.globex); // two clients: nobody inherits
    expect(await w.b.req('GET', '/api/v1/projects/blog/move-preview?slug=diary')).toMatchObject({ json: { oldNameGoesTo: null } });
    // a client project keeps its full name apart: the bare name is not its to give away
    expect(await w.b.req('GET', '/api/v1/projects/acme%2Fshop/move-preview?slug=eshop')).toMatchObject({ json: { newRef: 'acme/eshop', oldNameGoesTo: null } });
    expect(await w.b.req('GET', '/api/v1/projects/acme%2Fshop/move-preview?customer=globex')).toMatchObject({ json: { newRef: 'globex/shop', oldNameGoesTo: null } });
  });

  it('a rename-only preview reports zero counts even when the extension counts a move', async () => {
    const w = await world({ previewProjectMove: async () => ({ gain: 2, lose: 1, tokens: 3 }) });
    expect(await w.b.req('GET', '/api/v1/projects/acme%2Fshop/move-preview?slug=eshop')).toMatchObject({ status: 200, json: { gain: 0, lose: 0, tokens: 0, newRef: 'acme/eshop' } });
    expect(await w.b.req('GET', '/api/v1/projects/acme%2Fshop/move-preview?customer=globex')).toMatchObject({ json: { gain: 2, lose: 1, tokens: 3, newRef: 'globex/shop' } });
    // client and slug together: a move, so counted
    expect(await w.b.req('GET', '/api/v1/projects/acme%2Fshop/move-preview?customer=globex&slug=eshop')).toMatchObject({ json: { gain: 2, lose: 1, tokens: 3, newRef: 'globex/eshop' } });
  });

  it('after renaming the bare project, its old name is an alias of the single client project', async () => {
    const w = await world();
    await w.add('blog', w.acme);
    await w.reauth();
    expect(await w.b.req('PATCH', '/api/v1/projects/blog', { slug: 'diary' })).toMatchObject({ status: 200, json: { ref: 'diary' } });
    expect(await w.b.req('GET', '/api/v1/projects/blog/move-preview?customer=globex')).toMatchObject({ status: 200, json: { newRef: 'globex/blog' } });
    const res = await w.app.request('https://envguard.test/api/v1/projects/blog/move-preview', { headers: { host: 'envguard.test', cookie: w.b.cookie } });
    expect(res.headers.get('envguard-project')).toBe('acme/blog');
  });

  it('two renames to the same name race: one wins, the other is project_exists', async () => {
    const w = await world();
    await w.add('web', w.acme);
    await w.reauth();
    const rs = await Promise.all([w.b.req('PATCH', '/api/v1/projects/acme%2Fshop', { slug: 'x' }), w.b.req('PATCH', '/api/v1/projects/acme%2Fweb', { slug: 'x' })]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(rs.find((r) => r.status === 409)?.json.code).toBe('project_exists');
  });

  it('a rename racing a move: one wins, the other is project_changed – nothing is silently reverted', async () => {
    const w = await world();
    await w.reauth();
    const rs = await Promise.all([w.b.req('PATCH', '/api/v1/projects/acme%2Fshop', { slug: 'eshop' }), w.b.req('PATCH', '/api/v1/projects/acme%2Fshop', { customer: 'globex' })]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(rs.find((r) => r.status === 409)?.json.code).toBe('project_changed');
    const [row] = await w.db.select().from(projects).where(eq(projects.id, w.shop));
    // exactly the winner's change, and only it in the audit
    const won = rs[0]?.status === 200 ? { slug: 'eshop', customerId: w.acme } : { slug: 'shop', customerId: w.globex };
    expect(row).toMatchObject(won);
    expect((await w.audit('project.update')).map((e) => e.key)).toEqual([rs[0]?.status === 200 ? 'slug' : 'customer']);
  });

  it('a name-only edit racing a move does not move the project back', async () => {
    const w = await world();
    await w.reauth();
    const rs = await Promise.all([w.b.req('PATCH', '/api/v1/projects/acme%2Fshop', { customer: 'globex' }), w.b.req('PATCH', '/api/v1/projects/acme%2Fshop', { name: 'Shop' })]);
    const [moved, named] = rs.map((r) => r.status);
    // the move always lands; the name edit lands too when it ran first, else it is project_changed (it read the old client)
    expect(moved).toBe(200);
    expect([200, 409]).toContain(named);
    if (named === 409) expect(rs[1]?.json.code).toBe('project_changed');
    const [row] = await w.db.select().from(projects).where(eq(projects.id, w.shop));
    expect(row).toMatchObject({ customerId: w.globex, name: named === 200 ? 'Shop' : 'shop' });
  });

  it('a rename racing a delete is never a 500', async () => {
    const w = await world();
    await w.reauth();
    const rs = await Promise.all([w.b.req('PATCH', '/api/v1/projects/acme%2Fshop', { slug: 'eshop' }), w.b.req('DELETE', '/api/v1/projects/acme%2Fshop', { confirm: 'acme/shop' })]);
    // either the rename wins (the delete confirmed the old name: project_changed) or the delete does (the rename: not found)
    expect([[200, 409], [404, 204]]).toContainEqual(rs.map((r) => r.status));
    expect(rs.map((r) => r.json?.code).filter(Boolean)).toEqual([expect.stringMatching(/^project_(changed|not_found)$/)]);
  });
});

const SECRET = 's3cr3t-value';
const GONE = [manifests, snapshots, vaultValues, vaultKeys, tokens, roleGrants, approvalRequests] as const;

/** acme/shop with everything that hangs on a project: manifests, a snapshot, a vault (2 values, one in 2 versions), tokens, a grant, a pending approval. */
async function shopWorld(extra: Partial<ServerExtension> = {}) {
  const w = await world(extra);
  const org = w.org;
  const project = w.shop;
  await w.db.insert(manifests).values(['1.0.0', '1.1.0'].map((version) => ({ organizationId: org, projectId: project, version, manifest: {}, sha256: `h${version}` })));
  await w.db.insert(snapshots).values({ organizationId: org, projectId: project, env: 'prod', version: '1.0.0', items: [] });
  await w.db.insert(vaultKeys).values({ organizationId: org, projectId: project, keyVersion: 1, wrappedKey: 'k', nonce: 'n' });
  const value = (env: string, path: string, version: number) => ({ organizationId: org, projectId: project, env, path, version, ciphertext: `ct-${SECRET}`, nonce: 'n', keyVersion: 1, fingerprint: 'f' });
  await w.db.insert(vaultValues).values([value('prod', 'DB_PASS', 1), value('prod', 'DB_PASS', 2), value('prod', 'API_KEY', 1)]);
  const deploy = (await w.token({ organizationId: org, projectId: project, scopes: ['manifest:read'] })).token;
  const revoked = await w.token({ organizationId: org, projectId: project, scopes: ['manifest:read'] });
  await w.db.update(tokens).set({ revokedAt: w.clock.now }).where(eq(tokens.id, revoked.id));
  const [u] = await w.db.select({ id: users.id }).from(users).where(eq(users.organizationId, org));
  const pat = (await w.token({ type: 'pat', organizationId: org, projectId: project, scopes: ['manifest:read'], createdByUserId: (u as { id: string }).id })).token;
  await w.db.insert(roleGrants).values({ organizationId: org, userId: (u as { id: string }).id, projectId: project, role: 'maintainer' });
  await w.db.insert(approvalRequests).values({ organizationId: org, kind: 'vault.write', projectId: project, env: 'prod', target: 'DB_PASS', status: 'pending', expiresAt: new Date(w.clock.now.getTime() + 86_400_000) });
  // not counted: an expired request, a decided one, an expired token (all go with the project all the same)
  await w.db.insert(approvalRequests).values([
    { organizationId: org, kind: 'vault.write', projectId: project, env: 'prod', target: 'API_KEY', status: 'pending', expiresAt: new Date(w.clock.now.getTime() - 1000) },
    { organizationId: org, kind: 'vault.write', projectId: project, env: 'prod', target: 'API_KEY', status: 'executed', expiresAt: new Date(w.clock.now.getTime() + 86_400_000) },
  ]);
  await w.token({ organizationId: org, projectId: project, scopes: ['manifest:read'], expiresAt: new Date(w.clock.now.getTime() - 1000) });
  return { ...w, deploy, pat };
}

describe('delete a project', () => {
  beforeAll(async () => {
    await sodium.ready;
  });

  it('the preview counts what goes (never a value) and writes nothing', async () => {
    const w = await shopWorld();
    const before = (await w.db.select().from(auditEvents)).length;
    const res = await w.b.req('GET', '/api/v1/projects/acme%2Fshop/delete-preview');
    expect(res).toMatchObject({ status: 200, json: { ref: 'acme/shop', manifests: 2, snapshots: 1, vaultValues: 2, deployTokens: 1, personalTokens: 1, grants: 1, approvals: 1, oldNameGoesTo: null } });
    expect(JSON.stringify(res.json)).not.toContain(SECRET);
    expect((await w.db.select().from(auditEvents)).length).toBe(before);
  });

  it('needs the full name first, then a fresh 2FA; a typo never asks for a code', async () => {
    const w = await shopWorld();
    const url = '/api/v1/projects/acme%2Fshop';
    expect(await w.b.req('DELETE', url, { confirm: 'acme/shop' })).toMatchObject({ status: 403, json: { code: 'reauth_required' } });
    await w.reauth();
    for (const confirm of ['shop', 'acme/shop ', 'ACME/shop', 7]) expect(await w.b.req('DELETE', url, { confirm })).toMatchObject({ status: 400, json: { code: 'confirm_mismatch' } });
    expect((await w.b.req('DELETE', url, {})).status).toBe(400);
    expect((await w.b.req('DELETE', url)).status).toBe(400);
    expect(await w.db.select().from(projects).where(eq(projects.id, w.shop))).toHaveLength(1);
    // the typo is refused before the 2FA is looked at
    w.clock.now = new Date(w.clock.now.getTime() + 10 * 60_000);
    expect(await w.b.req('DELETE', url, { confirm: 'shop' })).toMatchObject({ status: 400, json: { code: 'confirm_mismatch' } });
  });

  it('deletes the project and everything on it in one go; the audit stays, with the name and no value', async () => {
    const w = await shopWorld();
    await w.db.insert(auditEvents).values({ organizationId: w.org, occurredAt: w.clock.now, actorType: 'user', action: 'snapshot', projectId: w.shop });
    const manifestsWith = async (token: string) => (await w.call('GET', '/api/v1/projects/acme%2Fshop/manifests', token)).status;
    expect([await manifestsWith(w.deploy), await manifestsWith(w.pat)]).toEqual([200, 200]);
    await w.reauth();
    expect((await w.b.req('DELETE', '/api/v1/projects/acme%2Fshop', { confirm: 'acme/shop' })).status).toBe(204);
    for (const t of GONE) expect(await w.db.select().from(t).where(eq(t.projectId, w.shop))).toEqual([]);
    expect(await w.db.select().from(projects).where(eq(projects.id, w.shop))).toEqual([]);
    expect([await manifestsWith(w.deploy), await manifestsWith(w.pat)]).toEqual([401, 401]);
    expect(await w.db.select().from(auditEvents).where(eq(auditEvents.projectId, w.shop))).toEqual(
      expect.arrayContaining([expect.objectContaining({ action: 'snapshot' }), expect.objectContaining({ action: 'project.delete', key: 'acme/shop', customerId: w.acme, actorType: 'user' })]),
    );
    expect(JSON.stringify(await w.db.select().from(auditEvents))).not.toContain(SECRET);
    expect(await w.b.req('GET', '/api/v1/projects/acme%2Fshop/delete-preview')).toMatchObject({ status: 404, json: { code: 'project_not_found' } });
  });

  it('a double-click (two DELETEs with one fresh 2FA) deletes once: 204, then 404, one audit row', async () => {
    const w = await shopWorld();
    await w.reauth();
    const rs = await Promise.all([1, 2].map(() => w.b.req('DELETE', '/api/v1/projects/acme%2Fshop', { confirm: 'acme/shop' })));
    expect(rs.map((r) => r.status).sort()).toEqual([204, 404]);
    expect(rs.find((r) => r.status === 404)?.json.code).toBe('project_not_found');
    expect(await w.audit('project.delete')).toHaveLength(1);
  });

  it('a bare project is audited without a client; only the other projects stay', async () => {
    const w = await world();
    await w.reauth();
    expect((await w.b.req('DELETE', '/api/v1/projects/blog', { confirm: 'blog' })).status).toBe(204);
    expect(await w.audit('project.delete')).toEqual([expect.objectContaining({ key: 'blog', customerId: null, projectId: w.blog })]);
    expect(await w.db.select().from(projects).where(eq(projects.id, w.shop))).toHaveLength(1);
  });

  it('a project found only through the bare-name alias is not deleted by the bare name', async () => {
    const w = await world();
    const diary = await w.add('diary', w.acme);
    await w.reauth();
    expect(await w.b.req('DELETE', '/api/v1/projects/diary', { confirm: 'diary' })).toMatchObject({ status: 400, json: { code: 'confirm_mismatch' } });
    expect(await w.db.select().from(projects).where(eq(projects.id, diary))).toHaveLength(1);
    expect((await w.b.req('DELETE', '/api/v1/projects/diary', { confirm: 'acme/diary' })).status).toBe(204);
  });

  it('a viewer with a maintainer grant on the project may neither preview nor delete', async () => {
    const w = await world();
    const v = await admin(w, w.org, { role: 'viewer', email: 'v@example.com' });
    const [row] = await w.db.select({ id: users.id }).from(users).where(eq(users.email, v.email));
    await w.db.insert(roleGrants).values({ organizationId: w.org, userId: (row as { id: string }).id, projectId: w.shop, role: 'maintainer' });
    const b = browser(w);
    await b.login(v.email, v.password, code(v.secret, w.clock.now));
    expect(await b.req('GET', '/api/v1/projects/acme%2Fshop/delete-preview')).toMatchObject({ status: 403, json: { code: 'forbidden_permission' } });
    expect(await b.req('DELETE', '/api/v1/projects/acme%2Fshop', { confirm: 'acme/shop' })).toMatchObject({ status: 403, json: { code: 'forbidden_permission' } });
  });

  it('the preview names the project the old bare name will lead to', async () => {
    const w = await world();
    await w.add('blog', w.acme);
    expect(await w.b.req('GET', '/api/v1/projects/blog/delete-preview')).toMatchObject({ status: 200, json: { ref: 'blog', oldNameGoesTo: 'acme/blog' } });
    expect(await w.b.req('GET', '/api/v1/projects/acme%2Fshop/delete-preview')).toMatchObject({ json: { oldNameGoesTo: null } });
  });
});
