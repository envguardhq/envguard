#!/usr/bin/env node
// Which version a push to main releases (.github/workflows/release.yml). Source of truth: "version" in the root package.json.
//  - not released yet (no tag v<version>) → release it as it is: a minor / major bump is set by hand
//    (node scripts/bump-version.mjs 0.2.0) and must be above the latest release;
//  - already released → the next patch after the highest release (the workflow runs bump-version and commits it).
// Prints version=… and bump=true|false for $GITHUB_OUTPUT.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

function compare(a, b) {
  const [, ...x] = a.match(SEMVER);
  const [, ...y] = b.match(SEMVER);
  for (let i = 0; i < 3; i++) if (+x[i] !== +y[i]) return +x[i] - +y[i];
  if (!x[3] || !y[3]) return (x[3] ? -1 : 0) - (y[3] ? -1 : 0); // 1.0.0-rc.1 < 1.0.0
  return x[3].localeCompare(y[3], 'en', { numeric: true });
}

export function nextVersion(current, tags) {
  if (!SEMVER.test(current)) throw new Error(`package.json version "${current}" is not a version (X.Y.Z or X.Y.Z-pre)`);
  const released = tags.map((t) => t.replace(/^v/, '')).filter((v) => SEMVER.test(v)).sort(compare);
  const latest = released.at(-1);
  if (!released.includes(current)) {
    if (latest && compare(current, latest) <= 0) throw new Error(`version ${current} is not above the latest release ${latest}`);
    return { version: current, bump: false };
  }
  const [, major, minor, patch, pre] = latest.match(SEMVER);
  if (pre) throw new Error(`the latest release ${latest} is a pre-release – set the next version by hand: node scripts/bump-version.mjs <version>`);
  return { version: `${major}.${minor}.${+patch + 1}`, bump: true };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const tags = execFileSync('git', ['tag', '--list', 'v*'], { encoding: 'utf8' }).split('\n').filter(Boolean);
  try {
    const next = nextVersion(version, tags);
    console.log(`version=${next.version}\nbump=${next.bump}`);
  } catch (e) {
    console.error(`::error::${e.message}`);
    process.exit(1);
  }
}
