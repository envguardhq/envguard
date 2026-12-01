/**
 * Environment Inspector, team mode: two environments compared from their latest snapshots
 * (state + HMAC fingerprint with the environment's own key – never a value; fingerprints of two environments are
 * therefore not comparable, SEC-06). The server cannot reach target servers,
 * so instead of a sync button it shows the command to run.
 */
import { useEffect, useMemo, useState } from 'react';
import { isSensitive, parseManifest, type Manifest } from '@envguardhq/core';
import { pickEnvs, projectOptions, snapshotRows, syncCommand, type SnapshotItem } from '../model.js';
import { Badge, Message, PageHeader, Loader } from '../ui.js';
import { Select } from '../Select.js';
import { ago, api } from './api.js';
import type { Screen } from './TeamApp.js';
import { useProject } from './useProject.js';
import { NoProjects, Panel, Table, input, td } from './ui.js';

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
  items: SnapshotItem[];
}

interface ProjectRow {
  slug: string;
  ref: string;
  latestVersion: string | null;
  customer: { slug: string; name: string } | null;
}

export function TeamInspector({ s }: { s: Screen }) {
  const { t, lang } = s;
  const [projects, setProjects] = useState<ProjectRow[] | null>(null);
  const [project, setProject, visible, grouped] = useProject(projects, (p) => p.latestVersion !== null);
  const [envs, setEnvs] = useState<EnvRow[] | null>(null);
  const [left, setLeft] = useState('');
  const [right, setRight] = useState('');
  const [snaps, setSnaps] = useState<[Snapshot | null, Snapshot | null]>([null, null]);
  const [manifest, setManifest] = useState<Manifest | null>(null);
  const [onlyDiff, setOnlyDiff] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.get<{ projects: ProjectRow[] }>('/api/v1/projects').then((r) => setProjects(r.projects), (e: Error) => setError(e.message));
  }, []);
  useEffect(() => {
    if (!project) return;
    let live = true; // the answer for a project picked before (or by the menu's customer) must not overwrite the current one
    setEnvs(null);
    setManifest(null);
    api.get<{ envs: EnvRow[] }>(`/api/v1/projects/${encodeURIComponent(project)}/envs`).then((r) => {
      if (!live) return;
      setEnvs(r.envs);
      const [l, rt] = pickEnvs(r.envs.map((e) => e.env));
      setLeft(l);
      setRight(rt);
    }, (e: Error) => live && setError(e.message));
    const latest = projects?.find((p) => p.ref === project)?.latestVersion;
    if (latest) {
      fetch(`/api/v1/projects/${encodeURIComponent(project)}/manifests/${encodeURIComponent(latest)}`, { credentials: 'same-origin' })
        .then((r) => r.text())
        .then((x) => live && setManifest(parseManifest(x)), () => live && setManifest(null));
    }
    return () => {
      live = false;
    };
  }, [project, projects]);
  useEffect(() => {
    if (!project || !left || !right) return;
    const one = (env: string) => api.get<Snapshot>(`/api/v1/projects/${encodeURIComponent(project)}/envs/${encodeURIComponent(env)}/snapshots/latest`).catch(() => null);
    void Promise.all([one(left), one(right)]).then((x) => setSnaps(x as [Snapshot | null, Snapshot | null]));
  }, [project, left, right]);

  // one environment (left === right): a single column, nothing compared
  const single = left === right;
  const rows = useMemo(
    () => snapshotRows(snaps[0]?.items, single ? undefined : snaps[1]?.items, (key) => (manifest?.vars[key] ? isSensitive(manifest.vars[key]) : true)),
    [snaps, manifest, single],
  );

  if (error) return <Message title={t('errorTitle')} text={error} />;
  if (visible && !visible.length) return <NoProjects t={t} any={!!projects?.length} />;
  if (!envs || !visible) return <Loader messages={[t('loading'), t('loadingStill')]} cycle={false} />;
  const cell = (x?: { state: string; fingerprint?: string }) =>
    !x || x.state === 'missing' ? <Badge tone="removed">{t('inspMissing')}</Badge> : x.state === 'empty' ? <Badge tone="changed">{t('inspEmpty')}</Badge> : <code className="font-mono text-[13px]">{x.fingerprint ? `SET · ${x.fingerprint}` : 'SET'}</code>; // fingerprints only for vault:reveal (SEC-06)
  // picking the other side's env swaps the sides, so both never show the same env
  const pick = (value: string, other: string, set: (v: string) => void, setOther: (v: string) => void, label: string) => (
    <label className="flex flex-col gap-1.5 text-xs font-semibold text-ink-2">
      {label}
      <Select
        label={label}
        className={`${input} w-auto min-w-32 font-semibold`}
        mono
        value={value}
        onChange={(x) => {
          if (x === other) setOther(value);
          set(x);
        }}
        options={envs.map((e) => e.env)}
      />
    </label>
  );
  const shown = onlyDiff && !single ? rows.filter((r) => !r.same) : rows;
  const target = snaps[1];
  const behind = manifest && target?.version && target.version !== manifest.version;
  // on the latest manifest with nothing missing there is nothing to sync – no command
  const upToDate = manifest && target && target.version === manifest.version && !target.items.some((i) => i.state === 'missing');

  return (
    <>
      <PageHeader crumb={`${project ?? ''} / Environment Inspector`} title={t('inspTitle')}>
        <div className="flex flex-wrap items-end gap-3">
          {visible.length > 1 && (
            <label className="flex flex-col gap-1.5 text-xs font-semibold text-ink-2">
              {t('project')}
              <Select label={t('project')} className={`${input} w-auto min-w-40 font-semibold`} mono value={project ?? ''} onChange={setProject} options={projectOptions(visible, grouped, t('noCustomer'))} />
            </label>
          )}
          {envs.length > 1 && pick(left, right, setLeft, setRight, t('inspLeft'))}
          {envs.length > 1 && pick(right, left, setRight, setLeft, t('inspRight'))}
        </div>
      </PageHeader>
      {!envs.length ? (
        <Message title={t('inspNoSnapshots')} text={t('inspNoSnapshotsText')} />
      ) : (
        <>
          <div className={`grid ${single ? 'grid-cols-1' : 'grid-cols-2'} max-[900px]:grid-cols-1 gap-4`}>
            {(single ? snaps.slice(1) : snaps).map((sn, i) => (
              <Panel key={i} title={<span className="font-mono">{sn?.env ?? (i || single ? right : left)}</span>} subtitle={sn ? `${sn.version ? `v${sn.version}` : '—'} · ${sn.host ?? '—'} · ${ago(sn.createdAt, lang)}` : t('inspNoSnapshot')}>
                <span />
              </Panel>
            ))}
          </div>
          <Panel
            title={t('inspVariables')}
            actions={
              !single && <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" className="accent-accent w-4 h-4" checked={onlyDiff} onChange={(e) => setOnlyDiff(e.target.checked)} />
                {t('inspOnlyDiff')}
              </label>
            }
          >
            <Table head={single ? [t('inspKey'), right] : [t('inspKey'), left, right, '']}>
              {shown.map((r) => (
                <tr key={r.key}>
                  <td className={`${td} font-mono font-semibold`}>
                    {r.key} {r.sensitive && <Badge tone="secret" className="ml-1">secret</Badge>}
                  </td>
                  <td className={td}>{cell(r.l)}</td>
                  {!single && <td className={td}>{cell(r.r)}</td>}
                  {!single && (
                    <td className={td}>
                      {!r.comparable ? <Badge tone="neutral">{t('inspNotComparable')}</Badge> : r.same ? <Badge tone="added">=</Badge> : <Badge tone="changed">≠</Badge>}
                    </td>
                  )}
                </tr>
              ))}
            </Table>
            <p className="m-0 px-5 py-3 text-xs text-ink-2 border-t border-line-2">🔒 {t('inspHmacNote')}</p>
          </Panel>
          <div className="bg-navy rounded-2xl p-5 flex flex-wrap items-center justify-between gap-4 text-white">
            <span className="text-[15px]">
              {upToDate ? t('inspUpToDate', { env: right, version: manifest.version }) : behind ? t('inspBehind', { env: right, version: target?.version ?? '', latest: manifest?.version ?? '' }) : t('inspCommandHint', { env: right })}
            </span>
            {!upToDate && <code className="font-mono text-[13px] bg-navy-2 border border-navy-line rounded-[10px] px-3.5 py-2.5">{manifest ? syncCommand(right, manifest.version) : `envguard sync --profile ${right}`}</code>}
          </div>
        </>
      )}
    </>
  );
}
