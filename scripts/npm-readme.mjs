#!/usr/bin/env node
// The npm page of @envguardhq/cli shows the repository README (.github/workflows/release.yml, before pack):
// node scripts/npm-readme.mjs v1.2.3 → packages/cli/README.md. npm cannot resolve the README's relative paths, so they
// point at the release tag: images on raw.githubusercontent.com, other files on github.com. Anchors and URLs stay.
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const REPO = 'envguardhq/envguard';
const IMAGE = /\.(svg|png|jpe?g|gif|webp)$/i;

export function npmReadme(text, ref) {
  const absolute = (path) =>
    /^([a-z][a-z0-9+.-]*:|#)/i.test(path) ? path : IMAGE.test(path) ? `https://raw.githubusercontent.com/${REPO}/${ref}/${path}` : `https://github.com/${REPO}/blob/${ref}/${path}`;
  return text
    .replace(/(\]\()([^)\s]+)(\))/g, (_, a, path, b) => a + absolute(path) + b) // [text](path), ![alt](path)
    .replace(/((?:src|href)=")([^"]+)(")/g, (_, a, path, b) => a + absolute(path) + b); // <img src>, <a href>
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const ref = process.argv[2];
  if (!/^v\d+\.\d+\.\d+/.test(ref ?? '')) throw new Error('usage: node scripts/npm-readme.mjs vX.Y.Z');
  const root = new URL('../', import.meta.url);
  writeFileSync(new URL('packages/cli/README.md', root), npmReadme(readFileSync(new URL('README.md', root), 'utf8'), ref));
}
