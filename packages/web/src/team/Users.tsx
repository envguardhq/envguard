/**
 * Users and access (docs/design/screenshots/Users.png). Community: global roles. Enterprise: roles per project, client
 * or environment on top of them (Grants), the role none ("assigned only") and SSO.
 */
import { useEffect, useState } from 'react';
import type { Key } from '../i18n.js';
import { Badge, Message, PageHeader, type Tone } from '../ui.js';
import { Select } from '../Select.js';
import { ago, api, can } from './api.js';
import { SsoPanel } from './Sso.js';
import type { Screen } from './TeamApp.js';
import { ErrorText, Field, Panel, Table, btn, input, td } from './ui.js';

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
const ROLE_TONE: Record<string, Tone> = { admin: 'removed', maintainer: 'renamed', operator: 'changed', viewer: 'neutral', none: 'neutral' };
/** Until the server's list is loaded (GET /api/v1/users → roles: none only in Enterprise). */
const ROLES = ['admin', 'maintainer', 'operator', 'viewer'];
const roleOptions = (t: Screen['t'], roles: string[], current?: string) =>
  // a role the server no longer offers (none after the licence ended) stays shown as it is
  [...roles, ...(current && !roles.includes(current) ? [current] : [])].map((r) => ({ value: r, label: t(`role_${r}` as Key) }));

export function Users({ s }: { s: Screen }) {
  const { t, lang, me } = s;
  const [rows, setRows] = useState<UserRow[] | null>(null);
  const [roles, setRoles] = useState(ROLES);
  const [error, setError] = useState<Error | null>(null);
  const [reload, setReload] = useState(0);
  const [inviting, setInviting] = useState(false);
  const temporary = (email: string, password: string) => s.notify({ title: t('tempPasswordFor', { email }), value: password, note: t('tempPasswordOnce') });

  useEffect(() => {
    api.get<{ users: UserRow[]; roles?: { role: string }[] }>('/api/v1/users').then((r) => {
      setRows(r.users);
      if (r.roles) setRoles(r.roles.map((x) => x.role));
    }, (e: Error) => setError(e));
  }, [reload]);

  const change = (u: UserRow, body: Record<string, unknown>) => {
    setError(null);
    return s.run(() => api.patch<{ temporaryPassword?: string }>(`/api/v1/users/${u.id}`, body)).then(
      (r) => {
        if (r.temporaryPassword) temporary(u.email, r.temporaryPassword);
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
        {inviting && <Invite s={s} roles={roles} onDone={(email, password) => { temporary(email, password); setInviting(false); setReload((x) => x + 1); }} />}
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
                  <Select label={t('colRole')} className={`${input} w-auto min-h-9 text-sm`} value={u.role} onChange={(x) => void change(u, { role: x })} options={roleOptions(t, roles, u.role)} />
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
      {s.edition === 'enterprise' ? (
        <Grants s={s} users={(rows ?? []).filter((u) => u.role !== 'admin' && !u.disabled)} />
      ) : (
        <Panel title={<span className="flex items-center gap-2">{t('grantsTitle')} <Badge tone="renamed">Enterprise</Badge></span>} subtitle={t('enterpriseLocked')}>
          <div className="px-5 pb-5 text-sm text-ink-2">{t('grantsLockedText')}</div>
        </Panel>
      )}
      {s.edition === 'enterprise' && can(me, 'system:manage') ? (
        <SsoPanel s={s} />
      ) : (
        <Panel title={<span className="flex items-center gap-2">Single Sign-On <Badge tone="renamed">Enterprise</Badge></span>} subtitle={t('ssoLocked')}>
          <div className="px-5 pb-5 text-sm text-ink-2">{t('ssoLockedText')}</div>
        </Panel>
      )}
    </>
  );
}

function Invite({ s, roles, onDone }: { s: Screen; roles: string[]; onDone: (email: string, password: string) => void }) {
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
        <Select label={t('colRole')} className={input} value={role} onChange={setRole} options={roleOptions(t, roles)} />
      </Field>
      <button type="submit" className={btn.primary}>{t('create')}</button>
      <div className="col-span-full"><ErrorText error={error} /></div>
    </form>
  );
}

interface GrantRow {
  id: string;
  /** exactly one of project (its full name) / customer (its slug) */
  project: string | null;
  customer: string | null;
  env: string | null;
  role: string;
  source: 'manual' | 'sso';
}
const GRANT_ROLES = ['maintainer', 'operator', 'viewer'];
/** The "every environment" choice of the environment field (a real environment name never starts with "*"). */
const ALL_ENVS = '*';
/** Scope values: a client and a project may share a slug. */
const CLIENT = 'c:';
const PROJECT = 'p:';

/** Enterprise: what one user may do in single projects, clients or environments, on top of the global role. */
function Grants({ s, users }: { s: Screen; users: UserRow[] }) {
  const { t } = s;
  const [userId, setUserId] = useState('');
  const [grants, setGrants] = useState<GrantRow[] | null>(null);
  const [projects, setProjects] = useState<string[]>([]);
  const [customers, setCustomers] = useState<{ slug: string; name: string }[]>([]);
  const [scope, setScope] = useState('');
  const [envs, setEnvs] = useState<string[]>([]);
  const [env, setEnv] = useState(ALL_ENVS);
  const [role, setRole] = useState('operator');
  const [error, setError] = useState<Error | null>(null);
  const [reload, setReload] = useState(0);
  const user = users.find((u) => u.id === userId) ?? users[0];
  const project = scope.startsWith(PROJECT) ? scope.slice(PROJECT.length) : '';
  const customerName = (slug: string) => customers.find((c) => c.slug === slug)?.name ?? slug;

  useEffect(() => {
    Promise.all([api.get<{ projects: { ref: string }[] }>('/api/v1/projects'), api.get<{ customers: { slug: string; name: string }[] }>('/api/v1/customers')]).then(([p, c]) => {
      setProjects(p.projects.map((x) => x.ref));
      setCustomers([...c.customers].sort((a, b) => a.name.localeCompare(b.name)));
      setScope((x) => x || (p.projects[0] ? PROJECT + p.projects[0].ref : c.customers[0] ? CLIENT + c.customers[0].slug : ''));
    }, (e: Error) => setError(e));
  }, []);
  useEffect(() => {
    // a client has no environment list of its own: "all environments" or a typed one
    if (!project) return setEnvs([]);
    api.get<{ envs: string[] }>(`/api/v1/projects/${encodeURIComponent(project)}/environments`).then((r) => setEnvs(r.envs), () => setEnvs([]));
  }, [project]);
  useEffect(() => {
    if (!user) return;
    api.get<{ grants: GrantRow[] }>(`/api/v1/users/${encodeURIComponent(user.id)}/grants`).then((r) => setGrants(r.grants), (e: Error) => setError(e));
  }, [user?.id, reload]);

  const done = () => setReload((x) => x + 1);
  const fail = (e: Error) => setError(e);
  const add = () => {
    if (!user || !scope) return;
    setError(null);
    const target = scope.startsWith(CLIENT) ? { customer: scope.slice(CLIENT.length) } : { project };
    s.run(() => api.put(`/api/v1/users/${encodeURIComponent(user.id)}/grants`, { ...target, env: env === ALL_ENVS ? null : env, role })).then(done, fail);
  };
  const remove = (g: GrantRow) => {
    if (!user) return;
    setError(null);
    s.run(() => api.del(`/api/v1/users/${encodeURIComponent(user.id)}/grants/${encodeURIComponent(g.id)}`)).then(done, fail);
  };

  return (
    <Panel title={<span className="flex items-center gap-2">{t('grantsTitle')} <Badge tone="renamed">Enterprise</Badge></span>} subtitle={t('grantsSubtitle')}>
      {!user ? (
        <div className="px-5 pb-5 text-sm text-ink-2">{t('grantsNoUsers')}</div>
      ) : (
        <>
          <div className="px-5 pb-4 grid grid-cols-[2fr_1.5fr_1.5fr_1fr_auto] max-[900px]:grid-cols-1 gap-3 items-end">
            <Field label={t('colUser')}>
              <Select label={t('colUser')} className={input} value={user.id} onChange={setUserId} options={users.map((u) => ({ value: u.id, label: u.name || u.email, hint: `${u.email} · ${t(`role_${u.role}` as Key)}` }))} />
            </Field>
            <Field label={t('grantsScope')}>
              <Select
                label={t('grantsScope')}
                className={input}
                value={scope}
                onChange={(x) => { setScope(x); setEnv(ALL_ENVS); }}
                options={[
                  ...customers.map((c) => ({ value: CLIENT + c.slug, label: c.name, group: t('customersTitle') })),
                  ...projects.map((p) => ({ value: PROJECT + p, label: p, group: t('grantsProjects') })),
                ]}
              />
            </Field>
            <Field label={t('environment')}>
              <Select label={t('environment')} mono creatable className={input} value={env} onChange={setEnv} options={[{ value: ALL_ENVS, label: t('grantsAllEnvs') }, ...envs]} />
            </Field>
            <Field label={t('colRole')}>
              <Select label={t('colRole')} className={input} value={role} onChange={setRole} options={GRANT_ROLES.map((r) => ({ value: r, label: t(`role_${r}` as Key) }))} />
            </Field>
            <button type="button" className={btn.primary} disabled={!scope} onClick={add}>{t('grantsAdd')}</button>
            <div className="col-span-full text-xs text-ink-2">{user.role === 'none' ? t('grantsHintNone') : t('grantsHint', { role: t(`role_${user.role}` as Key) })}</div>
          </div>
          <ErrorText error={error} />
          <Table head={[t('grantsScope'), t('environment'), t('colRole'), '']}>
            {(grants ?? []).map((g) => (
              <tr key={g.id}>
                <td className={td}>
                  {g.customer ? <span><span className="text-ink-2">{t('customer')}:</span> <span className="font-semibold">{customerName(g.customer)}</span></span> : <span className="font-mono">{g.project}</span>}
                </td>
                <td className={`${td} font-mono`}>{g.env ?? <span className="font-sans text-ink-2">{t('grantsAllEnvs')}</span>}</td>
                <td className={td}>
                  <span className="flex flex-wrap items-center gap-2">
                    <Badge tone={ROLE_TONE[g.role] ?? 'neutral'}>{t(`role_${g.role}` as Key)}</Badge>
                    {g.source === 'sso' && <span title={t('grantsFromSsoHint')}><Badge tone="renamed">{t('grantsFromSso')}</Badge></span>}
                  </span>
                </td>
                <td className={td}><button type="button" className={btn.danger} onClick={() => remove(g)}>{t('grantsRemove')}</button></td>
              </tr>
            ))}
          </Table>
          {grants?.length === 0 && <div className="px-5 pb-5 text-sm text-ink-2">{t('grantsNone')}</div>}
        </>
      )}
    </Panel>
  );
}
