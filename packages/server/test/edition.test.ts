import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AUDIT_DAYS, auditRetentionDays, type EditionInfo, type ServerExtension } from '../src/edition.js';
import { setup } from './helpers.js';
import { admin, browser, code } from './session.js';

async function signedInAdmin(extension?: ServerExtension) {
  const t = await setup(undefined, undefined, extension ? { extension } : {});
  const org = await t.org('A');
  const a = await admin(t, org);
  const b = browser(t);
  await b.login(a.email, a.password, code(a.secret, t.clock.now));
  return { t, b };
}
const fixed = (info: EditionInfo): ServerExtension => ({ edition: () => info });

describe('edition', () => {
  it('without Enterprise code: Community, no licence section, audit kept 90 days', async () => {
    const { b } = await signedInAdmin();
    const sys = await b.req('GET', '/api/v1/system');
    expect(sys.status).toBe(200);
    expect(sys.json).toMatchObject({ edition: 'community', license: null, users: { active: 1 }, audit: { retentionDays: AUDIT_DAYS } });
    expect((await browser({ app: (await setup()).app }).req('GET', '/api/v1/edition')).json).toEqual({ edition: 'community' });
  });

  it('with the extension: /system shows the licence to admins; the public endpoint only the edition name', async () => {
    const ext = fixed({ edition: 'enterprise', license: { state: 'valid', customer: 'Acme s.r.o.', expiresAt: '2027-11-01T00:00:00.000Z', users: 50, source: '/data/license.key' } });
    const { t, b } = await signedInAdmin(ext);
    const sys = await b.req('GET', '/api/v1/system');
    expect(sys.json).toMatchObject({ edition: 'enterprise', license: { state: 'valid', customer: 'Acme s.r.o.', users: 50 }, audit: { retentionDays: null } });
    const pub = await browser(t).req('GET', '/api/v1/edition');
    expect(pub.status).toBe(200);
    expect(pub.json).toEqual({ edition: 'enterprise' });
  });

  it('/system stays admin-only', async () => {
    const t = await setup(undefined, undefined, { extension: fixed({ edition: 'enterprise', license: { state: 'valid', customer: 'Acme' } }) });
    const org = await t.org('A');
    const v = await admin(t, org, { role: 'maintainer', email: 'm@example.com' });
    const b = browser(t);
    await b.login(v.email, v.password, code(v.secret, t.clock.now));
    expect((await b.req('GET', '/api/v1/system')).status).toBe(403);
    expect((await browser(t).req('GET', '/api/v1/system')).status).toBe(401);
  });

  it('audit retention: 90 days in Community, unlimited in Enterprise – also once the licence expired', () => {
    expect(auditRetentionDays({ edition: 'community' })).toBe(90);
    expect(auditRetentionDays({ edition: 'community', license: { state: 'invalid', problem: 'bad_signature' } })).toBe(90);
    expect(auditRetentionDays({ edition: 'enterprise', license: { state: 'expired' } })).toBeNull();
  });
});

describe('AGPL boundary', () => {
  it('nothing under packages/ imports Enterprise code (ee/) or the AWS SDK', () => {
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (['node_modules', 'dist', 'bundle'].includes(name)) continue;
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        // from '…', import '…', import('…'), require('…') of the Enterprise package, the AWS SDK (ee only) or a relative path into ee/
        else if (/\.(ts|tsx|mts|js|mjs)$/.test(name) && /(?:\bfrom|\bimport|\bimport\(|\brequire\()\s*['"](?:@envguardhq\/ee[-/]|@aws-sdk\/|(?:\.\.\/)+ee\/)/.test(readFileSync(p, 'utf8'))) offenders.push(p);
      }
    };
    walk(root);
    expect(offenders).toEqual([]);
  });
});
