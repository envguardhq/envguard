import { describe, expect, it } from 'vitest';
import { checklist, compareStatus, inspectorView, joinList, newOptions, releaseView, syncSummary, targetProfile } from '../src/model.js';
import type { CompareResponse, DiffRow, ReleaseDiffResponse } from '../src/types.js';

const rows: DiffRow[] = [
  { key: 'APP_KEY', type: 'added', kind: 'secret', action: 'auto', spec: { kind: 'secret', generate: 'base64:32' } },
  { key: 'MAILER', type: 'added', kind: 'select', action: 'decision', spec: { kind: 'select', options: ['smtp', 'ses'], default: 'smtp' } },
  { key: 'QUEUE', type: 'added', kind: 'select', action: 'decision', spec: { kind: 'select', options: ['sync', 'redis'] } },
  { key: 'PAY', type: 'added', kind: 'string', action: 'external', spec: { kind: 'string', source: 'vault:p', pattern: '^sk_' } },
  { key: 'LOG', type: 'changed', kind: 'select', action: 'none', spec: { kind: 'select', options: ['trace', 'info'] }, fields: [{ field: 'options', before: ['info'], after: ['trace', 'info'] }] },
  { key: 'SMTP_HOST', type: 'renamed', kind: 'string', from: 'MAIL_HOST', since: '1.18.0', action: 'auto', spec: { kind: 'string' } },
  { key: 'LEGACY', type: 'removed', kind: 'url', since: '1.30.0', reason: 'Redis', action: 'auto', spec: { kind: 'url' } },
];
const diff: ReleaseDiffResponse = {
  project: 'shop', fromVersion: '1.2.0', toVersion: '1.30.0', changes: rows,
  summary: { added: 4, changed: 1, renamed: 1, removed: 1, unchanged: 3 },
  actions: { auto: 3, decision: 2, external: 1, none: 1 },
};

describe('release diff view', () => {
  it('groups, counts and tabs', () => {
    const v = releaseView(diff);
    expect(v.groups.map((g) => [g.type, g.rows.length])).toEqual([['added', 4], ['changed', 1], ['renamed', 1], ['removed', 1]]);
    expect(v.tabs).toEqual({ all: 7, action: 3, auto: 3 });
    expect([v.auto, v.decisions, v.external, v.selects]).toEqual([3, 2, ['PAY'], 2]);
    expect(releaseView(diff, 'action').groups.map((g) => g.rows.map((r) => r.key))).toEqual([['MAILER', 'QUEUE', 'PAY']]);
    expect(releaseView(diff, 'auto').groups.flatMap((g) => g.rows.map((r) => r.key))).toEqual(['APP_KEY', 'SMTP_HOST', 'LEGACY']);
  });

  it('new select options and the operator checklist', () => {
    expect(newOptions(rows[4] as DiffRow)).toEqual(['trace']);
    const text = checklist(diff, 'prod', { auto: 'Automatic', decision: 'Decision', external: 'External key', none: 'No action' });
    expect(text).toContain('$ envguard sync --profile prod --to 1.30.0');
    expect(text).toContain('## External key\n- [ ] PAY – added (^sk_)');
    expect(text).toContain('- [ ] MAILER – added (smtp | ses, default smtp)');
    expect(text).toContain('- [ ] MAIL_HOST → SMTP_HOST – renamed');
  });

  it('picks the profile for the sync command', () => {
    expect(targetProfile([{ name: 'local' }, { name: 'staging' }, { name: 'prod', confirm: true }])).toBe('prod');
    expect(targetProfile([{ name: 'local' }, { name: 'staging' }])).toBe('staging');
    expect(targetProfile([{ name: 'local' }, { name: 'x', error: 'bad' }])).toBe('local');
  });
});

const set = (fp: string) => ({ state: 'set' as const, fingerprint: fp });
const cmp: CompareResponse = {
  manifestVersion: '1.30.0',
  left: { profile: 'local', target: 'file://.env', exists: true, version: '1.30.0', confirm: false },
  right: { profile: 'prod', target: 'ssh://h:/srv/.env', exists: true, version: '1.28.0', confirm: true },
  items: [
    { key: 'APP_KEY', kind: 'secret', sensitive: true, same: false, left: set('a'), right: set('b'), since: null, removedSince: null },
    { key: 'JWT', kind: 'secret', sensitive: true, same: true, left: set('c'), right: set('c'), since: null, removedSince: null },
    { key: 'MAILER', kind: 'select', sensitive: false, same: false, left: { state: 'set', value: 'smtp' }, right: { state: 'missing' }, since: '1.30.0', removedSince: null },
    { key: 'LEGACY', sensitive: true, same: false, left: { state: 'missing' }, right: set('d'), since: null, removedSince: '1.30.0' },
    { key: 'PORT', kind: 'port', sensitive: false, same: true, left: { state: 'set', value: '587' }, right: { state: 'set', value: '587' }, since: null, removedSince: null },
  ],
  rightCheck: { exitCode: 3, summary: {}, needsInput: ['MAILER'], missing: ['MAILER'], renamed: [], deprecated: ['LEGACY'], invalid: [] },
};

describe('inspector view', () => {
  it('statuses, counts, filters and the same-secret warning', () => {
    expect(cmp.items.map(compareStatus)).toEqual(['diff', 'same', 'miss', 'only', 'same']);
    const v = inspectorView(cmp, 'all', false);
    expect(v.counts).toEqual({ all: 5, same: 2, diff: 1, miss: 1, only: 1 });
    expect(v.rows.find((r) => r.key === 'JWT')?.sameSecret).toBe(true);
    expect(v.rows.find((r) => r.key === 'PORT')?.sameSecret).toBe(false);
    expect(inspectorView(cmp, 'all', true).rows.map((r) => r.key)).toEqual(['APP_KEY', 'MAILER', 'LEGACY']);
    expect(inspectorView(cmp, 'miss', false).rows.map((r) => r.key)).toEqual(['MAILER']);
  });

  it('sync summary for the banner', () => {
    expect(syncSummary(cmp)).toEqual({ missing: ['MAILER'], renamed: [], deprecated: ['LEGACY'], invalid: [], needed: true });
    expect(joinList(['A', 'B', 'C'], ' a ')).toBe('A, B a C');
    expect(joinList(['A'], ' a ')).toBe('A');
  });
});
