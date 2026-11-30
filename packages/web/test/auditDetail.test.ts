import { describe, expect, it } from 'vitest';
import { translate, type Key } from '../src/i18n.js';
import { auditDetail } from '../src/team/auditDetail.js';

const sk = (key: Key, params?: Record<string, string | number>) => translate('sk', key, params);
const ev = (action: string, key: string | null, fromVersion: string | null = null, toVersion: string | null = null, host: string | null = null) => ({ action, key, fromVersion, toVersion, host });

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
});
