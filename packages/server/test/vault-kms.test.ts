import { existsSync, unlinkSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { enterpriseWritable, type EditionInfo, type ServerExtension } from '../src/edition.js';
import { auditEvents, vaultConfig } from '../src/db/schema.js';
import { bundleGroups, decodeBundle, newKey, ready } from '../src/vault/crypto.js';
import { EnvKeyProvider, KmsError, type KeyProvider, type KeyWrapper } from '../src/vault/keys.js';
import { Vault, VaultError } from '../src/vault/vault.js';
import { fakeWrapper, setup } from './helpers.js';
import { admin, browser, code } from './session.js';

const KEY_CHECK = 'a'.repeat(64);
const base = { backupMethod: 'kms', keyCheck: KEY_CHECK, confirmedAt: new Date('2026-11-26T07:00:00Z') };

describe('vault_config KMS columns', () => {
  it('vault_config refuses kms without all three kms columns and accepts a complete row', async () => {
    const t = await setup();
    const organizationId = await t.org('A');
    const incomplete = { organizationId, ...base, kmsProvider: 'aws', kmsKeyRef: 'arn:aws:kms:eu-1:1:key/x' };
    await expect(t.db.insert(vaultConfig).values(incomplete)).rejects.toThrow();
    await t.db.insert(vaultConfig).values({ ...incomplete, wrappedRootKey: 'wrapped' });
    const [row] = await t.db.select().from(vaultConfig);
    expect(row).toMatchObject({ backupMethod: 'kms', kmsProvider: 'aws', wrappedRootKey: 'wrapped', emergencyBundle: false });

    const other = await t.org('B');
    await expect(t.db.insert(vaultConfig).values({ organizationId: other, ...base, kmsProvider: 'gcp', kmsKeyRef: 'k', wrappedRootKey: 'w' })).rejects.toThrow();
    // a non-kms method must not carry kms columns
    await expect(t.db.insert(vaultConfig).values({ organizationId: other, ...base, backupMethod: 'bundle', kmsProvider: 'aws', kmsKeyRef: 'k', wrappedRootKey: 'w' })).rejects.toThrow();
  });
});

describe('enterpriseWritable', () => {
  it('enterpriseWritable mirrors the ee guard', () => {
    const ent = (state: 'valid' | 'grace' | 'expired'): EditionInfo => ({ edition: 'enterprise', license: { state } });
    expect(enterpriseWritable({ edition: 'community' })).toBe('enterprise_required');
    expect(enterpriseWritable(ent('expired'))).toBe('license_expired');
    expect(enterpriseWritable(ent('valid'))).toBeNull();
    expect(enterpriseWritable(ent('grace'))).toBeNull();
  });
});

const USER = '00000000-0000-4000-8000-000000000001';
const SECRET = 'sk_live_kms_sentinel_456';
type T = Awaited<ReturnType<typeof setup>>;
const later = (t: T, s: number) => (t.clock.now = new Date(t.clock.now.getTime() + s * 1000));
const vaultOf = (t: T, wrapper: KeyWrapper | null = null, provider: KeyProvider = t.keyProvider) => new Vault(t.db, provider, () => t.clock.now, wrapper, (l) => t.logs.push(l));
/** The right answers for a setup that shows a bundle (none without one). */
const answersFor = (s: object) => {
  const { bundle, ask } = s as { bundle?: string; ask?: number[] };
  return bundle && ask ? Object.fromEntries(ask.map((i) => [String(i), bundleGroups(bundle)[i - 1] as string])) : {};
};
async function kmsVault(t: T, org: string, wrapper: KeyWrapper, emergencyBundle = true) {
  const v = vaultOf(t, wrapper);
  const s = await v.startSetup(org, USER, 'kms', { emergencyBundle });
  await v.confirmSetup(org, USER, s.setupId, answersFor(s));
  return { v, bundle: (s as { bundle?: string }).bundle as string };
}
const configOf = async (t: T, org: string) => (await t.db.select().from(vaultConfig).where(eq(vaultConfig.organizationId, org)))[0];
const codeOf = (p: Promise<unknown>) => p.then(() => 'ok', (e: VaultError) => `${e.status} ${e.code}: ${e.message}`);

describe('vault with a KMS key wrapper (backup C)', () => {
  it('kms setup with bundle: wrong groups refused, right groups store wrapped key, no root.key file', async () => {
    const t = await setup();
    const org = await t.org('A');
    const w = fakeWrapper();
    const v = vaultOf(t, w);
    const s = await v.startSetup(org, USER, 'kms');
    expect(s).toMatchObject({ method: 'kms', kms: 'fake aws key fake-key-1', emergencyBundle: true, bundle: expect.stringMatching(/^EGRK1-/) });
    const ask = (s as { ask: number[] }).ask;
    expect(await codeOf(v.confirmSetup(org, USER, s.setupId, { [String(ask[0])]: 'AAAAA', [String(ask[1])]: 'BBBBB' }))).toMatch(/^400 setup_answer_mismatch/);
    expect(await configOf(t, org)).toBeUndefined();
    await v.confirmSetup(org, USER, s.setupId, answersFor(s));
    expect(existsSync(t.keyFile)).toBe(false);
    const row = await configOf(t, org);
    expect(row).toMatchObject({ backupMethod: 'kms', kmsProvider: 'aws', kmsKeyRef: 'fake-key-1', emergencyBundle: true });
    expect(row?.wrappedRootKey).not.toContain(Buffer.from(decodeBundle((s as { bundle: string }).bundle)).toString('base64'));
    expect((await v.state(org)).state).toBe('ready');
    await v.recoveryTest(org, (s as { bundle: string }).bundle);
  });

  it('kms setup without bundle needs no answers; recovery test then refused with no_emergency_bundle', async () => {
    const t = await setup();
    const org = await t.org('A');
    const v = vaultOf(t, fakeWrapper());
    const s = await v.startSetup(org, USER, 'kms', { emergencyBundle: false });
    expect(s).toEqual({ setupId: s.setupId, method: 'kms', kms: 'fake aws key fake-key-1', emergencyBundle: false });
    await v.confirmSetup(org, USER, s.setupId, { '1': 'whatever' });
    expect(await configOf(t, org)).toMatchObject({ backupMethod: 'kms', emergencyBundle: false });
    expect(await codeOf(v.recoveryTest(org, 'EGRK1-AAAAA'))).toMatch(/^409 no_emergency_bundle/);
  });

  it('wrap or unwrap failing during confirm leaves no vault_config row; a retry with the same setupId succeeds', async () => {
    const t = await setup();
    const org = await t.org('A');
    let mode: 'wrap' | 'unwrap' | 'plain' | null = 'wrap';
    const w = fakeWrapper({
      fail: () => (mode === 'wrap' || (mode === 'unwrap' && w.calls.unwrap > 0) ? 'AccessDenied' : null),
      throwPlain: () => (mode === 'plain' ? 'boom SENTINEL' : null),
    });
    const v = vaultOf(t, w);
    const s = await v.startSetup(org, USER, 'kms');
    expect(await codeOf(v.confirmSetup(org, USER, s.setupId, answersFor(s)))).toBe('502 kms_unavailable: AccessDenied');
    expect(await configOf(t, org)).toBeUndefined();
    mode = 'unwrap';
    expect(await codeOf(v.confirmSetup(org, USER, s.setupId, answersFor(s)))).toBe('502 kms_unavailable: AccessDenied');
    expect(w.calls).toEqual({ wrap: 2, unwrap: 1 });
    mode = 'plain';
    expect(await codeOf(v.confirmSetup(org, USER, s.setupId, answersFor(s)))).toBe('502 kms_unavailable: KMS (aws) failed');
    expect(await configOf(t, org)).toBeUndefined();
    expect(existsSync(t.keyFile)).toBe(false);
    mode = null;
    await v.confirmSetup(org, USER, s.setupId, answersFor(s));
    expect(await configOf(t, org)).toMatchObject({ backupMethod: 'kms' });
  });

  it('kms setup without a wrapper is refused with kms_not_configured', async () => {
    const t = await setup();
    const org = await t.org('A');
    expect(await codeOf(vaultOf(t).startSetup(org, USER, 'kms'))).toMatch(/^409 kms_not_configured/);
  });

  it('a fresh Vault (restart) unlocks from the wrapped key in the database', async () => {
    const t = await setup();
    const org = await t.org('A');
    const w = fakeWrapper();
    await kmsVault(t, org, w, false);
    const before = w.calls.unwrap;
    expect((await vaultOf(t, w).state(org)).state).toBe('ready');
    expect(w.calls.unwrap - before).toBe(1);
  });

  it('KMS down at start: locked with the reason, retried after 30 s, unlocks without restart', async () => {
    const t = await setup();
    const org = await t.org('A');
    let down = false;
    const w = fakeWrapper({ fail: () => (down ? 'AccessDenied' : null) });
    await kmsVault(t, org, w);
    down = true;
    const v = vaultOf(t, w);
    expect(await v.state(org)).toMatchObject({ state: 'locked', problem: 'AccessDenied' });
    const calls = w.calls.unwrap;
    later(t, 10);
    expect(await v.state(org)).toMatchObject({ state: 'locked', problem: 'AccessDenied' });
    expect(w.calls.unwrap).toBe(calls);
    down = false;
    later(t, 20);
    // the due call starts the retry in the background and answers with the last failure at once (I1)
    expect(await v.state(org)).toMatchObject({ state: 'locked', problem: 'AccessDenied' });
    await vi.waitFor(async () => expect((await v.state(org)).state).toBe('ready'));
    expect(w.calls.unwrap).toBe(calls + 1);
  });

  it('a due retry runs in the background: callers get locked at once while the KMS hangs, ready once it answers', async () => {
    const t = await setup();
    const org = await t.org('A');
    let down = false;
    let gate: Promise<void> | null = null;
    let open = () => {};
    const w = fakeWrapper({ fail: () => (down ? 'TimeoutError' : null), delay: () => gate ?? Promise.resolve() });
    await kmsVault(t, org, w);
    down = true;
    const v = vaultOf(t, w);
    expect(await v.state(org)).toMatchObject({ state: 'locked', problem: 'TimeoutError', lockReason: 'kms_unavailable' });
    gate = new Promise<void>((r) => (open = r));
    later(t, 30);
    const calls = w.calls.unwrap;
    // both answer while the unwrap is still held at the gate (before I1 they waited for it)
    const answers = await Promise.race([Promise.all([v.state(org), v.state(org)]), new Promise<'hung'>((r) => setTimeout(() => r('hung'), 1000))]);
    expect(answers === 'hung' ? 'hung' : answers.map((s) => [s.state, s.problem])).toEqual([['locked', 'TimeoutError'], ['locked', 'TimeoutError']]);
    expect(w.calls.unwrap).toBe(calls + 1); // one attempt in flight
    down = false;
    open();
    await vi.waitFor(async () => expect((await v.state(org)).state).toBe('ready'));
    expect(w.calls.unwrap).toBe(calls + 1);
  });

  it('a wrapped key from another organization or a tampered blob never unlocks', async () => {
    const t = await setup();
    const org = await t.org('A');
    const w = fakeWrapper();
    await kmsVault(t, org, w);
    const row = (await configOf(t, org)) as typeof vaultConfig.$inferSelect;
    const other = await t.org('B');
    await t.db.insert(vaultConfig).values({ ...row, id: undefined as never, organizationId: other });
    expect((await vaultOf(t, w).state(other)).state).toBe('locked');
    const tampered = (row.wrappedRootKey as string).replace(/"ciphertext":"(.)/, (m, c: string) => m.slice(0, -1) + (c === 'A' ? 'B' : 'A'));
    expect(tampered).not.toBe(row.wrappedRootKey);
    await t.db.update(vaultConfig).set({ wrappedRootKey: tampered }).where(eq(vaultConfig.organizationId, org));
    expect((await vaultOf(t, w).state(org)).state).toBe('locked');
    // a blob that unwraps fine but holds another key: locked, never ready with it
    await ready;
    await t.db.update(vaultConfig).set({ wrappedRootKey: await w.wrap(newKey(), { organizationId: org }) }).where(eq(vaultConfig.organizationId, org));
    expect(await vaultOf(t, w).state(org)).toMatchObject({ state: 'locked', problem: 'The KMS-wrapped root key does not match this database' });
  });

  it('a KMS that returns a different 32-byte key: locked with the mismatch reason, the returned key is wiped', async () => {
    const t = await setup();
    const org = await t.org('A');
    let wrong = false;
    const w = fakeWrapper({ wrongKey: () => wrong });
    await kmsVault(t, org, w);
    wrong = true;
    const before = w.returned.length;
    expect(await vaultOf(t, w).state(org)).toMatchObject({ state: 'locked', problem: 'The KMS-wrapped root key does not match this database', lockReason: 'kms_key_mismatch' });
    const got = w.returned.slice(before);
    expect(got).toHaveLength(1);
    expect([...(got[0] as Uint8Array)]).toEqual(new Array(32).fill(0));
  });

  it('a different kms_key_ref in the database locks the vault', async () => {
    const t = await setup();
    const org = await t.org('A');
    const w = fakeWrapper();
    await kmsVault(t, org, w);
    await t.db.update(vaultConfig).set({ kmsKeyRef: 'fake-key-2' }).where(eq(vaultConfig.organizationId, org));
    expect((await vaultOf(t, w).state(org)).state).toBe('locked');
  });

  it('a server set up for another provider does not try to unwrap and explains recover', async () => {
    const t = await setup();
    const org = await t.org('A');
    await kmsVault(t, org, fakeWrapper({ provider: 'transit' }));
    const aws = fakeWrapper({ provider: 'aws' });
    const s = await vaultOf(t, aws).state(org);
    expect(s).toMatchObject({ state: 'locked', problem: 'This vault is wrapped by transit, the server is set up for aws – run envguard-server recover with the emergency bundle', lockReason: 'kms_provider_mismatch' });
    expect(aws.calls.unwrap).toBe(0);
  });

  it('a misconfigured wrapper shows its reason, never a provider mismatch (M7)', async () => {
    const t = await setup();
    const org = await t.org('A');
    await kmsVault(t, org, fakeWrapper({ provider: 'aws' }));
    // kmsFromEnv labels an unknown ENVGUARD_KMS value as transit
    const reason = 'KMS misconfigured: unknown provider "gcp"';
    const bad: KeyWrapper = { provider: 'transit', keyRef: '', misconfigured: true, describe: () => reason, wrap: () => Promise.reject(new KmsError('transit', reason)), unwrap: () => Promise.reject(new KmsError('transit', reason)) };
    expect(await vaultOf(t, bad).state(org)).toMatchObject({ state: 'locked', problem: reason, lockReason: 'kms_misconfigured' });
  });

  it('concurrent state() calls at start share one unwrap', async () => {
    const t = await setup();
    const org = await t.org('A');
    const w = fakeWrapper();
    await kmsVault(t, org, w);
    let open = () => {};
    const gate = new Promise<void>((r) => (open = r));
    const gated = fakeWrapper({ delay: () => gate });
    const v = vaultOf(t, gated);
    const all = Promise.all([1, 2, 3, 4, 5].map(() => v.state(org)));
    await new Promise((r) => setTimeout(r, 100)); // all five are in flight, the first unwrap is held at the gate
    expect(gated.calls.unwrap).toBe(1);
    open();
    expect((await all).map((s) => s.state)).toEqual(['ready', 'ready', 'ready', 'ready', 'ready']);
    expect(gated.calls.unwrap).toBe(1);
  });

  it('a wrapper whose unwrap throws synchronously is still retried after 30 s', async () => {
    const t = await setup();
    const org = await t.org('A');
    const base = fakeWrapper();
    await kmsVault(t, org, base);
    let throws = true;
    const w: KeyWrapper = {
      ...base,
      unwrap: (wrapped, ref, ctx) => {
        if (throws) throw new KmsError('aws', 'Down');
        return base.unwrap(wrapped, ref, ctx);
      },
    };
    const v = vaultOf(t, w);
    expect(await v.state(org)).toMatchObject({ state: 'locked', problem: 'Down' });
    throws = false;
    later(t, 30);
    expect((await v.state(org)).state).toBe('locked'); // the retry runs in the background (I1)
    await vi.waitFor(async () => expect((await v.state(org)).state).toBe('ready'));
  });

  it('an unexpected wrapper error is reported as a generic KMS failure', async () => {
    const t = await setup();
    const org = await t.org('A');
    let plain = false;
    const w = fakeWrapper({ throwPlain: () => (plain ? 'boom SENTINEL' : null) });
    await kmsVault(t, org, w);
    plain = true;
    const s = await vaultOf(t, w).state(org);
    expect(s).toMatchObject({ state: 'locked', problem: 'KMS (aws) failed' });
    expect(JSON.stringify(s)).not.toContain('SENTINEL');
  });

  it('setup C works with a read-only key provider (ENVGUARD_ROOT_KEY set)', async () => {
    const t = await setup();
    const org = await t.org('A');
    await ready;
    const v = vaultOf(t, fakeWrapper(), new EnvKeyProvider(Buffer.from(newKey()).toString('base64')));
    const s = await v.startSetup(org, USER, 'kms', { emergencyBundle: false });
    await v.confirmSetup(org, USER, s.setupId, {});
    expect((await v.state(org)).state).toBe('ready');
  });

  it('without a wrapper a KMS vault is locked with a hint; envguard recover with the emergency bundle unlocks it via root.key', async () => {
    const t = await setup();
    const org = await t.org('A');
    const { bundle } = await kmsVault(t, org, fakeWrapper());
    const v = vaultOf(t);
    expect(await v.state(org)).toMatchObject({
      state: 'locked',
      problem: "This vault's root key is wrapped by KMS (aws) – it needs the Enterprise server with ENVGUARD_KMS, or envguard-server recover with the emergency bundle",
      lockReason: 'kms_not_configured',
    });
    expect(await vaultOf(t).recover(org, bundle)).toBe('written');
    expect(existsSync(t.keyFile)).toBe(true);
    expect((await v.state(org)).state).toBe('ready');
  });

  it('unlockedFrom: kms normally; file with the KMS problem when a leftover root.key unlocks (I3), logged once', async () => {
    const t = await setup();
    const org = await t.org('A');
    let down = false;
    const w = fakeWrapper({ fail: () => (down ? 'AccessDenied' : null) });
    const { bundle } = await kmsVault(t, org, w);
    expect(await vaultOf(t, w).state(org)).toMatchObject({ state: 'ready', unlockedFrom: 'kms', kmsProblem: null });
    expect(await vaultOf(t).recover(org, bundle)).toBe('written');
    down = true;
    const v = vaultOf(t, w);
    expect(await v.state(org)).toMatchObject({ state: 'ready', unlockedFrom: 'file', kmsProblem: 'AccessDenied' });
    expect(await v.state(org)).toMatchObject({ state: 'ready', unlockedFrom: 'file', kmsProblem: 'AccessDenied' });
    expect(t.logs.filter((l) => l.includes('not through the KMS'))).toEqual([`envguard-server: the KMS vault unlocked from ${t.keyProvider.describe()}, not through the KMS: AccessDenied`]);
    // a provider mismatch falls back to the file too
    expect(await vaultOf(t, fakeWrapper({ provider: 'transit' })).state(org)).toMatchObject({ state: 'ready', unlockedFrom: 'file', kmsProblem: expect.stringContaining('wrapped by aws') });
  });

  it('revoking KMS access while running keeps the vault unlocked until restart', async () => {
    const t = await setup();
    const org = await t.org('A');
    let revoked = false;
    const w = fakeWrapper({ fail: () => (revoked ? 'AccessDenied' : null) });
    await kmsVault(t, org, w);
    const v = vaultOf(t, w);
    expect((await v.state(org)).state).toBe('ready');
    revoked = true;
    later(t, 3600);
    expect((await v.state(org)).state).toBe('ready');
    expect((await vaultOf(t, w).state(org)).state).toBe('locked');
  });

  it('kmsWrap moves a bundle vault to KMS without re-encrypting values', async () => {
    const t = await setup();
    const org = await t.org('A');
    const p = await t.createProject('shop', org);
    const a = vaultOf(t);
    const s = await a.startSetup(org, USER);
    await a.confirmSetup(org, USER, s.setupId, answersFor(s));
    await a.enableProject(org, p.id);
    await a.write(org, p.id, 'prod', 'payments/gateway', SECRET, null);
    const w = fakeWrapper();
    expect(await codeOf(a.kmsWrap(org))).toMatch(/^409 kms_not_configured/);
    expect(await vaultOf(t, w).kmsWrap(org)).toEqual({ from: 'bundle', provider: 'aws', keyRef: 'fake-key-1' });
    expect(await configOf(t, org)).toMatchObject({ backupMethod: 'kms', kmsProvider: 'aws', kmsKeyRef: 'fake-key-1', emergencyBundle: true });
    expect(existsSync(t.keyFile)).toBe(true); // the server never deletes root.key itself
    unlinkSync(t.keyFile);
    expect((await vaultOf(t, w).read(org, p.id, 'prod', 'payments/gateway'))?.value).toBe(SECRET);
  });

  it('kmsWrap with a new keyRef of the same provider rewraps; with the vault locked it explains recover', async () => {
    const t = await setup();
    const org = await t.org('A');
    await kmsVault(t, org, fakeWrapper({ keyRef: 'old' }), false);
    const next = fakeWrapper({ keyRef: 'new' });
    expect(await vaultOf(t, next).kmsWrap(org)).toEqual({ from: 'kms', provider: 'aws', keyRef: 'new' });
    expect(await configOf(t, org)).toMatchObject({ backupMethod: 'kms', kmsKeyRef: 'new', emergencyBundle: false });
    expect((await vaultOf(t, fakeWrapper({ keyRef: 'unrelated' })).state(org)).state).toBe('ready'); // unwraps with the ref from the database
    // another provider cannot unwrap the old blob: unlock first
    expect(await codeOf(vaultOf(t, fakeWrapper({ provider: 'transit' })).kmsWrap(org))).toBe(
      '423 vault_locked: The vault is locked – unlock it first with envguard-server recover and the recovery key or emergency bundle (a KMS vault without a bundle cannot change its KMS provider)',
    );
  });
});

describe('vault KMS over HTTP', () => {
  type Lic = 'valid' | 'grace' | 'expired' | 'none';
  /** An Enterprise-ish extension whose licence and wrapper the test controls. */
  async function world(wrapper: KeyWrapper | null = fakeWrapper(), state: Lic = 'valid') {
    const lic = { state };
    const extension: ServerExtension = {
      edition: () => (lic.state === 'none' ? { edition: 'community' } : { edition: 'enterprise', license: { state: lic.state } }),
      keyWrapper: () => wrapper,
    };
    const t = await setup(undefined, undefined, { extension });
    const orgId = await t.org('A');
    const a = await admin(t, orgId);
    const b = browser(t);
    await b.login(a.email, a.password, code(a.secret, t.clock.now));
    const reauth = async () => {
      later(t, 31);
      expect((await b.req('POST', '/api/v1/auth/reauth', { code: code(a.secret, t.clock.now) })).status).toBe(200);
    };
    return { ...t, orgId, a, b, lic, extension, reauth };
  }

  it('POST setup/start kms: 403 enterprise_required without a licence, 403 license_expired after expiry, works in grace', async () => {
    const t = await world(fakeWrapper(), 'none');
    await t.reauth();
    const start = () => t.b.req('POST', '/api/v1/vault/setup/start', { method: 'kms' });
    let r = await start();
    expect([r.status, r.json.code]).toEqual([403, 'enterprise_required']);
    t.lic.state = 'expired';
    r = await start();
    expect([r.status, r.json.code]).toEqual([403, 'license_expired']);
    t.lic.state = 'grace';
    r = await start();
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ method: 'kms', kms: 'fake aws key fake-key-1', emergencyBundle: true });
    expect((await t.b.req('POST', '/api/v1/vault/setup/start', { method: 'nope' })).status).toBe(400);
    expect((await t.b.req('POST', '/api/v1/vault/setup/start', { method: 'kms', emergencyBundle: 'yes' })).status).toBe(400);
    const none = await world(null);
    await none.reauth();
    r = await none.b.req('POST', '/api/v1/vault/setup/start', { method: 'kms' });
    expect([r.status, r.json.code]).toEqual([409, 'kms_not_configured']);
  });

  it('a KMS vault still unlocks with an expired or missing licence', async () => {
    const t = await world();
    await t.reauth();
    const s = await t.b.req('POST', '/api/v1/vault/setup/start', { method: 'kms', emergencyBundle: false });
    expect((await t.b.req('POST', '/api/v1/vault/setup/confirm', { setupId: s.json.setupId })).status).toBe(200);
    expect(await t.db.select({ a: auditEvents.action, k: auditEvents.key }).from(auditEvents).where(eq(auditEvents.action, 'vault.setup'))).toEqual([{ a: 'vault.setup', k: 'aws fake-key-1' }]);
    const app = createApp({
      db: t.db, sql: t.pg, now: () => t.clock.now, log: () => {}, keyProvider: t.keyProvider, sendBlobs: t.sendBlobs, serverKey: t.serverKey,
      extension: { ...t.extension, edition: () => ({ edition: 'community' }) },
    });
    const b2 = browser({ app });
    later(t, 31); // the TOTP code of the first login is spent
    expect((await b2.login(t.a.email, t.a.password, code(t.a.secret, t.clock.now))).status).toBe(200);
    const st = await b2.req('GET', '/api/v1/vault');
    expect(st.json).toMatchObject({ state: 'ready', backupMethod: 'kms', provider: 'aws KMS · fake-key-1', kms: { provider: 'aws', keyRef: 'fake-key-1' }, emergencyBundle: false });
    expect(st.json.kmsSetup).toMatchObject({ available: false, reason: 'enterprise_required' });
  });

  it('GET /api/v1/vault shows kms, emergencyBundle and kmsSetup only to admins', async () => {
    const t = await world();
    await t.reauth();
    const s = await t.b.req('POST', '/api/v1/vault/setup/start', { method: 'kms' });
    const answers = Object.fromEntries((s.json.ask as number[]).map((i) => [String(i), bundleGroups(s.json.bundle)[i - 1]]));
    await t.b.req('POST', '/api/v1/vault/setup/confirm', { setupId: s.json.setupId, answers });
    const adminView = (await t.b.req('GET', '/api/v1/vault')).json;
    expect(adminView).toMatchObject({ kms: { provider: 'aws', keyRef: 'fake-key-1' }, emergencyBundle: true, kmsSetup: { available: true, reason: null, describe: 'fake aws key fake-key-1' } });
    const mu = await admin(t, t.orgId, { role: 'maintainer', email: 'm@example.com' });
    const m = browser(t);
    await m.login(mu.email, mu.password, code(mu.secret, t.clock.now));
    const other = (await m.req('GET', '/api/v1/vault')).json;
    expect(other).toMatchObject({ state: 'ready', backupMethod: 'kms', kms: null, emergencyBundle: null, kmsSetup: { available: false, reason: null, describe: null }, provider: null, problem: null });
    // reasons for an admin
    t.lic.state = 'expired';
    expect((await t.b.req('GET', '/api/v1/vault')).json.kmsSetup).toMatchObject({ available: false, reason: 'license_expired' });
  });

  it('kmsSetup says kms_not_configured, and kms_misconfigured with the reason from describe()', async () => {
    const none = await world(null);
    expect((await none.b.req('GET', '/api/v1/vault')).json.kmsSetup).toEqual({ available: false, reason: 'kms_not_configured', describe: null });
    const bad = { ...fakeWrapper(), misconfigured: true, describe: () => 'ENVGUARD_KMS_KEY is missing' } as KeyWrapper;
    const t = await world(bad);
    expect((await t.b.req('GET', '/api/v1/vault')).json.kmsSetup).toEqual({ available: false, reason: 'kms_misconfigured', describe: 'ENVGUARD_KMS_KEY is missing' });
  });

  it('GET /api/v1/vault: unlockedFrom and kmsProblem only for admins, lockReason for everyone; nothing secret leaks', async () => {
    const t = await world();
    await t.reauth();
    const s = await t.b.req('POST', '/api/v1/vault/setup/start', { method: 'kms' });
    const key = Buffer.from(decodeBundle(s.json.bundle)).toString('base64');
    const answers = Object.fromEntries((s.json.ask as number[]).map((i) => [String(i), bundleGroups(s.json.bundle)[i - 1]]));
    await t.b.req('POST', '/api/v1/vault/setup/confirm', { setupId: s.json.setupId, answers });
    expect((await t.b.req('GET', '/api/v1/vault')).json).toMatchObject({ state: 'ready', unlockedFrom: 'kms', kmsProblem: null, lockReason: null });
    const wrapped = ((await configOf(t, t.orgId)) as typeof vaultConfig.$inferSelect).wrappedRootKey as string;
    const mu = await admin(t, t.orgId, { role: 'maintainer', email: 'm@example.com' });
    // a leftover root.key (after recover) and a fresh server whose KMS throws an unexpected error
    expect(await vaultOf(t).recover(t.orgId, s.json.bundle)).toBe('written');
    const mk = (w: KeyWrapper) =>
      createApp({ db: t.db, sql: t.pg, now: () => t.clock.now, log: (l) => t.logs.push(l), keyProvider: t.keyProvider, sendBlobs: t.sendBlobs, serverKey: t.serverKey, extension: { ...t.extension, keyWrapper: () => w } });
    const seen: string[] = [];
    const as = async (app: ReturnType<typeof mk>, u: { email: string; password: string; secret: string }) => {
      const b = browser({ app });
      later(t, 31);
      await b.login(u.email, u.password, code(u.secret, t.clock.now));
      const r = (await b.req('GET', '/api/v1/vault')).json;
      seen.push(...b.seen);
      return r;
    };
    let app = mk(fakeWrapper({ throwPlain: () => 'SENTINEL' }));
    expect(await as(app, t.a)).toMatchObject({ state: 'ready', unlockedFrom: 'file', kmsProblem: 'KMS (aws) failed', lockReason: null });
    expect(await as(app, mu)).toMatchObject({ state: 'ready', unlockedFrom: null, kmsProblem: null });
    expect(t.logs.filter((l) => l.includes('not through the KMS'))).toEqual([`envguard-server: the KMS vault unlocked from ${t.keyProvider.describe()}, not through the KMS: KMS (aws) failed`]);
    // locked: the machine reason is not secret, the text stays admin-only
    unlinkSync(t.keyFile);
    app = mk(fakeWrapper({ fail: () => 'AccessDenied' }));
    expect(await as(app, mu)).toMatchObject({ state: 'locked', problem: null, lockReason: 'kms_unavailable', unlockedFrom: null });
    expect(await as(app, t.a)).toMatchObject({ state: 'locked', problem: 'AccessDenied', lockReason: 'kms_unavailable' });
    const everything = JSON.stringify([t.responses, t.b.seen, seen, t.logs, await t.db.select().from(auditEvents)]);
    for (const secret of [key, wrapped, 'SENTINEL']) expect(everything).not.toContain(secret);
  });

  it('a failing KMS during confirm answers 502 kms_unavailable with the KmsError text in error', async () => {
    const t = await world(fakeWrapper({ fail: () => 'AccessDenied' }));
    await t.reauth();
    const s = await t.b.req('POST', '/api/v1/vault/setup/start', { method: 'kms', emergencyBundle: false });
    const r = await t.b.req('POST', '/api/v1/vault/setup/confirm', { setupId: s.json.setupId });
    expect([r.status, r.json.code, r.json.error]).toEqual([502, 'kms_unavailable', 'AccessDenied']);
  });

  it('no API response, log line or audit row contains the root key, the wrapped blob or the KMS failure details', async () => {
    let plain = false;
    const t = await world(fakeWrapper({ throwPlain: () => (plain ? 'SENTINEL' : null) }));
    await t.reauth();
    const s = await t.b.req('POST', '/api/v1/vault/setup/start', { method: 'kms' });
    const key = Buffer.from(decodeBundle(s.json.bundle)).toString('base64');
    const answers = Object.fromEntries((s.json.ask as number[]).map((i) => [String(i), bundleGroups(s.json.bundle)[i - 1]]));
    plain = true;
    expect((await t.b.req('POST', '/api/v1/vault/setup/confirm', { setupId: s.json.setupId, answers })).json).toMatchObject({ code: 'kms_unavailable', error: 'KMS (aws) failed' });
    plain = false;
    expect((await t.b.req('POST', '/api/v1/vault/setup/confirm', { setupId: s.json.setupId, answers })).status).toBe(200);
    const wrapped = (await configOf(t, t.orgId)) as typeof vaultConfig.$inferSelect;
    // a fresh server whose KMS throws plain errors, then a KmsError: both only as the generic / KmsError text in `problem`
    const mk = (w: KeyWrapper) =>
      createApp({ db: t.db, sql: t.pg, now: () => t.clock.now, log: (l) => t.logs.push(l), keyProvider: t.keyProvider, sendBlobs: t.sendBlobs, serverKey: t.serverKey, extension: { ...t.extension, keyWrapper: () => w } });
    const seen: string[] = [];
    const probe = async (w: KeyWrapper) => {
      const b = browser({ app: mk(w) });
      later(t, 31);
      await b.login(t.a.email, t.a.password, code(t.a.secret, t.clock.now));
      const r = (await b.req('GET', '/api/v1/vault')).json;
      seen.push(...b.seen);
      return r;
    };
    expect(await probe(fakeWrapper({ throwPlain: () => 'SENTINEL' }))).toMatchObject({ state: 'locked', problem: 'KMS (aws) failed' });
    expect(await probe(fakeWrapper({ fail: () => 'AccessDenied' }))).toMatchObject({ state: 'locked', problem: 'AccessDenied' }); // safe by definition
    const everything = JSON.stringify([t.responses, t.b.seen, seen, t.logs, await t.db.select().from(auditEvents)]);
    for (const secret of [key, wrapped.wrappedRootKey as string, 'SENTINEL']) expect(everything).not.toContain(secret);
  });
});
