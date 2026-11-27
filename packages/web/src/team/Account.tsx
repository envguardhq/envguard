/**
 * Môj účet (UX-06): passkeys (add with a fresh 2FA confirmation, remove), own password change, sessions (sign out one
 * or all others) and own 2FA reset – after it the session is limited to /auth/* and TeamApp shows the TOTP setup.
 */
import { startRegistration } from '@simplewebauthn/browser';
import { useEffect, useState } from 'react';
import { Badge, Message, PageHeader } from '../ui.js';
import { ApiFailure, ago, api, failTitle } from './api.js';
import { PasswordForm } from './Setup.js';
import type { Screen } from './TeamApp.js';
import { ErrorText, Field, Panel, Table, btn, input, td } from './ui.js';

interface SessionRow {
  id: string;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  ip: string | null;
  userAgent: string | null;
  current: boolean;
}

/** "Chrome · macOS" from a user agent. ponytail: naive substring checks; a UA parser if the list needs more detail. */
function device(ua: string | null): string | null {
  if (!ua) return null;
  const browser = [['Edg/', 'Edge'], ['Firefox/', 'Firefox'], ['Chrome/', 'Chrome'], ['Safari/', 'Safari'], ['curl/', 'curl']].find(([k]) => ua.includes(k!))?.[1];
  const os = [['iPhone', 'iOS'], ['iPad', 'iPadOS'], ['Android', 'Android'], ['Mac OS X', 'macOS'], ['Windows', 'Windows'], ['Linux', 'Linux']].find(([k]) => ua.includes(k!))?.[1];
  return [browser, os].filter(Boolean).join(' · ') || ua.slice(0, 40);
}

interface PasskeyRow {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export function Account({ s }: { s: Screen }) {
  const { t, me, lang } = s;
  const [rows, setRows] = useState<PasskeyRow[] | null>(null);
  const [name, setName] = useState('');
  const [error, setError] = useState<Error | null>(null);
  const [reload, setReload] = useState(0);
  const [sessionsKey, setSessionsKey] = useState(0); // the other sessions end on a password change – reload the list
  useEffect(() => {
    api.get<{ passkeys: PasskeyRow[] }>('/api/v1/auth/passkeys').then((r) => setRows(r.passkeys), (e: Error) => setError(e));
  }, [reload]);

  const add = async () => {
    setError(null);
    try {
      const { challengeId, options } = await s.run(() => api.post<{ challengeId: string; options: Parameters<typeof startRegistration>[0]['optionsJSON'] }>('/api/v1/auth/passkey/register/options'));
      const response = await startRegistration({ optionsJSON: options });
      await api.post('/api/v1/auth/passkey/register/verify', { challengeId, response, name: name || 'Passkey' });
      setName('');
      setReload((x) => x + 1);
    } catch (e) {
      // the browser's passkey dialog closed: like a cancelled 2FA prompt, not a failure
      setError((e as Error).name === 'NotAllowedError' ? new ApiFailure(0, t('passkeyCancelled'), { cancelled: true }) : (e as Error));
    }
  };
  const remove = (id: string) => {
    setError(null);
    return s.run(() => api.del(`/api/v1/auth/passkeys/${id}`)).then(() => setReload((x) => x + 1), (e: Error) => setError(e));
  };

  if (!rows && error) return <Message title={t(failTitle(error))} text={error.message} />;
  return (
    <>
      <PageHeader crumb={me.user.email} title={t('accountTitle')} />
      <Panel title={t('passkeys')} subtitle={t('passkeysText')}>
        <Table head={[t('colName'), t('passkeyAdded'), t('colLastUsed'), '']}>
          {(rows ?? []).map((r) => (
            <tr key={r.id}>
              <td className={`${td} font-semibold`}>🔑 {r.name}</td>
              <td className={`${td} text-ink-2`}>{ago(r.createdAt, lang)}</td>
              <td className={`${td} text-ink-2`}>{r.lastUsedAt ? ago(r.lastUsedAt, lang) : t('neverUsed')}</td>
              <td className={td}><button type="button" className={btn.danger} onClick={() => void remove(r.id)}>{t('remove')}</button></td>
            </tr>
          ))}
          {rows && !rows.length && <tr><td colSpan={4} className={`${td} text-ink-2`}>{t('noPasskeys')}</td></tr>}
        </Table>
        <form
          className="p-5 flex flex-wrap items-end gap-3 border-t border-line-2"
          onSubmit={(e) => {
            e.preventDefault();
            void add();
          }}
        >
          <Field label={t('passkeyName')}>
            <input className={`${input} w-72`} value={name} onChange={(e) => setName(e.target.value)} placeholder="MacBook · Touch ID" />
          </Field>
          <button type="submit" className={btn.primary}>+ {t('passkeyAdd')}</button>
          <div className="w-full"><ErrorText error={error} /></div>
        </form>
      </Panel>
      <Sessions s={s} key={sessionsKey} />
      <div className="grid grid-cols-[repeat(auto-fit,minmax(380px,1fr))] max-[520px]:grid-cols-1 gap-5 items-start">
        {/* an account the IdP created has no password or 2FA to change – it signs in through SSO */}
        {me.totp !== false && <PasswordPanel s={s} onDone={() => setSessionsKey((x) => x + 1)} />}
        {me.totp !== false && <TotpPanel s={s} />}
      </div>
    </>
  );
}

function Sessions({ s }: { s: Screen }) {
  const { t, lang } = s;
  const [rows, setRows] = useState<SessionRow[] | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    api.get<{ sessions: SessionRow[] }>('/api/v1/auth/sessions').then((r) => setRows(r.sessions), (e: Error) => setError(e));
  }, [reload]);
  const act = (fn: () => Promise<unknown>) => {
    setError(null);
    setNote(null);
    return s.run(fn).then(() => setReload((x) => x + 1), (e: Error) => setError(e));
  };
  const others = (rows ?? []).filter((r) => !r.current).length;
  return (
    <Panel
      title={t('accSessionsTitle')}
      subtitle={t('accSessionsText')}
      actions={
        <button
          type="button"
          className={btn.secondary}
          disabled={!others}
          onClick={() => void act(() => api.post<{ revoked: number }>('/api/v1/auth/sessions/revoke-others').then((r) => setNote(t('accRevoked', { n: r.revoked }))))}
        >
          {t('accRevokeOthers')}
        </button>
      }
    >
      <Table head={[t('accColDevice'), t('accColIp'), t('accColStarted'), t('accColLastSeen'), '']}>
        {(rows ?? []).map((r) => (
          <tr key={r.id} data-testid={`session-${r.id}`}>
            <td className={td}>
              <span className="font-semibold" title={r.userAgent ?? undefined}>{device(r.userAgent) ?? t('accUnknownDevice')}</span>
              {r.current && <Badge tone="added" className="ml-2">{t('accThisDevice')}</Badge>}
            </td>
            <td className={`${td} font-mono text-[13px] text-ink-2`}>{r.ip ?? '—'}</td>
            <td className={`${td} text-ink-2`}>{ago(r.createdAt, lang)}</td>
            <td className={`${td} text-ink-2`}>{ago(r.lastSeenAt, lang)}</td>
            <td className={td}>{!r.current && <button type="button" className={btn.danger} onClick={() => void act(() => api.del(`/api/v1/auth/sessions/${r.id}`))}>{t('logout')}</button>}</td>
          </tr>
        ))}
      </Table>
      {(error || note) && (
        <div className="px-5 py-4">
          <ErrorText error={error} />
          {note && <p role="status" className="m-0 text-sm text-added">{note}</p>}
        </div>
      )}
    </Panel>
  );
}

function PasswordPanel({ s, onDone }: { s: Screen; onDone: () => void }) {
  const { t } = s;
  const [done, setDone] = useState(false);
  return (
    <Panel title={t('accPasswordTitle')} subtitle={t('accPasswordText')}>
      <div className="px-5 pb-5 flex flex-col gap-3">
        <PasswordForm
          t={t}
          submitLabel={t('accPasswordSubmit')}
          onSubmit={(current, password) => {
            setDone(false);
            return s.run(() => api.post('/api/v1/auth/password', { current, password })).then(() => {
              setDone(true);
              onDone();
            });
          }}
        />
        {done && <p role="status" className="m-0 text-sm text-added">✓ {t('accPasswordDone')}</p>}
      </div>
    </Panel>
  );
}

function TotpPanel({ s }: { s: Screen }) {
  const { t } = s;
  const [confirming, setConfirming] = useState(false);
  const [password, setPassword] = useState('');
  const [error, setError] = useState<Error | null>(null);
  const reset = () => {
    setError(null);
    s.run(() => api.post('/api/v1/auth/totp/reset', { password })).then(
      () => location.reload(), // /auth/me now says setupRequired: ['totp'] – TeamApp shows the TOTP setup (Setup.tsx)
      (e: Error) => setError(e),
    );
  };
  return (
    <Panel title={t('accTotpTitle')} subtitle={t('accTotpText')}>
      <div className="px-5 pb-5 flex flex-col gap-3 items-start">
        {!confirming ? (
          <button type="button" className={btn.secondary} onClick={() => setConfirming(true)}>{t('accTotpReset')}</button>
        ) : (
          <form
            className="w-full flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              reset();
            }}
          >
            <div className="bg-changed-bg border border-[#FEDF89] rounded-[12px] px-4 py-3 text-sm text-[#93370D]" role="note">⚠ {t('accTotpWarn')}</div>
            <Field label={t('currentPassword')}>
              <input className={input} type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
            </Field>
            <ErrorText error={error} />
            <div className="flex gap-2">
              <button type="submit" className={btn.primary.replace('bg-accent', 'bg-removed').replace('hover:bg-[#4338CA]', 'hover:opacity-90')} disabled={!password}>{t('accTotpConfirm')}</button>
              <button
                type="button"
                className={btn.secondary}
                onClick={() => {
                  setConfirming(false);
                  setPassword('');
                  setError(null);
                }}
              >
                {t('cancel')}
              </button>
            </div>
          </form>
        )}
      </div>
    </Panel>
  );
}
