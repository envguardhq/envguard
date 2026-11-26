/**
 * KeyProvider (docs/ANALYSIS.md → „Súbory a kľúče idú cez rozhrania BlobStore a KeyProvider“).
 * Community: a file with mode 0400 outside the database volume, or ENVGUARD_ROOT_KEY (read-only).
 * Enterprise later: KMS. A root key is never overwritten.
 */
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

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

export class FileKeyProvider implements KeyProvider {
  readonly kind = 'file';
  constructor(readonly path: string) {}
  read(): Uint8Array | null {
    if (!existsSync(this.path)) return null;
    const text = readFileSync(this.path, 'utf8').trim();
    const key = Buffer.from(text, 'base64');
    if (key.length !== 32) throw new Error(`Root key file ${this.path} is damaged (expected 32 bytes)`);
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
  constructor(private readonly value: string) {}
  read(): Uint8Array | null {
    const key = Buffer.from(this.value.trim(), 'base64');
    if (key.length !== 32) throw new Error('ENVGUARD_ROOT_KEY must be 32 bytes in base64');
    return new Uint8Array(key);
  }
  describe() {
    return 'environment variable ENVGUARD_ROOT_KEY';
  }
}

/** ENVGUARD_ROOT_KEY wins (read-only); otherwise ENVGUARD_ROOT_KEY_FILE or <ENVGUARD_DATA_DIR>/root.key. */
export function keyProviderFrom(env: Record<string, string | undefined>, cwd: string): KeyProvider {
  if (env.ENVGUARD_ROOT_KEY) return new EnvKeyProvider(env.ENVGUARD_ROOT_KEY);
  const dir = env.ENVGUARD_DATA_DIR ?? `${cwd}/data`;
  return new FileKeyProvider(env.ENVGUARD_ROOT_KEY_FILE ?? `${dir}/root.key`);
}
