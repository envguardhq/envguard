import { cpSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';
import { freshPg } from './helpers.js';
import { MIGRATIONS_DIR, migrate, readMigrations } from '../src/db/migrate.js';
import { ensureAuditPartitions } from '../src/db/audit-partitions.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'eg-mig-'));
function copyMigrations(): string {
  const dir = tmp();
  cpSync(MIGRATIONS_DIR, dir, { recursive: true });
  return dir;
}
const exists = async (pg: PGlite, table: string) => (await pg.query<{ r: string | null }>('select to_regclass($1)::text as r', [table])).rows[0]?.r !== null;

describe('migrate', () => {
  it('applies all migrations once, a second run applies nothing', async () => {
    const pg = await freshPg();
    const first = await migrate(pg);
    expect(first.applied).toEqual(readMigrations().map((m) => m.name));
    expect(await exists(pg, 'manifests')).toBe(true);
    const second = await migrate(pg);
    expect(second).toEqual({ applied: [], pending: [] });
  });

  it('--dry-run lists pending migrations and changes nothing', async () => {
    const pg = await freshPg();
    const r = await migrate(pg, { dryRun: true });
    expect(r.applied).toEqual([]);
    expect(r.pending).toEqual(readMigrations().map((m) => m.name));
    expect(await exists(pg, 'manifests')).toBe(false);
    expect(await exists(pg, 'envguard_migrations')).toBe(false);
  });

  it('refuses to start when an applied migration was edited', async () => {
    const dir = copyMigrations();
    const pg = await freshPg();
    await migrate(pg, { dir });
    const file = join(dir, '0000_init.sql');
    writeFileSync(file, `${readFileSync(file, 'utf8')}\n-- edited later\n`);
    await expect(migrate(pg, { dir })).rejects.toThrow(/0000_init\.sql was changed after it was applied/);
    await expect(migrate(pg, { dir, dryRun: true })).rejects.toThrow(/changed after it was applied/);
  });

  it('refuses a database that is newer than this server', async () => {
    const pg = await freshPg();
    await migrate(pg);
    await pg.query(`insert into envguard_migrations (name, checksum) values ('9999_future.sql', 'x')`);
    await expect(migrate(pg)).rejects.toThrow(/9999_future\.sql.*newer than this server/);
  });

  it('refuses a new migration that sorts before an applied one', async () => {
    const dir = copyMigrations();
    writeFileSync(join(dir, '9998_b.sql'), 'create table b (organization_id uuid not null);');
    const pg = await freshPg();
    await migrate(pg, { dir });
    writeFileSync(join(dir, '9997_a.sql'), 'create table a (organization_id uuid not null);');
    await expect(migrate(pg, { dir })).rejects.toThrow(/9997_a\.sql.*before 9998_b\.sql/);
  });

  it('a failing migration is rolled back completely and not recorded', async () => {
    const dir = copyMigrations();
    writeFileSync(join(dir, '9999_bad.sql'), 'create table half (organization_id uuid not null);\n--> statement-breakpoint\nselect * from no_such_table;');
    const pg = await freshPg();
    await expect(migrate(pg, { dir })).rejects.toThrow(/9999_bad\.sql/);
    expect(await exists(pg, 'manifests')).toBe(true); // the real migrations committed on their own
    expect(await exists(pg, 'half')).toBe(false);
    const rows = await pg.query<{ name: string }>('select name from envguard_migrations order by name');
    expect(rows.rows.map((r) => r.name)).toEqual(readMigrations().map((m) => m.name)); // 9999_bad not recorded
    const locks = await pg.query(`select 1 from pg_locks where locktype = 'advisory'`);
    expect(locks.rows).toEqual([]); // the lock is released after a failure
  });

  it('every tenant table has organization_id first in every index; no PG enums', async () => {
    const pg = await freshPg();
    await migrate(pg);
    const idx = await pg.query<{ index: string; first: string }>(`
      select i.indexrelid::regclass::text as index, a.attname as first
      from pg_index i join pg_class c on c.oid = i.indrelid join pg_namespace n on n.oid = c.relnamespace
      join pg_attribute a on a.attrelid = i.indrelid and a.attnum = i.indkey[0]
      where n.nspname = 'public' and c.relname not like 'audit_events_y%'`);
    // exceptions: organizations is the tenant itself; global lookups that find the
    // organization – token hash, session cookie hash, login e-mail, the public Send id; envguard_migrations is not tenant data
    const allowed = new Set(['organizations_pkey', 'tokens_hash', 'sessions_token_hash', 'users_email', 'sends_id', 'envguard_migrations_pkey', 'scim_tokens_hash']); // scim_tokens_hash: a request finds its token (and organization) by the hash alone
    const bad = idx.rows.filter((r) => r.first !== 'organization_id' && !allowed.has(r.index));
    expect(bad).toEqual([]);
    const enums = await pg.query(`select 1 from pg_type where typtype = 'e'`);
    expect(enums.rows).toEqual([]);
  });

  it('audit_events is partitioned by month', async () => {
    const pg = await freshPg();
    await migrate(pg);
    const r = await pg.query<{ strategy: string }>(`select partstrat as strategy from pg_partitioned_table where partrelid = 'audit_events'::regclass`);
    expect(r.rows).toEqual([{ strategy: 'r' }]);
  });

  it('the newest migration applies to an existing install whose audit_events already has partitions (QA-18)', async () => {
    // The server creates partitions after migrating, so only migrations added after an install meet them.
    const pg = await freshPg();
    const dir = tmp();
    const names = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    for (const name of names.slice(0, -1)) cpSync(join(MIGRATIONS_DIR, name), join(dir, name));
    await migrate(pg, { dir });
    await ensureAuditPartitions(pg, new Date('2026-11-15T00:00:00Z'));
    cpSync(join(MIGRATIONS_DIR, names.at(-1)!), join(dir, names.at(-1)!));
    expect((await migrate(pg, { dir })).applied).toEqual([names.at(-1)]);
  });

  it('0018 keeps existing grants manual and valid; enforces one target', async () => {
    const pg = await freshPg();
    const dir = tmp();
    const names = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    const i = names.findIndex((n) => n.startsWith('0018_'));
    expect(i).toBeGreaterThan(0);
    for (const name of names.slice(0, i)) cpSync(join(MIGRATIONS_DIR, name), join(dir, name));
    await migrate(pg, { dir });
    const [org, user, project, grant, customer] = [1, 2, 3, 4, 5].map((n) => `00000000-0000-7000-8000-00000000000${n}`);
    await pg.query(`insert into organizations (id, name) values ($1, 'O')`, [org]);
    await pg.query(`insert into users (organization_id, id, email, name, role, password_hash) values ($1, $2, 'a@b.c', 'A', 'viewer', 'x')`, [org, user]);
    await pg.query(`insert into projects (organization_id, id, slug, name, fingerprint_key) values ($1, $2, 'p', 'P', $3)`, [org, project, 'a'.repeat(64)]);
    await pg.query(`insert into role_grants (organization_id, id, user_id, project_id, role) values ($1, $2, $3, $4, 'viewer')`, [org, grant, user, project]);
    for (const name of names.slice(i)) cpSync(join(MIGRATIONS_DIR, name), join(dir, name));
    await migrate(pg, { dir });
    const g = await pg.query<{ source: string; provider_id: string | null; customer_id: string | null }>(`select source, provider_id, customer_id from role_grants`);
    expect(g.rows).toEqual([{ source: 'manual', provider_id: null, customer_id: null }]);
    await pg.query(`insert into customers (organization_id, id, slug, name) values ($1, $2, 'c', 'C')`, [org, customer]);
    await expect(
      pg.query(`insert into role_grants (organization_id, id, user_id, project_id, customer_id, role) values ($1, $2, $3, $4, $5, 'viewer')`, [org, '00000000-0000-7000-8000-000000000006', user, project, customer]),
    ).rejects.toThrow(/role_grants_target/);
    await expect(
      pg.query(`insert into role_grants (organization_id, id, user_id, role) values ($1, $2, $3, 'viewer')`, [org, '00000000-0000-7000-8000-000000000007', user]),
    ).rejects.toThrow(/role_grants_target/);
    await pg.query(`insert into role_grants (organization_id, id, user_id, customer_id, role) values ($1, $2, $3, $4, 'viewer')`, [org, '00000000-0000-7000-8000-000000000008', user, customer]);
    await pg.query(`update users set role = 'none' where id = $1`, [user]);
    await ensureAuditPartitions(pg, new Date('2026-11-15T00:00:00Z'));
    await pg.query(`insert into audit_events (organization_id, id, occurred_at, actor_type, action, customer_id) values ($1, $2, '2026-11-15T00:00:00Z', 'system', 'customer.create', $3)`, [org, '00000000-0000-7000-8000-000000000009', customer]);
  });

  it('schema.ts matches the committed migrations (drizzle-kit finds no changes)', () => {
    const out = copyMigrations();
    const pkg = fileURLToPath(new URL('..', import.meta.url));
    const before = readdirSync(out).sort();
    const r = spawnSync(join(pkg, 'node_modules/.bin/drizzle-kit'), ['generate'], { cwd: pkg, env: { ...process.env, DRIZZLE_OUT: relative(pkg, out) }, encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(`${r.stdout}${r.stderr}`).toMatch(/No schema changes/);
    expect(readdirSync(out).sort()).toEqual(before);
  }, 30_000);
});
