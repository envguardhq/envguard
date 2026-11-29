/** Schema Inspector in envguard ui: exported manifests plus the working copy (env.schema.yaml) from GET /api/schema. */
import type { Manifest } from '@envguardhq/core';
import { useEffect, useState } from 'react';
import { api } from './api.js';
import { v } from './model.js';
import { SchemaInspector } from './SchemaInspector.js';
import { pickSelection, type T } from './schemaView.js';
import { replaceQuery } from './team/useProject.js';
import type { Info, SchemaResponse } from './types.js';
import { Loader, Message, PageHeader } from './ui.js';

/** Never a version: compareVersions, pickSelection and sinceVersion only ever see exported versions. */
const WORKING = 'working';

const sortedKeys = (m: Manifest | null | undefined) => Object.keys(m?.vars ?? {}).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
const keyIn = (keys: string[], want: string | null | undefined) => (want && keys.includes(want) ? want : (keys[0] ?? null));

export function LocalSchema({ info, t }: { info: Info; t: T }) {
  const [data, setData] = useState<SchemaResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);

  useEffect(() => {
    api.get<SchemaResponse>('/api/schema').then(
      (d) => {
        const q = new URLSearchParams(location.search);
        const wanted = { version: q.get('version'), var: q.get('var') };
        const exported = d.manifests.map((m) => m.version);
        const hasWorking = d.working !== null || d.workingErrors.length > 0;
        // ?version=working (or no export yet) → the working copy; otherwise pickSelection over the exports only
        const forExports = { version: wanted.version === WORKING ? null : wanted.version, var: wanted.var }; // the sentinel is no version
        const ver = hasWorking && (wanted.version === WORKING || !exported.length) ? WORKING : exported.length ? pickSelection(exported, [], forExports).version : null;
        const m = ver === WORKING ? d.working : d.manifests.find((x) => x.version === ver);
        setData(d);
        setVersion(ver);
        setSelected(ver === null ? null : ver === WORKING ? keyIn(sortedKeys(m), wanted.var) : pickSelection(exported, sortedKeys(m), forExports).key);
      },
      (e: Error) => setError(e.message),
    );
  }, []);

  useEffect(() => {
    if (version) replaceQuery({ version, var: selected });
  }, [version, selected]);

  const header = <PageHeader crumb={`${info.project ?? ''} / Schema`} title={t('navSchema')} />;
  if (error) return <>{header}<Message title={t('errorTitle')} text={error} /></>;
  if (!data) return <>{header}<Loader messages={[t('loading'), t('loadingStill')]} cycle={false} /></>;
  if (!version) return <>{header}<Message title={t('noManifestYet')} text={t('noManifest')} /></>;

  const exported = data.manifests; // semver ascending
  const working = version === WORKING;
  const i = exported.findIndex((m) => m.version === version);
  const manifest = working ? data.working : (exported[i] ?? null);
  const previous = working ? exported.at(-1) : i > 0 ? exported[i - 1] : undefined;
  const hasWorking = data.working !== null || data.workingErrors.length > 0;
  const versions = [
    ...(hasWorking ? [{ value: WORKING, label: t('schemaWorking') }] : []),
    ...[...exported].reverse().map((m) => ({ value: m.version, label: v(m.version) })),
  ];
  const onVersion = (next: string) => {
    setVersion(next);
    setSelected(keyIn(sortedKeys(next === WORKING ? data.working : exported.find((m) => m.version === next)), selected));
  };

  return (
    <SchemaInspector
      t={t}
      versions={versions}
      version={version}
      onVersion={onVersion}
      manifest={manifest}
      {...(previous ? { previous } : {})}
      history={exported}
      {...(working ? { errors: data.workingErrors } : {})}
      selected={selected}
      onSelect={setSelected}
      {...(!working && previous ? { diffHref: `/?from=${encodeURIComponent(previous.version)}&to=${encodeURIComponent(version)}` } : {})}
      working={working}
      {...(!working && manifest ? { meta: { createdAt: manifest.createdAt, sha256: manifest.sha256 } } : {})}
    />
  );
}
