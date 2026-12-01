import { drizzle } from 'drizzle-orm/pglite';
import { existsSync, mkdtempSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { advisoryLocksIn, fakeWrapper, freshPg } from './helpers.js';
import type { EditionInfo, ServerExtension } from '../src/edition.js';
import type { KeyWrapper } from '../src/vault/keys.js';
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
  let extension: ServerExtension | undefined;
  const run = async (...argv: string[]) => {
    out.length = 0;
    err.length = 0;
    return main(argv, io, extension);
  };
  return { pg, db, io, out, err, run, now, listened, setStdin: (t: string) => void (stdinText = t), setExtension: (e: ServerExtension | undefined) => void (extension = e) };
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

  const enterprise = (wrapper: KeyWrapper | null, edition: EditionInfo = { edition: 'enterprise', license: { state: 'valid' } }): ServerExtension => ({ edition: () => edition, keyWrapper: () => wrapper });
  /** A migrated database with a bundle vault whose root key sits in <data dir>/root.key. */
  async function bundleVault(h: Awaited<ReturnType<typeof harness>>, method: 'bundle' | 'kms' = 'bundle', wrapper: KeyWrapper | null = null) {
    await h.run('migrate');
    await h.run('create-admin', '--email', 'a@example.com');
    const { Vault } = await import('../src/vault/vault.js');
    const { FileKeyProvider } = await import('../src/vault/keys.js');
    const { uuidv7 } = await import('../src/ids.js');
    const keyFile = join(h.io.env.ENVGUARD_DATA_DIR as string, 'root.key');
    const [org] = (await h.pg.query<{ id: string }>('select id from organizations')).rows;
    const v = new Vault(h.db, new FileKeyProvider(keyFile), () => h.now, wrapper);
    const userId = uuidv7();
    const s = await v.startSetup(org?.id as string, userId, method);
    const groups = (s.bundle as string).split('-').slice(1);
    await v.confirmSetup(org?.id as string, userId, s.setupId, Object.fromEntries((s.ask as number[]).map((i) => [String(i), groups[i - 1] as string])));
    return { bundle: s.bundle as string, keyFile, org: org?.id as string };
  }

  it('kms-wrap moves a bundle vault to KMS, audits vault.kms_wrap and never prints the key', async () => {
    const h = await harness();
    const { bundle, keyFile, org } = await bundleVault(h);
    const blobs: string[] = [];
    const w = fakeWrapper();
    const wrap = w.wrap.bind(w);
    w.wrap = async (key, ctx) => {
      const blob = await wrap(key, ctx);
      blobs.push(blob);
      return blob;
    };
    h.setExtension(enterprise(w));
    expect(await h.run('kms-wrap')).toBe(0);
    expect(h.out.join('')).toContain('Root key wrapped with fake aws key fake-key-1.');
    expect(h.out.join('')).toContain(`Organization ID: ${org} (AWS IAM condition kms:EncryptionContext:organization_id)`);
    expect(h.out.join('')).toContain(`The key file ${keyFile} is no longer needed – delete it so the KMS is the only way to unlock; EnvGuard never deletes it.`);
    expect(existsSync(keyFile)).toBe(true);
    const [c] = (await h.pg.query<{ backup_method: string; kms_provider: string; kms_key_ref: string }>('select backup_method, kms_provider, kms_key_ref from vault_config')).rows;
    expect(c).toEqual({ backup_method: 'kms', kms_provider: 'aws', kms_key_ref: 'fake-key-1' });
    const audit = (await h.pg.query<{ actor_type: string; key: string }>(`select actor_type, key from audit_events where action = 'vault.kms_wrap'`)).rows;
    expect(audit).toEqual([{ actor_type: 'system', key: 'aws fake-key-1' }]);
    const rootB64 = readFileSync(keyFile, 'utf8').trim();
    const everything = h.out.join('') + h.err.join('') + JSON.stringify((await h.pg.query('select * from audit_events')).rows);
    for (const secret of [bundle, rootB64, ...blobs]) expect(everything).not.toContain(secret);
    // a second run (a KMS vault gets a new wrapper) with the key file gone needs no key-file note
    unlinkSync(keyFile);
    expect(await h.run('kms-wrap')).toBe(0);
    expect(h.out.join('')).not.toContain('no longer needed');
  });

  it('kms-wrap without a licence or without ENVGUARD_KMS exits 2 with the reason', async () => {
    const h = await harness();
    await bundleVault(h);
    expect(await h.run('kms-wrap')).toBe(2); // Community build
    expect(h.err.join('')).toContain('kms-wrap needs a valid Enterprise licence');
    h.setExtension(enterprise(fakeWrapper(), { edition: 'enterprise', license: { state: 'expired' } }));
    expect(await h.run('kms-wrap')).toBe(2);
    expect(h.err.join('')).toContain('kms-wrap needs a valid Enterprise licence');
    h.setExtension(enterprise(null));
    expect(await h.run('kms-wrap')).toBe(2);
    expect(h.err.join('')).toContain('ENVGUARD_KMS is not set');
    h.setExtension(enterprise(fakeWrapper()));
    expect(await h.run('kms-wrap', 'extra')).toBe(2);
    expect((await h.pg.query<{ backup_method: string }>('select backup_method from vault_config')).rows).toEqual([{ backup_method: 'bundle' }]);
  });

  it('kms-wrap on a locked vault exits 2 and says to run recover', async () => {
    const h = await harness();
    const { keyFile } = await bundleVault(h);
    unlinkSync(keyFile);
    h.setExtension(enterprise(fakeWrapper()));
    expect(await h.run('kms-wrap')).toBe(2);
    expect(h.err.join('')).toContain('The vault is locked – unlock it first with envguard-server recover and the recovery key or emergency bundle');
    expect(h.err.join('')).not.toMatch(/locked: unlock/);
  });

  it('kms-wrap: a failing database update prints at most the driver error, never the wrapped key', async () => {
    const h = await harness();
    const { bundle, keyFile } = await bundleVault(h);
    const blobs: string[] = [];
    const w = fakeWrapper();
    const wrap = w.wrap.bind(w);
    w.wrap = async (key, ctx) => {
      const blob = await wrap(key, ctx);
      blobs.push(blob);
      return blob;
    };
    h.setExtension(enterprise(w));
    await h.pg.exec(`create function deny_update() returns trigger language plpgsql as $$ begin raise exception 'update denied by test'; end $$;
      create trigger deny before update on vault_config for each row execute function deny_update()`);
    expect(await h.run('kms-wrap')).toBe(1);
    const shown = h.out.join('') + h.err.join('');
    expect(shown).toContain('update denied by test');
    expect(blobs.length).toBeGreaterThan(0);
    for (const secret of [bundle, readFileSync(keyFile, 'utf8').trim(), ...blobs]) expect(shown).not.toContain(secret);
    expect(shown).not.toMatch(/params/i);
  });

  it('recover on a KMS vault tells to run kms-wrap', async () => {
    const h = await harness();
    const w = fakeWrapper();
    const { bundle, keyFile } = await bundleVault(h, 'kms', w);
    expect(existsSync(keyFile)).toBe(false); // backup C writes no key file
    h.setExtension(enterprise(w));
    h.setStdin(bundle);
    expect(await h.run('recover')).toBe(0);
    expect(h.out.join('')).toContain('Root key verified and written');
    expect(h.out.join('')).toContain('The key file is now a fallback when the KMS fails. If you are changing the KMS, set ENVGUARD_KMS* and run envguard-server kms-wrap, then delete the key file.');
    expect(h.out.join('') + h.err.join('')).not.toContain(bundle);
    // a second recover finds the key in place: the same note, read from the database – the KMS is not called (M3)
    const calls = w.calls.unwrap;
    h.setStdin(bundle);
    expect(await h.run('recover')).toBe(0);
    expect(h.out.join('')).toContain('The root key in place already matches this database.');
    expect(h.out.join('')).toContain('The key file is now a fallback when the KMS fails. If you are changing the KMS, set ENVGUARD_KMS* and run envguard-server kms-wrap, then delete the key file.');
    expect(w.calls.unwrap).toBe(calls);
  });

  it('kms-wrap after recover on a KMS vault still asks to delete the key file recover wrote', async () => {
    const h = await harness();
    const w = fakeWrapper();
    const { bundle, keyFile } = await bundleVault(h, 'kms', w);
    h.setExtension(enterprise(w));
    h.setStdin(bundle);
    expect(await h.run('recover')).toBe(0);
    expect(existsSync(keyFile)).toBe(true);
    expect(await h.run('kms-wrap')).toBe(0);
    expect(h.out.join('')).toContain(`The key file ${keyFile} is no longer needed – delete it so the KMS is the only way to unlock; EnvGuard never deletes it.`);
    expect(existsSync(keyFile)).toBe(true);
    expect(h.out.join('') + h.err.join('')).not.toContain(readFileSync(keyFile, 'utf8').trim());
  });

  it('serve names the KMS next to the vault root key', async () => {
    const h = await harness();
    h.setExtension(enterprise(fakeWrapper()));
    expect(await h.run('serve', '--port', '0')).toBe(0);
    const [org] = (await h.pg.query<{ id: string }>('select id from organizations')).rows;
    expect(h.err.join('')).toMatch(new RegExp(`Vault root key: file .*root\\.key \\(0400\\); KMS: fake aws key fake-key-1, organization ID ${org?.id}\n`));
    h.setExtension(undefined);
    expect(await h.run('serve', '--port', '0')).toBe(0);
    expect(h.err.join('')).not.toContain('KMS:');
  });
});
