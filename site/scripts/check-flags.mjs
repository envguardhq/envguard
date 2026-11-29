#!/usr/bin/env node
/**
 * Docs ↔ CLI drift check. Every `envguard <cmd> …` (or `npx @envguardhq/cli <cmd> …`) in a docs code block or inline
 * code span, or anywhere in a page under src/pages/ (home, security, pricing), must name a real command, and each of its --flags must appear in `envguard <cmd> --help`. Every flag of
 * every command must also be documented in reference/cli.mdx. Needs the built CLI (root `pnpm build`).
 * Usage: node site/scripts/check-flags.mjs   (exit 0 = no drift, 1 = drift, 2 = setup problem)
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const siteDir = fileURLToPath(new URL('..', import.meta.url));
const cli = join(siteDir, '..', 'packages', 'cli', 'dist', 'index.js');
const docsDir = join(siteDir, 'src', 'content', 'docs');
const pagesDir = join(siteDir, 'src', 'pages');
if (!existsSync(cli)) {
  console.error(`CLI not built: ${cli} (run pnpm build at the repo root)`);
  process.exit(2);
}

const run = (args) => execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
const flagsIn = (text) => new Set(text.match(/--[a-z][a-z0-9-]*/g) ?? []);

const top = run(['--help']);
const commands = new Set([...top.split('Commands:')[1].matchAll(/^ {2}([a-z]+)\s/gm)].map((m) => m[1]));
const SUBCOMMANDS = { schema: 'lint', config: 'list' };
const helpCache = new Map();
const helpFor = (cmd) => {
  if (!helpCache.has(cmd)) helpCache.set(cmd, flagsIn(run([...cmd.split(' '), '--help'])));
  return helpCache.get(cmd);
};
const GLOBAL_FLAGS = new Set(['--help', '--version']);

/** Code from fenced blocks and inline spans, with the line it starts on; `\` continuations joined. */
function codeOf(text) {
  const out = [];
  const lines = text.split('\n');
  let fence = null;
  let block = [];
  lines.forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) {
      if (fence === null) {
        fence = i + 1;
        block = [];
      } else {
        out.push({ line: fence + 1, code: block.join('\n').replace(/\\\n\s*/g, ' ') });
        fence = null;
      }
      return;
    }
    if (fence !== null) block.push(line);
    else for (const m of line.matchAll(/`([^`]+)`/g)) out.push({ line: i + 1, code: m[1] });
  });
  return out;
}

/** An .astro page: every line (commands sit in template literals, `{ text: '$ envguard …' }`, <code>, attributes);
 *  a template literal's `\\` continuation is joined; quotes and tag brackets become spaces so they end no token. */
function astroCode(text) {
  return text.split('\n').map((code, i) => ({ line: i + 1, code })).reduce((out, l) => {
    const prev = out.at(-1);
    if (prev?.code.endsWith('\\\\')) prev.code = prev.code.slice(0, -2) + ' ' + l.code.trim();
    else out.push(l);
    return out;
  }, []).map(({ line, code }) => ({ line, code: code.replace(/[<>"'`]/g, ' ') }));
}

const STOP = /^(\||\|\||&&|;|\)|>|<|2>|#.*)$/;
/** Every `envguard <word>` (or `npx @envguardhq/cli <word>`) on a line, wherever it stands (YAML `run:`, `- `, `VAR=1 …`). */
const INVOCATION = /(?<![\w./-])(?:envguard|npx\s+(?:--yes\s+)?@envguardhq\/cli(?:@\S+)?)[ \t]+(?=(\S[^\n]*))/g;
/** Command position: line start, after a shell operator, a case arm `3|4)`, then/do/else, or a YAML `run:` / `- `. */
const COMMAND_POSITION = /(?:^\s*|[;&|(]\s*|\)\s+|\b(?:then|do|else)\s+|^\s*(?:-\s+|run:\s+|-\s+run:\s+))$/;

const problems = [];
let checked = 0;
const files = readdirSync(docsDir, { recursive: true }).filter((f) => /\.mdx?$/.test(f));
const pages = readdirSync(pagesDir, { recursive: true }).filter((f) => f.endsWith('.astro'));
const sources = [
  ...files.map((file) => ({ file, code: codeOf(readFileSync(join(docsDir, file), 'utf8')) })),
  ...pages.map((file) => ({ file: `pages/${file}`, code: astroCode(readFileSync(join(pagesDir, file), 'utf8')) })),
];
for (const { file, code: blocks } of sources) {
  for (const { line, code } of blocks) {
    for (const [offset, codeLine] of code.split('\n').entries()) {
      for (const m of codeLine.matchAll(INVOCATION)) {
        const where = `${file}:${line + offset}`;
        const commandPosition = COMMAND_POSITION.test(codeLine.slice(0, m.index));
        const tokens = [];
        for (const t of m[1].trim().split(/\s+/)) {
          if (STOP.test(t) || t.startsWith('#')) break;
          tokens.push(t.replace(/;$/, ''));
          if (t.endsWith(';')) break; // `envguard check --quiet; then …`
        }
        const [first = ''] = tokens;
        if (!commands.has(first)) {
          // outside command position this is prose or another tool's argument ("another envguard run", "-U envguard -d")
          if (!commandPosition) continue;
          if (first.startsWith('-')) {
            if (!GLOBAL_FLAGS.has(first)) problems.push(`${where}: envguard ${first} is not a global flag`);
            checked++;
          } else if (/^[a-z]+$/.test(first)) problems.push(`${where}: unknown command envguard ${first}`);
          continue;
        }
        const sub = SUBCOMMANDS[first] && tokens[1] === SUBCOMMANDS[first] ? `${first} ${tokens[1]}` : first;
        const known = helpFor(sub);
        for (const t of tokens.slice(1)) {
          const flag = /^--[a-z][a-z0-9-]*/.exec(t)?.[0];
          if (flag && flag !== '--help' && !known.has(flag)) problems.push(`${where}: envguard ${sub} has no ${flag}`);
        }
        checked++;
      }
    }
  }
}

// completeness: every flag of every command is documented in the CLI reference
// (each command has its own `## envguard <cmd>` section; flags are looked up in that section only)
const reference = readFileSync(join(docsDir, 'docs', 'reference', 'cli.mdx'), 'utf8');
for (const cmd of commands) {
  const name = SUBCOMMANDS[cmd] ? `${cmd} ${SUBCOMMANDS[cmd]}` : cmd;
  const section = reference.split(/\n(?=## )/).find((s) => s.startsWith(`## envguard ${name}\n`));
  if (!section) {
    problems.push(`reference/cli.mdx: no "## envguard ${name}" section`);
    continue;
  }
  const documented = flagsIn(section);
  for (const flag of helpFor(name)) {
    if (flag !== '--help' && !documented.has(flag)) problems.push(`reference/cli.mdx: envguard ${name} ${flag} is not documented`);
  }
  // and the other way: a flag in the section (tables, prose) that the command does not have
  for (const flag of documented) {
    if (!helpFor(name).has(flag)) problems.push(`reference/cli.mdx: envguard ${name} has no ${flag} (documented in its section)`);
  }
}

// flags in prose and tables elsewhere: an inline span (docs) or <code> (pages) that starts with a flag (`--port 4870`) must be a flag of some command
const allFlags = new Set([...GLOBAL_FLAGS, ...[...commands].flatMap((c) => [...helpFor(SUBCOMMANDS[c] ? `${c} ${SUBCOMMANDS[c]}` : c)])]);
for (const file of files) {
  readFileSync(join(docsDir, file), 'utf8').split('\n').forEach((text, i) => {
    for (const m of text.matchAll(/`(--[a-z][a-z0-9-]*)[^`]*`/g)) {
      if (!allFlags.has(m[1])) problems.push(`${file}:${i + 1}: ${m[1]} is not a flag of any envguard command`);
    }
  });
}
for (const file of pages) {
  readFileSync(join(pagesDir, file), 'utf8').split('\n').forEach((text, i) => {
    for (const m of text.matchAll(/<code>(--[a-z][a-z0-9-]*)/g)) {
      if (!allFlags.has(m[1])) problems.push(`pages/${file}:${i + 1}: ${m[1]} is not a flag of any envguard command`);
    }
  });
}

if (checked === 0) problems.push('no envguard invocations found in the docs – the check would be vacuous');
if (problems.length) {
  console.error(`Docs ↔ CLI drift (${problems.length}):\n${problems.map((p) => `  ${p}`).join('\n')}`);
  process.exit(1);
}
console.log(`check-flags: ${checked} envguard invocations in ${files.length} docs files and ${pages.length} pages match the CLI --help`);
