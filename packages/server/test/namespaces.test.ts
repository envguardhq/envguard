import { eq } from 'drizzle-orm';
import sodium from 'libsodium-wrappers';
import { beforeAll, describe, expect, it } from 'vitest';
import { grantRows, grantsWithSlugs } from '../src/access.js';
import { assertBareNameFree, resolveProject, type FoundProject } from '../src/admin.js';
import { customers, projects, roleGrants, users } from '../src/db/schema.js';
import type { ServerExtension } from '../src/edition.js';
import { advisoryLocksIn, manifestJson, setup } from './helpers.js';
import { admin, browser, code } from './session.js';

const KEY = 'a'.repeat(64);

describe('unique slug per client', () => {
  async function world() {
    const t = await setup();
    const org = await t.org('A');
    const client = async (slug: string) => {
      const [c] = await t.db.insert(customers).values({ organizationId: org, slug, name: slug }).returning({ id: customers.id });
      return (c as { id: string }).id;
    };
    const acme = await client('acme');
    const globex = await client('globex');
    const add = (slug: string, customerId: string | null) =>
      t.db.insert(projects).values({ organizationId: org, slug, name: slug, fingerprintKey: KEY, customerId });
    return { acme, globex, add };
  }

  it('the same slug is allowed under two clients', async () => {
    const w = await world();
    await w.add('x', w.acme);
    await w.add('x', w.globex);
  });

  it('a second slug under the same client is rejected', async () => {
    const w = await world();
    await w.add('x', w.acme);
    await expect(w.add('x', w.acme)).rejects.toThrow();
  });

  it('two projects without a client cannot share a slug', async () => {
    const w = await world();
    await w.add('x', null);
    await expect(w.add('x', null)).rejects.toThrow();
  });
});

describe('a project is found by client/project', () => {
  beforeAll(async () => {
    await sodium.ready;
  });

  /** acme/shop, globex/web, blog without a client; a PAT with manifest:read and a deploy token on acme/shop. */
  async function world() {
    const ext: ServerExtension = { edition: () => ({ edition: 'enterprise', license: { state: 'valid' } }) };
    const t = await setup(undefined, undefined, { extension: ext });
    const org = await t.org('A');
    const client = async (slug: string) => {
      const [c] = await t.db.insert(customers).values({ organizationId: org, slug, name: slug }).returning({ id: customers.id });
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
    await add('blog', null);
    const [dev] = await t.db.insert(users).values({ organizationId: org, email: 'dev@example.com', name: 'Dev', role: 'maintainer', passwordHash: 'x' }).returning({ id: users.id });
    const pat = (await t.token({ organizationId: org, type: 'pat', scopes: ['manifest:read'], createdByUserId: dev!.id })).token;
    const deploy = (await t.token({ organizationId: org, projectId: shop, scopes: ['manifest:read'] })).token;
    const get = async (p: string, token: string) => {
      const res = await t.app.request(`/api/v1/projects/${p}/manifests`, { headers: { authorization: `Bearer ${token}` } });
      const text = await res.text();
      return { status: res.status, text, json: JSON.parse(text) as any, ref: res.headers.get('envguard-project') };
    };
    return { ...t, org, acme, globex, add, pat, deploy, get };
  }

  it('the full name, a bare alias and a project without a client – with the canonical name in EnvGuard-Project', async () => {
    const w = await world();
    for (const [p, ref] of [['acme%2Fshop', 'acme/shop'], ['shop', 'acme/shop'], ['blog', 'blog'], ['globex%2Fweb', 'globex/web']]) {
      const r = await w.get(p!, w.pat);
      expect(r.status, p).toBe(200);
      expect(r.ref, p).toBe(ref);
    }
    // an error after the project was found carries it too (the CLI warns from it)
    const missing = await w.app.request('/api/v1/projects/shop/manifests/9.9.9', { headers: { authorization: `Bearer ${w.pat}` } });
    expect(missing.status).toBe(404);
    expect(missing.headers.get('envguard-project')).toBe('acme/shop');
    const via = async (ref: string) => ((await resolveProject(w.db, w.org, ref)) as FoundProject).viaAlias;
    expect([await via('shop'), await via('acme/shop'), await via('blog')]).toEqual([true, false, false]);
  });

  it('a bare name shared by two clients: 409 project_ambiguous without client names; a deploy token still gets its own', async () => {
    const w = await world();
    await w.add('shop', w.globex);
    const r = await w.get('shop', w.pat);
    expect(r.status).toBe(409);
    expect(r.json.code).toBe('project_ambiguous');
    expect(r.text).not.toContain('acme');
    expect(r.text).not.toContain('globex');
    const d = await w.get('shop', w.deploy);
    expect(d.status).toBe(200);
    expect(d.ref).toBe('acme/shop');
    expect((await w.get('globex%2Fshop', w.pat)).ref).toBe('globex/shop');
  });

  it('a project-bound token: another full name or an ambiguous name it is not bound to answer token_wrong_project', async () => {
    const w = await world();
    const other = await w.get('globex%2Fweb', w.deploy);
    expect(other.status).toBe(403);
    expect(other.json.code).toBe('token_wrong_project');
    await w.add('web', w.acme);
    const ambiguous = await w.get('web', w.deploy);
    expect(ambiguous.status).toBe(403);
    expect(ambiguous.json.code).toBe('token_wrong_project');
  });

  it('a user without a global role (role none) meets the same 403 for an ambiguous name as for a missing one', async () => {
    const w = await world();
    await w.add('shop', w.globex);
    const u = await admin(w, w.org, { role: 'none', email: 'n@example.com' });
    // viewer of acme: acme/shop is theirs, the bare name still names nothing
    const [row] = await w.db.select({ id: users.id }).from(users).where(eq(users.email, u.email));
    await w.db.insert(roleGrants).values({ organizationId: w.org, userId: row!.id, role: 'viewer', customerId: w.acme });
    const b = browser(w);
    await b.login(u.email, u.password, code(u.secret, w.clock.now));
    const ambiguous = await b.req('GET', '/api/v1/projects/shop/manifests');
    const missing = await b.req('GET', '/api/v1/projects/nope/manifests');
    expect(ambiguous.status).toBe(403);
    expect(ambiguous.status).toBe(missing.status);
    expect(ambiguous.json.code).toBe(missing.json.code);
    expect(JSON.stringify(ambiguous.json)).not.toContain('globex');
    expect((await b.req('GET', '/api/v1/projects/acme%2Fshop/manifests')).status).toBe(200);
  });

  it('a malformed name answers like an unknown project, never 500', async () => {
    const w = await world();
    for (const token of [w.pat, w.deploy]) {
      const nope = await w.get('nope', token);
      for (const p of ['acme%2F%2Fx', '%2Fx', 'acme%2F', 'Acme%2FShop', 'a%2Fb%2Fc']) {
        const r = await w.get(p, token);
        expect(r.status, p).toBe(nope.status);
        expect(r.json.code, p).toBe(nope.json.code);
      }
    }
  });

  it('assertBareNameFree refuses a bare name used by a client project', async () => {
    const w = await world();
    await expect(assertBareNameFree(w.db, w.org, 'shop')).rejects.toMatchObject({ extra: { code: 'project_name_taken_by_alias' } });
    await expect(assertBareNameFree(w.db, w.org, 'blog')).resolves.toBeUndefined();
    await expect(assertBareNameFree(w.db, w.org, 'new')).resolves.toBeUndefined();
  });
});

describe('the full name in outputs, project creation and the move', () => {
  beforeAll(async () => {
    await sodium.ready;
  });

  /** acme/shop, blog without a client, client globex without projects; a signed-in admin (with a fresh 2FA for moves). */
  async function world() {
    const ext: ServerExtension = { edition: () => ({ edition: 'enterprise', license: { state: 'valid' } }) };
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
    const blog = await add('blog', null);
    const a = await admin(t, org);
    const b = browser(t);
    await b.login(a.email, a.password, code(a.secret, t.clock.now));
    const reauth = async () => {
      t.clock.now = new Date(t.clock.now.getTime() + 31_000);
      expect((await b.req('POST', '/api/v1/auth/reauth', { code: code(a.secret, t.clock.now) })).status).toBe(200);
    };
    return { ...t, org, newOrg: t.org, acme, globex, add, shop, blog, b, reauth };
  }

  it('GET /api/v1/projects and the vault list carry ref next to the short slug', async () => {
    const w = await world();
    const list = (await w.b.req('GET', '/api/v1/projects')).json.projects as { slug: string; ref: string }[];
    expect(list.map(({ slug, ref }) => ({ slug, ref }))).toEqual(expect.arrayContaining([{ slug: 'shop', ref: 'acme/shop' }, { slug: 'blog', ref: 'blog' }]));
    const vault = (await w.b.req('GET', '/api/v1/vault')).json.projects as { slug: string; ref: string }[];
    expect(vault.map(({ slug, ref }) => ({ slug, ref }))).toEqual(expect.arrayContaining([{ slug: 'shop', ref: 'acme/shop' }, { slug: 'blog', ref: 'blog' }]));
  });

  it('POST: the same slug under another client is fine; a bare name used by a client project is refused; a taken name is project_exists', async () => {
    const w = await world();
    // only acme/shop exists: a bare shop would silently take over the alias
    expect(await w.b.req('POST', '/api/v1/projects', { slug: 'shop' })).toMatchObject({ status: 409, json: { code: 'project_name_taken_by_alias' } });
    expect(await w.b.req('POST', '/api/v1/projects', { slug: 'shop', customer: 'globex' })).toMatchObject({ status: 201, json: { slug: 'shop', ref: 'globex/shop', customer: { slug: 'globex' } } });
    expect(await w.b.req('POST', '/api/v1/projects', { slug: 'shop', customer: 'acme' })).toMatchObject({ status: 409, json: { code: 'project_exists' } });
    expect(await w.b.req('POST', '/api/v1/projects', { slug: 'blog' })).toMatchObject({ status: 409, json: { code: 'project_exists' } });
    expect(await w.b.req('POST', '/api/v1/projects', { slug: 'blog', customer: 'acme' })).toMatchObject({ status: 201, json: { ref: 'acme/blog' } });
    expect(await w.b.req('POST', '/api/v1/projects', { slug: 'new' })).toMatchObject({ status: 201, json: { slug: 'new', ref: 'new', customer: null } });
  });

  it('M4: create and move check the bare-name rule and write under the per-organization project-names lock', async () => {
    const w = await world();
    const locked = advisoryLocksIn(w.db);
    expect((await w.b.req('POST', '/api/v1/projects', { slug: 'x' })).status).toBe(201);
    expect(locked).toEqual([true]);
    expect((await w.b.req('POST', '/api/v1/projects', { slug: 'y', customer: 'acme' })).status).toBe(201);
    expect(locked).toEqual([true, true]);
    // the rule's errors still come out with their codes
    expect(await w.b.req('POST', '/api/v1/projects', { slug: 'shop' })).toMatchObject({ status: 409, json: { code: 'project_name_taken_by_alias' } });
    expect(await w.b.req('POST', '/api/v1/projects', { slug: 'y', customer: 'acme' })).toMatchObject({ status: 409, json: { code: 'project_exists' } });
    locked.length = 0;
    await w.reauth();
    expect((await w.b.req('PATCH', '/api/v1/projects/acme%2Fshop', { customer: 'globex' })).status).toBe(200);
    expect(locked).toEqual([true]);
  });

  it('move preview and PATCH: newRef, project_exists in the target client, project_name_taken_by_alias for no client', async () => {
    const w = await world();
    expect(await w.b.req('GET', '/api/v1/projects/acme%2Fshop/move-preview?customer=globex')).toMatchObject({ status: 200, json: { newRef: 'globex/shop' } });
    expect(await w.b.req('GET', '/api/v1/projects/acme%2Fshop/move-preview?customer=acme')).toMatchObject({ status: 200, json: { newRef: 'acme/shop' } });
    expect(await w.b.req('GET', '/api/v1/projects/acme%2Fshop/move-preview')).toMatchObject({ status: 200, json: { newRef: 'shop' } });
    await w.add('shop', w.globex);
    expect(await w.b.req('GET', '/api/v1/projects/acme%2Fshop/move-preview?customer=globex')).toMatchObject({ status: 409, json: { code: 'project_exists' } });
    expect(await w.b.req('GET', '/api/v1/projects/acme%2Fshop/move-preview')).toMatchObject({ status: 409, json: { code: 'project_name_taken_by_alias' } });
    await w.reauth();
    expect(await w.b.req('PATCH', '/api/v1/projects/acme%2Fshop', { customer: 'globex' })).toMatchObject({ status: 409, json: { code: 'project_exists' } });
    expect(await w.b.req('PATCH', '/api/v1/projects/acme%2Fshop', { customer: null })).toMatchObject({ status: 409, json: { code: 'project_name_taken_by_alias' } });
    expect(await w.b.req('PATCH', '/api/v1/projects/blog', { customer: null })).toMatchObject({ status: 200, json: { ref: 'blog', customer: null } });
    // a bare blog exists: acme/blog cannot become blog
    await w.add('blog', w.acme);
    expect(await w.b.req('GET', '/api/v1/projects/acme%2Fblog/move-preview')).toMatchObject({ status: 409, json: { code: 'project_exists' } });
    expect(await w.b.req('PATCH', '/api/v1/projects/acme%2Fblog', { customer: null })).toMatchObject({ status: 409, json: { code: 'project_exists' } });
    // nothing moved
    const refs = ((await w.b.req('GET', '/api/v1/projects')).json.projects as { ref: string }[]).map((p) => p.ref).sort();
    expect(refs).toEqual(['acme/blog', 'acme/shop', 'blog', 'globex/shop']);
  });

  it('a client project alone can move to no client (it does not block itself)', async () => {
    const w = await world();
    expect(await w.b.req('GET', '/api/v1/projects/acme%2Fshop/move-preview')).toMatchObject({ status: 200, json: { newRef: 'shop' } });
    await w.reauth();
    expect(await w.b.req('PATCH', '/api/v1/projects/acme%2Fshop', { customer: null })).toMatchObject({ status: 200, json: { slug: 'shop', ref: 'shop', customer: null } });
    expect(await w.b.req('PATCH', '/api/v1/projects/shop', { customer: 'globex' })).toMatchObject({ status: 200, json: { ref: 'globex/shop' } });
    // EnvGuard-Project names the project as it is after the move
    const res = await w.app.request('https://envguard.test/api/v1/projects/globex%2Fshop', {
      method: 'PATCH',
      headers: { host: 'envguard.test', cookie: w.b.cookie, 'x-csrf-token': (await w.b.req('GET', '/api/v1/auth/me')).json.csrfToken, 'content-type': 'application/json' },
      body: JSON.stringify({ customer: 'acme' }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('envguard-project')).toBe('acme/shop');
  });

  it('PATCH and move preview pick the project by its full name, never another client project with the same slug', async () => {
    const w = await world();
    const ax = await w.add('x', w.acme);
    const gx = await w.add('x', w.globex);
    expect(await w.b.req('PATCH', '/api/v1/projects/globex%2Fx', { name: 'Globex X' })).toMatchObject({ status: 200, json: { ref: 'globex/x', name: 'Globex X' } });
    const names = Object.fromEntries((await w.db.select({ id: projects.id, name: projects.name }).from(projects)).map((p) => [p.id, p.name]));
    expect([names[ax], names[gx]]).toEqual(['x', 'Globex X']);
    // a bare name shared by two clients is ambiguous here too (the caller sees every project)
    expect(await w.b.req('PATCH', '/api/v1/projects/x', { name: 'y' })).toMatchObject({ status: 409, json: { code: 'project_ambiguous' } });
    expect(await w.b.req('GET', '/api/v1/projects/x/move-preview')).toMatchObject({ status: 409, json: { code: 'project_ambiguous' } });
  });

  it('a bare name shared by two clients is 409 project_ambiguous on POST /tokens and /audit?project= too (global caller), without client names', async () => {
    const w = await world();
    await w.add('shop', w.globex);
    await w.reauth();
    for (const r of [
      await w.b.req('POST', '/api/v1/tokens', { type: 'deploy', project: 'shop', env: 'prod', scopes: ['manifest:read'] }),
      await w.b.req('GET', '/api/v1/audit?project=shop'),
    ]) {
      expect(r).toMatchObject({ status: 409, json: { code: 'project_ambiguous', error: 'Project shop exists for several clients; use <client>/shop' } });
      expect(JSON.stringify(r.json)).not.toMatch(/acme|globex/);
    }
    expect((await w.b.req('GET', '/api/v1/audit?project=nope')).json.code).toBe('project_not_found');
    expect((await w.b.req('GET', '/api/v1/audit?project=globex%2Fshop')).status).toBe(200);
  });

  it('a token created without a name is named after the short project slug, not client/project', async () => {
    const w = await world();
    await w.reauth();
    const created = await w.b.req('POST', '/api/v1/tokens', { type: 'deploy', project: 'acme/shop', env: 'prod', scopes: ['manifest:read'] });
    expect(created.status).toBe(201);
    const list = (await w.b.req('GET', '/api/v1/tokens')).json.tokens as { name: string; project: string | null }[];
    expect(list.map((t) => [t.name, t.project])).toEqual([['deploy-prod-shop', 'acme/shop']]);
  });

  it('whoami, tokens, grants and audit labels name the project by its full name', async () => {
    const w = await world();
    const deploy = (await w.token({ organizationId: w.org, projectId: w.shop, scopes: ['manifest:read'] })).token;
    const [me] = await w.db.select({ id: users.id }).from(users).where(eq(users.email, 'admin@example.com'));
    const pat = (await w.token({ organizationId: w.org, type: 'pat', scopes: ['manifest:read'], createdByUserId: me!.id })).token;
    const whoami = async (token: string) => (await w.app.request('/api/v1/whoami', { headers: { authorization: `Bearer ${token}` } })).json() as Promise<{ project: string | null }>;
    expect((await whoami(deploy)).project).toBe('acme/shop');
    expect((await whoami(pat)).project).toBeNull();
    const toks = (await w.b.req('GET', '/api/v1/tokens')).json.tokens as { type: string; project: string | null }[];
    expect(toks.map((t) => [t.type, t.project]).sort()).toEqual([['deploy', 'acme/shop'], ['pat', null]]);

    // a direct project grant (not through the client) and a client grant
    const n = await admin(w, w.org, { role: 'none', email: 'n@example.com' });
    const [nu] = await w.db.select({ id: users.id }).from(users).where(eq(users.email, n.email));
    await w.db.insert(roleGrants).values({ organizationId: w.org, userId: nu!.id, role: 'viewer', projectId: w.shop });
    await w.db.insert(roleGrants).values({ organizationId: w.org, userId: nu!.id, role: 'viewer', projectId: w.blog });
    const nb = browser(w);
    await nb.login(n.email, n.password, code(n.secret, w.clock.now));
    const grants = (await nb.req('GET', '/api/v1/auth/me')).json.grants as { project: string; customer: string | null }[];
    expect(grants.map((g) => [g.project, g.customer]).sort()).toEqual([['acme/shop', null], ['blog', null]]);
    await w.db.insert(roleGrants).values({ organizationId: w.org, userId: nu!.id, role: 'viewer', customerId: w.acme });
    const rows = await grantRows(w.db, w.org, nu!.id);
    expect(rows.map((g) => [g.project, g.customer]).sort()).toEqual([[null, 'acme'], ['acme/shop', null], ['blog', null]]);
    expect((await grantsWithSlugs(w.db, w.org, nu!.id)).map((g) => [g.project, g.customer]).sort()).toEqual([['acme/shop', null], ['acme/shop', 'acme'], ['blog', null]]);

    // audit labels: the full name; the SIEM export keeps the short slug (ee/server/test)
    await w.b.req('PATCH', '/api/v1/projects/acme%2Fshop', { name: 'Shop' });
    const events = (await w.b.req('GET', '/api/v1/audit?action=project.update')).json.events as { project: string }[];
    expect(events.map((e) => e.project)).toEqual(['acme/shop']);
    const own = (await w.b.req('GET', '/api/v1/projects/acme%2Fshop/audit')).json;
    expect(own.project).toBe('acme/shop');
    expect(own.events.map((e: { project: string }) => e.project)).toEqual(['acme/shop']);
    // the other project routes answer with the full name too
    for (const path of ['environments', 'envs', 'vault']) expect((await w.b.req('GET', `/api/v1/projects/acme%2Fshop/${path}`)).json.project, path).toBe('acme/shop');
  });

  it('a manifest is published under the full or the bare name of its :p project, never another client one', async () => {
    const w = await world();
    const token = (await w.token({ organizationId: w.org, projectId: w.shop, scopes: ['manifest:publish', 'manifest:read'] })).token;
    const publish = async (version: string, project: string) => w.call('POST', '/api/v1/projects/acme%2Fshop/manifests', token, await manifestJson(version, project));
    expect(await publish('1.0.0', 'acme/shop')).toMatchObject({ status: 201, json: { project: 'acme/shop', created: true } });
    expect(await publish('1.1.0', 'shop')).toMatchObject({ status: 201, json: { project: 'acme/shop' } });
    expect(await publish('1.1.0', 'shop')).toMatchObject({ status: 200, json: { project: 'acme/shop', created: false } });
    expect((await w.call('GET', '/api/v1/projects/acme%2Fshop/manifests', token)).json.project).toBe('acme/shop');
    const wrong = await publish('1.2.0', 'globex/shop');
    expect(wrong.status).toBe(400);
    expect(wrong.json).toMatchObject({ code: 'manifest_wrong_project' });
    expect(wrong.json.error).toContain('acme/shop');
  });

  it('refusals (403, 404, 409) do not carry EnvGuard-Project', async () => {
    const w = await world();
    await w.add('web', w.globex);
    await w.add('web', w.acme);
    const deploy = (await w.token({ organizationId: w.org, projectId: w.shop, scopes: ['manifest:read'] })).token;
    const [me] = await w.db.select({ id: users.id }).from(users).where(eq(users.email, 'admin@example.com'));
    const pat = (await w.token({ organizationId: w.org, type: 'pat', scopes: ['manifest:read'], createdByUserId: me!.id })).token;
    const get = (p: string, token: string) => w.app.request(`/api/v1/projects/${p}/manifests`, { headers: { authorization: `Bearer ${token}` } });
    for (const [p, token, status] of [['globex%2Fweb', deploy, 403], ['nope', pat, 404], ['web', pat, 409]] as const) {
      const r = await get(p, token);
      expect(r.status, p).toBe(status);
      expect(r.headers.get('envguard-project'), p).toBeNull();
    }
    // a user with role none and no grant on the project: refused after the lookup, still no header
    const n = await admin(w, w.org, { role: 'none', email: 'n@example.com' });
    const nb = browser(w);
    await nb.login(n.email, n.password, code(n.secret, w.clock.now));
    const r = await w.app.request('https://envguard.test/api/v1/projects/acme%2Fshop/manifests', { headers: { host: 'envguard.test', cookie: nb.cookie } });
    expect(r.status).toBe(403);
    expect(r.headers.get('envguard-project')).toBeNull();
  });

  it('a bare x names the project without a client even when acme/x exists', async () => {
    const w = await world();
    const bare = await w.add('x', null);
    await w.add('x', w.acme);
    expect(await resolveProject(w.db, w.org, 'x')).toMatchObject({ id: bare, ref: 'x', viaAlias: false });
  });

  it("another organization's client with the same id does not join in (organization_id is part of the key)", async () => {
    const w = await world();
    const other = await w.newOrg('B');
    await w.db.insert(customers).values({ organizationId: other, id: w.acme, slug: 'evil', name: 'evil' });
    expect(await resolveProject(w.db, w.org, 'shop')).toMatchObject({ ref: 'acme/shop', viaAlias: true });
    expect(await resolveProject(w.db, w.org, 'evil/shop')).toBeUndefined();
  });
});
