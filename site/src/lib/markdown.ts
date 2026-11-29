/**
 * Docs pages as plain Markdown for AI agents: the per-page `.md` endpoints, llms.txt and llms-full.txt all go through
 * pageMarkdown(), so they cannot diverge. Built from the MDX source, not the rendered HTML: imports are dropped,
 * `?raw` files given to <Code> are inlined as fenced blocks, <ExitCodes /> becomes its table, and base-less links
 * (`/docs/…`) become absolute URLs. Anything else MDX-specific left outside code fails the build instead of leaking.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as config from '../config.ts';
import { EXIT_CODES } from '../data/exit-codes.ts';
import { SIDEBAR } from '../sidebar.ts';

/** Published path (without BASE) of a docs entry's Markdown: `docs/guides/ssh` → `docs/guides/ssh.md`, the docs root → `docs/index.md`. */
export const mdPath = (id: string) => (id === 'docs' ? 'docs/index.md' : `${id}.md`);

/** Absolute URL of a base-less site path such as `/docs/guides/ssh/#host-keys`. */
export const absoluteUrl = (path: string) => config.SITE_URL + config.withBase(path);

/** Docs entry ids in sidebar order. */
export const SIDEBAR_IDS: { label: string; ids: string[] }[] = SIDEBAR.map((group) => ({
  label: group.label,
  ids: group.items.map((item) => (typeof item === 'string' ? item : item.slug)),
}));

interface Entry {
  body?: string;
  filePath?: string;
  data: { title: string };
}

export function pageMarkdown(entry: Entry): string {
  return `# ${entry.data.title}\n\n${toMarkdown(entry.body ?? '', entry.filePath ?? '')}\n`;
}

declare const __SITE_ROOT__: string | undefined;
/** Site root, which entry.filePath is relative to. Bundled build code has no source location, so astro.config.mjs defines it; node tests use this file's. */
const SITE_ROOT = typeof __SITE_ROOT__ === 'string' ? __SITE_ROOT__ : fileURLToPath(new URL('../..', import.meta.url));

const FENCE = /^\s*(`{3,}|~{3,})/;
const IMPORT = /^import .+;\n/gm;
const CODE = /<Code\s+([^>]*?)\/>/g;
const EXIT = /<ExitCodes\s*\/>/g;
/** `<a href={CONTACT_URL}>text</a>`: a link to a constant from src/config.ts. */
const LINK_CONST = /<a href=\{(\w+)\}>([^<]*)<\/a>/g;
const EXIT_TABLE = ['| Code | Meaning |', '| --- | --- |', ...EXIT_CODES.map((e) => `| \`${e.code}\` | ${e.meaning} |`)].join('\n');

/** MDX body → Markdown. `filePath` (relative to the site root) resolves `?raw` imports. Only prose is transformed; fenced code is kept as is. */
export function toMarkdown(body: string, filePath: string): string {
  const raw = new Map<string, string>();
  const fence = (code: string, info: string) => {
    const ticks = '`'.repeat(Math.max(3, ...(code.match(/`{3,}/g) ?? []).map((t) => t.length + 1)));
    return `${ticks}${info}\n${code.trimEnd()}\n${ticks}`;
  };
  const prose = (text: string) => {
    // Imports sit in the first prose chunk, before any <Code> uses them.
    for (const m of text.matchAll(/^import (\w+) from '([^']+)\?raw';$/gm)) {
      raw.set(m[1], readFileSync(resolve(SITE_ROOT, dirname(filePath), m[2]), 'utf8'));
    }
    const unknown = text
      .replace(IMPORT, '')
      .replace(CODE, '')
      .replace(EXIT, '')
      .replace(LINK_CONST, '')
      .replace(/`[^`\n]*`/g, '')
      .match(/<[A-Z]\w*|\{|^:::/m);
    if (unknown) throw new Error(`${filePath}: MDX "${unknown[0]}" has no Markdown export (src/lib/markdown.ts)`);
    return text
      .replace(IMPORT, '')
      .replace(/\]\((\/(?!\/)[^)\s]*)\)/g, (_, path: string) => `](${absoluteUrl(path)})`)
      .replace(EXIT, EXIT_TABLE)
      .replace(LINK_CONST, (_, name: string, label: string) => {
        const url = (config as Record<string, unknown>)[name];
        if (typeof url !== 'string') throw new Error(`${filePath}: unknown link constant ${name}`);
        return `[${label}](${url})`;
      })
      // Last, so inlined files are not rewritten.
      .replace(CODE, (tag, attrs: string) => {
        const id = attrs.match(/code=\{(\w+)\}/)?.[1];
        const code = id && raw.get(id);
        if (code === undefined) throw new Error(`${filePath}: <Code> without a ?raw import: ${tag}`);
        const lang = attrs.match(/lang="([^"]*)"/)?.[1] ?? '';
        const title = attrs.match(/title="([^"]*)"/)?.[1];
        return fence(code, lang + (title ? ` title="${title}"` : ''));
      });
  };

  // Split into prose and fenced code; only prose is transformed.
  const parts: string[] = [];
  let chunk: string[] = [];
  let open: string | null = null;
  for (const line of body.split('\n')) {
    const marker = line.match(FENCE)?.[1];
    if (open === null && marker) {
      parts.push(prose(chunk.join('\n')));
      chunk = [line];
      open = marker;
    } else if (open !== null && marker && marker[0] === open[0] && marker.length >= open.length && line.trim() === marker) {
      chunk.push(line);
      parts.push(chunk.join('\n'));
      chunk = [];
      open = null;
    } else chunk.push(line);
  }
  parts.push(open === null ? prose(chunk.join('\n')) : chunk.join('\n'));
  return parts.join('\n').trim();
}
