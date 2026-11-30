import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import sodium from 'libsodium-wrappers';
import { beforeAll, describe, expect, it } from 'vitest';
import { createProject } from '../../../packages/server/src/admin.js';
import { setup } from '../../../packages/server/test/helpers.js';
import { admin, browser, code } from '../../../packages/server/test/session.js';
import { enterprise, licenseSourceFrom, type LicenseSource } from '../src/extension.js';
import { previewMove, revokeAfterMove } from '../src/grants.js';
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

  it('a project move: the Enterprise server previews it and revokes deploy tokens beyond the new grants', () => {
    const ext = enterprise(memory(null), [pub]);
    expect([ext.previewProjectMove, ext.projectAccessChanged]).toEqual([previewMove, revokeAfterMove]);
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

  describe('PUT /api/v1/license (admin pastes the key under System)', () => {
    async function world(src: LicenseSource, now = '2027-01-01T00:00:00Z', reauth = true) {
      const t = await setup(at(now), undefined, { extension: enterprise(src, [pub]) });
      const org = await t.org('A');
      const a = await admin(t, org);
      const b = browser(t);
      await b.login(a.email, a.password, code(a.secret, t.clock.now));
      if (reauth) {
        t.clock.now = new Date(t.clock.now.getTime() + 31_000);
        await b.req('POST', '/api/v1/auth/reauth', { code: code(a.secret, t.clock.now) });
      }
      return { ...t, b };
    }
    const fileSource = () => {
      const file = join(mkdtempSync(join(tmpdir(), 'eg-lic-')), 'data', 'license.key');
      return { file, src: licenseSourceFrom({ ENVGUARD_LICENSE_FILE: file }, '/srv') };
    };

    it('a valid key is saved to the licence file and applies at once; audited without the key text', async () => {
      const { file, src } = fileSource();
      const w = await world(src);
      expect((await w.b.req('GET', '/api/v1/system')).json).toMatchObject({ edition: 'community', license: { state: 'none' } });
      const text = lic();
      const r = await w.b.req('PUT', '/api/v1/license', { license: `  ${text}\n` });
      expect(r.status).toBe(200);
      expect(r.json.license).toMatchObject({ state: 'valid', customer: 'Acme s.r.o.', source: file });
      expect(readFileSync(file, 'utf8').trim()).toBe(text);
      expect((await w.b.req('GET', '/api/v1/system')).json).toMatchObject({ edition: 'enterprise', license: { state: 'valid' } });
      const audit = (await w.b.req('GET', '/api/v1/audit?action=license.set')).json;
      expect(JSON.stringify(audit)).toContain('L-1');
      expect([...w.b.seen, ...w.logs, JSON.stringify(audit)].join('\n')).not.toContain(text.split('.')[2]);
    });

    it('an invalid or expired key is refused and the file stays as it was', async () => {
      const { file, src } = fileSource();
      const w = await world(src);
      expect((await w.b.req('PUT', '/api/v1/license', { license: 'EGL1.junk.junk' })).json).toMatchObject({ code: 'license_rejected', problem: 'bad_signature' });
      expect((await w.b.req('PUT', '/api/v1/license', { license: lic('2026-01-01T00:00:00Z') })).json).toMatchObject({ code: 'license_rejected', problem: 'expired' });
      expect((await w.b.req('PUT', '/api/v1/license', {})).status).toBe(400);
      expect(() => readFileSync(file)).toThrow();
    });

    it('replacing an expired licence works – renewal must not be read-only', async () => {
      const { file, src } = fileSource();
      mkdirSync(dirname(file));
      writeFileSync(file, lic());
      const w = await world(src, '2028-06-01T00:00:00Z');
      expect((await w.b.req('GET', '/api/v1/system')).json).toMatchObject({ license: { state: 'expired' } });
      expect((await w.b.req('PUT', '/api/v1/license', { license: lic('2029-01-01T00:00:00Z') })).json).toMatchObject({ license: { state: 'valid' } });
    });

    it.skipIf(process.getuid?.() === 0)('a read-only licence location is a clear error, not a crash', async () => {
      const { file, src } = fileSource();
      mkdirSync(dirname(file), { mode: 0o500 });
      const w = await world(src);
      expect((await w.b.req('PUT', '/api/v1/license', { license: lic() })).json).toMatchObject({ code: 'license_unwritable', source: file });
    });

    it('needs re-authentication and system:manage', async () => {
      const { src } = fileSource();
      const w = await world(src, '2027-01-01T00:00:00Z', false);
      expect((await w.b.req('PUT', '/api/v1/license', { license: lic() })).json).toMatchObject({ reauthRequired: true });
      const m = await admin(w, await w.org('B'), { role: 'maintainer', email: 'm@example.test' });
      const mb = browser(w);
      await mb.login(m.email, m.password, code(m.secret, w.clock.now));
      expect((await mb.req('PUT', '/api/v1/license', { license: lic() })).status).toBe(403);
    });

    it('a licence from ENVGUARD_LICENSE cannot be changed from the web', async () => {
      const w = await world(licenseSourceFrom({ ENVGUARD_LICENSE: lic() }, '/srv'));
      expect((await w.b.req('PUT', '/api/v1/license', { license: lic('2028-01-01T00:00:00Z') })).json).toMatchObject({ code: 'license_from_env' });
    });
  });
});
