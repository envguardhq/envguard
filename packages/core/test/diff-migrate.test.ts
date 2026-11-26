import { describe, expect, it } from 'vitest';
import { applyMigrations, getValue, parse, renameKey, serialize } from '../src/index.js';
import { manifest } from './helpers.js';

const schema = `
C: { kind: string }
SMTP_HOST: { kind: string }
$migrations:
  - { since: 1.30.0, remove: LEGACY_CACHE, reason: Replaced by Redis }
  - { since: 1.2.0, rename: B, to: C }
  - { since: 1.1.0, rename: A, to: B }
  - { since: 1.18.0, rename: MAIL_HOST, to: SMTP_HOST }
`;

describe('renameKey', () => {
  it('renames every occurrence in place, keeping export, spacing, comments and line ending', () => {
    expect(serialize(renameKey(parse('# c\r\nexport  OLD = v # n\r\nOLD=w\r\n'), 'OLD', 'NEW'))).toBe('# c\r\nexport  NEW = v # n\r\nNEW=w\r\n');
  });
});

describe('applyMigrations', () => {
  it('applies steps in semver order, following chains, and comments out removed keys', async () => {
    const m = await manifest(schema, '1.30.0');
    const { doc, applied } = applyMigrations(m, parse('A=1\nMAIL_HOST=mail\nLEGACY_CACHE=memcached://x\n'));
    expect(serialize(doc)).toBe(
      'C=1\nSMTP_HOST=mail\n# [envguard] deprecated since 1.30.0: Replaced by Redis\n# LEGACY_CACHE=memcached://x\n',
    );
    expect(applied).toEqual([
      { type: 'rename', from: 'A', to: 'B', since: '1.1.0' },
      { type: 'rename', from: 'B', to: 'C', since: '1.2.0' },
      { type: 'rename', from: 'MAIL_HOST', to: 'SMTP_HOST', since: '1.18.0' },
      { type: 'remove', key: 'LEGACY_CACHE', since: '1.30.0', action: 'comment' },
    ]);
  });

  it('can remove or keep deprecated keys instead', async () => {
    const m = await manifest(schema, '1.30.0');
    expect(serialize(applyMigrations(m, parse('LEGACY_CACHE=x\nC=1\n'), { removed: 'remove' }).doc)).toBe('C=1\n');
    expect(serialize(applyMigrations(m, parse('LEGACY_CACHE=x\nC=1\n'), { removed: 'keep' }).doc)).toBe('LEGACY_CACHE=x\nC=1\n');
  });

  it('only applies steps after the starting version (header or option)', async () => {
    const m = await manifest(schema, '1.30.0');
    const text = '# envguard: version=1.1.0\nB=1\nA=0\n';
    expect(serialize(applyMigrations(m, parse(text)).doc)).toBe('# envguard: version=1.1.0\nC=1\nA=0\n');
    expect(applyMigrations(m, parse(text), { fromVersion: '1.30.0' }).applied).toEqual([]);
  });

  it('does not rename onto an existing key', async () => {
    const m = await manifest(schema, '1.30.0');
    const { doc, applied } = applyMigrations(m, parse('MAIL_HOST=old\nSMTP_HOST=new\n'));
    expect(getValue(doc, 'SMTP_HOST')).toBe('new');
    expect(getValue(doc, 'MAIL_HOST')).toBe('old');
    expect(applied).toEqual([]);
  });
});

describe('renameKey regressions', () => {
  it.each([
    ['export port=1\n', 'port', 'PORT', 'export PORT=1\n'],
    ['export e=1\n', 'e', 'E', 'export E=1\n'],
    ['  export   x = 1\n', 'x', 'Y', '  export   Y = 1\n'],
    ['export=1\n', 'export', 'EXPORTED', 'EXPORTED=1\n'],
    ['export export=1\n', 'export', 'E', 'export E=1\n'],
  ])('%j: %s → %s', (text, from, to, expected) => {
    expect(serialize(renameKey(parse(text), from, to))).toBe(expected);
  });
});
