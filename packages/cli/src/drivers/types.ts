/** Storage abstraction (docs/ANALYSIS.md → EnvStoreDriver). Drivers only move text and guard atomicity. */
export interface ReadResult {
  text: string;
  /** opaque version token (SHA-256 of the bytes); never printed */
  etag: string;
  exists: boolean;
  mode?: number;
  /** not valid UTF-8 text: readable, but drivers refuse to rewrite it */
  binary?: boolean;
}

export interface WriteOptions {
  ifEtag: string;
  backup: boolean;
}

export interface EnvStoreDriver {
  describe(): string;
  read(): Promise<ReadResult>;
  /** Atomic write; takes the lock itself unless the caller already holds it via lock(). */
  write(text: string, opts: WriteOptions): Promise<{ etag: string; backupPath?: string }>;
  /** returns the release function */
  lock(): Promise<() => Promise<void>>;
  listBackups(): Promise<string[]>;
  restore(backupPath: string): Promise<void>;
}

/** Backups kept per file (docs/ANALYSIS.md → Postup zápisu, bod 6). */
export const KEEP_BACKUPS = 5;
/** A lock older than this is considered stale (crashed run). */
export const STALE_LOCK_MS = 10 * 60 * 1000;

/** `20261125T224100Z` – sortable, used in `.env.bak.<ts>`. */
export function backupStamp(d: Date): string {
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

export const ABSENT_ETAG = 'absent';
