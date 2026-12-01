/**
 * KeyProvider (docs/ANALYSIS.md → „Súbory a kľúče idú cez rozhrania BlobStore a KeyProvider“).
 * Community: a file with mode 0400 outside the database volume, or ENVGUARD_ROOT_KEY (read-only).
 * Enterprise: backup C wraps it with a KMS (KeyWrapper below). A root key is never overwritten.
 */
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { newKey } from './crypto.js';

export interface KeyProvider {
  readonly kind: 'file' | 'env';
  /** The stored root key, or null when there is none. */
  read(): Uint8Array | null;
  /** Stores a new root key; refuses when one exists. Only providers that can store keys have it. */
  create?(key: Uint8Array): void;
  /** Undo of create (e.g. the database row could not be written). */
  remove?(): void;
  describe(): string;
}

export const KMS_PROVIDERS = ['aws', 'transit', 'azure'] as const;
export type KmsProvider = (typeof KMS_PROVIDERS)[number];
export interface KmsContext {
  organizationId: string;
}
/** Wraps the root key with an external KMS (backup C). Enterprise supplies it through ServerExtension.keyWrapper. */
export interface KeyWrapper {
  readonly provider: KmsProvider;
  readonly keyRef: string;
  wrap(key: Uint8Array, ctx: KmsContext): Promise<string>;
  unwrap(wrapped: string, keyRef: string, ctx: KmsContext): Promise<Uint8Array>;
  describe(): string;
  /** Set by a wrapper built from invalid ENVGUARD_KMS settings: every call fails, describe() says why. */
  readonly misconfigured?: boolean;
}
/** A provider failure. message = safe for admins (no key, blob, token, response body). */
export class KmsError extends Error {
  constructor(readonly provider: KmsProvider, message: string) {
    super(message);
    this.name = 'KmsError';
  }
}

export class FileKeyProvider implements KeyProvider {
  readonly kind = 'file';
  constructor(readonly path: string) {}
  read(): Uint8Array | null {
    if (!existsSync(this.path)) return null;
    const text = readFileSync(this.path, 'utf8').trim();
    const key = Buffer.from(text, 'base64');
    if (key.length !== 32) throw new Error(`Key file ${this.path} is damaged (expected 32 bytes)`);
    return new Uint8Array(key);
  }
  create(key: Uint8Array): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, `${Buffer.from(key).toString('base64')}\n`, { mode: 0o400, flag: 'wx' });
    chmodSync(tmp, 0o400);
    try {
      linkSync(tmp, this.path); // fails if the key file exists – never overwritten
    } finally {
      unlinkSync(tmp);
    }
  }
  remove(): void {
    if (existsSync(this.path)) unlinkSync(this.path);
  }
  describe() {
    return `file ${this.path} (0400)`;
  }
}

export class EnvKeyProvider implements KeyProvider {
  readonly kind = 'env';
  constructor(private readonly value: string, private readonly name = 'ENVGUARD_ROOT_KEY') {}
  read(): Uint8Array | null {
    const key = Buffer.from(this.value.trim(), 'base64');
    if (key.length !== 32) throw new Error(`${this.name} must be 32 bytes in base64`);
    return new Uint8Array(key);
  }
  describe() {
    return `environment variable ${this.name}`;
  }
}

/** ENVGUARD_ROOT_KEY wins (read-only); otherwise ENVGUARD_ROOT_KEY_FILE or <ENVGUARD_DATA_DIR>/root.key. */
export function keyProviderFrom(env: Record<string, string | undefined>, cwd: string): KeyProvider {
  if (env.ENVGUARD_ROOT_KEY) return new EnvKeyProvider(env.ENVGUARD_ROOT_KEY);
  const dir = env.ENVGUARD_DATA_DIR ?? `${cwd}/data`;
  return new FileKeyProvider(env.ENVGUARD_ROOT_KEY_FILE ?? `${dir}/root.key`);
}

/**
 * Server key (QA-19): encrypts the TOTP secrets of local accounts. Unlike the vault root key it exists from the first
 * start: ENVGUARD_SERVER_KEY (base64, read-only) wins; otherwise ENVGUARD_SERVER_KEY_FILE or <ENVGUARD_DATA_DIR>/server.key,
 * created (0400) when missing. Lost key = nobody passes TOTP; `envguard-server reset-2fa --email E` is the way out.
 */
export function serverKeyFrom(env: Record<string, string | undefined>, cwd: string): { key: Uint8Array; describe: string } {
  if (env.ENVGUARD_SERVER_KEY) {
    const p = new EnvKeyProvider(env.ENVGUARD_SERVER_KEY, 'ENVGUARD_SERVER_KEY');
    return { key: p.read() as Uint8Array, describe: p.describe() };
  }
  const p = new FileKeyProvider(env.ENVGUARD_SERVER_KEY_FILE ?? `${env.ENVGUARD_DATA_DIR ?? `${cwd}/data`}/server.key`);
  let key = p.read();
  if (!key) {
    p.create(newKey());
    key = p.read() as Uint8Array;
  }
  return { key, describe: p.describe() };
}
