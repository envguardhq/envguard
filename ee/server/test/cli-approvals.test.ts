/** envguard CLI ↔ Enterprise server in one process: four-eyes stops a deploy with exit 9 until a release is approved. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import sodium from 'libsodium-wrappers';
import { beforeAll, describe, expect, it } from 'vitest';
import type { ServerExtension } from '../../../packages/server/src/edition.js';
import { Vault } from '../../../packages/server/src/vault/vault.js';
import { setup } from '../../../packages/server/test/helpers.js';
import { admin, browser, code } from '../../../packages/server/test/session.js';
import { run, tmpTree } from '../../../packages/cli/test/helpers.js';
import { approvalRoutes, interceptApproval } from '../src/approvals.js';

beforeAll(async () => {
  await sodium.ready;
});
const examples = new URL('../../../examples/shop-backend/', import.meta.url);
const VALUE = 'sk_live_cli_four_eyes_sentinel_1';

describe('envguard check / sync with four-eyes', () => {
  it('exit 9 and a release request until a second person approves; then sync deploys with the vault value', async () => {
    const ext: ServerExtension = { edition: () => ({ edition: 'enterprise', license: { state: 'valid' } }), routes: approvalRoutes, intercept: interceptApproval };
    const t = await setup(undefined, undefined, { extension: ext });
    const org = await t.org('A');
    const p = await t.createProject('shop-backend', org);
    const a = await admin(t, org);
    const vault = new Vault(t.db, t.keyProvider, () => t.clock.now);
    const s = await vault.startSetup(org, (await t.db.query.users.findFirst())!.id);
    const groups = (s.bundle ?? "").split('-').slice(1);
    await vault.confirmSetup(org, (await t.db.query.users.findFirst())!.id, s.setupId, Object.fromEntries((s.ask as number[]).map((i: number) => [String(i), groups[i - 1] as string])));
    await vault.enableProject(org, p.id);
    await vault.write(org, p.id, 'prod', 'payments/gateway', VALUE, null);

    const root = tmpTree({
      'env.schema.yaml': readFileSync(new URL('env.schema.yaml', examples), 'utf8'),
      '.envguardrc': `project = shop-backend\nmanifest = ./env.manifest.json\n\n[profile.prod]\npath = ./prod.env\nenv = prod\n`,
      'prod.env': `# envguard: version=1.2.0\nAPP_ENV=production\nDATABASE_URL=postgres://shop:pw@db1.int:5432/shop\nMAIL_HOST=smtp.example.com\n`,
    });
    const fetch = ((input: string | URL | Request, init?: RequestInit) => t.app.request(String(input), init)) as typeof globalThis.fetch;
    const deploy = await t.token({ organizationId: org, projectId: p.id, env: 'prod', scopes: ['manifest:read', 'manifest:publish', 'env:report', 'vault:read'] });
    const env = { ENVGUARD_REGISTRY: 'https://registry.test', ENVGUARD_TOKEN: deploy.token };
    const cli = (argv: string[]) => run(argv, { cwd: root, fetch, env });
    expect((await cli(['export', '--version', '1.30.0', '--publish'])).code).toBe(0);

    // four-eyes on for prod
    const ab = browser(t);
    await ab.login(a.email, a.password, code(a.secret, t.clock.now));
    t.clock.now = new Date(t.clock.now.getTime() + 31_000);
    await ab.req('POST', '/api/v1/auth/reauth', { code: code(a.secret, t.clock.now) });
    expect((await ab.req('PUT', '/api/v1/approvals/settings', { enabled: true, envs: ['prod'] })).status).toBe(200);

    const sync = ['sync', '--profile', 'prod', '--accept-defaults', '--non-interactive', '--set', 'SENTRY_DSN=https://k@sentry.example.com/1'];
    // a dry run does not ask for approval, but the server refuses the protected vault values – exit 9, not 2
    const dry = await cli([...sync, '--dry-run']);
    expect(dry.code).toBe(9);
    expect(dry.stderr).toMatch(/not approved yet/);
    const blocked = await cli(['check', '--profile', 'prod']);
    expect(blocked.code).toBe(9);
    expect(blocked.stderr).toMatch(/Release 1\.30\.0 → prod waits for approval \(request [0-9a-f-]{36}\)/);
    const again = await cli(sync);
    expect(again.code).toBe(9);
    expect(readFileSync(join(root, 'prod.env'), 'utf8')).not.toContain(VALUE);
    // a token that may not ask for a release (manifest:read only): exit 9 too, saying who can ask – not exit 8
    const reader = await t.token({ organizationId: org, projectId: p.id, scopes: ['manifest:read'] });
    const other = await run(['check', '--profile', 'prod'], { cwd: root, fetch, env: { ...env, ENVGUARD_TOKEN: reader.token } });
    expect(other.code).toBe(9);
    expect(other.stderr).toMatch(/may not ask for it/);
    // one request, however often CI retries; the admin (another person than the token) approves it
    const pending = (await ab.req('GET', '/api/v1/approvals?status=pending')).json.approvals;
    expect(pending).toEqual([expect.objectContaining({ kind: 'release', target: '1.30.0', env: 'prod', requestedBy: expect.stringMatching(/^token /) })]);
    expect((await ab.req('POST', `/api/v1/approvals/${pending[0].id}/approve`)).json.status).toBe('approved');

    expect((await cli(['check', '--profile', 'prod'])).code).not.toBe(9);

    const ok = await cli(sync);
    expect(ok.code).toBe(0);
    expect(readFileSync(join(root, 'prod.env'), 'utf8')).toContain(`PAYMENT_API_KEY=${VALUE}`);
    expect(ok.stdout + ok.stderr + blocked.stdout + blocked.stderr).not.toContain(VALUE);
  });

  it('a Community server (no approvals route) changes nothing for the CLI', async () => {
    const t = await setup();
    const org = await t.org('A');
    const p = await t.createProject('shop-backend', org);
    const root = tmpTree({
      'env.schema.yaml': readFileSync(new URL('env.schema.yaml', examples), 'utf8'),
      '.envguardrc': `project = shop-backend\nmanifest = ./env.manifest.json\n\n[profile.prod]\npath = ./prod.env\nenv = prod\n`,
      'prod.env': `# envguard: version=1.2.0\nAPP_ENV=production\n`,
    });
    const fetch = ((input: string | URL | Request, init?: RequestInit) => t.app.request(String(input), init)) as typeof globalThis.fetch;
    const deploy = await t.token({ organizationId: org, projectId: p.id, env: 'prod', scopes: ['manifest:read', 'manifest:publish', 'env:report'] });
    const env = { ENVGUARD_REGISTRY: 'https://registry.test', ENVGUARD_TOKEN: deploy.token };
    expect((await run(['export', '--version', '1.30.0', '--publish'], { cwd: root, fetch, env })).code).toBe(0);
    const r = await run(['check', '--profile', 'prod'], { cwd: root, fetch, env });
    expect(r.code).toBe(3); // needs sync – no approval step, no warning
    expect(r.stderr).not.toMatch(/approval/);
  });
});
