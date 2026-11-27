/** Enterprise: the audit log streamed to a SIEM (HTTPS webhook, signed batches). The signing secret is shown once. */
import { useEffect, useState } from 'react';
import { Badge } from '../ui.js';
import { ago, api } from './api.js';
import type { Screen } from './TeamApp.js';
import { ErrorText, Field, OneTime, Panel, btn, input } from './ui.js';

interface Export {
  id: string;
  name: string;
  url: string;
  headerName: string | null;
  enabled: boolean;
  lastSuccessAt: string | null;
  lastError: string | null;
  failures: number;
}

export function AuditExportCard({ s }: { s: Screen }) {
  const { t, lang } = s;
  const [rows, setRows] = useState<Export[] | null>(null);
  const [adding, setAdding] = useState(false);
  const [f, setF] = useState({ name: '', url: 'https://', headerName: '', headerValue: '' });
  const [secret, setSecret] = useState<string | null>(null);
  const [tested, setTested] = useState<Record<string, string>>({});
  const [error, setError] = useState<Error | null>(null);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    api.get<{ exports: Export[] }>('/api/v1/audit/exports').then((r) => setRows(r.exports), (e: Error) => setError(e));
  }, [reload]);
  const fail = (e: Error) => setError(e);
  const add = () => {
    setError(null);
    const body = { name: f.name, url: f.url, ...(f.headerName ? { headerName: f.headerName, headerValue: f.headerValue } : {}) };
    s.run(() => api.post<{ secret: string }>('/api/v1/audit/exports', body)).then((r) => {
      setSecret(r.secret);
      setAdding(false);
      setF({ name: '', url: 'https://', headerName: '', headerValue: '' });
      setReload((x) => x + 1);
    }, fail);
  };
  const toggle = (e: Export) => s.run(() => api.patch(`/api/v1/audit/exports/${encodeURIComponent(e.id)}`, { enabled: !e.enabled })).then(() => setReload((x) => x + 1), fail);
  const remove = (e: Export) => s.run(() => api.del(`/api/v1/audit/exports/${encodeURIComponent(e.id)}`)).then(() => setReload((x) => x + 1), fail);
  const test = (e: Export) => api.post<{ ok: boolean; status: string }>(`/api/v1/audit/exports/${encodeURIComponent(e.id)}/test`).then((r) => setTested((x) => ({ ...x, [e.id]: `${r.ok ? '✓' : '✗'} ${r.status}` })), fail);
  if (!rows) return null;
  return (
    <Panel title={<span className="flex items-center gap-2">{t('auditExportTitle')} <Badge tone="renamed">Enterprise</Badge></span>} subtitle={t('auditExportText')}>
      <div className="px-5 pb-5 flex flex-col gap-3">
        {secret && <OneTime title={t('auditExportSecret')} value={secret} note={t('auditExportSecretNote')} copyLabel={t('copyValue')} copiedLabel={t('copied')} />}
        {rows.map((e) => (
          <div key={e.id} className="border border-line rounded-[12px] p-3 flex flex-col gap-1.5 text-sm">
            <div className="flex items-center gap-2 justify-between flex-wrap">
              <span className="font-semibold">{e.name} {!e.enabled && <Badge tone="neutral">{t('off')}</Badge>}</span>
              <span className="flex gap-3">
                <button type="button" className={btn.link} onClick={() => void test(e)}>{t('auditExportTest')}</button>
                <button type="button" className={btn.link} onClick={() => toggle(e)}>{e.enabled ? t('disable') : t('enable')}</button>
                <button type="button" className={btn.danger} onClick={() => remove(e)}>{t('grantsRemove')}</button>
              </span>
            </div>
            <span className="font-mono text-[13px] break-all text-ink-2">{e.url}{e.headerName ? ` · ${e.headerName}: ••••` : ''}</span>
            <span className={e.lastError ? 'text-removed' : 'text-ink-2'}>
              {e.lastError ? t('auditExportFailing', { error: e.lastError, n: e.failures }) : e.lastSuccessAt ? t('auditExportLast', { when: ago(e.lastSuccessAt, lang) }) : t('auditExportWaiting')}
              {tested[e.id] && <span className="ml-2 font-mono">{tested[e.id]}</span>}
            </span>
          </div>
        ))}
        {adding ? (
          <form className="flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); add(); }}>
            <Field label={t('colName')}><input className={input} required value={f.name} placeholder="Splunk" onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
            <Field label="URL" hint={t('auditExportUrlHint')}><input className={`${input} font-mono`} required value={f.url} onChange={(e) => setF({ ...f, url: e.target.value })} /></Field>
            <div className="grid grid-cols-2 max-[700px]:grid-cols-1 gap-3">
              <Field label={t('auditExportHeader')} hint={t('auditExportHeaderHint')}><input className={`${input} font-mono`} value={f.headerName} placeholder="Authorization" onChange={(e) => setF({ ...f, headerName: e.target.value })} /></Field>
              <Field label={t('auditExportHeaderValue')}><input className={`${input} font-mono`} type="password" autoComplete="off" value={f.headerValue} disabled={!f.headerName} onChange={(e) => setF({ ...f, headerValue: e.target.value })} /></Field>
            </div>
            <ErrorText error={error} />
            <div className="flex gap-2 justify-end">
              <button type="button" className={btn.secondary} onClick={() => setAdding(false)}>{t('cancel')}</button>
              <button type="submit" className={btn.primary}>{t('create')}</button>
            </div>
          </form>
        ) : (
          <>
            <ErrorText error={error} />
            <button type="button" className={`${btn.secondary} self-start`} onClick={() => { setSecret(null); setAdding(true); }}>+ {t('auditExportAdd')}</button>
          </>
        )}
      </div>
    </Panel>
  );
}
