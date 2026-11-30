import sodium from 'libsodium-wrappers';
import { eq } from 'drizzle-orm';
import { beforeAll, describe, expect, it } from 'vitest';
import { auditEvents, scimTokens, users } from '../../../packages/server/src/db/schema.js';
import type { ServerExtension } from '../../../packages/server/src/edition.js';
import { setup } from '../../../packages/server/test/helpers.js';
import { admin, browser, code } from '../../../packages/server/test/session.js';
import { scimRoutes } from '../src/scim.js';

beforeAll(async () => {
  await sodium.ready;
});

async function world() {
  const lic = { edition: 'enterprise' as 'enterprise' | 'community', state: 'valid' as 'valid' | 'expired' };
  const ext: ServerExtension = { edition: () => ({ edition: lic.edition, license: { state: lic.state } }), routes: scimRoutes };
  const t = await setup(undefined, undefined, { extension: ext, publicUrl: 'https://envguard.test' });
  const org = await t.org('A');
  const a = await admin(t, org);
  const b = browser(t);
  await b.login(a.email, a.password, code(a.secret, t.clock.now));
  t.clock.now = new Date(t.clock.now.getTime() + 31_000);
  await b.req('POST', '/api/v1/auth/reauth', { code: code(a.secret, t.clock.now) });
  const created = await b.req('POST', '/api/v1/scim/tokens', { name: 'Entra ID' });
  const token: string = created.json.token;
  const scim = async (method: string, path: string, body?: unknown, tok = token) => {
    const res = await t.app.request(`https://envguard.test/scim/v2${path}`, { method, headers: { authorization: `Bearer ${tok}`, ...(body ? { 'content-type': 'application/scim+json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    return { status: res.status, type: res.headers.get('content-type'), json: text ? JSON.parse(text) : undefined };
  };
  return { ...t, lic, org, a, b, created, scimToken: token, scim };
}
const entraUser = { schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'], externalId: 'aad-123', userName: 'Dev@Corp.test', name: { givenName: 'Dev', familyName: 'Eloper' }, active: true, emails: [{ value: 'Dev@Corp.test', primary: true, type: 'work' }] };

describe('SCIM provisioning', () => {
  it('the token is shown once and stored as a hash; wrong or no token → 401, Community → 403', async () => {
    const w = await world();
    expect(w.created.json).toMatchObject({ token: expect.stringMatching(/^egc_[A-Za-z0-9_-]{43}$/), baseUrl: 'https://envguard.test/scim/v2' });
    expect(JSON.stringify(await w.db.select().from(scimTokens))).not.toContain(w.scimToken);
    expect(JSON.stringify((await w.b.req('GET', '/api/v1/scim/tokens')).json)).not.toContain(w.scimToken);
    expect((await w.scim('GET', '/Users', undefined, 'egc_wrong')).status).toBe(401);
    expect((await w.scim('GET', '/Users', undefined, '')).status).toBe(401);
    w.lic.edition = 'community';
    expect((await w.scim('GET', '/Users')).status).toBe(403);
  });

  it('scim creates accounts with role none', async () => {
    const w = await world();
    expect((await w.scim('POST', '/Users', entraUser)).status).toBe(201);
    const [u] = await w.db.select().from(users).where(eq(users.email, 'dev@corp.test'));
    expect(u?.role).toBe('none'); // role and grants come from the SSO groups at the first sign-in
  });

  it('create (no usable password), find by userName/externalId, duplicates refused', async () => {
    const w = await world();
    const r = await w.scim('POST', '/Users', entraUser);
    expect(r.status).toBe(201);
    expect(r.type).toContain('application/scim+json');
    expect(r.json).toMatchObject({ userName: 'dev@corp.test', displayName: 'Dev Eloper', active: true, externalId: 'aad-123' });
    const [u] = await w.db.select().from(users).where(eq(users.email, 'dev@corp.test'));
    expect((await w.scim('POST', '/Users', entraUser)).json).toMatchObject({ status: '409', scimType: 'uniqueness' });
    expect((await w.scim('GET', `/Users?filter=${encodeURIComponent('userName eq "DEV@corp.test"')}`)).json).toMatchObject({ totalResults: 1, Resources: [{ id: u?.id }] });
    expect((await w.scim('GET', `/Users?filter=${encodeURIComponent('externalId eq "aad-123"')}`)).json.totalResults).toBe(1);
    expect((await w.scim('GET', `/Users?filter=${encodeURIComponent('displayName co "x"')}`)).json.scimType).toBe('invalidFilter');
    const local = await w.b.req('POST', '/api/v1/auth/login', { email: 'dev@corp.test', password: '' });
    expect(local.status).toBe(401);
  });

  it('disable (Entra "False", PATCH or DELETE) ends sessions and personal tokens; enable brings the account back', async () => {
    const w = await world();
    const id = (await w.scim('POST', '/Users', entraUser)).json.id;
    const pat = await w.token({ organizationId: w.org, type: 'pat', scopes: ['manifest:read'], createdByUserId: id });
    expect((await w.call('GET', '/api/v1/whoami', pat.token)).status).toBe(200);
    const off = await w.scim('PATCH', `/Users/${id}`, { schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations: [{ op: 'Replace', path: 'active', value: 'False' }] });
    expect(off.json.active).toBe(false);
    expect((await w.call('GET', '/api/v1/whoami', pat.token)).status).toBe(401);
    expect((await w.scim('PATCH', `/Users/${id}`, { schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations: [{ op: 'replace', value: { active: true, displayName: 'Renamed' } }] })).json).toMatchObject({ active: true, displayName: 'Renamed' });
    expect((await w.scim('DELETE', `/Users/${id}`)).status).toBe(204);
    expect((await w.scim('GET', `/Users/${id}`)).json.active).toBe(false);
    const audit = (await w.db.select().from(auditEvents)).filter((e) => e.action.startsWith('scim.user'));
    expect(audit.map((e) => e.action)).toEqual(['scim.user.create', 'scim.user.disable', 'scim.user.update', 'scim.user.disable']);
    expect(audit.every((e) => e.actorType === 'token' && e.actorId === w.created.json.id)).toBe(true);
  });

  it('never changes an admin, never changes the sign-in e-mail; groups are not provisioned', async () => {
    const w = await world();
    const [adm] = await w.db.select().from(users).where(eq(users.email, w.a.email));
    expect((await w.scim('PATCH', `/Users/${adm?.id}`, { schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations: [{ op: 'replace', path: 'active', value: false }] })).status).toBe(403);
    expect((await w.scim('DELETE', `/Users/${adm?.id}`)).status).toBe(403);
    const id = (await w.scim('POST', '/Users', entraUser)).json.id;
    expect((await w.scim('PUT', `/Users/${id}`, { ...entraUser, userName: 'other@corp.test', emails: [] })).json.scimType).toBe('mutability');
    expect((await w.scim('PATCH', `/Users/${id}`, { schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations: [{ op: 'replace', path: 'userName', value: 'evil@corp.test' }] })).json.scimType).toBe('mutability');
    expect((await w.scim('POST', '/Groups/x', { displayName: 'g' })).status).toBe(501);
    expect((await w.scim('GET', '/Users/not-a-uuid')).status).toBe(404);
  });

  it('SEC-32: updates never mark a local account as SCIM-provisioned; PUT without "active" does not re-enable', async () => {
    const w = await world();
    const local = await admin(w, w.org, { role: 'viewer', email: 'local@corp.test' });
    void local;
    const [row] = await w.db.select().from(users).where(eq(users.email, 'local@corp.test'));
    await w.scim('PUT', `/Users/${row?.id}`, { userName: 'local@corp.test', externalId: 'aad-xyz', displayName: 'Local' });
    expect((await w.db.select().from(users).where(eq(users.email, 'local@corp.test')))[0]?.scimExternalId).toBeNull();
    await w.db.update(users).set({ disabledAt: w.clock.now }).where(eq(users.email, 'local@corp.test'));
    await w.scim('PUT', `/Users/${row?.id}`, { userName: 'local@corp.test', displayName: 'Local again' });
    expect((await w.db.select().from(users).where(eq(users.email, 'local@corp.test')))[0]?.disabledAt).not.toBeNull();
  });

  it('SEC-33: with an expired licence a leaked SCIM token can still be revoked', async () => {
    const w = await world();
    w.lic.state = 'expired';
    expect((await w.b.req('POST', '/api/v1/scim/tokens', { name: 'more' })).json.code).toBe('license_expired');
    expect((await w.b.req('DELETE', `/api/v1/scim/tokens/${w.created.json.id}`)).status).toBe(200);
    expect((await w.scim('GET', '/Users')).status).toBe(401);
  });

  it('a revoked token stops working at once', async () => {
    const w = await world();
    expect((await w.b.req('DELETE', `/api/v1/scim/tokens/${w.created.json.id}`)).status).toBe(200);
    expect((await w.scim('GET', '/Users')).status).toBe(401);
  });
});
