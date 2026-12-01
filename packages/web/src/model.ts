/** Pure view logic for the screens (tested in test/model.test.ts; components only render). */
import { compareVersions, type ChangeAction } from '@envguardhq/core';
import type { CompareResponse, CompareRow, DiffRow, ProfileInfo, ReleaseDiffResponse } from './types.js';
import type { Option } from './Select.js';
import type { Key } from './i18n.js';

export const v = (version: string) => (version.startsWith('v') ? version : `v${version}`);

/** Profile used for the sync command: one that needs confirmation (prod), else any non-local, else local. */
export function targetProfile(profiles: ProfileInfo[]): string {
  const ok = profiles.filter((p) => !p.error);
  return (ok.find((p) => p.confirm) ?? ok.find((p) => p.name !== 'local') ?? ok[0])?.name ?? 'local';
}

export type DiffType = DiffRow['type'];
export const TYPE_ORDER: DiffType[] = ['added', 'changed', 'renamed', 'removed'];
export type DiffTab = 'all' | 'action' | 'auto';

export interface ReleaseView {
  counts: Record<DiffType, number>;
  groups: { type: DiffType; rows: DiffRow[] }[];
  tabs: Record<DiffTab, number>;
  auto: number;
  decisions: number;
  external: string[];
  selects: number;
}

const needsAction = (a: ChangeAction) => a === 'decision' || a === 'external';

export function releaseView(d: ReleaseDiffResponse, tab: DiffTab = 'all'): ReleaseView {
  const keep = (r: DiffRow) => tab === 'all' || (tab === 'action' ? needsAction(r.action) : r.action === 'auto');
  return {
    counts: { added: d.summary.added, changed: d.summary.changed, renamed: d.summary.renamed, removed: d.summary.removed },
    groups: TYPE_ORDER.map((type) => ({ type, rows: d.changes.filter((c) => c.type === type && keep(c)) })).filter((g) => g.rows.length > 0),
    tabs: { all: d.changes.length, action: d.changes.filter((c) => needsAction(c.action)).length, auto: d.actions.auto },
    auto: d.actions.auto,
    decisions: d.actions.decision,
    external: d.changes.filter((c) => c.action === 'external').map((c) => c.key),
    selects: d.changes.filter((c) => c.action === 'decision' && c.kind === 'select').length,
  };
}

/** Options that are new in a changed select. */
export function newOptions(row: DiffRow): string[] {
  const f = row.fields?.find((x) => x.field === 'options');
  const before = (f?.before as string[] | undefined) ?? [];
  return ((f?.after as string[] | undefined) ?? []).filter((o) => !before.includes(o));
}

/**
 * Release Diff pickers: "To" offers only versions newer than "From" (a backwards diff is an error), "From" never the
 * latest. `from`/`to` are the effective versions: the picked ones (also from the URL) when valid, else the defaults –
 * the previous version → the latest. With a single version both sides are that version ("same version" state).
 */
export function versionChoices(versions: string[], from: string, to: string): { fromOptions: string[]; toOptions: string[]; from: string; to: string } {
  const sorted = [...versions].sort(compareVersions);
  const fromOptions = sorted.length > 1 ? sorted.slice(0, -1) : sorted;
  const f = fromOptions.includes(from) ? from : (fromOptions.at(-1) ?? '');
  const newer = sorted.filter((x) => compareVersions(x, f) > 0);
  const toOptions = newer.length ? newer : [f];
  return { fromOptions, toOptions, from: f, to: toOptions.includes(to) ? to : (toOptions.at(-1) as string) };
}

export function syncCommand(profile: string, to: string): string {
  return `envguard sync --profile ${profile} --to ${to}`;
}

/** Plain-text checklist for the operator (download button). */
export function checklist(d: ReleaseDiffResponse, profile: string, label: { auto: string; decision: string; external: string; none: string }): string {
  const lines = [`# ${d.project}: ${v(d.fromVersion)} → ${v(d.toVersion)}`, '', '```sh', syncCommand(profile, d.toVersion), '```', ''];
  for (const action of ['external', 'decision', 'auto', 'none'] as const) {
    const rows = d.changes.filter((c) => c.action === action);
    if (!rows.length) continue;
    lines.push(`## ${label[action]}`);
    for (const r of rows) {
      const extra = r.spec?.options ? ` (${r.spec.options.join(' | ')}${r.spec.default !== undefined ? `, default ${String(r.spec.default)}` : ''})` : r.spec?.pattern ? ` (${r.spec.pattern})` : '';
      lines.push(`- [ ] ${r.type === 'renamed' ? `${r.from} → ${r.key}` : r.key} – ${r.type}${extra}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

export const checklistName = (d: ReleaseDiffResponse) => `envguard-checklist-${d.fromVersion}-${d.toVersion}.md`;

/* ---------- URL state ---------- */

/** `search` with `patch` applied (null or '' removes a key): '' or '?a=b'. */
export function withQuery(search: string, patch: Record<string, string | null>): string {
  const q = new URLSearchParams(search);
  for (const [k, val] of Object.entries(patch)) {
    if (val) q.set(k, val);
    else q.delete(k);
  }
  const out = q.toString();
  return out ? `?${out}` : '';
}

/**
 * The project (its full name, `client/project` or a bare slug) to show: the first wanted one (picked, URL, remembered)
 * that still exists, else the first with data, else the first. An old bare `shop` opens `acme/shop` while it is the only
 * one; with several it is not guessed (the next wanted one, then the default, is used). `projects` is the list shown (the
 * client filter applied), `all` the unfiltered one – a bare slug is judged against `all`.
 */
export function chooseProject(projects: { ref: string; hasData: boolean }[], wanted: (string | null | undefined)[], all: { ref: string }[] = projects): string | null {
  for (const w of wanted) {
    if (!w) continue;
    if (projects.some((p) => p.ref === w)) return w;
    // a bare slug is unique or not org-wide (`all`, before the client filter), as on the server – then it must be shown
    const same = all.filter((p) => p.ref.endsWith(`/${w}`));
    if (same.length === 1 && projects.some((p) => p.ref === same[0]!.ref)) return same[0]!.ref;
  }
  return (projects.find((p) => p.hasData) ?? projects[0])?.ref ?? null;
}

/* ---------- Environment Inspector ---------- */

export type CompareStatus = 'same' | 'diff' | 'miss' | 'only';
export type CompareFilter = 'all' | CompareStatus;

export function compareStatus(i: CompareRow): CompareStatus {
  if (i.same) return 'same';
  if (i.right.state === 'missing') return 'miss';
  if (i.left.state === 'missing') return 'only';
  return 'diff';
}

export interface InspectorView {
  counts: Record<CompareFilter, number>;
  rows: (CompareRow & { status: CompareStatus; sameSecret: boolean })[];
}

export function inspectorView(c: CompareResponse, filter: CompareFilter, onlyDiffs: boolean): InspectorView {
  const all = c.items.map((i) => ({
    ...i,
    status: compareStatus(i),
    // the same real secret locally and on a server is worth a warning
    sameSecret: i.sensitive && i.same && i.left.state === 'set' && c.left.profile === 'local' && c.right.profile !== 'local',
  }));
  const count = (s: CompareStatus) => all.filter((r) => r.status === s).length;
  return {
    counts: { all: all.length, same: count('same'), diff: count('diff'), miss: count('miss'), only: count('only') },
    rows: all.filter((r) => (filter === 'all' || r.status === filter) && (!onlyDiffs || r.status !== 'same')),
  };
}

/** What sync would do on the right-hand profile (bottom banner). */
export function syncSummary(c: CompareResponse): { missing: string[]; renamed: string[]; deprecated: string[]; invalid: string[]; needed: boolean } {
  const r = c.rightCheck;
  return {
    missing: r.missing,
    renamed: r.renamed.map((x) => `${x.from} → ${x.to}`),
    deprecated: r.deprecated,
    invalid: r.invalid,
    needed: r.exitCode === 3 || r.exitCode === 4 || c.right.version !== c.manifestVersion,
  };
}

/** "A, B and C" */
export function joinList(items: string[], and: string): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')}${and}${items[items.length - 1]}`;
}

/* ---------- Environment Inspector, team mode (snapshots) ---------- */

export interface SnapshotItem {
  key: string;
  state: 'set' | 'empty' | 'missing';
  fingerprint?: string;
}

/** Default sides: prod on the right, another env on the left; a single env is the same on both (one column). */
export function pickEnvs(names: string[]): [left: string, right: string] {
  const right = names.includes('prod') ? 'prod' : (names[0] ?? '');
  return [names.find((n) => n !== right) ?? right, right];
}

/**
 * Rows of the comparison of two environments; without `b` (one environment) nothing is compared.
 * SEC-06: each environment has its own fingerprint key, so a value set on both sides is never comparable – equal
 * fingerprints would not mean the same value, different ones not a different value. Only states compare.
 */
export function snapshotRows(a: SnapshotItem[] | undefined, b: SnapshotItem[] | undefined, sensitive: (key: string) => boolean) {
  const keys = [...new Set([...(a ?? []), ...(b ?? [])].map((i) => i.key))].sort();
  return keys.map((key) => {
    const l = a?.find((i) => i.key === key);
    const r = b?.find((i) => i.key === key);
    const comparable = b !== undefined && !(l?.state === 'set' && r?.state === 'set');
    const same = comparable && (l?.state ?? 'missing') === (r?.state ?? 'missing');
    return { key, l, r, sensitive: sensitive(key), comparable, same };
  });
}

/** Select: focus the search box when the list opens – not on a coarse (touch) pointer, where it pops up the keyboard. */
export const searchFocusOnOpen = (searchable: boolean, coarsePointer: boolean) => searchable && !coarsePointer;

/* ---------- Customers (clients): the menu filter of the project pages ---------- */

export const ALL_CUSTOMERS = '*';
export const NO_CUSTOMER = '-';
type HasCustomer = { customer: string | { slug: string } | null };
const customerOf = (p: HasCustomer) => (p.customer === null ? NO_CUSTOMER : typeof p.customer === 'string' ? p.customer : p.customer.slug);

/** The projects of the picked customer (ALL_CUSTOMERS, NO_CUSTOMER or a slug); /projects has {slug, name}, /vault a slug. */
export function filterByCustomer<P extends HasCustomer>(projects: P[], customer: string): P[] {
  return customer === ALL_CUSTOMERS ? projects : projects.filter((p) => customerOf(p) === customer);
}

/** The customer of a project (NO_CUSTOMER without one), null for an unknown project – an old `?project=` link; a bare slug counts as in chooseProject. */
export function customerForProject(projects: (HasCustomer & { ref: string })[], project: string): string | null {
  const same = projects.filter((x) => x.ref === project);
  const p = same[0] ?? (projects.filter((x) => x.ref.endsWith(`/${project}`)).length === 1 ? projects.find((x) => x.ref.endsWith(`/${project}`)) : undefined);
  return p ? customerOf(p) : null;
}

/** The full names of projects – what the `project` field of tokens, audit events and approvals holds. */
export const projectRefs = (projects: { ref: string }[]): Set<string> => new Set(projects.map((p) => p.ref));

/** Text of a move's new name: a project without a client has a bare old name, which the server keeps resolving (with a warning) while unambiguous. */
export const moveNewNameKey = (p: { customer: unknown }) => (p.customer ? 'moveNewName' : 'moveNewNameBare') as 'moveNewName' | 'moveNewNameBare';

/** The full name a project gets when its slug becomes `slug` (the client stays). */
export const renameRef = (p: { customer: { slug: string } | null }, slug: string): string => (p.customer ? `${p.customer.slug}/${slug}` : slug);

/** Delete is confirmed only by the exact full name – no trimming, no case folding. */
export const deleteConfirmed = (typed: string, ref: string): boolean => typed === ref;

/** The project remembered in the browser follows its rename; any other stays. */
export const rememberedAfterRename = (stored: string | null, oldRef: string, newRef: string): string | null => (stored === oldRef ? newRef : stored);

/** GET /projects/:p/delete-preview: what a delete takes with it (counts only) and where the old bare name then leads. */
export interface DeletePreview {
  ref: string;
  manifests: number;
  snapshots: number;
  vaultValues: number;
  deployTokens: number;
  personalTokens: number;
  grants: number;
  approvals: number;
  oldNameGoesTo: string | null;
}

/** What a delete removes (`delete-preview` counts) as one line: "Zanikne: 3 verzie · …". */
export function deleteImpactLine(c: Omit<DeletePreview, 'ref' | 'oldNameGoesTo'>, t: (key: Key, params?: Record<string, string | number>) => string): string {
  const items = [
    t('deleteManifests', { n: c.manifests }), t('deleteSnapshots', { n: c.snapshots }), t('deleteVaultValues', { n: c.vaultValues }),
    t('deleteDeployTokens', { n: c.deployTokens }), t('deletePersonalTokens', { n: c.personalTokens }), t('deleteGrants', { n: c.grants }), t('deleteApprovals', { n: c.approvals }),
  ];
  return t('deleteImpact', { items: items.join(' · ') });
}

/** A row's `project` (a full name) is among `refs`; a row without a project is not. */
export const inProjects = (refs: ReadonlySet<string>, project: string | null): boolean => project !== null && refs.has(project);

/**
 * Select options of a project picker (value = the full name). Grouped (all clients, and some project has one): a heading per client – its name,
 * or the slug when only that is known – then the projects without one, last; the groups are kept together.
 */
export function projectOptions(projects: { ref: string; customer: string | { slug: string; name: string } | null }[], grouped: boolean, noCustomer: string): Option[] {
  // no project with a client: nothing to group by – a lone "no client" heading would only be noise (as the Overview)
  if (!grouped || !projects.some((p) => p.customer)) return projects.map((p) => p.ref);
  const group = (p: (typeof projects)[number]) => (p.customer === null ? noCustomer : typeof p.customer === 'string' ? p.customer : p.customer.name);
  const rank = (p: (typeof projects)[number]) => (p.customer === null ? 1 : 0);
  return [...projects]
    .sort((a, b) => rank(a) - rank(b) || group(a).localeCompare(group(b)))
    .map((p) => ({ value: p.ref, group: group(p) }));
}

/** A customer slug from a typed name (= SLUG in packages/server/src/routes/manage.ts); '' when nothing is left. */
export function customerSlug(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim()
    .replace(/[\s,]+/g, '-')
    .replace(/[^a-z0-9._-]/g, '')
    .replace(/^[^a-z0-9]+/, '')
    .slice(0, 100)
    .replace(/-+$/, '');
}

/** Overview with all customers: one group per customer (by name), projects without a customer last; empty groups left out. */
export function groupByCustomer<P extends HasCustomer>(projects: P[], customers: { slug: string; name: string }[]): { customer: { slug: string; name: string } | null; projects: P[] }[] {
  const sorted = [...customers].sort((a, b) => a.name.localeCompare(b.name));
  return [...sorted.map((c) => ({ customer: c as { slug: string; name: string } | null, projects: filterByCustomer(projects, c.slug) })), { customer: null, projects: filterByCustomer(projects, NO_CUSTOMER) }].filter((g) => g.projects.length > 0);
}

/** The menu picker: some customer exists, and the user sees more than one or also projects without a customer. */
export const showCustomerPicker = (customers: unknown[], loose: boolean) => customers.length > 0 && (customers.length > 1 || loose);
