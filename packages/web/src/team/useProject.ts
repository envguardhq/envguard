/**
 * The selected project of the team pages (Release Diff, Inspector, Vault, Tokens): remembered across pages and reloads
 * (localStorage) and shown in the URL (`?project=<slug>`, so a link opens the same project).
 */
import { useEffect, useState } from 'react';
import { chooseProject, withQuery } from '../model.js';

const KEY = 'envguard.project';

/** Merges `patch` into the URL query without a new history entry (null removes a key). */
export function replaceQuery(patch: Record<string, string | null>): void {
  history.replaceState(history.state, '', location.pathname + withQuery(location.search, patch) + location.hash);
}

/**
 * `projects` is the page's own list (null while loading → project null); `hasData` says which projects are worth
 * landing on when neither the URL nor the remembered project exists any more.
 */
export function useProject<P extends { slug: string }>(projects: P[] | null, hasData: (p: P) => boolean): [string | null, (slug: string) => void] {
  const [initial] = useState(() => [new URLSearchParams(location.search).get('project'), globalThis.localStorage?.getItem(KEY)]);
  const [picked, setPicked] = useState<string | null>(null);
  const project = projects ? chooseProject(projects.map((p) => ({ slug: p.slug, hasData: hasData(p) })), [picked, ...initial]) : null;
  useEffect(() => {
    if (!project) return;
    globalThis.localStorage?.setItem(KEY, project);
    replaceQuery({ project });
  }, [project]);
  return [project, setPicked];
}
