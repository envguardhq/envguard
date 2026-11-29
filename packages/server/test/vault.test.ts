import { createHmac } from 'node:crypto';
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { and, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createFingerprinter } from '@envguardhq/core';
import { auditEvents, projects, snapshots, vaultConfig, vaultKeys, vaultValues } from '../src/db/schema.js';
import { decodeBundle } from '../src/vault/crypto.js';
import { FileKeyProvider } from '../src/vault/keys.js';
import { Vault } from '../src/vault/vault.js';
import { manifestJson, setup } from './helpers.js';
import { admin, browser, code } from './session.js';

const SECRET = 'sk_live_vault_sentinel_123';
const later = (t: { clock: { now: Date } }, s = 30) => (t.clock.now = new Date(t.clock.now.getTime() + s * 1000));

async function world() {
  const t = await setup();
  const org = await t.org('A');
  const p = await t.createProject('shop', org);
  const a = await admin(t, org);
  const b = browser(t);
  await b.login(a.email, a.password, code(a.secret, t.clock.now));
  const reauth = async () => {
    later(t);
    expect((await b.req('POST', '/api/v1/auth/reauth', { code: code(a.secret, t.clock.now) })).status).toBe(200);
  };
  /** Runs the whole setup and returns the bundle text. */
  const setUp = async () => {
    await reauth();
    const s = await b.req('POST', '/api/v1/vault/setup/start');
    const groups = (s.json.bundle as string).split('-').slice(1);
    const answers = Object.fromEntries((s.json.ask as number[]).map((i) => [String(i), groups[i - 1]]));
    expect((await b.req('POST', '/api/v1/vault/setup/confirm', { setupId: s.json.setupId, answers })).status).toBe(200);
    return s.json.bundle as string;
  };
  return { ...t, org, p, a, b, reauth, setUp };
}

describe('vault gate: the root key backup comes first', () => {
  it('start → wrong groups refused → right groups store the key (0400) and the check value; nothing is encrypted before', async () => {
    const t = await world();
    expect((await t.b.req('POST', '/api/v1/vault/setup/start')).json.reauthRequired).toBe(true);
    await t.reauth();
    const s = await t.b.req('POST', '/api/v1/vault/setup/start');
    expect(s.json.bundle).toMatch(/^EGRK1-/);
    expect(s.json.ask).toHaveLength(2);
    // until confirmed: disabled, no key file, nothing can be encrypted
    expect((await t.b.req('GET', '/api/v1/vault')).json.state).toBe('disabled');
    expect(existsSync(t.keyFile)).toBe(false);
    expect((await t.b.req('POST', '/api/v1/projects/shop/vault/enable')).status).toBe(409);
    const wrong = await t.b.req('POST', '/api/v1/vault/setup/confirm', { setupId: s.json.setupId, answers: { [s.json.ask[0]]: 'AAAAA', [s.json.ask[1]]: 'BBBBB' } });
    expect(wrong.status).toBe(400);
    expect(wrong.json).toMatchObject({ code: 'setup_answer_mismatch', groups: s.json.ask }); // QA-08: the web's text needs the numbers
    expect(existsSync(t.keyFile)).toBe(false);
    const groups = (s.json.bundle as string).split('-').slice(1);
    const answers = Object.fromEntries((s.json.ask as number[]).map((i) => [String(i), groups[i - 1]?.toLowerCase()]));
    expect((await t.b.req('POST', '/api/v1/vault/setup/confirm', { setupId: s.json.setupId, answers })).status).toBe(200);
    expect(statSync(t.keyFile).mode & 0o777).toBe(0o400);
    const status = await t.b.req('GET', '/api/v1/vault');
    expect(status.json).toMatchObject({ state: 'ready', backupMethod: 'bundle', encryption: 'XChaCha20-Poly1305 (libsodium)' });
    expect(Buffer.from(readFileSync(t.keyFile, 'utf8').trim(), 'base64')).toEqual(Buffer.from(decodeBundle(s.json.bundle)));
    // a root key is never replaced
    await t.reauth();
    expect((await t.b.req('POST', '/api/v1/vault/setup/start')).status).toBe(409);
  });

  it('setup refuses when a key file already exists, and a setup expires', async () => {
    const t = await world();
    writeFileSync(t.keyFile, `${Buffer.alloc(32, 7).toString('base64')}\n`);
    await t.reauth();
    expect((await t.b.req('POST', '/api/v1/vault/setup/start')).json.error).toMatch(/never overwritten/);
    unlinkSync(t.keyFile);
    const s = await t.b.req('POST', '/api/v1/vault/setup/start');
    t.clock.now = new Date(t.clock.now.getTime() + 16 * 60_000);
    await t.reauth();
    expect((await t.b.req('POST', '/api/v1/vault/setup/confirm', { setupId: s.json.setupId, answers: {} })).status).toBe(410);
  });

  it('recovery test checks a bundle without changing anything', async () => {
    const t = await world();
    const bundle = await t.setUp();
    expect((await t.b.req('POST', '/api/v1/vault/recovery-test', { bundle: 'EGRK1-AAAAA' })).status).toBe(400);
    const foreign = 'EGRK1-' + bundle.split('-').slice(1).reverse().join('-');
    expect((await t.b.req('POST', '/api/v1/vault/recovery-test', { bundle: foreign })).status).toBe(400);
    const otherVault = await (await world()).setUp();
    expect((await t.b.req('POST', '/api/v1/vault/recovery-test', { bundle: otherVault })).json.code).toBe('recovery_key_mismatch');
    expect((await t.b.req('POST', '/api/v1/vault/recovery-test', { bundle })).json).toEqual({ ok: true, code: 'recovery_key_matches', changed: false });
    expect((await t.b.req('GET', '/api/v1/vault')).json.lastRecoveryTestAt).not.toBeNull();
  });

  it('without the key file the vault is locked (423) while the rest works; recover unlocks without a restart', async () => {
    const t = await world();
    const bundle = await t.setUp();
    await t.reauth();
    await t.b.req('POST', '/api/v1/projects/shop/vault/enable');
    await t.b.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'prod', path: 'payments/gateway', value: SECRET });
    unlinkSync(t.keyFile);
    // "restart": a new app on the same database
    const app2 = createApp({ db: t.db, sql: t.pg, now: () => t.clock.now, keyProvider: new FileKeyProvider(t.keyFile), sendBlobs: t.sendBlobs, serverKey: t.serverKey });
    const b2 = browser({ ...t, app: app2 });
    later(t);
    await b2.login(t.a.email, t.a.password, code(t.a.secret, t.clock.now));
    expect((await b2.req('GET', '/api/v1/vault')).json.state).toBe('locked');
    later(t);
    await b2.req('POST', '/api/v1/auth/reauth', { code: code(t.a.secret, t.clock.now) });
    const locked = await b2.req('POST', '/api/v1/projects/shop/vault/reveal', { env: 'prod', path: 'payments/gateway' });
    expect([locked.status, locked.json.code]).toEqual([423, 'vault_locked']);
    expect(locked.json.error).not.toContain(t.keyFile); // round 6: the key file path is for System → Vault only
    expect((await b2.req('GET', '/api/v1/projects')).status).toBe(200);
    expect((await b2.req('GET', '/api/v1/audit')).status).toBe(200);
    // a wrong key file is never used
    writeFileSync(t.keyFile, `${Buffer.alloc(32, 9).toString('base64')}\n`);
    expect((await b2.req('GET', '/api/v1/vault')).json).toMatchObject({ state: 'locked', problem: expect.stringMatching(/does not match/) });
    unlinkSync(t.keyFile);
    // recover with the bundle (what envguard-server recover does)
    expect(await new Vault(t.db, new FileKeyProvider(t.keyFile), () => t.clock.now).recover(t.org, bundle)).toBe('written');
    expect((await b2.req('GET', '/api/v1/vault')).json.state).toBe('ready');
    const r = await b2.req('POST', '/api/v1/projects/shop/vault/reveal', { env: 'prod', path: 'payments/gateway' });
    expect(r.json.value).toBe(SECRET);
    // recover never overwrites a different key
    writeFileSync(`${t.keyFile}.other`, '');
    const v = new Vault(t.db, new FileKeyProvider(t.keyFile), () => t.clock.now);
    expect(await v.recover(t.org, bundle)).toBe('already');
  });
});

describe('vault gate: option B (Shamir, 3 of 5)', () => {
  it('five shares shown once; two are not enough to confirm; any three confirm, test and recover', async () => {
    const t = await world();
    await t.reauth();
    const s = await t.b.req('POST', '/api/v1/vault/setup/start', { method: 'shamir' });
    expect(s.json).toMatchObject({ method: 'shamir', threshold: 3 });
    const shares = s.json.shares as string[];
    expect(shares).toHaveLength(5);
    const few = await t.b.req('POST', '/api/v1/vault/setup/confirm', { setupId: s.json.setupId, shares: shares.slice(0, 2).join('\n') });
    expect(few.status).toBe(400);
    expect(few.json).toMatchObject({ code: 'setup_shares_mismatch', threshold: 3 });
    expect(existsSync(t.keyFile)).toBe(false);
    expect((await t.b.req('POST', '/api/v1/vault/setup/confirm', { setupId: s.json.setupId, shares: [shares[4], shares[1], shares[3]].join('\n') })).status).toBe(200);
    expect((await t.b.req('GET', '/api/v1/vault')).json).toMatchObject({ state: 'ready', backupMethod: 'shamir' });
    expect((await t.b.req('POST', '/api/v1/vault/recovery-test', { bundle: [shares[0], shares[2], shares[4]].join(' ') })).status).toBe(200);
    unlinkSync(t.keyFile);
    const v = new Vault(t.db, new FileKeyProvider(t.keyFile), () => t.clock.now);
    expect((await v.state(t.org)).state).toBe('locked');
    expect(await v.recover(t.org, [shares[0], shares[1], shares[2]].join('\n'))).toBe('written');
    expect((await v.state(t.org)).state).toBe('ready');
    // the shares are nowhere after setup
    const tables = JSON.stringify([await t.db.select().from(vaultConfig), await t.db.select().from(auditEvents)]);
    for (const sh of shares) {
      expect(tables).not.toContain(sh);
      expect(t.logs.join('')).not.toContain(sh);
    }
  });
});

describe('vault values', () => {
  it('write, versions, rollback; reveal needs a fresh 2FA confirmation and is audited', async () => {
    const t = await world();
    await t.setUp();
    await t.reauth();
    expect((await t.b.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'prod', path: 'x', value: 'v' })).status).toBe(409); // not enabled yet
    await t.b.req('POST', '/api/v1/projects/shop/vault/enable');
    const w1 = await t.b.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'prod', path: 'payments/gateway', value: SECRET });
    expect(w1.json).toMatchObject({ version: 1, fingerprint: expect.stringMatching(/^[0-9a-f]{8}$/) });
    await t.b.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'prod', path: 'payments/gateway', value: 'sk_live_second' });
    const list = await t.b.req('GET', '/api/v1/projects/shop/vault');
    expect(list.json.items).toMatchObject([{ env: 'prod', path: 'payments/gateway', version: 2 }]);
    const versions = await t.b.req('GET', '/api/v1/projects/shop/vault/versions?env=prod&path=payments/gateway');
    expect(versions.json.versions.map((v: { version: number }) => v.version)).toEqual([2, 1]);
    expect((await t.b.req('POST', '/api/v1/projects/shop/vault/rollback', { env: 'prod', path: 'payments/gateway', version: 1 })).json.version).toBe(3);
    const reveal = await t.b.req('POST', '/api/v1/projects/shop/vault/reveal', { env: 'prod', path: 'payments/gateway' });
    expect(reveal.json).toEqual({ value: SECRET, version: 3 });
    t.clock.now = new Date(t.clock.now.getTime() + 6 * 60_000);
    expect((await t.b.req('POST', '/api/v1/projects/shop/vault/reveal', { env: 'prod', path: 'payments/gateway' })).json.reauthRequired).toBe(true);
    const rows = await t.db.select().from(auditEvents);
    const audit = rows.map((e) => e.action);
    expect(audit.filter((a) => a === 'vault.write')).toHaveLength(2);
    // vault value versions: write = previous → new (none before the first), rollback = current → restored one
    const versionsOf = (action: string) => rows.filter((e) => e.action === action).map((e) => [e.fromVersion, e.toVersion]);
    expect(versionsOf('vault.write').sort()).toEqual([[null, '1'], ['1', '2']]);
    expect(versionsOf('vault.rollback')).toEqual([['2', '1']]);
    expect(versionsOf('vault.reveal')).toEqual([[null, '3']]); // UX-15: which version was shown
    expect(audit).toContain('vault.rollback');
    expect(audit).toContain('vault.reveal');
    // only the reveal answers carried the value
    const leaked = t.b.seen.filter((x) => x.includes(SECRET));
    expect(leaked).toEqual([JSON.stringify({ value: SECRET, version: 3 })]);
  });

  it('write and rollback need a fresh 2FA confirmation (UX-03)', async () => {
    const t = await world();
    await t.setUp();
    await t.b.req('POST', '/api/v1/projects/shop/vault/enable');
    await t.b.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'prod', path: 'x', value: 'one' });
    later(t, 6 * 60);
    const w = await t.b.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'prod', path: 'x', value: 'two' });
    expect([w.status, w.json.reauthRequired, w.json.code]).toEqual([403, true, 'reauth_required']);
    const r = await t.b.req('POST', '/api/v1/projects/shop/vault/rollback', { env: 'prod', path: 'x', version: 1 });
    expect([r.status, r.json.reauthRequired]).toEqual([403, true]);
    expect((await t.db.select().from(vaultValues)).map((v) => v.version)).toEqual([1]);
  });

  it('a value the latest manifest rejects is refused unless force: true (QA-05) – the value is in no answer or audit row', async () => {
    const t = await world();
    await t.setUp();
    await t.b.req('POST', '/api/v1/projects/shop/vault/enable');
    const pub = await t.token({ organizationId: t.org, projectId: t.p.id, scopes: ['manifest:publish'] });
    const vars = {
      STRIPE_KEY: { kind: 'secret', source: 'vault:payments/gateway', pattern: '^sk_live_', env: { staging: { pattern: '^sk_test_' } } },
      STRIPE_KEY_COPY: { kind: 'secret', source: 'vault:payments/gateway', max: 200 },
      OTHER: { kind: 'port', source: 'vault:other' },
    };
    expect((await t.call('POST', '/api/v1/projects/shop/manifests', pub.token, await manifestJson('1.0.0', 'shop', { vars }))).status).toBe(201);
    const BAD = 'pk_wrong_sentinel_456';
    const put = (value: string, extra: Record<string, unknown> = {}, env = 'prod') => t.b.req('PUT', '/api/v1/projects/shop/vault/value', { env, path: 'payments/gateway', value, ...extra });
    const refused = await put(BAD);
    expect(refused.status).toBe(422);
    expect(refused.json).toMatchObject({ code: 'vault_value_invalid', variables: ['STRIPE_KEY'], reasons: ['Does not match the required pattern'], problems: [{ code: 'pattern' }] });
    expect(await t.db.select().from(vaultValues)).toEqual([]);
    expect((await put(SECRET)).status).toBe(200); // v1, valid
    expect((await put('sk_test_ok', {}, 'staging')).status).toBe(200); // the env override applies
    expect((await put(BAD, { force: true })).status).toBe(200); // v2, saved on purpose
    expect((await t.b.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'prod', path: 'unmapped', value: BAD })).status).toBe(200); // no variable uses it
    // rollback to the invalid v2 (from v3 = valid again)
    expect((await put(SECRET)).status).toBe(200);
    const rb = await t.b.req('POST', '/api/v1/projects/shop/vault/rollback', { env: 'prod', path: 'payments/gateway', version: 2 });
    expect(rb.status).toBe(422);
    expect(rb.json).toMatchObject({ code: 'vault_value_invalid', variables: ['STRIPE_KEY'] });
    expect((await t.b.req('POST', '/api/v1/projects/shop/vault/rollback', { env: 'prod', path: 'payments/gateway', version: 2, force: true })).json.version).toBe(4);
    const audit = JSON.stringify(await t.db.select().from(auditEvents));
    expect([...t.b.seen, audit, ...t.logs].filter((x) => x.includes(BAD))).toEqual([]);
  });

  it('sync reads with a token bound to that environment only; sessions and unbound tokens are refused', async () => {
    const t = await world();
    await t.setUp();
    await t.reauth();
    await t.b.req('POST', '/api/v1/projects/shop/vault/enable');
    await t.b.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'prod', path: 'payments/gateway', value: 'sk_live_older' });
    await t.b.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'prod', path: 'payments/gateway', value: SECRET });
    const prod = await t.token({ organizationId: t.org, projectId: t.p.id, env: 'prod', scopes: ['vault:read'] });
    const unbound = await t.token({ organizationId: t.org, projectId: t.p.id, scopes: ['vault:read'] });
    const ok = await t.call('GET', '/api/v1/projects/shop/vault/values?env=prod&path=payments/gateway&path=none', prod.token);
    expect(ok.json).toEqual({ env: 'prod', values: { 'payments/gateway': SECRET, none: null } });
    expect((await t.call('GET', '/api/v1/projects/shop/vault/exists?env=prod&path=payments/gateway&path=none', prod.token)).json.exists).toEqual({ 'payments/gateway': true, none: false });
    expect((await t.call('GET', '/api/v1/projects/shop/vault/values?env=staging&path=payments/gateway', prod.token)).status).toBe(403);
    expect((await t.call('GET', '/api/v1/projects/shop/vault/values?env=prod&path=payments/gateway', unbound.token)).status).toBe(403);
    expect((await t.b.req('GET', '/api/v1/projects/shop/vault/values?env=prod&path=payments/gateway')).status).toBe(403);
    const reads = (await t.db.select().from(auditEvents)).filter((e) => e.action === 'vault.read');
    expect(reads.map((e) => [e.key, e.env, e.toVersion])).toEqual([['payments/gateway', 'prod', '2']]); // UX-15: the version read
    expect(JSON.stringify(reads)).not.toContain(SECRET);
    // the API refuses to create a vault:read token without an environment
    await t.reauth();
    expect((await t.b.req('POST', '/api/v1/tokens', { type: 'deploy', project: 'shop', scopes: ['vault:read'] })).json.error).toMatch(/bound to one environment/);
  });

  it('a ciphertext or a wrapped project key moved elsewhere does not decrypt', async () => {
    const t = await world();
    await t.setUp();
    await t.reauth();
    await t.b.req('POST', '/api/v1/projects/shop/vault/enable');
    await t.b.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'prod', path: 'payments/gateway', value: SECRET });
    const [row] = await t.db.select().from(vaultValues);
    if (!row) throw new Error('no row');
    // copy prod's ciphertext into a staging row and into another path
    for (const [env, path] of [['staging', 'payments/gateway'], ['prod', 'other/key']]) {
      await t.db.insert(vaultValues).values({ ...row, id: undefined as never, env: env as string, path: path as string });
    }
    const v = new Vault(t.db, t.keyProvider, () => t.clock.now);
    await expect(v.read(t.org, t.p.id, 'staging', 'payments/gateway')).rejects.toThrow();
    await expect(v.read(t.org, t.p.id, 'prod', 'other/key')).rejects.toThrow();
    // version tampering
    await t.db.update(vaultValues).set({ version: 5 }).where(and(eq(vaultValues.env, 'prod'), eq(vaultValues.path, 'payments/gateway')));
    await expect(v.read(t.org, t.p.id, 'prod', 'payments/gateway')).rejects.toThrow();
    // a wrapped project key moved to another project
    const other = await t.createProject('other', t.org);
    const [k] = await t.db.select().from(vaultKeys);
    await t.db.insert(vaultKeys).values({ ...(k as typeof vaultKeys.$inferSelect), id: undefined as never, projectId: other.id });
    await t.db.update((await import('../src/db/schema.js')).projects).set({ vaultEnabledAt: t.clock.now });
    await expect(v.write(t.org, other.id, 'prod', 'x', 'y', null)).rejects.toThrow();
  });

  it('the root key is in no table, response, log or audit row – in any encoding', async () => {
    const t = await world();
    const bundle = await t.setUp();
    await t.reauth();
    await t.b.req('POST', '/api/v1/projects/shop/vault/enable');
    await t.b.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'prod', path: 'payments/gateway', value: SECRET });
    await t.b.req('GET', '/api/v1/vault');
    await t.b.req('GET', '/api/v1/projects/shop/vault');
    await t.b.req('GET', '/api/v1/system');
    const key = Buffer.from(decodeBundle(bundle));
    const forms = [key.toString('hex'), key.toString('base64'), key.toString('base64url'), bundle, bundle.split('-').slice(1).join('')];
    const tables = JSON.stringify([await t.db.select().from(vaultConfig), await t.db.select().from(vaultKeys), await t.db.select().from(vaultValues), await t.db.select().from(auditEvents)]);
    const after = t.b.seen.slice(t.b.seen.findIndex((x) => x.includes('"state":"ready"')) + 1).join('\n');
    for (const f of forms) {
      expect(tables).not.toContain(f);
      expect(after).not.toContain(f);
      expect(t.logs.join('\n')).not.toContain(f);
    }
    expect(tables).not.toContain(SECRET);
  });
});

describe('security round 4', () => {
  it('SEC-06: fingerprints of secrets only for vault:reveal – an Operator has the environment key, so it must not get them', async () => {
    const t = await world();
    await t.setUp();
    await t.reauth();
    await t.b.req('POST', '/api/v1/projects/shop/vault/enable');
    await t.b.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'prod', path: 'payments/gateway', value: SECRET, force: true });
    const prod = await t.token({ organizationId: t.org, projectId: t.p.id, env: 'prod', scopes: ['env:report', 'env:read'] });
    await t.call('POST', '/api/v1/projects/shop/envs/prod/snapshots', prod.token, JSON.stringify({ items: [{ key: 'STRIPE_KEY', state: 'set', fingerprint: 'a1b2c3d4' }, { key: 'EMPTY', state: 'empty' }] }));
    const op = await admin(t, t.org, { role: 'operator', email: 'op@example.com' });
    const ob = browser(t);
    await ob.login(op.email, op.password, code(op.secret, t.clock.now));
    const list = (b: typeof ob) => b.req('GET', '/api/v1/projects/shop/vault');
    const versions = (b: typeof ob) => b.req('GET', '/api/v1/projects/shop/vault/versions?env=prod&path=payments/gateway');
    const snap = (b: typeof ob) => b.req('GET', '/api/v1/projects/shop/envs/prod/snapshots/latest');
    // the Operator: state and deployed status, never a fingerprint
    expect((await list(ob)).json.items).toEqual([expect.objectContaining({ env: 'prod', path: 'payments/gateway', fingerprint: null })]);
    expect((await versions(ob)).json.versions.map((v: { fingerprint: unknown }) => v.fingerprint)).toEqual([null]);
    expect((await snap(ob)).json.items).toEqual([{ key: 'STRIPE_KEY', state: 'set' }, { key: 'EMPTY', state: 'empty' }]);
    expect((await t.call('GET', '/api/v1/projects/shop/envs/prod/snapshots/latest', prod.token)).json.items[0]).toEqual({ key: 'STRIPE_KEY', state: 'set' });
    // the admin (vault:reveal – may see the value itself anyway)
    expect((await list(t.b)).json.items[0].fingerprint).toMatch(/^[0-9a-f]{8}$/);
    expect((await versions(t.b)).json.versions[0].fingerprint).toMatch(/^[0-9a-f]{8}$/);
    expect((await snap(t.b)).json.items[0]).toEqual({ key: 'STRIPE_KEY', state: 'set', fingerprint: 'a1b2c3d4' });
  });

  it('SEC-06: vault fingerprints use the key of the value\'s environment; legacy rows are recomputed and never compared across schemes', async () => {
    const t = await world();
    await t.setUp();
    await t.reauth();
    await t.b.req('POST', '/api/v1/projects/shop/vault/enable');
    const pub = await t.token({ organizationId: t.org, projectId: t.p.id, scopes: ['manifest:publish'] });
    const vars = { STRIPE_KEY: { kind: 'secret', source: 'vault:payments/gateway' } };
    expect((await t.call('POST', '/api/v1/projects/shop/manifests', pub.token, await manifestJson('1.0.0', 'shop', { vars }))).status).toBe(201);
    const w = await t.b.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'prod', path: 'payments/gateway', value: SECRET });
    const [proj] = await t.db.select().from(projects);
    const fpWith = async (key: Buffer) => (await createFingerprinter(Uint8Array.from(key)))(SECRET);
    const projectKey = Buffer.from(proj!.fingerprintKey, 'hex');
    const envKey = createHmac('sha256', projectKey).update('envguard:v1:fingerprint:prod').digest();
    const envFp = await fpWith(envKey);
    const legacyFp = await fpWith(projectKey);
    expect(w.json.fingerprint).toBe(envFp);
    expect(envFp).not.toBe(legacyFp);
    const prod = await t.token({ organizationId: t.org, projectId: t.p.id, env: 'prod', scopes: ['env:report'] });
    const report = (fingerprint: string) => t.call('POST', '/api/v1/projects/shop/envs/prod/snapshots', prod.token, JSON.stringify({ items: [{ key: 'STRIPE_KEY', state: 'set', fingerprint }] }));
    const deployed = async () => (await t.b.req('GET', '/api/v1/projects/shop/vault')).json.items.map((i: { env: string; deployed: string }) => [i.env, i.deployed]);
    later(t);
    await report(envFp);
    expect(await deployed()).toEqual([['prod', 'current']]);
    later(t);
    await report('00000000');
    expect(await deployed()).toEqual([['prod', 'stale']]);
    // an install from before SEC-06: value and snapshot fingerprinted with the project key (scheme 1)
    await t.db.update(vaultValues).set({ fingerprint: legacyFp, fingerprintScheme: 1 });
    await t.db.update(snapshots).set({ items: [{ key: 'STRIPE_KEY', state: 'set', fingerprint: legacyFp }], fingerprintScheme: 1 });
    // the unlocked vault recomputes the value's fingerprint; the old snapshot is not comparable with it (not a false "stale")
    expect(await deployed()).toEqual([['prod', 'unknown']]);
    expect((await t.db.select().from(vaultValues)).map((r) => [r.fingerprint, r.fingerprintScheme])).toEqual([[envFp, 2]]);
    later(t);
    await report(envFp); // the next sync reports with the environment key
    expect(await deployed()).toEqual([['prod', 'current']]);
  });

  it('SEC-09: version in reveal and rollback must be a positive integer → 400, never 500', async () => {
    const t = await world();
    await t.setUp();
    await t.reauth();
    await t.b.req('POST', '/api/v1/projects/shop/vault/enable');
    await t.b.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'prod', path: 'x', value: SECRET });
    for (const version of ['abc', '1', 0, -1, 1.5, 2 ** 31, null, true, [1]]) {
      for (const route of ['reveal', 'rollback']) {
        const r = await t.b.req('POST', `/api/v1/projects/shop/vault/${route}`, { env: 'prod', path: 'x', version });
        expect([route, version, r.status, r.json.code]).toEqual([route, version, 400, 'invalid_version']);
      }
    }
    expect(t.logs.join('\n')).not.toMatch(/invalid input syntax/);
    expect((await t.b.req('POST', '/api/v1/projects/shop/vault/reveal', { env: 'prod', path: 'x', version: 1 })).json.version).toBe(1);
    expect((await t.b.req('POST', '/api/v1/projects/shop/vault/rollback', { env: 'prod', path: 'x', version: 9 })).status).toBe(404);
  });

  it('round 6: the root key location and lock reason are only for system:manage', async () => {
    const t = await world();
    await t.setUp();
    expect((await t.b.req('GET', '/api/v1/vault')).json.provider).toMatch(/root\.key/);
    const u = await admin(t, t.org, { role: 'maintainer', email: 'm@example.com' });
    const b = browser(t);
    await b.login(u.email, u.password, code(u.secret, t.clock.now));
    const r = await b.req('GET', '/api/v1/vault');
    expect([r.status, r.json.state, r.json.provider, r.json.problem]).toEqual([200, 'ready', null, null]);
  });

  it('round 6: a vault environment name is a plain name (it ends up in shell commands on the page)', async () => {
    const t = await world();
    await t.setUp();
    await t.reauth();
    await t.b.req('POST', '/api/v1/projects/shop/vault/enable');
    for (const env of ['prod;id', 'prod $(id)', '-x', 'a'.repeat(65)]) {
      const r = await t.b.req('PUT', '/api/v1/projects/shop/vault/value', { env, path: 'x', value: 'v' });
      expect([env, r.status, r.json.code]).toEqual([env, 400, 'invalid_env']);
    }
    expect((await t.b.req('PUT', '/api/v1/projects/shop/vault/value', { env: 'prod-eu.1', path: 'x', value: 'v' })).status).toBe(200);
  });

  it('SEC-13: the vault status needs vault:read or system:manage', async () => {
    const t = await world();
    await t.setUp();
    for (const [role, status] of [['viewer', 403], ['operator', 200]] as const) {
      const u = await admin(t, t.org, { role, email: `${role}@example.com` });
      const b = browser(t);
      await b.login(u.email, u.password, code(u.secret, t.clock.now));
      const r = await b.req('GET', '/api/v1/vault');
      expect([role, r.status, r.json.code ?? r.json.state]).toEqual([role, status, status === 403 ? 'forbidden_permission' : 'ready']);
    }
  });
});
