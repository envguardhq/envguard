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
const ENTRY = /^\s*(export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s?(.*)$/;

/** Splits text into lines, keeping each line's own ending (\n, \r\n or none). */
function splitLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function stripEol(raw: string): string {
  return raw.replace(/\r?\n$/, '');
}

function parseValue(rest: string): { value: string; quote: Quote; inlineComment?: string } | null {
  const trimmed = rest.trimEnd();
  const first = trimmed[0];
  if (first === '"' || first === "'") {
    const end = trimmed.indexOf(first, 1);
    if (end === -1) return null; // multi-line or broken quote → TODO in roadmap
    const after = trimmed.slice(end + 1).trim();
    if (after !== '' && !after.startsWith('#')) return null;
    const result: { value: string; quote: Quote; inlineComment?: string } = {
      value: trimmed.slice(1, end),
      quote: first === '"' ? 'double' : 'single',
    };
    if (after.startsWith('#')) result.inlineComment = after.slice(1).trim();
    return result;
  }
  const hash = trimmed.search(/\s#/);
  if (hash === -1) return { value: trimmed.trim(), quote: 'none' };
  return {
    value: trimmed.slice(0, hash).trim(),
    quote: 'none',
    inlineComment: trimmed.slice(hash).trim().slice(1).trim(),
  };
}

export function parse(text: string): EnvDocument {
  const bom = text.startsWith(BOM);
  const body = bom ? text.slice(BOM.length) : text;
  const nodes: EnvNode[] = [];

  splitLines(body).forEach((raw, index) => {
    const line = index + 1;
    const content = stripEol(raw);
    const trimmed = content.trim();

    if (trimmed === '') {
      nodes.push({ type: 'blank', raw });
      return;
    }
    if (trimmed.startsWith('#')) {
      nodes.push({ type: 'comment', raw });
      return;
    }

    const match = ENTRY.exec(content);
    const parsed = match ? parseValue(match[3] ?? '') : null;
    if (!match || !parsed) {
      nodes.push({ type: 'invalid', raw, line });
      return;
    }

    nodes.push({
      type: 'entry',
      raw,
      line,
      key: match[2] as string,
      exported: Boolean(match[1]),
      ...parsed,
    });
  });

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
