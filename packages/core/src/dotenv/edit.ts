/**
 * Editing operations on a parsed .env document. Every function returns a new
 * document; nodes that are not touched keep their `raw` text byte for byte.
 */
import { parse, serialize, type EnvDocument, type EnvNode } from './parse.js';

export const DEFAULT_MARKER = '# envguard:default';

type Entry = Extract<EnvNode, { type: 'entry' }>;

const SAFE_UNQUOTED = /^[A-Za-z0-9_\-.\/:@%+,=~]*$/;

/** Chooses quoting so that parse() returns exactly `value` and nothing can spill into another line. */
export function encodeValue(value: string): string {
  if (SAFE_UNQUOTED.test(value)) return value;
  if (!/['\r\n]/.test(value)) return `'${value}'`;
  // `$` and backtick are escaped too, so `. file`, docker compose and dotenv-expand do not expand or run them (SEC-19)
  return `"${value.replace(/[\\"$`\r\n]/g, (c) => (c === '\r' ? '\\r' : c === '\n' ? '\\n' : `\\${c}`))}"`;
}

function eolOf(doc: EnvDocument): string {
  return doc.nodes.some((n) => n.raw.endsWith('\r\n')) ? '\r\n' : '\n';
}

function endingOf(raw: string): string {
  return raw.match(/\r?\n$/)?.[0] ?? '';
}

function isMarker(node: EnvNode | undefined): boolean {
  return node?.type === 'comment' && node.raw.trim() === DEFAULT_MARKER;
}

/** Thrown when an edit would make existing lines parse differently (e.g. after an unterminated quote). */
export class UnsafeEditError extends Error {
  constructor(public readonly line?: number) {
    super(
      'Refusing to write: the change would alter how existing lines are read' +
        (line ? ` (check the unterminated quote on line ${line})` : ''),
    );
    this.name = 'UnsafeEditError';
  }
}

/**
 * Recomputes line numbers after nodes were inserted, removed or replaced, and
 * checks that the result reads back exactly as built. Every edit goes through here.
 */
function renumber(doc: EnvDocument, nodes: EnvNode[]): EnvDocument {
  let line = 1;
  const out = nodes.map((node) => {
    const next = node.type === 'entry' || node.type === 'invalid' ? { ...node, line } : node;
    line += (node.raw.match(/\n/g) ?? []).length;
    return next;
  });
  const result = { bom: doc.bom, nodes: out };
  if (JSON.stringify(parse(serialize(result))) !== JSON.stringify(result)) {
    throw new UnsafeEditError(out.find((n) => n.type === 'invalid')?.line);
  }
  return result;
}

/** Makes sure the last node ends with a newline, so something can be appended. */
function terminated(nodes: EnvNode[], eol: string): EnvNode[] {
  const last = nodes[nodes.length - 1];
  if (!last || endingOf(last.raw) !== '') return nodes;
  return [...nodes.slice(0, -1), { ...last, raw: last.raw + eol }];
}

/** Parses text that is known to be well-formed into nodes (used for generated lines). */
function nodesOf(text: string): EnvNode[] {
  return parse(text).nodes;
}

function lastIndexOf(doc: EnvDocument, key: string): number {
  for (let i = doc.nodes.length - 1; i >= 0; i--) {
    const n = doc.nodes[i] as EnvNode;
    if (n.type === 'entry' && n.key === key) return i;
  }
  return -1;
}

const KEY = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

function assertKey(key: string): void {
  if (!KEY.test(key)) throw new Error(`Invalid variable name: ${JSON.stringify(key)}`);
}

/** Parses one generated entry line and checks it reads back as exactly `key` = `value`. */
function entryNode(text: string, key: string, value: string, line?: number): EnvNode {
  const nodes = nodesOf(text);
  const node = nodes[0];
  if (nodes.length !== 1 || node?.type !== 'entry' || node.key !== key || node.value !== value) throw new UnsafeEditError(line);
  return node;
}

/** Comment text must stay on one line (a lone \r would also break the line). */
function oneLine(text: string): string {
  return text.replace(/[\r\n]+/g, ' ');
}

export function isDefaultMarked(doc: EnvDocument, key: string): boolean {
  const i = lastIndexOf(doc, key);
  return i > 0 && isMarker(doc.nodes[i - 1]);
}

export interface SetOptions {
  /** true: ensure a `# envguard:default` line above; false: remove it; omitted: leave as is. */
  markDefault?: boolean;
}

/** Sets the last occurrence of `key`, or appends `KEY=value` at the end. */
export function set(doc: EnvDocument, key: string, value: string, opts: SetOptions = {}): EnvDocument {
  assertKey(key);
  const eol = eolOf(doc);
  const i = lastIndexOf(doc, key);
  let nodes: EnvNode[];
  let at: number;

  if (i === -1) {
    nodes = [...terminated(doc.nodes, eol), entryNode(`${key}=${encodeValue(value)}${eol}`, key, value)];
    at = nodes.length - 1;
  } else {
    const old = doc.nodes[i] as Entry;
    const prefix = old.raw.slice(0, old.raw.indexOf('=') + 1);
    const comment = old.inlineComment !== undefined ? ` # ${oneLine(old.inlineComment)}` : '';
    const replaced = entryNode(prefix + encodeValue(value) + comment + endingOf(old.raw), key, value, old.line);
    nodes = [...doc.nodes.slice(0, i), replaced, ...doc.nodes.slice(i + 1)];
    at = i;
  }

  const marked = at > 0 && isMarker(nodes[at - 1]);
  if (opts.markDefault === true && !marked) nodes.splice(at, 0, ...nodesOf(DEFAULT_MARKER + eol));
  if (opts.markDefault === false && marked) nodes.splice(at - 1, 1);
  return renumber(doc, nodes);
}

/** Removes every occurrence of `key` together with its default marker. */
export function remove(doc: EnvDocument, key: string): EnvDocument {
  const nodes = doc.nodes.filter((n, i, all) => {
    const isKey = (x: EnvNode | undefined) => x?.type === 'entry' && x.key === key;
    return !isKey(n) && !(isMarker(n) && isKey(all[i + 1]));
  });
  return renumber(doc, nodes);
}

/** Replaces every occurrence of `key` with `# [envguard] <note>` and the original lines commented out. */
export function commentOut(doc: EnvDocument, key: string, note: string): EnvDocument {
  const eol = eolOf(doc);
  const out: EnvNode[] = [];
  doc.nodes.forEach((n, i) => {
    const next = doc.nodes[i + 1];
    if (isMarker(n) && next?.type === 'entry' && next.key === key) return;
    if (n.type !== 'entry' || n.key !== key) {
      out.push(n);
      return;
    }
    const lines = n.raw.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    const commented = lines.map((l) => `# ${l}`).join('');
    out.push(...nodesOf(`# [envguard] ${oneLine(note)}${eol}${commented}`));
  });
  return renumber(doc, out);
}

export interface BlockEntry {
  key: string;
  value: string;
  /** Comment line above the entry (e.g. the schema label). */
  comment?: string;
  /** Inline comment after the value (e.g. `generated`). */
  note?: string;
  markDefault?: boolean;
}

/** Appends new variables at the end in a block headed `# --- added by envguard <version> (<date>) ---`. */
export function appendBlock(doc: EnvDocument, block: { version: string; date: string; entries: BlockEntry[] }): EnvDocument {
  if (block.entries.length === 0) return doc;
  const eol = eolOf(doc);
  let text = doc.nodes.length > 0 && doc.nodes[doc.nodes.length - 1]?.type !== 'blank' ? eol : '';
  text += `# --- added by envguard ${oneLine(block.version)} (${oneLine(block.date)}) ---${eol}`;
  for (const e of block.entries) {
    assertKey(e.key);
    if (e.comment) text += `# ${oneLine(e.comment)}${eol}`;
    if (e.markDefault) text += DEFAULT_MARKER + eol;
    text += `${e.key}=${encodeValue(e.value)}${e.note ? ` # ${oneLine(e.note)}` : ''}${eol}`;
  }
  return renumber(doc, [...terminated(doc.nodes, eol), ...nodesOf(text)]);
}

const HEADER = /^#\s*envguard:\s+(\S+=\S*(?:\s+\S+=\S*)*)\s*$/;

/** Index of the `# envguard: version=…` comment among the leading comments, or -1. */
function headerIndex(doc: EnvDocument): number {
  for (let i = 0; i < doc.nodes.length; i++) {
    const n = doc.nodes[i] as EnvNode;
    if (n.type === 'entry' || n.type === 'invalid') return -1;
    if (n.type === 'comment' && HEADER.test(n.raw.trim())) return i;
  }
  return -1;
}

export type EnvHeader = Record<string, string> & { version?: string; synced?: string };

/** Reads `# envguard: version=1.30.0 synced=…` placed before the first entry. */
export function readHeader(doc: EnvDocument): EnvHeader | undefined {
  const i = headerIndex(doc);
  if (i === -1) return undefined;
  const fields = HEADER.exec((doc.nodes[i] as EnvNode).raw.trim())?.[1] ?? '';
  return Object.fromEntries(fields.split(/\s+/).map((pair) => pair.split(/=(.*)/s).slice(0, 2) as [string, string]));
}

/** Writes the header (merged with existing fields), in place or as the first line. */
export function writeHeader(doc: EnvDocument, fields: EnvHeader): EnvDocument {
  const merged: Record<string, string> = { version: '', synced: '', ...readHeader(doc), ...fields };
  const text = Object.entries(merged)
    .filter(([, v]) => v !== '')
    .map(([k, v]) => `${k}=${v.replace(/\s+/g, '')}`)
    .join(' ');
  const i = headerIndex(doc);
  const eol = i === -1 ? eolOf(doc) : endingOf((doc.nodes[i] as EnvNode).raw);
  const node = nodesOf(`# envguard: ${text}${eol}`);
  const nodes = i === -1 ? [...node, ...doc.nodes] : [...doc.nodes.slice(0, i), ...node, ...doc.nodes.slice(i + 1)];
  return renumber(doc, nodes);
}

/** Renames every occurrence of `from` to `to` in place (export, spacing, value and comments stay). */
export function renameKey(doc: EnvDocument, from: string, to: string): EnvDocument {
  assertKey(to);
  const nodes = doc.nodes.flatMap((n) => {
    if (n.type !== 'entry' || n.key !== from) return [n];
    // same prefix rule as the parser: optional indentation and `export `
    const at = (/^\s*(?:export\s+)?/.exec(n.raw)?.[0] ?? '').length;
    const at2 = n.raw.startsWith(from, at) ? at : 0; // key named `export` (`export=1`)
    const renamed = nodesOf(n.raw.slice(0, at2) + to + n.raw.slice(at2 + from.length));
    const node = renamed[0];
    if (renamed.length !== 1 || node?.type !== 'entry' || node.key !== to) throw new UnsafeEditError(n.line);
    return renamed;
  });
  return renumber(doc, nodes);
}
