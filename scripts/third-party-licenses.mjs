#!/usr/bin/env node
// node scripts/third-party-licenses.mjs <out-file>
// Writes the licence texts of every production dependency of the workspace (pnpm -r licenses list --prod) to one file.
// It ships with the web build (packages/cli/dist/web → npm package, envguard ui, server image) and with the CLI binaries.
// Fails on a licence outside the allowlist: the core is AGPL-3.0-only and takes only compatible licences (CLAUDE.md).
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ALLOWED = new Set(['MIT', 'MIT-0', 'ISC', '0BSD', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', 'OFL-1.1', 'Unlicense', 'CC0-1.0', 'BlueOak-1.0.0']);
const out = process.argv[2];
if (!out) {
  console.error('usage: node scripts/third-party-licenses.mjs <out-file>');
  process.exit(2);
}
const root = fileURLToPath(new URL('..', import.meta.url));
const byLicence = JSON.parse(execFileSync('pnpm', ['-r', 'licenses', 'list', '--prod', '--json'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }));

/** "(MIT OR Apache-2.0)" → allowed if one option is; "MIT AND BSD-3-Clause" → allowed if all are. */
function allowed(expr) {
  const e = expr.replace(/[()]/g, '').trim();
  return / AND /.test(e) ? e.split(' AND ').every((l) => ALLOWED.has(l.trim())) : e.split(' OR ').some((l) => ALLOWED.has(l.trim()));
}

const packages = [];
const refused = [];
for (const [licence, list] of Object.entries(byLicence)) {
  for (const p of list) {
    if (p.name.startsWith('@envguardhq/')) continue;
    if (!allowed(licence)) refused.push(`${p.name}@${p.versions.join(',')}: ${licence}`);
    packages.push({ ...p, licence });
  }
}
if (refused.length) {
  console.error(`Licences not allowed in the AGPL core (CLAUDE.md):\n  ${refused.join('\n  ')}`);
  process.exit(1);
}

const texts = (dir) => {
  let names = [];
  try {
    names = readdirSync(dir).filter((n) => /^(licen[cs]e|copying|notice)([.-]|$)/i.test(n)).sort();
  } catch {
    return [];
  }
  return names.map((n) => readFileSync(join(dir, n), 'utf8').trim());
};

const line = '='.repeat(80);
const parts = [
  'EnvGuard includes or depends on the following third-party packages. Their licence texts follow.',
  'EnvGuard itself: core AGPL-3.0-only (LICENSE), ee/ the EnvGuard Enterprise licence (ee/LICENSE).',
  `${packages.length} packages.`,
  '',
];
for (const p of packages.sort((a, b) => a.name.localeCompare(b.name))) {
  const body = texts(p.paths[0]);
  parts.push(line, `${p.name} ${p.versions.join(', ')} – ${p.licence}${p.homepage ? ` – ${p.homepage}` : ''}`, line, '');
  parts.push(body.length ? body.join('\n\n---\n\n') : `${p.licence} (the package ships no licence file)`, '');
}
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, `${parts.join('\n')}\n`);
console.log(`${out}: ${packages.length} third-party packages`);
