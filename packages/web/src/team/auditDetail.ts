/** Detail column of the audit log: key, versions and host – or, for user.update, what changed (UX-15). */
import type { Key } from '../i18n.js';
import type { AuditEvent } from './Audit.js';
import type { T } from './TeamApp.js';

/** A translation, or the raw code when this web does not know it yet (newer server). */
const label = (t: T, key: string, code: string): string => {
  const s = t(key as Key);
  return s === key ? code : s;
};

/** Actions whose `host` the CLI reports itself (SEC-10) – the server cannot vouch for it. */
const CLIENT_HOST = new Set(['snapshot', 'sync', 'generate', 'rename', 'remove', 'env.reveal']);

const USER_CHANGE: Record<string, string> = { disabled: 'auditUserDisabled', enabled: 'auditUserEnabled', resetPassword: 'auditPasswordReset', resetTotp: 'auditTotpReset' };

export function auditDetail(e: Pick<AuditEvent, 'action' | 'key' | 'fromVersion' | 'toVersion' | 'host'>, t: T): string {
  if (e.action === 'user.update') {
    // key = comma-separated codes of what changed, from/to = the roles (older rows have neither)
    const parts = (e.key ?? '').split(',').filter(Boolean).map((c) =>
      c === 'role' ? `${label(t, `role_${e.fromVersion}`, e.fromVersion ?? '?')} → ${label(t, `role_${e.toVersion}`, e.toVersion ?? '?')}` : label(t, USER_CHANGE[c] ?? c, c),
    );
    return parts.join(' · ') || '—';
  }
  if (e.action === 'grant.set' || e.action === 'grant.remove') {
    // from/to = the grant's role before / after (environment in its own column)
    const role = (r: string | null) => (r ? label(t, `role_${r}`, r) : '—');
    return e.action === 'grant.set' ? (e.fromVersion ? `${role(e.fromVersion)} → ${role(e.toVersion)}` : role(e.toVersion)) : role(e.fromVersion);
  }
  // key = licence id, to = its expiry (ISO) – not a version
  if (e.action === 'license.set') return [e.key, e.toVersion && `${t('licenseExpires')} ${e.toVersion.slice(0, 10)}`].filter(Boolean).join(' · ') || '—';
  const version = e.fromVersion && e.toVersion ? `v${e.fromVersion} → v${e.toVersion}` : e.toVersion ? `v${e.toVersion}` : null;
  const host = e.host && CLIENT_HOST.has(e.action) ? t('auditHostReported', { host: e.host }) : e.host;
  return [e.key, version, host].filter(Boolean).join(' · ') || '—';
}
