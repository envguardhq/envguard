/**
 * Environment Inspector, team mode: two environments compared from their latest snapshots
 * (state + HMAC fingerprint with the project key – never a value). The server cannot reach target servers,
 * so instead of a sync button it shows the command to run.
 */
import { useEffect, useMemo, useState } from 'react';
import { isSensitive, parseManifest, type Manifest } from '@envguard/core';
import { Badge, Message, PageHeader, Loader } from '../ui.js';
import { ago, api } from './api.js';
import type { Screen } from './TeamApp.js';
import { Panel, Table, input, td } from './ui.js';

interface EnvRow {
  env: string;
  version: string | null;
  host: string | null;
  reportedAt: string;
  keys: number;
  missing: string[];
}
interface Snapshot {
  env: string;
  version: string | null;
  host: string | null;
  createdAt: string;
  items: { key: string; state: 'set' | 'empty' | 'missing'; fingerprint?: string }[];
}

export function TeamInspector({ s }: { s: Screen }) {
  const { t, lang } = s;
  const [projects, setProjects] = useState<{ slug: string; latestVersion: string | null }[] | null>(null);
  const [project, setProject] = useState<string | null>(new URLSearchParams(location.search).get('project'));
  const [envs, setEnvs] = useState<EnvRow[] | null>(null);
  const [left, setLeft] = useState('');
  const [right, setRight] = useState('');
  const [snaps, setSnaps] = useState<[Snapshot | null, Snapshot | null]>([null, null]);
  const [manifest, setManifest] = useState<Manifest | null>(null);
  const [onlyDiff, setOnlyDiff] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.get<{ projects: { slug: string; latestVersion: string | null }[] }>('/api/v1/projects').then((r) => {
      setProjects(r.projects);
      setProject((p) => p ?? r.projects[0]?.slug ?? null);
    }, (e: Error) => setError(e.message));
  }, []);
  useEffect(() => {
    if (!project) return;
    setEnvs(null);
    api.get<{ envs: EnvRow[] }>(`/api/v1/projects/${encodeURIComponent(project)}/envs`).then((r) => {
      setEnvs(r.envs);
      const names = r.envs.map((e) => e.env);
      setRight(names.includes('prod') ? 'prod' : (names[0] ?? ''));
      setLeft(names.find((n) => n !== (names.includes('prod') ? 'prod' : names[0])) ?? names[0] ?? '');
    }, (e: Error) => setError(e.message));
    const latest = projects?.find((p) => p.slug === project)?.latestVersion;
    if (latest) {
      fetch(`/api/v1/projects/${encodeURIComponent(project)}/manifests/${encodeURIComponent(latest)}`, { credentials: 'same-origin' })
        .then((r) => r.text())
        .then((x) => setManifest(parseManifest(x)), () => setManifest(null));
    }
  }, [project, projects]);
  useEffect(() => {
    if (!project || !left || !right) return;
    const one = (env: string) => api.get<Snapshot>(`/api/v1/projects/${encodeURIComponent(project)}/envs/${encodeURIComponent(env)}/snapshots/latest`).catch(() => null);
    void Promise.all([one(left), one(right)]).then((x) => setSnaps(x as [Snapshot | null, Snapshot | null]));
  }, [project, left, right]);

  const rows = useMemo(() => {
    const [a, b] = snaps;
    const keys = [...new Set([...(a?.items ?? []), ...(b?.items ?? [])].map((i) => i.key))].sort();
    return keys.map((key) => {
      const l = a?.items.find((i) => i.key === key);
      const r = b?.items.find((i) => i.key === key);
      const sensitive = manifest?.vars[key] ? isSensitive(manifest.vars[key]) : true;
      const same = (l?.state ?? 'missing') === (r?.state ?? 'missing') && l?.fingerprint === r?.fingerprint;
      return { key, l, r, sensitive, same, sameSecret: sensitive && l?.state === 'set' && r?.state === 'set' && l.fingerprint === r.fingerprint };
    });
  }, [snaps, manifest]);

  if (error) return <Message title={t('errorTitle')} text={error} />;
  if (projects && !projects.length) return <Message title={t('noProjects')} text={t('noProjectsText')} />;
  if (!envs) return <Loader messages={[t('loading'), t('loadingStill')]} cycle={false} />;
  const cell = (x?: { state: string; fingerprint?: string }) =>
    !x || x.state === 'missing' ? <Badge tone="removed">{t('inspMissing')}</Badge> : x.state === 'empty' ? <Badge tone="changed">{t('inspEmpty')}</Badge> : <code className="font-mono text-[13px]">SET · {x.fingerprint}</code>;
  const pick = (value: string, set: (v: string) => void, label: string) => (
    <label className="flex flex-col gap-1.5 text-xs font-semibold text-ink-2">
      {label}
      <select className={`${input} w-auto font-mono`} value={value} onChange={(e) => set(e.target.value)}>
        {envs.map((e) => <option key={e.env} value={e.env}>{e.env}</option>)}
      </select>
    </label>
  );
  const shown = onlyDiff ? rows.filter((r) => !r.same) : rows;
  const target = snaps[1];
  const behind = manifest && target?.version && target.version !== manifest.version;

  return (
    <>
      <PageHeader crumb={`${project ?? ''} / Environment Inspector`} title={t('inspTitle')}>
        <div className="flex flex-wrap items-end gap-3">
          {projects && projects.length > 1 && (
            <label className="flex flex-col gap-1.5 text-xs font-semibold text-ink-2">
              {t('project')}
              <select className={`${input} w-auto font-mono`} value={project ?? ''} onChange={(e) => setProject(e.target.value)}>
                {projects.map((p) => <option key={p.slug}>{p.slug}</option>)}
              </select>
            </label>
          )}
          {envs.length > 0 && pick(left, setLeft, t('inspLeft'))}
          {envs.length > 0 && pick(right, setRight, t('inspRight'))}
        </div>
      </PageHeader>
      {!envs.length ? (
        <Message title={t('inspNoSnapshots')} text={t('inspNoSnapshotsText')} />
      ) : (
        <>
          <div className="grid grid-cols-2 max-[900px]:grid-cols-1 gap-4">
            {snaps.map((sn, i) => (
              <Panel key={i} title={<span className="font-mono">{sn?.env ?? (i ? right : left)}</span>} subtitle={sn ? `${sn.version ? `v${sn.version}` : '—'} · ${sn.host ?? '—'} · ${ago(sn.createdAt, lang)}` : t('inspNoSnapshot')}>
                <span />
              </Panel>
            ))}
          </div>
          <Panel
            title={t('inspVariables')}
            actions={
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" className="accent-accent w-4 h-4" checked={onlyDiff} onChange={(e) => setOnlyDiff(e.target.checked)} />
                {t('inspOnlyDiff')}
              </label>
            }
          >
            <Table head={[t('inspKey'), left, right, '']}>
              {shown.map((r) => (
                <tr key={r.key}>
                  <td className={`${td} font-mono font-semibold`}>
                    {r.key} {r.sensitive && <Badge tone="secret" className="ml-1">secret</Badge>}
                  </td>
                  <td className={td}>{cell(r.l)}</td>
                  <td className={td}>{cell(r.r)}</td>
                  <td className={td}>
                    {r.sameSecret ? <Badge tone="removed">{t('inspSameSecret')}</Badge> : r.same ? <Badge tone="added">=</Badge> : <Badge tone="changed">≠</Badge>}
                  </td>
                </tr>
              ))}
            </Table>
            <p className="m-0 px-5 py-3 text-xs text-ink-2 border-t border-line-2">🔒 {t('inspHmacNote')}</p>
          </Panel>
          <div className="bg-navy rounded-[16px] p-5 flex flex-wrap items-center justify-between gap-4 text-white">
            <span className="text-[15px]">{behind ? t('inspBehind', { env: right, version: target?.version ?? '', latest: manifest?.version ?? '' }) : t('inspCommandHint', { env: right })}</span>
            <code className="font-mono text-[13px] bg-navy-2 border border-navy-line rounded-[10px] px-3.5 py-2.5">envguard sync --profile {right} --to {manifest?.version ?? '…'}</code>
          </div>
        </>
      )}
    </>
  );
}
