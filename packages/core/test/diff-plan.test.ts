import { describe, expect, it } from 'vitest';
import { applySync, getValue, parse, planSync, readHeader, serialize } from '../src/index.js';
import { manifest, SENTINEL } from './helpers.js';

const schema = `
APP_KEY: { kind: secret, generate: base64:32, label: Application key }
MAILER: { kind: select, options: [smtp, ses], default: smtp, label: How e-mails are sent }
SMTP_HOST: { kind: string }
SMTP_PORT: { kind: port, default: 587 }
SESSION_TTL: { kind: number, default: 7200 }
DATABASE_URL: { kind: url }
SENTRY_DSN: { kind: url, required: false }
$migrations:
  - { since: 1.18.0, rename: MAIL_HOST, to: SMTP_HOST }
  - { since: 1.30.0, remove: LEGACY_CACHE, reason: Replaced by Redis }
`;
const env = `# envguard: version=1.2.0
MAIL_HOST=mail.shop.sk
SMTP_PORT=99999
# envguard:default
SESSION_TTL=3600
DATABASE_URL=postgres://db/shop
LEGACY_CACHE=memcached://x
broken line
`;

describe('planSync', () => {
  it('lists renames, removals, generated secrets, questions and default updates', async () => {
    const plan = planSync(await manifest(schema, '1.30.0'), parse(env));
    expect(plan.renames).toEqual([{ from: 'MAIL_HOST', to: 'SMTP_HOST', since: '1.18.0' }]);
    expect(plan.removals).toEqual([{ key: 'LEGACY_CACHE', since: '1.30.0', reason: 'Replaced by Redis' }]);
    expect(plan.generate.map((g) => [g.key, g.spec.generate])).toEqual([['APP_KEY', 'base64:32']]);
    expect(plan.ask.map((a) => [a.key, a.reason, a.default])).toEqual([
      ['MAILER', 'missing', 'smtp'],
      ['SMTP_PORT', 'invalid', '587'],
    ]);
    expect(plan.updateDefaults).toEqual([{ key: 'SESSION_TTL', to: '7200' }]);
    expect(plan.invalidLines).toEqual([8]);
    expect(plan.needsInput).toEqual(['MAILER', 'SMTP_PORT']);
  });

  it('with defaults = skip does not ask for variables that have a default', async () => {
    const plan = planSync(await manifest(schema, '1.30.0'), parse(env), { defaults: 'skip' });
    expect(plan.ask.map((a) => a.key)).toEqual(['SMTP_PORT']);
  });

  it('is empty for an up-to-date file', async () => {
    const m = await manifest('A: { kind: string }\n', '1.0.0');
    const plan = planSync(m, parse('A=x\n'));
    expect(plan.renames.length + plan.removals.length + plan.generate.length + plan.ask.length + plan.updateDefaults.length).toBe(0);
  });
});

describe('applySync', () => {
  const meta = { version: '1.30.0', date: '2026-11-26', synced: '2026-11-26T01:00Z' };

  it('writes renames, fixes, new values in a block and the header', async () => {
    const m = await manifest(schema, '1.30.0');
    const doc = parse(env);
    const plan = planSync(m, doc);
    const out = serialize(applySync(doc, plan, { APP_KEY: SENTINEL, MAILER: 'smtp', SMTP_PORT: '2525', SESSION_TTL: '7200' }, meta));
    expect(out).toBe(`# envguard: version=1.30.0 synced=2026-11-26T01:00Z
SMTP_HOST=mail.shop.sk
SMTP_PORT=2525
# envguard:default
SESSION_TTL=7200
DATABASE_URL=postgres://db/shop
# [envguard] deprecated since 1.30.0: Replaced by Redis
# LEGACY_CACHE=memcached://x
broken line

# --- added by envguard 1.30.0 (2026-11-26) ---
# Application key
APP_KEY=${SENTINEL} # generated
# How e-mails are sent
# envguard:default
MAILER=smtp
`);
    expect(readHeader(parse(out))?.version).toBe('1.30.0');
  });

  it('skips a default update that was not accepted and drops the marker for a custom answer', async () => {
    const m = await manifest(schema, '1.30.0');
    const doc = parse(env);
    const plan = planSync(m, doc);
    const out = applySync(doc, plan, { APP_KEY: 'k', MAILER: 'ses', SMTP_PORT: '587' }, meta);
    expect(getValue(out, 'SESSION_TTL')).toBe('3600');
    expect(serialize(out)).toContain('\nMAILER=ses\n');
    expect(serialize(out)).not.toContain('# envguard:default\nMAILER');
    expect(serialize(out)).toContain('# envguard:default\nSMTP_PORT=587\n');
  });

  it('refuses to write when a required value is missing or invalid', async () => {
    const m = await manifest(schema, '1.30.0');
    const doc = parse(env);
    const plan = planSync(m, doc);
    expect(() => applySync(doc, plan, { APP_KEY: 'k', SMTP_PORT: '2525' }, meta)).toThrow(/Missing value for MAILER/);
    expect(() => applySync(doc, plan, { APP_KEY: 'k', MAILER: 'nope', SMTP_PORT: '2525' }, meta)).toThrow(/Invalid value for MAILER: Must be one of/);
    try {
      applySync(doc, plan, { APP_KEY: 'k', MAILER: 'smtp', SMTP_PORT: SENTINEL }, meta);
    } catch (e) {
      expect((e as Error).message).not.toContain('sentinel');
    }
  });
});
