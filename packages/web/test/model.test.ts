import { describe, expect, it } from 'vitest';
import { checklist, deleteConfirmed, deleteImpactLine, rememberedAfterRename, renameRef, checklistName, chooseProject, compareStatus, inspectorView, joinList, newOptions, pickEnvs, releaseView, searchFocusOnOpen, snapshotRows, syncSummary, targetProfile, versionChoices, withQuery, type SnapshotItem } from '../src/model.js';
import { translate } from '../src/i18n.js';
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
    expect(text).toContain('```sh\nenvguard sync --profile prod --to 1.30.0\n```');
    expect(checklistName(diff)).toBe('envguard-checklist-1.2.0-1.30.0.md');
    expect(text).toContain('## External key\n- [ ] PAY – added (^sk_)');
    expect(text).toContain('- [ ] MAILER – added (smtp | ses, default smtp)');
    expect(text).toContain('- [ ] MAIL_HOST → SMTP_HOST – renamed');
  });

  it('offers only newer versions in "To"', () => {
    const vs = ['1.2.0', '1.10.0', '1.30.0'];
    expect(versionChoices(vs, '1.2.0', '1.30.0')).toEqual({ fromOptions: ['1.2.0', '1.10.0'], toOptions: ['1.10.0', '1.30.0'], from: '1.2.0', to: '1.30.0' });
    // moving "From" past the picked "To" falls back to the latest
    expect(versionChoices(vs, '1.10.0', '1.10.0')).toMatchObject({ toOptions: ['1.30.0'], from: '1.10.0', to: '1.30.0' });
    // nothing picked, or junk from the URL: the previous version → the latest
    expect(versionChoices(vs, '', '')).toMatchObject({ from: '1.10.0', to: '1.30.0' });
    expect(versionChoices(vs, '9.9.9', 'x')).toMatchObject({ from: '1.10.0', to: '1.30.0' });
    // from = latest is not offered: falls back, "To" is never empty
    expect(versionChoices(vs, '1.30.0', '1.30.0')).toMatchObject({ from: '1.10.0', to: '1.30.0' });
    // one version: the same on both sides; none: empty
    expect(versionChoices(['1.0.0'], '', '')).toEqual({ fromOptions: ['1.0.0'], toOptions: ['1.0.0'], from: '1.0.0', to: '1.0.0' });
    expect(versionChoices([], '1.0.0', '')).toMatchObject({ from: '', to: '' });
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

describe('team inspector', () => {
  const items: SnapshotItem[] = [
    { key: 'APP_KEY', state: 'set', fingerprint: 'aa' },
    { key: 'DEBUG', state: 'empty' },
  ];
  it('one environment is one column, never a "same secret"', () => {
    expect(pickEnvs(['prod'])).toEqual(['prod', 'prod']);
    expect(pickEnvs(['prod', 'staging'])).toEqual(['staging', 'prod']);
    expect(pickEnvs([])).toEqual(['', '']);
    expect(snapshotRows(items, undefined, () => true).map((r) => [r.key, r.comparable, r.same])).toEqual([['APP_KEY', false, false], ['DEBUG', false, false]]);
  });
  it('compares two environments: states compare, fingerprints never (one key per environment, SEC-06)', () => {
    const other: SnapshotItem[] = [
      { key: 'APP_KEY', state: 'set', fingerprint: 'aa' },
      { key: 'APP_URL', state: 'set', fingerprint: 'bb' },
      { key: 'DEBUG', state: 'empty' },
    ];
    const rows = snapshotRows([...items, { key: 'APP_URL', state: 'set', fingerprint: 'cc' }], other, (k) => k === 'APP_KEY');
    // set on both sides: not comparable, secret or not – neither "same secret" nor "≠"
    expect(rows.map((r) => [r.key, r.comparable, r.same])).toEqual([
      ['APP_KEY', false, false],
      ['APP_URL', false, false],
      ['DEBUG', true, true],
    ]);
    const missing = snapshotRows(items, [{ key: 'APP_KEY', state: 'missing' }], () => true);
    expect(missing.map((r) => [r.key, r.comparable, r.same])).toEqual([['APP_KEY', true, false], ['DEBUG', true, false]]);
  });
});

describe('URL state', () => {
  it('patches the query', () => {
    expect(withQuery('?project=a&from=1.0.0', { from: '1.2.0', to: '2.0.0' })).toBe('?project=a&from=1.2.0&to=2.0.0');
    expect(withQuery('?project=a&from=1.0.0', { from: null, to: null })).toBe('?project=a');
    expect(withQuery('', { project: null })).toBe('');
    expect(withQuery('', { project: 'shop backend' })).toBe('?project=shop+backend');
  });
  it('chooses the project', () => {
    const ps = [{ ref: 'empty', hasData: false }, { ref: 'acme/shop', hasData: true }];
    expect(chooseProject(ps, [null, 'empty', 'acme/shop'])).toBe('empty'); // the URL wins, even when empty
    expect(chooseProject(ps, [null, 'gone', 'acme/shop'])).toBe('acme/shop'); // then the remembered one
    expect(chooseProject(ps, ['gone', undefined])).toBe('acme/shop'); // else the first with data
    expect(chooseProject([{ ref: 'a', hasData: false }], [])).toBe('a');
    expect(chooseProject([], ['a'])).toBe(null);
  });
  it('an old bare slug (link, localStorage) opens its client project while it is unambiguous', () => {
    const ps = [{ ref: 'acme/shop', hasData: false }, { ref: 'blog', hasData: true }];
    expect(chooseProject(ps, ['shop'])).toBe('acme/shop');
    expect(chooseProject(ps, [null, 'shop', 'blog'])).toBe('acme/shop');
    expect(chooseProject(ps, ['hop'])).toBe('blog'); // not a suffix match of a name part
    expect(chooseProject([{ ref: 'acme/blog', hasData: false }, { ref: 'blog', hasData: false }], ['blog'])).toBe('blog'); // exact wins
  });
  it('an ambiguous bare slug is not guessed: the next wanted one, else the first with data', () => {
    const ps = [{ ref: 'acme/shop', hasData: false }, { ref: 'globex/shop', hasData: true }, { ref: 'blog', hasData: false }];
    expect(chooseProject(ps, ['shop'])).toBe('globex/shop');
    expect(chooseProject(ps, ['shop', 'blog'])).toBe('blog');
    expect(chooseProject(ps, ['globex/shop', 'acme/shop'])).toBe('globex/shop');
  });
  it('the client filter does not make an ambiguous bare slug unique: uniqueness is decided org-wide', () => {
    const all = [{ ref: 'acme/shop' }, { ref: 'globex/api' }, { ref: 'globex/shop' }, { ref: 'globex/blog' }];
    const globex = [{ ref: 'globex/api', hasData: true }, { ref: 'globex/shop', hasData: false }, { ref: 'globex/blog', hasData: false }];
    expect(chooseProject(globex, ['shop'], all)).toBe('globex/api'); // not globex/shop – the server would refuse to guess too
    expect(chooseProject(globex, ['blog'], all)).toBe('globex/blog'); // unique org-wide and inside the filter
    // unique org-wide but outside the filter: not shown, the default choice
    expect(chooseProject([{ ref: 'globex/blog', hasData: true }], ['shop'], [{ ref: 'acme/shop' }, { ref: 'globex/blog' }])).toBe('globex/blog');
  });
});

describe('searchFocusOnOpen (UX-17)', () => {
  it('focuses the search only on a fine pointer', () => {
    expect(searchFocusOnOpen(true, false)).toBe(true);
    expect(searchFocusOnOpen(true, true)).toBe(false); // touch: no on-screen keyboard until the search is tapped
    expect(searchFocusOnOpen(false, false)).toBe(false);
  });
});

describe('renaming and deleting a project', () => {
  it('renameRef: the full new name, with the client when there is one', () => {
    expect(renameRef({ customer: { slug: 'acme' } }, 'eshop')).toBe('acme/eshop');
    expect(renameRef({ customer: null }, 'eshop')).toBe('eshop');
  });

  it('deleteConfirmed: exact match, no trimming', () => {
    expect(deleteConfirmed('acme/shop', 'acme/shop')).toBe(true);
    for (const typed of ['acme/shop ', 'Acme/shop', 'shop', '']) expect(deleteConfirmed(typed, 'acme/shop')).toBe(false);
  });

  it('rememberedAfterRename: follows the renamed project only', () => {
    expect(rememberedAfterRename('acme/shop', 'acme/shop', 'acme/eshop')).toBe('acme/eshop');
    expect(rememberedAfterRename('globex/web', 'acme/shop', 'acme/eshop')).toBe('globex/web');
    expect(rememberedAfterRename(null, 'acme/shop', 'acme/eshop')).toBeNull();
  });

  it('deleteImpactLine: every counted item with its plural, in both languages', () => {
    const counts = { manifests: 1, snapshots: 3, vaultValues: 5, deployTokens: 2, personalTokens: 0, grants: 1, approvals: 4 };
    expect(deleteImpactLine(counts, (k, p) => translate('sk', k, p))).toBe('Zanikne: 1 verzia · 3 snímky · 5 hodnôt vo vaulte · 2 deploy tokeny · 0 osobných tokenov · 1 prístup · 4 čakajúce schválenia');
    expect(deleteImpactLine(counts, (k, p) => translate('en', k, p))).toBe('Removed: 1 version · 3 snapshots · 5 vault values · 2 deploy tokens · 0 personal tokens · 1 grant · 4 pending approvals');
  });
});
