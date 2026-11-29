/**
 * Loads env.schema.yaml (YAML 1.2). Pure: takes text, returns data + problems with line numbers.
 * Validation rules: docs/ANALYSIS.md → "Schéma (env.schema.yaml) a manifest".
 */
import { isMap, isScalar, isSeq, LineCounter, parseDocument, type Node, type Pair } from 'yaml';
import type { Migration, VarSpec } from './types.js';
import { validateValue } from './validate.js';
import { isVersion } from '../semver.js';
import { lintSchema } from './lint.js';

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

export const KINDS = ['secret', 'select', 'string', 'url', 'email', 'number', 'port', 'boolean'] as const;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Names that would collide with JavaScript object internals (vars[name] lookups, `__proto__` assignment). */
const RESERVED_NAMES = new Set(['__proto__', 'constructor', 'prototype']);
const NAME_HINT = 'Invalid variable name (use letters, digits and _; must not start with a digit)';

/** The variable-name rule shared by the schema and the manifest. */
export function varNameProblem(name: unknown): string | null {
  if (typeof name !== 'string' || !NAME.test(name)) return NAME_HINT;
  if (RESERVED_NAMES.has(name)) return `"${name}" is a reserved name; choose another variable name`;
  return null;
}
const GENERATE = /^((hex|base64|base64url|alnum):[1-9][0-9]*|uuid)$/;
export const KNOWN_FIELDS = new Set([
  'kind', 'required', 'default', 'options', 'pattern', 'min', 'max', 'generate',
  'label', 'hint', 'description', 'placeholder', 'env', 'source', 'since', 'deprecated',
]);

/** Records a problem; returns false so callers can write `ok = error(...)`. */
type Report = (node: Node | null | undefined, path: string, message: string) => false;

const isScalarValue = (v: unknown) => ['string', 'number', 'boolean'].includes(typeof v);

/** Checks one field value; returns false when it is wrong (and has been reported). */
function checkField(field: string, node: Node, path: string, source: string, error: Report): boolean {
  const value = node.toJSON() as unknown;
  const fail = (message: string) => error(node, path, message);
  switch (field) {
    case 'required':
      return typeof value === 'boolean' || fail('Expected true or false');
    case 'default':
      return isScalarValue(value) || fail('Expected a string, number or boolean');
    case 'min':
    case 'max':
      return typeof value === 'number' || fail('Expected a number');
    case 'options':
      return (Array.isArray(value) && value.length > 0 && value.every((o) => typeof o === 'string')) ||
        fail('Expected a non-empty list of strings');
    case 'pattern':
      if (typeof value !== 'string') return fail('Expected a string');
      try {
        new RegExp(value, 'u');
        return true;
      } catch {
        return fail('Invalid regular expression');
      }
    case 'generate':
      return (typeof value === 'string' && GENERATE.test(value)) || fail('Expected hex:N, base64:N, base64url:N, alnum:N or uuid');
    case 'source':
      return (typeof value === 'string' && /^vault:.+/.test(value)) || fail('Expected vault:<path>');
    case 'since':
    case 'deprecated':
      if (typeof value === 'string') return field === 'deprecated' || isVersion(value) || fail('Expected a version like 1.30.0');
      if (typeof value === 'number') {
        const raw = source.slice(node.range?.[0], node.range?.[1]).trim();
        return fail(`Write the version as a string, e.g. "${raw}" (YAML reads ${raw} as the number ${value})`);
      }
      return fail('Expected a string');
    case 'description':
      if (typeof value !== 'string') return fail('Expected a string');
      return value.trim() !== '' || fail('Expected a non-empty string');
    default: // label, hint, placeholder
      return typeof value === 'string' || fail('Expected a string');
  }
}

function checkEnv(node: Node, path: string, source: string, error: Report): VarSpec['env'] | undefined {
  if (!isMap(node)) return void error(node, path, 'Expected a map of environment names');
  const out = Object.create(null) as NonNullable<VarSpec['env']>; // environment names are user text
  let ok = true;
  for (const pair of node.items as Pair<Node, Node>[]) {
    const env = String(isScalar(pair.key) ? pair.key.value : '');
    const value = pair.value;
    if (!isMap(value)) {
      ok = error(value ?? pair.key, `${path}.${env}`, 'Expected a map with required and/or default');
      continue;
    }
    for (const field of value.items as Pair<Node, Node>[]) {
      const name = String(isScalar(field.key) ? field.key.value : '');
      const fieldPath = `${path}.${env}.${name}`;
      if (name !== 'required' && name !== 'default') {
        ok = error(field.key, fieldPath, 'Unknown override (allowed: required, default)');
      } else if (field.value && !checkField(name, field.value, fieldPath, source, error)) ok = false;
    }
    out[env] = value.toJSON() as NonNullable<VarSpec['env']>[string];
  }
  return ok ? out : undefined;
}

function checkVar(name: string, keyNode: Node, node: Node | null, source: string, error: Report, warn: Report): VarSpec | undefined {
  const nameProblem = varNameProblem(name);
  if (nameProblem) return void error(keyNode, name, nameProblem);
  if (!node || !isMap(node)) return void error(node ?? keyNode, name, 'Expected a map with at least "kind"');

  const fields = new Map<string, Pair<Node, Node>>();
  for (const pair of node.items as Pair<Node, Node>[]) fields.set(String(isScalar(pair.key) ? pair.key.value : ''), pair);

  const kindNode = fields.get('kind')?.value;
  const kind = kindNode?.toJSON() as unknown;
  if (kindNode === undefined) return void error(node, name, 'Missing required field "kind"');
  if (!KINDS.includes(kind as (typeof KINDS)[number])) {
    return void error(kindNode, `${name}.kind`, `Unknown kind "${String(kind)}" (expected one of: ${KINDS.join(', ')})`);
  }

  const spec: Record<string, unknown> = { kind };
  let ok = true;
  for (const [field, pair] of fields) {
    if (field === 'kind') continue;
    const path = `${name}.${field}`;
    const value = pair.value;
    if (!KNOWN_FIELDS.has(field)) {
      warn(pair.key, path, `Unknown field "${field}" is ignored`);
      continue;
    }
    if (!value) {
      ok = error(pair.key, path, 'Missing value');
      continue;
    }
    if (field === 'env') {
      const env = checkEnv(value, path, source, error);
      if (env) spec.env = env;
      else ok = false;
      continue;
    }
    if (!checkField(field, value, path, source, error)) {
      ok = false;
      continue;
    }
    if (field === 'options' && kind !== 'select') warn(value, path, '"options" is only used by kind select');
    if (field === 'generate' && kind !== 'secret') {
      ok = error(value, path, 'Only a secret can be generated');
      continue;
    }
    spec[field] = value.toJSON();
  }

  if (kind === 'select' && !fields.has('options')) ok = error(node, name, 'A select needs "options"');
  const options = spec.options as string[] | undefined;
  if (kind === 'select' && options && spec.default !== undefined && !options.includes(String(spec.default))) {
    ok = error(fields.get('default')?.value, `${name}.default`, 'Default must be one of the options');
  }
  if (ok && spec.default !== undefined) {
    const problem = validateValue({ ...(spec as unknown as VarSpec), required: true }, String(spec.default));
    if (problem) ok = error(fields.get('default')?.value, `${name}.default`, `Invalid default: ${problem}`);
  }
  const envNode = fields.get('env')?.value;
  if (ok && isMap(envNode)) {
    for (const envPair of envNode.items as Pair<Node, Node>[]) {
      const envName = String(isScalar(envPair.key) ? envPair.key.value : '');
      const def = isMap(envPair.value) ? (envPair.value.items as Pair<Node, Node>[]).find((f) => isScalar(f.key) && f.key.value === 'default') : undefined;
      if (!def?.value) continue;
      const problem = validateValue({ ...(spec as unknown as VarSpec), required: true }, String(def.value.toJSON()));
      if (problem) ok = error(def.value, `${name}.env.${envName}.default`, `Invalid default: ${problem}`);
    }
  }
  return ok ? (spec as unknown as VarSpec) : undefined;
}

const MIGRATION_FIELDS = { rename: ['since', 'rename', 'to'], remove: ['since', 'remove', 'reason'] } as const;

function checkMigrations(node: Node | null, source: string, error: Report): Migration[] {
  if (!node) return [];
  if (!isSeq(node)) {
    error(node, '$migrations', 'Expected a list of migration steps');
    return [];
  }
  const out: Migration[] = [];
  (node.items as Node[]).forEach((item, i) => {
    const path = `$migrations[${i}]`;
    if (!isMap(item)) return error(item, path, 'Expected a map like { since: 1.2.0, rename: OLD, to: NEW }');
    const fields = new Map<string, Pair<Node, Node>>();
    for (const pair of item.items as Pair<Node, Node>[]) fields.set(String(isScalar(pair.key) ? pair.key.value : ''), pair);
    const type = fields.has('rename') ? 'rename' : fields.has('remove') ? 'remove' : undefined;
    if (!type) return error(item, path, 'Expected either rename + to, or remove');
    let ok = true;
    for (const [name, pair] of fields) {
      if (!(MIGRATION_FIELDS[type] as readonly string[]).includes(name)) {
        ok = error(pair.key, `${path}.${name}`, `Unknown field "${name}" (allowed: ${MIGRATION_FIELDS[type].join(', ')})`);
        continue;
      }
      if (!pair.value) {
        ok = error(pair.key, `${path}.${name}`, 'Missing value');
        continue;
      }
      if (name === 'since') {
        if (!checkField('since', pair.value, `${path}.since`, source, error)) ok = false;
        continue;
      }
      const value = pair.value.toJSON() as unknown;
      if (name === 'reason') {
        if (typeof value !== 'string') ok = error(pair.value, `${path}.reason`, 'Expected a string');
      } else {
        const problem = varNameProblem(value);
        if (problem) ok = error(pair.value, `${path}.${name}`, problem);
      }
    }
    if (!fields.has('since')) ok = error(item, path, 'Missing "since"');
    if (type === 'rename' && !fields.has('to')) ok = error(item, path, 'A rename needs "to"');
    if (ok) out.push(item.toJSON() as Migration);
    return undefined;
  });
  return out;
}

export function loadSchema(text: string): LoadResult {
  const lineCounter = new LineCounter();
  const doc = parseDocument(text, { lineCounter, version: '1.2', prettyErrors: false });
  const errors: SchemaProblem[] = [];
  const warnings: SchemaProblem[] = [];
  const schema: Schema = { vars: Object.create(null) as Schema['vars'], migrations: [] };

  const at = (node: Node | null | undefined, path: string, message: string): SchemaProblem => {
    const { line, col } = lineCounter.linePos(node?.range?.[0] ?? 0);
    return { line, col, path, message };
  };
  const error: Report = (node, path, message) => (errors.push(at(node, path, message)), false);
  const warn: Report = (node, path, message) => (warnings.push(at(node, path, message)), false);

  for (const e of doc.errors) {
    const { line, col } = lineCounter.linePos(e.pos[0]);
    errors.push({ line, col, path: '', message: e.message.split('\n')[0] as string });
  }
  if (errors.length > 0 || doc.contents === null) return { schema, errors, warnings };
  if (!isMap(doc.contents)) {
    error(doc.contents, '', 'The schema must be a map of variable names');
    return { schema, errors, warnings };
  }

  let migrationsNode: Node | null = null;
  const names = new Set<string>();
  for (const pair of doc.contents.items as Pair<Node, Node>[]) {
    const name = isScalar(pair.key) ? String(pair.key.value) : '';
    if (name === '$schema') continue;
    if (name === '$migrations') {
      schema.migrations = checkMigrations(pair.value, text, error);
      migrationsNode = pair.value;
      continue;
    }
    if (name.startsWith('$')) {
      error(pair.key, name, 'Keys starting with $ are reserved for EnvGuard ($schema, $migrations)');
      continue;
    }
    const spec = checkVar(name, pair.key, pair.value, text, error, warn);
    if (spec) schema.vars[name] = spec;
    names.add(name);
  }

  if (isSeq(migrationsNode)) {
    (migrationsNode.items as Node[]).forEach((item, i) => {
      const to = isMap(item) ? (item.items as Pair<Node, Node>[]).find((p) => isScalar(p.key) && p.key.value === 'to') : undefined;
      const target = to?.value?.toJSON();
      if (typeof target === 'string' && !names.has(target)) warn(to?.value, `$migrations[${i}].to`, `${target} is not defined in this schema`);
    });
  }
  const reported = new Set(errors.map((e) => `${e.line}:${e.col}`));
  warnings.push(...lintSchema(text).filter((w) => !reported.has(`${w.line}:${w.col}`)));
  warnings.sort((a, b) => a.line - b.line || a.col - b.col);
  return { schema, errors, warnings };
}
