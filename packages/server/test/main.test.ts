import { drizzle } from 'drizzle-orm/pglite';
import { describe, expect, it } from 'vitest';
import { freshPg } from './helpers.js';
import type { Db } from '../src/db/client.js';
import * as schema from '../src/db/schema.js';
import { main, type ServerIo } from '../src/main.js';
import { authenticate } from '../src/tokens.js';

async function harness() {
  const pg = await freshPg();
  const db = drizzle(pg, { schema }) as unknown as Db;
  const out: string[] = [];
  const err: string[] = [];
  const now = new Date('2026-11-26T07:00:00Z');
  const io: ServerIo = {
    env: { DATABASE_URL: 'postgres://test' },
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    now: () => now,
    connect: async () => ({ db, sql: pg, dedicated: async () => Object.assign(pg, { release() {} }), close: async () => {} }),
    listen: async () => {},
  };
  const run = async (...argv: string[]) => {
    out.length = 0;
    err.length = 0;
    return main(argv, io);
  };
  return { pg, db, io, out, err, run, now };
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
    const audit = await h.pg.query<{ action: string; actor_type: string }>('select action, actor_type from audit_events');
    expect(audit.rows).toEqual([{ action: 'token.create', actor_type: 'system' }]);
    expect(JSON.stringify((await h.pg.query('select * from audit_events')).rows)).not.toContain(token);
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
