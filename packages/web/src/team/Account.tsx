/** Môj účet: passkeys (add with a fresh 2FA confirmation, remove). */
import { startRegistration } from '@simplewebauthn/browser';
import { useEffect, useState } from 'react';
import { Message, PageHeader } from '../ui.js';
import { ago, api } from './api.js';
import type { Screen } from './TeamApp.js';
import { ErrorText, Field, Panel, Table, btn, input, td } from './ui.js';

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
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    api.get<{ passkeys: PasskeyRow[] }>('/api/v1/auth/passkeys').then((r) => setRows(r.passkeys), (e: Error) => setError(e.message));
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
      setError((e as Error).name === 'NotAllowedError' ? t('passkeyCancelled') : (e as Error).message);
    }
  };
  const remove = (id: string) => s.run(() => api.del(`/api/v1/auth/passkeys/${id}`)).then(() => setReload((x) => x + 1), (e: Error) => setError(e.message));

  if (!rows && error) return <Message title={t('errorTitle')} text={error} />;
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
          <div className="w-full"><ErrorText>{error}</ErrorText></div>
        </form>
      </Panel>
    </>
  );
}
