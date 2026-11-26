import { cpSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { freshPg } from './helpers.js';
import { MIGRATIONS_DIR, migrate } from '../src/db/migrate.js';

/** SEC-06: an install from before per-environment fingerprint keys. */
describe('migration 0008: fingerprint scheme', () => {
  it('marks existing snapshots and vault values as scheme 1 (project key), new rows default to 2, and rotates the leaked project key', async () => {
    const pg = await freshPg();
    const dir = mkdtempSync(join(tmpdir(), 'eg-mig-'));
    const names = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    const at = names.findIndex((n) => n.startsWith('0008_'));
    for (const name of names.slice(0, at)) cpSync(join(MIGRATIONS_DIR, name), join(dir, name));
    await migrate(pg, { dir });
    const old = 'ab'.repeat(32);
    const org = (await pg.query<{ id: string }>(`insert into organizations (id, name) values (gen_random_uuid(), 'A') returning id`)).rows[0]!.id;
    const project = (await pg.query<{ id: string }>(`insert into projects (organization_id, id, slug, name, fingerprint_key) values ($1, gen_random_uuid(), 'shop', 'shop', $2) returning id`, [org, old])).rows[0]!.id;
    await pg.query(`insert into snapshots (organization_id, id, project_id, env, items) values ($1, gen_random_uuid(), $2, 'prod', '[]')`, [org, project]);
    await pg.query(`insert into vault_values (organization_id, id, project_id, env, path, version, ciphertext, nonce, key_version, fingerprint) values ($1, gen_random_uuid(), $2, 'prod', 'x', 1, 'c', 'n', 1, 'a1b2c3d4')`, [org, project]);
    await migrate(pg);
    const keys = (await pg.query<{ fingerprint_key: string }>('select fingerprint_key from projects')).rows.map((r) => r.fingerprint_key);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(keys[0]).not.toBe(old);
    expect((await pg.query('select fingerprint_scheme from snapshots')).rows).toEqual([{ fingerprint_scheme: 1 }]);
    expect((await pg.query('select fingerprint_scheme from vault_values')).rows).toEqual([{ fingerprint_scheme: 1 }]);
    await pg.query(`insert into snapshots (organization_id, id, project_id, env, items) values ($1, gen_random_uuid(), $2, 'staging', '[]')`, [org, project]);
    expect((await pg.query(`select fingerprint_scheme from snapshots where env = 'staging'`)).rows).toEqual([{ fingerprint_scheme: 2 }]);
    await expect(pg.query(`update snapshots set fingerprint_scheme = 3`)).rejects.toThrow();
  });
});
