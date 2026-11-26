/**
 * Vault (docs/design/static/sk/Vault.html): paths per project, masked values, reveal with 2FA (hidden after 30 s),
 * copy without showing, where a value is used and whether each environment already has it, versions with rollback.
 */
import { useEffect, useMemo, useState } from 'react';
import { Badge, Message, PageHeader, Loader } from '../ui.js';
import { ago, api, can } from './api.js';
import type { AuditEvent } from './Audit.js';
import type { Screen } from './TeamApp.js';
import { ErrorText, Field, Panel, btn, input } from './ui.js';

interface VaultStatus {
  state: 'disabled' | 'locked' | 'ready';
  problem: string | null;
  provider: string;
  encryption: string;
  projects: { slug: string; enabled: boolean }[];
}
interface Item {
  env: string;
  path: string;
  version: number;
  fingerprint: string;
  createdAt: string;
  by: string | null;
  usedBy: string[];
  deployed: 'current' | 'stale' | 'unknown';
}
interface ProjectVault {
  enabled: boolean;
  items: Item[];
  unused: { path: string; usedBy: string[] }[];
}

export function Vault({ s }: { s: Screen }) {
  const { t, me, go, lang } = s;
  const [status, setStatus] = useState<VaultStatus | null>(null);
  const [project, setProject] = useState<string | null>(null);
  const [data, setData] = useState<ProjectVault | null>(null);
  const [selected, setSelected] = useState<{ path: string; env: string } | null>(null);
  const [adding, setAdding] = useState<{ path: string; env: string } | null>(null);
  const [q, setQ] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    api.get<VaultStatus>('/api/v1/vault').then((st) => {
      setStatus(st);
      setProject((p) => p ?? st.projects[0]?.slug ?? null);
    }, (e: Error) => setError(e.message));
  }, [reload]);
  useEffect(() => {
    if (!project || status?.state !== 'ready') return;
    api.get<ProjectVault>(`/api/v1/projects/${encodeURIComponent(project)}/vault`).then(setData, (e: Error) => setError(e.message));
  }, [project, status, reload]);

  const paths = useMemo(() => {
    const map = new Map<string, Item[]>();
    for (const it of data?.items ?? []) map.set(it.path, [...(map.get(it.path) ?? []), it]);
    return [...map.entries()].filter(([p]) => !q || p.toLowerCase().includes(q.toLowerCase()));
  }, [data, q]);
  const current = selected ? data?.items.find((i) => i.path === selected.path && i.env === selected.env) : undefined;
  useEffect(() => {
    if (!selected && paths[0]) setSelected({ path: paths[0][0], env: paths[0][1][0]?.env ?? 'prod' });
  }, [paths, selected]);

  if (error) return <Message title={t('errorTitle')} text={error} />;
  if (!status) return <Loader messages={[t('loading'), t('loadingStill')]} cycle={false} />;
  const header = <PageHeader crumb={`${project ?? ''} / Vault`} title={t('vaultTitle')} />;
  if (status.state === 'disabled') {
    return (
      <>
        {header}
        <Message
          title={t('vaultDisabled')}
          text={t('vaultDisabledText')}
          action={can(me, 'system:manage') ? <button type="button" className={btn.primary} onClick={() => go('/vault/setup')}>{t('vaultEnable')}</button> : undefined}
        />
      </>
    );
  }
  if (status.state === 'locked') return <>{header}<Message title={t('vaultLocked')} text={`${status.problem ?? ''} ${t('vaultLockedText')}`} /></>;
  const enabled = status.projects.find((p) => p.slug === project)?.enabled;

  return (
    <>
      <PageHeader crumb={`${project ?? ''} / Vault`} title={t('vaultTitle')}>
        <div className="flex flex-wrap items-end gap-3">
          {status.projects.length > 1 && (
            <select aria-label={t('project')} className={`${input} w-auto font-mono`} value={project ?? ''} onChange={(e) => { setProject(e.target.value); setSelected(null); }}>
              {status.projects.map((p) => <option key={p.slug}>{p.slug}</option>)}
            </select>
          )}
          {enabled && can(me, 'vault:write') && <button type="button" className={btn.primary} onClick={() => setAdding({ path: '', env: 'prod' })}>+ {t('vaultAdd')}</button>}
        </div>
      </PageHeader>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-1 bg-renamed-bg rounded-[12px] px-4 py-3 text-[13px] text-renamed">
        <span>🔒 <strong>{t('vaultEncrypted')}:</strong> {status.encryption}</span>
        <span>{t('vaultRootKey')}: {status.provider}</span>
        <span className="ml-auto">{t('vaultOnlySync')}</span>
      </div>
      {!enabled ? (
        <Message
          title={t('vaultProjectOff')}
          text={t('vaultProjectOffText')}
          action={can(me, 'system:manage') ? <button type="button" className={btn.primary} onClick={() => s.run(() => api.post(`/api/v1/projects/${encodeURIComponent(project ?? '')}/vault/enable`)).then(() => setReload((x) => x + 1), (e: Error) => setError(e.message))}>{t('vaultProjectEnable')}</button> : undefined}
        />
      ) : (
        <>
          {adding && <AddValue s={s} project={project ?? ''} initial={adding} onDone={(sel) => { setAdding(null); setSelected(sel); setReload((x) => x + 1); }} onCancel={() => setAdding(null)} />}
          <div className="grid grid-cols-[minmax(260px,400px)_1fr] max-[1000px]:grid-cols-1 gap-5 items-start">
            <Panel>
              <div className="p-4"><input className={input} type="search" placeholder={t('vaultSearch')} value={q} onChange={(e) => setQ(e.target.value)} aria-label={t('vaultSearch')} /></div>
              {paths.map(([path, items]) => (
                <button
                  key={path}
                  type="button"
                  onClick={() => setSelected({ path, env: items[0]?.env ?? 'prod' })}
                  className={`w-full text-left flex items-center gap-3 px-4 py-3.5 border-0 border-t border-line-2 cursor-pointer ${selected?.path === path ? 'bg-[#F5F5FF] shadow-[inset_3px_0_0_#4F46E5]' : 'bg-white'}`}
                >
                  <span className="w-8 h-8 rounded-lg bg-secret-bg text-secret flex items-center justify-center" aria-hidden="true">🔑</span>
                  <span className="flex flex-col">
                    <span className="font-mono text-sm font-semibold">{path}</span>
                    <span className="text-xs text-ink-2">{items.map((i) => i.env).join(', ')} · {ago(items[0]?.createdAt, lang)}</span>
                  </span>
                </button>
              ))}
              {data?.unused.map((u) => (
                <button key={u.path} type="button" onClick={() => setAdding({ path: u.path, env: 'prod' })} className="w-full text-left flex items-center gap-3 px-4 py-3.5 border-0 border-t border-line-2 bg-white cursor-pointer">
                  <span className="w-8 h-8 rounded-lg bg-changed-bg text-changed flex items-center justify-center" aria-hidden="true">!</span>
                  <span className="flex flex-col">
                    <span className="font-mono text-sm font-semibold">{u.path}</span>
                    <span className="text-xs text-changed">{t('vaultMissingFor', { keys: u.usedBy.join(', ') })}</span>
                  </span>
                </button>
              ))}
              {!paths.length && !data?.unused.length && <p className="m-0 px-4 pb-4 text-sm text-ink-2">{t('vaultEmpty')}</p>}
            </Panel>
            {current && selected && data ? (
              <Detail key={`${current.path}@${current.env}@${current.version}`} s={s} project={project ?? ''} item={current} envs={data.items.filter((i) => i.path === current.path)} onEnv={(env) => setSelected({ path: current.path, env })} onChanged={() => setReload((x) => x + 1)} onEdit={() => setAdding({ path: current.path, env: current.env })} />
            ) : (
              <span />
            )}
          </div>
        </>
      )}
    </>
  );
}

function Detail({ s, project, item, envs, onEnv, onChanged, onEdit }: { s: Screen; project: string; item: Item; envs: Item[]; onEnv: (env: string) => void; onChanged: () => void; onEdit: () => void }) {
  const { t, lang, me } = s;
  const [shown, setShown] = useState<{ value: string; left: number } | null>(null);
  const [versions, setVersions] = useState<{ version: number; createdAt: string; by: string | null; fingerprint: string }[]>([]);
  const [access, setAccess] = useState<AuditEvent[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const base = `/api/v1/projects/${encodeURIComponent(project)}/vault`;

  useEffect(() => {
    api.get<{ versions: typeof versions }>(`${base}/versions?env=${encodeURIComponent(item.env)}&path=${encodeURIComponent(item.path)}`).then((r) => setVersions(r.versions), () => {});
    if (can(me, 'audit:read')) {
      api.get<{ events: AuditEvent[] }>(`/api/v1/audit?project=${encodeURIComponent(project)}&limit=500`).then((r) => setAccess(r.events.filter((e) => e.key === item.path && e.action.startsWith('vault.')).slice(0, 6)), () => {});
    }
  }, [base, item, project, me]);
  useEffect(() => {
    if (!shown) return;
    if (shown.left <= 0) return setShown(null);
    const id = setTimeout(() => setShown((x) => (x ? { ...x, left: x.left - 1 } : x)), 1000);
    return () => clearTimeout(id);
  }, [shown]);

  const reveal = () => s.run(() => api.post<{ value: string }>(`${base}/reveal`, { env: item.env, path: item.path }));
  const show = () => reveal().then((r) => setShown({ value: r.value, left: 30 }), (e: Error) => setError(e.message));
  const copy = () => reveal().then((r) => navigator.clipboard?.writeText(r.value)).then(() => setCopied(true), (e: Error) => setError(e.message));
  const rollback = (version: number) => s.run(() => api.post(`${base}/rollback`, { env: item.env, path: item.path, version })).then(onChanged, (e: Error) => setError(e.message));
  const canReveal = can(me, 'vault:reveal');

  return (
    <div className="flex flex-col gap-5">
      <Panel
        title={<span className="font-mono">{item.path}</span>}
        subtitle={item.usedBy.length ? t('vaultUsedByVars', { keys: item.usedBy.join(', ') }) : t('vaultNotInManifest')}
        actions={
          <div className="flex gap-0.5 bg-[#F2F4F7] rounded-lg p-[3px]">
            {envs.map((e) => (
              <button key={e.env} type="button" aria-pressed={e.env === item.env} onClick={() => onEnv(e.env)} className={`border-0 rounded-md px-3 min-h-8 text-sm font-semibold cursor-pointer ${e.env === item.env ? 'bg-white shadow-sm' : 'bg-transparent text-ink-2'}`}>{e.env}</button>
            ))}
          </div>
        }
      >
        <div className="px-5 pb-5 flex flex-col gap-3">
          <div className="bg-navy rounded-[12px] p-4 flex flex-wrap items-center justify-between gap-3">
            <code className="font-mono text-[15px] text-white break-all" data-testid="vault-value">{shown ? shown.value : `•••••••••••••••• · ${item.fingerprint}`}</code>
            <div className="flex gap-2">
              {canReveal && (
                <button type="button" className="border border-navy-line bg-navy-2 text-white rounded-[10px] px-4 min-h-10 text-sm font-semibold cursor-pointer" onClick={() => (shown ? setShown(null) : void show())}>
                  {shown ? t('vaultHide', { n: shown.left }) : t('vaultReveal')}
                </button>
              )}
              {canReveal && <button type="button" className="border border-navy-line bg-navy-2 text-white rounded-[10px] px-4 min-h-10 text-sm font-semibold cursor-pointer" onClick={() => void copy()}>{copied ? t('copied') : t('copyValue')}</button>}
              {can(me, 'vault:write') && <button type="button" className="border border-navy-line bg-navy-2 text-white rounded-[10px] px-4 min-h-10 text-sm font-semibold cursor-pointer" onClick={onEdit}>{t('vaultNewVersion')}</button>}
            </div>
          </div>
          <p className="m-0 text-xs text-ink-2">{t('vaultRevealNote')}</p>
          <ErrorText>{error}</ErrorText>
          <div className="grid grid-cols-2 max-[800px]:grid-cols-1 gap-6">
            <div className="flex flex-col gap-2">
              <span className="text-xs font-semibold uppercase tracking-[0.06em] text-ink-2">{t('vaultUsedIn')}</span>
              {envs.map((e) => (
                <div key={e.env} className="flex items-center gap-2 text-sm">
                  <code className="font-mono font-semibold">{e.usedBy[0] ?? e.path}</code>
                  <span className="text-ink-2">{e.env}</span>
                  {e.deployed === 'current' ? <Badge tone="added">{t('vaultSynced', { v: e.version })}</Badge> : e.deployed === 'stale' ? <Badge tone="changed">{t('vaultStale')}</Badge> : <Badge tone="neutral">{t('vaultUnknown')}</Badge>}
                </div>
              ))}
              {envs.some((e) => e.deployed === 'stale') && <code className="font-mono text-[13px] bg-renamed-bg text-renamed rounded-lg px-3 py-2 self-start">envguard sync --profile {envs.find((e) => e.deployed === 'stale')?.env}</code>}
            </div>
            <div className="flex flex-col gap-2">
              <span className="text-xs font-semibold uppercase tracking-[0.06em] text-ink-2">{t('vaultVersions')}</span>
              {versions.map((v, i) => (
                <div key={v.version} className="flex items-center gap-2 text-sm">
                  <Badge tone={i === 0 ? 'renamed' : 'neutral'}>v{v.version}</Badge>
                  <span className="flex-1">{i === 0 ? t('vaultCurrent') : ''} {v.by ?? ''}</span>
                  <span className="text-ink-2 text-xs">{ago(v.createdAt, lang)}</span>
                  {i > 0 && can(me, 'vault:write') && <button type="button" className={btn.link} onClick={() => void rollback(v.version)}>{t('vaultRestore')}</button>}
                </div>
              ))}
            </div>
          </div>
        </div>
      </Panel>
      {access.length > 0 && (
        <Panel title={t('vaultAccess')}>
          <ul className="m-0 px-5 pb-5 list-none flex flex-col gap-3 text-sm">
            {access.map((e) => (
              <li key={e.id} className="flex gap-2.5">
                <span className={`w-2 h-2 rounded-full mt-1.5 ${e.action === 'vault.reveal' ? 'bg-[#F79009]' : e.action === 'vault.read' ? 'bg-[#12B76A]' : 'bg-accent-2'}`} aria-hidden="true" />
                <span>
                  <strong>{e.actorLabel ?? '—'}</strong> {t(`action_${e.action}` as never)} {e.env ? `(${e.env})` : ''}
                  <br />
                  <span className="text-xs text-ink-2">{ago(e.occurredAt, lang)}</span>
                </span>
              </li>
            ))}
          </ul>
        </Panel>
      )}
    </div>
  );
}

function AddValue({ s, project, initial, onDone, onCancel }: { s: Screen; project: string; initial: { path: string; env: string }; onDone: (sel: { path: string; env: string }) => void; onCancel: () => void }) {
  const { t } = s;
  const [path, setPath] = useState(initial.path);
  const [env, setEnv] = useState(initial.env);
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  return (
    <Panel title={initial.path ? t('vaultNewVersionOf', { path: initial.path }) : t('vaultAdd')} subtitle={t('vaultWriteOnly')}>
      <form
        className="px-5 pb-5 grid grid-cols-[2fr_1fr] max-[800px]:grid-cols-1 gap-3"
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          s.run(() => api.call('PUT', `/api/v1/projects/${encodeURIComponent(project)}/vault/value`, { env, path, value })).then(() => {
            setValue('');
            onDone({ path, env });
          }, (err: Error) => setError(err.message));
        }}
      >
        <Field label={t('vaultPath')}><input className={`${input} font-mono`} required value={path} onChange={(e) => setPath(e.target.value)} placeholder="payments/gateway" readOnly={!!initial.path} /></Field>
        <Field label={t('environment')}><input className={`${input} font-mono`} required value={env} onChange={(e) => setEnv(e.target.value)} /></Field>
        <div className="col-span-full">
          <Field label={t('vaultValue')}>
            <textarea className={`${input} font-mono min-h-20 py-2.5`} required value={value} onChange={(e) => setValue(e.target.value)} spellCheck={false} data-testid="vault-input" />
          </Field>
        </div>
        <div className="col-span-full flex justify-between items-center gap-3">
          <ErrorText>{error}</ErrorText>
          <div className="flex gap-2 ml-auto">
            <button type="button" className={btn.secondary} onClick={onCancel}>{t('cancel')}</button>
            <button type="submit" className={btn.primary}>{t('vaultSave')}</button>
          </div>
        </div>
      </form>
    </Panel>
  );
}
