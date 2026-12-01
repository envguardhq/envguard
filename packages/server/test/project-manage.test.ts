import { and, eq } from 'drizzle-orm';
import sodium from 'libsodium-wrappers';
import { beforeAll, describe, expect, it } from 'vitest';
import { auditEvents, customers, projects } from '../src/db/schema.js';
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
});
