import { describe, expect, it } from 'vitest';
import { translate, type Key } from '../src/i18n.js';
import { auditDetail, auditTarget } from '../src/team/auditDetail.js';

const sk = (key: Key, params?: Record<string, string | number>) => translate('sk', key, params);
const ev = (action: string, key: string | null, fromVersion: string | null = null, toVersion: string | null = null, host: string | null = null, customer: string | null = null) => ({ action, key, fromVersion, toVersion, host, customer });
const ACME_ID = '0192f0c4-1111-7000-8000-000000000001';
const CUSTOMERS = [{ id: ACME_ID, slug: 'acme', name: 'ACME Corp' }];
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-/;
const en = (key: Key, params?: Record<string, string | number>) => translate('en', key, params);

describe('audit detail (UX-15)', () => {
  it('user.update: role change with translated names and other changes', () => {
    expect(auditDetail(ev('user.update', 'role,resetPassword,resetTotp', 'viewer', 'operator'), sk)).toBe('Čitateľ → Operátor · nové heslo · 2FA resetované');
    expect(auditDetail(ev('user.update', 'disabled'), sk)).toBe('zablokovaný');
    expect(auditDetail(ev('user.update', 'role', 'admin', 'superuser'), (k, p) => translate('en', k, p))).toBe('Admin → superuser'); // unknown role → code
    expect(auditDetail(ev('user.update', 'newThing'), sk)).toBe('newThing');
    expect(auditDetail(ev('user.update', null), sk)).toBe('—'); // rows from before UX-15
  });

  it('other actions: key, versions and host as before', () => {
    expect(auditDetail(ev('vault.read', 'payments/gateway', null, '3'), sk)).toBe('payments/gateway · v3');
    expect(auditDetail(ev('vault.write', 'x', '1', '2'), sk)).toBe('x · v1 → v2');
    expect(auditDetail(ev('sync', 'APP_KEY', null, null, 'web-1'), sk)).toBe('APP_KEY · hlásené klientom: web-1'); // SEC-10: the client says so
    expect(auditDetail(ev('env.reveal', 'APP_KEY', null, null, 'admin-laptop'), (k, p) => translate('en', k, p))).toBe('APP_KEY · reported by client: admin-laptop');
    expect(auditDetail(ev('login', null, null, null, 'passkey'), sk)).toBe('passkey'); // set by the server, not the client
    expect(auditDetail(ev('login', null), sk)).toBe('—');
  });

  it('license.set: licence id and expiry date, not a version', () => {
    expect(auditDetail(ev('license.set', 'L-1', null, '2027-12-31T00:00:00.000Z'), sk)).toBe('L-1 · Platí do 2027-12-31');
  });

  it('user.update: the role none has a label', () => {
    expect(auditDetail(ev('user.update', 'role', 'viewer', 'none'), sk)).toBe('Čitateľ → Len pridelené');
    expect(auditDetail(ev('user.update', 'role', 'viewer', 'none'), en)).toBe('Viewer → Assigned only');
  });

  it('customer.*: the short name, a rename as old → new name', () => {
    expect(auditDetail(ev('customer.create', null, null, null, null, 'acme'), sk, CUSTOMERS)).toBe('Krátky názov: acme'); // the name is in the target column
    expect(auditDetail(ev('customer.create', null, null, null, null, 'acme'), en)).toBe('Short name: acme');
    expect(auditDetail(ev('customer.delete', null), sk)).toBe('—'); // a row from before the slug was kept in key
    expect(auditDetail(ev('customer.delete', 'acme'), sk)).toBe('Krátky názov: acme'); // the client is gone: its slug is in key
    expect(auditDetail(ev('customer.update', null, 'ACME', 'ACME Corp', null, 'acme'), sk, CUSTOMERS)).toBe('ACME → ACME Corp');
  });

  it('project.update: a rename, and a move between clients by name – never a raw id', () => {
    expect(auditDetail(ev('project.update', 'name', 'Shop', 'Shop backend'), sk)).toBe('Názov: Shop → Shop backend');
    expect(auditDetail(ev('project.update', 'slug', 'shop', 'eshop'), sk)).toBe('Meno projektu: shop → eshop');
    expect(auditDetail(ev('project.update', 'slug', 'shop', 'eshop'), en)).toBe('Project name: shop → eshop');
    expect(auditDetail(ev('project.update', 'customer', null, ACME_ID, null, 'acme'), sk, CUSTOMERS)).toBe('Zákazník: Bez zákazníka → ACME Corp');
    expect(auditDetail(ev('project.update', 'customer', ACME_ID, null), en, CUSTOMERS)).toBe('Client: ACME Corp → No client');
    // a client the reader cannot see (or one deleted since): a neutral label
    expect(auditDetail(ev('project.update', 'customer', '0192f0c4-2222-7000-8000-000000000002', ACME_ID), sk, CUSTOMERS)).toBe('Zákazník: neznámy zákazník → ACME Corp');
    expect(auditDetail(ev('project.update', 'customer', ACME_ID, '0192f0c4-2222-7000-8000-000000000002'), sk)).not.toMatch(UUID);
  });
});

describe('audit target', () => {
  it('project.delete: the full name from key (the project row is gone); the detail does not repeat it', () => {
    const del = { action: 'project.delete', project: null, key: 'acme/shop', env: null, targetLabel: null, customer: 'acme' };
    expect(auditTarget(del, sk, CUSTOMERS)).toBe('acme/shop');
    expect(auditTarget({ ...del, customer: null }, sk)).toBe('acme/shop');
    expect(auditDetail(ev('project.delete', 'acme/shop', null, null, null, 'acme'), sk)).toBe('—');
  });

  const tg = (action: string, project: string | null, customer: string | null, env: string | null = null, targetLabel: string | null = null) => ({ action, project, customer, env, targetLabel });
  it('project (and environment), a client grant names the client, the user of a grant', () => {
    expect(auditTarget(tg('sync', 'shop', 'acme', 'prod'), sk, CUSTOMERS)).toBe('shop / prod');
    expect(auditTarget(tg('grant.set', null, 'acme', 'prod', 'bob@x.sk'), sk, CUSTOMERS)).toBe('bob@x.sk · Zákazník: ACME Corp / prod');
    expect(auditTarget(tg('customer.create', null, 'acme'), sk)).toBe('Zákazník: acme');
    expect(auditTarget(tg('user.update', null, null, null, 'bob@x.sk'), sk)).toBe('bob@x.sk');
    expect(auditTarget(tg('login', null, null), sk)).toBe('');
  });

  it('a deleted client: its slug from key – never a raw id; an SSO grant row keeps its provider key out of the target', () => {
    const del = (action: string, key: string | null, targetLabel: string | null = null) => ({ ...tg(action, null, null, null, targetLabel), key });
    expect(auditTarget(del('customer.delete', 'acme'), sk)).toBe('Zákazník: acme');
    expect(auditTarget(del('grant.remove', 'acme', 'bob@x.sk'), sk)).toBe('bob@x.sk · Zákazník: acme');
    expect(auditTarget(del('grant.remove', 'sso:corp', 'bob@x.sk'), sk)).toBe('bob@x.sk');
    expect(auditTarget(del('customer.delete', null), sk)).toBe('');
    // a re-created client with the same slug must not lend its name to the rows of the deleted one
    expect(auditTarget(del('customer.delete', 'acme'), sk, CUSTOMERS)).toBe('Zákazník: acme');
    expect(auditTarget(del('grant.remove', 'acme', 'bob@x.sk'), sk, CUSTOMERS)).toBe('bob@x.sk · Zákazník: acme');
    expect(auditTarget({ ...tg('grant.set', null, null, null, 'bob@x.sk'), customer: 'acme' }, sk, CUSTOMERS)).toBe('bob@x.sk · Zákazník: ACME Corp');
  });
});
