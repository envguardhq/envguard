/** Users and access (docs/design/static/sk/Users.html). Community: global roles; SSO is Enterprise (locked). */
import { useEffect, useState } from 'react';
import type { Key } from '../i18n.js';
import { Badge, Message, PageHeader, type Tone } from '../ui.js';
import { ago, api } from './api.js';
import type { Screen } from './TeamApp.js';
import { ErrorText, Field, OneTime, Panel, Table, btn, input, td } from './ui.js';

interface UserRow {
  id: string;
  email: string;
  name: string;
  role: string;
  totp: boolean;
  mustChangePassword: boolean;
  disabled: boolean;
  lastLoginAt: string | null;
}
const ROLE_TONE: Record<string, Tone> = { admin: 'removed', maintainer: 'renamed', operator: 'changed', viewer: 'neutral' };
const ROLES = ['admin', 'maintainer', 'operator', 'viewer'];

export function Users({ s }: { s: Screen }) {
  const { t, lang, me } = s;
  const [rows, setRows] = useState<UserRow[] | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [reload, setReload] = useState(0);
  const [inviting, setInviting] = useState(false);
  const [secret, setSecret] = useState<{ email: string; password: string } | null>(null);

  useEffect(() => {
    api.get<{ users: UserRow[] }>('/api/v1/users').then((r) => setRows(r.users), (e: Error) => setError(e));
  }, [reload]);

  const change = (u: UserRow, body: Record<string, unknown>) => {
    setError(null);
    return s.run(() => api.patch<{ temporaryPassword?: string }>(`/api/v1/users/${u.id}`, body)).then(
      (r) => {
        if (r.temporaryPassword) setSecret({ email: u.email, password: r.temporaryPassword });
        setReload((x) => x + 1);
      },
      (e: Error) => setError(e),
    );
  };

  if (error && !rows) return <Message title={t('errorTitle')} text={error.message} />;
  return (
    <>
      <PageHeader crumb={t('navUsers')} title={t('usersTitle')} />
      <Panel
        title={t('navUsers')}
        subtitle={t('usersSubtitle')}
        actions={<button type="button" className={btn.primary} onClick={() => setInviting((x) => !x)}>+ {t('addUser')}</button>}
      >
        {inviting && <Invite s={s} onDone={(email, password) => { setSecret({ email, password }); setInviting(false); setReload((x) => x + 1); }} />}
        {secret && (
          <div className="px-5 pb-5">
            <OneTime title={t('tempPasswordFor', { email: secret.email })} value={secret.password} note={t('tempPasswordOnce')} copyLabel={t('copyValue')} copiedLabel={t('copied')} />
          </div>
        )}
        <ErrorText error={rows && error} />
        <Table head={[t('colUser'), t('colRole'), t('colSignIn'), t('colLastLogin'), '']}>
          {(rows ?? []).map((u) => (
            <tr key={u.id} className={u.disabled ? 'opacity-55' : ''}>
              <td className={td}>
                <div className="font-semibold">{u.name}</div>
                <div className="text-xs text-ink-2">{u.email}</div>
              </td>
              <td className={td}>
                {u.id === me.user.id ? (
                  <Badge tone={ROLE_TONE[u.role] ?? 'neutral'}>{t(`role_${u.role}` as Key)}</Badge>
                ) : (
                  <select aria-label={t('colRole')} className={`${input} w-auto min-h-9`} value={u.role} onChange={(e) => void change(u, { role: e.target.value })}>
                    {ROLES.map((r) => <option key={r} value={r}>{t(`role_${r}` as Key)}</option>)}
                  </select>
                )}
              </td>
              <td className={td}>
                <span className="flex items-center gap-2">
                  <span className={`w-2 h-2 rounded-full ${u.totp ? 'bg-[#12B76A]' : 'bg-[#F79009]'}`} aria-hidden="true" />
                  {u.disabled ? t('userDisabled') : u.totp ? t('passwordTotp') : t('setupPending')}
                </span>
              </td>
              <td className={`${td} text-ink-2`}>{u.lastLoginAt ? ago(u.lastLoginAt, lang) : t('never')}</td>
              <td className={td}>
                {u.id !== me.user.id && (
                  <div className="flex flex-wrap gap-3">
                    <button type="button" className={btn.link} onClick={() => void change(u, { resetPassword: true })}>{t('resetPassword')}</button>
                    {u.totp && <button type="button" className={btn.link} onClick={() => void change(u, { resetTotp: true })}>{t('resetTotp')}</button>}
                    <button type="button" className={u.disabled ? btn.link : btn.danger} onClick={() => void change(u, { disabled: !u.disabled })}>{u.disabled ? t('enable') : t('disable')}</button>
                  </div>
                )}
              </td>
            </tr>
          ))}
        </Table>
      </Panel>
      <Panel title={<span className="flex items-center gap-2">Single Sign-On <Badge tone="renamed">Enterprise</Badge></span>} subtitle={t('ssoLocked')}>
        <div className="px-5 pb-5 text-sm text-ink-2">{t('ssoLockedText')}</div>
      </Panel>
    </>
  );
}

function Invite({ s, onDone }: { s: Screen; onDone: (email: string, password: string) => void }) {
  const { t } = s;
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [role, setRole] = useState('viewer');
  const [error, setError] = useState<Error | null>(null);
  return (
    <form
      className="px-5 pb-5 grid grid-cols-[2fr_2fr_1fr_auto] max-[900px]:grid-cols-1 gap-3 items-end"
      onSubmit={(e) => {
        e.preventDefault();
        setError(null);
        s.run(() => api.post<{ temporaryPassword: string; user: { email: string } }>('/api/v1/users', { email, name: name || undefined, role })).then(
          (r) => onDone(r.user.email, r.temporaryPassword),
          (err: Error) => setError(err),
        );
      }}
    >
      <Field label={t('email')}><input className={input} type="email" required value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
      <Field label={t('fullName')}><input className={input} value={name} onChange={(e) => setName(e.target.value)} /></Field>
      <Field label={t('colRole')}>
        <select className={input} value={role} onChange={(e) => setRole(e.target.value)}>
          {ROLES.map((r) => <option key={r} value={r}>{t(`role_${r}` as Key)}</option>)}
        </select>
      </Field>
      <button type="submit" className={btn.primary}>{t('create')}</button>
      <div className="col-span-full"><ErrorText error={error} /></div>
    </form>
  );
}
