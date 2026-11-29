import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadSchema } from '../src/index.js';

const example = readFileSync(join(import.meta.dirname, '../../../examples/shop-backend/env.schema.yaml'), 'utf8');

describe('loadSchema', () => {
  it('loads the example schema', () => {
    const { schema, errors } = loadSchema(example);
    expect(errors).toEqual([]);
    expect(Object.keys(schema.vars)).toEqual([
      'APP_KEY', 'APP_ENV', 'DATABASE_URL', 'LOG_LEVEL', 'MAILER', 'QUEUE_DRIVER', 'SMTP_HOST', 'SMTP_PORT', 'SESSION_TTL', 'SENTRY_DSN', 'PAYMENT_API_KEY',
    ]);
    expect(schema.vars.APP_KEY).toEqual({ kind: 'secret', generate: 'base64:32', label: 'Application encryption key' });
    expect(schema.vars.SMTP_PORT).toEqual({ kind: 'port', default: 587 });
    expect(schema.vars.MAILER?.since).toBe('1.30.0');
  });

  it('uses YAML 1.2: yes/no/on stay strings', () => {
    const { schema } = loadSchema('A:\n  kind: select\n  options: [yes, no, on, off]\n  default: no\n');
    expect(schema.vars.A).toEqual({ kind: 'select', options: ['yes', 'no', 'on', 'off'], default: 'no' });
  });

  it('reports YAML syntax errors with line and column', () => {
    const { errors } = loadSchema('A:\n  kind: string\n B: [unclosed\n');
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toMatchObject({ line: expect.any(Number), col: expect.any(Number) });
    expect(errors[0]?.line).toBeGreaterThanOrEqual(3);
  });

  it('reports duplicate variable names', () => {
    const { errors } = loadSchema('A:\n  kind: string\nA:\n  kind: url\n');
    expect(errors[0]).toMatchObject({ line: 3 });
  });

  it('treats an empty file as an empty schema', () => {
    expect(loadSchema('')).toEqual({ schema: { vars: {}, migrations: [] }, errors: [], warnings: [] });
  });

  it('accepts an optional multi-line description', () => {
    const { schema, errors, warnings } = loadSchema('A:\n  kind: string\n  description: |\n    Line one.\n    Line two.\n');
    expect(errors).toEqual([]);
    expect(warnings).toEqual([]);
    expect(schema.vars.A?.description).toBe('Line one.\nLine two.\n');
  });

  it('description must be a string and is not an env override', () => {
    const bad = loadSchema('A:\n  kind: string\n  description: 3\n').errors;
    expect(bad).toHaveLength(1);
    expect(bad[0]).toMatchObject({ path: 'A.description', message: 'Expected a string' });
    const env = loadSchema('A:\n  kind: string\n  env:\n    prod:\n      description: x\n').errors;
    expect(env[0]).toMatchObject({ path: 'A.env.prod.description', message: 'Unknown override (allowed: required, default)' });
  });

  it('description must not be empty or whitespace only; label stays as it was', () => {
    for (const d of ['""', '"  "', '|\n    \n']) {
      const { errors } = loadSchema(`A:\n  kind: string\n  description: ${d}\n`);
      expect(errors, d).toHaveLength(1);
      expect(errors[0]).toMatchObject({ path: 'A.description', message: 'Expected a non-empty string' });
    }
    expect(loadSchema('A:\n  kind: string\n  label: ""\n').errors).toEqual([]);
  });
});
