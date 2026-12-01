import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileKeyProvider, KmsError, type KeyWrapper, type KmsProvider } from '../src/vault/keys.js';
import { newKey, open, ready, seal } from '../src/vault/crypto.js';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, onTestFinished, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { compileManifest, loadSchema, manifestHash } from '@envguardhq/core';
import { createApp, type AppOptions } from '../src/app.js';
import { createProject } from '../src/admin.js';
import { FileBlobStore } from '../src/blobstore.js';
import type { Db } from '../src/db/client.js';
import { migrate } from '../src/db/migrate.js';
import * as schema from '../src/db/schema.js';
import { organizations } from '../src/db/schema.js';
import { createToken, type TokenType } from '../src/tokens.js';
import type { Scope } from '../src/db/schema.js';

const examples = new URL('../../../examples/shop-backend/', import.meta.url);
export const MANIFEST_1_2 = readFileSync(new URL('history/env.manifest-1.2.0.json', examples), 'utf8');
const SCHEMA = readFileSync(new URL('env.schema.yaml', examples), 'utf8');

/** A valid manifest JSON for the example schema (the current schema, with its migrations). */
export async function manifestJson(version: string, project = 'shop-backend', extra: Record<string, unknown> = {}): Promise<string> {
  const m = await compileManifest(loadSchema(SCHEMA).schema, { project, version, createdAt: '2026-11-26T07:00:00.000Z' });
  const body = { ...m, ...extra };
  return JSON.stringify({ ...body, sha256: await manifestHash(body) });
}

// one PGlite template per test file, cloned per test: a clone is ~5× cheaper than starting PGlite. The templates are
// built in beforeAll (hook timeout), so no single test pays for the start and none runs near the test timeout.
let empty: PGlite;
let migrated: PGlite;
beforeAll(async () => {
  empty = await PGlite.create();
  migrated = await PGlite.create();
  await migrate(migrated);
}, 60_000);
// every clone holds its own WASM heap until closed: left open, a file with many tests grew one worker past the CI
// runner's memory (16 GB) and the job was cancelled. A clone made in a test closes when that test ends; one made in a
// hook (a world shared by the file) closes with the file.
const fileScoped: PGlite[] = [];
afterAll(async () => {
  await Promise.all([...fileScoped.splice(0), empty, migrated].map((pg) => pg?.close()));
});
/** A fresh database for one test – empty, or with all migrations applied. */
export async function freshPg(opts: { migrated?: boolean } = {}): Promise<PGlite> {
  const pg = (await (opts.migrated ? migrated : empty).clone()) as PGlite; // clone() is typed as the interface, returns a PGlite
  try {
    onTestFinished(() => pg.close());
  } catch {
    fileScoped.push(pg); // not inside a test (beforeAll): closed with the file
  }
  return pg;
}

export async function setup(start = new Date('2026-11-26T07:00:00Z'), keyFile = join(mkdtempSync(join(tmpdir(), 'eg-key-')), 'root.key'), appOptions: Partial<AppOptions> = {}) {
  const pg = await freshPg({ migrated: true });
  const db = drizzle(pg, { schema }) as unknown as Db;
  const clock = { now: start };
  const logs: string[] = [];
  const keyProvider = new FileKeyProvider(keyFile);
  const sendBlobs = new FileBlobStore(mkdtempSync(join(tmpdir(), 'envguard-data-')), 'send');
  await ready;
  const serverKey = newKey();
  const app = createApp({ db, sql: pg, now: () => clock.now, log: (l) => logs.push(l), keyProvider, sendBlobs, serverKey, ...appOptions });
  const responses: string[] = [];

  async function call(method: string, path: string, token?: string, body?: string, headers: Record<string, string> = {}) {
    const res = await app.request(path, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      ...(body !== undefined ? { body } : {}),
    });
    const text = await res.text();
    responses.push(text);
    return { status: res.status, text, json: text ? (JSON.parse(text) as any) : undefined };
  }

  async function token(input: { type?: TokenType; scopes: Scope[]; projectId?: string; organizationId: string; env?: string; expiresAt?: Date; createdByUserId?: string }) {
    return createToken(db, {
      type: input.type ?? 'deploy',
      name: 'test',
      expiresAt: input.expiresAt ?? new Date('2027-01-01T00:00:00Z'),
      ...input,
    });
  }

  async function org(name: string) {
    const [row] = await db.insert(organizations).values({ name }).returning({ id: organizations.id });
    return (row as { id: string }).id;
  }

  return { pg, db, app, clock, logs, responses, sendBlobs, serverKey, call, token, org, keyFile, keyProvider, createProject: (slug: string, organizationId: string) => createProject(db, { slug, organizationId }) };
}

/**
 * Records, for every `db.transaction`, whether it held an advisory lock when its callback finished (pg_locks, same tx).
 * PGlite is one connection, so a real race cannot be staged: this checks the check-then-write runs under the lock.
 */
export function advisoryLocksIn(db: Db): boolean[] {
  const seen: boolean[] = [];
  const original = db.transaction.bind(db);
  vi.spyOn(db, 'transaction').mockImplementation(((fn: (tx: Db) => Promise<unknown>, cfg?: unknown) =>
    original(async (tx) => {
      const out = await fn(tx as unknown as Db);
      const locks = await tx.execute(sql`select 1 from pg_locks where locktype = 'advisory'`);
      seen.push(((locks as { rows?: unknown[] }).rows ?? (locks as unknown as unknown[])).length > 0);
      return out;
    }, cfg as never)) as typeof db.transaction);
  return seen;
}

// one fake KMS key for all fake wrappers, so a wrapper with another keyRef can still unwrap an older blob
let fakeKmsKey: Uint8Array | undefined;
/**
 * A KMS stand-in: libsodium seal/open with a fixed random key, aad = kms:<org>:<keyRef> (another org or key ref fails).
 * fail() = the KmsError text the fake KMS fails with right now (null = works); throwPlain() = an unexpected library error;
 * wrongKey() = unwrap returns another 32-byte key; every key unwrap returns is kept in `returned` (to check it was wiped).
 */
export function fakeWrapper(opts: { provider?: KmsProvider; keyRef?: string; fail?: () => string | null; throwPlain?: () => string | null; delay?: () => Promise<void>; wrongKey?: () => boolean } = {}): KeyWrapper & { calls: { wrap: number; unwrap: number }; returned: Uint8Array[] } {
  const provider = opts.provider ?? 'aws';
  const keyRef = opts.keyRef ?? 'fake-key-1';
  const calls = { wrap: 0, unwrap: 0 };
  const returned: Uint8Array[] = [];
  const check = () => {
    const plain = opts.throwPlain?.();
    if (plain) throw new Error(plain);
    const failure = opts.fail?.();
    if (failure) throw new KmsError(provider, failure);
  };
  return {
    provider,
    keyRef,
    calls,
    returned,
    async wrap(key, ctx) {
      calls.wrap += 1;
      check();
      await ready;
      fakeKmsKey ??= newKey();
      return JSON.stringify(seal(fakeKmsKey, key, `kms:${ctx.organizationId}:${keyRef}`));
    },
    async unwrap(wrapped, ref, ctx) {
      calls.unwrap += 1;
      await opts.delay?.(); // a gate: holds the unwrap in flight
      check();
      await ready;
      fakeKmsKey ??= newKey();
      const key = open(fakeKmsKey, JSON.parse(wrapped), `kms:${ctx.organizationId}:${ref}`);
      const out = opts.wrongKey?.() ? newKey() : key;
      returned.push(out);
      return out;
    },
    describe: () => `fake ${provider} key ${keyRef}`,
  };
}
