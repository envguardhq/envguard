import { eq } from 'drizzle-orm';
import sodium from 'libsodium-wrappers';
import { beforeAll, describe, expect, it } from 'vitest';
import { assertBareNameFree, resolveProject, type FoundProject } from '../src/admin.js';
import { customers, projects, roleGrants, users } from '../src/db/schema.js';
import type { ServerExtension } from '../src/edition.js';
import { setup } from './helpers.js';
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
