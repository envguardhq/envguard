/** Audit log (docs/design/screenshots/Audit.png). Never shows values – only who, what, when and from where. */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { Key } from '../i18n.js';
import { Message, PageHeader, Loader } from '../ui.js';
import { Select } from '../Select.js';
import { api } from './api.js';
import { auditDetail, auditTarget, type CustomerNames } from './auditDetail.js';
import type { Screen, T } from './TeamApp.js';
import { Panel, Table, input, td, useCustomerFilter } from './ui.js';
import { useCustomers } from './useCustomer.js';

export interface AuditEvent {
  id: string;
  occurredAt: string;
  actorType: 'user' | 'token' | 'system' | 'anonymous';
  actorId: string | null;
  actorLabel: string | null;
  action: string;
  targetId: string | null;
  targetLabel: string | null;
  project: string | null;
  /** the client's slug (org-wide audit only): of the project, or of a client grant / customer.* row */
  customer?: string | null;
  env: string | null;
  key: string | null;
  fromVersion: string | null;
  toVersion: string | null;
  host: string | null;
}

const GROUPS: { id: string; label: Key; match: (a: string) => boolean }[] = [
  { id: 'all', label: 'filterAll', match: () => true },
  { id: 'sync', label: 'filterSync', match: (a) => ['sync', 'snapshot', 'generate', 'rename', 'remove'].includes(a) },
  { id: 'vault', label: 'filterVault', match: (a) => a.startsWith('vault.') },
  { id: 'send', label: 'filterSend', match: (a) => a.startsWith('send.') },
  { id: 'login', label: 'filterLogin', match: (a) => ['login', 'login.failed', 'logout', 'reauth', 'totp.enroll', 'password.change', 'passkey.add', 'passkey.remove', 'session.revoke', 'totp.reset'].includes(a) },
  { id: 'tokens', label: 'filterTokens', match: (a) => a.startsWith('token.') || a === 'fingerprint_key.read' },
  { id: 'publish', label: 'filterPublish', match: (a) => a === 'publish' },
  { id: 'admin', label: 'filterAdmin', match: (a) => a.startsWith('user.') || a.startsWith('grant.') || a.startsWith('customer.') || a === 'project.create' || a === 'project.update' || a === 'project.delete' },
];
const TONE: Record<string, string> = {
  publish: 'bg-renamed-bg text-renamed',
  sync: 'bg-added-bg text-added',
  snapshot: 'bg-added-bg text-added',
  'login.failed': 'bg-removed-bg text-removed',
  'vault.reveal': 'bg-secret-bg text-secret',
  'vault.read': 'bg-secret-bg text-secret',
  'token.create': 'bg-changed-bg text-changed',
  'token.revoke': 'bg-removed-bg text-removed',
};

/** Human label of an audit action; an action without a translation (newer server) falls back to its code. */
export function actionLabel(action: string, t: T): string {
  const key = `action_${action}` as Key;
  const label = t(key);
  return label === key ? action : label;
}

/** One-line description used in the audit table and the overview. */
export function auditTitle(e: AuditEvent, t: T, customers?: CustomerNames): ReactNode {
  const target = auditTarget(e, t, customers);
  // grants: from/to are roles; project.update and customer.*: names or client ids – not versions (the detail column explains them)
  const version = e.toVersion && !/^(grant|customer)\./.test(e.action) && e.action !== 'project.update' && (e.project || e.env) ? ` v${e.toVersion}` : '';
  return (
    <>
      <strong className="font-semibold">{actionLabel(e.action, t)}</strong>
      {target && <span className="font-mono"> {target}{version}</span>}
    </>
  );
}

export function Audit({ s }: { s: Screen }) {
  const { t, lang } = s;
  const [events, setEvents] = useState<AuditEvent[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [group, setGroup] = useState('all');
  const [days, setDays] = useState(7);
  const [q, setQ] = useState('');
  const [customer, keep, customerChip] = useCustomerFilter(t);
  const { customers } = useCustomers();

  useEffect(() => {
    const since = new Date(Date.now() - days * 86_400_000).toISOString();
    let live = true; // an answer for the previous period or customer must not overwrite this one
    setError(null);
    api.get<{ events: AuditEvent[] }>(`/api/v1/audit?limit=500&since=${encodeURIComponent(since)}${customer ? `&customer=${encodeURIComponent(customer)}` : ''}`).then((r) => live && setEvents(r.events), (e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [days, customer]);

  const shown = useMemo(() => {
    const g = GROUPS.find((x) => x.id === group) ?? GROUPS[0];
    const needle = q.trim().toLowerCase();
    return (events ?? []).filter((e) => g?.match(e.action) && (!keep || keep(e.project)) && (!needle || [e.actorLabel, auditTarget(e, t, customers), e.key, e.action, actionLabel(e.action, t), auditDetail(e, t, customers)].some((x) => x?.toLowerCase().includes(needle))));
  }, [events, group, q, t, keep, customers]);
  const failed = shown.filter((e) => e.action === 'login.failed'); // only what the filter shows
  const filtered = group !== 'all' || q.trim() !== '' || !!keep;
  const fmt = new Intl.DateTimeFormat(lang, { dateStyle: 'short', timeStyle: 'short' });

  if (error) return <Message title={t('errorTitle')} text={error} />;
  return (
    <>
      <PageHeader crumb={t('navAudit')} title={t('navAudit')} />
      <div className="flex flex-wrap items-center gap-2">
        <input className={`${input} max-w-85`} type="search" placeholder={t('auditSearch')} value={q} onChange={(e) => setQ(e.target.value)} aria-label={t('auditSearch')} />
        {customerChip}
        {GROUPS.map((g) => (
          <button key={g.id} type="button" aria-pressed={group === g.id} onClick={() => setGroup(g.id)} className={`min-h-10 px-3.5 rounded-full text-sm font-medium cursor-pointer ${group === g.id ? 'border-2 border-accent bg-renamed-bg text-accent' : 'border border-line bg-white text-ink'}`}>
            {t(g.label)}
          </button>
        ))}
        <label className="flex items-center gap-2 text-sm text-ink-2 ml-auto">
          {t('period')}
          <Select label={t('period')} className={`${input} w-auto min-h-10 text-sm`} value={String(days)} onChange={(x) => setDays(Number(x))} options={[1, 7, 30, 90].map((d) => ({ value: String(d), label: t('lastDays', { n: d }) }))} />
        </label>
      </div>
      {failed.length > 0 && (
        <div role="alert" className="bg-removed-bg border border-[#FECDCA] rounded-xl px-4 py-3 text-sm text-removed">
          {t('failedLogins', { n: failed.length })}
        </div>
      )}
      <Panel>
        {!events ? (
          <Loader messages={[t('loading'), t('loadingStill')]} cycle={false} className="p-5" />
        ) : (
          <Table head={[t('colTime'), t('colWho'), t('colAction'), t('colTarget'), t('colDetail')]}>
            {shown.map((e) => (
              <tr key={e.id} className={e.action === 'login.failed' ? 'bg-[#FFFBFA]' : ''}>
                <td className={`${td} text-ink-2 whitespace-nowrap`}>{fmt.format(new Date(e.occurredAt))}</td>
                <td className={td}>
                  <div className="font-semibold">{e.actorLabel ?? '—'}</div>
                  <div className="text-xs text-ink-2">{t(`actor_${e.actorType}` as Key)}</div>
                </td>
                <td className={td}>
                  <span className={`text-xs font-semibold px-2 py-0.5 rounded-full whitespace-nowrap ${TONE[e.action] ?? 'bg-neutral-bg text-neutral'}`}>{actionLabel(e.action, t)}</span>
                  <div className="font-mono text-[11px] text-ink-2 mt-1">{e.action}</div>
                </td>
                <td className={`${td} font-mono text-[13px]`}>{auditTarget(e, t, customers) || '—'}</td>
                <td className={`${td} text-[13px] text-ink-2`}>
                  {auditDetail(e, t, customers)}
                </td>
              </tr>
            ))}
            {!shown.length && (
              <tr>
                <td className={`${td} text-ink-2`} colSpan={5}>{filtered ? t('noResults') : t('noActivity')}</td>
              </tr>
            )}
          </Table>
        )}
        <div className="flex flex-wrap justify-between gap-2 px-5 py-3 text-xs text-ink-2 border-t border-line-2">
          <span>🔒 {t('auditNoValues')}</span>
          <span>{t('auditRetention')}</span>
        </div>
      </Panel>
    </>
  );
}
