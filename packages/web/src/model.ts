/** Pure view logic for the screens (tested in test/model.test.ts; components only render). */
import type { ChangeAction } from '@envguard/core';
import type { CompareResponse, CompareRow, DiffRow, ProfileInfo, ReleaseDiffResponse } from './types.js';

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

export function syncCommand(profile: string, to: string): string {
  return `envguard sync --profile ${profile} --to ${to}`;
}

/** Plain-text checklist for the operator (download button). */
export function checklist(d: ReleaseDiffResponse, profile: string, label: { auto: string; decision: string; external: string; none: string }): string {
  const lines = [`# ${d.project}: ${v(d.fromVersion)} → ${v(d.toVersion)}`, '', `$ ${syncCommand(profile, d.toVersion)}`, ''];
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
