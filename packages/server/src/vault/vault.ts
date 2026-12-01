/**
 * The vault (docs/ANALYSIS.md → Vault na API kľúče a secrets; decision 10).
 * States: disabled (no setup yet) · locked (configured, but the root key is missing or does not match the check value)
 * · ready. A root key is used only after its backup was confirmed; until then it lives only in this process.
 */
import { createHmac, randomBytes, randomInt } from 'node:crypto';
import { and, desc, eq, max } from 'drizzle-orm';
import { createFingerprinter } from '@envguardhq/core';
import type { Db } from '../db/client.js';
import { projects, vaultConfig, vaultKeys, vaultValues } from '../db/schema.js';
import { aad, bundleGroups, encodeBundle, keyCheck, keyFromRecoveryText, newKey, open, ready, seal, splitKey, THRESHOLD, wipe } from './crypto.js';
import { ENV } from '../http.js';
import { KmsError, type KeyProvider, type KeyWrapper, type KmsProvider } from './keys.js';

/**
 * SEC-06: one fingerprint key per environment, derived from the project's fingerprint_key (hex-decoded, 32 bytes):
 * HMAC-SHA256(project key, "envguard:v1:fingerprint:" + env). The CLI gets only its environment's key, so a staging
 * token cannot fingerprint (or dictionary-test) prod values. Returned as bytes; the API sends it as hex.
 */
export function envFingerprintKey(projectKeyHex: string, env: string): Buffer {
  return createHmac('sha256', Buffer.from(projectKeyHex, 'hex')).update(`envguard:v1:fingerprint:${env}`).digest();
}

export class VaultError extends Error {
  constructor(
    readonly status: 400 | 404 | 409 | 410 | 423 | 502,
    message: string,
    /** Machine-readable, for the web (see http.ts STATUS_CODES for the fallback). */
    readonly code?: string,
    /** Extra JSON fields for the web's `code_<code>` text, e.g. { groups: [1, 6] }. Never a key or value. */
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export type VaultState = 'disabled' | 'locked' | 'ready';
const SETUP_TTL_MS = 15 * 60_000;
const SETUP_ATTEMPTS = 5;
// ponytail: a locked KMS vault retries the unwrap at most once per 30 s (fixed, no backoff) – after a KMS outage it stays locked up to 30 s longer; make it configurable if that or a KMS rate limit ever matters
const KMS_RETRY_MS = 30_000;
type Method = 'bundle' | 'shamir' | 'kms';
type Config = typeof vaultConfig.$inferSelect;
/** Why a KMS vault is locked – a machine reason for the web (not secret, unlike `problem`). */
export type LockReason = 'kms_unavailable' | 'kms_provider_mismatch' | 'kms_not_configured' | 'kms_misconfigured' | 'kms_key_mismatch';
type KmsFailure = { problem?: string | undefined; reason?: LockReason | undefined };
type Unwrap = KmsFailure & { at: number; pending?: Promise<void> | undefined };
export interface StateInfo {
  state: VaultState;
  config?: Config;
  /** Admin-only text: why the vault is locked. */
  problem?: string;
  lockReason?: LockReason;
  /** KMS vault, unlocked: through the KMS or from the key file / ENVGUARD_ROOT_KEY (then kmsProblem says why not the KMS). */
  unlockedFrom?: 'kms' | 'file';
  kmsProblem?: string | null;
}
export const PATH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

interface Pending {
  organizationId: string;
  userId: string;
  key: Uint8Array;
  method: Method;
  /** Option A always; with C only when the admin keeps an emergency bundle (then confirmed like A). */
  emergencyBundle: boolean;
  bundle: string;
  shares: string[];
  ask: number[];
  expires: number;
  attempts: number;
}

export class Vault {
  // ponytail: pending setups live in this process – with several server instances, finish the setup on the same one
  private pending = new Map<string, Pending>();
  private root: Uint8Array | null = null;
  /** How this.root was unlocked, and the KMS failure at that moment (a snapshot – a later retry does not change it). */
  private unlockedFrom: 'kms' | 'file' = 'file';
  private kmsProblem: string | null = null;
  /** Per organization: the last KMS unwrap attempt, its failure and the attempt in flight (shared by concurrent calls). */
  private unwraps = new Map<string, Unwrap>();

  constructor(
    private readonly db: Db,
    readonly provider: KeyProvider,
    private readonly now: () => Date,
    /** Backup C (Enterprise): wraps the root key with an external KMS. */
    readonly wrapper: KeyWrapper | null = null,
    private readonly log: (line: string) => void = () => {},
  ) {}

  private unlock(key: Uint8Array, from: 'kms' | 'file', kmsProblem: string | null = null) {
    this.root = key;
    this.unlockedFrom = from;
    this.kmsProblem = kmsProblem;
  }

  private readyState(config: Config): StateInfo {
    return { state: 'ready', config, ...(config.backupMethod === 'kms' ? { unlockedFrom: this.unlockedFrom, kmsProblem: this.kmsProblem } : {}) };
  }

  async config(organizationId: string) {
    const [row] = await this.db.select().from(vaultConfig).where(eq(vaultConfig.organizationId, organizationId)).limit(1);
    return row;
  }

  /** Re-reads the provider while locked, so `envguard-server recover` takes effect without a restart. */
  async state(organizationId: string): Promise<StateInfo> {
    await ready;
    const config = await this.config(organizationId);
    if (!config) return { state: 'disabled' };
    if (this.root && keyCheck(this.root) === config.keyCheck) return this.readyState(config);
    // backup C: the KMS first; its failure is the reason shown, unless the file/env fallback below unlocks
    const kms = config.backupMethod === 'kms';
    const failure: KmsFailure = kms ? await this.unwrapRoot(config) : {};
    if (this.root && keyCheck(this.root) === config.keyCheck) return this.readyState(config);
    const locked = (problem: string): StateInfo => ({ state: 'locked', config, problem: failure.problem ?? problem, ...(failure.reason ? { lockReason: failure.reason } : {}) });
    let key: Uint8Array | null;
    try {
      key = this.provider.read();
    } catch (e) {
      return locked((e as Error).message);
    }
    if (!key) {
      return locked(
        kms
          ? `This vault's root key is wrapped by KMS (${config.kmsProvider}) – it needs the Enterprise server with ENVGUARD_KMS, or envguard-server recover with the emergency bundle`
          : `Root key not found (${this.provider.describe()}) – run envguard-server recover`,
      );
    }
    if (keyCheck(key) !== config.keyCheck) return locked('The root key does not match this database – never used; run envguard-server recover with the right key');
    this.unlock(key, 'file', failure.problem ?? null);
    // I3: the operator may believe the KMS is the only way in – say once that it is not
    if (kms) this.log(`envguard-server: the KMS vault unlocked from ${this.provider.describe()}, not through the KMS${failure.problem ? `: ${failure.problem}` : ''}`);
    return this.readyState(config);
  }

  /**
   * Tries the KMS (at most once per KMS_RETRY_MS while locked, one attempt in flight per organization); sets this.root
   * on success, returns the failure otherwise. Only the very first attempt is awaited: later retries run in the
   * background and callers get the last failure at once, so a hanging KMS never holds every vault request.
   */
  private async unwrapRoot(config: Config): Promise<KmsFailure> {
    const w = this.wrapper;
    if (!w) return { reason: 'kms_not_configured' };
    // a misconfigured wrapper's provider is a guess (an unknown ENVGUARD_KMS value) – its own reason wins over a mismatch
    if (!w.misconfigured && w.provider !== config.kmsProvider) {
      return { problem: `This vault is wrapped by ${config.kmsProvider}, the server is set up for ${w.provider} – run envguard-server recover with the emergency bundle`, reason: 'kms_provider_mismatch' };
    }
    const org = config.organizationId;
    let u = this.unwraps.get(org);
    if (!u?.pending && (!u || this.now().getTime() - u.at >= KMS_RETRY_MS)) {
      const next: Unwrap = { at: this.now().getTime(), problem: u?.problem, reason: u?.reason };
      this.unwraps.set(org, next);
      // .finally runs after the assignment, even when unwrap throws synchronously
      next.pending = (async () => {
        try {
          const key = await w.unwrap(config.wrappedRootKey as string, config.kmsKeyRef as string, { organizationId: org });
          if (keyCheck(key) === config.keyCheck) {
            this.unlock(key, 'kms');
            next.problem = next.reason = undefined;
          } else {
            wipe(key);
            next.problem = 'The KMS-wrapped root key does not match this database';
            next.reason = 'kms_key_mismatch';
          }
        } catch (e) {
          next.problem = kmsMessage(e, w.provider);
          next.reason = w.misconfigured ? 'kms_misconfigured' : 'kms_unavailable';
        }
      })().finally(() => {
        next.pending = undefined;
      });
      u = next;
    }
    // no earlier failure = the first attempt since start: wait for it; otherwise answer with the last failure now
    if (u.problem === undefined) await u.pending;
    return { problem: u.problem, reason: u.reason };
  }

  /** wrap → unwrap → compare: the only way a KMS-wrapped root key reaches the database. */
  private async wrapVerified(w: KeyWrapper, key: Uint8Array, organizationId: string): Promise<string> {
    let match: boolean;
    let wrapped: string;
    try {
      wrapped = await w.wrap(key, { organizationId });
      const back = await w.unwrap(wrapped, w.keyRef, { organizationId });
      match = keyCheck(back) === keyCheck(key);
      wipe(back);
    } catch (e) {
      throw new VaultError(502, kmsMessage(e, w.provider), 'kms_unavailable');
    }
    if (!match) throw new VaultError(409, `The KMS (${w.provider}) did not return the key it wrapped – nothing was stored`, 'kms_roundtrip_mismatch');
    return wrapped;
  }

  private async rootKey(organizationId: string): Promise<Uint8Array> {
    const s = await this.state(organizationId);
    if (s.state === 'disabled') throw new VaultError(409, 'The vault is not set up yet (System → Vault)', 'vault_not_set_up');
    if (s.state === 'locked' || !this.root) throw new VaultError(423, 'The vault is locked – the root key is missing or does not match (an administrator sees why in System → Vault)', 'vault_locked');
    return this.root;
  }

  // --- setup: A = recovery bundle, B = 5 Shamir shares (any 3 rebuild the key), C = KMS (+ optional emergency bundle) ---
  async startSetup(organizationId: string, userId: string, method: Method = 'bundle', opts: { emergencyBundle?: boolean } = {}) {
    await ready;
    if (await this.config(organizationId)) throw new VaultError(409, 'The vault is already set up – a root key is never replaced', 'vault_already_set_up');
    if (method === 'kms') {
      if (!this.wrapper) throw notConfigured();
    } else {
      if (this.provider.kind !== 'file' || !this.provider.create) throw new VaultError(409, `Setup needs a key file; ${this.provider.describe()} is read-only`, 'key_provider_read_only');
      if (this.provider.read()) throw new VaultError(409, `A root key file already exists (${this.provider.describe()}) – it is never overwritten; use envguard-server recover`, 'key_file_exists');
    }
    for (const [id, p] of this.pending) if (p.organizationId === organizationId) this.pending.delete(id);
    const key = newKey();
    const bundle = encodeBundle(key);
    const groups = bundleGroups(bundle).length;
    const a = randomInt(1, groups + 1);
    let b = randomInt(1, groups + 1);
    while (b === a) b = randomInt(1, groups + 1);
    const setupId = randomBytes(18).toString('base64url');
    const ask = [a, b].sort((x, y) => x - y);
    const shares = method === 'shamir' ? await splitKey(key) : [];
    const emergencyBundle = method === 'kms' ? (opts.emergencyBundle ?? true) : method === 'bundle';
    this.pending.set(setupId, { organizationId, userId, key, method, emergencyBundle, bundle, shares, ask, expires: this.now().getTime() + SETUP_TTL_MS, attempts: 0 });
    if (method === 'kms') return { setupId, method, kms: this.wrapper?.describe() as string, emergencyBundle, ...(emergencyBundle ? { bundle, ask } : {}) };
    return method === 'shamir' ? { setupId, method, shares, threshold: THRESHOLD } : { setupId, method, bundle, ask };
  }

  /**
   * Proof that the backup exists, only then the key is stored and used:
   * A – the admin retypes two groups of the bundle; B – three of the five shares are entered back;
   * C – a wrap → unwrap round trip through the KMS (plus the groups when an emergency bundle is kept).
   */
  async confirmSetup(organizationId: string, userId: string, setupId: string, answers: Record<string, string>, sharesText?: string) {
    const p = this.pending.get(setupId);
    if (!p || p.organizationId !== organizationId || p.userId !== userId || p.expires < this.now().getTime()) {
      this.pending.delete(setupId);
      throw new VaultError(410, 'This setup expired – start again (a new key will be generated)', 'setup_expired');
    }
    let ok = true;
    if (p.method === 'shamir') {
      ok = await keyFromRecoveryText(sharesText ?? '').then((k) => keyCheck(k) === keyCheck(p.key), () => false);
    } else if (p.emergencyBundle) {
      const groups = bundleGroups(p.bundle);
      ok = p.ask.every((i) => (answers[String(i)] ?? '').toUpperCase().replace(/\s/g, '') === groups[i - 1]);
    }
    if (!ok) {
      p.attempts += 1;
      if (p.attempts >= SETUP_ATTEMPTS) {
        this.pending.delete(setupId);
        wipe(p.key);
        throw new VaultError(410, 'Too many wrong attempts – start again (a new key will be generated)', 'setup_attempts_exceeded');
      }
      if (p.method === 'shamir') throw new VaultError(400, `Enter ${THRESHOLD} of the shares exactly as shown`, 'setup_shares_mismatch', { threshold: THRESHOLD });
      throw new VaultError(400, `The groups ${p.ask.join(' and ')} do not match the recovery key`, 'setup_answer_mismatch', { groups: p.ask });
    }
    if (await this.config(organizationId)) throw new VaultError(409, 'The vault is already set up', 'vault_already_set_up');
    if (p.method === 'kms') {
      // nothing goes to a file; a failure keeps the pending setup, so the admin can retry with the same key
      if (!this.wrapper) throw notConfigured();
      const wrappedRootKey = await this.wrapVerified(this.wrapper, p.key, organizationId);
      await this.db.insert(vaultConfig).values({
        organizationId,
        backupMethod: 'kms',
        keyCheck: keyCheck(p.key),
        kmsProvider: this.wrapper.provider,
        kmsKeyRef: this.wrapper.keyRef,
        wrappedRootKey,
        emergencyBundle: p.emergencyBundle,
        confirmedAt: this.now(),
        createdByUserId: userId,
      });
      this.pending.delete(setupId);
      this.unlock(p.key, 'kms');
      return;
    }
    const provider = this.provider;
    if (!provider.create || !provider.remove) throw new VaultError(409, 'This key provider cannot store keys', 'key_provider_read_only');
    provider.create(p.key);
    try {
      await this.db.insert(vaultConfig).values({ organizationId, backupMethod: p.method, keyCheck: keyCheck(p.key), confirmedAt: this.now(), createdByUserId: userId });
    } catch (e) {
      provider.remove(); // never leave a key file without its database row
      throw e;
    }
    this.pending.delete(setupId);
    this.unlock(p.key, 'file');
  }

  /** Checks a bundle against the check value without changing anything (the regular recovery drill). */
  async recoveryTest(organizationId: string, bundle: string): Promise<void> {
    await ready;
    const config = await this.config(organizationId);
    if (!config) throw new VaultError(409, 'The vault is not set up yet', 'vault_not_set_up');
    if (config.backupMethod === 'kms' && !config.emergencyBundle) throw new VaultError(409, 'This vault has no emergency bundle – its backup is the KMS', 'no_emergency_bundle');
    let key: Uint8Array;
    try {
      key = await keyFromRecoveryText(bundle);
    } catch (e) {
      throw new VaultError(400, (e as Error).message, 'recovery_key_invalid');
    }
    const match = keyCheck(key) === config.keyCheck;
    wipe(key);
    if (!match) throw new VaultError(400, 'This recovery key does not belong to this vault', 'recovery_key_mismatch');
    await this.db.update(vaultConfig).set({ lastRecoveryTestAt: this.now() }).where(eq(vaultConfig.organizationId, organizationId));
  }

  /** envguard-server recover: a verified key is written to the key file. A different existing key file is refused. */
  async recover(organizationId: string, bundle: string): Promise<'written' | 'already'> {
    await ready;
    const config = await this.config(organizationId);
    if (!config) throw new VaultError(409, 'This database has no vault to recover', 'vault_not_set_up');
    const key = await keyFromRecoveryText(bundle);
    if (keyCheck(key) !== config.keyCheck) throw new VaultError(400, 'This recovery key does not belong to this database (check value differs – or the shares are from different setups)', 'recovery_key_mismatch');
    let existing: Uint8Array | null = null;
    try {
      existing = this.provider.read();
    } catch {
      throw new VaultError(409, `The key file is damaged (${this.provider.describe()}) – move it away first; it is never overwritten`, 'key_file_damaged');
    }
    if (existing) {
      if (keyCheck(existing) === config.keyCheck) return 'already';
      throw new VaultError(409, `A different root key is in ${this.provider.describe()} – move it away first; it is never overwritten`, 'key_file_exists');
    }
    if (!this.provider.create) throw new VaultError(409, `${this.provider.describe()} is read-only – put the key there yourself`, 'key_provider_read_only');
    this.provider.create(key);
    this.unlock(key, 'file');
    return 'written';
  }

  /**
   * envguard-server kms-wrap: A/B → C, or a new key (same provider) for a KMS vault. The root key comes from any unlock
   * path; values are not re-encrypted. root.key is never deleted here – that is up to the operator.
   */
  async kmsWrap(organizationId: string): Promise<{ from: Method; provider: KmsProvider; keyRef: string }> {
    const w = this.wrapper;
    if (!w) throw notConfigured();
    const root = await this.rootKey(organizationId).catch((e: unknown) => {
      throw e instanceof VaultError && e.status === 423
        ? new VaultError(423, 'The vault is locked – unlock it first with envguard-server recover and the recovery key or emergency bundle (a KMS vault without a bundle cannot change its KMS provider)', 'vault_locked')
        : e;
    });
    const config = (await this.config(organizationId)) as Config;
    const from = config.backupMethod as Method;
    const wrappedRootKey = await this.wrapVerified(w, root, organizationId);
    await this.db
      .update(vaultConfig)
      .set({ backupMethod: 'kms', kmsProvider: w.provider, kmsKeyRef: w.keyRef, wrappedRootKey, emergencyBundle: from === 'kms' ? config.emergencyBundle : true })
      .where(eq(vaultConfig.organizationId, organizationId));
    return { from, provider: w.provider, keyRef: w.keyRef };
  }

  // --- project keys and values ---------------------------------------------------------------------------------------
  async enableProject(organizationId: string, projectId: string) {
    await this.projectKey(organizationId, projectId, true);
    await this.db.update(projects).set({ vaultEnabledAt: this.now() }).where(and(eq(projects.organizationId, organizationId), eq(projects.id, projectId)));
  }

  private async projectKey(organizationId: string, projectId: string, create = false): Promise<{ key: Uint8Array; version: number }> {
    const root = await this.rootKey(organizationId);
    const [row] = await this.db
      .select()
      .from(vaultKeys)
      .where(and(eq(vaultKeys.organizationId, organizationId), eq(vaultKeys.projectId, projectId)))
      .orderBy(desc(vaultKeys.keyVersion))
      .limit(1);
    if (row) return { key: open(root, { ciphertext: row.wrappedKey, nonce: row.nonce }, aad.projectKey(organizationId, projectId, row.keyVersion)), version: row.keyVersion };
    if (!create) throw new VaultError(409, 'The vault is not enabled for this project', 'vault_not_enabled');
    const key = newKey();
    const wrapped = seal(root, key, aad.projectKey(organizationId, projectId, 1));
    await this.db.insert(vaultKeys).values({ organizationId, projectId, keyVersion: 1, wrappedKey: wrapped.ciphertext, nonce: wrapped.nonce });
    return { key, version: 1 };
  }

  private async keyFor(organizationId: string, projectId: string, version: number): Promise<Uint8Array> {
    const root = await this.rootKey(organizationId);
    const [row] = await this.db
      .select()
      .from(vaultKeys)
      .where(and(eq(vaultKeys.organizationId, organizationId), eq(vaultKeys.projectId, projectId), eq(vaultKeys.keyVersion, version)));
    if (!row) throw new Error(`Project key version ${version} is missing`);
    return open(root, { ciphertext: row.wrappedKey, nonce: row.nonce }, aad.projectKey(organizationId, projectId, version));
  }

  /** HMAC-SHA256 of the value with the environment's key – what snapshots and the vault list compare (never the value). */
  async fingerprint(organizationId: string, projectId: string, env: string, value: string): Promise<string> {
    const [p] = await this.db.select({ key: projects.fingerprintKey }).from(projects).where(and(eq(projects.organizationId, organizationId), eq(projects.id, projectId)));
    if (!p) throw new Error('Project not found');
    return (await createFingerprinter(Uint8Array.from(envFingerprintKey(p.key, env))))(value);
  }

  /**
   * Values written before SEC-06 carry a project-key fingerprint (scheme 1). When the vault is unlocked they are
   * recomputed with their environment's key; while it is locked they stay and are compared only with scheme-1 snapshots.
   */
  async upgradeFingerprints(organizationId: string, projectId: string): Promise<void> {
    if ((await this.state(organizationId)).state !== 'ready') return;
    const old = await this.db
      .select({ id: vaultValues.id, env: vaultValues.env, path: vaultValues.path, version: vaultValues.version })
      .from(vaultValues)
      .where(and(eq(vaultValues.organizationId, organizationId), eq(vaultValues.projectId, projectId), eq(vaultValues.fingerprintScheme, 1)));
    for (const r of old) {
      const plain = await this.read(organizationId, projectId, r.env, r.path, r.version);
      if (!plain) continue;
      const fingerprint = await this.fingerprint(organizationId, projectId, r.env, plain.value);
      await this.db.update(vaultValues).set({ fingerprint, fingerprintScheme: 2 }).where(and(eq(vaultValues.organizationId, organizationId), eq(vaultValues.id, r.id)));
    }
  }

  async write(organizationId: string, projectId: string, env: string, path: string, value: string, userId: string | null): Promise<{ version: number; fingerprint: string }> {
    if (!ENV.test(env)) throw new VaultError(400, 'Environment name: letters, digits, . _ -', 'invalid_env');
    if (!PATH.test(path)) throw new VaultError(400, 'Path: letters, digits and . _ / - (e.g. payments/gateway)', 'invalid_path');
    if (value.length > 64 * 1024) throw new VaultError(400, 'A vault value can have at most 64 KB', 'value_too_large');
    const { key, version: keyVersion } = await this.projectKey(organizationId, projectId);
    const [cur] = await this.db
      .select({ v: max(vaultValues.version) })
      .from(vaultValues)
      .where(and(eq(vaultValues.organizationId, organizationId), eq(vaultValues.projectId, projectId), eq(vaultValues.env, env), eq(vaultValues.path, path)));
    const version = (cur?.v ?? 0) + 1;
    const fingerprint = await this.fingerprint(organizationId, projectId, env, value);
    await this.db.insert(vaultValues).values({
      organizationId,
      projectId,
      env,
      path,
      version,
      keyVersion,
      fingerprint,
      fingerprintScheme: 2,
      createdByUserId: userId,
      ...seal(key, value, aad.value(organizationId, projectId, env, path, version)),
    });
    return { version, fingerprint };
  }

  /**
   * Four-eyes (Enterprise): a value waiting for approval, sealed with the project key like a stored value (never with
   * the server key), bound to the request id. Returns an opaque string for the request row.
   */
  async sealPending(organizationId: string, projectId: string, env: string, path: string, requestId: string, value: string): Promise<string> {
    if (value.length > 64 * 1024) throw new VaultError(400, 'A vault value can have at most 64 KB', 'value_too_large');
    const { key, version } = await this.projectKey(organizationId, projectId);
    return JSON.stringify({ keyVersion: version, ...seal(key, value, aad.pending(organizationId, projectId, env, path, requestId)) });
  }

  async openPending(organizationId: string, projectId: string, env: string, path: string, requestId: string, sealed: string): Promise<string> {
    const s = JSON.parse(sealed) as { keyVersion: number; ciphertext: string; nonce: string };
    const key = await this.keyFor(organizationId, projectId, s.keyVersion);
    return new TextDecoder().decode(open(key, s, aad.pending(organizationId, projectId, env, path, requestId)));
  }

  /** The plaintext of a value (latest or a given version), or null when there is none. */
  async read(organizationId: string, projectId: string, env: string, path: string, version?: number): Promise<{ value: string; version: number } | null> {
    const where = [eq(vaultValues.organizationId, organizationId), eq(vaultValues.projectId, projectId), eq(vaultValues.env, env), eq(vaultValues.path, path)];
    if (version !== undefined) where.push(eq(vaultValues.version, version));
    const [row] = await this.db.select().from(vaultValues).where(and(...where)).orderBy(desc(vaultValues.version)).limit(1);
    if (!row) return null;
    const key = await this.keyFor(organizationId, projectId, row.keyVersion);
    const plain = open(key, row, aad.value(organizationId, projectId, env, path, row.version));
    return { value: new TextDecoder().decode(plain), version: row.version };
  }
}

/** Admins see only a KmsError's own message; anything else from a wrapper may carry provider internals. */
const kmsMessage = (e: unknown, provider: KmsProvider) => (e instanceof KmsError ? e.message : `KMS (${provider}) failed`);
const notConfigured = () => new VaultError(409, 'This server has no KMS set up (ENVGUARD_KMS)', 'kms_not_configured');
