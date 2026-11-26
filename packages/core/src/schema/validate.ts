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

function range(n: number, spec: VarSpec, unit = ''): string | null {
  if (spec.min !== undefined && n < spec.min) return `Must be at least ${spec.min}${unit}`;
  if (spec.max !== undefined && n > spec.max) return `Must be at most ${spec.max}${unit}`;
  return null;
}

/** Returns null when `value` is valid for `spec`, otherwise a short reason. */
export function validateValue(spec: VarSpec, value: string): string | null {
  if (value === '') return spec.required === false ? null : 'Must not be empty';
  switch (spec.kind) {
    case 'select':
      return spec.options?.includes(value) ? null : `Must be one of: ${(spec.options ?? []).join(', ')}`;
    case 'url':
      if (!isUrl(value)) return 'Invalid URL';
      break;
    case 'email':
      if (!EMAIL.test(value)) return 'Invalid e-mail address';
      break;
    case 'number': {
      if (!NUMBER.test(value)) return 'Must be a number';
      const r = range(Number(value), spec);
      if (r) return r;
      break;
    }
    case 'port': {
      const n = Number(value);
      if (!/^\d+$/.test(value) || n < 1 || n > 65535) return 'Must be a port number (1-65535)';
      const r = range(n, spec);
      if (r) return r;
      break;
    }
    case 'boolean':
      if (!BOOLEAN.test(value)) return 'Must be true or false';
      break;
    default: {
      // secret, string: min/max are lengths
      const r = range([...value].length, spec, ' characters');
      if (r) return r;
    }
  }
  if (spec.pattern !== undefined && !new RegExp(spec.pattern, 'u').test(value)) return 'Does not match the required pattern';
  return null;
}

/** The spec as it applies to one environment: `env.<name>` overrides merged in, `env` removed. */
export function resolveSpec(spec: VarSpec, env?: string): VarSpec {
  const { env: overrides, ...base } = spec;
  return { ...base, ...(env !== undefined ? overrides?.[env] : undefined) };
}
