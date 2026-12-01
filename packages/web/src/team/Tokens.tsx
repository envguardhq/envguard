/** Tokens for deploy and CLI (docs/design/screenshots/Tokens.png). A new token is shown once; creating one needs 2FA. */
import { useEffect, useState } from 'react';
import { Badge, Message, PageHeader, Loader } from '../ui.js';
import { Select } from '../Select.js';
import { ago, api, can, canAt, canIn } from './api.js';
import { useProject } from './useProject.js';
import { useCustomer } from './useCustomer.js';
import { ALL_CUSTOMERS, filterByCustomer, inProjects, projectOptions, projectRefs } from '../model.js';
import type { Screen } from './TeamApp.js';
import { EnvField, ErrorText, Field, Panel, Table, btn, input, td } from './ui.js';

interface TokenRow {
  id: string;
  type: 'deploy' | 'pat';
  name: string;
  scopes: string[];
  project: string | null;
  env: string | null;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdBy: string | null;
}
interface Project {
  slug: string;
  ref: string;
  latestVersion: string | null;
  customer: { slug: string; name: string } | null;
}
const SCOPE_HINT: Record<string, string> = {
  'manifest:read': 'scopeManifestRead',
  'env:report': 'scopeEnvReport',
  'vault:read': 'scopeVaultRead',
  'manifest:publish': 'scopeManifestPublish',
  'env:read': 'scopeEnvRead',
  'audit:read': 'scopeAuditRead',
};

export function Tokens({ s }: { s: Screen }) {
  const { t, lang, me } = s;
  const [rows, setRows] = useState<TokenRow[] | null>(null);
  const [projects, setProjects] = useState<Project[] | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [reload, setReload] = useState(0);
  // the menu's customer: tokens of its projects (and those for no single project)
  const [customer] = useCustomer();
  const ofCustomer = customer === ALL_CUSTOMERS ? null : projectRefs(filterByCustomer(projects ?? [], customer));
  const [showRevoked, setShowRevoked] = useState(false);
  const mine = (r: TokenRow) => !ofCustomer || !r.project || inProjects(ofCustomer, r.project);
  const revokedCount = rows?.filter((r) => r.revokedAt && mine(r)).length ?? 0;
  const shown = (type: TokenRow['type']) => (rows ?? []).filter((r) => r.type === type && mine(r) && (showRevoked || !r.revokedAt));

  useEffect(() => {
    api.get<{ tokens: TokenRow[] }>('/api/v1/tokens').then((r) => setRows(r.tokens), (e: Error) => setError(e));
    api.get<{ projects: Project[] }>('/api/v1/projects').then((r) => setProjects(r.projects), () => setProjects([]));
  }, [reload]);

  const revoke = (id: string) => {
    setError(null);
    return s.run(() => api.del(`/api/v1/tokens/${id}`)).then(() => setReload((x) => x + 1), (e: Error) => setError(e));
  };
  const left = (r: TokenRow) => {
    if (r.revokedAt) return <Badge tone="neutral">{t('revoked')}</Badge>;
    if (!r.expiresAt) return <Badge tone="changed">{t('validityNever')}</Badge>;
    const days = Math.ceil((new Date(r.expiresAt).getTime() - Date.now()) / 86_400_000);
    return <Badge tone={days <= 0 ? 'removed' : days < 14 ? 'removed' : days < 30 ? 'changed' : 'added'}>{days <= 0 ? t('expired') : t('inDays', { n: days })}</Badge>;
  };
  const table = (list: TokenRow[]) => (
    <Table head={[t('colName'), t('colProjectEnv'), t('colScopes'), t('colValidity'), t('colLastUsed'), '']}>
      {list.map((r) => (
        <tr key={r.id} className={r.revokedAt ? 'opacity-55' : ''}>
          <td className={`${td} wrap-anywhere`}>
            <div className="font-mono font-semibold">{r.name}</div>
            <div className="text-xs text-ink-2">{r.createdBy ?? t('actor_system')}</div>
          </td>
          <td className={`${td} wrap-anywhere`}>
            {`${r.project ?? t('allProjects')}${r.env ? ` / ${r.env}` : ''}`}
            {!r.project && r.scopes.includes('vault:read') && <div className="text-xs text-removed mt-1" data-testid="token-vault-all-projects">{t('tokenVaultAllProjects')}</div>}
          </td>
          <td className={td}>
            <div className="flex flex-col items-start gap-1">
              {r.scopes.map((x) => <code key={x} className="font-mono text-xs bg-neutral-bg rounded-md px-1.5 py-0.5 whitespace-nowrap">{x}</code>)}
            </div>
          </td>
          <td className={td}>{left(r)}</td>
          <td className={`${td} text-ink-2`}>{r.lastUsedAt ? ago(r.lastUsedAt, lang) : t('neverUsed')}</td>
          <td className={`${td} whitespace-nowrap`}>{!r.revokedAt && <button type="button" className={btn.danger} onClick={() => void revoke(r.id)}>{t('revoke')}</button>}</td>
        </tr>
      ))}
      {!list.length && <tr><td colSpan={6} className={`${td} text-ink-2`}>{t('noTokens')}</td></tr>}
    </Table>
  );

  if (error && !rows) return <Message title={t('errorTitle')} text={error.message} />;
  return (
    <>
      <PageHeader crumb={t('navTokens')} title={t('tokensTitle')}>
        {revokedCount > 0 && (
          <label className="flex items-center gap-2 text-sm min-h-11">
            <input type="checkbox" className="accent-accent w-4 h-4" checked={showRevoked} onChange={(e) => setShowRevoked(e.target.checked)} />
            {t('showRevoked', { n: revokedCount })}
          </label>
        )}
      </PageHeader>
      <div className="grid grid-cols-[minmax(0,1fr)_360px] max-[1100px]:grid-cols-1 gap-5 items-start">
        <div className="flex flex-col gap-5 min-w-0">
          <ErrorText error={rows && error} />
          <Panel title={t('deployTokens')} subtitle={t('deployTokensText')}>{rows ? table(shown('deploy')) : <Loader messages={[t('loading'), t('loadingStill')]} cycle={false} className="p-5" />}</Panel>
          <Panel title={t('personalTokens')} subtitle={t('personalTokensText')}>
            {/* personal tokens follow the global role only (SEC-01) – none gives them nothing */}
            {me.user.role === 'none' && <div className="px-5 pb-4 text-sm text-ink-2">{t('code_cli_role_none')}</div>}
            {rows ? table(shown('pat')) : null}
          </Panel>
        </div>
        <div className="flex flex-col gap-4">
          <NewToken s={s} projects={projects} reload={reload} onCreated={(token) => { s.notify({ title: t('tokenCreated'), value: token, note: t('tokenOnce') }); setReload((x) => x + 1); }} allowed={me.permissions} />
        </div>
      </div>
    </>
  );
}

/** Scopes whose routes check the token's environment (server: ENV_SCOPES in routes/manage.ts). */
const ENV_SCOPES = new Set(['env:report', 'env:read', 'vault:read']);

function NewToken({ s, projects, reload, onCreated, allowed }: { s: Screen; projects: Project[] | null; reload: number; onCreated: (token: string) => void; allowed: string[] }) {
  const { t } = s;
  const [type, setType] = useState<'deploy' | 'pat'>('deploy');
  const [name, setName] = useState('');
  // UX-16: the same remembered project as Diff, Vault and Inspector
  const [project, setProject, visible, grouped] = useProject(projects, (p) => p.latestVersion !== null);
  const [env, setEnv] = useState('prod');
  const [scopes, setScopes] = useState<string[]>(['manifest:read', 'env:report']);
  const [days, setDays] = useState<number | null>(90); // null = never expires
  const [error, setError] = useState<Error | null>(null);
  const [busy, setBusy] = useState(false);
  const proj = project ?? '';
  // QA-20: a grant (Enterprise) adds scopes for its project / environment – the same rule as the server (ENV_SCOPES)
  const globalManager = can(s.me, 'tokens:manage');
  const options = Object.keys(SCOPE_HINT).filter((x) => allowed.includes(x) || (!globalManager && type === 'deploy' && canAt(s.me, x, proj, ENV_SCOPES.has(x) ? env || null : null)));
  // the server's default name for the same body (manage.ts, POST /api/v1/tokens)
  const defaultName = [type, env, proj.split('/').pop()].filter(Boolean).join('-');
  // UX-11: the same known environments as the Vault form (snapshots ∪ vault ∪ tokens); a new token adds its own
  const [knownEnvs, setKnownEnvs] = useState<string[]>([]);
  useEffect(() => {
    if (!proj) return;
    api.get<{ envs: string[] }>(`/api/v1/projects/${encodeURIComponent(proj)}/environments`).then((r) => setKnownEnvs(r.envs), () => setKnownEnvs([]));
  }, [proj, reload]);
  return (
    <Panel title={t('newToken')}>
      <form
        className="px-5 pb-5 flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          s.run(() => api.post<{ token: string }>('/api/v1/tokens', { type, name: name || undefined, project: type === 'deploy' || proj ? proj : undefined, env: env || undefined, scopes, expiresDays: days }))
            .then((r) => onCreated(r.token), (err: Error) => setError(err))
            .finally(() => setBusy(false));
        }}
      >
        <div className="flex gap-0.5 bg-neutral-bg rounded-lg p-0.75 self-start">
          {(globalManager ? (['deploy', 'pat'] as const) : (['deploy'] as const)).map((x) => (
            <button key={x} type="button" aria-pressed={type === x} onClick={() => setType(x)} className={`border-0 rounded-md px-3 min-h-8 text-xs font-semibold cursor-pointer ${type === x ? 'bg-white shadow-sm' : 'bg-transparent text-ink-2'}`}>
              {x === 'deploy' ? t('typeDeploy') : t('typePat')}
            </button>
          ))}
        </div>
        <Field label={t('colName')}>
          <input className={`${input} font-mono`} value={name} onChange={(e) => setName(e.target.value)} placeholder={defaultName} />
        </Field>
        <div className="grid grid-cols-1 gap-3">
          <Field label={t('project')}>
            <Select label={t('project')} className={input} mono value={proj} onChange={setProject} options={projectOptions((visible ?? []).filter((p) => globalManager || canIn(s.me, 'tokens:manage', p.ref)), grouped, t('noCustomer'))} />
          </Field>
          <EnvField label={t('environment')} newHint={t('environmentNew')} value={env} onChange={setEnv} known={knownEnvs} none={t('environmentNone')} />
        </div>
        <fieldset className="border-0 p-0 m-0 flex flex-col gap-2">
          <legend className="text-sm font-semibold mb-2">{t('colScopes')}</legend>
          {options.map((x) => (
            <label key={x} className="flex items-start gap-2.5 text-sm">
              <input type="checkbox" className="w-4.5 h-4.5 mt-0.5 shrink-0 accent-accent" checked={scopes.includes(x)} onChange={(e) => setScopes((cur) => (e.target.checked ? [...cur, x] : cur.filter((y) => y !== x)))} />
              {/* the hint flows under the scope instead of squeezing into a narrow column (long SK texts) */}
              <span className="flex flex-wrap items-baseline gap-x-2">
                <code className="font-mono whitespace-nowrap">{x}</code>
                <span className="text-ink-2 text-[13px]">{t(SCOPE_HINT[x] as never)}</span>
              </span>
            </label>
          ))}
        </fieldset>
        <div className="flex flex-col gap-2">
          <span className="text-sm font-semibold">{t('colValidity')}</span>
          <div className="flex flex-wrap gap-2">
            {[30, 90, 180, null].map((d) => (
              <button key={d ?? 'never'} type="button" aria-pressed={days === d} onClick={() => setDays(d)} className={`min-h-10 px-3.5 rounded-full whitespace-nowrap text-sm font-medium cursor-pointer ${days === d ? 'border-2 border-accent bg-renamed-bg text-accent' : 'border border-line bg-white'}`}>
                {d === null ? t('validityNever') : t('daysN', { n: d })}
              </button>
            ))}
          </div>
          {days === null && <p role="alert" className="m-0 text-sm text-removed" data-testid="token-never-warn">{t('tokenNeverWarn')}</p>}
        </div>
        <ErrorText error={error} />
        <button type="submit" className={btn.primary} disabled={busy || !scopes.length}>{t('createToken2fa')}</button>
      </form>
    </Panel>
  );
}
