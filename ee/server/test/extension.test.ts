import sodium from 'libsodium-wrappers';
import { beforeAll, describe, expect, it } from 'vitest';
import { createProject } from '../../../packages/server/src/admin.js';
import { setup } from '../../../packages/server/test/helpers.js';
import { admin, browser, code } from '../../../packages/server/test/session.js';
import { enterprise, licenseSourceFrom, type LicenseSource } from '../src/extension.js';
import { signLicense } from '../src/license.js';
import { TRUSTED_LICENSE_KEYS } from '../src/trusted-keys.js';

let pub: string;
let priv: Uint8Array;
beforeAll(async () => {
  await sodium.ready;
  const k = sodium.crypto_sign_keypair();
  pub = sodium.to_base64(k.publicKey);
  priv = k.privateKey;
});
const lic = (expiresAt = '2027-11-01T00:00:00Z') => signLicense({ v: 1, id: 'L-1', customer: 'Acme s.r.o.', edition: 'enterprise', issuedAt: '2026-11-01T00:00:00Z', expiresAt, users: 10 }, priv);
const memory = (text: string | null): LicenseSource & { text: string | null } => {
  const s = { text, describe: '/data/license.key', read: () => s.text };
  return s;
};
const at = (iso: string) => new Date(iso);

describe('enterprise extension', () => {
  it('no licence: Community, and the admin is told where to put one', () => {
    expect(enterprise(memory(null), [pub]).edition(at('2027-01-01T00:00:00Z'))).toEqual({ edition: 'community', license: { state: 'none', source: '/data/license.key' } });
  });

  it('a valid licence (and grace, and expired) is Enterprise; an invalid one is Community with the reason', () => {
    expect(enterprise(memory(lic()), [pub]).edition(at('2027-01-01T00:00:00Z'))).toMatchObject({ edition: 'enterprise', license: { state: 'valid', customer: 'Acme s.r.o.', users: 10 } });
    expect(enterprise(memory(lic()), [pub]).edition(at('2027-11-15T00:00:00Z'))).toMatchObject({ edition: 'enterprise', license: { state: 'grace' } });
    expect(enterprise(memory(lic()), [pub]).edition(at('2028-06-01T00:00:00Z'))).toMatchObject({ edition: 'enterprise', license: { state: 'expired' } });
    expect(enterprise(memory('EGL1.junk.junk'), [pub]).edition(at('2027-01-01T00:00:00Z'))).toMatchObject({ edition: 'community', license: { state: 'invalid' } });
  });

  it('an unreadable licence file never crashes the server', () => {
    const broken: LicenseSource = { describe: '/data/license.key', read: () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); } };
    expect(enterprise(broken, [pub]).edition(at('2027-01-01T00:00:00Z'))).toEqual({ edition: 'community', license: { state: 'invalid', problem: 'unreadable', source: '/data/license.key' } });
  });

  it('a renewed licence applies within a minute, without a restart', () => {
    const src = memory(lic('2027-01-01T00:00:00Z'));
    const ext = enterprise(src, [pub]);
    expect(ext.edition(at('2027-01-10T00:00:00Z')).license?.state).toBe('grace');
    src.text = lic('2028-01-01T00:00:00Z');
    expect(ext.edition(at('2027-01-10T00:00:30Z')).license?.state).toBe('grace'); // cached
    expect(ext.edition(at('2027-01-10T00:01:00Z')).license?.state).toBe('valid');
  });

  it('licence source: ENVGUARD_LICENSE wins, else ENVGUARD_LICENSE_FILE, else <data dir>/license.key', () => {
    expect(licenseSourceFrom({ ENVGUARD_LICENSE: 'EGL1.x.y', ENVGUARD_LICENSE_FILE: '/x' }, '/srv').describe).toBe('ENVGUARD_LICENSE');
    expect(licenseSourceFrom({ ENVGUARD_LICENSE_FILE: '/etc/eg.lic' }, '/srv').describe).toBe('/etc/eg.lic');
    expect(licenseSourceFrom({ ENVGUARD_DATA_DIR: '/data' }, '/srv').describe).toBe('/data/license.key');
    expect(licenseSourceFrom({}, '/srv').describe).toBe('/srv/data/license.key');
    expect(licenseSourceFrom({ ENVGUARD_LICENSE_FILE: '/nonexistent/eg.lic' }, '/srv').read()).toBeNull();
  });

  it('no test key ships in the trusted list', () => {
    expect(TRUSTED_LICENSE_KEYS).not.toContain(pub);
  });

  it('on the server: /system shows the licence; core routes keep working after the licence expired', async () => {
    const t = await setup(at('2028-06-01T00:00:00Z'), undefined, { extension: enterprise(memory(lic()), [pub]) });
    const org = await t.org('A');
    const a = await admin(t, org);
    const b = browser(t);
    await b.login(a.email, a.password, code(a.secret, t.clock.now));
    expect((await b.req('GET', '/api/v1/system')).json).toMatchObject({ edition: 'enterprise', license: { state: 'expired', customer: 'Acme s.r.o.', users: 10 }, users: { active: 1 }, audit: { retentionDays: null } });
    const p = await createProject(t.db, { slug: 'shop', organizationId: org });
    const { token } = await t.token({ organizationId: org, projectId: p.id, scopes: ['manifest:read'], expiresAt: at('2029-01-01T00:00:00Z') });
    expect((await t.call('GET', '/api/v1/projects/shop/manifests', token)).status).toBe(200);
  });

  it('the licence text never reaches a response or a log', async () => {
    const text = lic();
    const t = await setup(at('2027-01-01T00:00:00Z'), undefined, { extension: enterprise(memory(text), [pub]) });
    const org = await t.org('A');
    const a = await admin(t, org);
    const b = browser(t);
    await b.login(a.email, a.password, code(a.secret, t.clock.now));
    await b.req('GET', '/api/v1/system');
    await b.req('GET', '/api/v1/edition');
    expect([...b.seen, ...t.logs].join('\n')).not.toContain(text.split('.')[2]);
  });
});
