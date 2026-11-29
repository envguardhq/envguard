/**
 * `envguard codegen --lang ts`: a self-contained TypeScript module with the Env type and a loader
 * that validates like core's validateValue (parity is tested). No runtime dependency on EnvGuard.
 */
import type { Schema } from '../schema/load.js';
import type { VarSpec } from '../schema/types.js';

function tsType(spec: VarSpec): string {
  switch (spec.kind) {
    case 'number':
    case 'port':
      return 'number';
    case 'boolean':
      return 'boolean';
    case 'select':
      return (spec.options ?? []).map((o) => JSON.stringify(o)).join(' | ') || 'string';
    default:
      return 'string';
  }
}

function doc(spec: VarSpec): string {
  const deprecated = spec.deprecated !== undefined ? `@deprecated ${spec.deprecated}` : undefined;
  const safe = (t: string) => t.replace(/\*\//g, '* /');
  if (spec.description === undefined) {
    const parts = [spec.label, spec.hint, deprecated].filter(Boolean);
    return parts.length ? `  /** ${safe(parts.join(' – '))} */\n` : '';
  }
  const parts = [spec.label, spec.hint].filter(Boolean);
  // the tag goes last: everything after @deprecated would be part of its text
  const body = [...(parts.length ? [safe(parts.join(' – ')), ''] : []), ...safe(spec.description.trimEnd()).split('\n'), ...(deprecated ? ['', safe(deprecated)] : [])];
  return `  /**\n${body.map((l) => `   *${l ? ' ' + l : ''}\n`).join('')}   */\n`;
}

/** Only what the loader needs at runtime (no labels, no vault paths). */
function runtimeSpec(spec: VarSpec): Record<string, unknown> {
  const keep = ['kind', 'required', 'default', 'options', 'pattern', 'min', 'max', 'env'] as const;
  return Object.fromEntries(keep.filter((k) => spec[k] !== undefined).map((k) => [k, spec[k]]));
}

const RUNTIME = String.raw`
type Scalar = string | number | boolean;
interface Spec {
  kind: string;
  required?: boolean;
  default?: Scalar;
  options?: readonly string[];
  pattern?: string;
  min?: number;
  max?: number;
  env?: Record<string, { required?: boolean; default?: Scalar }>;
}

export interface EnvIssue {
  key: string;
  /** never contains the value */
  message: string;
}

export class EnvError extends Error {
  readonly issues: EnvIssue[];
  constructor(issues: EnvIssue[]) {
    super('Invalid environment: ' + issues.map((i) => i.key + ': ' + i.message).join('; '));
    this.name = 'EnvError';
    this.issues = issues;
  }
}

function range(n: number, spec: Spec, unit = ''): string | null {
  if (spec.min !== undefined && n < spec.min) return 'Must be at least ' + spec.min + unit;
  if (spec.max !== undefined && n > spec.max) return 'Must be at most ' + spec.max + unit;
  return null;
}

function isUrl(value: string): boolean {
  try {
    new URL(value);
    return /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
  } catch {
    return false;
  }
}

/** Same rules as @envguardhq/core validateValue. */
export function checkValue(spec: Spec, value: string): string | null {
  if (value === '') return spec.required === false ? null : 'Must not be empty';
  let r: string | null = null;
  switch (spec.kind) {
    case 'select':
      return spec.options?.includes(value) ? null : 'Must be one of: ' + (spec.options ?? []).join(', ');
    case 'url':
      if (!isUrl(value)) return 'Invalid URL';
      break;
    case 'email':
      if (!/^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(value)) return 'Invalid e-mail address';
      break;
    case 'number':
      if (!/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(value)) return 'Must be a number';
      r = range(Number(value), spec);
      break;
    case 'port': {
      const n = Number(value);
      if (!/^\d+$/.test(value) || n < 1 || n > 65535) return 'Must be a port number (1-65535)';
      r = range(n, spec);
      break;
    }
    case 'boolean':
      if (!/^(true|false|1|0|yes|no|on|off)$/i.test(value)) return 'Must be true or false';
      break;
    default:
      r = range([...value].length, spec, ' characters');
  }
  if (r) return r;
  if (spec.pattern !== undefined && !new RegExp(spec.pattern, 'u').test(value)) return 'Does not match the required pattern';
  return null;
}

function convert(kind: string, value: string): Scalar {
  if (kind === 'number' || kind === 'port') return Number(value);
  if (kind === 'boolean') return /^(true|1|yes|on)$/i.test(value);
  return value;
}

type Source = Record<string, string | undefined>;
const processEnv = (): Source => (globalThis as { process?: { env: Source } }).process?.env ?? {};

/**
 * Reads and validates the environment. An empty value counts as missing (the default applies).
 * options.env selects per-environment overrides from the schema (e.g. "production").
 */
export function loadEnv(source: Source = processEnv(), options: { env?: string } = {}): Env {
  const out: Record<string, Scalar> = {};
  const issues: EnvIssue[] = [];
  for (const [key, base] of Object.entries(SCHEMA) as [string, Spec][]) {
    const spec: Spec = { ...base, ...(options.env !== undefined ? base.env?.[options.env] : undefined) };
    let raw = source[key];
    if (raw === undefined || raw === '') {
      if (spec.default !== undefined) raw = String(spec.default);
      else if (spec.required === false) continue;
      else {
        issues.push({ key, message: 'Missing required value' });
        continue;
      }
    }
    const problem = checkValue(spec, raw);
    if (problem) issues.push({ key, message: problem });
    else out[key] = convert(spec.kind, raw);
  }
  if (issues.length) throw new EnvError(issues);
  return out as unknown as Env;
}
`;

export function generateTs(schema: Schema, source = 'env.schema.yaml'): string {
  const fields = Object.entries(schema.vars)
    .map(([key, spec]) => {
      const optional = spec.required === false && spec.default === undefined;
      return `${doc(spec)}  ${key}${optional ? '?' : ''}: ${tsType(spec)}${optional ? ' | undefined' : ''};\n`;
    })
    .join('');
  const runtime = Object.fromEntries(Object.entries(schema.vars).map(([k, v]) => [k, runtimeSpec(v)]));
  return `// Generated by envguard codegen from ${source} – do not edit by hand.

export interface Env {
${fields}}

const SCHEMA: Record<keyof Env, Spec> = ${JSON.stringify(runtime, null, 2)};
${RUNTIME}`;
}
