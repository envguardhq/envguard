#!/usr/bin/env node
// The GitHub Release body (.github/workflows/release.yml): the commit subjects since the previous release, grouped by
// their prefix (web: … → Web UI). We push to main without pull requests, so GitHub's --generate-notes has nothing to list.
// node scripts/release-notes.mjs v1.2.3 → stdout. Needs the tags (checkout with fetch-depth: 0).
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const SECTIONS = [
  ['Web UI', ['web']],
  ['CLI', ['cli', 'core']],
  ['Server', ['server']],
  ['Enterprise', ['ee']],
  ['Docs and website', ['docs', 'site', 'readme']],
];
const SKIP = ['test'];
/** the version commits (the workflow's and bump-version's) – other release: commits are listed */
const VERSION_COMMIT = /^release: (v|version )\d/;

export function releaseNotes(subjects, prev, tag) {
  const groups = new Map([...SECTIONS.map(([title]) => [title, []]), ['Other', []]]);
  for (const line of subjects) {
    const subject = line.replace(/\s*\[skip ci\]/g, '').trim();
    const m = subject.match(/^([A-Za-z]+)(?:\s*,\s*[A-Za-z]+)*:\s*(.+)$/); // "server, ee: …" goes by its first prefix
    const prefix = m?.[1].toLowerCase();
    if (/^Merge /.test(subject) || VERSION_COMMIT.test(subject) || SKIP.includes(prefix)) continue;
    const section = SECTIONS.find(([, prefixes]) => prefixes.includes(prefix));
    groups.get(section ? section[0] : 'Other').push(section ? m[2] : subject);
  }
  const body = [...groups].filter(([, items]) => items.length).map(([title, items]) => `## ${title}\n\n${items.map((x) => `- ${x}`).join('\n')}\n`);
  const compare = `**Full Changelog**: https://github.com/envguardhq/envguard/compare/${prev}...${tag}`;
  return `${body.length ? body.join('\n') : 'Maintenance release – no user-facing changes.\n'}\n${compare}\n`;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const tag = process.argv[2];
  if (!/^v\d+\.\d+\.\d+/.test(tag ?? '')) throw new Error('usage: node scripts/release-notes.mjs vX.Y.Z');
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  const prev = git('describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*', `${tag}^`);
  // oldest first, as they happened
  process.stdout.write(releaseNotes(git('log', '--reverse', '--format=%s', `${prev}..${tag}`).split('\n').filter(Boolean), prev, tag));
}
