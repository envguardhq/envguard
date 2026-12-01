/** Schema Inspector in team mode: manifests from the registry, redacted in the browser (the server returns them raw). */
import { compareVersions, parseManifest, redactSensitiveDefaults, type Manifest } from '@envguardhq/core';
import { useEffect, useState } from 'react';
import { projectOptions, v } from '../model.js';
import { SchemaInspector } from '../SchemaInspector.js';
import { Select } from '../Select.js';
import { Loader, Message, PageHeader } from '../ui.js';
import { api } from './api.js';
import type { Screen } from './TeamApp.js';
import { NoProjects } from './ui.js';
import { replaceQuery, useProject } from './useProject.js';

interface ProjectList {
  projects: { slug: string; ref: string; name: string; latestVersion: string | null; customer: { slug: string; name: string } | null }[];
}
interface Loaded {
  project: string;
  versions: string[]; // semver ascending
  manifests: Record<string, Manifest>; // redacted
}

const CONCURRENCY = 4;
const sortedKeys = (m: Manifest) => Object.keys(m.vars).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

export function TeamSchema({ s }: { s: Screen }) {
  const { t } = s;
  const [projects, setProjects] = useState<ProjectList['projects'] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<Loaded | null>(null);
  const [version, setVersion] = useState<string | null>(() => new URLSearchParams(location.search).get('version'));
  const [selected, setSelected] = useState<string | null>(() => new URLSearchParams(location.search).get('var'));
  // the version and variable of the previous project (also after the menu's customer changed the project)
  const reset = () => {
    replaceQuery({ version: null, var: null });
    setVersion(null);
    setSelected(null);
    setData(null);
  };
  const [project, setProject, visible, grouped] = useProject(projects, () => true, reset);
  const cache = useState(() => new Map<string, Promise<Manifest>>())[0];

  useEffect(() => {
    api.get<ProjectList>('/api/v1/projects').then((r) => setProjects(r.projects), (e: Error) => setError(e.message));
  }, []);

  // the versions of the project; a stale ?version= falls back to the latest
  useEffect(() => {
    if (!project) return;
    let live = true;
    api.get<{ versions: { version: string }[] }>(`/api/v1/projects/${encodeURIComponent(project)}/manifests`).then(
      (r) => {
        if (!live) return;
        const versions = r.versions.map((x) => x.version).sort(compareVersions);
        setData({ project, versions, manifests: {} });
        setVersion((cur) => (cur && versions.includes(cur) ? cur : (versions.at(-1) ?? null)));
      },
      (e: Error) => live && setError(e.message),
    );
    return () => {
      live = false;
    };
  }, [project]);

  // the selected version and its predecessor first (a failure is the error screen), then the rest (for "Since"; a failure only hides it)
  useEffect(() => {
    if (!project || !version || data?.project !== project || !data.versions.includes(version)) return;
    const { versions } = data;
    let live = true;
    const load = (ver: string) => {
      const key = `${project}@${ver}`;
      if (!cache.has(key)) {
        cache.set(
          key,
          fetch(`/api/v1/projects/${encodeURIComponent(project)}/manifests/${encodeURIComponent(ver)}`, { credentials: 'same-origin' }).then(async (r) => {
            if (!r.ok) throw new Error(((await r.json().catch(() => ({}))) as { error?: string }).error ?? r.statusText);
            return redactSensitiveDefaults(parseManifest(await r.text())); // never raw into state
          }),
        );
      }
      return cache.get(key) as Promise<Manifest>;
    };
    const add = (got: Manifest[]) => live && setData((d) => (d?.project === project ? { ...d, manifests: { ...d.manifests, ...Object.fromEntries(got.map((m) => [m.version, m])) } } : d));
    const i = versions.indexOf(version);
    const first = [version, ...(i > 0 ? [versions[i - 1] as string] : [])];
    (async () => {
      const got = await Promise.all(first.map(load));
      if (!live) return;
      add(got);
      const m = got[0] as Manifest;
      setSelected((cur) => (cur && m.vars[cur] ? cur : (sortedKeys(m)[0] ?? null)));
      // ponytail: loads every version of the project for "Since"; switch to lazy loading if projects reach hundreds of versions
      const rest = versions.filter((x) => !first.includes(x));
      await Promise.all(
        Array.from({ length: CONCURRENCY }, async () => {
          for (let x = rest.shift(); x !== undefined && live; x = rest.shift()) {
            try {
              add([await load(x)]);
            } catch {
              cache.delete(`${project}@${x}`); // only "Since" needs it: no error screen, no history, retried on the next load
            }
          }
        }),
      );
    })().catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [project, version, data?.project, data?.versions, cache]);

  const fresh = data?.project === project ? data : null;
  useEffect(() => {
    if (fresh && version && fresh.manifests[version]) replaceQuery({ version, var: selected });
  }, [fresh, version, selected]);

  if (error) return <Message title={t('errorTitle')} text={error} />;
  if (visible && !visible.length) return <NoProjects t={t} any={!!projects?.length} />;
  if (!project || !visible) return <Loader messages={[t('loading'), t('loadingStill')]} cycle={false} />;

  // no visible caption: the Schema toolbar is one row without captions (version, search, filters); `label` names it
  const picker = visible.length > 1 && (
    <Select
      label={t('project')}
      value={project}
      onChange={(x) => {
        reset();
        setProject(x);
      }}
      options={projectOptions(visible, grouped, t('noCustomer'))}
      mono
      className="min-w-40 min-h-11 px-3.5 rounded-[10px] bg-white text-[15px] font-semibold text-ink border border-[#D0D5DD]"
    />
  );
  if (fresh && !fresh.versions.length) return <><PageHeader crumb={`${project} / Schema`} title={t('navSchema')} />{picker}<Message title={t('noManifestYet')} text={t('noManifest')} /></>;

  const versions = fresh?.versions ?? [];
  const manifest = (version && fresh?.manifests[version]) || null;
  const i = version ? versions.indexOf(version) : -1;
  const previous = i > 0 ? fresh?.manifests[versions[i - 1] as string] : undefined;
  // no provisional "Since": the history is passed only once every version has loaded
  const history = versions.every((x) => fresh?.manifests[x]) ? versions.flatMap((x) => fresh?.manifests[x] ?? []) : [];
  return (
    <SchemaInspector
      t={t}
      versions={[...versions].reverse().map((x) => ({ value: x, label: v(x) }))}
      version={version ?? ''}
      onVersion={(next) => {
        setVersion(next);
        // not loaded yet: keep the variable, the load effect checks it against the manifest; loaded without it: the first variable
        setSelected((cur) => {
          const m = fresh?.manifests[next];
          return !m || (cur && m.vars[cur]) ? cur : null;
        });
      }}
      manifest={manifest}
      {...(previous ? { previous } : {})}
      history={history}
      selected={selected}
      onSelect={setSelected}
      {...(previous && version ? { diffHref: `/diff?project=${encodeURIComponent(project)}&from=${encodeURIComponent(previous.version)}&to=${encodeURIComponent(version)}` } : {})}
      {...(picker ? { projectPicker: picker } : {})}
      {...(manifest ? { meta: { createdAt: manifest.createdAt, sha256: manifest.sha256 } } : {})}
    />
  );
}
