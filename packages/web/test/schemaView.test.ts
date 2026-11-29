import { describe, expect, it } from 'vitest';
import { HIDDEN, type Manifest, type VarSpec } from '@envguardhq/core';
import { translate } from '../src/i18n.js';
import { NO_FILTERS, overrideLines, pickSelection, ruleLines, schemaRows, sinceVersion, snippetYaml, type T } from '../src/schemaView.js';

const base: Record<string, VarSpec> = {
  APP_KEY: { kind: 'secret', generate: 'base64:32', label: 'Application encryption key' },
  DATABASE_URL: { kind: 'url', label: 'Database' },
  MAIL_HOST: { kind: 'string' },
  PAYMENT_API_KEY: { kind: 'string', pattern: '^sk_(live|test)_', label: 'Payment gateway key', source: 'vault:payments/gateway' },
  SENTRY_DSN: { kind: 'url', required: false, env: { prod: { required: true } } },
};
const mk = (version: string, vars: Record<string, VarSpec>, migrations: Manifest['migrations'] = []): Manifest => ({
  manifestVersion: 1, project: 'shop', version, createdAt: '2026-01-01T00:00:00Z', vars, migrations, sha256: 'x',
});
const m12 = mk('1.2.0', base);
const { MAIL_HOST, ...rest } = base;
const m130 = mk(
  '1.30.0',
  {
    ...rest,
    SMTP_HOST: { ...(MAIL_HOST as VarSpec) },
    MAILER: { kind: 'select', options: ['smtp', 'ses', 'log'], default: 'smtp', since: '1.30.0' },
    QUEUE_DRIVER: { kind: 'select', options: ['sync', 'redis'], default: 'redis', since: '1.30.0' },
  },
  [
    { since: '1.18.0', rename: 'MAIL_HOST', to: 'SMTP_HOST' },
    { since: '1.30.0', remove: 'LEGACY_CACHE', reason: 'Replaced by Redis' },
  ],
);
const keys = (m: Manifest, prev: Manifest | undefined, f = NO_FILTERS, q = '') => schemaRows(m, prev, f, q).map((r) => r.key);
const row = (k: string) => schemaRows(m130, m12, NO_FILTERS, '').find((r) => r.key === k)!;
const rowOf = (spec: VarSpec) => schemaRows(mk('1.0.0', { X: spec }), undefined, NO_FILTERS, '')[0]!;
const sk: T = (k, p) => translate('sk', k, p);
const en: T = (k, p) => translate('en', k, p);

describe('schemaRows', () => {
  it('rows are alphabetical and filters combine', () => {
    const all = keys(m130, m12);
    expect(all).toEqual([...all].sort());
    expect(keys(m130, m12, { ...NO_FILTERS, vault: true })).toEqual(['PAYMENT_API_KEY']);
    expect(keys(m130, m12, { ...NO_FILTERS, secrets: true, generated: true })).toEqual(['APP_KEY']);
    expect(keys(m130, m12, NO_FILTERS, 'gateway')).toEqual(['PAYMENT_API_KEY']);
    expect(keys(m130, m12, NO_FILTERS, 'GATEWAY')).toEqual(['PAYMENT_API_KEY']);
    expect(keys(mk('1', { A: { kind: 'string', description: 'Pays the Bills' }, B: { kind: 'string', deprecated: 'x' } }), undefined, NO_FILTERS, 'bills')).toEqual(['A']);
    expect(keys(mk('1', { A: { kind: 'string' }, B: { kind: 'string', deprecated: 'x' } }), undefined, { ...NO_FILTERS, deprecated: true })).toEqual(['B']);
  });

  it('new in this version ignores renames', () => {
    expect(row('MAILER').isNew).toBe(true);
    expect(row('QUEUE_DRIVER').isNew).toBe(true);
    expect(row('SMTP_HOST').isNew).toBe(false);
    expect(row('APP_KEY').isNew).toBe(false);
    expect(schemaRows(m130, undefined, NO_FILTERS, '').some((r) => r.isNew)).toBe(false);
    expect(keys(m130, m12, { ...NO_FILTERS, isNew: true })).toEqual(['MAILER', 'QUEUE_DRIVER']);
  });

  it('requiredness with overrides', () => {
    expect(row('SENTRY_DSN').required).toEqual({ type: 'only', envs: ['prod'] });
    expect(rowOf({ kind: 'string', required: true, env: { staging: { required: false } } }).required).toEqual({ type: 'except', envs: ['staging'] });
    expect(rowOf({ kind: 'string', required: false }).required).toEqual({ type: 'no' });
    expect(rowOf({ kind: 'string' }).required).toEqual({ type: 'yes' });
    expect(rowOf({ kind: 'string', env: { prod: { default: 'x' } } }).required).toEqual({ type: 'yes' });
  });

  it('value source order and hidden defaults', () => {
    expect(row('PAYMENT_API_KEY').value).toEqual({ type: 'vault', path: 'payments/gateway' });
    expect(row('APP_KEY').value).toEqual({ type: 'generate', spec: 'base64:32' });
    expect(row('MAILER').value).toEqual({ type: 'default', text: 'smtp' });
    expect(row('DATABASE_URL').value).toEqual({ type: 'operator' });
    expect(rowOf({ kind: 'secret', default: HIDDEN }).value).toEqual({ type: 'defaultHidden' });
    const v = rowOf({ kind: 'url', default: 'postgres://u:pw@h/db' }).value;
    expect(v.type).toBe('default');
    expect(JSON.stringify(v)).not.toContain('pw');
  });
});

describe('sinceVersion', () => {
  it('follows renames and prefers since:', () => {
    expect(sinceVersion('SMTP_HOST', m130, [m12, m130])).toBe('1.2.0');
    expect(sinceVersion('SMTP_HOST', m130, [m130, m12])).toBe('1.2.0');
    expect(sinceVersion('MAILER', m130, [m12, m130])).toBe('1.30.0');
    expect(sinceVersion('APP_KEY', m130, [m130])).toBeNull();
  });
});

describe('ruleLines', () => {
  it('speaks sk and en', () => {
    const app = m130.vars.APP_KEY as VarSpec;
    expect(ruleLines('APP_KEY', app, sk)).toContainEqual({ label: 'Generuje sa', text: 'base64, 32 bajtov' });
    expect(ruleLines('APP_KEY', app, en).map((l) => l.text)).toContain('base64, 32 bytes');
    const hidden: VarSpec = { kind: 'secret', default: HIDDEN };
    expect(ruleLines('X', hidden, sk).find((l) => l.label === 'Predvolená')?.text).toBe('nastavená, skrytá');
    expect(ruleLines('X', hidden, en).find((l) => l.label === 'Default')?.text).toBe('set, hidden');
    const pay = m130.vars.PAYMENT_API_KEY as VarSpec;
    expect(ruleLines('PAYMENT_API_KEY', pay, sk)[0]?.text).toContain('maskuje');
    expect(ruleLines('PAYMENT_API_KEY', pay, en)[0]?.text).toContain('masked');
    // the vault row carries the path on its own, so the screen can show it prominently
    expect(ruleLines('PAYMENT_API_KEY', pay, sk).find((l) => l.label === 'Hodnota')).toMatchObject({ vault: 'payments/gateway', text: 'z vaultu payments/gateway, inak ju zadá operátor' });
    expect(ruleLines('APP_KEY', m130.vars.APP_KEY as VarSpec, sk).some((l) => 'vault' in l)).toBe(false);
  });

  it('covers only filled fields, in order', () => {
    expect(ruleLines('A', { kind: 'string' }, en).map((l) => l.label)).toEqual(['Type', 'Required']);
    const full: VarSpec = { kind: 'string', min: 2, max: 9, pattern: '^a', placeholder: 'p', hint: 'h', deprecated: 'old', options: ['a', 'b'], default: 'a' };
    expect(ruleLines('A', full, en).map((l) => l.label)).toEqual(['Type', 'Required', 'Default', 'Options', 'Format', 'Range', 'Placeholder', 'Hint', 'Deprecated']);
  });

  it('range: characters for string/secret, values for number/port, nothing for url', () => {
    const range = (spec: VarSpec) => ruleLines('A', spec, en).find((l) => l.label === 'Range')?.text;
    expect(range({ kind: 'string', min: 2, max: 9 })).toBe('length 2 to 9 characters');
    expect(range({ kind: 'number', min: 300 })).toBe('at least 300');
    expect(range({ kind: 'port', max: 9000 })).toBe('at most 9000');
    expect(range({ kind: 'url', min: 1 })).toBeUndefined();
  });

  it('generators in words', () => {
    const gen = (g: NonNullable<VarSpec["generate"]>) => ruleLines('A', { kind: 'secret', generate: g }, en).find((l) => l.label === 'Generated')?.text;
    expect(gen('uuid')).toBe('UUID');
    expect(gen('alnum:24')).toBe('24 characters');
    expect(gen('hex:16')).toBe('hex, 16 bytes');
  });

  it('never prints a sensitive default or a url password', () => {
    const secret = ruleLines('A', { kind: 'secret', default: 'hunter2' }, sk);
    expect(JSON.stringify(secret)).not.toContain('hunter2');
    expect(JSON.stringify(ruleLines('A', { kind: 'url', default: 'postgres://u:pw@h/db' }, sk))).not.toContain('pw@');
  });

  it('vault and requiredness texts', () => {
    expect(ruleLines('A', { kind: 'string', source: 'vault:p/q' }, sk).find((l) => l.label === 'Hodnota')?.text).toContain('p/q');
    expect(ruleLines('A', { kind: 'string', required: false, env: { prod: { required: true } } }, sk)[1]?.text).toBe('len prod');
    expect(ruleLines('A', { kind: 'string', env: { staging: { required: false } } }, en)[1]?.text).toBe('yes, except staging');
  });
});

describe('overrideLines', () => {
  it('alphabetical, default hidden for sensitive', () => {
    const spec: VarSpec = { kind: 'secret', env: { prod: { required: true, default: 'x' }, dev: { required: false } } };
    const lines = overrideLines(spec, en);
    expect(lines.map((l) => l.env)).toEqual(['dev', 'prod']);
    expect(JSON.stringify(lines)).not.toContain('"x"');
    expect(lines[1]?.text).toContain('set, hidden');
    expect(overrideLines({ kind: 'string' }, en)).toEqual([]);
    expect(overrideLines({ kind: 'string', env: { a: { default: 'v' } } }, en)[0]?.text).toContain('v');
  });
});

describe('pickSelection', () => {
  it('falls back to the latest version and first variable', () => {
    expect(pickSelection(['1.2.0', '1.30.0'], ['A', 'B'], { version: '9.9.9', var: 'NOPE' })).toEqual({ version: '1.30.0', key: 'A' });
    expect(pickSelection(['1.30.0', '1.2.0'], ['A', 'B'], {})).toEqual({ version: '1.30.0', key: 'A' });
    expect(pickSelection(['1.2.0', '1.30.0'], ['A', 'B'], { version: '1.2.0', var: 'B' })).toEqual({ version: '1.2.0', key: 'B' });
    expect(pickSelection(['1.2.0'], [], { version: null, var: null })).toEqual({ version: '1.2.0', key: null });
  });
});

describe('snippetYaml', () => {
  const SENTINEL = 'snippet-sentinel-value';
  it('hides the default of an unredacted sensitive spec, base and env overrides', () => {
    for (const spec of [
      { kind: 'secret', default: SENTINEL, env: { prod: { default: `${SENTINEL}-prod` }, dev: { required: false } } },
      { kind: 'string', source: 'vault:x', default: SENTINEL, env: { prod: { default: `${SENTINEL}-prod` } } },
    ] satisfies VarSpec[]) {
      const out = snippetYaml('S', spec);
      expect(out).not.toContain(SENTINEL);
      expect(out).toContain('  default: "•••" # hidden');
      expect(out).toContain('      default: "•••" # hidden');
      expect(spec.default).toBe(SENTINEL); // the input is not mutated
    }
  });

  it('masks url passwords in base and env override defaults', () => {
    const out = snippetYaml('DB', { kind: 'url', default: 'postgres://u:hunter2@h/db', env: { prod: { default: 'postgres://u:prodpw@h/db' } } });
    expect(out).not.toContain('hunter2');
    expect(out).not.toContain('prodpw');
    expect(out).toContain('postgres://u:');
  });
});
