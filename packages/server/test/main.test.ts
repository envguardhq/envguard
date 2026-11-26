import { drizzle } from 'drizzle-orm/pglite';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { freshPg } from './helpers.js';
import type { Db } from '../src/db/client.js';
import * as schema from '../src/db/schema.js';
import { main, type ServerIo } from '../src/main.js';
import { ensureAuditPartitions } from '../src/db/audit-partitions.js';
import { migrate } from '../src/db/migrate.js';
import { authenticate } from '../src/tokens.js';

async function harness() {
  const pg = await freshPg();
  const db = drizzle(pg, { schema }) as unknown as Db;
  const out: string[] = [];
  const err: string[] = [];
  const now = new Date('2026-11-26T07:00:00Z');
  const listened: { port: number; host: string }[] = [];
  let stdinText = '';
  const io: ServerIo = {
    env: { DATABASE_URL: 'postgres://test', ENVGUARD_DATA_DIR: mkdtempSync(join(tmpdir(), 'eg-main-')) },
    cwd: tmpdir(),
    stdin: async () => stdinText,
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    now: () => now,
    connect: async () => ({ db, sql: pg, dedicated: async () => Object.assign(pg, { release() {} }), close: async () => {} }),
    listen: async (_app, port, host, onReady) => {
      listened.push({ port, host });
      onReady(`http://${host}:${port}`);
    },
  };
  const run = async (...argv: string[]) => {
    out.length = 0;
    err.length = 0;
    return main(argv, io);
  };
  return { pg, db, io, out, err, run, now, listened, setStdin: (t: string) => void (stdinText = t) };
}

describe('envguard-server', () => {
  it('migrate --dry-run lists, migrate applies, then reports up to date', async () => {
    const h = await harness();
    expect(await h.run('migrate', '--dry-run')).toBe(0);
    expect(h.out.join('')).toMatch(/Pending:\n {2}0000_init\.sql/);
    expect(await h.run('migrate')).toBe(0);
    expect(h.out.join('')).toMatch(/Applied:\n {2}0000_init\.sql/);
    expect(await h.run('migrate')).toBe(0);
    expect(h.out.join('')).toBe('Database is up to date\n');
  });

  it('create-project, then create-token prints the token once on stdout and never on stderr', async () => {
    const h = await harness();
    await h.run('migrate');
    expect(await h.run('create-project', 'shop-backend')).toBe(0);
    expect(await h.run('create-project', 'shop-backend')).toBe(2);
    expect(h.err.join('')).toMatch(/already exists/);

    expect(await h.run('create-token', '--project', 'shop-backend', '--scopes', 'manifest:read,env:report', '--env', 'prod')).toBe(0);
    const token = h.out.join('').trim();
    expect(token).toMatch(/^egd_[A-Za-z0-9_-]{43}$/);
    expect(h.err.join('')).not.toContain(token.slice(4));
    expect(h.err.join('')).toMatch(/expires 2027-02-24.*shown only now/);
    const auth = await authenticate(h.db, `Bearer ${token}`, h.now);
    expect(auth).toMatchObject({ type: 'deploy', scopes: ['manifest:read', 'env:report'], env: 'prod' });
    const audit = await h.pg.query('select action, actor_type, actor_id, target_id from audit_events');
    const [tokenRow] = (await h.pg.query<{ id: string }>('select id from tokens')).rows;
    expect(audit.rows).toEqual([{ action: 'token.create', actor_type: 'system', actor_id: null, target_id: tokenRow?.id }]);
    expect(JSON.stringify((await h.pg.query('select * from audit_events')).rows)).not.toContain(token);
  });

  it('serve migrates an empty database, prepares audit partitions and listens on 127.0.0.1 by default', async () => {
    const h = await harness();
    expect(await h.run('serve', '--port', '0')).toBe(0);
    expect(h.err.join('')).toMatch(/Applied migrations: 0000_init\.sql/);
    expect(h.listened).toEqual([{ port: 0, host: '127.0.0.1' }]);
    expect(h.out.join('')).toMatch(/listening on http:\/\/127\.0\.0\.1:0/);
    const parts = await h.pg.query<{ n: string }>(`select c.relname as n from pg_inherits i join pg_class c on c.oid = i.inhrelid where i.inhparent = 'audit_events'::regclass order by 1`);
    expect(parts.rows.map((r) => r.n)).toEqual(['audit_events_y2026m11', 'audit_events_y2026m12', 'audit_events_y2027m01']);
  });

  it('serve drops audit months that ended more than 90 days ago and keeps the rest', async () => {
    const h = await harness();
    await migrate(h.pg);
    await ensureAuditPartitions(h.pg, new Date('2026-06-15T00:00:00Z')); // June, July, August
    expect(await h.run('serve', '--host', '0.0.0.0')).toBe(0);
    expect(h.err.join('')).toMatch(/dropped audit_events_y2026m06, audit_events_y2026m07/); // ended 1 Jul / 1 Aug: > 90 days before 26 Nov
    const parts = await h.pg.query<{ n: string }>(`select c.relname as n from pg_inherits i join pg_class c on c.oid = i.inhrelid where i.inhparent = 'audit_events'::regclass order by 1`);
    expect(parts.rows.map((r) => r.n)).toEqual(['audit_events_y2026m08', 'audit_events_y2026m11', 'audit_events_y2026m12', 'audit_events_y2027m01']);
    expect(h.listened).toEqual([{ port: 8080, host: '0.0.0.0' }]);
  });

  it('usage errors exit 2', async () => {
    const h = await harness();
    await h.run('migrate');
    await h.run('create-project', 'shop');
    expect(await h.run('create-token', '--project', 'shop', '--scopes', 'manifest:read,root')).toBe(2);
    expect(h.err.join('')).toMatch(/unknown: root/);
    expect(await h.run('create-token', '--scopes', 'manifest:read')).toBe(2); // deploy without project
    expect(await h.run('create-token', '--project', 'nope', '--scopes', 'manifest:read')).toBe(2);
    expect(await h.run('create-token', '--project', 'shop', '--scopes', 'manifest:read', '--expires-days', '0')).toBe(2);
    expect(await h.run('create-project', 'Bad Slug')).toBe(2);
    expect(await h.run('frobnicate')).toBe(2);
    expect(await h.run()).toBe(2);
    h.io.env = {};
    expect(await h.run('migrate')).toBe(2);
    expect(h.err.join('')).toMatch(/DATABASE_URL/);
  });

  it('refuses to migrate an edited database with exit 1 and a clear message', async () => {
    const h = await harness();
    await h.run('migrate');
    await h.pg.query(`update envguard_migrations set checksum = 'x'`);
    expect(await h.run('migrate')).toBe(1);
    expect(h.err.join('')).toMatch(/0000_init\.sql was changed after it was applied/);
  });
});
