#!/usr/bin/env node
/**
 * Runs every example in site/examples/<slug>/ against the real CLI, so the Examples pages cannot go stale.
 * Per example: copy the directory to a temp dir (`*.before` → without the suffix), HOME = that dir, NO_COLOR=1, no
 * inherited ENVGUARD_* variables; run each step of example.json and compare its exit code, stdout and files. No secret
 * (example.json `secrets`, plus every value of a secret / generated / vault variable read back from the env files)
 * may appear in stdout or stderr. Every command must also appear verbatim on the example's docs page.
 * An example with `"needsServer": true` runs only when ENVGUARD_URL (and ENVGUARD_TOKEN) are set; otherwise it is skipped
 * with a message (its commands are still checked against its page). Running it reports a snapshot of its `prod` to that
 * server, as every sync does. Needs the built CLI (root `pnpm build`).
 * Usage: node site/scripts/check-examples.mjs [--print] [slug…]
 *   --print  show each command's output and each checked file (temp dir shown as /home/me/<slug>, secret values as
 *            <secret>) – the source for the pages' output blocks
 * Exit 0 = all ran as documented, 1 = a mismatch, 2 = setup problem.
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const siteDir = fileURLToPath(new URL('..', import.meta.url));
const cli = join(siteDir, '..', 'packages', 'cli', 'dist', 'index.js');
const examplesDir = join(siteDir, 'examples');
const pagesDir = join(siteDir, 'src', 'content', 'docs', 'docs', 'examples');
if (!existsSync(cli)) {
  console.error(`CLI not built: ${cli} (run pnpm build at the repo root)`);
  process.exit(2);
}

const args = process.argv.slice(2);
const print = args.includes('--print');
const only = args.filter((a) => !a.startsWith('--'));
const server = process.env.ENVGUARD_URL;
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('ENVGUARD_')));

const STEP_TIMEOUT = 60_000; // a step that waits for input must fail, not hang CI
const filesIn = (dir) => readdirSync(dir, { recursive: true }).map((f) => join(dir, f));

/** Values of secret, generated and vault variables (keys from the manifests in `dir`) as written in its env files. */
function secretValues(dir) {
  const keys = new Set();
  for (const f of filesIn(dir).filter((f) => /manifest[^/]*\.json$/.test(f))) {
    for (const [k, v] of Object.entries(JSON.parse(readFileSync(f, 'utf8')).vars ?? {})) {
      if (v.kind === 'secret' || v.generate || String(v.source ?? '').startsWith('vault:')) keys.add(k);
    }
  }
  const values = [];
  for (const f of filesIn(dir).filter((f) => /(^|\.)env$/.test(basename(f)))) {
    for (const line of readFileSync(f, 'utf8').split('\n')) {
      const m = /^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=\s*(.*)$/.exec(line);
      if (!m || !keys.has(m[1])) continue;
      const raw = m[2];
      const value = /^["']/.test(raw) ? raw.slice(1, raw.indexOf(raw[0], 1)) : raw.replace(/\s+#.*$/, '').trim();
      if (value) values.push(value);
    }
  }
  return values;
}

const failures = [];
let ran = 0;
const slugs = readdirSync(examplesDir).filter((s) => existsSync(join(examplesDir, s, 'example.json'))).sort();
for (const slug of slugs.filter((s) => !only.length || only.includes(s))) {
  const example = JSON.parse(readFileSync(join(examplesDir, slug, 'example.json'), 'utf8'));
  const page = join(pagesDir, `${slug}.mdx`);
  const pageText = existsSync(page) ? readFileSync(page, 'utf8') : '';
  const offPage = example.steps.map((s, i) => [i + 1, `envguard ${s.args.join(' ')}`]).filter(([, c]) => !pageText.includes(c));
  if (!pageText) failures.push(`${slug}: no docs page ${page}`);
  else for (const [n, c] of offPage) failures.push(`${slug} step ${n} (${c}): not on the docs page ${slug}.mdx`);
  if (example.needsServer && !server) {
    console.log(`- ${slug}: skipped (needs server) – set ENVGUARD_URL and ENVGUARD_TOKEN to run it`);
    continue;
  }

  const work = realpathSync(mkdtempSync(join(tmpdir(), `envguard-example-${slug}-`)));
  cpSync(join(examplesDir, slug), work, { recursive: true, filter: (f) => basename(f) !== 'example.json' });
  for (const f of filesIn(work).filter((f) => f.endsWith('.before'))) renameSync(f, f.slice(0, -'.before'.length));
  const env = { ...baseEnv, HOME: work, NO_COLOR: '1' };
  if (example.needsServer) Object.assign(env, { ENVGUARD_REGISTRY: server }, process.env.ENVGUARD_TOKEN ? { ENVGUARD_TOKEN: process.env.ENVGUARD_TOKEN } : {});

  const secrets = new Set([...(example.secrets ?? []), ...secretValues(work)]);
  let output = '';
  let shown = '';
  let ok = offPage.length === 0;
  for (const [i, step] of example.steps.entries()) {
    const command = `envguard ${step.args.join(' ')}`;
    const where = `${slug} step ${i + 1} (${command})`;
    const problems = [];
    const r = spawnSync(process.execPath, [cli, ...step.args], { cwd: work, env, encoding: 'utf8', timeout: STEP_TIMEOUT });
    r.stdout ??= '';
    r.stderr ??= '';
    output += r.stdout + r.stderr;
    shown += `\n$ ${command}\n${(r.stdout + r.stderr).replaceAll(work, `/home/me/${slug}`)}[exit ${r.status}]\n`;
    if (r.status === null) problems.push(r.error?.code === 'ETIMEDOUT' ? `timed out after ${STEP_TIMEOUT / 1000} s (waiting for input?)` : `did not finish: ${r.error?.message ?? `killed by ${r.signal}`}`);
    else if (r.status !== step.exit) problems.push(`exit ${r.status}, expected ${step.exit}`);
    for (const t of step.stdoutIncludes ?? []) if (!r.stdout.includes(t)) problems.push(`stdout lacks ${JSON.stringify(t)}`);
    if (step.fileIncludes) {
      const file = join(work, step.fileIncludes.path);
      const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
      for (const t of step.fileIncludes.text) if (!text.includes(t)) problems.push(`${step.fileIncludes.path} lacks ${JSON.stringify(t)}`);
      shown += `--- ${step.fileIncludes.path}\n${text}`;
    }
    for (const v of secretValues(work)) secrets.add(v);
    if (problems.length) {
      // the failing step's output is shown, unless a secret leaked into the output so far
      const leaks = [...secrets].some((s) => output.includes(s));
      failures.push(`${where}: ${problems.join('; ')}${leaks ? '' : `\n${(r.stdout + r.stderr).replace(/^/gm, '    ')}`}`);
      ok = false;
      break;
    }
  }
  // a secret is never named in the message – only that one leaked
  if ([...secrets].some((s) => output.includes(s))) {
    failures.push(`${slug}: a secret value appears in the CLI output`);
    ok = false;
  } else if (print) console.log([...secrets].reduce((text, secret) => text.replaceAll(secret, '<secret>'), shown)); // file contents: secrets masked
  rmSync(work, { recursive: true, force: true });
  ran++;
  console.log(`${ok ? '✓' : '✗'} ${slug}: ${example.steps.length} steps`);
}

if (ran === 0) failures.push('no example ran – the check would be vacuous');
if (failures.length) {
  console.error(`\nExamples ↔ CLI drift (${failures.length}):\n${failures.map((f) => `  ${f}`).join('\n')}`);
  process.exit(1);
}
console.log(`check-examples: ${ran} examples ran as documented`);
