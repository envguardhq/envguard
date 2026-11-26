/**
 * Concrete-syntax-tree parser for .env files.
 *
 * Contract (see docs/ANALYSIS.md → "Parser .env a bezpečný zápis"):
 *   serialize(parse(text)) === text   — byte for byte, for every input.
 * Every node keeps its original text (including the line ending) in `raw`,
 * so writing back only ever touches nodes that were actually changed.
 *
 * Skeleton scope: blank lines, comments, `KEY=value`, `export KEY=value`,
 * single-line quoted values, inline comments on unquoted values, BOM, CRLF.
 * Still TODO (docs/ROADMAP.md): multi-line quoted values, escapes, duplicates,
 * envguard header, editing operations.
 */

export type Quote = 'none' | 'single' | 'double';

export type EnvNode =
  | { type: 'blank'; raw: string }
  | { type: 'comment'; raw: string }
  | {
      type: 'entry';
      raw: string;
      line: number;
      key: string;
      value: string;
      quote: Quote;
      exported: boolean;
      inlineComment?: string;
    }
  | { type: 'invalid'; raw: string; line: number };

export interface EnvDocument {
  bom: boolean;
  nodes: EnvNode[];
}

const BOM = '﻿';
const ENTRY = /^\s*(export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=(.*)$/;

/** Splits text into lines, keeping each line's own ending (\n, \r\n or none). */
function splitLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function stripEol(raw: string): string {
  return raw.replace(/\r?\n$/, '');
}

type ParsedValue = { value: string; quote: Quote; inlineComment?: string };

const ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t', '"': '"', '\\': '\\', $: '$', '`': '`' };

/** Finds the closing double quote, honouring backslash escapes. Returns its index or -1. */
function findClosingDouble(text: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '"') return i;
  }
  return -1;
}

function decodeDouble(inner: string): string {
  return inner.replace(/\\(.)/gs, (all, ch: string) => ESCAPES[ch] ?? all);
}

/** Text after a closing quote may only be whitespace or a `# comment`. */
function trailer(after: string, result: ParsedValue): ParsedValue | null {
  const rest = after.trim();
  if (rest === '') return result;
  if (!rest.startsWith('#')) return null;
  return { ...result, inlineComment: rest.slice(1).trim() };
}

/** `rest` is everything after `=`. A `#` starts a comment only after whitespace. */
function parseValue(rest: string): ParsedValue | null {
  const value = rest.trimStart();
  const first = value[0];
  if (first === '"') {
    const end = findClosingDouble(value, 1);
    if (end === -1) return null;
    return trailer(value.slice(end + 1), { value: decodeDouble(value.slice(1, end)), quote: 'double' });
  }
  if (first === "'") {
    const end = value.indexOf("'", 1);
    if (end === -1) return null;
    return trailer(value.slice(end + 1), { value: value.slice(1, end), quote: 'single' });
  }
  const trimmed = rest.trimEnd();
  const hash = trimmed.search(/\s#/);
  if (hash === -1) return { value: trimmed.trim(), quote: 'none' };
  return {
    value: trimmed.slice(0, hash).trim(),
    quote: 'none',
    inlineComment: trimmed.slice(hash).trim().slice(1).trim(),
  };
}

/**
 * A double-quoted value without a closing quote on its first line may continue
 * on the following lines (PEM keys). Returns how many lines the entry spans and
 * the logical text (lines joined with \n), or null when the quote never closes.
 */
function spanMultiline(lines: string[], start: number, rest: string): { span: number; rest: string } | null {
  let text = rest;
  for (let j = start + 1; j < lines.length; j++) {
    text += '\n' + stripEol(lines[j] as string);
    if (findClosingDouble(text, 1) !== -1) return { span: j - start + 1, rest: text };
  }
  return null;
}

export function parse(text: string): EnvDocument {
  const bom = text.startsWith(BOM);
  const body = bom ? text.slice(BOM.length) : text;
  const lines = splitLines(body);
  const nodes: EnvNode[] = [];

  for (let i = 0; i < lines.length; ) {
    const raw = lines[i] as string;
    const line = i + 1;
    const content = stripEol(raw);
    const trimmed = content.trim();

    if (trimmed === '') {
      nodes.push({ type: 'blank', raw });
      i++;
      continue;
    }
    if (trimmed.startsWith('#')) {
      nodes.push({ type: 'comment', raw });
      i++;
      continue;
    }

    const match = ENTRY.exec(content);
    let rest = match?.[3] ?? '';
    let span = 1;
    const lead = rest.trimStart();
    if (match && lead.startsWith('"') && findClosingDouble(lead, 1) === -1) {
      const multi = spanMultiline(lines, i, lead);
      if (multi) ({ span, rest } = multi);
    }
    const parsed = match ? parseValue(rest) : null;
    if (!match || !parsed) {
      nodes.push({ type: 'invalid', raw, line });
      i++;
      continue;
    }

    nodes.push({
      type: 'entry',
      raw: lines.slice(i, i + span).join(''),
      line,
      key: match[2] as string,
      exported: Boolean(match[1]),
      ...parsed,
    });
    i += span;
  }

  return { bom, nodes };
}

export function serialize(doc: EnvDocument): string {
  return (doc.bom ? BOM : '') + doc.nodes.map((n) => n.raw).join('');
}

/** Returns the value of the last occurrence of `key` (dotenv semantics), or undefined. */
export function getValue(doc: EnvDocument, key: string): string | undefined {
  let value: string | undefined;
  for (const node of doc.nodes) {
    if (node.type === 'entry' && node.key === key) value = node.value;
  }
  return value;
}

export interface EnvWarning {
  code: 'duplicate-key' | 'invalid-line';
  line: number;
  key?: string;
  /** Human-readable, English, never contains a value. */
  message: string;
}

/** Problems worth telling the operator about. Messages never include values. */
export function warnings(doc: EnvDocument): EnvWarning[] {
  const firstLine = new Map<string, number>();
  const out: EnvWarning[] = [];
  for (const node of doc.nodes) {
    if (node.type === 'invalid') {
      out.push({
        code: 'invalid-line',
        line: node.line,
        message: `Line ${node.line} is not a valid KEY=value entry; it will be kept unchanged`,
      });
      continue;
    }
    if (node.type !== 'entry') continue;
    const first = firstLine.get(node.key);
    if (first === undefined) {
      firstLine.set(node.key, node.line);
      continue;
    }
    out.push({
      code: 'duplicate-key',
      key: node.key,
      line: node.line,
      message: `Duplicate key ${node.key} on line ${node.line} (first defined on line ${first}); the last occurrence wins`,
    });
  }
  return out;
}
