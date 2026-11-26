/**
 * Forward-only migration runner (docs/ANALYSIS.md → Migrácie databázy) over the SQL files drizzle-kit generates.
 * - One instance at a time: session-level pg_advisory_lock on the dedicated connection passed in (never a pool).
 * - envguard_migrations stores a sha256 of every applied file; an edited, unknown or out-of-order file stops the start.
 * - Each migration runs in its own transaction with lock_timeout, so it fails rather than blocking the server for minutes.
 * ponytail: no support for migrations outside a transaction (CREATE INDEX CONCURRENTLY) – add a marker when one needs it.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** pg.Client / pg.PoolClient and PGlite both fit. */
export interface SqlClient {
  query<R = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: R[] }>;
}

export interface MigrationFile {
  name: string;
  checksum: string;
  statements: string[];
}

/** Next to the sources in the repo; in the Docker image (one bundled file) ENVGUARD_MIGRATIONS_DIR points to them. */
export const MIGRATIONS_DIR = process.env.ENVGUARD_MIGRATIONS_DIR ?? fileURLToPath(new URL('../../migrations/', import.meta.url));
const LOCK_KEY = 7_315_420_101; // arbitrary constant shared by all envguard-server instances

export class MigrationError extends Error {}

export function readMigrations(dir = MIGRATIONS_DIR): MigrationFile[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((name) => {
      const text = readFileSync(join(dir, name), 'utf8');
      const statements = text.split('--> statement-breakpoint').map((s) => s.trim()).filter(Boolean);
      return { name, checksum: createHash('sha256').update(text).digest('hex'), statements };
    });
}

export async function migrate(client: SqlClient, opts: { dir?: string; dryRun?: boolean; lockTimeout?: string } = {}): Promise<{ applied: string[]; pending: string[] }> {
  const files = readMigrations(opts.dir);
  await client.query('select pg_advisory_lock($1)', [LOCK_KEY]);
  try {
    const hasTable = (await client.query<{ r: string | null }>(`select to_regclass('envguard_migrations')::text as r`)).rows[0]?.r != null;
    if (!hasTable && !opts.dryRun) {
      await client.query('create table envguard_migrations (name text primary key, checksum text not null, applied_at timestamptz not null default now())');
    }
    const done = hasTable ? (await client.query<{ name: string; checksum: string }>('select name, checksum from envguard_migrations order by name')).rows : [];

    const byName = new Map(files.map((f) => [f.name, f]));
    for (const row of done) {
      const file = byName.get(row.name);
      if (!file) throw new MigrationError(`Database has migration ${row.name}, which this server does not know – the database is newer than this server`);
      if (file.checksum !== row.checksum) throw new MigrationError(`Migration ${row.name} was changed after it was applied – restore the original file and add a new migration instead`);
    }
    const last = done.at(-1)?.name;
    const pending = files.filter((f) => !done.some((d) => d.name === f.name));
    const early = last ? pending.find((f) => f.name < last) : undefined;
    if (early) throw new MigrationError(`Migration ${early.name} sorts before ${last}, which is already applied – rename it so it runs last`);

    if (opts.dryRun) return { applied: [], pending: pending.map((f) => f.name) };
    const applied: string[] = [];
    for (const file of pending) {
      await client.query('begin');
      try {
        await client.query(`set local lock_timeout = '${opts.lockTimeout ?? '5s'}'`);
        for (const statement of file.statements) await client.query(statement);
        await client.query('insert into envguard_migrations (name, checksum) values ($1, $2)', [file.name, file.checksum]);
        await client.query('commit');
      } catch (e) {
        await client.query('rollback');
        throw new MigrationError(`Migration ${file.name} failed: ${(e as Error).message}`);
      }
      applied.push(file.name);
    }
    return { applied, pending: [] };
  } finally {
    await client.query('select pg_advisory_unlock($1)', [LOCK_KEY]);
  }
}
