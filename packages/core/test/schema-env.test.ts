import { describe, expect, it } from 'vitest';
import { loadSchema, resolveSpec } from '../src/index.js';

const { schema } = loadSchema(`
SENTRY_DSN:
  kind: url
  required: false
  env:
    production: { required: true }
LOG_LEVEL:
  kind: select
  options: [debug, warn]
  default: debug
  env:
    production: { default: warn }
PAYMENT_API_KEY:
  kind: string
  source: vault:payments/gateway
`);

describe('env overrides and source', () => {
  it('applies overrides of the named environment only', () => {
    expect(resolveSpec(schema.vars.SENTRY_DSN!, 'production')).toEqual({ kind: 'url', required: true });
    expect(resolveSpec(schema.vars.SENTRY_DSN!, 'staging')).toEqual({ kind: 'url', required: false });
    expect(resolveSpec(schema.vars.SENTRY_DSN!)).toEqual({ kind: 'url', required: false });
    expect(resolveSpec(schema.vars.LOG_LEVEL!, 'production')).toMatchObject({ default: 'warn' });
  });

  it('keeps source: vault:… as data', () => {
    expect(schema.vars.PAYMENT_API_KEY).toEqual({ kind: 'string', source: 'vault:payments/gateway' });
    expect(resolveSpec(schema.vars.PAYMENT_API_KEY!, 'production').source).toBe('vault:payments/gateway');
  });

  it('checks an overridden default against the kind', () => {
    expect(loadSchema('P:\n  kind: port\n  env:\n    prod: { default: 0 }\n').errors.map((e) => [e.line, e.path, e.message])).toEqual([
      [4, 'P.env.prod.default', 'Invalid default: Must be a port number (1-65535)'],
    ]);
  });
});
