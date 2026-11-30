/**
 * Enterprise four-eyes (docs/ANALYSIS.md → Enterprise funkcie → Schvaľovanie): settings for admins, open requests to
 * approve or reject, own requests to cancel or carry out as break-glass, and the decided ones. Values are never shown –
 * a vault change carries only its fingerprint.
 */
import { useEffect, useState } from 'react';
import type { Key } from '../i18n.js';
import { Badge, Message, PageHeader, type Tone } from '../ui.js';
import { ago, api, can } from './api.js';
import type { Screen } from './TeamApp.js';
import { ErrorText, Field, Panel, Table, btn, input, td, useCustomerFilter } from './ui.js';

interface Approval {
  id: string;
  kind: 'vault.write' | 'release' | 'settings';
  project: string | null;
  env: string | null;
  target: string | null;
  fingerprint: string | null;
  reason: string | null;
  settings: { enabled: boolean; envs: string[] } | null;
  requestedBy: string | null;
  own: boolean;
  canDecide: boolean;
  canBreakGlass: boolean;
  canRevoke: boolean;
  status: 'pending' | 'approved' | 'rejected' | 'cancelled' | 'executed' | 'expired';
  createdAt: string;
  expiresAt: string;
  validUntil: string | null;
  breakGlass: boolean;
}
const STATUS_TONE: Record<Approval['status'], Tone> = { pending: 'changed', approved: 'added', executed: 'added', rejected: 'removed', cancelled: 'neutral', expired: 'neutral' };

export function Approvals({ s }: { s: Screen }) {
  const { t, lang, me } = s;
  const [rows, setRows] = useState<Approval[] | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [reload, setReload] = useState(0);
  const [glass, setGlass] = useState<{ id: string; reason: string } | null>(null);
  const [customer, keep, customerChip] = useCustomerFilter(t);
  useEffect(() => {
    let live = true; // an answer for the previous customer must not overwrite this one
    api.get<{ approvals: Approval[] }>(`/api/v1/approvals${customer ? `?customer=${encodeURIComponent(customer)}` : ''}`).then((r) => live && setRows(r.approvals), (e: Error) => live && setError(e));
    return () => {
      live = false;
    };
  }, [reload, customer]);
  const act = (id: string, how: 'approve' | 'reject' | 'cancel' | 'break-glass' | 'revoke', body?: unknown) => {
    setError(null);
    s.run(() => api.post(`/api/v1/approvals/${encodeURIComponent(id)}/${how}`, body)).then(() => {
      setGlass(null);
      setReload((x) => x + 1);
    }, (e: Error) => setError(e));
  };
  const what = (a: Approval) =>
    a.kind === 'vault.write' ? t('approvalVaultWrite', { path: a.target ?? '' })
      : a.kind === 'release' ? t('approvalRelease', { version: a.target ?? '' })
        : a.settings?.enabled ? t('approvalSettingsEnvs', { envs: a.settings.envs.join(', ') }) : t('approvalSettingsOff');
  if (error && !rows) return <Message title={t('errorTitle')} text={error.message} />;
  const shown = (rows ?? []).filter((a) => !keep || keep(a.project));
  const open = shown.filter((a) => a.status === 'pending');
  const done = shown.filter((a) => a.status !== 'pending');

  return (
    <>
      <PageHeader crumb={t('navApprovals')} title={t('approvalsTitle')}>{customerChip}</PageHeader>
      {can(me, 'system:manage') && <Settings s={s} onChanged={() => setReload((x) => x + 1)} />}
      <Panel title={t('approvalsOpen')} subtitle={t('approvalsOpenText')}>
        <ErrorText error={rows && error} />
        {open.length === 0 ? (
          <div className="px-5 pb-5 text-sm text-ink-2">{t('approvalsNone')}</div>
        ) : (
          <Table head={[t('approvalWhat'), t('colProjectEnv'), t('approvalBy'), t('approvalFingerprint'), t('colValidity'), '']}>
            {open.map((a) => (
              <tr key={a.id}>
                <td className={td}>
                  <div className="font-semibold">{what(a)}</div>
                  {a.reason && <div className="text-xs text-ink-2">„{a.reason}“</div>}
                </td>
                <td className={`${td} font-mono text-[13px]`}>{[a.project, a.env].filter(Boolean).join(' / ') || '—'}</td>
                <td className={td}>{a.requestedBy ?? '—'}<div className="text-xs text-ink-2">{ago(a.createdAt, lang)}</div></td>
                <td className={`${td} font-mono text-[13px]`}>{a.fingerprint ?? '—'}</td>
                <td className={`${td} text-ink-2`}>{ago(a.expiresAt, lang)}</td>
                <td className={td}>
                  <div className="flex flex-wrap gap-3 justify-end">
                    {a.canDecide && <button type="button" className={btn.primary} onClick={() => act(a.id, 'approve')}>{t('approve')}</button>}
                    {a.canDecide && <button type="button" className={btn.danger} onClick={() => act(a.id, 'reject')}>{t('reject')}</button>}
                    {a.own && <button type="button" className={btn.link} onClick={() => act(a.id, 'cancel')}>{t('cancel')}</button>}
                    {a.canBreakGlass && <button type="button" className={btn.danger} onClick={() => setGlass({ id: a.id, reason: '' })}>{t('breakGlass')}</button>}
                  </div>
                  {glass?.id === a.id && (
                    <form className="mt-3 flex flex-col gap-2" onSubmit={(e) => { e.preventDefault(); act(a.id, 'break-glass', { reason: glass.reason }); }}>
                      <Field label={t('breakGlassReason')} hint={t('breakGlassHint')}>
                        <input className={input} autoFocus minLength={10} required value={glass.reason} onChange={(e) => setGlass({ id: a.id, reason: e.target.value })} />
                      </Field>
                      <div className="flex gap-2 justify-end">
                        <button type="button" className={btn.secondary} onClick={() => setGlass(null)}>{t('cancel')}</button>
                        <button type="submit" className={btn.danger}>{t('breakGlassDo')}</button>
                      </div>
                    </form>
                  )}
                </td>
              </tr>
            ))}
          </Table>
        )}
      </Panel>
      {done.length > 0 && (
        <Panel title={t('approvalsDone')}>
          <Table head={[t('approvalWhat'), t('colProjectEnv'), t('approvalBy'), t('approvalStatus')]}>
            {done.map((a) => (
              <tr key={a.id}>
                <td className={td}>{what(a)}</td>
                <td className={`${td} font-mono text-[13px]`}>{[a.project, a.env].filter(Boolean).join(' / ') || '—'}</td>
                <td className={td}>{a.requestedBy ?? '—'}</td>
                <td className={td}>
                  <span className="flex items-center gap-2 flex-wrap">
                    <Badge tone={STATUS_TONE[a.status]}>{t(`approvalStatus_${a.status}` as Key)}</Badge>
                    {a.breakGlass && <Badge tone="removed">{t('breakGlass')}</Badge>}
                    {a.status === 'approved' && a.validUntil && <span className="text-xs text-ink-2">{t('approvalValidUntil', { when: ago(a.validUntil, lang) })}</span>}
                    {a.canRevoke && <button type="button" className={btn.danger} onClick={() => act(a.id, 'revoke')}>{t('revoke')}</button>}
                  </span>
                </td>
              </tr>
            ))}
          </Table>
        </Panel>
      )}
    </>
  );
}

function Settings({ s, onChanged }: { s: Screen; onChanged: () => void }) {
  const { t } = s;
  const [cur, setCur] = useState<{ enabled: boolean; envs: string[] } | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [envs, setEnvs] = useState('prod');
  const [error, setError] = useState<Error | null>(null);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    api.get<{ enabled: boolean; envs: string[] }>('/api/v1/approvals/settings').then((r) => {
      setCur(r);
      setEnabled(r.enabled);
      if (r.envs.length) setEnvs(r.envs.join(', '));
    }, (e: Error) => setError(e));
  }, [reload]);
  const save = () => {
    setError(null);
    const list = envs.split(/[\s,]+/).filter(Boolean);
    s.run(() => api.put<{ pending?: boolean }>('/api/v1/approvals/settings', { enabled, envs: enabled ? list : [] })).then((r) => {
      s.notify({ title: r?.pending ? t('approvalSettingsPending') : t('saved') });
      setReload((x) => x + 1);
      onChanged();
    }, (e: Error) => setError(e));
  };
  if (!cur) return null;
  return (
    <Panel title={<span className="flex items-center gap-2">{t('approvalsSettings')} <Badge tone={cur.enabled ? 'added' : 'neutral'}>{cur.enabled ? t('on') : t('off')}</Badge></span>} subtitle={t('approvalsSettingsText')}>
      <form className="px-5 pb-5 flex flex-wrap gap-4 items-end" onSubmit={(e) => { e.preventDefault(); save(); }}>
        <label className="flex gap-2 items-center text-sm min-h-11"><input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> {t('approvalsEnable')}</label>
        <Field label={t('approvalsEnvs')} hint={t('approvalsEnvsHint')}>
          <input className={`${input} font-mono min-w-72`} value={envs} disabled={!enabled} onChange={(e) => setEnvs(e.target.value)} />
        </Field>
        <button type="submit" className={btn.primary}>{t('save')}</button>
        <div className="w-full"><ErrorText error={error} /></div>
      </form>
    </Panel>
  );
}
