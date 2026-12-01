/**
 * Vault (docs/design/screenshots/Vault.png): paths per project, masked values, reveal with 2FA (hidden after 30 s),
 * copy without showing, where a value is used and whether each environment already has it, versions with rollback.
 */
import { Fragment, useEffect, useMemo, useState } from 'react';
import { projectOptions } from '../model.js';
import { Badge, Message, PageHeader, Loader } from '../ui.js';
import { Select } from '../Select.js';
import { useProject } from './useProject.js';
import { ApiFailure, ago, api, can, canAt, canIn } from './api.js';
import { actionLabel, type AuditEvent } from './Audit.js';
import type { Screen, T } from './TeamApp.js';
import { reasonText, type Lang } from '../i18n.js';
import { AskAdmin, EnvField, ErrorText, Field, NoProjects, Panel, btn, input } from './ui.js';

interface VaultStatus {
  state: 'disabled' | 'locked' | 'ready';
  problem: string | null;
  /** null without system:manage (round 6) */
  provider: string | null;
  encryption: string;
  backupMethod: 'bundle' | 'shamir' | 'kms' | null;
  /** backup C: null without system:manage */
  emergencyBundle: boolean | null;
  /** why a KMS vault is locked (for everyone; the text in `problem` is admin-only) */
  lockReason: keyof typeof KMS_LOCK | null;
  projects: { slug: string; ref: string; enabled: boolean; customer: string | null }[];
}
/** The advice for each reason a KMS vault is locked – "unlocks when the KMS is back" fits only an unreachable KMS. */
const KMS_LOCK = {
  kms_unavailable: 'vaultLockedKms',
  kms_key_mismatch: 'vaultLockedKmsKey',
  kms_provider_mismatch: 'vaultLockedKmsProvider',
  kms_misconfigured: 'vaultLockedKmsMisconfigured',
  kms_not_configured: 'vaultLockedKmsNotConfigured',
} as const;
interface Item {
  env: string;
  path: string;
  version: number;
  /** null without vault:reveal (SEC-06) */
  fingerprint: string | null;
  createdAt: string;
  by: string | null;
  usedBy: string[];
  deployed: 'current' | 'stale' | 'unknown';
}
/** 422 from write/rollback: the newest manifest rejects the value (QA-05). variables[i] ↔ reasons[i] (English) ↔ problems[i] ({ code, params }, QA-08); never the value. */
interface Invalid {
  variables: string[];
  reasons: string[];
  problems: unknown[];
  manifestVersion: string;
}
const invalidOf = (e: Error): Invalid | null =>
  e instanceof ApiFailure && e.status === 422 && e.data.code === 'vault_value_invalid'
    ? { variables: (e.data.variables as string[] | undefined) ?? [], reasons: (e.data.reasons as string[] | undefined) ?? [], problems: (e.data.problems as unknown[] | undefined) ?? [], manifestVersion: String(e.data.manifestVersion ?? '') }
    : null;

/** Warn, allow saving: lists what the manifest rejects; "… anyway" resends with force: true. */
function InvalidWarning({ t, lang, invalid, anyway, onAnyway, onCancel }: { t: T; lang: Lang; invalid: Invalid; anyway: string; onAnyway: () => void; onCancel: () => void }) {
  return (
    <div role="alert" className="flex flex-col gap-2 bg-changed-bg border border-[#FEDF89] rounded-[10px] p-3 text-sm text-changed">
      <strong>{t('vaultInvalid', { version: invalid.manifestVersion })}</strong>
      <ul className="m-0 pl-5 flex flex-col gap-1">
        {invalid.variables.map((v, i) => (
          <li key={v}>
            <code className="font-mono font-semibold">{v}</code>: {reasonText(lang, invalid.problems[i]) ?? invalid.reasons[i] ?? ''}
          </li>
        ))}
      </ul>
      <div className="flex justify-end gap-2">
        <button type="button" className={btn.secondary} onClick={onCancel}>{t('cancel')}</button>
        <button type="button" className={btn.secondary} onClick={onAnyway}>{anyway}</button>
      </div>
    </div>
  );
}

interface ProjectVault {
  enabled: boolean;
  items: Item[];
  unused: { path: string; usedBy: string[] }[];
}

export function Vault({ s }: { s: Screen }) {
  const { t, me, go, lang } = s;
  const [status, setStatus] = useState<VaultStatus | null>(null);
  const [data, setData] = useState<ProjectVault | null>(null);
  const [selected, setSelected] = useState<{ path: string; env: string } | null>(null);
  const [adding, setAdding] = useState<{ path: string; env: string } | null>(null);
  /** Enterprise four-eyes: a write to a protected environment waits for a second person (HTTP 202). */
  const [pending, setPending] = useState(false);
  const [q, setQ] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [enableError, setEnableError] = useState<Error | null>(null);
  const [knownEnvs, setKnownEnvs] = useState<string[]>([]);
  const [reload, setReload] = useState(0);
  // an Enterprise grant may cover only some projects – the others would only answer 403
  const readable = useMemo(() => status?.projects.filter((p) => canIn(me, 'vault:read', p.ref)) ?? null, [status, me]);
  const [project, setProject, visible, grouped] = useProject(readable, (p) => p.enabled, () => {
    setSelected(null);
    setData(null);
    setEnableError(null);
  });

  useEffect(() => {
    api.get<VaultStatus>('/api/v1/vault').then(setStatus, (e: Error) => setError(e.message));
  }, [reload]);
  useEffect(() => {
    if (!project || status?.state !== 'ready') return;
    api.get<ProjectVault>(`/api/v1/projects/${encodeURIComponent(project)}/vault`).then(setData, (e: Error) => setError(e.message));
    // UX-11: the same known environments as the Tokens form (snapshots ∪ vault ∪ tokens)
    api.get<{ envs: string[] }>(`/api/v1/projects/${encodeURIComponent(project)}/environments`).then((r) => setKnownEnvs(r.envs), () => setKnownEnvs([]));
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
          action={can(me, 'system:manage') ? <button type="button" className={btn.primary} onClick={() => go('/vault/setup')}>{t('vaultEnable')}</button> : <AskAdmin s={s} who="admin" />}
        />
      </>
    );
  }
  if (status.state === 'locked') return <>{header}<Message title={t('vaultLocked')} text={[status.problem, ...(status.backupMethod === 'kms' ? [status.lockReason ? t(KMS_LOCK[status.lockReason]) : '', status.emergencyBundle ? t('vaultLockedKmsBundle') : ''] : [t('vaultLockedText')])].filter(Boolean).join(' ')} /></>;
  if (visible && !visible.length) return <>{header}<NoProjects t={t} any={!!readable?.length} /></>;
  const enabled = status.projects.find((p) => p.ref === project)?.enabled;

  return (
    <>
      <PageHeader crumb={`${project ?? ''} / Vault`} title={t('vaultTitle')}>
        <div className="flex flex-wrap items-end gap-3">
          {visible && visible.length > 1 && (
            <label className="flex flex-col gap-1.5 text-xs font-semibold text-ink-2">
              {t('project')}
              <Select label={t('project')} mono className="min-w-40 min-h-11 px-3.5 rounded-[10px] bg-white text-[15px] font-semibold text-ink border border-[#D0D5DD]" value={project ?? ''} onChange={(x) => { setProject(x); setSelected(null); setEnableError(null); }} options={projectOptions(visible, grouped, t('noCustomer'))} />
            </label>
          )}
          {enabled && canIn(me, 'vault:write', project ?? '') && <button type="button" className={btn.primary} onClick={() => setAdding({ path: '', env: 'prod' })}>+ {t('vaultAdd')}</button>}
        </div>
      </PageHeader>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-1 bg-renamed-bg rounded-xl px-4 py-3 text-[13px] text-renamed">
        <span>🔒 <strong>{t('vaultEncrypted')}:</strong> {status.encryption}</span>
        {status.provider && <span>{t('vaultRootKey')}: {status.provider}</span>}
        <span className="ml-auto">{t('vaultOnlySync')}</span>
      </div>
      {enabled && !canIn(me, 'vault:write', project ?? '') && <div className="mt-3"><AskAdmin s={s} who="maintainer" text="vaultReadOnly" /></div>}
      {!enabled ? (
        <Message
          title={t('vaultProjectOff')}
          text={t('vaultProjectOffText')}
          action={
            can(me, 'system:manage') ? (
              <>
                <button type="button" className={btn.primary} onClick={() => { setEnableError(null); s.run(() => api.post(`/api/v1/projects/${encodeURIComponent(project ?? '')}/vault/enable`)).then(() => setReload((x) => x + 1), (e: Error) => setEnableError(e)); }}>{t('vaultProjectEnable')}</button>
                <ErrorText error={enableError} />
              </>
            ) : (
              <AskAdmin s={s} who="admin" />
            )
          }
        />
      ) : (
        <>
          {pending && (
            <div role="status" className="mb-5 rounded-xl border border-[#FEC84B] bg-changed-bg px-4 py-3 text-sm flex flex-wrap items-center gap-3 justify-between">
              <span>{t('vaultPendingApproval')}</span>
              <a className={`${btn.link} no-underline`} href="/approvals" onClick={(e) => { e.preventDefault(); go('/approvals'); }}>{t('navApprovals')} →</a>
            </div>
          )}
          {adding && <AddValue s={s} project={project ?? ''} initial={adding} knownEnvs={knownEnvs} onDone={(sel, wait) => { setAdding(null); setSelected(sel); setPending(wait); setReload((x) => x + 1); }} onCancel={() => setAdding(null)} />}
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
              <Detail key={`${current.path}@${current.env}@${current.version}`} s={s} project={project ?? ''} item={current} envs={data.items.filter((i) => i.path === current.path)} onEnv={(env) => setSelected({ path: current.path, env })} onChanged={(wait) => { setPending(wait); setReload((x) => x + 1); }} onEdit={() => setAdding({ path: current.path, env: current.env })} />
            ) : (
              <span />
            )}
          </div>
        </>
      )}
    </>
  );
}

function Detail({ s, project, item, envs, onEnv, onChanged, onEdit }: { s: Screen; project: string; item: Item; envs: Item[]; onEnv: (env: string) => void; onChanged: (pendingApproval: boolean) => void; onEdit: () => void }) {
  const { t, lang, me } = s;
  const [shown, setShown] = useState<{ value: string; left: number } | null>(null);
  const [versions, setVersions] = useState<{ version: number; createdAt: string; by: string | null; fingerprint: string | null }[]>([]);
  const [access, setAccess] = useState<AuditEvent[]>([]);
  const [error, setError] = useState<Error | null>(null);
  const [copied, setCopied] = useState(false);
  const [restoring, setRestoring] = useState<number | null>(null); // version waiting for confirmation
  const [invalid, setInvalid] = useState<Invalid | null>(null);
  const [revealed, setRevealed] = useState(0); // a reveal is audited → reload "Who accessed it"
  const base = `/api/v1/projects/${encodeURIComponent(project)}/vault`;

  // `item` is a new object after every parent reload (write, restore), so both lists refresh then too
  useEffect(() => {
    api.get<{ versions: typeof versions }>(`${base}/versions?env=${encodeURIComponent(item.env)}&path=${encodeURIComponent(item.path)}`).then((r) => setVersions(r.versions), () => {});
  }, [base, item]);
  useEffect(() => {
    if (!can(me, 'audit:read')) return;
    api.get<{ events: AuditEvent[] }>(`/api/v1/audit?project=${encodeURIComponent(project)}&limit=500`).then((r) => setAccess(r.events.filter((e) => e.key === item.path && e.action.startsWith('vault.')).slice(0, 6)), () => {});
  }, [item, project, me, revealed]);
  useEffect(() => {
    if (!shown) return;
    if (shown.left <= 0) return setShown(null);
    const id = setTimeout(() => setShown((x) => (x ? { ...x, left: x.left - 1 } : x)), 1000);
    return () => clearTimeout(id);
  }, [shown]);

  const reveal = () => {
    setError(null);
    return s.run(() => api.post<{ value: string }>(`${base}/reveal`, { env: item.env, path: item.path })).then((r) => {
      setRevealed((x) => x + 1);
      return r;
    });
  };
  const show = () => reveal().then((r) => setShown({ value: r.value, left: 30 }), (e: Error) => setError(e));
  const copy = () => reveal().then((r) => navigator.clipboard?.writeText(r.value)).then(() => setCopied(true), (e: Error) => setError(e));
  const rollback = (version: number, force = false) => {
    setError(null);
    setInvalid(null);
    // s.run: the server requires a fresh 2FA confirmation for a rollback (as for Show)
    return s.run(() => api.post<{ pending?: boolean }>(`${base}/rollback`, { env: item.env, path: item.path, version, ...(force ? { force: true } : {}) })).then((r) => {
      setRestoring(null);
      onChanged(Boolean(r?.pending));
    }, (e: Error) => {
      const bad = invalidOf(e);
      if (bad) setInvalid(bad);
      else setError(e);
    });
  };
  const closeRestore = () => {
    setRestoring(null);
    setInvalid(null);
  };
  const canReveal = canIn(me, 'vault:reveal', project, item.env);

  return (
    <div className="flex flex-col gap-5">
      <Panel
        title={<span className="font-mono">{item.path}</span>}
        subtitle={item.usedBy.length ? t('vaultUsedByVars', { keys: item.usedBy.join(', ') }) : t('vaultNotInManifest')}
        actions={
          <div className="flex gap-0.5 bg-neutral-bg rounded-lg p-0.75">
            {envs.map((e) => (
              <button key={e.env} type="button" aria-pressed={e.env === item.env} onClick={() => onEnv(e.env)} className={`border-0 rounded-md px-3 min-h-8 text-sm font-semibold cursor-pointer ${e.env === item.env ? 'bg-white shadow-sm' : 'bg-transparent text-ink-2'}`}>{e.env}</button>
            ))}
          </div>
        }
      >
        <div className="px-5 pb-5 flex flex-col gap-3">
          <div className="bg-navy rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
            <code className="font-mono text-[15px] text-white break-all" data-testid="vault-value">{shown ? shown.value : `••••••••••••••••${item.fingerprint ? ` · ${item.fingerprint}` : ''}`}</code>
            <div className="flex gap-2">
              {canReveal && (
                <button type="button" className="border border-navy-line bg-navy-2 text-white rounded-[10px] px-4 min-h-10 text-sm font-semibold cursor-pointer" onClick={() => (shown ? setShown(null) : void show())}>
                  {shown ? t('vaultHide', { n: shown.left }) : t('vaultReveal')}
                </button>
              )}
              {canReveal && <button type="button" className="border border-navy-line bg-navy-2 text-white rounded-[10px] px-4 min-h-10 text-sm font-semibold cursor-pointer" onClick={() => void copy()}>{copied ? t('copied') : t('copyValue')}</button>}
              {canIn(me, 'vault:write', project, item.env) && <button type="button" className="border border-navy-line bg-navy-2 text-white rounded-[10px] px-4 min-h-10 text-sm font-semibold cursor-pointer" onClick={onEdit}>{t('vaultNewVersion')}</button>}
            </div>
          </div>
          <p className="m-0 text-xs text-ink-2">{t('vaultRevealNote')}</p>
          <ErrorText error={error} />
          <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] max-[800px]:grid-cols-1 gap-6">
            <div className="flex flex-col gap-2">
              <span className="text-xs font-semibold uppercase tracking-[0.06em] text-ink-2">{t('vaultUsedIn')}</span>
              {/* no variable uses the path: the server reports every env as 'unknown' – that is not "no snapshot yet" */}
              {!item.usedBy.length && <span className="text-sm text-ink-2">{t('vaultNotInManifest')}</span>}
              {item.usedBy.length > 0 && envs.map((e) => (
                <div key={e.env} className="flex flex-wrap items-center gap-2 text-sm">
                  <code className="font-mono font-semibold">{e.usedBy.join(', ')}</code>
                  <span className="text-ink-2">{e.env}</span>
                  {e.deployed === 'current' ? <Badge tone="added">{t('vaultSynced', { v: e.version })}</Badge> : e.deployed === 'stale' ? <Badge tone="changed">{t('vaultStale')}</Badge> : <Badge tone="neutral">{t('vaultUnknown')}</Badge>}
                </div>
              ))}
              {envs.some((e) => e.deployed === 'stale') && <code className="font-mono text-[13px] bg-renamed-bg text-renamed rounded-lg px-3 py-2 self-start">envguard sync --profile {envs.find((e) => e.deployed === 'stale')?.env}</code>}
            </div>
            <div className="flex flex-col gap-2">
              <span className="text-xs font-semibold uppercase tracking-[0.06em] text-ink-2">{t('vaultVersions')}</span>
              <div className="grid grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-x-3 gap-y-2 text-sm">
                {versions.map((v, i) => (
                  <Fragment key={v.version}>
                    <Badge tone={i === 0 ? 'renamed' : 'neutral'}>v{v.version}</Badge>
                    <span className="truncate" title={v.by ?? undefined}>{[i === 0 ? t('vaultCurrent') : '', v.by ?? ''].filter(Boolean).join(' · ')}</span>
                    <span className="text-ink-2 text-xs whitespace-nowrap">{ago(v.createdAt, lang)}</span>
                    {i > 0 && canIn(me, 'vault:write', project, item.env) ? <button type="button" className={`${btn.link} whitespace-nowrap`} onClick={() => setRestoring(v.version)}>{t('vaultRestore')}</button> : <span />}
                  </Fragment>
                ))}
              </div>
              {restoring !== null && invalid && <InvalidWarning t={t} lang={lang} invalid={invalid} anyway={t('vaultRestoreAnyway')} onAnyway={() => void rollback(restoring, true)} onCancel={closeRestore} />}
              {restoring !== null && !invalid && (
                <div role="group" aria-label={t('vaultRestore')} className="flex flex-col gap-2.5 bg-changed-bg border border-[#FEDF89] rounded-[10px] p-3 text-sm text-changed">
                  <span>{t('vaultRestoreConfirm', { v: restoring, env: item.env })}</span>
                  <div className="flex justify-end gap-2">
                    {/* focus lands on the safe choice */}
                    <button type="button" className={btn.secondary} autoFocus onClick={closeRestore}>{t('cancel')}</button>
                    <button type="button" className={btn.secondary} onClick={() => void rollback(restoring)}>{t('vaultRestore')} v{restoring}</button>
                  </div>
                </div>
              )}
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
                  <strong>{e.actorLabel ?? '—'}</strong> {actionLabel(e.action, t)} {e.env ? `(${e.env})` : ''}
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

function AddValue({ s, project, initial, knownEnvs, onDone, onCancel }: { s: Screen; project: string; initial: { path: string; env: string }; knownEnvs: string[]; onDone: (sel: { path: string; env: string }, pendingApproval: boolean) => void; onCancel: () => void }) {
  const { t } = s;
  const [path, setPath] = useState(initial.path);
  const [env, setEnv] = useState(initial.env);
  const [value, setValue] = useState('');
  const [visible, setVisible] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [invalid, setInvalid] = useState<Invalid | null>(null);
  const save = (force: boolean) => {
    setError(null);
    setInvalid(null);
    // s.run: the server requires a fresh 2FA confirmation for a write (as for Show)
    s.run(() => api.call<{ pending?: boolean }>('PUT', `/api/v1/projects/${encodeURIComponent(project)}/vault/value`, { env, path, value, ...(force ? { force: true } : {}) })).then((r) => {
      setValue('');
      onDone({ path, env }, Boolean(r?.pending));
    }, (err: Error) => {
      const bad = invalidOf(err);
      if (bad) setInvalid(bad);
      else setError(err);
    });
  };
  return (
    <Panel title={initial.path ? t('vaultNewVersionIn', { path: initial.path, project, env: env || '…' }) : t('vaultAddTo', { project, env: env || '…' })} subtitle={t('vaultWriteOnly')}>
      <form
        className="px-5 pb-5 grid grid-cols-[2fr_1fr] max-[800px]:grid-cols-1 gap-3"
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          save(false);
        }}
      >
        <Field label={t('vaultPath')}><input className={`${input} font-mono`} required value={path} onChange={(e) => { setPath(e.target.value); setInvalid(null); }} placeholder="payments/gateway" readOnly={!!initial.path} /></Field>
        <EnvField label={t('environment')} newHint={t('environmentNew')} value={env} onChange={(v) => { setEnv(v); setInvalid(null); }} known={knownEnvs} />
        <div className="col-span-full flex flex-col gap-1.5">
          {/* a textarea keeps multi-line values (PEM keys) intact; the dots come from CSS, the value stays as typed */}
          <Field label={t('vaultValue')}>
            <textarea className={`${input} font-mono min-h-20 py-2.5 ${visible ? '' : '[-webkit-text-security:disc]'}`} required value={value} onChange={(e) => { setValue(e.target.value); setInvalid(null); }} autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false} data-testid="vault-input" />
          </Field>
          <button type="button" className={`${btn.link} self-start`} aria-pressed={visible} onClick={() => setVisible((x) => !x)}>{visible ? t('vaultInputHide') : t('vaultInputShow')}</button>
        </div>
        {invalid && <div className="col-span-full"><InvalidWarning t={t} lang={s.lang} invalid={invalid} anyway={t('vaultSaveAnyway')} onAnyway={() => save(true)} onCancel={() => setInvalid(null)} /></div>}
        {/* QA-21: an environment grant covers only its environment – say so before the 2FA prompt, not after */}
        {env && !canAt(s.me, 'vault:write', project, env) && <div className="col-span-full text-sm text-removed">{t('vaultNoWriteHere', { env })}</div>}
        <div className="col-span-full text-[13px] text-ink-2">{t('vaultSavesTo', { project, env: env || '…' })}</div>
        <div className="col-span-full flex justify-between items-center gap-3">
          <ErrorText error={error} />
          <div className="flex gap-2 ml-auto">
            <button type="button" className={btn.secondary} onClick={onCancel}>{t('cancel')}</button>
            <button type="submit" className={btn.primary} disabled={Boolean(env) && !canAt(s.me, 'vault:write', project, env)}>{t('vaultSave')}</button>
          </div>
        </div>
      </form>
    </Panel>
  );
}
