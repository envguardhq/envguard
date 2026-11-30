/**
 * Enterprise SSO settings (docs/ANALYSIS.md → Enterprise funkcie): OIDC providers, group → role rules, linking the
 * admin's own account and "SSO only". The client secret is write-only – the server never sends it back.
 */
import { useEffect, useState } from 'react';
import type { Key } from '../i18n.js';
import { Badge } from '../ui.js';
import { Select } from '../Select.js';
import { ago, api } from './api.js';
import type { Screen } from './TeamApp.js';
import { ErrorText, Field, Panel, Table, btn, input, td } from './ui.js';
import { useCustomer, useCustomers } from './useCustomer.js';

interface Provider {
  id: string;
  slug: string;
  name: string;
  issuer: string;
  clientId: string;
  groupClaim: string;
  /** customer (a slug): the group gives the role on that client's projects (an SSO grant); none = a global role */
  roleMap: { group: string; role: string; customer?: string | undefined }[];
  defaultRole: string | null;
  linkByEmail: boolean;
  trustEmail: boolean;
  enabled: boolean;
  redirectUri: string | null;
  postLogoutRedirectUri: string | null;
}
interface SsoInfo {
  publicUrl: string | null;
  enforcedAt: string | null;
  signedInWithSso: boolean;
  providers: Provider[];
}
const ROLES = ['maintainer', 'operator', 'viewer'];
const NONE = '-';

/** Client slugs of the rules that no longer exist (deleted since: the rule is ignored at sign-in); [] until the clients are loaded. */
function useGoneCustomers() {
  const [, , ready] = useCustomer();
  const { customers } = useCustomers();
  return (rules: Provider['roleMap']) => (ready ? [...new Set(rules.flatMap((r) => (r.customer && !customers.some((c) => c.slug === r.customer) ? [r.customer] : [])))] : []);
}

export function SsoPanel({ s }: { s: Screen }) {
  const { t, me } = s;
  const [info, setInfo] = useState<SsoInfo | null>(null);
  const [editing, setEditing] = useState<Provider | 'new' | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    api.get<SsoInfo>('/api/v1/sso').then(setInfo, (e: Error) => setError(e));
  }, [reload]);
  const done = () => {
    setEditing(null);
    setReload((x) => x + 1);
  };
  const enforce = (enforced: boolean) => {
    setError(null);
    s.run(() => api.put('/api/v1/sso/enforce', { enforced })).then(done, (e: Error) => setError(e));
  };
  const remove = (p: Provider) => {
    setError(null);
    s.run(() => api.del(`/api/v1/sso/providers/${encodeURIComponent(p.id)}`)).then(done, (e: Error) => setError(e));
  };
  const linked = new Set((me.sso ?? []).map((p) => p.slug));
  const gone = useGoneCustomers();
  /** A new way into the account: 2FA first (s.run), then a full-page round trip to the IdP and back here. */
  const linkMine = (p: Provider) => {
    setError(null);
    s.run(() => api.post<{ location: string }>('/api/v1/sso/link', { slug: p.slug, return: location.pathname })).then((r) => location.assign(r.location), (e: Error) => setError(e));
  };

  return (
    <Panel
      title={<span className="flex items-center gap-2">Single Sign-On (OIDC) <Badge tone="renamed">Enterprise</Badge>{info?.enforcedAt && <Badge tone="changed">{t('ssoEnforcedBadge')}</Badge>}</span>}
      subtitle={t('ssoSubtitle')}
      actions={info?.publicUrl ? <button type="button" className={btn.primary} onClick={() => setEditing('new')}>+ {t('ssoAdd')}</button> : undefined}
    >
      {info && !info.publicUrl && <div className="px-5 pb-4 text-sm text-removed">{t('ssoNeedsPublicUrl')}</div>}
      <ErrorText error={error} />
      {editing && <ProviderForm s={s} provider={editing === 'new' ? null : editing} onDone={done} onCancel={() => setEditing(null)} />}
      {info && info.providers.length > 0 && (
        <Table head={[t('ssoProvider'), t('ssoIssuer'), t('ssoRedirectUri'), '']}>
          {info.providers.map((p) => (
            <tr key={p.id} className={p.enabled ? '' : 'opacity-55'}>
              <td className={td}>
                <div className="font-semibold">{p.name}</div>
                <div className="text-xs text-ink-2 font-mono">{p.slug}</div>
                {gone(p.roleMap).map((slug) => <div key={slug} className="text-xs text-removed">⚠ {t('ssoCustomerGoneShort', { slug })}</div>)}
              </td>
              <td className={`${td} font-mono text-[13px] break-all`}>{p.issuer}</td>
              <td className={`${td} font-mono text-[13px] break-all`}>
                {p.redirectUri ?? '—'}
                {p.postLogoutRedirectUri && <div className="mt-1 text-xs text-ink-2">{t('ssoPostLogoutUri')}: {p.postLogoutRedirectUri}</div>}
              </td>
              <td className={td}>
                <div className="flex flex-wrap gap-3 justify-end">
                  {p.enabled && !linked.has(p.slug) && <button type="button" className={btn.link} onClick={() => linkMine(p)}>{t('ssoLinkMine')}</button>}
                  {linked.has(p.slug) && <span className="text-sm text-added">✓ {t('ssoLinked')}</span>}
                  <button type="button" className={btn.link} onClick={() => setEditing(p)}>{t('edit')}</button>
                  <button type="button" className={btn.danger} onClick={() => remove(p)}>{t('grantsRemove')}</button>
                </div>
              </td>
            </tr>
          ))}
        </Table>
      )}
      {info && info.providers.length === 0 && !editing && <div className="px-5 pb-5 text-sm text-ink-2">{t('ssoNone')}</div>}
      <Scim s={s} />
      {info && info.providers.length > 0 && (
        <div className="px-5 py-4 border-t border-line-2 flex flex-wrap items-center gap-4 justify-between">
          <div className="text-sm text-ink-2 max-w-170">{info.enforcedAt ? t('ssoEnforcedText') : t('ssoEnforceText')}</div>
          {info.enforcedAt ? (
            <button type="button" className={btn.secondary} onClick={() => enforce(false)}>{t('ssoEnforceOff')}</button>
          ) : (
            <button type="button" className={btn.secondary} disabled={!info.signedInWithSso} title={info.signedInWithSso ? undefined : t('ssoEnforceNeedsSso')} onClick={() => enforce(true)}>{t('ssoEnforceOn')}</button>
          )}
        </div>
      )}
    </Panel>
  );
}

function ProviderForm({ s, provider, onDone, onCancel }: { s: Screen; provider: Provider | null; onDone: () => void; onCancel: () => void }) {
  const { t } = s;
  const [f, setF] = useState({
    slug: provider?.slug ?? '',
    name: provider?.name ?? '',
    issuer: provider?.issuer ?? 'https://',
    clientId: provider?.clientId ?? '',
    clientSecret: '',
    groupClaim: provider?.groupClaim ?? 'groups',
    roleMap: provider?.roleMap ?? [{ group: '', role: 'viewer' }],
    defaultRole: provider?.defaultRole ?? NONE,
    linkByEmail: provider?.linkByEmail ?? false,
    trustEmail: provider?.trustEmail ?? false,
    enabled: provider?.enabled ?? true,
  });
  const [error, setError] = useState<Error | null>(null);
  const { customers } = useCustomers();
  const gone = useGoneCustomers()(f.roleMap);
  const customerOptions = [
    { value: '', label: t('ssoGlobalRole') },
    ...[...customers].sort((a, b) => a.name.localeCompare(b.name)).map((c) => ({ value: c.slug, label: c.name })),
    ...gone.map((slug) => ({ value: slug, label: t('ssoCustomerGoneShort', { slug }) })),
  ];
  const set = <K extends keyof typeof f>(k: K, v: (typeof f)[K]) => setF((x) => ({ ...x, [k]: v }));
  const save = () => {
    setError(null);
    const body = {
      ...f,
      roleMap: f.roleMap.filter((r) => r.group.trim()).map((r) => ({ group: r.group.trim(), role: r.role, ...(r.customer ? { customer: r.customer } : {}) })),
      defaultRole: f.defaultRole === NONE ? null : f.defaultRole,
      ...(provider && !f.clientSecret ? { clientSecret: undefined } : {}), // empty when editing = keep the stored one
    };
    s.run(() => (provider ? api.patch(`/api/v1/sso/providers/${encodeURIComponent(provider.id)}`, body) : api.post('/api/v1/sso/providers', body))).then(onDone, (e: Error) => setError(e));
  };
  return (
    <form className="px-5 pb-5 flex flex-col gap-3" onSubmit={(e) => { e.preventDefault(); save(); }}>
      <div className="grid grid-cols-[1fr_2fr] max-[900px]:grid-cols-1 gap-3">
        <Field label={t('ssoSlug')} hint={t('ssoSlugHint')}><input className={`${input} font-mono`} required value={f.slug} onChange={(e) => set('slug', e.target.value.toLowerCase())} /></Field>
        <Field label={t('colName')}><input className={input} required value={f.name} placeholder="Microsoft Entra ID" onChange={(e) => set('name', e.target.value)} /></Field>
      </div>
      <Field label={t('ssoIssuer')} hint={t('ssoIssuerHint')}><input className={`${input} font-mono`} required value={f.issuer} onChange={(e) => set('issuer', e.target.value)} /></Field>
      <div className="grid grid-cols-2 max-[900px]:grid-cols-1 gap-3">
        <Field label="Client ID"><input className={`${input} font-mono`} required value={f.clientId} onChange={(e) => set('clientId', e.target.value)} /></Field>
        <Field label="Client secret" hint={provider ? t('ssoSecretKeep') : undefined}><input className={`${input} font-mono`} type="password" autoComplete="off" required={!provider} value={f.clientSecret} onChange={(e) => set('clientSecret', e.target.value)} /></Field>
      </div>
      <div className="grid grid-cols-2 max-[900px]:grid-cols-1 gap-3">
        <Field label={t('ssoGroupClaim')}><input className={`${input} font-mono`} value={f.groupClaim} onChange={(e) => set('groupClaim', e.target.value)} /></Field>
        <Field label={t('ssoDefaultRole')} hint={t('ssoDefaultRoleHint')}>
          <Select label={t('ssoDefaultRole')} className={input} value={f.defaultRole} onChange={(v) => set('defaultRole', v)} options={[{ value: NONE, label: t('ssoNoAccess') }, ...ROLES.map((r) => ({ value: r, label: t(`role_${r}` as Key) }))]} />
        </Field>
      </div>
      <div className="flex flex-col gap-2">
        <span className="text-sm font-semibold">{t('ssoRoleMap')}</span>
        <span className="text-xs text-ink-2">{t('ssoRoleMapHint')} {t('ssoCustomerHint')}</span>
        {f.roleMap.map((r, i) => {
          const edit = (patch: Partial<Provider['roleMap'][number]>) => set('roleMap', f.roleMap.map((x, j) => (j === i ? { ...x, ...patch } : x)));
          return (
            <div key={i} className="flex flex-col gap-1">
              <div className="grid grid-cols-[2fr_1.5fr_1fr_auto] max-[900px]:grid-cols-1 gap-3 items-center">
                <input className={`${input} font-mono`} aria-label={t('ssoGroup')} placeholder={t('ssoGroup')} value={r.group} onChange={(e) => edit({ group: e.target.value })} />
                {/* empty = a global role; a client = an SSO grant on its projects */}
                <Select label={t('customer')} className={`${input} ${r.customer && gone.includes(r.customer) ? 'border-removed text-removed' : ''}`} value={r.customer ?? ''} onChange={(v) => edit({ customer: v || undefined })} options={customerOptions} />
                <Select label={t('colRole')} className={input} value={r.role} onChange={(v) => edit({ role: v })} options={ROLES.map((x) => ({ value: x, label: t(`role_${x}` as Key) }))} />
                <button type="button" className={btn.link} onClick={() => set('roleMap', f.roleMap.filter((_, j) => j !== i))}>{t('grantsRemove')}</button>
              </div>
              {r.customer && gone.includes(r.customer) && <span className="text-xs text-removed">{t('ssoCustomerGone', { slug: r.customer })}</span>}
            </div>
          );
        })}
        <button type="button" className={`${btn.link} self-start`} onClick={() => set('roleMap', [...f.roleMap, { group: '', role: 'viewer' }])}>+ {t('ssoAddRule')}</button>
      </div>
      <label className="flex gap-2 items-start text-sm"><input type="checkbox" checked={f.linkByEmail} onChange={(e) => set('linkByEmail', e.target.checked)} /> <span>{t('ssoLinkByEmail')}<br /><span className="text-xs text-ink-2">{t('ssoLinkByEmailHint')}</span></span></label>
      <label className="flex gap-2 items-start text-sm"><input type="checkbox" checked={f.trustEmail} onChange={(e) => set('trustEmail', e.target.checked)} /> <span>{t('ssoTrustEmail')}<br /><span className="text-xs text-ink-2">{t('ssoTrustEmailHint')}</span></span></label>
      <label className="flex gap-2 items-center text-sm"><input type="checkbox" checked={f.enabled} onChange={(e) => set('enabled', e.target.checked)} /> {t('ssoEnabled')}</label>
      <ErrorText error={error} />
      <div className="flex gap-2 justify-end">
        <button type="button" className={btn.secondary} onClick={onCancel}>{t('cancel')}</button>
        <button type="submit" className={btn.primary}>{t('save')}</button>
      </div>
    </form>
  );
}

interface ScimToken { id: string; name: string; createdAt: string; lastUsedAt: string | null; revokedAt: string | null }

/** SCIM: the IdP creates, updates and disables accounts; it authenticates with a token shown once. */
function Scim({ s }: { s: Screen }) {
  const { t, lang } = s;
  const [data, setData] = useState<{ tokens: ScimToken[]; baseUrl: string | null } | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    api.get<{ tokens: ScimToken[]; baseUrl: string | null }>('/api/v1/scim/tokens').then(setData, (e: Error) => setError(e));
  }, [reload]);
  const create = () => {
    setError(null);
    s.run(() => api.post<{ token: string }>('/api/v1/scim/tokens', { name: 'SCIM' })).then((r) => { s.notify({ title: t('scimTokenOnce'), value: r.token, note: t('scimTokenNote') }); setReload((x) => x + 1); }, (e: Error) => setError(e));
  };
  const revoke = (id: string) => s.run(() => api.del(`/api/v1/scim/tokens/${encodeURIComponent(id)}`)).then(() => setReload((x) => x + 1), (e: Error) => setError(e));
  if (!data) return null;
  const active = data.tokens.filter((x) => !x.revokedAt);
  return (
    <div className="px-5 py-4 border-t border-line-2 flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="font-semibold text-sm">SCIM 2.0</div>
          <div className="text-sm text-ink-2">{t('scimText')}</div>
          {data.baseUrl && <div className="font-mono text-[13px] mt-1">{data.baseUrl}</div>}
        </div>
        <button type="button" className={btn.secondary} onClick={create}>+ {t('scimNewToken')}</button>
      </div>
      {active.map((x) => (
        <div key={x.id} className="flex items-center justify-between text-sm gap-3">
          <span>{x.name} · <span className="text-ink-2">{x.lastUsedAt ? t('scimUsed', { when: ago(x.lastUsedAt, lang) }) : t('scimNeverUsed')}</span></span>
          <button type="button" className={btn.danger} onClick={() => revoke(x.id)}>{t('revoke')}</button>
        </div>
      ))}
      <ErrorText error={error} />
    </div>
  );
}
