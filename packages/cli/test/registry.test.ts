/** CLI ↔ envguard-server in one process: the real server app over PGlite, reached through io.fetch. */
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { setup } from '../../server/test/helpers.js';
import { customers, projects, snapshots, users } from '../../server/src/db/schema.js';
import { run, tmpTree } from './helpers.js';

const examples = new URL('../../../examples/shop-backend/', import.meta.url);
const SENTINEL = 'cli-registry-sentinel-value';
const URL0 = 'https://registry.test';

async function world() {
  const t = await setup();
  const org = await t.org('A');
  const p = await t.createProject('shop-backend', org);
  // a PAT works only while its creator is active, with at most the creator's role (SEC-01)
  const [dev] = await t.db.insert(users).values({ organizationId: org, email: 'dev@example.com', name: 'Dev', role: 'maintainer', passwordHash: 'x' }).returning({ id: users.id });
  const pat = await t.token({ organizationId: org, type: 'pat', scopes: ['manifest:publish', 'manifest:read', 'env:report', 'env:read'], createdByUserId: dev!.id });
  const reader = await t.token({ organizationId: org, projectId: p.id, scopes: ['manifest:read'] });
  const root = tmpTree({
    'env.schema.yaml': readFileSync(new URL('env.schema.yaml', examples), 'utf8'),
    '.envguardrc': `project = shop-backend\nmanifest = ./env.manifest.json\n\n[profile.prod]\npath = ./prod.env\nenv = prod\n`,
    'prod.env': `# envguard: version=1.2.0\nAPP_ENV=production\nDATABASE_URL=postgres://shop:${SENTINEL}@db1.int:5432/shop\nMAIL_HOST=smtp.example.com\nLOG_LEVEL=warn\nLEGACY_CACHE=memcached://10.0.0.5\nPAYMENT_API_KEY=sk_live_${SENTINEL}\n`,
  });
  const fetch = ((input: string | URL | Request, init?: RequestInit) => t.app.request(String(input), init)) as typeof globalThis.fetch;
  const cli = (argv: string[], over: Record<string, unknown> = {}) => run(argv, { cwd: root, fetch, ...over });
  return { t, org, p, pat: pat.token, reader: reader.token, root, cli };
}

describe('envguard ↔ registry', () => {
  it('login stores registry + token in ~/.envguardrc (0600) and prints neither the token nor more', async () => {
    const w = await world();
    const r = await w.cli(['login', '--registry', URL0], { stdin: async () => `${w.pat}\n` });
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Logged in to https:\/\/registry\.test as personal token/);
    expect(r.stdout + r.stderr).not.toContain(w.pat.slice(4));
    const rc = join(w.root, '__home__', '.envguardrc');
    expect(readFileSync(rc, 'utf8')).toBe(`registry = ${URL0}\n//registry.test/:_authToken = ${w.pat}\n`);
    expect(statSync(rc).mode & 0o777).toBe(0o600);
    // a second login replaces the lines and keeps profiles
    writeFileSync(rc, `token = old\n\n[profile.x]\npath = ./x.env\n`, { mode: 0o600 });
    await w.cli(['login', '--registry', URL0], { stdin: async () => w.pat });
    // an old plain `token = …` is replaced by the per-registry key; profiles stay
    expect(readFileSync(rc, 'utf8')).toBe(`registry = ${URL0}\n//registry.test/:_authToken = ${w.pat}\n\n[profile.x]\npath = ./x.env\n`);
    expect((await w.cli(['login', '--registry', URL0], { stdin: async () => 'egp_' + 'x'.repeat(43) })).code).toBe(8);
  });

  it('one token per registry: the //host/:_authToken matching the registry is used; ENVGUARD_TOKEN still wins', async () => {
    const w = await world();
    const rc = join(w.root, '__home__', '.envguardrc');
    mkdirSync(join(w.root, '__home__'), { recursive: true });
    // two registries in ~/.envguardrc; the project points to registry.test
    writeFileSync(rc, `registry = ${URL0}\n//other.example/:_authToken = egp_${'o'.repeat(43)}\n//registry.test/:_authToken = ${w.pat}\n`, { mode: 0o600 });
    expect((await w.cli(['export', '--version', '1.30.0', '--publish'])).code).toBe(0);
    writeFileSync(rc, `registry = ${URL0}\n//registry.test/:_authToken = egp_${'x'.repeat(43)}\n`, { mode: 0o600 });
    expect((await w.cli(['export', '--version', '1.30.0', '--publish'])).code).toBe(8); // wrong token for this registry
    expect((await w.cli(['export', '--version', '1.30.0', '--publish'], { env: { ENVGUARD_TOKEN: w.pat } })).code).toBe(0);
    // config list masks the per-registry token
    const list = await w.cli(['config', 'list', '--show-origin']);
    expect(list.stdout).toMatch(/\/\/registry\.test\/:_authToken = egp_\*\*\*\*/);
    expect(list.stdout).not.toContain('x'.repeat(43));
  });

  it('export --publish → check/sync fetch 1.30.0 from the registry → snapshot with fingerprints only', async () => {
    const w = await world();
    await w.cli(['login', '--registry', URL0], { stdin: async () => w.pat });
    const pub = await w.cli(['export', '--version', '1.30.0', '--git-sha', 'abc', '--publish']);
    expect(pub.code).toBe(0);
    expect(pub.stdout).toMatch(/Published shop-backend 1\.30\.0 to https:\/\/registry\.test/);
    expect((await w.cli(['export', '--version', '1.30.0', '--git-sha', 'abc', '--publish'])).stdout).toMatch(/already published/);
    rmSync(join(w.root, 'env.manifest.json')); // the deploy machine has no manifest file

    const check = await w.cli(['check', '--profile', 'prod', '--to', '1.30.0']);
    expect(check.code).toBe(3);
    expect(check.stderr).toMatch(/Using manifest 1\.30\.0 from https:\/\/registry\.test/);

    const sync = await w.cli(['sync', '--profile', 'prod', '--to', '1.30.0', '--accept-defaults', '--non-interactive', '--set', 'SENTRY_DSN=https://k@sentry.example.com/1']);
    expect(sync.code).toBe(0);
    expect(sync.stdout).toMatch(/Snapshot sent to https:\/\/registry\.test \(prod, \d+ keys, fingerprints only\)/);
    const [snap] = await w.t.db.select().from(snapshots);
    const items = snap?.items as { key: string; state: string; fingerprint?: string }[];
    expect(items.find((i) => i.key === 'PAYMENT_API_KEY')).toMatchObject({ state: 'set', fingerprint: expect.stringMatching(/^[0-9a-f]{8}$/) });
    expect(snap?.version).toBe('1.30.0');
    // the audit log learns what the sync did – names only
    const { auditEvents } = await import('../../server/src/db/schema.js');
    const audit = (await w.t.db.select().from(auditEvents)).filter((e) => ['sync', 'generate', 'rename', 'remove'].includes(e.action));
    expect(audit.find((e) => e.action === 'sync')).toMatchObject({ env: 'prod', fromVersion: '1.2.0', toVersion: '1.30.0' });
    expect(audit.filter((e) => e.action === 'rename').map((e) => e.key)).toEqual(['MAIL_HOST → SMTP_HOST']);
    expect(audit.filter((e) => e.action === 'remove').map((e) => e.key)).toEqual(['LEGACY_CACHE']);
    expect(audit.filter((e) => e.action === 'generate').map((e) => e.key)).toContain('APP_KEY');
    expect(JSON.stringify(audit)).not.toContain(SENTINEL);
    const everything = JSON.stringify(snap) + sync.stdout + sync.stderr + check.stdout + check.stderr + w.t.logs.join('');
    expect(everything).not.toContain(SENTINEL);
    expect(everything).not.toContain(w.pat.slice(4));
  });

  it('diff --from/--to with versions uses the registry; auth and network failures have their exit codes', async () => {
    const w = await world();
    await w.cli(['login', '--registry', URL0], { stdin: async () => w.pat });
    await w.cli(['export', '--version', '1.30.0', '--publish']);
    const m12 = readFileSync(new URL('history/env.manifest-1.2.0.json', examples), 'utf8');
    await w.t.call('POST', '/api/v1/projects/shop-backend/manifests', w.pat, m12);
    const d = await w.cli(['diff', '--from', '1.2.0', '--to', '1.30.0']);
    expect(d.code).toBe(0);
    expect(d.stdout).toMatch(/MAIL_HOST +renamed +→ SMTP_HOST/);
    // a reader token cannot report a snapshot: sync still succeeds, only warns
    rmSync(join(w.root, 'env.manifest.json'));
    const s = await w.cli(['sync', '--profile', 'prod', '--to', '1.30.0', '--accept-defaults', '--non-interactive', '--set', 'SENTRY_DSN=https://k@sentry.example.com/1'], { env: { ENVGUARD_TOKEN: w.reader } });
    expect(s.code).toBe(0);
    expect(s.stderr).toMatch(/warning: snapshot not sent: Registry refused the token/);
    expect((await w.cli(['check', '--profile', 'prod', '--to', '9.9.9'])).code).toBe(7);
    expect((await w.cli(['check', '--profile', 'prod', '--to', '1.30.0'], { env: { ENVGUARD_TOKEN: 'egp_' + 'y'.repeat(43) } })).code).toBe(8);
    const offline = (async () => {
      throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    }) as unknown as typeof fetch;
    const off = await w.cli(['check', '--profile', 'prod', '--to', '1.31.0'], { fetch: offline });
    expect(off.code).toBe(6);
    expect(off.stderr).toMatch(/not reachable \(ECONNREFUSED\)/);
  });
});

describe('envguard ↔ vault', () => {
  it('sync fills source: vault:<path> from the vault; the value never appears in output; check does not ask for it', async () => {
    const w = await world();
    const { Vault } = await import('../../server/src/vault/vault.js');
    const vault = new Vault(w.t.db, w.t.keyProvider, () => w.t.clock.now);
    const { uuidv7 } = await import('../../server/src/ids.js');
    const adminId = uuidv7();
    const s = await vault.startSetup(w.org, adminId);
    const groups = (s.bundle as string).split('-').slice(1);
    await vault.confirmSetup(w.org, adminId, s.setupId, Object.fromEntries((s.ask as number[]).map((i: number) => [String(i), groups[i - 1] as string])));
    await vault.enableProject(w.org, w.p.id);
    const VALUE = `sk_live_from_vault_${SENTINEL}_x`;
    await vault.write(w.org, w.p.id, 'prod', 'payments/gateway', VALUE, null);
    const prod = await w.t.token({ organizationId: w.org, projectId: w.p.id, env: 'prod', scopes: ['manifest:read', 'manifest:publish', 'env:report', 'vault:read'] });
    const env = { ENVGUARD_REGISTRY: URL0, ENVGUARD_TOKEN: prod.token };
    expect((await w.cli(['export', '--version', '1.30.0', '--publish'], { env })).code).toBe(0);
    writeFileSync(join(w.root, 'prod.env'), `# envguard: version=1.2.0\nAPP_ENV=production\nDATABASE_URL=postgres://shop:pw@db1.int:5432/shop\nMAIL_HOST=smtp.example.com\n`);

    const check = await w.cli(['check', '--profile', 'prod', '--json'], { env });
    const json = JSON.parse(check.stdout);
    expect(json.needsInput).not.toContain('PAYMENT_API_KEY');
    expect(json.items.find((i: { key: string }) => i.key === 'PAYMENT_API_KEY')).toMatchObject({ autoFix: true, source: 'vault' });

    const dry = await w.cli(['sync', '--profile', 'prod', '--accept-defaults', '--non-interactive', '--dry-run', '--set', 'SENTRY_DSN=https://k@sentry.example.com/1'], { env });
    const sync = await w.cli(['sync', '--profile', 'prod', '--accept-defaults', '--non-interactive', '--set', 'SENTRY_DSN=https://k@sentry.example.com/1'], { env });
    expect(sync.code).toBe(0);
    expect(sync.stdout).toMatch(/PAYMENT_API_KEY {2}from vault payments\/gateway · SET · [0-9a-f]{8}/);
    expect(readFileSync(join(w.root, 'prod.env'), 'utf8')).toContain(`PAYMENT_API_KEY=${VALUE}`);
    for (const r of [check, dry, sync]) expect(r.stdout + r.stderr).not.toContain(VALUE);
    expect(w.t.logs.join('')).not.toContain(VALUE);

    // a new value in the vault (rotation) replaces the one already in .env; unchanged → nothing to write
    const ROTATED = `sk_live_rotated_${SENTINEL}_y`;
    await vault.write(w.org, w.p.id, 'prod', 'payments/gateway', ROTATED, null);
    const rot = await w.cli(['sync', '--profile', 'prod', '--non-interactive'], { env });
    expect(rot.code).toBe(0);
    expect(rot.stdout).toMatch(/PAYMENT_API_KEY {2}updated from vault payments\/gateway · SET · [0-9a-f]{8}/);
    const rotated = readFileSync(join(w.root, 'prod.env'), 'utf8');
    expect(rotated).toContain(`PAYMENT_API_KEY=${ROTATED}`);
    expect(rotated).not.toContain(VALUE);
    const again = await w.cli(['sync', '--profile', 'prod', '--non-interactive'], { env });
    expect(again.stdout).toMatch(/Already up to date/);
    // --set wins over the vault
    const set = await w.cli(['sync', '--profile', 'prod', '--non-interactive', '--set', 'PAYMENT_API_KEY=sk_live_given'], { env });
    expect(set.code).toBe(0);
    expect(readFileSync(join(w.root, 'prod.env'), 'utf8')).toContain('PAYMENT_API_KEY=sk_live_given');
    // nothing is missing, so an unreachable registry only warns – the sync goes on without the vault
    const offline = (async () => {
      throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    }) as unknown as typeof fetch;
    const off = await w.cli(['sync', '--profile', 'prod', '--non-interactive'], { env, fetch: offline });
    expect(off.code).toBe(0);
    expect(off.stderr).toMatch(/warning: vault not checked/);
    for (const r of [rot, again, set, off]) expect(r.stdout + r.stderr).not.toMatch(new RegExp(`${VALUE}|${ROTATED}`));
    expect(w.t.logs.join('')).not.toContain(ROTATED);

    // a token for staging cannot read prod's vault: sync stops with exit 8 instead of asking for the key
    const staging = await w.t.token({ organizationId: w.org, projectId: w.p.id, env: 'staging', scopes: ['manifest:read', 'vault:read'] });
    writeFileSync(join(w.root, 'prod.env'), `# envguard: version=1.2.0\nAPP_ENV=production\n`);
    const denied = await w.cli(['sync', '--profile', 'prod', '--accept-defaults', '--non-interactive'], { env: { ENVGUARD_REGISTRY: URL0, ENVGUARD_TOKEN: staging.token } });
    expect(denied.code).toBe(8);
    expect(denied.stderr).toMatch(/valid only for environment staging/);

    // a token WITHOUT vault:read works as before the vault existed: the key is asked for (here: needs input → 3), no warning
    const plain = await w.t.token({ organizationId: w.org, projectId: w.p.id, env: 'prod', scopes: ['manifest:read'] });
    const penv = { ENVGUARD_REGISTRY: URL0, ENVGUARD_TOKEN: plain.token };
    const asked = await w.cli(['sync', '--profile', 'prod', '--accept-defaults', '--non-interactive', '--set', 'SENTRY_DSN=https://k@sentry.example.com/1', '--set', 'DATABASE_URL=postgres://a:b@h:5432/d'], { env: penv });
    expect(asked.code).toBe(3);
    expect(asked.stderr).toMatch(/needs input: .*PAYMENT_API_KEY/);
    const given = await w.cli(['sync', '--profile', 'prod', '--accept-defaults', '--non-interactive', '--set', 'SENTRY_DSN=https://k@sentry.example.com/1', '--set', 'DATABASE_URL=postgres://a:b@h:5432/d', '--set', 'SMTP_HOST=smtp.example.com', '--set', 'PAYMENT_API_KEY=sk_live_given'], { env: penv });
    expect(given.code).toBe(0);
    const chk = await w.cli(['check', '--profile', 'prod'], { env: penv });
    expect(chk.stderr).not.toMatch(/vault not checked/);
  });

  it('a vault-sourced value missing for this environment says so; --accept-defaults is suggested only when it would help', async () => {
    const w = await world();
    const { Vault } = await import('../../server/src/vault/vault.js');
    const vault = new Vault(w.t.db, w.t.keyProvider, () => w.t.clock.now);
    const { uuidv7 } = await import('../../server/src/ids.js');
    const adminId = uuidv7();
    const s = await vault.startSetup(w.org, adminId);
    const groups = (s.bundle as string).split('-').slice(1);
    await vault.confirmSetup(w.org, adminId, s.setupId, Object.fromEntries((s.ask as number[]).map((i: number) => [String(i), groups[i - 1] as string])));
    await vault.enableProject(w.org, w.p.id);
    const VALUE = `sk_live_staging_only_${SENTINEL}_x`;
    await vault.write(w.org, w.p.id, 'staging', 'payments/gateway', VALUE, null);
    const prod = await w.t.token({ organizationId: w.org, projectId: w.p.id, env: 'prod', scopes: ['manifest:read', 'manifest:publish', 'vault:read'] });
    const env = { ENVGUARD_REGISTRY: URL0, ENVGUARD_TOKEN: prod.token };
    expect((await w.cli(['export', '--version', '1.30.0', '--publish'], { env })).code).toBe(0);
    writeFileSync(join(w.root, 'prod.env'), `# envguard: version=1.2.0\nAPP_ENV=production\nDATABASE_URL=postgres://shop:pw@db1.int:5432/shop\nMAIL_HOST=smtp.example.com\n`);
    const base = ['sync', '--profile', 'prod', '--non-interactive', '--set', 'SENTRY_DSN=https://k@sentry.example.com/1'];

    // only PAYMENT_API_KEY is left and it has no default → no --accept-defaults hint
    const r = await w.cli([...base, '--accept-defaults'], { env });
    expect(r.code).toBe(3);
    expect(r.stderr).toMatch(/needs input: PAYMENT_API_KEY \(use --set KEY=VALUE, --answers file\.json, or run in a terminal\)/);
    expect(r.stderr).toContain('PAYMENT_API_KEY: vault has no value for payments/gateway in environment prod');
    expect(r.stderr).not.toContain('--accept-defaults');
    const dry = await w.cli([...base, '--accept-defaults', '--dry-run'], { env });
    expect(dry.code).toBe(3);
    expect(dry.stderr).toContain('PAYMENT_API_KEY: vault has no value for payments/gateway in environment prod');

    // without --accept-defaults, variables with a default are missing too → the hint is useful
    const d = await w.cli(base, { env });
    expect(d.code).toBe(3);
    expect(d.stderr).toMatch(/needs input: .*PAYMENT_API_KEY.*--accept-defaults/);
    expect(d.stderr).toContain('PAYMENT_API_KEY: vault has no value for payments/gateway in environment prod');
    for (const x of [r, dry, d]) expect(x.stdout + x.stderr).not.toContain(VALUE);
  });
});

describe('envguard diff --reveal', () => {
  const tty = (answer: boolean) => ({
    isTTY: true,
    prompter: { select: async () => '', text: async () => '', confirm: async () => answer },
  });

  it('terminal + confirmation only, recorded in the audit log before values are shown; never with --json', async () => {
    const w = await world();
    writeFileSync(join(w.root, '.envguardrc'), `project = shop-backend\nregistry = ${URL0}\nmanifest = ./env.manifest.json\n\n[profile.local]\npath = ./.env\n\n[profile.prod]\npath = ./prod.env\nenv = prod\n`);
    writeFileSync(join(w.root, '.env'), `APP_ENV=local\nPAYMENT_API_KEY=sk_test_local_value\n`);
    await w.cli(['export', '--version', '1.30.0'], { env: { ENVGUARD_TOKEN: w.pat } });
    const env = { ENVGUARD_TOKEN: w.pat };

    expect((await w.cli(['diff', 'prod', '--reveal'], { env })).code).toBe(2); // no terminal
    expect((await w.cli(['diff', 'prod', '--reveal', '--json'], { env, ...tty(true) })).code).toBe(2);

    const declined = await w.cli(['diff', 'prod', '--reveal'], { env, ...tty(false) });
    expect(declined.code).toBe(0);
    expect(declined.stdout).not.toContain(SENTINEL);
    expect(declined.stdout).not.toContain('sk_test_local_value');

    const offline = (async () => {
      throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    }) as unknown as typeof fetch;
    const failed = await w.cli(['diff', 'prod', '--reveal'], { env, fetch: offline, ...tty(true) });
    expect(failed.code).toBe(6); // the audit could not be written → nothing is revealed
    expect(failed.stdout + failed.stderr).not.toContain(SENTINEL);

    const shown = await w.cli(['diff', 'prod', '--reveal'], { env, ...tty(true) });
    expect(shown.code).toBe(0);
    expect(shown.stdout).toContain(`sk_live_${SENTINEL}`);
    expect(shown.stdout).toContain('sk_test_local_value');
    expect(shown.stdout).toMatch(/secret value\(s\) revealed/);
    const { auditEvents } = await import('../../server/src/db/schema.js');
    const rows = (await w.t.db.select().from(auditEvents)).filter((e) => e.action === 'env.reveal');
    expect(rows.map((e) => `${e.env}:${e.key}`).sort()).toEqual(expect.arrayContaining(['local:PAYMENT_API_KEY', 'prod:PAYMENT_API_KEY']));
    expect(JSON.stringify(rows)).not.toContain(SENTINEL);

    // without a registry: shown, with a warning that nothing was recorded
    writeFileSync(join(w.root, '.envguardrc'), `project = shop-backend\nmanifest = ./env.manifest.json\n\n[profile.local]\npath = ./.env\n\n[profile.prod]\npath = ./prod.env\nenv = prod\n`);
    const local = await w.cli(['diff', 'prod', '--reveal'], { env: {}, ...tty(true) });
    expect(local.code).toBe(0);
    expect(local.stderr).toMatch(/not recorded in any audit log/);
  });
});

describe('registry transport (SEC-14) and per-environment fingerprint key (SEC-06)', () => {
  it('a plain http:// registry outside loopback is refused before any request; loopback http is allowed', async () => {
    const w = await world();
    const calls: string[] = [];
    const spy = (async (input: string | URL | Request) => {
      calls.push(String(input));
      return new Response(JSON.stringify({ error: 'x', code: 'token_invalid' }), { status: 401 });
    }) as unknown as typeof fetch;
    const rc = (url: string) => writeFileSync(join(w.root, '.envguardrc'), `project = shop-backend\nregistry = ${url}\n\n[profile.prod]\npath = ./prod.env\nenv = prod\n`);
    rc('http://envguard.firma.sk');
    const r = await w.cli(['check', '--profile', 'prod'], { env: { ENVGUARD_TOKEN: w.pat }, fetch: spy });
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/https:\/\//);
    expect(calls).toEqual([]); // the token never left
    expect(r.stdout + r.stderr).not.toContain(w.pat);
    for (const ok of ['http://localhost:8080', 'http://127.0.0.1:8080', 'http://[::1]:8080']) {
      calls.length = 0;
      rc(ok);
      expect((await w.cli(['check', '--profile', 'prod'], { env: { ENVGUARD_TOKEN: w.pat }, fetch: spy })).code, ok).toBe(8);
      expect(calls.length, ok).toBeGreaterThan(0);
    }
  });

  it('every registry request refuses redirects; a redirect is a clear error and the token is not re-sent', async () => {
    const w = await world();
    const inits: (RequestInit | undefined)[] = [];
    const spy = (async (_input: string | URL | Request, init?: RequestInit) => {
      inits.push(init);
      // what undici does for redirect: 'error' when the server answers 307
      throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') });
    }) as unknown as typeof fetch;
    writeFileSync(join(w.root, '.envguardrc'), `project = shop-backend\nregistry = ${URL0}\n\n[profile.prod]\npath = ./prod.env\nenv = prod\n`);
    const r = await w.cli(['check', '--profile', 'prod'], { env: { ENVGUARD_TOKEN: w.pat }, fetch: spy });
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/redirect/);
    expect(inits.length).toBeGreaterThan(0);
    expect(inits.every((i) => i?.redirect === 'error')).toBe(true);
  });

  it('a sync asks for the key of its own environment and refuses a key for another one', async () => {
    const w = await world();
    const prod = await w.t.token({ organizationId: w.org, projectId: w.p.id, env: 'prod', scopes: ['manifest:read', 'manifest:publish', 'env:report'] });
    writeFileSync(join(w.root, '.envguardrc'), `project = shop-backend\nregistry = ${URL0}\nmanifest = ./env.manifest.json\n\n[profile.prod]\npath = ./prod.env\nenv = prod\n`);
    await w.cli(['export', '--version', '1.30.0', '--publish'], { env: { ENVGUARD_TOKEN: prod.token } });
    const seen: string[] = [];
    let lie = false;
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push(String(input));
      if (lie && String(input).includes('/fingerprint-key')) return new Response(JSON.stringify({ key: 'a'.repeat(64), env: 'staging' }), { status: 200, headers: { 'content-type': 'application/json' } });
      return w.t.app.request(String(input), init);
    }) as typeof globalThis.fetch;
    const ok = await w.cli(['sync', '--profile', 'prod', '--non-interactive', '--accept-defaults', '--set', 'PAYMENT_API_KEY=sk_live_x', '--set', 'SENTRY_DSN=https://k@sentry.example/1'], { env: { ENVGUARD_TOKEN: prod.token }, fetch });
    expect(seen.some((u) => u.endsWith('/fingerprint-key?env=prod'))).toBe(true);
    expect(ok.stdout + ok.stderr).toMatch(/Snapshot sent/);
    lie = true;
    const sync2 = await w.cli(['sync', '--profile', 'prod', '--non-interactive'], { env: { ENVGUARD_TOKEN: prod.token }, fetch });
    expect(sync2.stdout + sync2.stderr).toMatch(/fingerprint key of another environment/);
  });
});

describe('envguard ↔ registry: client/project names', () => {
  const WARN = 'warning: project shop-backend is now acme/shop-backend – set project = acme/shop-backend in .envguardrc';

  /** The project moves under client acme; a published manifest lets check/sync run without a local manifest file. */
  async function moved(project = 'shop-backend') {
    const w = await world();
    await w.cli(['login', '--registry', URL0], { stdin: async () => w.pat });
    expect((await w.cli(['export', '--version', '1.30.0', '--publish'])).code).toBe(0);
    const [acme] = await w.t.db.insert(customers).values({ organizationId: w.org, slug: 'acme', name: 'ACME' }).returning({ id: customers.id });
    await w.t.db.update(projects).set({ customerId: acme!.id }); // the world has this one project only
    writeFileSync(join(w.root, '.envguardrc'), readFileSync(join(w.root, '.envguardrc'), 'utf8').replace('project = shop-backend', `project = ${project}`));
    rmSync(join(w.root, 'env.manifest.json'));
    return w;
  }

  it('an old bare name still works and warns exactly once on stderr', async () => {
    const w = await moved();
    const r = await w.cli(['sync', '--profile', 'prod', '--to', '1.30.0', '--accept-defaults', '--non-interactive', '--set', 'SENTRY_DSN=https://k@sentry.example.com/1']);
    expect(r.code).toBe(0);
    expect(r.stderr.split(WARN).length - 1).toBe(1);
    expect(r.stdout).not.toContain('warning');
  });

  it('the full name gives no warning', async () => {
    const w = await moved('acme/shop-backend');
    const r = await w.cli(['check', '--profile', 'prod', '--to', '1.30.0']);
    expect(r.code).toBe(3);
    expect(r.stderr).not.toContain('warning');
  });

  it('check --json with the old name keeps stdout valid JSON', async () => {
    const w = await moved();
    const r = await w.cli(['check', '--profile', 'prod', '--to', '1.30.0', '--json']);
    expect(r.stderr).toContain(WARN);
    expect(() => JSON.parse(r.stdout)).not.toThrow();
    expect(r.stdout).not.toContain('is now acme/shop-backend');
  });

  it('a proxy that decodes %2F (404 with an HTML body) gets a hint about AllowEncodedSlashes', async () => {
    const w = await world();
    const fetch = (async () => new Response('<html>Not Found</html>', { status: 404 })) as unknown as typeof globalThis.fetch;
    writeFileSync(join(w.root, '.envguardrc'), readFileSync(join(w.root, '.envguardrc'), 'utf8').replace('project = shop-backend', 'project = acme/shop-backend'));
    const r = await w.cli(['check', '--profile', 'prod', '--to', '1.30.0'], { fetch, env: { ENVGUARD_REGISTRY: URL0, ENVGUARD_TOKEN: w.pat } });
    expect(r.code).toBe(7);
    expect(r.stderr).toContain('AllowEncodedSlashes');
  });

  it('nginx decoding %2F reaches the server catch-all (404 {code: not_found}) – the hint shows too', async () => {
    const w = await world();
    const fetch = (async () => Response.json({ error: 'Not found', code: 'not_found' }, { status: 404 })) as unknown as typeof globalThis.fetch;
    writeFileSync(join(w.root, '.envguardrc'), readFileSync(join(w.root, '.envguardrc'), 'utf8').replace('project = shop-backend', 'project = acme/shop-backend'));
    const r = await w.cli(['check', '--profile', 'prod', '--to', '1.30.0'], { fetch, env: { ENVGUARD_REGISTRY: URL0, ENVGUARD_TOKEN: w.pat } });
    expect(r.code).toBe(7);
    expect(r.stderr).toContain('AllowEncodedSlashes');
  });

  it('a project the server does not know (404 project_not_found) gets no proxy hint', async () => {
    const w = await world();
    const fetch = (async () => Response.json({ error: 'Project not found', code: 'project_not_found' }, { status: 404 })) as unknown as typeof globalThis.fetch;
    writeFileSync(join(w.root, '.envguardrc'), readFileSync(join(w.root, '.envguardrc'), 'utf8').replace('project = shop-backend', 'project = acme/shop-backend'));
    const r = await w.cli(['check', '--profile', 'prod', '--to', '1.30.0'], { fetch, env: { ENVGUARD_REGISTRY: URL0, ENVGUARD_TOKEN: w.pat } });
    expect(r.code).toBe(7);
    expect(r.stderr).not.toContain('AllowEncodedSlashes');
  });
});
