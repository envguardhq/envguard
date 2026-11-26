import { describe, expect, it } from 'vitest';
import { compareVersions, isVersion, loadSchema } from '../src/index.js';

const problems = (yaml: string) => {
  const r = loadSchema(yaml);
  return { errors: r.errors.map((e) => `${e.line}:${e.path}: ${e.message}`), warnings: r.warnings.map((e) => `${e.line}:${e.path}: ${e.message}`) };
};

describe('$migrations', () => {
  it('loads rename and remove steps', () => {
    const { schema, errors } = loadSchema(`
SMTP_HOST: { kind: string }
$migrations:
  - { since: 1.18.0, rename: MAIL_HOST, to: SMTP_HOST }
  - { since: 1.30.0, remove: LEGACY_CACHE, reason: Replaced by Redis }
`);
    expect(errors).toEqual([]);
    expect(schema.migrations).toEqual([
      { since: '1.18.0', rename: 'MAIL_HOST', to: 'SMTP_HOST' },
      { since: '1.30.0', remove: 'LEGACY_CACHE', reason: 'Replaced by Redis' },
    ]);
  });

  it('validates every step with line numbers', () => {
    expect(
      problems(`$migrations:
  - { since: 1.30, remove: A }
  - { rename: B, to: C }
  - { since: 1.2.0, rename: B }
  - { since: 1.2.0, drop: X }
  - { since: 1.2.0, remove: X, to: Y }
  - just text
`).errors,
    ).toEqual([
      '2:$migrations[0].since: Write the version as a string, e.g. "1.30" (YAML reads 1.30 as the number 1.3)',
      '3:$migrations[1]: Missing "since"',
      '4:$migrations[2]: A rename needs "to"',
      '5:$migrations[3]: Expected either rename + to, or remove',
      '6:$migrations[4].to: Unknown field "to" (allowed: since, remove, reason)',
      '7:$migrations[5]: Expected a map like { since: 1.2.0, rename: OLD, to: NEW }',
    ]);
  });

  it('requires a list and valid versions and names', () => {
    expect(problems('$migrations: {}\n').errors).toEqual(['1:$migrations: Expected a list of migration steps']);
    expect(problems('$migrations:\n  - { since: next, remove: A }\n').errors).toEqual([
      '2:$migrations[0].since: Expected a version like 1.30.0',
    ]);
    expect(problems('$migrations:\n  - { since: 1.0.0, rename: a-b, to: C }\n').errors).toEqual([
      '2:$migrations[0].rename: Invalid variable name (use letters, digits and _; must not start with a digit)',
    ]);
  });

  it('warns when a rename target is not in the schema', () => {
    expect(problems('$migrations:\n  - { since: 1.0.0, rename: A, to: B }\n').warnings).toEqual([
      '2:$migrations[0].to: B is not defined in this schema',
    ]);
  });
});

describe('versions', () => {
  it('sorts by semver, not alphabetically', () => {
    expect(['1.30.0', '1.4.0', '1.2', '1.10.1', '1.2.0-rc.1', '2.0.0'].sort(compareVersions)).toEqual([
      '1.2.0-rc.1', '1.2', '1.4.0', '1.10.1', '1.30.0', '2.0.0',
    ]);
    expect(compareVersions('1.2', '1.2.0')).toBe(0);
    expect(compareVersions('v1.3.0', '1.2.9')).toBeGreaterThan(0);
  });

  it('orders prereleases', () => {
    expect(compareVersions('1.0.0-alpha', '1.0.0-beta')).toBeLessThan(0);
    expect(compareVersions('1.0.0-rc.2', '1.0.0-rc.10')).toBeLessThan(0);
  });

  it('recognises versions', () => {
    expect(['1', '1.2', '1.30.0', 'v2.0.0', '1.0.0-rc.1', '1.0.0+build.5'].every(isVersion)).toBe(true);
    expect(['next', '1.2.3.4', '', 'x1.2'].some(isVersion)).toBe(false);
  });
});
