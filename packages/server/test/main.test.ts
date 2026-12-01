import { drizzle } from 'drizzle-orm/pglite';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { advisoryLocksIn, freshPg } from './helpers.js';
import type { Db } from '../src/db/client.js';
import * as schema from '../src/db/schema.js';
import { main, type ServerIo } from '../src/main.js';
import { ensureAuditPartitions } from '../src/db/audit-partitions.js';
import { migrate } from '../src/db/migrate.js';
import { authenticate } from '../src/tokens.js';
import { defaultOrganization } from '../src/admin.js';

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

  it('create-project and create-token take client/project', async () => {
    const h = await harness();
    await h.run('migrate');
    const org = await defaultOrganization(h.db);
    const mk = async (slug: string) => void (await h.db.insert(schema.customers).values({ organizationId: org, slug, name: slug }));
    await mk('acme');
    await mk('globex');
    expect(await h.run('create-project', 'acme/shop')).toBe(0);
    expect(h.out.join('')).toMatch(/^Created project acme\/shop /);
    const rows = (await h.pg.query<{ slug: string; customer: string | null }>('select p.slug, c.slug as customer from projects p left join customers c on c.id = p.customer_id')).rows;
    expect(rows).toEqual([{ slug: 'shop', customer: 'acme' }]);
    expect(await h.run('create-project', 'acme/shop')).toBe(2);
    expect(h.err.join('')).toMatch(/already exists/);
    // the same slug under another client is a different project; a bare name is refused while client projects use it
    expect(await h.run('create-project', 'globex/shop')).toBe(0);
    expect(await h.run('create-project', 'shop')).toBe(2);
    expect(h.err.join('')).toMatch(/shop is used by client projects/);
    expect(await h.run('create-project', 'nope/shop')).toBe(2);
    expect(h.err.join('')).toMatch(/Client nope does not exist/);
    expect(await h.run('create-project', 'Acme/Shop')).toBe(2);
    expect(await h.run('create-project', 'a/b/c')).toBe(2);

    expect(await h.run('create-token', '--project', 'acme/shop', '--scopes', 'manifest:read')).toBe(0);
    const token = h.out.join('').trim();
    const auth = await authenticate(h.db, `Bearer ${token}`, h.now);
    const [acmeShop] = (await h.pg.query<{ id: string }>("select p.id from projects p join customers c on c.id = p.customer_id where c.slug = 'acme'")).rows;
    expect(auth).toMatchObject({ type: 'deploy', projectId: acmeShop?.id });
    // a bare name that several clients use is ambiguous
    expect(await h.run('create-token', '--project', 'shop', '--scopes', 'manifest:read')).toBe(2);
    expect(h.err.join('')).toMatch(/several clients; use <client>\/<slug>/);
    expect(await h.run('create-token', '--project', 'globex/nope', '--scopes', 'manifest:read')).toBe(2);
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

  it('create-admin prints a temporary password once on stdout; a second admin with that e-mail is refused', async () => {
    const h = await harness();
    await h.run('migrate');
    expect(await h.run('create-admin', '--email', 'Boss@Example.com', '--name', 'Boss')).toBe(0);
    const password = h.out.join('').trim();
    expect(password).toMatch(/^[A-Za-z0-9_-]{20}$/);
    expect(h.err.join('')).toMatch(/Admin boss@example\.com created/);
    expect(h.err.join('')).not.toContain(password);
    const [u] = (await h.pg.query<{ role: string; must_change_password: boolean; password_hash: string }>('select role, must_change_password, password_hash from users')).rows;
    expect(u).toMatchObject({ role: 'admin', must_change_password: true });
    expect(u?.password_hash).toMatch(/^\$argon2id\$/);
    expect(JSON.stringify((await h.pg.query('select * from audit_events')).rows)).not.toContain(password);
    expect(await h.run('create-admin', '--email', 'boss@example.com')).toBe(2);
    expect(await h.run('create-admin', '--email', 'not-an-email')).toBe(2);
  });

  it('recover: the right key unlocks, a wrong key or a different existing key file is refused, the key comes only from stdin', async () => {
    const h = await harness();
    await h.run('migrate');
    await h.run('create-admin', '--email', 'a@example.com');
    const { Vault } = await import('../src/vault/vault.js');
    const { FileKeyProvider } = await import('../src/vault/keys.js');
    const { uuidv7 } = await import('../src/ids.js');
    const { existsSync, unlinkSync, writeFileSync } = await import('node:fs');
    const keyFile = join(h.io.env.ENVGUARD_DATA_DIR as string, 'root.key');
    const [org] = (await h.pg.query<{ id: string }>('select id from organizations')).rows;
    const v = new Vault(h.db, new FileKeyProvider(keyFile), () => h.now);
    const userId = uuidv7();
    const s = await v.startSetup(org?.id as string, userId);
    const groups = (s.bundle as string).split('-').slice(1);
    await v.confirmSetup(org?.id as string, userId, s.setupId, Object.fromEntries((s.ask as number[]).map((i) => [String(i), groups[i - 1] as string])));
    unlinkSync(keyFile); // the "new server" has no key file

    h.setStdin('');
    expect(await h.run('recover')).toBe(2);
    expect(h.err.join('')).toMatch(/Pipe the recovery key/);
    h.setStdin('EGRK1-' + groups.slice().reverse().join('-'));
    expect(await h.run('recover')).toBe(2); // checksum or check value does not match
    expect(existsSync(keyFile)).toBe(false);
    h.setStdin(`  ${s.bundle as string}\n`);
    expect(await h.run('recover')).toBe(0);
    expect(h.out.join('')).toMatch(/Root key verified and written/);
    expect(existsSync(keyFile)).toBe(true);
    expect(await h.run('recover')).toBe(0);
    expect(h.out.join('')).toMatch(/already matches/);
    writeFileSync(keyFile + '.x', '');
    unlinkSync(keyFile);
    writeFileSync(keyFile, `${Buffer.alloc(32, 5).toString('base64')}\n`);
    expect(await h.run('recover')).toBe(2);
    expect(h.err.join('')).toMatch(/never overwritten/);
    expect(h.out.join('') + h.err.join('')).not.toContain(s.bundle as string);
    const audit = (await h.pg.query<{ action: string }>(`select action from audit_events where action = 'vault.recover'`)).rows;
    expect(audit).toHaveLength(2);
  });

  it('serve seals plaintext TOTP secrets with a new server.key (0400); reset-2fa clears TOTP and sessions (QA-19)', async () => {
    const h = await harness();
    await h.run('migrate');
    await h.run('create-admin', '--email', 'boss@example.com');
    await h.pg.query(`update users set totp_secret = 'JBSWY3DPEHPK3PXP', totp_enabled_at = now()`);
    expect(await h.run('serve')).toBe(0);
    expect(h.err.join('')).toMatch(/Encrypted 1 TOTP secret\(s\) with the server key/);
    const keyFile = join(h.io.env.ENVGUARD_DATA_DIR as string, 'server.key');
    expect(statSync(keyFile).mode & 0o777).toBe(0o400);
    const key = readFileSync(keyFile, 'utf8');
    const [u] = (await h.pg.query<{ totp_secret: string | null; totp_secret_sealed: string | null }>('select totp_secret, totp_secret_sealed from users')).rows;
    expect(u?.totp_secret).toBeNull();
    expect(u?.totp_secret_sealed).toBeTruthy();
    expect(await h.run('serve')).toBe(0); // the key file is reused, never replaced
    expect(readFileSync(keyFile, 'utf8')).toBe(key);
    expect(h.err.join('')).not.toMatch(/Encrypted/);

    expect(await h.run('reset-2fa', '--email', 'Boss@Example.com')).toBe(0);
    const [r] = (await h.pg.query<{ totp_secret_sealed: string | null; totp_enabled_at: Date | null }>('select totp_secret_sealed, totp_enabled_at from users')).rows;
    expect(r).toEqual({ totp_secret_sealed: null, totp_enabled_at: null });
    expect((await h.pg.query(`select 1 from audit_events where action = 'totp.reset' and actor_type = 'system'`)).rows).toHaveLength(1);
    const keyB64 = key.trim();
    expect(h.out.join('') + h.err.join('')).not.toContain(keyB64);
    expect(h.out.join('') + h.err.join('')).not.toContain(Buffer.from(keyB64, 'base64').toString('hex'));
    expect(await h.run('reset-2fa', '--email', 'nobody@example.com')).toBe(2);
    expect(await h.run('reset-2fa')).toBe(2);
  });

  it('M4: create-project checks the bare-name rule and writes under the project-names lock', async () => {
    const h = await harness();
    await h.run('migrate');
    const locked = advisoryLocksIn(h.db);
    expect(await h.run('create-project', 'shop')).toBe(0);
    expect(locked).toEqual([true]);
    expect(await h.run('create-project', 'shop')).toBe(2); // a UsageError from inside the transaction is still exit 2
    expect(h.err.join('')).toContain('Project shop already exists');
  });

  it('seed-demo with a client/project name is a usage error, not a CHECK failure; nothing is written', async () => {
    const h = await harness();
    expect(await h.run('seed-demo', '--project', 'acme/shop')).toBe(2);
    expect(h.err.join('')).toContain('seed-demo creates a project without a client');
    expect(await h.db.select().from(schema.users)).toEqual([]);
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
