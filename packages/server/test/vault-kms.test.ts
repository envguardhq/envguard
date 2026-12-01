import { existsSync, unlinkSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { enterpriseWritable, type EditionInfo } from '../src/edition.js';
import { vaultConfig } from '../src/db/schema.js';
import { bundleGroups, decodeBundle, newKey, ready } from '../src/vault/crypto.js';
import { EnvKeyProvider, KmsError, type KeyProvider, type KeyWrapper } from '../src/vault/keys.js';
import { Vault, VaultError } from '../src/vault/vault.js';
import { fakeWrapper, setup } from './helpers.js';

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
const vaultOf = (t: T, wrapper: KeyWrapper | null = null, provider: KeyProvider = t.keyProvider) => new Vault(t.db, provider, () => t.clock.now, wrapper);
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
    expect((await v.state(org)).state).toBe('ready');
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
    expect(s).toMatchObject({ state: 'locked', problem: 'This vault is wrapped by transit, the server is set up for aws – run envguard-server recover with the emergency bundle' });
    expect(aws.calls.unwrap).toBe(0);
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
    expect((await v.state(org)).state).toBe('ready');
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
    });
    expect(await vaultOf(t).recover(org, bundle)).toBe('written');
    expect(existsSync(t.keyFile)).toBe(true);
    expect((await v.state(org)).state).toBe('ready');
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
      '423 vault_locked: unlock it first: run envguard-server recover with the emergency bundle (a vault without one cannot change its KMS provider)',
    );
  });
});
