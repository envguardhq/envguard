import { describe, expect, it } from 'vitest';
import { checkEnv, parse } from '../src/index.js';
import { manifest, SENTINEL } from './helpers.js';

const schema = `
APP_KEY: { kind: secret, generate: base64:32 }
MAILER: { kind: select, options: [smtp, ses, log], default: smtp }
SMTP_HOST: { kind: string }
SMTP_PORT: { kind: port, default: 587 }
DATABASE_URL: { kind: url }
SENTRY_DSN: { kind: url, required: false, env: { production: { required: true } } }
OLD_API: { kind: string, required: false, deprecated: Use NEW_API }
$migrations:
  - { since: 1.18.0, rename: MAIL_HOST, to: SMTP_HOST }
  - { since: 1.30.0, remove: LEGACY_CACHE, reason: Replaced by Redis }
`;
const env = `# envguard: version=1.2.0
MAIL_HOST=mail.shop.sk
SMTP_PORT=99999
DATABASE_URL=postgres://u:${SENTINEL}@db/shop
LEGACY_CACHE=memcached://10.0.0.5
CUSTOM=1
OLD_API=x
`;

describe('checkEnv', () => {
  it('classifies every variable', async () => {
    const r = checkEnv(await manifest(schema, '1.30.0'), parse(env));
    expect(r.fromVersion).toBe('1.2.0');
    expect(r.toVersion).toBe('1.30.0');
    expect(r.items).toEqual([
      { key: 'APP_KEY', status: 'missing', kind: 'secret', autoFix: true },
      { key: 'MAILER', status: 'missing', kind: 'select', autoFix: false, hasDefault: true },
      { key: 'SMTP_HOST', status: 'rename', kind: 'string', from: 'MAIL_HOST', autoFix: true },
      { key: 'SMTP_PORT', status: 'invalid', kind: 'port', line: 3, message: 'Must be a port number (1-65535)', autoFix: false },
      { key: 'DATABASE_URL', status: 'ok', kind: 'url' },
      { key: 'SENTRY_DSN', status: 'optional', kind: 'url' },
      { key: 'OLD_API', status: 'deprecated', kind: 'string', line: 7, reason: 'Use NEW_API' },
      { key: 'LEGACY_CACHE', status: 'deprecated', line: 5, since: '1.30.0', reason: 'Replaced by Redis' },
      { key: 'CUSTOM', status: 'extra', line: 6 },
    ]);
    expect(r.summary).toEqual({ ok: 1, missing: 2, invalid: 1, renamed: 1, deprecated: 2, extra: 1 });
    expect(r.needsInput).toEqual(['MAILER', 'SMTP_PORT']);
  });

  it('applies env overrides', async () => {
    const r = checkEnv(await manifest(schema, '1.30.0'), parse(env), { env: 'production' });
    expect(r.items.find((i) => i.key === 'SENTRY_DSN')).toMatchObject({ status: 'missing', autoFix: false });
  });

  it('with defaults = skip, a missing variable with a default is fine', async () => {
    const r = checkEnv(await manifest(schema, '1.30.0'), parse(env), { defaults: 'skip' });
    expect(r.items.find((i) => i.key === 'MAILER')).toEqual({ key: 'MAILER', status: 'default', kind: 'select' });
    expect(r.needsInput).toEqual(['SMTP_PORT']);
  });

  it('uses --from over the header, and the header decides which migrations apply', async () => {
    const m = await manifest(schema, '1.30.0');
    const r = checkEnv(m, parse(env.replace('version=1.2.0', 'version=1.20.0')));
    expect(r.items.find((i) => i.key === 'SMTP_HOST')).toMatchObject({ status: 'missing' });
    expect(r.items.find((i) => i.key === 'MAIL_HOST')).toMatchObject({ status: 'extra' });
    expect(checkEnv(m, parse(env.replace('version=1.2.0', 'version=1.20.0')), { fromVersion: '1.0.0' }).items.find((i) => i.key === 'SMTP_HOST')).toMatchObject({ status: 'rename' });
  });

  it('applies all migrations when the starting version is unknown', async () => {
    const r = checkEnv(await manifest(schema, '1.30.0'), parse(env.replace(/^# envguard.*\n/, '')));
    expect(r.fromVersion).toBeUndefined();
    expect(r.items.find((i) => i.key === 'SMTP_HOST')).toMatchObject({ status: 'rename' });
  });

  it('a clean file is all ok', async () => {
    const m = await manifest('A: { kind: string }\nB: { kind: number, required: false }\n', '1.0.0');
    const r = checkEnv(m, parse('A=x\nB=\n'));
    expect(r.items.map((i) => i.status)).toEqual(['ok', 'ok']);
    expect(r.needsInput).toEqual([]);
  });

  it('never contains values', async () => {
    const r = checkEnv(await manifest(schema, '1.30.0'), parse(env + `SMTP_HOST=${SENTINEL}\nAPP_KEY=${SENTINEL}\n`));
    expect(JSON.stringify(r)).not.toContain('sentinel');
  });
});
