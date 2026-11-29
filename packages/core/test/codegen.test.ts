import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { generateTs, loadSchema, validateValue, type VarSpec } from '../src/index.js';

const repo = join(import.meta.dirname, '../../..');
const example = readFileSync(join(repo, 'examples/shop-backend/env.schema.yaml'), 'utf8');
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'envguard-codegen-')));
const file = join(dir, 'env.ts');
writeFileSync(file, generateTs(loadSchema(example).schema));
const mod = (await import(file)) as typeof import('./fixtures/codegen-shape.js');

const valid = {
  APP_KEY: 'q3J0eXBl', APP_ENV: 'production', DATABASE_URL: 'postgres://u:p@db/shop', SMTP_HOST: 'mail', SMTP_PORT: '2525',
  SESSION_TTL: '9000', PAYMENT_API_KEY: 'sk_live_1', SENTRY_DSN: '',
};

describe('generated TypeScript loader', () => {
  it('returns typed values with defaults applied', () => {
    const env = mod.loadEnv(valid);
    expect(env).toEqual({
      APP_KEY: 'q3J0eXBl', APP_ENV: 'production', DATABASE_URL: 'postgres://u:p@db/shop', LOG_LEVEL: 'info', MAILER: 'smtp', QUEUE_DRIVER: 'redis',
      SMTP_HOST: 'mail', SMTP_PORT: 2525, SESSION_TTL: 9000, PAYMENT_API_KEY: 'sk_live_1',
    });
  });

  it('applies env overrides and reports every problem without values', () => {
    expect(() => mod.loadEnv(valid, { env: 'prod' })).toThrow(/SENTRY_DSN: Missing required value/);
    try {
      mod.loadEnv({ ...valid, SMTP_PORT: 'sentinel-x', PAYMENT_API_KEY: 'sentinel-y', APP_KEY: undefined });
      expect.unreachable();
    } catch (e) {
      const err = e as InstanceType<typeof mod.EnvError>;
      expect(err.name).toBe('EnvError');
      expect(err.issues).toEqual([
        { key: 'APP_KEY', message: 'Missing required value' },
        { key: 'SMTP_PORT', message: 'Must be a port number (1-65535)' },
        { key: 'PAYMENT_API_KEY', message: 'Does not match the required pattern' },
      ]);
      expect(err.message).not.toContain('sentinel');
    }
  });

  it('validates exactly like core validateValue', () => {
    const specs: VarSpec[] = [
      { kind: 'url' }, { kind: 'email' }, { kind: 'number', min: -5, max: 1e4 }, { kind: 'port', max: 9000 }, { kind: 'boolean' },
      { kind: 'select', options: ['a', 'b c'] }, { kind: 'string', min: 2, max: 5, pattern: '^[a-z]' }, { kind: 'secret', required: false },
    ];
    const value = fc.oneof(fc.string({ maxLength: 12 }), fc.constantFrom('', '0', '65536', '1e3', 'true', 'on', 'a@b.sk', 'http://x', 'b c', '.5', '+7'));
    fc.assert(fc.property(fc.constantFrom(...specs), value, (spec, v) => mod.checkValue(spec, v) === validateValue(spec, v)), { numRuns: 3000 });
  });

  it('type-checks: required, optional, unions and numbers', () => {
    writeFileSync(
      join(dir, 'use.ts'),
      `import { loadEnv, type Env } from './env.js';
const env: Env = loadEnv({});
const port: number = env.SMTP_PORT;
const mode: 'local' | 'staging' | 'production' = env.APP_ENV;
const dsn: string | undefined = env.SENTRY_DSN;
// @ts-expect-error optional values are not plain strings
const bad: string = env.SENTRY_DSN;
// @ts-expect-error unknown keys do not exist
env.NOPE;
export { port, mode, dsn, bad };
`,
    );
    const tsc = join(repo, 'node_modules/.bin/tsc');
    const r = spawnSync(tsc, ['--noEmit', '--strict', '--exactOptionalPropertyTypes', '--module', 'nodenext', '--target', 'es2022', '--lib', 'es2022,dom', '--types', '', join(dir, 'use.ts')], { encoding: 'utf8' });
    expect(r.stdout + r.stderr).toBe('');
    expect(r.status).toBe(0);
  });

  it('description goes into JSDoc', () => {
    const schema = {
      vars: { A: { kind: 'string', label: 'L', hint: 'H', description: 'Why.\nMore. */ end' }, B: { kind: 'string', label: 'L' } },
      migrations: [],
    } satisfies Parameters<typeof generateTs>[0];
    const lines = generateTs(schema).split('\n');
    const at = lines.indexOf('  /**');
    expect(lines.slice(at, at + 6)).toEqual(['  /**', '   * L – H', '   *', '   * Why.', '   * More. * / end', '   */']);
    expect(lines).toContain('  /** L */');
  });

  it('@deprecated is the last JSDoc line, after the description', () => {
    const schema = { vars: { A: { kind: 'string', label: 'L', description: 'Why.', deprecated: '2.0.0 */' } }, migrations: [] } satisfies Parameters<typeof generateTs>[0];
    const lines = generateTs(schema).split('\n');
    const at = lines.indexOf('  /**');
    expect(lines.slice(at, at + 7)).toEqual(['  /**', '   * L', '   *', '   * Why.', '   *', '   * @deprecated 2.0.0 * /', '   */']);
  });
});
