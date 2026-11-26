/** CLI ↔ envguard-server in one process: the real server app over PGlite, reached through io.fetch. */
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { setup } from '../../server/test/helpers.js';
import { snapshots } from '../../server/src/db/schema.js';
import { run, tmpTree } from './helpers.js';

const examples = new URL('../../../examples/shop-backend/', import.meta.url);
const SENTINEL = 'cli-registry-sentinel-value';
const URL0 = 'https://registry.test';

async function world() {
  const t = await setup();
  const org = await t.org('A');
  const p = await t.createProject('shop-backend', org);
  const pat = await t.token({ organizationId: org, type: 'pat', scopes: ['manifest:publish', 'manifest:read', 'env:report', 'env:read'] });
  const reader = await t.token({ organizationId: org, projectId: p.id, scopes: ['manifest:read'] });
  const root = tmpTree({
    'env.schema.yaml': readFileSync(new URL('env.schema.yaml', examples), 'utf8'),
    '.envguardrc': `project = shop-backend\nmanifest = ./env.manifest.json\n\n[profile.prod]\npath = ./prod.env\nenv = prod\n`,
    'prod.env': `# envguard: version=1.2.0\nAPP_ENV=production\nDATABASE_URL=postgres://shop:${SENTINEL}@db1.int:5432/shop\nMAIL_HOST=smtp.example.com\nLOG_LEVEL=warn\nPAYMENT_API_KEY=sk_live_${SENTINEL}\n`,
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
    expect(readFileSync(rc, 'utf8')).toBe(`registry = ${URL0}\ntoken = ${w.pat}\n`);
    expect(statSync(rc).mode & 0o777).toBe(0o600);
    // a second login replaces the lines and keeps profiles
    writeFileSync(rc, `token = old\n\n[profile.x]\npath = ./x.env\n`, { mode: 0o600 });
    await w.cli(['login', '--registry', URL0], { stdin: async () => w.pat });
    expect(readFileSync(rc, 'utf8')).toBe(`registry = ${URL0}\ntoken = ${w.pat}\n\n[profile.x]\npath = ./x.env\n`);
    expect((await w.cli(['login', '--registry', URL0], { stdin: async () => 'egp_' + 'x'.repeat(43) })).code).toBe(8);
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
