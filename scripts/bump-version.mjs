#!/usr/bin/env node
// One version for the whole repo (source of truth: the root package.json): node scripts/bump-version.mjs 1.2.3
// Rewrites only the version strings, so formatting (and unrelated edits) stay untouched.
import { readFileSync, writeFileSync } from 'node:fs';

const v = process.argv[2];
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(v ?? '')) {
  console.error('usage: node scripts/bump-version.mjs <semver, e.g. 1.2.3 or 1.2.3-rc.1>');
  process.exit(2);
}
const edits = [
  ...['.', 'packages/core', 'packages/cli', 'packages/server', 'packages/web', 'ee/server'].map((d) => [
    `${d}/package.json`,
    /("version":\s*")[^"]*(")/,
  ]),
  ['packages/cli/src/version.ts', /(VERSION = ')[^']*(')/],
  ['packages/server/src/version.ts', /(VERSION = ')[^']*(')/],
];
for (const [file, re] of edits) {
  const src = readFileSync(file, 'utf8');
  if (!re.test(src)) throw new Error(`no version in ${file}`);
  writeFileSync(file, src.replace(re, `$1${v}$2`));
  console.log(`${file} -> ${v}`);
}
