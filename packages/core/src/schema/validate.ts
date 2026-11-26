/** Value validation by `kind`. Messages are English and never contain the value itself. */
import type { VarSpec } from './types.js';

const NUMBER = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;
const EMAIL = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;
const BOOLEAN = /^(true|false|1|0|yes|no|on|off)$/i;

function isUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return /^[a-z][a-z0-9+.-]*:$/i.test(url.protocol) && /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
  } catch {
    return false;
  }
}

/** Why a value is invalid, as a code plus params (the web translates `reason_<code>`). Params never contain the value. */
export interface ValueProblem {
  code: 'empty' | 'option' | 'url' | 'email' | 'number' | 'port' | 'boolean' | 'min' | 'max' | 'min_length' | 'max_length' | 'pattern';
  params?: Record<string, string | number>;
}

const REASONS: Record<ValueProblem['code'], (p: Record<string, string | number>) => string> = {
  empty: () => 'Must not be empty',
  option: (p) => `Must be one of: ${p.options}`,
  url: () => 'Invalid URL',
  email: () => 'Invalid e-mail address',
  number: () => 'Must be a number',
  port: () => 'Must be a port number (1-65535)',
  boolean: () => 'Must be true or false',
  min: (p) => `Must be at least ${p.min}`,
  max: (p) => `Must be at most ${p.max}`,
  min_length: (p) => `Must be at least ${p.min} characters`,
  max_length: (p) => `Must be at most ${p.max} characters`,
  pattern: () => 'Does not match the required pattern',
};

function range(n: number, spec: VarSpec, length = false): ValueProblem | null {
  if (spec.min !== undefined && n < spec.min) return { code: length ? 'min_length' : 'min', params: { min: spec.min } };
  if (spec.max !== undefined && n > spec.max) return { code: length ? 'max_length' : 'max', params: { max: spec.max } };
  return null;
}

/** Returns null when `value` is valid for `spec`, otherwise the reason as a code (validateValue gives the English text). */
export function validateValueCode(spec: VarSpec, value: string): ValueProblem | null {
  if (value === '') return spec.required === false ? null : { code: 'empty' };
  switch (spec.kind) {
    case 'select':
      return spec.options?.includes(value) ? null : { code: 'option', params: { options: (spec.options ?? []).join(', ') } };
    case 'url':
      if (!isUrl(value)) return { code: 'url' };
      break;
    case 'email':
      if (!EMAIL.test(value)) return { code: 'email' };
      break;
    case 'number': {
      if (!NUMBER.test(value)) return { code: 'number' };
      const r = range(Number(value), spec);
      if (r) return r;
      break;
    }
    case 'port': {
      const n = Number(value);
      if (!/^\d+$/.test(value) || n < 1 || n > 65535) return { code: 'port' };
      const r = range(n, spec);
      if (r) return r;
      break;
    }
    case 'boolean':
      if (!BOOLEAN.test(value)) return { code: 'boolean' };
      break;
    default: {
      // secret, string: min/max are lengths
      const r = range([...value].length, spec, true);
      if (r) return r;
    }
  }
  if (spec.pattern !== undefined && !new RegExp(spec.pattern, 'u').test(value)) return { code: 'pattern' };
  return null;
}

/** Returns null when `value` is valid for `spec`, otherwise a short English reason. */
export function validateValue(spec: VarSpec, value: string): string | null {
  const p = validateValueCode(spec, value);
  return p && REASONS[p.code](p.params ?? {});
}

/** The spec as it applies to one environment: `env.<name>` overrides merged in, `env` removed. */
export function resolveSpec(spec: VarSpec, env?: string): VarSpec {
  const { env: overrides, ...base } = spec;
  return { ...base, ...(env !== undefined ? overrides?.[env] : undefined) };
}
