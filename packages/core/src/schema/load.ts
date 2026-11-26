/**
 * Loads env.schema.yaml (YAML 1.2). Pure: takes text, returns data + problems with line numbers.
 * Validation rules: docs/ANALYSIS.md → "Schéma (env.schema.yaml) a manifest".
 */
import { isMap, isScalar, LineCounter, parseDocument, type Node, type Pair } from 'yaml';
import type { Migration, VarSpec } from './types.js';

export interface SchemaProblem {
  line: number;
  col: number;
  /** e.g. `SMTP_PORT.default` or `$migrations[1].since` */
  path: string;
  message: string;
}

export interface Schema {
  vars: Record<string, VarSpec>;
  migrations: Migration[];
}

export interface LoadResult {
  schema: Schema;
  errors: SchemaProblem[];
  warnings: SchemaProblem[];
}

export function loadSchema(text: string): LoadResult {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { lineCounter, version: '1.2', prettyErrors: false });
  const errors: SchemaProblem[] = [];
  const warnings: SchemaProblem[] = [];
  const schema: Schema = { vars: {}, migrations: [] };

  const at = (node: Node | null | undefined, path: string, message: string): SchemaProblem => {
    const { line, col } = lineCounter.linePos(node?.range?.[0] ?? 0);
    return { line, col, path, message };
  };

  for (const e of doc.errors) {
    const { line, col } = lineCounter.linePos(e.pos[0]);
    errors.push({ line, col, path: '', message: e.message.split('\n')[0] as string });
  }
  if (errors.length > 0 || doc.contents === null) return { schema, errors, warnings };
  if (!isMap(doc.contents)) {
    errors.push(at(doc.contents, '', 'The schema must be a map of variable names'));
    return { schema, errors, warnings };
  }

  for (const pair of doc.contents.items as Pair<Node, Node>[]) {
    const name = isScalar(pair.key) ? String(pair.key.value) : '';
    if (name === '$schema') continue;
    if (name === '$migrations') {
      schema.migrations = (pair.value?.toJSON() ?? []) as Migration[];
      continue;
    }
    schema.vars[name] = pair.value?.toJSON() as VarSpec;
  }
  return { schema, errors, warnings };
}
