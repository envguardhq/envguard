import { describe, expect, it } from 'vitest';
// @ts-expect-error – plain .mjs script without types
import { releaseNotes } from './release-notes.mjs';

const compare = '**Full Changelog**: https://github.com/envguardhq/envguard/compare/v1.1.0...v1.1.1';

describe('releaseNotes (GitHub Release body from the commit subjects since the previous release)', () => {
  it('groups by the subject prefix, in a fixed order, without the prefix', () => {
    const subjects = ['docs: a guide', 'web: a menu', 'cli: a flag', 'server, ee: a route', 'ee: a grant', 'core: a parser fix', 'site: a page'];
    expect(releaseNotes(subjects, 'v1.1.0', 'v1.1.1')).toBe(
      ['## Web UI', '', '- a menu', '', '## CLI', '', '- a flag', '- a parser fix', '', '## Server', '', '- a route', '', '## Enterprise', '', '- a grant', '', '## Docs and website', '', '- a guide', '- a page', '', compare, ''].join('\n'),
    );
  });

  it('leaves out version, test and merge commits and [skip ci]; an unknown prefix goes under Other', () => {
    const subjects = ['release: v1.1.1 [skip ci]', 'release: version 1.1.0 (clients)', 'test: close clones', "Merge branch 'site'", 'README: links [skip ci]', 'ci: cache', 'release: the npm page'];
    expect(releaseNotes(subjects, 'v1.1.0', 'v1.1.1')).toBe(['## Docs and website', '', '- links', '', '## Other', '', '- ci: cache', '- release: the npm page', '', compare, ''].join('\n'));
  });

  it('nothing for users: says so', () => {
    expect(releaseNotes(['test: faster', 'release: v1.1.1'], 'v1.1.0', 'v1.1.1')).toBe(`Maintenance release – no user-facing changes.\n\n${compare}\n`);
  });
});
