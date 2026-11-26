/** Release Diff in team mode: manifests from the server, the diff computed by core in the browser (same code as the CLI). */
import { useCallback, useEffect, useState } from 'react';
import { annotateDiff, parseManifest, type Manifest } from '@envguard/core';
import { ReleaseDiff } from '../ReleaseDiff.js';
import type { Info, ReleaseDiffResponse } from '../types.js';
import { Message, Loader } from '../ui.js';
import { api } from './api.js';
import type { Screen } from './TeamApp.js';
import { replaceQuery, useProject } from './useProject.js';

interface ProjectList {
  projects: { slug: string; name: string; latestVersion: string | null }[];
}

export function TeamDiff({ s }: { s: Screen }) {
  const { t } = s;
  const [projects, setProjects] = useState<ProjectList['projects'] | null>(null);
  const [project, setProject] = useProject(projects, (p) => p.latestVersion !== null);
  const [info, setInfo] = useState<Info | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.get<ProjectList>('/api/v1/projects').then((r) => setProjects(r.projects), (e: Error) => setError(e.message));
  }, []);
  useEffect(() => {
    if (!project) return;
    setInfo(null);
    api.get<{ versions: { version: string }[] }>(`/api/v1/projects/${encodeURIComponent(project)}/manifests`).then(
      (r) => {
        const versions = r.versions.map((v) => v.version);
        setInfo({ cliVersion: '', project, versions, latest: versions.at(-1) ?? null, profiles: [{ name: 'prod', env: 'prod', confirm: true }] });
      },
      (e: Error) => setError(e.message),
    );
  }, [project]);

  const cache = useState(() => new Map<string, Promise<Manifest>>())[0];
  const manifest = useCallback(
    (version: string) => {
      const key = `${project}@${version}`;
      if (!cache.has(key)) cache.set(key, fetch(`/api/v1/projects/${encodeURIComponent(project ?? '')}/manifests/${encodeURIComponent(version)}`, { credentials: 'same-origin' }).then(async (r) => {
        if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? r.statusText);
        return parseManifest(await r.text());
      }));
      return cache.get(key) as Promise<Manifest>;
    },
    [project, cache],
  );
  const load = useCallback(async (from: string, to: string) => annotateDiff(await manifest(from), await manifest(to), 'prod') as ReleaseDiffResponse, [manifest]);

  if (error) return <Message title={t('errorTitle')} text={error} />;
  if (projects && !projects.length) return <Message title={t('noProjects')} text={t('noProjectsText')} />;
  // info of the previous project must not mount the diff of the new one
  if (!info || info.project !== project) return <Loader messages={[t('loading'), t('loadingStill')]} cycle={false} />;
  return (
    <ReleaseDiff key={project} info={info} t={t} profile="prod" load={load}>
      {projects && projects.length > 1 && (
        <label className="flex flex-col gap-1.5 text-xs font-semibold text-ink-2">
          {t('project')}
          <select value={project ?? ''} onChange={(e) => {
              replaceQuery({ from: null, to: null }); // versions of the previous project
              setProject(e.target.value);
            }} className="font-mono min-h-11 pl-3.5 pr-9 rounded-[10px] bg-white text-[15px] font-semibold text-ink border border-[#D0D5DD]">
            {projects.map((p) => <option key={p.slug} value={p.slug}>{p.slug}</option>)}
          </select>
        </label>
      )}
    </ReleaseDiff>
  );
}
