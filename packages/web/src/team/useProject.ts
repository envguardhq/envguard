/**
 * The selected project of the team pages (Release Diff, Inspector, Vault, Tokens): remembered across pages and reloads
 * (localStorage) and shown in the URL (`?project=<client/project>`, so a link opens the same project). Only projects of the
 * customer picked in the menu are offered (useCustomer).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { ALL_CUSTOMERS, chooseProject, customerForProject, filterByCustomer, withQuery } from '../model.js';
import { useCustomer } from './useCustomer.js';

/** the remembered project (its full name) – also followed by a rename and dropped by a delete on the Overview */
export const PROJECT_KEY = 'envguard.project';

/** Merges `patch` into the URL query without a new history entry (null removes a key). */
export function replaceQuery(patch: Record<string, string | null>): void {
  history.replaceState(history.state, '', location.pathname + withQuery(location.search, patch) + location.hash);
}

/**
 * `projects` is the page's own list (null while loading → project null); `hasData` says which projects are worth
 * landing on when neither the URL nor the remembered project exists any more. `onSwitch` runs when the project changes
 * to another one (the picker or the menu's customer) – the page drops what belonged to the previous project.
 * Returns the project (its full name), its setter, the projects of the picked customer (null while loading) and whether
 * they are all customers' (the picker is then grouped by customer: projectOptions).
 */
export function useProject<P extends { ref: string; customer: string | { slug: string } | null }>(
  projects: P[] | null,
  hasData: (p: P) => boolean,
  onSwitch?: () => void,
): [string | null, (ref: string) => void, P[] | null, boolean] {
  const [customer, setCustomer, ready] = useCustomer();
  const [initial] = useState(() => [new URLSearchParams(location.search).get('project'), globalThis.localStorage?.getItem(PROJECT_KEY)]);
  const [picked, setPicked] = useState<string | null>(null);
  // an old link: ?project= of another customer wins and switches the menu to its customer – once, when both lists are there
  const [checked, setChecked] = useState(false);
  const linked = !checked && ready && projects && initial[0] ? customerForProject(projects, initial[0]) : null;
  const switchTo = linked !== null && customer !== ALL_CUSTOMERS && linked !== customer ? linked : null;
  const shown = switchTo ?? customer;
  useEffect(() => {
    if (checked || !ready || !projects) return;
    if (switchTo) setCustomer(switchTo);
    setChecked(true);
  }, [checked, ready, projects, switchTo, setCustomer]);
  const visible = useMemo(() => (ready && projects ? filterByCustomer(projects, shown) : null), [ready, projects, shown]);
  const project = visible && projects ? chooseProject(visible.map((p) => ({ ref: p.ref, hasData: hasData(p) })), [picked, ...initial], projects) : null;
  const prev = useRef<string | null>(null);
  const switched = useRef(onSwitch);
  switched.current = onSwitch;
  useEffect(() => {
    if (!project) return;
    if (prev.current && prev.current !== project) switched.current?.();
    prev.current = project;
    globalThis.localStorage?.setItem(PROJECT_KEY, project);
    replaceQuery({ project });
  }, [project]);
  return [project, setPicked, visible, shown === ALL_CUSTOMERS];
}
