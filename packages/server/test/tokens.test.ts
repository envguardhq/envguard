import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { tokens } from '../src/db/schema.js';
import { authenticate, createToken, hashToken } from '../src/tokens.js';
import { setup } from './helpers.js';
import { admin, browser, code } from './session.js';

const at = new Date('2026-11-26T07:00:00Z');

describe('tokens', () => {
  it('egd_/egp_ prefix, 256 random bits; only the hash is stored', async () => {
    const t = await setup();
    const org = await t.org('A');
    const p = await t.createProject('shop', org);
    const deploy = await t.token({ organizationId: org, projectId: p.id, scopes: ['manifest:read'] });
    const pat = await t.token({ organizationId: org, type: 'pat', scopes: ['manifest:read'] });
    expect(deploy.token).toMatch(/^egd_[A-Za-z0-9_-]{43}$/);
    expect(pat.token).toMatch(/^egp_[A-Za-z0-9_-]{43}$/);
    const rows = await t.db.select().from(tokens);
    const dump = JSON.stringify(rows);
    expect(dump).not.toContain(deploy.token);
    expect(dump).not.toContain(deploy.token.slice(4));
    expect(rows.find((r) => r.id === deploy.id)?.tokenHash).toBe(hashToken(deploy.token));
  });

  it('a deploy token needs a project (an expiry is optional)', async () => {
    const t = await setup();
    const org = await t.org('A');
    await expect(createToken(t.db, { organizationId: org, type: 'deploy', name: 'x', scopes: ['manifest:read'], expiresAt: at })).rejects.toThrow(/project/);
  });

  it('authenticates valid tokens and rejects malformed, unknown, revoked, expired and wrong-prefix ones', async () => {
    const t = await setup();
    const org = await t.org('A');
    const p = await t.createProject('shop', org);
    const good = await t.token({ organizationId: org, projectId: p.id, scopes: ['manifest:read'], env: 'prod', expiresAt: new Date('2026-12-01T00:00:00Z') });
    const ok = await authenticate(t.db, `Bearer ${good.token}`, at);
    expect(ok).toMatchObject({ id: good.id, organizationId: org, type: 'deploy', scopes: ['manifest:read'], projectId: p.id, env: 'prod' });
    const [row] = await t.db.select().from(tokens).where(eq(tokens.id, good.id));
    expect(row?.lastUsedAt?.toISOString()).toBe(at.toISOString());

    expect(await authenticate(t.db, undefined, at)).toBeNull();
    expect(await authenticate(t.db, good.token, at)).toBeNull(); // no "Bearer"
    expect(await authenticate(t.db, `Bearer ${good.token}x`, at)).toBeNull();
    expect(await authenticate(t.db, `Bearer egd_${'A'.repeat(43)}`, at)).toBeNull();
    expect(await authenticate(t.db, `Bearer egp_${good.token.slice(4)}`, at)).toBeNull(); // hash differs, and the type would not match
    expect(await authenticate(t.db, `Bearer ${good.token}`, new Date('2026-12-01T00:00:00Z'))).toBeNull(); // expired

    await t.db.update(tokens).set({ revokedAt: at }).where(eq(tokens.id, good.id));
    expect(await authenticate(t.db, `Bearer ${good.token}`, at)).toBeNull();
  });

  it('role none cannot create a personal token', async () => {
    const t = await setup();
    const org = await t.org('A');
    const n = await admin(t, org, { role: 'none', email: 'n@example.com' });
    const b = browser(t);
    await b.login(n.email, n.password, code(n.secret, t.clock.now));
    t.clock.now = new Date(t.clock.now.getTime() + 31_000);
    expect((await b.req('POST', '/api/v1/auth/reauth', { code: code(n.secret, t.clock.now) })).status).toBe(200);
    const r = await b.req('POST', '/api/v1/tokens', { type: 'pat', scopes: ['manifest:read'] });
    expect(r).toMatchObject({ status: 403, json: { code: 'cli_role_none', error: 'Your role gives no access from the CLI – use the web' } });
    expect(await t.db.select().from(tokens)).toEqual([]);
  });
});
