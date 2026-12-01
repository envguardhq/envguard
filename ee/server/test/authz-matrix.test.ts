/**
 * Authorization regression matrix for clients (customers), role none and client grants
 * (docs/superpowers/specs/2026-11-30-customers-design.md, anti-goals). It pins who may see and do what, so a later
 * change cannot widen access unnoticed. One Enterprise world, two organizations with the SAME client and project slugs
 * (acme / acme-web) so that any cross-organization leak shows up as a wrong name or version.
 *
 * Principals (organization A): admin A, maintainer M and viewer V (global roles), O = none + operator on client acme,
 * K = none + maintainer on client acme, B = none + viewer on project beta-app (environment prod only), N = none without
 * grants. T = a deploy token K minted for acme-web (prod). Organization B has its own admin, client, project and SSO.
 *
 * Already covered elsewhere (not repeated here): losing access revokes deploy tokens when a grant is removed
 * (grants.test.ts 'SEC-42', 'admin deletes an sso grant…'), when a project leaves its client ('moving a project out of
 * the customer…'), when an SSO group is left ('leaving the group…'), and when a provider is disabled or deleted
 * (sso.test.ts 'disabling/deleting a provider removes its sso grants…'). Added below: a project moved A → B, and a
 * client grant lowered with PUT.
 */
import { and, count, eq, inArray } from 'drizzle-orm';
import sodium from 'libsodium-wrappers';
import { beforeAll, describe, expect, it } from 'vitest';
import { createProject } from '../../../packages/server/src/admin.js';
import {
  approvalRequests, auditEvents, customers, manifests, organizations, projects, roleGrants, ssoProviders, tokens, users,
} from '../../../packages/server/src/db/schema.js';
import type { ServerExtension } from '../../../packages/server/src/edition.js';
import { manifestJson, setup } from '../../../packages/server/test/helpers.js';
import { admin, browser, code } from '../../../packages/server/test/session.js';
import { approvalRoutes, interceptApproval } from '../src/approvals.js';
import { auditExportRoutes } from '../src/audit-export.js';
import { DEVICE_PUBLIC, DEVICE_SIGN_IN, deviceRoutes } from '../src/device.js';
import { grantRoutes, previewMove, revokeAfterMove } from '../src/grants.js';
import { scimRoutes } from '../src/scim.js';
import { SSO_PUBLIC, SSO_SIGN_IN, ssoRoutes } from '../src/sso.js';
import { ORIGIN, agent, fakeIdp, type Who as IdpUser } from './fake-idp.js';

beforeAll(async () => {
  await sodium.ready;
});

/** admin A, maintainer, viewer (global roles); O, K, B, N have role none (see the header). */
const PRINCIPALS = ['admin', 'maint', 'viewer', 'acmeOp', 'acmeMaint', 'betaViewer', 'nobody'] as const;
type Name = (typeof PRINCIPALS)[number];
/** Principals without any global permission: only grants (or nothing) give them access. */
const RESTRICTED: readonly Name[] = ['acmeOp', 'acmeMaint', 'betaViewer', 'nobody'];
const SECRET = 'sk_live_authz_sentinel_5521';
const VERSIONS = ['7.1.0', '7.2.0'];
/** The projects each restricted principal (and the token T) may reach. */
const OWN: Record<string, string[]> = { acmeOp: ['acme-web', 'acme-api'], acmeMaint: ['acme-web', 'acme-api'], betaViewer: ['beta-app'], nobody: [], tokAcme: ['acme-web'] };
/** A grant-only principal names a project in full (it gets no bare-name alias): the URL form of each full name. */
const FULL: Record<string, string> = { 'acme-web': 'acme%2Facme-web', 'acme-api': 'acme%2Facme-api', 'beta-app': 'beta%2Fbeta-app' };
const url = (slug: string) => FULL[slug] ?? slug;

/** What each restricted principal must never read: names of clients and projects it has no grant for, and everything of organization B. */
const B_NAMES = ['Acme Org-B Holdings', 'b-admin@b.test', 'b-user@b.test', 'corp-b'];
const FOREIGN: Record<string, string[]> = {
  acmeOp: ['Beta Industries', 'beta-app', '"beta"', 'internal-ops', ...B_NAMES],
  acmeMaint: ['Beta Industries', 'beta-app', '"beta"', 'internal-ops', ...B_NAMES],
  tokAcme: ['Beta Industries', 'beta-app', '"beta"', 'internal-ops', ...B_NAMES],
  betaViewer: ['ACME Corporation', 'acme-web', 'acme-api', '"acme"', 'internal-ops', ...B_NAMES],
  nobody: ['ACME Corporation', 'Beta Industries', 'acme-web', 'acme-api', 'beta-app', 'internal-ops', '"acme"', '"beta"', ...B_NAMES],
};

type Req = { method: string; path: string; body?: unknown };
type Res = { status: number; json: any };
interface Seen { who: string; req: string; status: number; text: string }

/** An Enterprise server with every route group that touches projects, clients, grants, tokens, approvals or the audit. */
async function world(opts: { data?: boolean } = {}) {
  const withData = opts.data ?? true;
  const idp = await fakeIdp();
  const lic = { state: 'valid' as 'valid' | 'none' };
  const ext: ServerExtension = {
    edition: () => ({ edition: lic.state === 'none' ? 'community' : 'enterprise', license: { state: lic.state } }),
    routes(app, ctx) {
      grantRoutes(app, ctx);
      ssoRoutes(app, ctx, { fetch: idp.fetch });
      approvalRoutes(app, ctx);
      auditExportRoutes(app, ctx);
      deviceRoutes(app, ctx, { interval: 0 });
      scimRoutes(app, ctx);
    },
    intercept: interceptApproval,
    projectAccessChanged: revokeAfterMove,
    previewProjectMove: previewMove,
    publicPath: new RegExp(`${SSO_PUBLIC.source}|${DEVICE_PUBLIC.source}`),
    signInPath: new RegExp(`${SSO_SIGN_IN.source}|${DEVICE_SIGN_IN.source}`),
  };
  const t = await setup(new Date(), undefined, { extension: ext, publicUrl: ORIGIN });
  const A = await t.org('A');
  const B = await t.org('B');

  // --- organization A: clients acme (acme-web, acme-api) and beta (beta-app), project internal-ops without a client ----
  const client = async (org: string, slug: string, name: string) => (await t.db.insert(customers).values({ organizationId: org, slug, name }).returning({ id: customers.id }))[0]!.id;
  const acme = await client(A, 'acme', 'ACME Corporation');
  const beta = await client(A, 'beta', 'Beta Industries');
  const pid: Record<string, string> = {};
  for (const [slug, customerId] of [['acme-web', acme], ['acme-api', acme], ['beta-app', beta], ['internal-ops', undefined]] as const) {
    pid[slug] = (await createProject(t.db, { slug, organizationId: A, ...(customerId ? { customerId } : {}) })).id;
  }
  const users_: Record<Name, { email: string; password: string; secret: string; id: string }> = {} as never;
  const browsers = {} as Record<Name, ReturnType<typeof browser>>;
  const roles: Record<Name, string> = { admin: 'admin', maint: 'maintainer', viewer: 'viewer', acmeOp: 'none', acmeMaint: 'none', betaViewer: 'none', nobody: 'none' };
  for (const n of PRINCIPALS) {
    const u = await admin(t, A, { role: roles[n], email: `${n.toLowerCase()}@a.test` });
    const [row] = await t.db.select({ id: users.id }).from(users).where(eq(users.email, u.email));
    users_[n] = { ...u, id: row!.id };
    browsers[n] = browser(t);
    expect((await browsers[n].login(u.email, u.password, code(u.secret, t.clock.now))).status).toBe(200);
  }
  const grant = (n: Name, role: string, on: { customerId: string } | { projectId: string }, env: string | null = null) =>
    t.db.insert(roleGrants).values({ organizationId: A, userId: users_[n].id, role, env, ...on });
  await grant('acmeOp', 'operator', { customerId: acme });
  await grant('acmeMaint', 'maintainer', { customerId: acme });
  await grant('betaViewer', 'viewer', { projectId: pid['beta-app']! }, 'prod');

  // --- organization B: the same slugs, other names; its own admin, user, project and provider ------------------------
  const bAcme = await client(B, 'acme', 'Acme Org-B Holdings');
  const bWeb = (await createProject(t.db, { slug: 'acme-web', organizationId: B, customerId: bAcme })).id;
  const bAdmin = await admin(t, B, { email: 'b-admin@b.test' });
  const bUser = await admin(t, B, { role: 'viewer', email: 'b-user@b.test' });
  const bb = browser(t);
  expect((await bb.login(bAdmin.email, bAdmin.password, code(bAdmin.secret, t.clock.now))).status).toBe(200);

  const log: Seen[] = [];
  const later = () => (t.clock.now = new Date(t.clock.now.getTime() + 31_000));
  const secrets: Record<string, string> = { ...Object.fromEntries(PRINCIPALS.map((n) => [n, users_[n].secret])), adminB: bAdmin.secret };
  const allBrowsers: Record<string, ReturnType<typeof browser>> = { ...browsers, adminB: bb };
  /** A fresh 2FA confirmation for these principals (default: all of them) – one clock step for the lot. */
  const reauth = async (...names: string[]) => {
    later();
    for (const n of names.length ? names : [...PRINCIPALS, 'adminB']) {
      expect((await allBrowsers[n]!.req('POST', '/api/v1/auth/reauth', { code: code(secrets[n]!, t.clock.now) })).status, n).toBe(200);
    }
  };
  let token: string | undefined;
  /** One request as a principal ('tokAcme': the deploy token K minted; set below). */
  const send = (who: string) => async (r: Req, extra: Record<string, string> = {}): Promise<Res> => {
    let out: Res;
    if (who === 'tokAcme') {
      const x = await t.call(r.method, r.path, token, r.body === undefined ? undefined : JSON.stringify(r.body), extra);
      out = { status: x.status, json: x.json };
    } else {
      const x = await allBrowsers[who]!.req(r.method, r.path, r.body, extra);
      out = { status: x.status, json: x.json };
    }
    log.push({ who, req: `${r.method} ${r.path}`, status: out.status, text: JSON.stringify(out.json ?? null) });
    return out;
  };
  const as = Object.fromEntries([...PRINCIPALS, 'adminB', 'tokAcme'].map((n) => [n, send(n)])) as Record<Name | 'adminB' | 'tokAcme', ReturnType<typeof send>>;

  if (withData) {
    // manifests (two versions per project; B's versions differ so a mix-up is visible), a snapshot, vault values
    for (const slug of ['acme-web', 'beta-app', 'internal-ops']) {
      for (const v of VERSIONS) expect((await as.admin({ method: 'POST', path: `/api/v1/projects/${slug}/manifests`, body: JSON.parse(await manifestJson(v, slug)) })).status, slug).toBe(201);
      expect((await as.admin({ method: 'POST', path: `/api/v1/projects/${slug}/envs/prod/snapshots`, body: { items: [{ key: 'APP_KEY', state: 'set', fingerprint: 'abcd1234' }] } })).status).toBe(201);
    }
    for (const v of ['8.2.0', '8.3.0']) expect((await as.adminB({ method: 'POST', path: '/api/v1/projects/acme-web/manifests', body: JSON.parse(await manifestJson(v, 'acme-web')) })).status).toBe(201);
    await reauth('admin');
    const s = await as.admin({ method: 'POST', path: '/api/v1/vault/setup/start' });
    const groups = (s.json.bundle as string).split('-').slice(1);
    await as.admin({ method: 'POST', path: '/api/v1/vault/setup/confirm', body: { setupId: s.json.setupId, answers: Object.fromEntries((s.json.ask as number[]).map((i) => [String(i), groups[i - 1]])) } });
    for (const slug of ['acme-web', 'beta-app', 'internal-ops']) {
      expect((await as.admin({ method: 'POST', path: `/api/v1/projects/${slug}/vault/enable` })).status, slug).toBe(200);
      expect((await as.admin({ method: 'PUT', path: `/api/v1/projects/${slug}/vault/value`, body: { env: 'prod', path: 'payments/gateway', value: SECRET, force: true } })).status, slug).toBe(200);
    }
    // four-eyes on prod: a vault write there becomes a request – M's on acme-web, admin's on beta-app; O asks for a release
    await t.db.update(organizations).set({ approvalEnvs: ['prod'] }).where(eq(organizations.id, A));
    await reauth('maint', 'admin');
    expect((await as.maint({ method: 'PUT', path: '/api/v1/projects/acme-web/vault/value', body: { env: 'prod', path: 'payments/gateway', value: SECRET, force: true } })).status).toBe(202);
    expect((await as.admin({ method: 'PUT', path: '/api/v1/projects/beta-app/vault/value', body: { env: 'prod', path: 'payments/gateway', value: SECRET, force: true } })).status).toBe(202);
    expect((await as.acmeOp({ method: 'POST', path: '/api/v1/projects/acme%2Facme-web/releases', body: { version: '7.1.0', env: 'prod' } })).status).toBe(201);
    // deploy tokens: admin's for beta-app, K's own for acme-web (prod)
    await reauth('admin', 'acmeMaint');
    expect((await as.admin({ method: 'POST', path: '/api/v1/tokens', body: { type: 'deploy', project: 'beta-app', env: 'prod', scopes: ['env:report'] } })).status).toBe(201);
    const mint = await as.acmeMaint({ method: 'POST', path: '/api/v1/tokens', body: { type: 'deploy', project: 'acme/acme-web', env: 'prod', scopes: ['manifest:read', 'env:read', 'env:report', 'vault:read'] } });
    expect(mint.status).toBe(201);
    token = mint.json.token as string;
    await reauth('adminB');
    expect((await as.adminB({ method: 'POST', path: '/api/v1/tokens', body: { type: 'deploy', project: 'acme-web', env: 'prod', scopes: ['env:report'] } })).status).toBe(201);
  }

  /** The IdP, a provider per organization (slugs differ: a slug is unique per installation). */
  await reauth('admin', 'adminB');
  const provider = async (who: 'admin' | 'adminB', slug: string, roleMap: unknown[]) => {
    const r = await as[who]({ method: 'POST', path: '/api/v1/sso/providers', body: { slug, name: `IdP ${slug}`, issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret, roleMap } });
    expect(r.status, slug).toBe(201);
    return r.json.provider.id as string;
  };
  const providerA = await provider('admin', 'corp', [{ group: 'cust-acme', role: 'operator', customer: 'acme' }]);
  const providerB = await provider('adminB', 'corp-b', [{ group: 'cust-acme', role: 'viewer', customer: 'acme' }]);

  const state = async () =>
    JSON.stringify([
      await t.db.select({ s: customers.slug, n: customers.name }).from(customers).orderBy(customers.organizationId, customers.slug),
      await t.db.select({ s: projects.slug, n: projects.name, c: projects.customerId }).from(projects).orderBy(projects.organizationId, projects.slug),
      await t.db.select({ u: roleGrants.userId, p: roleGrants.projectId, c: roleGrants.customerId, e: roleGrants.env, r: roleGrants.role }).from(roleGrants).orderBy(roleGrants.id),
      await t.db.select({ id: users.id, r: users.role, d: users.disabledAt }).from(users).orderBy(users.id),
      await t.db.select({ id: ssoProviders.id, e: ssoProviders.enabled, n: ssoProviders.name, m: ssoProviders.roleMap }).from(ssoProviders).orderBy(ssoProviders.id),
      await t.db.select({ id: tokens.id, r: tokens.revokedAt }).from(tokens).orderBy(tokens.id),
      await t.db.select({ id: approvalRequests.id, s: approvalRequests.status }).from(approvalRequests).orderBy(approvalRequests.id),
      await t.db.select({ n: count() }).from(manifests),
      await t.db.select({ n: count() }).from(auditEvents),
    ]);

  return { ...t, A, B, acme, beta, pid, bAcme, bWeb, users: users_, bAdmin, bUser, as, log, reauth, later, grant, idp, lic, state, providerA, providerB, client };
}
type W = Awaited<ReturnType<typeof world>>;

/** "200 403 2xx …" in the order of PRINCIPALS (+ tokAcme as the last column where given). */
const COLS = [...PRINCIPALS, 'tokAcme'] as const;
const okStatus = (want: string, got: number) => (want === '2xx' ? got >= 200 && got < 300 : got === Number(want));
const parse = (s: string) => s.split(/\s+/);
const slugs = (r: Res, key: string, field = 'slug') => (r.json?.[key] as Record<string, unknown>[] | undefined)?.map((x) => x[field] as string) ?? [];

let w: W;
beforeAll(async () => {
  w = await world();
}, 120_000);

// ---------------------------------------------------------------------------------------------------------------------
describe('reading: organization-wide lists show each principal only what it may see', () => {
  const ALL = ['acme-api', 'acme-web', 'beta-app', 'internal-ops'];
  it('GET /projects, /customers, /vault, /approvals – exact contents per principal', async () => {
    const want: Record<string, { projects: string[]; customers: string[]; vault: number | string[]; approvals: string[] }> = {
      admin: { projects: ALL, customers: ['acme', 'beta'], vault: ALL, approvals: ['release acme/acme-web', 'vault.write acme/acme-web', 'vault.write beta/beta-app'] },
      maint: { projects: ALL, customers: ['acme', 'beta'], vault: ALL, approvals: ['release acme/acme-web', 'vault.write acme/acme-web', 'vault.write beta/beta-app'] },
      viewer: { projects: ALL, customers: ['acme', 'beta'], vault: 403, approvals: [] },
      acmeOp: { projects: ['acme-api', 'acme-web'], customers: ['acme'], vault: ['acme-api', 'acme-web'], approvals: ['release acme/acme-web'] }, // its own request only
      // decidable: requests of the projects it holds vault:write on – never beta-app's
      acmeMaint: { projects: ['acme-api', 'acme-web'], customers: ['acme'], vault: ['acme-api', 'acme-web'], approvals: ['release acme/acme-web', 'vault.write acme/acme-web'] },
      betaViewer: { projects: ['beta-app'], customers: ['beta'], vault: 403, approvals: [] },
      nobody: { projects: [], customers: [], vault: 403, approvals: [] },
    };
    for (const n of PRINCIPALS) {
      const x = want[n]!;
      expect(slugs(await w.as[n]({ method: 'GET', path: '/api/v1/projects' }), 'projects'), `${n} projects`).toEqual(x.projects);
      expect(slugs(await w.as[n]({ method: 'GET', path: '/api/v1/customers' }), 'customers'), `${n} customers`).toEqual(x.customers);
      const vault = await w.as[n]({ method: 'GET', path: '/api/v1/vault' });
      if (typeof x.vault === 'number') expect(vault.status, `${n} vault`).toBe(x.vault);
      else expect(slugs(vault, 'projects').sort(), `${n} vault`).toEqual(x.vault);
      const ap = await w.as[n]({ method: 'GET', path: '/api/v1/approvals' });
      expect(ap.status).toBe(200);
      expect((ap.json.approvals as { kind: string; project: string }[]).map((a) => `${a.kind} ${a.project}`).sort(), `${n} approvals`).toEqual(x.approvals);
    }
  });

  it('GET /approvals?customer= and ?status=: a filter never widens; an unknown client is an empty list, like a foreign one', async () => {
    for (const n of PRINCIPALS) {
      const base = (await w.as[n]({ method: 'GET', path: '/api/v1/approvals' })).json.approvals as { id: string }[];
      for (const q of ['?status=pending', '?customer=acme', '?customer=beta', '?customer=ghost', '?customer=beta&status=pending']) {
        const r = await w.as[n]({ method: 'GET', path: `/api/v1/approvals${q}` });
        expect(r.status, `${n} ${q}`).toBe(200);
        const ids = (r.json.approvals as { id: string }[]).map((a) => a.id);
        expect(ids.every((id) => base.some((b) => b.id === id)), `${n} ${q} ⊆ unfiltered`).toBe(true);
      }
      // a client the principal has nothing in answers exactly as a client that does not exist
      const foreign = n === 'betaViewer' ? 'acme' : 'beta';
      if (RESTRICTED.includes(n)) expect((await w.as[n]({ method: 'GET', path: `/api/v1/approvals?customer=${foreign}` })).json, n).toEqual((await w.as[n]({ method: 'GET', path: '/api/v1/approvals?customer=ghost' })).json);
    }
  });

  it('GET /tokens, /audit, /users, /sso, /system, /audit/exports, /scim/tokens, /send, /approvals/settings, /auth/me, /whoami: status per principal', async () => {
    const rows: [string, string][] = [
      ['/api/v1/tokens', '200 200 403 403 200 403 403 403'],
      ['/api/v1/audit', '200 200 403 403 403 403 403 403'],
      ['/api/v1/audit?project=beta-app', '200 200 403 403 403 403 403 403'],
      ['/api/v1/audit?project=ghost', '404 404 403 403 403 403 403 403'],
      ['/api/v1/audit?customer=beta', '200 200 403 403 403 403 403 403'],
      ['/api/v1/audit?customer=ghost', '404 404 403 403 403 403 403 403'],
      [`/api/v1/users`, '200 403 403 403 403 403 403 403'],
      [`/api/v1/users/${w.users.viewer.id}/grants`, '200 403 403 403 403 403 403 403'],
      ['/api/v1/sso', '200 403 403 403 403 403 403 403'],
      ['/api/v1/system', '200 403 403 403 403 403 403 403'],
      ['/api/v1/audit/exports', '200 403 403 403 403 403 403 403'],
      ['/api/v1/scim/tokens', '200 403 403 403 403 403 403 403'],
      ['/api/v1/send', '200 200 403 403 403 403 403 403'], // Send is global only – a grant never gives it
      ['/api/v1/approvals/settings', '200 200 200 200 200 200 200 403'],
      ['/api/v1/auth/me', '200 200 200 200 200 200 200 403'],
      ['/api/v1/whoami', '200 200 200 200 200 200 200 200'],
    ];
    const tokCodes: [string, string][] = [];
    for (const [path, exp] of rows) {
      const want = parse(exp);
      for (const [i, n] of COLS.entries()) {
        const r = await w.as[n]({ method: 'GET', path });
        expect(r.status, `${n} GET ${path}`).toBe(Number(want[i]));
        if (n === 'tokAcme' && r.status === 403) tokCodes.push([path, r.json?.code]);
      }
    }
    // a project-bound token has no session: uniform 403 session_required (Send names its own, a personal token)
    expect(tokCodes.length).toBe(15);
    expect(tokCodes.filter(([path, c]) => c !== (path === '/api/v1/send' ? 'personal_token_required' : 'session_required'))).toEqual([]);
    // K sees only the deploy tokens of acme projects, never admin's token of beta-app; nobody lists none
    const list = (await w.as.acmeMaint({ method: 'GET', path: '/api/v1/tokens' })).json.tokens as { project: string }[];
    expect(list.map((x) => x.project)).toEqual(['acme/acme-web']);
    // the grants a user carries to the web: exactly its own client's projects
    const me = (await w.as.acmeOp({ method: 'GET', path: '/api/v1/auth/me' })).json;
    expect(me.grants.map((g: { project: string; customer: string }) => [g.project, g.customer])).toEqual([['acme/acme-api', 'acme'], ['acme/acme-web', 'acme']]);
    expect((await w.as.betaViewer({ method: 'GET', path: '/api/v1/auth/me' })).json.grants.map((g: { project: string; customer: string | null; env: string }) => [g.project, g.customer, g.env])).toEqual([['beta/beta-app', null, 'prod']]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
/**
 * Project routes: [route, status for acme-web, status for beta-app], one entry per column of COLS (admin, maint, viewer,
 * O, K, B, N, tokAcme). Restricted principals (and T) additionally: every project they have no access to answers exactly like
 * a missing one – same status and same body.
 */
const PROJECT_ROUTES: [string, string, string][] = [
  ['/audit', '200 200 403 403 200 403 403 403', '200 200 403 403 403 403 403 403'],
  ['/environments', '200 200 403 200 200 403 403 403', '200 200 403 403 403 403 403 403'],
  ['/manifests', '200 200 200 200 200 403 403 200', '200 200 200 403 403 403 403 403'],
  ['/manifests/7.1.0', '200 200 200 200 200 403 403 200', '200 200 200 403 403 403 403 403'],
  ['/diff?from=7.1.0&to=7.2.0', '200 200 200 200 200 403 403 200', '200 200 200 403 403 403 403 403'],
  ['/envs', '200 200 200 200 200 403 403 200', '200 200 200 403 403 200 403 403'],
  ['/envs/prod/snapshots/latest', '200 200 200 200 200 403 403 200', '200 200 200 403 403 200 403 403'],
  ['/envs/staging/snapshots/latest', '404 404 404 404 404 403 403 403', '404 404 404 403 403 403 403 403'],
  ['/fingerprint-key?env=prod', '200 200 403 200 200 403 403 200', '200 200 403 403 403 403 403 403'],
  ['/vault', '200 200 403 200 200 403 403 403', '200 200 403 403 403 403 403 403'],
  ['/vault/versions?env=prod&path=payments/gateway', '200 200 403 200 200 403 403 403', '200 200 403 403 403 403 403 403'],
  // sessions may not read values for sync (deploy tokens only); the token T meets four-eyes on prod
  ['/vault/exists?env=prod&path=payments/gateway', '403 403 403 403 403 403 403 200', '403 403 403 403 403 403 403 403'],
  ['/vault/values?env=prod&path=payments/gateway', '403 403 403 403 403 403 403 409', '403 403 403 403 403 403 403 403'],
  // the impact of a move: global project:create on a session only – a client grant (K) never gives it
  ['/move-preview?customer=beta', '200 200 403 403 403 403 403 403', '200 200 403 403 403 403 403 403'],
];

describe('reading: project routes', () => {
  it.each(PROJECT_ROUTES)('GET /projects/:p%s', async (route, acmeRow, betaRow) => {
    const own = parse(acmeRow);
    const beta = parse(betaRow);
    for (const [i, n] of COLS.entries()) {
      const at = (slug: string) => w.as[n]({ method: 'GET', path: `/api/v1/projects/${url(slug)}${route}` });
      expect((await at('acme-web')).status, `${n} acme-web${route}`).toBe(Number(own[i]));
      expect((await at('beta-app')).status, `${n} beta-app${route}`).toBe(Number(beta[i]));
      const ghost = await at('ghost');
      if (n === 'admin' || n === 'maint') expect(ghost.status, `${n} ghost`).toBe(404);
      if (n === 'viewer') expect(ghost.status, 'viewer ghost').toBe(own[i] === '403' ? 403 : 404);
      // the invariant: a project the principal may not touch looks exactly like one that does not exist
      if (n in OWN) {
        for (const slug of ['acme-web', 'acme-api', 'beta-app', 'internal-ops'].filter((s) => !OWN[n]!.includes(s))) {
          const r = await at(slug);
          expect({ status: r.status, json: r.json }, `${n}: ${slug}${route} must answer like a missing project`).toEqual({ status: ghost.status, json: ghost.json });
        }
      }
    }
  });

  it('own client gives the same on every project of the client, also one added later', async () => {
    const extra = (await createProject(w.db, { slug: 'acme-late', organizationId: w.A, customerId: w.acme })).id;
    expect((await w.as.acmeOp({ method: 'GET', path: '/api/v1/projects/acme%2Facme-late/manifests' })).status).toBe(200);
    expect(slugs(await w.as.acmeOp({ method: 'GET', path: '/api/v1/projects' }), 'projects')).toContain('acme-late');
    await w.db.delete(projects).where(eq(projects.id, extra));
  });

  it('data of another organization with the same slugs never shows: B reads its own versions, A its own', async () => {
    const versions = async (who: 'admin' | 'adminB' | 'acmeOp') => ((await w.as[who]({ method: 'GET', path: '/api/v1/projects/acme%2Facme-web/manifests' })).json.versions as { version: string }[]).map((v) => v.version);
    expect(await versions('adminB')).toEqual(['8.2.0', '8.3.0']);
    expect(await versions('admin')).toEqual(VERSIONS);
    expect(await versions('acmeOp')).toEqual(VERSIONS);
    expect((await w.as.adminB({ method: 'GET', path: '/api/v1/projects/acme-web/manifests/7.1.0' })).status).toBe(404);
    expect((await w.as.admin({ method: 'GET', path: '/api/v1/projects/acme-web/manifests/8.2.0' })).status).toBe(404);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
/** One mutating route: who may (status per principal, order of PRINCIPALS), a request per attempt on fresh scratch data. */
interface Mut {
  name: string;
  exp: string;
  /** A fresh 2FA confirmation first (the route needs one). */
  reauth?: boolean;
  make: (n: number, who: Name) => Promise<Req> | Req;
  /** The same request aimed at something that does not exist: restricted principals must get the identical refusal. */
  ghost?: (n: number) => Req | Promise<Req>;
  /** After a success: the effect really happened. */
  after?: (r: Res, req: Req, who: Name, n: number) => Promise<void> | void;
}
let seq = 1000;
const uuid = () => crypto.randomUUID();
const scratchClient = async (n: number) => {
  await w.client(w.A, `scr-c-${n}`, `Scratch ${n}`);
  return `scr-c-${n}`;
};
const scratchProject = async (n: number, customer?: string) => {
  const cu = customer ? (await w.db.select({ id: customers.id }).from(customers).where(and(eq(customers.organizationId, w.A), eq(customers.slug, customer))))[0]!.id : undefined;
  await createProject(w.db, { slug: `scr-p-${n}`, organizationId: w.A, ...(cu ? { customerId: cu } : {}) });
  return `scr-p-${n}`;
};
const scratchUser = async (n: number) => {
  const [row] = await w.db.insert(users).values({ organizationId: w.A, email: `scr-${n}@a.test`, name: 'Scratch', role: 'viewer', passwordHash: 'x' }).returning({ id: users.id });
  return row!.id;
};
const manifestFor = async (n: number, slug: string) => JSON.parse(await manifestJson(`9.${n}.0`, slug)) as unknown;
const providerBody = (slug: string) => ({ slug, name: `IdP ${slug}`, issuer: w.idp.issuer, clientId: w.idp.clientId, clientSecret: w.idp.clientSecret });

const MUT: Mut[] = [
  // --- clients ---
  { name: 'POST /customers', exp: '201 201 403 403 403 403 403', make: (n) => ({ method: 'POST', path: '/api/v1/customers', body: { slug: `new-c-${n}`, name: `New ${n}` } }),
    after: async (_r, req) => expect(await w.db.select({ n: customers.name }).from(customers).where(and(eq(customers.organizationId, w.A), eq(customers.slug, (req.body as { slug: string }).slug)))).toHaveLength(1) },
  { name: 'PATCH /customers/:slug', exp: '200 200 403 403 403 403 403', make: async (n) => ({ method: 'PATCH', path: `/api/v1/customers/${await scratchClient(n)}`, body: { name: 'Renamed' } }), ghost: () => ({ method: 'PATCH', path: '/api/v1/customers/ghost-c', body: { name: 'Renamed' } }) },
  { name: 'DELETE /customers/:slug', exp: '200 200 403 403 403 403 403', make: async (n) => ({ method: 'DELETE', path: `/api/v1/customers/${await scratchClient(n)}` }), ghost: () => ({ method: 'DELETE', path: '/api/v1/customers/ghost-c' }) },
  { name: 'POST /projects (with a client)', exp: '201 201 403 403 403 403 403', make: (n) => ({ method: 'POST', path: '/api/v1/projects', body: { slug: `scr-np-${n}`, customer: 'acme' } }) },
  { name: 'PATCH /projects/:p (rename)', exp: '200 200 403 403 403 403 403', make: async (n) => ({ method: 'PATCH', path: `/api/v1/projects/${await scratchProject(n, 'acme')}`, body: { name: 'Renamed' } }), ghost: () => ({ method: 'PATCH', path: '/api/v1/projects/ghost-p', body: { name: 'Renamed' } }) },
  // K holds maintainer on the project's client – moving it to another client (or out) is still project:create, which a grant never gives
  { name: 'PATCH /projects/:p (move to another client)', exp: '200 200 403 403 403 403 403', reauth: true, make: async (n) => ({ method: 'PATCH', path: `/api/v1/projects/${await scratchProject(n, 'acme')}`, body: { customer: 'beta' } }), ghost: () => ({ method: 'PATCH', path: '/api/v1/projects/ghost-p', body: { customer: 'beta' } }) },
  // --- users and grants ---
  { name: 'PUT /users/:id/grants (client grant)', exp: '200 403 403 403 403 403 403', reauth: true, make: async (n) => ({ method: 'PUT', path: `/api/v1/users/${await scratchUser(n)}/grants`, body: { customer: 'acme', role: 'viewer' } }), ghost: () => ({ method: 'PUT', path: `/api/v1/users/${uuid()}/grants`, body: { customer: 'acme', role: 'viewer' } }) },
  { name: 'DELETE /users/:id/grants/:g', exp: '200 403 403 403 403 403 403', reauth: true,
    make: async (n) => {
      const id = await scratchUser(n);
      const [g] = await w.db.insert(roleGrants).values({ organizationId: w.A, userId: id, customerId: w.acme, role: 'viewer' }).returning({ id: roleGrants.id });
      return { method: 'DELETE', path: `/api/v1/users/${id}/grants/${g!.id}` };
    },
    ghost: () => ({ method: 'DELETE', path: `/api/v1/users/${uuid()}/grants/${uuid()}` }) },
  { name: 'PATCH /users/:id (role none)', exp: '200 403 403 403 403 403 403', reauth: true, make: async (n) => ({ method: 'PATCH', path: `/api/v1/users/${await scratchUser(n)}`, body: { role: 'none' } }), ghost: () => ({ method: 'PATCH', path: `/api/v1/users/${uuid()}`, body: { role: 'none' } }) },
  // --- tokens ---
  { name: 'POST /tokens (deploy, acme-web)', exp: '201 201 403 403 201 403 403', reauth: true, make: () => ({ method: 'POST', path: '/api/v1/tokens', body: { type: 'deploy', project: 'acme/acme-web', env: 'staging', scopes: ['env:report'] } }) },
  { name: 'POST /tokens (deploy, beta-app)', exp: '201 201 403 403 403 403 403', reauth: true, make: () => ({ method: 'POST', path: '/api/v1/tokens', body: { type: 'deploy', project: 'beta/beta-app', env: 'staging', scopes: ['env:report'] } }), ghost: () => ({ method: 'POST', path: '/api/v1/tokens', body: { type: 'deploy', project: 'ghost-p', env: 'staging', scopes: ['env:report'] } }) },
  { name: 'POST /tokens (pat; none has no CLI role)', exp: '201 201 403 403 403 403 403', reauth: true, make: () => ({ method: 'POST', path: '/api/v1/tokens', body: { type: 'pat', scopes: ['manifest:read'] } }) },
  { name: 'DELETE /tokens/:id (acme-web)', exp: '200 200 403 403 200 403 403',
    make: async () => ({ method: 'DELETE', path: `/api/v1/tokens/${(await w.token({ organizationId: w.A, projectId: w.pid['acme-web']!, env: 'staging', scopes: ['env:report'] })).id}` }) },
  // K manages tokens of acme only: another client's token looks like no token at all
  { name: 'DELETE /tokens/:id (beta-app)', exp: '200 200 403 403 404 403 403',
    make: async () => ({ method: 'DELETE', path: `/api/v1/tokens/${(await w.token({ organizationId: w.A, projectId: w.pid['beta-app']!, env: 'staging', scopes: ['env:report'] })).id}` }), ghost: () => ({ method: 'DELETE', path: `/api/v1/tokens/${uuid()}` }) },
  { name: 'POST /auth/device/approve (a role none gets no CLI token)', exp: '200 200 200 403 403 403 403', reauth: true,
    make: async () => {
      const r = await w.app.request('/api/v1/auth/device', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'cli' }) });
      return { method: 'POST', path: '/api/v1/auth/device/approve', body: { userCode: ((await r.json()) as { userCode: string }).userCode } };
    } },
  // --- SSO providers ---
  { name: 'POST /sso/providers', exp: '201 403 403 403 403 403 403', reauth: true, make: (n) => ({ method: 'POST', path: '/api/v1/sso/providers', body: providerBody(`scr-${n}`) }) },
  { name: 'PATCH /sso/providers/:id', exp: '200 403 403 403 403 403 403', reauth: true,
    make: async (n) => ({ method: 'PATCH', path: `/api/v1/sso/providers/${(await w.as.admin({ method: 'POST', path: '/api/v1/sso/providers', body: providerBody(`scr-${n}`) })).json.provider.id}`, body: { name: 'Renamed IdP', roleMap: [{ group: 'g', role: 'viewer', customer: 'beta' }] } }),
    ghost: () => ({ method: 'PATCH', path: `/api/v1/sso/providers/${uuid()}`, body: { name: 'Renamed IdP', roleMap: [{ group: 'g', role: 'viewer', customer: 'beta' }] } }) },
  { name: 'DELETE /sso/providers/:id', exp: '200 403 403 403 403 403 403', reauth: true,
    make: async (n) => ({ method: 'DELETE', path: `/api/v1/sso/providers/${(await w.as.admin({ method: 'POST', path: '/api/v1/sso/providers', body: providerBody(`scr-${n}`) })).json.provider.id}` }), ghost: () => ({ method: 'DELETE', path: `/api/v1/sso/providers/${uuid()}` }) },
  // --- project data: acme-web belongs to K's client, beta-app does not ---
  ...(['acme-web', 'beta-app'] as const).flatMap((slug): Mut[] => {
    const mine = slug === 'acme-web';
    const ghostSlug = 'ghost-p';
    return [
      { name: `POST /projects/${slug}/manifests`, exp: mine ? '201 201 403 403 201 403 403' : '201 201 403 403 403 403 403', make: async (n) => ({ method: 'POST', path: `/api/v1/projects/${url(slug)}/manifests`, body: await manifestFor(n, slug) }), ghost: async () => ({ method: 'POST', path: `/api/v1/projects/${ghostSlug}/manifests`, body: await manifestFor(1, slug) }) },
      { name: `POST /projects/${slug}/envs/staging/snapshots`, exp: mine ? '201 201 403 201 201 403 403' : '201 201 403 403 403 403 403', make: () => ({ method: 'POST', path: `/api/v1/projects/${url(slug)}/envs/staging/snapshots`, body: { items: [{ key: 'APP_KEY', state: 'set' }] } }), ghost: () => ({ method: 'POST', path: `/api/v1/projects/${ghostSlug}/envs/staging/snapshots`, body: { items: [{ key: 'APP_KEY', state: 'set' }] } }) },
      { name: `PUT /projects/${slug}/vault/value`, exp: mine ? '200 200 403 403 200 403 403' : '200 200 403 403 403 403 403', reauth: true, make: () => ({ method: 'PUT', path: `/api/v1/projects/${url(slug)}/vault/value`, body: { env: 'staging', path: 'authz/secret', value: SECRET, force: true } }), ghost: () => ({ method: 'PUT', path: `/api/v1/projects/${ghostSlug}/vault/value`, body: { env: 'staging', path: 'authz/secret', value: SECRET, force: true } }) },
      { name: `POST /projects/${slug}/releases`, exp: mine ? '2xx 2xx 403 2xx 2xx 403 403' : '2xx 2xx 403 403 403 403 403', make: () => ({ method: 'POST', path: `/api/v1/projects/${url(slug)}/releases`, body: { version: '7.2.0', env: 'prod' } }), ghost: () => ({ method: 'POST', path: `/api/v1/projects/${ghostSlug}/releases`, body: { version: '7.2.0', env: 'prod' } }) },
    ];
  }),
  // system:manage is global only: not even a maintainer grant on the project's client enables its vault
  { name: 'POST /projects/:p/vault/enable', exp: '200 403 403 403 403 403 403', reauth: true, make: async (n) => ({ method: 'POST', path: `/api/v1/projects/acme%2F${await scratchProject(n, 'acme')}/vault/enable` }), ghost: () => ({ method: 'POST', path: '/api/v1/projects/ghost-p/vault/enable' }) },
];

describe('writing: only the intended roles succeed, everybody else is refused without any change', () => {
  it.each(MUT.map((m) => [m.name, m] as const))('%s', async (_name, row) => {
    const want = parse(row.exp);
    if (row.reauth) await w.reauth();
    for (const [i, n] of PRINCIPALS.entries()) {
      const req = await row.make(++seq, n);
      const before = await w.state();
      const r = await w.as[n](req);
      expect(okStatus(want[i]!, r.status), `${row.name}: ${n} expected ${want[i]}, got ${r.status} ${JSON.stringify(r.json)}`).toBe(true);
      if (r.status >= 400) expect(await w.state(), `${row.name}: ${n} was refused – nothing may change`).toBe(before);
      else await row.after?.(r, req, n, seq);
      // a target the principal may not touch is refused exactly like one that does not exist
      if (row.ghost && RESTRICTED.includes(n) && (r.status === 403 || r.status === 404)) {
        const g = await w.as[n](await row.ghost(++seq));
        expect({ status: g.status, json: g.json }, `${row.name}: ${n} – foreign target must answer like a missing one`).toEqual({ status: r.status, json: r.json });
      }
    }
  });

  // the existing guard (session + CSRF token + same-origin Origin) covers every route above, new ones included
  it.each(MUT.map((m) => [m.name, m] as const))('%s – refused without the CSRF token or from another origin, nothing changes', async (_name, row) => {
    await w.reauth('admin'); // so that only the missing token or origin can refuse
    for (const extra of [{ 'x-csrf-token': '' }, { 'x-csrf-token': 'not-the-token' }, { origin: 'https://evil.test' }, { origin: 'null' }]) {
      const req = await row.make(++seq, 'admin');
      const before = await w.state();
      const r = await w.as.admin(req, extra);
      expect([r.status, r.json?.code], `${row.name} with ${JSON.stringify(extra)}`).toEqual([403, 'origin' in extra ? 'cross_origin' : 'csrf_invalid']);
      expect(await w.state(), `${row.name} with ${JSON.stringify(extra)}: nothing may change`).toBe(before);
    }
  });
});

describe('writing with the project-bound token T', () => {
  it('POST /projects/:p/envs/staging/snapshots: another project of its client, another client’s and a missing one answer alike (403), nothing changes', async () => {
    const snapshot = { items: [{ key: 'APP_KEY', state: 'set' }] };
    const answers = [];
    for (const slug of ['acme-api', 'beta-app', 'ghost-p']) {
      const before = await w.state();
      const r = await w.as.tokAcme({ method: 'POST', path: `/api/v1/projects/${slug}/envs/staging/snapshots`, body: snapshot });
      expect(r.status, `T ${slug}`).toBe(403);
      expect(await w.state(), `T ${slug}: nothing may change`).toBe(before);
      answers.push({ status: r.status, json: r.json });
    }
    expect(answers[1], 'foreign == missing').toEqual(answers[2]);
    expect(answers[0], 'a sibling project of its own client == missing').toEqual(answers[2]);
  });
});

describe('a role none is told why it gets no CLI token', () => {
  it('personal token and device login: cli_role_none for every none principal, whatever its grants', async () => {
    await w.reauth();
    for (const n of RESTRICTED) {
      const pat = await w.as[n]({ method: 'POST', path: '/api/v1/tokens', body: { type: 'pat', scopes: ['manifest:read'] } });
      expect([pat.status, pat.json.code], `${n} pat`).toEqual([403, 'cli_role_none']);
      const start = await w.app.request('/api/v1/auth/device', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      const dev = await w.as[n]({ method: 'POST', path: '/api/v1/auth/device/approve', body: { userCode: ((await start.json()) as { userCode: string }).userCode } });
      expect([dev.status, dev.json.code], `${n} device`).toEqual([403, 'cli_role_none']);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('approvals: a grant decides only on its own projects', () => {
  it('O and N cannot decide; K approves a request on acme-web but never one on beta-app (the answer names nothing)', async () => {
    const rows = await w.db.select({ id: approvalRequests.id, kind: approvalRequests.kind, projectId: approvalRequests.projectId, by: approvalRequests.requestedByUserId }).from(approvalRequests).where(and(eq(approvalRequests.organizationId, w.A), eq(approvalRequests.status, 'pending')));
    const write = (slug: string) => rows.find((r) => r.kind === 'vault.write' && r.projectId === w.pid[slug])!;
    await w.reauth();
    const before = await w.state();
    for (const n of ['acmeOp', 'acmeMaint', 'betaViewer', 'nobody', 'viewer'] as const) {
      for (const slug of ['beta-app']) {
        const r = await w.as[n]({ method: 'POST', path: `/api/v1/approvals/${write(slug).id}/approve` });
        expect([r.status, r.json.code], `${n} approve ${slug}`).toEqual([403, 'forbidden_permission']);
      }
    }
    for (const n of ['acmeOp', 'betaViewer', 'nobody', 'viewer'] as const) expect((await w.as[n]({ method: 'POST', path: `/api/v1/approvals/${write('acme-web').id}/approve` })).status, `${n} approve acme-web`).toBe(403);
    expect(await w.state()).toBe(before);
    // K holds vault:write on acme-web through the client grant and is not the requester (M is): it may decide there
    const ok = await w.as.acmeMaint({ method: 'POST', path: `/api/v1/approvals/${write('acme-web').id}/approve` });
    expect([ok.status, ok.json.status]).toEqual([200, 'executed']);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('organization B never sees or touches organization A (same slugs on both sides)', () => {
  const idsOf = async (org: string) => (await w.db.select({ id: auditEvents.id }).from(auditEvents).where(eq(auditEvents.organizationId, org))).map((e) => e.id);

  it('every list and the audit hold only the caller’s own organization', async () => {
    const aIds = await idsOf(w.A);
    const bIds = await idsOf(w.B);
    const ofOrg = (r: Res, mine: string[], theirs: string[], label: string) => {
      const ids = (r.json.events as { id: string }[]).map((e) => e.id);
      expect(ids.length, label).toBeGreaterThan(0);
      expect(ids.every((id) => mine.includes(id)) && !ids.some((id) => theirs.includes(id)), label).toBe(true);
    };
    ofOrg(await w.as.adminB({ method: 'GET', path: '/api/v1/audit' }), bIds, aIds, 'B /audit');
    ofOrg(await w.as.adminB({ method: 'GET', path: '/api/v1/audit?customer=acme' }), bIds, aIds, 'B /audit?customer=acme');
    ofOrg(await w.as.adminB({ method: 'GET', path: '/api/v1/projects/acme-web/audit' }), bIds, aIds, 'B project audit');
    ofOrg(await w.as.admin({ method: 'GET', path: '/api/v1/audit' }), aIds, bIds, 'A /audit');
    ofOrg(await w.as.admin({ method: 'GET', path: '/api/v1/audit?customer=acme' }), aIds, bIds, 'A /audit?customer=acme');
    expect((await w.as.adminB({ method: 'GET', path: '/api/v1/audit?project=beta-app' })).json.code).toBe('project_not_found');
    expect((await w.as.adminB({ method: 'GET', path: '/api/v1/audit?customer=beta' })).json.code).toBe('customer_not_found');

    const b = async (path: string) => (await w.as.adminB({ method: 'GET', path })).json;
    expect(slugs({ status: 200, json: await b('/api/v1/projects') }, 'projects')).toEqual(['acme-web']);
    expect((await b('/api/v1/customers')).customers.map((c: { slug: string; name: string }) => [c.slug, c.name])).toEqual([['acme', 'Acme Org-B Holdings']]);
    expect((await b('/api/v1/users')).users.map((u: { email: string }) => u.email).sort()).toEqual(['b-admin@b.test', 'b-user@b.test']);
    expect((await b('/api/v1/sso')).providers.map((p: { slug: string }) => p.slug)).toEqual(['corp-b']);
    expect((await b('/api/v1/tokens')).tokens.map((t: { project: string }) => t.project)).toEqual(['acme/acme-web']);
    expect(slugs({ status: 200, json: await b('/api/v1/vault') }, 'projects')).toEqual(['acme-web']);
    expect((await b('/api/v1/approvals')).approvals).toEqual([]);
    expect((await b(`/api/v1/users/${(await w.db.select({ id: users.id }).from(users).where(eq(users.email, w.bUser.email)))[0]!.id}/grants`)).grants).toEqual([]);
    // and A's lists do not hold B
    const a = async (path: string) => (await w.as.admin({ method: 'GET', path })).json;
    expect((await a('/api/v1/users')).users.some((u: { email: string }) => u.email.endsWith('@b.test'))).toBe(false);
    expect((await a('/api/v1/sso')).providers.some((p: { slug: string }) => p.slug === 'corp-b')).toBe(false);
    expect((await a('/api/v1/customers')).customers.find((c: { slug: string }) => c.slug === 'acme').name).toBe('ACME Corporation');
  });

  it('A’s objects, addressed by id or slug from B, do not exist – and nothing of A changes', async () => {
    const [approval] = await w.db.select({ id: approvalRequests.id }).from(approvalRequests).where(eq(approvalRequests.organizationId, w.A));
    const [aToken] = await w.db.select({ id: tokens.id }).from(tokens).where(and(eq(tokens.organizationId, w.A), eq(tokens.projectId, w.pid['beta-app']!)));
    const [aGrant] = await w.db.select({ id: roleGrants.id }).from(roleGrants).where(eq(roleGrants.userId, w.users.acmeOp.id));
    const aUser = w.users.viewer.id;
    await w.reauth('adminB');
    const attempts: [Req, number, string][] = [
      [{ method: 'GET', path: `/api/v1/users/${aUser}/grants` }, 404, 'user_not_found'],
      [{ method: 'PUT', path: `/api/v1/users/${aUser}/grants`, body: { customer: 'acme', role: 'viewer' } }, 404, 'user_not_found'],
      [{ method: 'DELETE', path: `/api/v1/users/${w.users.acmeOp.id}/grants/${aGrant!.id}` }, 404, 'user_not_found'],
      [{ method: 'PATCH', path: `/api/v1/users/${aUser}`, body: { role: 'none' } }, 404, 'user_not_found'],
      [{ method: 'PATCH', path: `/api/v1/sso/providers/${w.providerA}`, body: { enabled: false } }, 404, 'sso_provider_not_found'],
      [{ method: 'DELETE', path: `/api/v1/sso/providers/${w.providerA}` }, 404, 'sso_provider_not_found'],
      [{ method: 'DELETE', path: `/api/v1/tokens/${aToken!.id}` }, 404, 'token_not_found'],
      [{ method: 'POST', path: `/api/v1/approvals/${approval!.id}/reject` }, 404, 'approval_not_found'],
      [{ method: 'POST', path: `/api/v1/approvals/${approval!.id}/revoke` }, 404, 'approval_not_found'],
      [{ method: 'PATCH', path: '/api/v1/projects/beta-app', body: { name: 'x' } }, 404, 'project_not_found'],
      [{ method: 'PATCH', path: '/api/v1/customers/beta', body: { name: 'x' } }, 404, 'customer_not_found'],
      [{ method: 'DELETE', path: '/api/v1/customers/beta' }, 404, 'customer_not_found'],
      [{ method: 'POST', path: '/api/v1/tokens', body: { type: 'deploy', project: 'beta-app', env: 'prod', scopes: ['env:report'] } }, 404, 'project_not_found'],
      [{ method: 'POST', path: '/api/v1/projects', body: { slug: 'x-b', customer: 'beta' } }, 404, 'customer_not_found'],
      [{ method: 'PATCH', path: '/api/v1/projects/acme-web', body: { customer: 'beta' } }, 404, 'customer_not_found'],
      [{ method: 'PUT', path: `/api/v1/users/${(await w.db.select({ id: users.id }).from(users).where(eq(users.email, w.bUser.email)))[0]!.id}/grants`, body: { project: 'beta-app', role: 'viewer' } }, 404, 'project_not_found'],
      [{ method: 'PUT', path: `/api/v1/users/${(await w.db.select({ id: users.id }).from(users).where(eq(users.email, w.bUser.email)))[0]!.id}/grants`, body: { customer: 'beta', role: 'viewer' } }, 404, 'customer_not_found'],
      [{ method: 'POST', path: '/api/v1/sso/providers', body: { ...providerBody('b-two'), roleMap: [{ group: 'g', role: 'viewer', customer: 'beta' }] } }, 400, 'customer_not_found'],
      [{ method: 'PATCH', path: `/api/v1/sso/providers/${w.providerB}`, body: { roleMap: [{ group: 'g', role: 'viewer', customer: 'beta' }] } }, 400, 'customer_not_found'],
    ];
    const before = await w.state();
    for (const [req, status, code_] of attempts) {
      const r = await w.as.adminB(req);
      expect([r.status, r.json?.code], `${req.method} ${req.path}`).toEqual([status, code_]);
    }
    expect(await w.state(), 'nothing changed – in either organization').toBe(before);
    expect((await w.as.tokAcme({ method: 'GET', path: '/api/v1/whoami' })).status, 'A’s token still works').toBe(200);
  });

  it('the same slug is a different object: B’s changes stay in B, A’s in A', async () => {
    await w.reauth('adminB', 'admin');
    const name = async (org: string) => (await w.db.select({ n: customers.name }).from(customers).where(and(eq(customers.organizationId, org), eq(customers.slug, 'acme'))))[0]!.n;
    expect((await w.as.adminB({ method: 'PATCH', path: '/api/v1/customers/acme', body: { name: 'B renamed' } })).status).toBe(200);
    expect([await name(w.A), await name(w.B)]).toEqual(['ACME Corporation', 'B renamed']);
    expect((await w.as.adminB({ method: 'PATCH', path: '/api/v1/customers/acme', body: { name: 'Acme Org-B Holdings' } })).status).toBe(200);
    // a token and a grant for "acme-web" / "acme" land on B's project and client
    const t = await w.as.adminB({ method: 'POST', path: '/api/v1/tokens', body: { type: 'deploy', project: 'acme-web', env: 'staging', scopes: ['env:report'] } });
    expect((await w.db.select({ p: tokens.projectId, o: tokens.organizationId }).from(tokens).where(eq(tokens.id, t.json.id)))[0]).toEqual({ p: w.bWeb, o: w.B });
    const bUserId = (await w.db.select({ id: users.id }).from(users).where(eq(users.email, w.bUser.email)))[0]!.id;
    expect((await w.as.adminB({ method: 'PUT', path: `/api/v1/users/${bUserId}/grants`, body: { customer: 'acme', role: 'viewer' } })).status).toBe(200);
    expect((await w.db.select({ c: roleGrants.customerId, o: roleGrants.organizationId }).from(roleGrants).where(eq(roleGrants.userId, bUserId)))).toEqual([{ c: w.bAcme, o: w.B }]);
    // B moves its acme-web out of its client; A's acme-web keeps its client
    expect((await w.as.adminB({ method: 'PATCH', path: '/api/v1/projects/acme-web', body: { customer: null } })).status).toBe(200);
    const customerOf = async (org: string) => (await w.db.select({ c: projects.customerId }).from(projects).where(and(eq(projects.organizationId, org), eq(projects.slug, 'acme-web'))))[0]!.c;
    expect([await customerOf(w.A), await customerOf(w.B)]).toEqual([w.acme, null]);
    expect((await w.as.adminB({ method: 'PATCH', path: '/api/v1/projects/acme-web', body: { customer: 'acme' } })).status).toBe(200);
    // uniqueness is per organization: A cannot create a second acme, B may create A's "beta" and delete it again
    expect((await w.as.admin({ method: 'POST', path: '/api/v1/customers', body: { slug: 'acme' } })).json.code).toBe('customer_exists');
    expect((await w.as.adminB({ method: 'POST', path: '/api/v1/customers', body: { slug: 'beta' } })).status).toBe(201);
    expect((await w.as.adminB({ method: 'DELETE', path: '/api/v1/customers/beta' })).status).toBe(200);
    expect((await w.db.select({ n: customers.name }).from(customers).where(and(eq(customers.organizationId, w.A), eq(customers.slug, 'beta'))))[0]?.n).toBe('Beta Industries');
  });

  it('SSO: the same group name gives each user the client of its own organization', async () => {
    const signIn = async (provider: string, who: IdpUser) => {
      const b = agent(w.app);
      const start = await b.req('GET', `/api/v1/auth/sso/${provider}/start`);
      expect((await b.req('GET', w.idp.authorize(start.location, who))).status).toBe(302);
      await b.refreshCsrf();
      return b;
    };
    const ua = await signIn('corp', { sub: 'sso-a', email: 'sso-a@a.test', email_verified: true, groups: ['cust-acme'] });
    const ub = await signIn('corp-b', { sub: 'sso-b', email: 'sso-b@b.test', email_verified: true, groups: ['cust-acme'] });
    const [ga] = await w.db.select({ c: roleGrants.customerId, o: roleGrants.organizationId, r: roleGrants.role, s: roleGrants.source }).from(roleGrants).innerJoin(users, eq(users.id, roleGrants.userId)).where(eq(users.email, 'sso-a@a.test'));
    const [gb] = await w.db.select({ c: roleGrants.customerId, o: roleGrants.organizationId, r: roleGrants.role, s: roleGrants.source }).from(roleGrants).innerJoin(users, eq(users.id, roleGrants.userId)).where(eq(users.email, 'sso-b@b.test'));
    expect([ga, gb]).toEqual([{ c: w.acme, o: w.A, r: 'operator', s: 'sso' }, { c: w.bAcme, o: w.B, r: 'viewer', s: 'sso' }]);
    const get = async (b: typeof ua, path: string) => (await b.req('GET', path)).json;
    expect((await get(ua, '/api/v1/customers')).customers.map((c: { name: string }) => c.name)).toEqual(['ACME Corporation']);
    expect((await get(ub, '/api/v1/customers')).customers.map((c: { name: string }) => c.name)).toEqual(['Acme Org-B Holdings']);
    // (the scratch projects of the write tests above sit in acme too)
    expect((await get(ua, '/api/v1/projects')).projects.map((p: { slug: string }) => p.slug).filter((s: string) => !s.startsWith('scr-'))).toEqual(['acme-api', 'acme-web']);
    expect((await get(ub, '/api/v1/projects')).projects.map((p: { slug: string }) => p.slug)).toEqual(['acme-web']);
    expect((await get(ua, '/api/v1/projects/acme%2Facme-web/manifests')).versions.map((v: { version: string }) => v.version).filter((v: string) => !v.startsWith('9.'))).toEqual(VERSIONS); // 9.x: the write tests above
    expect((await get(ub, '/api/v1/projects/acme%2Facme-web/manifests')).versions.map((v: { version: string }) => v.version)).toEqual(['8.2.0', '8.3.0']);
    expect((await ua.req('GET', '/api/v1/projects/beta%2Fbeta-app/manifests')).status).toBe(403);
    expect((await ub.req('GET', '/api/v1/projects/beta-app/manifests')).status).toBe(403);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('without a licence the grants stop counting – role none then sees nothing', () => {
  it('Enterprise → Community (licence gone): O, K, B and N lose every project, list and the token T keeps its own scope only', async () => {
    w.lic.state = 'none';
    try {
      for (const n of RESTRICTED) {
        expect(slugs(await w.as[n]({ method: 'GET', path: '/api/v1/projects' }), 'projects'), n).toEqual([]);
        expect((await w.as[n]({ method: 'GET', path: '/api/v1/projects' })).status, n).toBe(403);
        expect(slugs(await w.as[n]({ method: 'GET', path: '/api/v1/customers' }), 'customers'), n).toEqual([]);
        expect((await w.as[n]({ method: 'GET', path: '/api/v1/auth/me' })).json.grants, n).toEqual([]);
        // per route: every project answers alike (a foreign one, a missing one) and with 403
        for (const route of ['manifests', 'envs', 'vault', 'environments']) {
          const answers = new Set<string>();
          for (const slug of ['acme-web', 'acme-api', 'beta-app', 'internal-ops', 'ghost']) {
            const r = await w.as[n]({ method: 'GET', path: `/api/v1/projects/${slug}/${route}` });
            expect(r.status, `${n} ${slug}/${route}`).toBe(403);
            answers.add(JSON.stringify(r.json));
          }
          expect(answers.size, `${n} ${route}: every project answers alike`).toBe(1);
        }
      }
      // the token T carries its own project scope, not a grant: it keeps exactly that
      const t = async (path: string) => {
        const r = await w.as.tokAcme({ method: 'GET', path: `/api/v1${path}` });
        return [r.status, r.json?.code];
      };
      expect(await t('/projects/acme-web/manifests'), 'T own project, manifests').toEqual([200, undefined]);
      expect(await t('/projects/acme-web/envs'), 'T own project, envs').toEqual([200, undefined]);
      expect(await t('/whoami'), 'T whoami').toEqual([200, undefined]);
      // a route that needs a session or a user stays closed to it
      for (const path of ['/projects/acme-web/vault', '/projects/acme-web/environments', '/customers', '/projects']) expect(await t(path), `T ${path}`).toEqual([403, 'session_required']);
      // every other project (a sibling, a foreign one, a missing one) answers alike on every route
      for (const slug of ['acme-api', 'beta-app', 'ghost']) {
        for (const route of ['manifests', 'envs', 'vault', 'environments']) expect(await t(`/projects/${slug}/${route}`), `T ${slug}/${route}`).toEqual([403, 'token_wrong_project']);
      }
    } finally {
      w.lic.state = 'valid';
    }
    expect((await w.as.acmeOp({ method: 'GET', path: '/api/v1/projects/acme%2Facme-web/manifests' })).status).toBe(200); // grants count again
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('no response names what the principal has no grant for, and none holds a secret value', () => {
  it('scan of every response a restricted principal (or the token T) got in this file', () => {
    expect(w.log.length).toBeGreaterThan(500);
    const leaks: string[] = [];
    for (const e of w.log) for (const bad of FOREIGN[e.who] ?? []) if (e.text.includes(bad)) leaks.push(`${e.who}: ${e.req} → ${e.status} names ${bad}`);
    expect(leaks).toEqual([]);
  });

  it('the vault value never appears in a response, the log or the audit', async () => {
    const audit = JSON.stringify(await w.db.select().from(auditEvents));
    expect([...w.log.map((e) => e.text), ...w.logs, audit].filter((x) => x.includes(SECRET))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('losing client access ends the deploy tokens beyond it', () => {
  // grant removed / project leaves the client / SSO group left / provider disabled or deleted: see the header. Here: a
  // project moved to another client, and a client grant lowered with PUT.
  const mint = async (x: W, body: Record<string, unknown>) => {
    await x.reauth('acmeMaint');
    const r = await x.as.acmeMaint({ method: 'POST', path: '/api/v1/tokens', body: { type: 'deploy', env: 'prod', ...body } });
    expect(r.status).toBe(201);
    return r.json.token as string;
  };
  const alive = async (x: W, tok: string) => (await x.call('GET', '/api/v1/whoami', tok)).status;

  it('a project moved from client acme to client beta: K’s tokens for it stop, its tokens for acme’s other projects stay', async () => {
    const x = await world({ data: false });
    const web = await mint(x, { project: 'acme/acme-web', scopes: ['env:report', 'vault:read'] });
    const api = await mint(x, { project: 'acme/acme-api', scopes: ['env:report'] });
    const own = (await x.token({ organizationId: x.A, projectId: x.pid['acme-web']!, env: 'prod', scopes: ['env:report'], createdByUserId: x.users.admin.id })).token; // admin's: its access is global
    expect([await alive(x, web), await alive(x, api), await alive(x, own)]).toEqual([200, 200, 200]);
    await x.reauth('admin');
    expect((await x.as.admin({ method: 'PATCH', path: '/api/v1/projects/acme-web', body: { customer: 'beta' } })).status).toBe(200);
    expect([await alive(x, web), await alive(x, api), await alive(x, own)]).toEqual([401, 200, 200]);
    expect((await x.as.acmeMaint({ method: 'GET', path: '/api/v1/projects/beta%2Facme-web/manifests' })).status).toBe(403); // the old client grant does not reach it under its new client
    // the audit row names the tokens' revocation as caused by the grant
    expect((await x.db.select({ k: auditEvents.key }).from(auditEvents).where(eq(auditEvents.action, 'token.revoke'))).map((e) => e.k)).toEqual(['grant']);
  });

  it('a client grant lowered with PUT: tokens needing more than the new role stop at once, the rest stays', async () => {
    const x = await world({ data: false });
    const write = await mint(x, { project: 'acme/acme-web', scopes: ['env:report', 'vault:read'] });
    const write2 = await mint(x, { project: 'acme/acme-api', scopes: ['env:report'] });
    const read = await mint(x, { project: 'acme/acme-web', scopes: ['env:read'] });
    await x.reauth('admin');
    const down = await x.as.admin({ method: 'PUT', path: `/api/v1/users/${x.users.acmeMaint.id}/grants`, body: { customer: 'acme', role: 'viewer' } });
    expect([down.status, down.json.changed, down.json.revokedTokens]).toEqual([200, true, 2]);
    expect([await alive(x, write), await alive(x, write2), await alive(x, read)]).toEqual([401, 401, 200]);
    // the same role again changes nothing and revokes nothing
    await x.reauth('admin');
    expect((await x.as.admin({ method: 'PUT', path: `/api/v1/users/${x.users.acmeMaint.id}/grants`, body: { customer: 'acme', role: 'viewer' } })).json).toMatchObject({ changed: false, revokedTokens: 0 });
  });
});
