/**
 * Adversarial tests for client/project names (`acme/shop`): cross-client access through every encoding of the name,
 * existence oracles, alias take-over sequences, writes against the wrong project, secret leaks and injection.
 * Every test asserts the SECURE behaviour; `it.fails` + `// FINDING:` marks a known gap (the suite stays green, the
 * test starts failing – i.e. "passing" – the day the gap is fixed, and must then become a plain `it`).
 */
import { eq, sql } from 'drizzle-orm';
import sodium from 'libsodium-wrappers';
import { beforeAll, describe, expect, it } from 'vitest';
import { findCustomer, resolveProject } from '../src/admin.js';
import { auditEvents, customers, projects, roleGrants, users } from '../src/db/schema.js';
import type { ServerExtension } from '../src/edition.js';
import { manifestJson, setup } from './helpers.js';
import { admin, browser, code } from './session.js';

const KEY = 'a'.repeat(64);
const ACME_SECRET = 'acme_vault_sentinel_7f3a91';
const GLOBEX_SECRET = 'globex_vault_sentinel_c41d08';
const ENTERPRISE: ServerExtension = { edition: () => ({ edition: 'enterprise', license: { state: 'valid' } }) };

beforeAll(async () => {
  await sodium.ready;
});

type Probe = { status: number; text: string; headers: string };
const snap = async (res: Response): Promise<Probe> => ({
  status: res.status,
  text: await res.text(),
  headers: JSON.stringify([...res.headers].sort()),
});

/**
 * Every way of spelling `<client>/<slug>` in the :p segment we could think of. Each one is sent for an existing foreign
 * project and for a missing twin with the SAME mangling – the answers must be byte-identical (no existence oracle) and
 * never a success. Comparing pairs (not against one `nope`) keeps URL-parser rewrites from looking like findings.
 */
const MANGLINGS: [string, (c: string, s: string) => string][] = [
  ['canonical %2F', (c, s) => `${c}%2F${s}`],
  ['lowercase %2f', (c, s) => `${c}%2f${s}`],
  ['raw slash (two segments)', (c, s) => `${c}/${s}`],
  ['double-encoded %252F', (c, s) => `${c}%252F${s}`],
  ['double slash', (c, s) => `${c}%2F%2F${s}`],
  ['dot segment', (c, s) => `${c}%2F.%2F${s}`],
  ['leading ./', (c, s) => `.%2F${c}%2F${s}`],
  ['dot-dot inside', (c, s) => `${c}%2F..%2F${c}%2F${s}`],
  ['..%2F prefix', (c, s) => `..%2F${c}%2F${s}`],
  ['%2e%2e inside', (c, s) => `${c}%2F%2e%2e%2F${s}`],
  ['trailing %2F', (c, s) => `${c}%2F${s}%2F`],
  ['trailing dot', (c, s) => `${c}%2F${s}.`],
  ['uppercase client', (c, s) => `${c.toUpperCase()}%2F${s}`],
  ['uppercase slug', (c, s) => `${c}%2F${s.toUpperCase()}`],
  ['fullwidth solidus U+FF0F', (c, s) => `${c}%EF%BC%8F${s}`],
  ['division slash U+2215', (c, s) => `${c}%E2%88%95${s}`],
  ['fraction slash U+2044', (c, s) => `${c}%E2%81%84${s}`],
  ['overlong UTF-8 slash', (c, s) => `${c}%C0%AF${s}`],
  ['backslash', (c, s) => `${c}%5C${s}`],
  ['zero-width space', (c, s) => `${c}%2F%E2%80%8B${s}`],
  ['trailing %20', (c, s) => `${c}%2F${s}%20`],
  ['leading %20', (c, s) => `%20${c}%2F${s}`],
  ['tab', (c, s) => `${c}%2F${s}%09`],
  ['NUL', (c, s) => `${c}%2F${s}%00`],
  ['CRLF header attempt', (c, s) => `${c}%2F${s}%0D%0AX-Injected:%201`],
  ['encoded ?', (c, s) => `${c}%2F${s}%3Fx`],
  ['encoded #', (c, s) => `${c}%2F${s}%23x`],
  ['%u2215 (IIS style)', (c, s) => `${c}%u2215${s}`],
  ['broken escape', (c, s) => `${c}%2F${s}%E0%A4%A`],
  ['very long slug', (c, s) => `${c}%2F${s}${'a'.repeat(5000)}`],
  ['very long client', (c, s) => `${c}${'a'.repeat(5000)}%2F${s}`],
];

/**
 * acme/shop, globex/shop, globex/web, blog (no client); vault values at the same env + path in both shops; a deploy
 * token on acme/shop (prod); an env-bound PAT with vault:read; a role-none user with an operator grant on client acme.
 */
async function world() {
  const t = await setup(undefined, undefined, { extension: ENTERPRISE });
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
  const acmeShop = await add('shop', acme);
  const globexShop = await add('shop', globex);
  await add('web', globex);
  await add('blog', null);

  // admin: vault set-up and the two sentinel values
  const a = await admin(t, org);
  const b = browser(t);
  await b.login(a.email, a.password, code(a.secret, t.clock.now));
  const reauth = async (br = b, secret = a.secret) => {
    t.clock.now = new Date(t.clock.now.getTime() + 31_000);
    expect((await br.req('POST', '/api/v1/auth/reauth', { code: code(secret, t.clock.now) })).status).toBe(200);
  };
  await reauth();
  const s = await b.req('POST', '/api/v1/vault/setup/start');
  const groups = (s.json.bundle as string).split('-').slice(1);
  const answers = Object.fromEntries((s.json.ask as number[]).map((i) => [String(i), groups[i - 1]]));
  expect((await b.req('POST', '/api/v1/vault/setup/confirm', { setupId: s.json.setupId, answers })).status).toBe(200);
  await reauth();
  for (const [ref, value] of [['acme%2Fshop', ACME_SECRET], ['globex%2Fshop', GLOBEX_SECRET]] as const) {
    expect((await b.req('POST', `/api/v1/projects/${ref}/vault/enable`)).status, ref).toBe(200);
    expect((await b.req('PUT', `/api/v1/projects/${ref}/vault/value`, { env: 'prod', path: 'db/password', value, force: true })).status, ref).toBe(200);
  }
  expect((await t.call('POST', '/api/v1/projects/globex%2Fshop/manifests', undefined, undefined)).status).toBe(401); // sanity: no token, no access

  const [dev] = await t.db.insert(users).values({ organizationId: org, email: 'dev@example.com', name: 'Dev', role: 'maintainer', passwordHash: 'x' }).returning({ id: users.id });
  const deploy = (await t.token({ organizationId: org, projectId: acmeShop, env: 'prod', scopes: ['manifest:read', 'manifest:publish', 'env:read', 'env:report', 'audit:read', 'vault:read'] })).token;
  const patVault = (await t.token({ organizationId: org, type: 'pat', env: 'prod', scopes: ['manifest:read', 'vault:read'], createdByUserId: dev!.id })).token;

  // role none + operator grant on client acme (reads vault values only with a token, but sees vault metadata)
  const n = await admin(t, org, { role: 'none', email: 'n@example.com' });
  const [nu] = await t.db.select({ id: users.id }).from(users).where(eq(users.email, n.email));
  await t.db.insert(roleGrants).values({ organizationId: org, userId: nu!.id, role: 'maintainer', customerId: acme });
  const nb = browser(t);
  await nb.login(n.email, n.password, code(n.secret, t.clock.now));

  const req = async (method: string, path: string, token?: string, body?: unknown) =>
    snap(
      await t.app.request(path, {
        method,
        headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    );
  /** The role-none user's browser, raw (headers kept). */
  const csrf = (await nb.req('GET', '/api/v1/auth/me')).json.csrfToken as string;
  const nreq = async (method: string, path: string, body?: unknown) =>
    snap(
      await t.app.request(`https://envguard.test${path}`, {
        method,
        headers: { host: 'envguard.test', cookie: nb.cookie, ...(method !== 'GET' ? { 'x-csrf-token': csrf } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    );
  return { ...t, org, acme, globex, add, acmeShop, globexShop, b, reauth, deploy, patVault, n, nb, nreq, req };
}

/** Project routes a deploy token could call (method, path after :p, body). */
const TOKEN_ROUTES: [string, string, unknown?][] = [
  ['GET', '/manifests'],
  ['GET', '/manifests/1.0.0'],
  ['GET', '/diff?from=1.0.0&to=1.0.0'],
  ['GET', '/envs'],
  ['GET', '/envs/prod/snapshots/latest'],
  ['GET', '/fingerprint-key?env=prod'],
  ['GET', '/vault/values?env=prod&path=db/password'],
  ['GET', '/vault/exists?env=prod&path=db/password'],
  ['GET', '/audit'],
  ['POST', '/reveals', { envs: ['prod'], keys: ['DB_PASSWORD'] }],
  ['POST', '/envs/prod/snapshots', { version: '1.0.0', items: [] }],
];

// ~1300 requests per test: generous timeout so a loaded machine does not turn it into a false failure
describe('cross-client access through any spelling of the name', { timeout: 30_000 }, () => {
  it('a deploy token of acme/shop: every spelling of globex/shop answers exactly like a missing globex project, never 2xx, no secret', async () => {
    const w = await world();
    // sanity: its own project works under the full and the bare name
    expect((await w.req('GET', '/api/v1/projects/acme%2Fshop/vault/values?env=prod&path=db/password', w.deploy)).text).toContain(ACME_SECRET);
    expect((await w.req('GET', '/api/v1/projects/shop/vault/values?env=prod&path=db/password', w.deploy)).text).toContain(ACME_SECRET);
    const seen: string[] = [];
    for (const [label, m] of MANGLINGS) {
      for (const [method, rest, body] of TOKEN_ROUTES) {
        const foreign = await w.req(method, `/api/v1/projects/${m('globex', 'shop')}${rest}`, w.deploy, body);
        const missing = await w.req(method, `/api/v1/projects/${m('globex', 'nope')}${rest}`, w.deploy, body);
        const at = `${label} ${method} ${rest}`;
        expect(foreign.status, at).toBeGreaterThanOrEqual(400);
        expect(foreign, at).toEqual(missing);
        expect(foreign.headers, at).not.toContain('envguard-project');
        seen.push(foreign.text, foreign.headers);
      }
    }
    // the foreign client's project as a full name, the foreign-only bare alias, an unknown client
    for (const p of ['globex%2Fweb', 'web', 'initech%2Fshop']) {
      const r = await w.req('GET', `/api/v1/projects/${p}/vault/values?env=prod&path=db/password`, w.deploy);
      expect(r.status, p).toBe(403);
      seen.push(r.text, r.headers);
    }
    expect(seen.join('\n')).not.toContain(GLOBEX_SECRET);
    expect(seen.join('\n')).not.toContain('globex');
    expect(seen.join('\n')).not.toContain('X-Injected');
  });

  it('a role-none user with a grant on client acme: every spelling of globex/shop answers exactly like a missing globex project', async () => {
    const w = await world();
    expect((await w.nreq('GET', '/api/v1/projects/acme%2Fshop/vault')).status).toBe(200);
    const routes: [string, string, unknown?][] = [
      ['GET', '/manifests'],
      ['GET', '/vault'],
      ['GET', '/vault/versions?env=prod&path=db/password'],
      ['GET', '/environments'],
      ['GET', '/envs'],
      ['GET', '/audit'],
      ['PUT', '/vault/value', { env: 'prod', path: 'db/password', value: 'attacker', force: true }],
      ['POST', '/vault/reveal', { env: 'prod', path: 'db/password' }],
      ['POST', '/vault/rollback', { env: 'prod', path: 'db/password', version: 1 }],
      ['POST', '/manifests', {}],
    ];
    const seen: string[] = [];
    for (const [label, m] of MANGLINGS) {
      for (const [method, rest, body] of routes) {
        const foreign = await w.nreq(method, `/api/v1/projects/${m('globex', 'shop')}${rest}`, body);
        const missing = await w.nreq(method, `/api/v1/projects/${m('globex', 'nope')}${rest}`, body);
        const at = `${label} ${method} ${rest}`;
        expect(foreign.status, at).toBeGreaterThanOrEqual(400);
        expect(foreign, at).toEqual(missing);
        seen.push(foreign.text, foreign.headers);
      }
    }
    // a bare name whose only project belongs to globex (the alias would resolve to it) = an unknown bare name
    for (const [method, rest, body] of routes) {
      const alias = await w.nreq(method, `/api/v1/projects/web${rest}`, body);
      const missing = await w.nreq(method, `/api/v1/projects/nope${rest}`, body);
      expect(alias, `${method} ${rest}`).toEqual(missing);
    }
    expect(seen.join('\n')).not.toContain(GLOBEX_SECRET);
    expect(seen.join('\n')).not.toContain('globex');
    // nothing was written to globex/shop
    const versions = await w.b.req('GET', '/api/v1/projects/globex%2Fshop/vault/versions?env=prod&path=db/password');
    expect(versions.json.versions).toHaveLength(1);
  });

  it('lists and profile of the acme-only user never mention globex', async () => {
    const w = await world();
    for (const path of ['/api/v1/customers', '/api/v1/projects', '/api/v1/vault', '/api/v1/tokens', '/api/v1/auth/me', '/api/v1/audit']) {
      const r = await w.nreq('GET', path);
      expect(r.text, path).not.toContain('globex');
      expect(r.text, path).not.toContain('GLOBEX');
    }
  });
});

describe('vault values reach only the bound project', () => {
  it('the deploy token gets its own value through the full and the bare name (ambiguous for others), never the other client value', async () => {
    const w = await world();
    for (const p of ['acme%2Fshop', 'shop']) {
      const r = await w.req('GET', `/api/v1/projects/${p}/vault/values?env=prod&path=db/password`, w.deploy);
      expect(r.status, p).toBe(200);
      expect(JSON.parse(r.text).values['db/password'], p).toBe(ACME_SECRET);
      expect(r.headers, p).toContain('acme/shop');
    }
  });

  it('an env-bound PAT asking by the bare name of two clients gets 409 project_ambiguous, no value and no client name', async () => {
    const w = await world();
    const r = await w.req('GET', '/api/v1/projects/shop/vault/values?env=prod&path=db/password', w.patVault);
    expect(r.status).toBe(409);
    expect(JSON.parse(r.text).code).toBe('project_ambiguous');
    for (const s of [ACME_SECRET, GLOBEX_SECRET, 'acme', 'globex']) expect(r.text + r.headers).not.toContain(s);
  });

  it('no secret value and no token string in logs or audit rows after all the attacks', async () => {
    const w = await world();
    for (const [, m] of MANGLINGS) for (const tok of [w.deploy, w.patVault]) await w.req('GET', `/api/v1/projects/${m('globex', 'shop')}/vault/values?env=prod&path=db/password`, tok);
    await w.req('GET', '/api/v1/projects/shop/vault/values?env=prod&path=db/password', w.deploy);
    const audit = JSON.stringify(await w.db.select().from(auditEvents));
    const logs = w.logs.join('\n');
    for (const s of [ACME_SECRET, GLOBEX_SECRET, w.deploy, w.patVault, w.deploy.slice(4), w.patVault.slice(4)]) {
      expect(audit).not.toContain(s);
      expect(logs).not.toContain(s);
    }
  });
});

describe('existence oracles', () => {
  /** acme/x only; a role-none user with a maintainer grant on acme (tokens:manage there). */
  async function small() {
    const t = await setup(undefined, undefined, { extension: ENTERPRISE });
    const org = await t.org('A');
    const [acme] = await t.db.insert(customers).values({ organizationId: org, slug: 'acme', name: 'ACME' }).returning({ id: customers.id });
    const [globex] = await t.db.insert(customers).values({ organizationId: org, slug: 'globex', name: 'GLOBEX' }).returning({ id: customers.id });
    await t.db.insert(projects).values({ organizationId: org, slug: 'x', name: 'x', fingerprintKey: KEY, customerId: acme!.id });
    const n = await admin(t, org, { role: 'none', email: 'n@example.com' });
    const [nu] = await t.db.select({ id: users.id }).from(users).where(eq(users.email, n.email));
    await t.db.insert(roleGrants).values({ organizationId: org, userId: nu!.id, role: 'maintainer', customerId: acme!.id });
    const nb = browser(t);
    await nb.login(n.email, n.password, code(n.secret, t.clock.now));
    const otherClientGetsX = () => t.db.insert(projects).values({ organizationId: org, slug: 'x', name: 'x', fingerprintKey: KEY, customerId: globex!.id });
    const reauth = async () => {
      t.clock.now = new Date(t.clock.now.getTime() + 31_000);
      expect((await nb.req('POST', '/api/v1/auth/reauth', { code: code(n.secret, t.clock.now) })).status).toBe(200);
    };
    return { ...t, nb, otherClientGetsX, reauth };
  }

  // NS-1 (fixed): a grantee of client acme must not learn that ANOTHER client (one they cannot see) has a project with
  // the same slug as one of theirs. A grant-only caller gets no bare-name alias, so the answer is the same before and
  // after globex/x exists. The spec's anti-goal is "the error must not name projects or clients the user cannot see".
  it('a grantee of acme cannot tell, by the bare name of its own project, whether another client has the same slug', async () => {
    const w = await small();
    const before = await w.nb.req('GET', '/api/v1/projects/x/manifests');
    await w.otherClientGetsX();
    const after = await w.nb.req('GET', '/api/v1/projects/x/manifests');
    expect(after.status).toBe(before.status);
  });

  // NS-1 (fixed) via POST /api/v1/tokens: the same oracle through deploy-token creation by a grantee.
  it('a grantee of acme cannot tell, through deploy-token creation by bare name, whether another client has the same slug', async () => {
    const w = await small();
    await w.reauth();
    const before = await w.nb.req('POST', '/api/v1/tokens', { type: 'deploy', project: 'x', env: 'prod', scopes: ['manifest:read'] });
    await w.otherClientGetsX();
    const after = await w.nb.req('POST', '/api/v1/tokens', { type: 'deploy', project: 'x', env: 'prod', scopes: ['manifest:read'] });
    expect(after.status).toBe(before.status);
  });

  it('a grantee of acme probing globex/<slug> or a bare foreign-only slug: same answer for existing and missing (control)', async () => {
    const w = await small();
    const missing = await w.nb.req('GET', '/api/v1/projects/globex%2Fx/manifests');
    await w.otherClientGetsX();
    const existing = await w.nb.req('GET', '/api/v1/projects/globex%2Fx/manifests');
    expect(existing).toEqual(missing);
  });
});

describe('alias take-over: a bare name never silently switches to another project', () => {
  /** A seeded PRNG (mulberry32) – the sequences are reproducible from the seed in the failure message. */
  const rng = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let r = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };

  for (const seed of [1, 2, 3, 4]) {
    it(`random create/move sequence (seed ${seed}): bare x resolves to at most one project over time, also through HTTP`, async () => {
      const t = await setup(undefined, undefined, { extension: ENTERPRISE });
      const org = await t.org('A');
      for (const slug of ['acme', 'globex', 'initech']) await t.db.insert(customers).values({ organizationId: org, slug, name: slug });
      const a = await admin(t, org);
      const b = browser(t);
      await b.login(a.email, a.password, code(a.secret, t.clock.now));
      t.clock.now = new Date(t.clock.now.getTime() + 31_000);
      expect((await b.req('POST', '/api/v1/auth/reauth', { code: code(a.secret, t.clock.now) })).status).toBe(200);
      const [me] = await t.db.select({ id: users.id }).from(users).where(eq(users.email, a.email));
      const pat = (await t.token({ organizationId: org, type: 'pat', scopes: ['manifest:read'], createdByUserId: me!.id })).token;
      const next = rng(seed);
      const pick = <T>(xs: T[]) => xs[Math.floor(next() * xs.length)] as T;
      const targets = ['acme', 'globex', 'initech', null];
      let first: string | undefined; // the first project bare x ever named
      const log: string[] = [];
      for (let i = 0; i < 30; i++) {
        const xs = await t.db.select({ id: projects.id, customerId: projects.customerId }).from(projects).where(eq(projects.slug, 'x'));
        const refs = await Promise.all(xs.map(async (p) => (p.customerId ? `${(await t.db.select({ slug: customers.slug }).from(customers).where(eq(customers.id, p.customerId)))[0]!.slug}/x` : 'x')));
        if (!refs.length || next() < 0.4) {
          const to = pick(targets);
          const r = await b.req('POST', '/api/v1/projects', to ? { slug: 'x', customer: to } : { slug: 'x' });
          log.push(`create ${to ?? '-'}/x → ${r.status}`);
        } else {
          const from = pick(refs);
          const to = pick(targets);
          const r = await b.req('PATCH', `/api/v1/projects/${encodeURIComponent(from)}`, { customer: to });
          log.push(`move ${from} → ${to ?? '-'} → ${r.status}`);
        }
        const found = await resolveProject(t.db, org, 'x');
        const res = await t.app.request('/api/v1/projects/x/manifests', { headers: { authorization: `Bearer ${pat}` } });
        const id = found && found !== 'ambiguous' ? found.id : undefined;
        // HTTP agrees with the resolver
        if (id) expect(res.status, log.join('\n')).toBe(200);
        else expect([404, 409], log.join('\n')).toContain(res.status);
        if (id && first === undefined) first = id;
        if (id) expect(id, `seed ${seed}:\n${log.join('\n')}`).toBe(first);
      }
    });
  }

  it('the named take-over sequences are refused (bare x after acme/x; acme/x → none next to globex/x; create bare x then acme/x then move bare away)', async () => {
    const t = await setup(undefined, undefined, { extension: ENTERPRISE });
    const org = await t.org('A');
    for (const slug of ['acme', 'globex']) await t.db.insert(customers).values({ organizationId: org, slug, name: slug });
    const a = await admin(t, org);
    const b = browser(t);
    await b.login(a.email, a.password, code(a.secret, t.clock.now));
    t.clock.now = new Date(t.clock.now.getTime() + 31_000);
    expect((await b.req('POST', '/api/v1/auth/reauth', { code: code(a.secret, t.clock.now) })).status).toBe(200);
    // bare first, then a client one: the bare name keeps naming the bare project
    expect((await b.req('POST', '/api/v1/projects', { slug: 'x' })).status).toBe(201);
    const bare = (await resolveProject(t.db, org, 'x')) as { id: string };
    expect((await b.req('POST', '/api/v1/projects', { slug: 'x', customer: 'acme' })).status).toBe(201);
    expect(await resolveProject(t.db, org, 'x')).toMatchObject({ id: bare.id, viaAlias: false });
    // moving the bare project into a client makes the bare name ambiguous – an error, never acme/x
    expect((await b.req('PATCH', '/api/v1/projects/x', { customer: 'globex' })).status).toBe(200);
    expect(await resolveProject(t.db, org, 'x')).toBe('ambiguous');
    // and neither can come back to no client
    expect((await b.req('PATCH', '/api/v1/projects/acme%2Fx', { customer: null })).json.code).toBe('project_name_taken_by_alias');
    expect((await b.req('PATCH', '/api/v1/projects/globex%2Fx', { customer: null })).json.code).toBe('project_name_taken_by_alias');
    expect((await b.req('POST', '/api/v1/projects', { slug: 'x' })).json.code).toBe('project_name_taken_by_alias');
  });
});

describe('writes against the wrong same-slug project', () => {
  it('an admin writing by an ambiguous bare name gets 409 and nothing is written to either client', async () => {
    const w = await world();
    await w.reauth();
    const r = await w.b.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'prod', path: 'db/password', value: 'by-bare-name', force: true });
    expect(r.status).toBe(409);
    for (const p of ['acme%2Fshop', 'globex%2Fshop']) expect((await w.b.req('GET', `/api/v1/projects/${p}/vault/versions?env=prod&path=db/password`)).json.versions, p).toHaveLength(1);
  });

  it('manifest publish on acme/shop refuses any spelling of another client name in manifest.project', async () => {
    const w = await world();
    let v = 0;
    for (const project of ['globex/shop', 'GLOBEX/shop', 'globex%2Fshop', 'globex//shop', ' acme/shop', 'acme/shop ', 'acme/./shop', 'web', 'globex/web']) {
      const r = await w.req('POST', '/api/v1/projects/acme%2Fshop/manifests', w.deploy, JSON.parse(await manifestJson(`1.0.${v++}`, project)));
      expect(r.status, project).toBe(400);
      expect(JSON.parse(r.text).code, project).toBe('manifest_wrong_project');
    }
    expect((await w.req('GET', '/api/v1/projects/globex%2Fshop/manifests', w.patVault)).text).toContain('"versions":[]');
  });

  it('a grantee of acme cannot create a deploy token for globex/shop or by the bare name that only globex uses', async () => {
    const w = await world();
    await w.reauth(w.nb, w.n.secret);
    const answers = [];
    for (const project of ['globex/shop', 'web', 'globex/nope', 'nope']) {
      const r = await w.nreq('POST', '/api/v1/tokens', { type: 'deploy', project, env: 'prod', scopes: ['manifest:read'] });
      answers.push(r);
      expect(r.status, project).toBe(403);
    }
    // foreign and missing alike
    expect(answers[0]).toEqual(answers[2]);
    expect(answers[1]).toEqual(answers[3]);
  });
});

describe('injection through names', () => {
  it('the database refuses a client or project slug that could break the full name or a header (CR/LF, /, NUL-free junk)', async () => {
    const t = await setup();
    const org = await t.org('A');
    for (const slug of ['a\r\nX-Evil: 1', 'a/b', 'A', 'é', '', 'a b', '.a', `a${'b'.repeat(100)}`]) {
      await expect(t.db.insert(customers).values({ organizationId: org, slug, name: 'x' }), JSON.stringify(slug)).rejects.toThrow();
      await expect(t.db.insert(projects).values({ organizationId: org, slug, name: 'x', fingerprintKey: KEY }), JSON.stringify(slug)).rejects.toThrow();
    }
  });

  it('names are matched as parameters: SQL and LIKE metacharacters never match another row', async () => {
    const t = await setup();
    const org = await t.org('A');
    const [c] = await t.db.insert(customers).values({ organizationId: org, slug: 'acme', name: 'ACME' }).returning({ id: customers.id });
    await t.db.insert(projects).values({ organizationId: org, slug: 'shop', name: 'shop', fingerprintKey: KEY, customerId: c!.id });
    for (const ref of ["shop' or '1'='1", "acme/shop' --", 'sh_p', 'sh%', 's.op', 'acme/sh_p', 'acm_/shop', '%/shop', 'acme/%']) {
      expect(await resolveProject(t.db, org, ref), ref).toBeUndefined();
    }
    for (const slug of ["acme' or '1'='1", 'acm_', 'acm%', '%']) expect(await findCustomer(t.db, org, slug), slug).toBeUndefined();
  });

  // NS-2 (fixed): a NUL byte in a client slug reached PostgreSQL as a text parameter ("invalid byte sequence for
  // encoding UTF8: 0x00") and answered 500. findCustomer now checks the slug format first (as resolveProject does,
  // through parseProjectRef), so an invalid slug is a missing client.
  it('a NUL in a client slug answers 4xx, never 500 (move-preview, POST/PATCH project, audit ?customer=, PATCH customer)', async () => {
    const w = await world();
    await w.reauth();
    const statuses = [
      (await w.b.req('GET', '/api/v1/projects/acme%2Fshop/move-preview?customer=a%00b')).status,
      (await w.b.req('POST', '/api/v1/projects', { slug: 'n', customer: 'a\u0000b' })).status,
      (await w.b.req('PATCH', '/api/v1/projects/acme%2Fshop', { customer: 'a\u0000b' })).status,
      (await w.b.req('GET', '/api/v1/audit?customer=a%00b')).status,
      (await w.b.req('PATCH', '/api/v1/customers/a%00b', { name: 'x' })).status,
    ];
    expect(statuses.filter((s) => s >= 500)).toEqual([]);
  });

  it('a NUL in a project name never reaches SQL (?project= and :p answer 404/409-free 4xx)', async () => {
    const w = await world();
    expect((await w.b.req('GET', '/api/v1/audit?project=a%00b')).status).toBe(404);
    expect((await w.b.req('GET', '/api/v1/projects/a%00b/manifests')).status).toBe(404);
    expect((await w.b.req('GET', '/api/v1/projects/acme%2Fa%00b/move-preview')).status).toBe(404);
  });

  it('EnvGuard-Project is never reflected from the request: only the canonical name from the database', async () => {
    const w = await world();
    for (const p of ['shop', 'acme%2Fshop', 'acme%2Fshop%0D%0AX-Injected:%201']) {
      const r = await w.req('GET', `/api/v1/projects/${p}/manifests`, w.deploy);
      expect(r.headers, p).not.toContain('X-Injected');
      if (r.status === 200) expect(r.headers, p).toContain('"envguard-project","acme/shop"');
    }
  });
});

describe('sanity of the attack harness', () => {
  it('a mangled own name never reaches another project either (the deploy token stays inside acme/shop)', async () => {
    const w = await world();
    for (const [label, m] of MANGLINGS) {
      const r = await w.req('GET', `/api/v1/projects/${m('acme', 'shop')}/vault/values?env=prod&path=db/password`, w.deploy);
      expect(r.text, label).not.toContain(GLOBEX_SECRET);
      if (r.status === 200) expect(r.headers, label).toContain('"envguard-project","acme/shop"');
    }
    const rows = await w.db.execute(sql`select count(*)::int as n from projects`);
    expect(((rows as { rows?: { n: number }[] }).rows ?? (rows as unknown as { n: number }[]))[0]!.n).toBe(4);
  });
});
