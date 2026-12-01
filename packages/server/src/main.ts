/**
 * envguard-server <command>
 *   migrate [--dry-run]                       apply pending migrations (or list them)
 *   create-project <client>/<slug> [--name N]  first steps before users exist (the client must exist; bare <slug> = no client)
 *   create-admin --email E [--name N]          the first admin (temporary password, printed once)
 *   create-token --project <client>/<slug> --scopes a,b [--type deploy|pat --user E] [--env E] [--name N] [--expires-days 90]
 *   seed-demo [--manifest f.json]…            empty database only: admin, project, manifests, tokens (printed once)
 *   recover < recovery-key.txt              writes a verified vault root key (never overwrites another)
 *   kms-wrap                                Enterprise: wraps the vault root key with the KMS from ENVGUARD_KMS (backup C; also swaps the KMS key)
 *   reset-2fa --email E                     clears the user's TOTP, passkeys and sessions (lost phone, lost server key); new enrollment at the next login
 *   serve [--port 8080] [--host 127.0.0.1] [--web dir]   migrate, prepare audit partitions, serve the API and the web
 * Configuration: DATABASE_URL; ENVGUARD_DATA_DIR for files (Send ciphertexts in <dir>/send, server.key, default ./data); ENVGUARD_SERVER_KEY;
 * ENVGUARD_TRUST_PROXY=1 behind a reverse proxy that sets X-Forwarded-For (client IP for sessions and rate limits).
 * Enterprise build only (ee/server): ENVGUARD_LICENSE, else ENVGUARD_LICENSE_FILE or <ENVGUARD_DATA_DIR>/license.key. Exit codes: 0 OK, 1 error, 2 usage.
 */
import { existsSync, readFileSync } from 'node:fs';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { assertBareNameFree, createProject, defaultOrganization, findCustomer, lockProjectNames, resolveProject } from './admin.js';
import { PROJECT_SLUG, parseProjectRef } from '@envguardhq/core';
import { ApiError } from './http.js';
import { createApp } from './app.js';
import { FileBlobStore } from './blobstore.js';
import { dropAuditPartitionsBefore, ensureAuditPartitions } from './db/audit-partitions.js';
import type { Db } from './db/client.js';
import { MigrationError, migrate, type SqlClient } from './db/migrate.js';
import { and, eq } from 'drizzle-orm';
import { hashPassword, removePasskeys, revokeSessions, sealPlainTotpSecrets, ssoRequired, temporaryPassword } from './auth.js';
import { auditEvents, manifests, projects, SCOPES, users, type Scope } from './db/schema.js';
import { checkManifest } from './routes/registry.js';
import { FileKeyProvider, keyProviderFrom, serverKeyFrom } from './vault/keys.js';
import { ready } from './vault/crypto.js';
import { Vault, VaultError } from './vault/vault.js';
import { cleanupSends } from './routes/send.js';
import { createToken, type TokenType } from './tokens.js';
import { COMMUNITY, auditRetentionDays, enterpriseWritable, type ServerExtension } from './edition.js';

export interface Connection {
  db: Db;
  /** Pool-level queries (DDL for audit partitions). */
  sql: SqlClient;
  /** A dedicated connection – the migration lock is per session. */
  dedicated(): Promise<SqlClient & { release(): void }>;
  close(): Promise<void>;
}

export interface ServerIo {
  env: Record<string, string | undefined>;
  stdout(text: string): void;
  stderr(text: string): void;
  connect(url: string): Promise<Connection>;
  now(): Date;
  /** Working directory (default location of ./data). */
  cwd: string;
  /** All of stdin (recover). */
  stdin(): Promise<string>;
  /** The built web UI next to this server (monorepo: packages/cli/dist/web). */
  defaultWebDir?: string;
  /** Starts the HTTP server; resolves when it stops. */
  listen(app: ReturnType<typeof createApp>, port: number, host: string, onReady: (url: string) => void): Promise<void>;
}

type Options = NonNullable<ParseArgsConfig['options']>;
class UsageError extends Error {}
/** An admin-API refusal (409 …) is a usage error on the command line. */
const apiToUsage = (e: unknown): never => {
  throw e instanceof ApiError ? new UsageError(e.message) : e;
};
/** One startup line – no customer name in logs, just what the admin needs to act on. */
const editionLine = (e: ReturnType<ServerExtension['edition']>) => {
  const l = e.license;
  if (!l) return e.edition;
  if (l.state === 'none') return `${e.edition} (no licence${l.source ? ` at ${l.source}` : ''})`;
  if (l.state === 'invalid') return `${e.edition} (licence invalid: ${l.problem})`;
  return `${e.edition} (licence ${l.state}, expires ${l.expiresAt})`;
};

export async function main(argv: string[], io: ServerIo, extension?: ServerExtension): Promise<number> {
  const [command, ...rest] = argv;
  try {
    if (!command || command === '--help' || command === 'help') {
      io.stdout('Usage: envguard-server migrate [--dry-run] | create-admin --email E | create-project <client>/<slug> | create-token --project <client>/<slug> --scopes a,b | seed-demo | recover | kms-wrap | serve [--port 8080]\n');
      return command ? 0 : 2;
    }
    const url = io.env.DATABASE_URL;
    if (!url) throw new UsageError('DATABASE_URL is not set (postgres://user:password@host:5432/envguard)');
    const parse = <O extends Options>(options: O, positionals = false) => {
      try {
        return parseArgs({ args: rest, options, allowPositionals: positionals, strict: true });
      } catch (e) {
        throw new UsageError((e as Error).message);
      }
    };

    if (command === 'migrate') {
      const { values } = parse({ 'dry-run': { type: 'boolean' } });
      const conn = await io.connect(url);
      const client = await conn.dedicated();
      try {
        const r = await migrate(client, { dryRun: Boolean(values['dry-run']) });
        if (values['dry-run']) io.stdout(r.pending.length ? `Pending:\n${r.pending.map((n) => `  ${n}\n`).join('')}` : 'Database is up to date\n');
        else io.stdout(r.applied.length ? `Applied:\n${r.applied.map((n) => `  ${n}\n`).join('')}` : 'Database is up to date\n');
      } finally {
        client.release();
        await conn.close();
      }
      return 0;
    }

    if (command === 'create-project') {
      const { values, positionals } = parse({ name: { type: 'string' } }, true);
      const ref = positionals[0];
      if (!ref || positionals.length > 1) throw new UsageError('Usage: envguard-server create-project <client>/<slug> [--name "Shop backend"]');
      const parsed = parseProjectRef(ref);
      if (!parsed) throw new UsageError('Project name: [<client>/]<slug>, lowercase letters, digits, . _ - (as in env.schema.yaml project)');
      const conn = await io.connect(url);
      try {
        const organizationId = await defaultOrganization(conn.db);
        const p = await conn.db.transaction(async (tx) => {
          await lockProjectNames(tx, organizationId);
          // exactly this name – a bare name resolving as an alias to a client project is not "the same project"
          const found = await resolveProject(tx, organizationId, ref);
          if (found && found !== 'ambiguous' && !found.viaAlias) throw new UsageError(`Project ${ref} already exists`);
          const customer = parsed.customer === null ? undefined : await findCustomer(tx, organizationId, parsed.customer);
          if (parsed.customer !== null && !customer) throw new UsageError(`Client ${parsed.customer} does not exist`);
          if (!customer) await assertBareNameFree(tx, organizationId, parsed.slug).catch(apiToUsage);
          return createProject(tx, { slug: parsed.slug, organizationId, ...(customer ? { customerId: customer.id } : {}), ...(values.name ? { name: values.name } : {}) });
        });
        io.stdout(`Created project ${ref} (${p.id})\n`);
      } finally {
        await conn.close();
      }
      return 0;
    }

    if (command === 'create-admin') {
      const { values } = parse({ email: { type: 'string' }, name: { type: 'string' } });
      const email = (values.email ?? '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new UsageError('Usage: envguard-server create-admin --email you@example.com [--name "Your Name"]');
      const conn = await io.connect(url);
      try {
        const organizationId = await defaultOrganization(conn.db);
        const [existing] = await conn.db.select({ id: users.id }).from(users).where(eq(users.email, email));
        if (existing) throw new UsageError(`A user ${email} already exists (an admin can reset the password in the web)`);
        const password = temporaryPassword();
        const [row] = await conn.db
          .insert(users)
          .values({ organizationId, email, name: values.name ?? email, role: 'admin', passwordHash: await hashPassword(password), mustChangePassword: true })
          .returning({ id: users.id });
        await ensureAuditPartitions(conn.sql, io.now());
        await conn.db.insert(auditEvents).values({ organizationId, occurredAt: io.now(), actorType: 'system', action: 'user.create', targetId: row?.id ?? null });
        io.stderr(`Admin ${email} created. Temporary password (shown only now; change it and set up 2FA at the first login):\n`);
        io.stdout(`${password}\n`);
      } finally {
        await conn.close();
      }
      return 0;
    }

    if (command === 'reset-2fa') {
      const { values } = parse({ email: { type: 'string' } });
      const email = (values.email ?? '').trim().toLowerCase();
      if (!email) throw new UsageError('Usage: envguard-server reset-2fa --email user@example.com');
      const conn = await io.connect(url);
      try {
        const [u] = await conn.db.select({ id: users.id, organizationId: users.organizationId, role: users.role }).from(users).where(eq(users.email, email));
        if (!u) throw new UsageError(`No user ${email}`);
        await conn.db.update(users).set({ totpSecret: null, totpSecretSealed: null, totpEnabledAt: null, totpLastStep: null }).where(eq(users.id, u.id));
        await revokeSessions(conn.db, u.organizationId, u.id, io.now());
        // the operator's recovery tool stays possible, but says what it does under "SSO only" (SEC-35)
        if (u.role !== 'admin' && (await ssoRequired(conn.db, u.organizationId, u.id, (extension?.edition(io.now()) ?? COMMUNITY).edition === 'enterprise'))) {
          io.stderr('warning: this user signs in only through SSO ("SSO only" or an SSO grant) – this removes the SSO link and the user cannot sign in until the account is linked again (or "SSO only" is off and the SSO grants are removed)\n');
        }
        const removed = await removePasskeys(conn.db, u.organizationId, u.id);
        await ensureAuditPartitions(conn.sql, io.now());
        await conn.db.insert(auditEvents).values({ organizationId: u.organizationId, occurredAt: io.now(), actorType: 'system', action: 'totp.reset', targetId: u.id });
        for (const id of removed) await conn.db.insert(auditEvents).values({ organizationId: u.organizationId, occurredAt: io.now(), actorType: 'system', action: 'passkey.remove', targetId: id });
        io.stderr(`Two-factor authentication of ${email} was reset${removed.length ? `, ${removed.length} passkey(s) removed` : ''} and all sessions signed out. A new TOTP is set up at the next login.\n`);
      } finally {
        await conn.close();
      }
      return 0;
    }

    if (command === 'seed-demo') {
      const { values } = parse({ email: { type: 'string' }, manifest: { type: 'string', multiple: true }, project: { type: 'string' } });
      const email = (values.email ?? 'admin@envguard.local').toLowerCase();
      const conn = await io.connect(url);
      try {
        const client = await conn.dedicated();
        try {
          await migrate(client);
        } finally {
          client.release();
        }
        const [anyUser] = await conn.db.select({ id: users.id }).from(users).limit(1);
        const [anyProject] = await conn.db.select({ id: projects.id }).from(projects).limit(1);
        if (anyUser || anyProject) throw new UsageError('seed-demo only runs on an empty database (it never touches existing data)');
        const manifestsIn = await Promise.all((values.manifest ?? []).map(async (f) => ({ file: f, text: readFileSync(f, 'utf8') })));
        const parsed = [];
        for (const { file, text } of manifestsIn) {
          try {
            parsed.push({ m: await checkManifest(text), raw: JSON.parse(text) as unknown });
          } catch (e) {
            throw new UsageError(`${file}: ${(e as Error).message}`);
          }
        }
        const slug = values.project ?? parsed[0]?.m.project ?? 'shop-backend';
        if (!PROJECT_SLUG.test(slug)) throw new UsageError(`seed-demo creates a project without a client: ${slug} is not a project slug (a-z, 0-9, . _ -)`);
        const now = io.now();
        await ensureAuditPartitions(conn.sql, now);
        const organizationId = await defaultOrganization(conn.db);
        const password = temporaryPassword();
        const [admin] = await conn.db
          .insert(users)
          .values({ organizationId, email, name: 'Demo Admin', role: 'admin', passwordHash: await hashPassword(password), mustChangePassword: true })
          .returning({ id: users.id });
        const p = await createProject(conn.db, { slug, organizationId });
        for (const { m, raw } of parsed) {
          if (m.project !== slug) throw new UsageError(`Manifest ${m.version} is for project ${m.project}, not ${slug}`);
          await conn.db.insert(manifests).values({ organizationId, projectId: p.id, version: m.version, manifest: raw, sha256: m.sha256, gitSha: m.gitSha ?? null, publishedAt: now });
          await conn.db.insert(auditEvents).values({ organizationId, occurredAt: now, actorType: 'system', action: 'publish', projectId: p.id, toVersion: m.version });
        }
        const expiresAt = new Date(now.getTime() + 90 * 86_400_000);
        const deploy = await createToken(conn.db, { organizationId, type: 'deploy', name: `deploy ${slug}/prod`, scopes: ['manifest:read', 'env:report', 'vault:read'], projectId: p.id, env: 'prod', expiresAt });
        const ci = await createToken(conn.db, { organizationId, type: 'deploy', name: `ci ${slug}`, scopes: ['manifest:publish', 'manifest:read'], projectId: p.id, expiresAt });
        for (const t of [deploy, ci]) await conn.db.insert(auditEvents).values({ organizationId, occurredAt: now, actorType: 'system', action: 'token.create', targetId: t.id, projectId: p.id });
        await conn.db.insert(auditEvents).values({ organizationId, occurredAt: now, actorType: 'system', action: 'user.create', targetId: admin?.id ?? null });
        const versions = parsed.map((x) => x.m.version).join(', ') || 'no manifests';
        io.stdout(
          [
            'Demo data created – these credentials are shown only now:',
            `  admin          ${email}`,
            `  password       ${password}   (temporary: change it and set up 2FA at the first login)`,
            `  project        ${slug} (${versions})`,
            `  deploy token   ${deploy.token}   (prod: manifest:read env:report vault:read)`,
            `  ci token       ${ci.token}   (manifest:publish manifest:read)`,
            '',
          ].join('\n'),
        );
      } finally {
        await conn.close();
      }
      return 0;
    }

    if (command === 'recover') {
      // the recovery key is read from stdin (never an argument: it would stay in the shell history)
      parse({});
      const bundle = (await io.stdin()).trim();
      if (!bundle) throw new UsageError('Pipe the recovery key (EGRK1-…) or at least 3 shares (EGRS1-…, one per line) into envguard-server recover');
      const conn = await io.connect(url);
      try {
        const organizationId = await defaultOrganization(conn.db);
        const vault = new Vault(conn.db, keyProviderFrom(io.env, io.cwd), io.now, extension?.keyWrapper?.() ?? null);
        let r: 'written' | 'already';
        try {
          r = await vault.recover(organizationId, bundle);
        } catch (e) {
          if (e instanceof VaultError || e instanceof Error) throw new UsageError(e.message);
          throw e;
        }
        await ensureAuditPartitions(conn.sql, io.now());
        await conn.db.insert(auditEvents).values({ organizationId, occurredAt: io.now(), actorType: 'system', action: 'vault.recover' });
        io.stdout(r === 'written' ? `Root key verified and written to ${vault.provider.describe()}. The vault unlocks on the next request.\n` : 'The root key in place already matches this database.\n');
        if ((await vault.config(organizationId))?.backupMethod === 'kms') io.stdout('The key file is now a fallback when the KMS fails. If you are changing the KMS, set ENVGUARD_KMS* and run envguard-server kms-wrap, then delete the key file.\n');
      } finally {
        await conn.close();
      }
      return 0;
    }

    if (command === 'kms-wrap') {
      parse({});
      if (enterpriseWritable(extension?.edition(io.now()) ?? COMMUNITY)) throw new UsageError('kms-wrap needs a valid Enterprise licence');
      const wrapper = extension?.keyWrapper?.() ?? null;
      if (!wrapper) throw new UsageError('ENVGUARD_KMS is not set');
      const conn = await io.connect(url);
      try {
        const organizationId = await defaultOrganization(conn.db);
        const provider = keyProviderFrom(io.env, io.cwd);
        const vault = new Vault(conn.db, provider, io.now, wrapper);
        let r;
        try {
          r = await vault.kmsWrap(organizationId);
        } catch (e) {
          if (e instanceof VaultError) throw new UsageError(e.message);
          throw e;
        }
        await ensureAuditPartitions(conn.sql, io.now());
        await conn.db.insert(auditEvents).values({ organizationId, occurredAt: io.now(), actorType: 'system', action: 'vault.kms_wrap', key: `${r.provider} ${r.keyRef}` });
        io.stdout(`Root key wrapped with ${wrapper.describe()}.\n`);
        io.stdout(`Organization ID: ${organizationId} (AWS IAM condition kms:EncryptionContext:organization_id)\n`);
        if (provider instanceof FileKeyProvider && existsSync(provider.path)) io.stdout(`The key file ${provider.path} is no longer needed – delete it so the KMS is the only way to unlock; EnvGuard never deletes it.\n`);
      } finally {
        await conn.close();
      }
      return 0;
    }

    if (command === 'create-token') {
      const { values } = parse({
        project: { type: 'string' },
        scopes: { type: 'string' },
        type: { type: 'string' },
        env: { type: 'string' },
        name: { type: 'string' },
        user: { type: 'string' },
        'expires-days': { type: 'string' },
      });
      const type = (values.type ?? 'deploy') as TokenType;
      if (type !== 'deploy' && type !== 'pat') throw new UsageError('--type must be deploy or pat');
      // a personal token acts for a user (SEC-01: it works only while that user is active, within the user's role)
      if (type === 'pat' && !values.user) throw new UsageError('A personal token (--type pat) needs --user <email> – the user it acts for');
      const scopes = (values.scopes ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      const unknown = scopes.filter((s) => !(SCOPES as readonly string[]).includes(s));
      if (!scopes.length || unknown.length) throw new UsageError(`--scopes: comma-separated, from ${SCOPES.join(', ')}${unknown.length ? ` (unknown: ${unknown.join(', ')})` : ''}`);
      if (type === 'deploy' && !values.project) throw new UsageError('A deploy token needs --project');
      if (scopes.includes('vault:read') && !values.env) throw new UsageError('A token with vault:read must be bound to one environment (--env prod)');
      const days = Number(values['expires-days'] ?? 90);
      if (!Number.isInteger(days) || days < 1 || days > 3650) throw new UsageError('--expires-days must be a whole number of days (1–3650)');
      const conn = await io.connect(url);
      try {
        const organizationId = await defaultOrganization(conn.db);
        const found = values.project ? await resolveProject(conn.db, organizationId, values.project) : undefined;
        if (found === 'ambiguous') throw new UsageError(`Project ${values.project} exists for several clients; use <client>/<slug>`);
        const project = found;
        if (values.project && !project) throw new UsageError(`Project ${values.project} not found (envguard-server create-project ${values.project})`);
        const [owner] = type === 'pat' ? await conn.db.select({ id: users.id }).from(users).where(and(eq(users.organizationId, organizationId), eq(users.email, (values.user ?? '').trim().toLowerCase()))) : [];
        if (type === 'pat' && !owner) throw new UsageError(`No user ${values.user}`);
        const now = io.now();
        const expiresAt = new Date(now.getTime() + days * 86_400_000);
        const t = await createToken(conn.db, {
          organizationId,
          type,
          name: values.name ?? `${type}${values.project ? ` ${values.project}` : ''}${values.env ? `/${values.env}` : ''}`,
          scopes: scopes as Scope[],
          expiresAt,
          ...(project ? { projectId: project.id } : {}),
          ...(values.env ? { env: values.env } : {}),
          ...(owner ? { createdByUserId: owner.id } : {}),
        });
        await ensureAuditPartitions(conn.sql, now);
        await conn.db.insert(auditEvents).values({ organizationId, occurredAt: now, actorType: 'system', actorId: null, action: 'token.create', targetId: t.id, projectId: project?.id ?? null, env: values.env ?? null });
        // the token goes to stdout alone (easy to capture); everything else to stderr
        io.stderr(`Token ${t.id} (${type}, ${scopes.join(' ')}) expires ${expiresAt.toISOString().slice(0, 10)}. It is shown only now – store it as ENVGUARD_TOKEN.\n`);
        io.stdout(`${t.token}\n`);
      } finally {
        await conn.close();
      }
      return 0;
    }

    if (command === 'serve') {
      const { values } = parse({ port: { type: 'string' }, host: { type: 'string' }, web: { type: 'string' } });
      const port = Number(values.port ?? io.env.PORT ?? 8080);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError('--port must be 0–65535');
      const host = values.host ?? io.env.HOST ?? '127.0.0.1';
      const conn = await io.connect(url);
      try {
        const client = await conn.dedicated();
        try {
          const r = await migrate(client);
          if (r.applied.length) io.stderr(`Applied migrations: ${r.applied.join(', ')}\n`);
        } finally {
          client.release();
        }
        await ready;
        const serverKey = serverKeyFrom(io.env, io.cwd);
        const sealed = await sealPlainTotpSecrets(conn.db, serverKey.key);
        if (sealed) io.stderr(`Encrypted ${sealed} TOTP secret(s) with the server key\n`);
        const sendBlobs = new FileBlobStore(io.env.ENVGUARD_DATA_DIR, 'send');
        const maintain = async () => {
          const now = io.now();
          await ensureAuditPartitions(conn.sql, now);
          const days = auditRetentionDays(extension?.edition(now) ?? COMMUNITY);
          if (days !== null) {
            const dropped = await dropAuditPartitionsBefore(conn.sql, new Date(now.getTime() - days * 86_400_000));
            if (dropped.length) io.stderr(`Audit retention (${days} days): dropped ${dropped.join(', ')}\n`);
          }
          await cleanupSends(conn.db, sendBlobs, now);
        };
        await maintain();
        const timer = setInterval(() => maintain().catch((e: Error) => io.stderr(`envguard-server: maintenance failed: ${e.message}\n`)), 86_400_000);
        timer.unref();
        const webDir = values.web ?? io.env.ENVGUARD_WEB_DIR ?? io.defaultWebDir;
        const keyProvider = keyProviderFrom(io.env, io.cwd);
        const app = createApp({ db: conn.db, sql: conn.sql, now: io.now, log: (l) => io.stderr(`${l}\n`), keyProvider, sendBlobs, serverKey: serverKey.key, ...(webDir ? { webDir } : {}), ...(io.env.ENVGUARD_PUBLIC_URL ? { publicUrl: io.env.ENVGUARD_PUBLIC_URL } : {}), trustProxy: /^(1|true|yes)$/i.test(io.env.ENVGUARD_TRUST_PROXY ?? ''), ...(extension ? { extension, background: true } : {}) });
        io.stderr(`Edition: ${editionLine(extension?.edition(io.now()) ?? COMMUNITY)}\n`);
        const kms = extension?.keyWrapper?.();
        // the organization ID is what an AWS IAM condition on kms:EncryptionContext:organization_id needs
        io.stderr(`Vault root key: ${keyProvider.describe()}${kms ? `; KMS: ${kms.describe()}, organization ID ${await defaultOrganization(conn.db)}` : ''}\n`);
        io.stderr(`Server key: ${serverKey.describe}\n`);
        await io.listen(app, port, host, (u) => io.stdout(`envguard-server listening on ${u}\n`));
        clearInterval(timer);
      } finally {
        await conn.close();
      }
      return 0;
    }
    throw new UsageError(`Unknown command ${command}`);
  } catch (e) {
    if (e instanceof UsageError) {
      io.stderr(`error: ${e.message}\n`);
      return 2;
    }
    // Drizzle wraps driver errors with the SQL and its parameters (wrapped keys, token hashes…) – print only the innermost one
    let root = e as Error;
    while (root.cause instanceof Error) root = root.cause;
    io.stderr(`error: ${e instanceof MigrationError ? e.message : `${root.name}: ${root.message}`}\n`);
    return 1;
  }
}
