import { describe, expect, it } from 'vitest';
import { DiffBackwardsError, diffManifests } from '../src/index.js';
import { manifest } from './helpers.js';

const v12 = `
APP_KEY: { kind: secret, generate: base64:32 }
MAIL_HOST: { kind: string }
LEGACY_CACHE: { kind: url }
SESSION_TTL: { kind: number, default: 3600 }
OLD_FLAG: { kind: boolean }
`;
const v130 = `
APP_KEY: { kind: secret, generate: base64:32 }
SMTP_HOST: { kind: string }
SESSION_TTL: { kind: number, default: 7200, min: 300 }
MAILER: { kind: select, options: [smtp, ses], default: smtp, since: 1.30.0 }
$migrations:
  - { since: 1.18.0, rename: MAIL_HOST, to: SMTP_HOST }
  - { since: 1.30.0, remove: LEGACY_CACHE, reason: Replaced by Redis }
`;

describe('diffManifests', () => {
  it('classifies added, changed, renamed and removed variables', async () => {
    const d = diffManifests(await manifest(v12, '1.2.0'), await manifest(v130, '1.30.0'));
    expect(d.fromVersion).toBe('1.2.0');
    expect(d.toVersion).toBe('1.30.0');
    expect(d.changes).toEqual([
      { key: 'MAILER', type: 'added', kind: 'select' },
      { key: 'SESSION_TTL', type: 'changed', kind: 'number', fields: [
        { field: 'default', before: 3600, after: 7200 },
        { field: 'min', before: undefined, after: 300 },
      ] },
      { key: 'SMTP_HOST', type: 'renamed', kind: 'string', from: 'MAIL_HOST', since: '1.18.0' },
      { key: 'LEGACY_CACHE', type: 'removed', kind: 'url', reason: 'Replaced by Redis', since: '1.30.0' },
      { key: 'OLD_FLAG', type: 'removed', kind: 'boolean' },
    ]);
    expect(d.summary).toEqual({ added: 1, changed: 1, renamed: 1, removed: 2, unchanged: 1 });
  });

  it('only uses migrations between the two versions', async () => {
    const from = await manifest('SMTP_HOST: { kind: string }\nMAIL_HOST: { kind: string }\n', '1.20.0');
    const d = diffManifests(from, await manifest(v130, '1.30.0'));
    expect(d.changes.find((c) => c.key === 'MAIL_HOST')).toMatchObject({ type: 'removed' });
    expect(d.changes.some((c) => c.type === 'renamed')).toBe(false);
  });

  it('follows rename chains across versions', async () => {
    const from = await manifest('A: { kind: string }\n', '1.0.0');
    const to = await manifest('C: { kind: string }\n$migrations:\n  - { since: 1.1.0, rename: A, to: B }\n  - { since: 1.2.0, rename: B, to: C }\n', '1.2.0');
    expect(diffManifests(from, to).changes).toEqual([{ key: 'C', type: 'renamed', kind: 'string', from: 'A', since: '1.2.0' }]);
  });

  it('reports a renamed variable whose spec also changed', async () => {
    const from = await manifest('A: { kind: string }\n', '1.0.0');
    const to = await manifest('B: { kind: url }\n$migrations:\n  - { since: 1.1.0, rename: A, to: B }\n', '1.1.0');
    expect(diffManifests(from, to).changes).toEqual([
      { key: 'B', type: 'renamed', kind: 'url', from: 'A', since: '1.1.0', fields: [{ field: 'kind', before: 'string', after: 'url' }] },
    ]);
  });

  it('refuses to diff backwards', async () => {
    const [newer, older] = [await manifest(v130, '1.30.0'), await manifest(v12, '1.2.0')];
    expect(() => diffManifests(newer, older)).toThrow(DiffBackwardsError);
    try {
      diffManifests(newer, older);
    } catch (e) {
      // a stable code for UIs; no CLI flags in the message (the CLI adds its own hint)
      expect(e).toMatchObject({ name: 'DiffBackwardsError', code: 'diff_backwards', from: '1.30.0', to: '1.2.0', message: 'Cannot diff backwards: 1.30.0 is newer than 1.2.0' });
    }
  });

  it('returns no changes for identical manifests', async () => {
    const m = await manifest(v130, '1.30.0');
    expect(diffManifests(m, m).changes).toEqual([]);
  });
});
