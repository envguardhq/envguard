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

/** Clients the reader can see (GET /api/v1/customers) – names for the slugs and ids in audit rows. */
export type CustomerNames = readonly { id: string; slug: string; name: string }[];

/** A client by slug: its name when visible, else the slug (rows carry it only for readers of the whole audit). */
const clientName = (slug: string, customers: CustomerNames) => customers.find((c) => c.slug === slug)?.name ?? slug;

/**
 * The client a row is about: its slug, or – for the rows a client delete writes (customer.delete and the grant.remove of
 * its grants; their customer_id points at a client that is gone) – the slug the server put in `key`.
 */
const clientSlug = (e: Pick<AuditEvent, 'action' | 'project' | 'key'> & { customer?: string | null }): string | null =>
  e.customer ?? ((e.action === 'customer.delete' || e.action === 'grant.remove') && !e.project && e.key && !e.key.startsWith('sso:') ? e.key : null);

/** What an audit row is about: user (grants), project / environment – or the client when there is no project. */
export function auditTarget(e: Pick<AuditEvent, 'action' | 'project' | 'env' | 'targetLabel'> & { key?: string | null; customer?: string | null }, t: T, customers: CustomerNames = []): string {
  const client = clientSlug({ key: null, ...e });
  // a slug that came from `key` belongs to a deleted client: never a current client's name (a re-created slug would lend it)
  // project.delete: the project row is gone, its full name is in key
  const scope = e.project ?? (e.action === 'project.delete' ? e.key : null) ?? (client ? `${t('customer')}: ${e.customer ? clientName(client, customers) : client}` : null);
  const where = [scope, e.env].filter(Boolean).join(' / ');
  return [e.action.startsWith('grant.') ? e.targetLabel : null, where].filter(Boolean).join(' · ') || (e.targetLabel ?? '');
}

export function auditDetail(e: Pick<AuditEvent, 'action' | 'key' | 'fromVersion' | 'toVersion' | 'host'> & { customer?: string | null }, t: T, customers: CustomerNames = []): string {
  // customer.update: from/to = old / new name; create / delete: its short name (the name is the target; after a delete the slug is in key)
  if (e.action === 'customer.update') return `${e.fromVersion ?? '?'} → ${e.toVersion ?? '?'}`;
  if (e.action.startsWith('customer.')) return clientSlug({ project: null, ...e }) ? `${t('customerShortName')}: ${clientSlug({ project: null, ...e })}` : '—';
  if (e.action === 'project.update') {
    // key name: old / new name; key customer: client ids (or null) – a name only for a client the reader sees, never the id
    if (e.key === 'name') return `${t('projectName')}: ${e.fromVersion ?? '?'} → ${e.toVersion ?? '?'}`;
    if (e.key === 'slug') return `${t('auditProjectSlug')}: ${e.fromVersion ?? '?'} → ${e.toVersion ?? '?'}`;
    if (e.key === 'customer') {
      const client = (id: string | null) => (id === null ? t('noCustomer') : (customers.find((c) => c.id === id)?.name ?? t('auditCustomerUnknown')));
      return `${t('customer')}: ${client(e.fromVersion)} → ${client(e.toVersion)}`;
    }
  }
  if (e.action === 'project.delete') return '—'; // the full name is the target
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
