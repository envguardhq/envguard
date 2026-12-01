/** Release Diff in team mode: manifests from the server, the diff computed by core in the browser (same code as the CLI). */
import { useCallback, useEffect, useState } from 'react';
import { annotateDiff, parseManifest, type Manifest } from '@envguardhq/core';
import { ReleaseDiff } from '../ReleaseDiff.js';
import type { Info, ReleaseDiffResponse } from '../types.js';
import { Message, Loader } from '../ui.js';
import { Select } from '../Select.js';
import { api } from './api.js';
import type { Screen } from './TeamApp.js';
import { NoProjects } from './ui.js';
import { projectOptions } from '../model.js';
import { replaceQuery, useProject } from './useProject.js';

const PROFILES = [{ name: 'prod', env: 'prod', confirm: true }];

interface ProjectList {
  projects: { slug: string; ref: string; name: string; latestVersion: string | null; customer: { slug: string; name: string } | null }[];
}

export function TeamDiff({ s }: { s: Screen }) {
  const { t } = s;
  const [projects, setProjects] = useState<ProjectList['projects'] | null>(null);
  const [project, setProject, visible, grouped] = useProject(projects, (p) => p.latestVersion !== null, () => replaceQuery({ from: null, to: null }));
  const [info, setInfo] = useState<Info | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.get<ProjectList>('/api/v1/projects').then((r) => setProjects(r.projects), (e: Error) => setError(e.message));
  }, []);
  useEffect(() => {
    if (!project) return;
    let live = true; // the answer for a project picked before must not overwrite the current one
    api.get<{ versions: { version: string }[] }>(`/api/v1/projects/${encodeURIComponent(project)}/manifests`).then(
      (r) => {
        const versions = r.versions.map((v) => v.version);
        if (live) setInfo({ cliVersion: '', project, versions, latest: versions.at(-1) ?? null, profiles: PROFILES });
      },
      (e: Error) => live && setError(e.message),
    );
    return () => {
      live = false;
    };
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
  if (visible && !visible.length) return <NoProjects t={t} any={!!projects?.length} />;
  if (!project || !visible) return <Loader messages={[t('loading'), t('loadingStill')]} cycle={false} />;
  // while the versions of a newly picked project load, ReleaseDiff shows its header (this project select keeps the
  // focus, UX-14) and a loader – never the versions of the previous project
  const fresh = info?.project === project;
  return (
    <ReleaseDiff info={fresh && info ? info : { cliVersion: '', project, versions: [], latest: null, profiles: PROFILES }} loading={!fresh} t={t} profile="prod" load={load}>
      {visible.length > 1 && (
        <label className="flex flex-col gap-1.5 text-xs font-semibold text-ink-2">
          {t('project')}
          <Select
            label={t('project')}
            value={project ?? ''}
            onChange={(x) => {
              replaceQuery({ from: null, to: null }); // versions of the previous project
              setProject(x);
            }}
            options={projectOptions(visible, grouped, t('noCustomer'))}
            mono
            className="min-w-40 min-h-11 px-3.5 rounded-[10px] bg-white text-[15px] font-semibold text-ink border border-[#D0D5DD]"
          />
        </label>
      )}
    </ReleaseDiff>
  );
}
