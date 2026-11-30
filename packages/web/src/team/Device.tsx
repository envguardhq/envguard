/**
 * Enterprise device sign-in (envguard login --device): the user enters the code the terminal shows, sees which
 * device asks, and confirms with a fresh 2FA/SSO step. The token goes to the terminal – never to this page.
 */
import { useState } from 'react';
import { Message, PageHeader } from '../ui.js';
import { api } from './api.js';
import type { Screen } from './TeamApp.js';
import { ErrorText, Field, Panel, btn, input } from './ui.js';

interface DeviceInfo {
  name: string;
  ip: string | null;
  createdAt: string;
}

export function Device({ s }: { s: Screen }) {
  const { t, lang } = s;
  const [code, setCode] = useState(() => new URLSearchParams(location.search).get('code') ?? '');
  const [info, setInfo] = useState<DeviceInfo | null>(null);
  const [done, setDone] = useState<'approved' | 'denied' | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const lookup = () => {
    setError(null);
    api.post<DeviceInfo>('/api/v1/auth/device/lookup', { userCode: code }).then(setInfo, (e: Error) => setError(e));
  };
  const decide = (how: 'approve' | 'deny') => {
    setError(null);
    s.run(() => api.post(`/api/v1/auth/device/${how}`, { userCode: code })).then(() => setDone(how === 'approve' ? 'approved' : 'denied'), (e: Error) => setError(e));
  };
  // the role none gives a personal (CLI) token nothing – say so before the 2FA step, not after it (server: cli_role_none)
  if (s.me.user.role === 'none') return <Message title={t('deviceTitle')} text={t('code_cli_role_none')} />;
  if (done) return <Message title={done === 'approved' ? t('deviceApproved') : t('deviceDenied')} text={done === 'approved' ? t('deviceApprovedText') : t('deviceDeniedText')} />;
  return (
    <>
      <PageHeader crumb={t('deviceCrumb')} title={t('deviceTitle')} />
      <Panel title={t('deviceTitle')} subtitle={t('deviceText')}>
        <div className="px-5 pb-5 flex flex-col gap-4 max-w-130">
          {!info ? (
            <form className="flex gap-3 items-end" onSubmit={(e) => { e.preventDefault(); lookup(); }}>
              <Field label={t('deviceCode')}>
                <input className={`${input} font-mono tracking-[0.2em] uppercase text-lg`} autoFocus required maxLength={9} placeholder="BCDF-GHJK" value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} />
              </Field>
              <button type="submit" className={btn.primary}>{t('continue')}</button>
            </form>
          ) : (
            <>
              <div className="border border-line rounded-xl p-4 text-sm flex flex-col gap-1">
                <span className="font-semibold">{t('deviceAsks', { name: info.name })}</span>
                <span className="text-ink-2">{t('deviceFrom', { ip: info.ip ?? '—', when: new Date(info.createdAt).toLocaleString(lang) })}</span>
              </div>
              <p className="m-0 text-sm text-ink-2">{t('deviceWarning')}</p>
              <div className="flex gap-2">
                <button type="button" className={btn.primary} onClick={() => decide('approve')}>{t('deviceApprove')}</button>
                <button type="button" className={btn.danger} onClick={() => decide('deny')}>{t('deviceDeny')}</button>
              </div>
            </>
          )}
          <ErrorText error={error} />
        </div>
      </Panel>
    </>
  );
}
