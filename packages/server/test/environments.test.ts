import { describe, expect, it } from 'vitest';
import { snapshots, vaultValues } from '../src/db/schema.js';
import { setup } from './helpers.js';
import { admin, browser, code } from './session.js';

/** UX-11: one list of known environments (snapshots ∪ vault values ∪ tokens) for the "new environment" hint. */
describe('GET /api/v1/projects/:p/environments', () => {
  async function world() {
    const t = await setup();
    const org = await t.org('A');
    const other = await t.org('B');
    const p = await t.createProject('shop', org);
    const q = await t.createProject('shop', other); // same slug in another organization
    const pq = await t.createProject('blog', org);
    const vault = (o: string, projectId: string, env: string) =>
      t.db.insert(vaultValues).values({ organizationId: o, projectId, env, path: 'db/password', version: 1, ciphertext: 'x', nonce: 'x', keyVersion: 1, fingerprint: 'f' });
    await t.db.insert(snapshots).values([
      { organizationId: org, projectId: p.id, env: 'prod', items: [] },
      { organizationId: org, projectId: p.id, env: 'prod', items: [] },
      { organizationId: other, projectId: q.id, env: 'other-snap', items: [] },
      { organizationId: org, projectId: pq.id, env: 'blog-snap', items: [] },
    ]);
    await vault(org, p.id, 'staging');
    await vault(other, q.id, 'other-vault');
    await t.token({ organizationId: org, projectId: p.id, env: 'qa', scopes: ['manifest:read'] });
    await t.token({ organizationId: org, projectId: p.id, scopes: ['manifest:read'] }); // no env → not listed
    await t.token({ organizationId: org, projectId: pq.id, env: 'blog-token', scopes: ['manifest:read'] });
    await t.token({ organizationId: other, projectId: q.id, env: 'other-token', scopes: ['manifest:read'] });
    const as = async (role: string) => {
      const u = await admin(t, org, { role, email: `${role}@example.com` });
      const b = browser(t);
      await b.login(u.email, u.password, code(u.secret, t.clock.now));
      return b;
    };
    return { ...t, org, p, as };
  }

  it('returns the sorted union for this project of this organization only', async () => {
    const t = await world();
    for (const role of ['operator', 'maintainer', 'admin']) {
      const r = await (await t.as(role)).req('GET', '/api/v1/projects/shop/environments');
      expect(r.status).toBe(200);
      expect(r.json).toEqual({ project: 'shop', envs: ['prod', 'qa', 'staging'] });
    }
  });

  it('a viewer (no Vault, no Tokens page), a token and an unknown project are refused', async () => {
    const t = await world();
    expect((await (await t.as('viewer')).req('GET', '/api/v1/projects/shop/environments')).status).toBe(403);
    const tok = await t.token({ organizationId: t.org, projectId: t.p.id, scopes: ['vault:read'], env: 'prod' });
    expect((await t.call('GET', '/api/v1/projects/shop/environments', tok.token)).status).toBe(403);
    expect((await (await t.as('admin')).req('GET', '/api/v1/projects/nope/environments')).status).toBe(404);
  });
});
