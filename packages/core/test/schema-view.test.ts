import { describe, expect, it } from 'vitest';
import { HIDDEN, loadSchema, redactSensitiveDefaults, specYaml, type Manifest, type VarSpec } from '../src/index.js';

const manifest = (vars: Manifest['vars']): Manifest => ({
  manifestVersion: 1,
  project: 'p',
  version: '1.0.0',
  createdAt: '2026-01-01T00:00:00Z',
  vars: Object.assign(Object.create(null) as Manifest['vars'], vars),
  migrations: [],
  sha256: 'abc',
});

describe('redactSensitiveDefaults', () => {
  it('redacts defaults of secret and vault-sourced variables, including env overrides', () => {
    const input = manifest({
      S: { kind: 'secret', default: 'sk_SENTINEL', env: { prod: { default: 'p_SENTINEL' } } },
      V: { kind: 'string', source: 'vault:a/b', default: 'v_SENTINEL' },
      N: { kind: 'string', default: 'plain' },
    });
    const result = redactSensitiveDefaults(input);
    expect(JSON.stringify(result)).not.toContain('SENTINEL');
    expect(result.vars.S!.default).toBe(HIDDEN);
    expect(result.vars.S!.env!.prod!.default).toBe(HIDDEN);
    expect(result.vars.V!.default).toBe(HIDDEN);
    expect(result.vars.N!.default).toBe('plain');
    expect(result.sha256).toBe('abc');
    expect(Object.getPrototypeOf(result.vars)).toBeNull();
    expect(JSON.stringify(input)).toContain('sk_SENTINEL');
    expect(JSON.stringify(input)).toContain('p_SENTINEL');
  });
});

describe('redactSensitiveDefaults (override only)', () => {
  it('hides an env override default without adding a base default', () => {
    const r = redactSensitiveDefaults(manifest({ S: { kind: 'secret', env: { prod: { default: 'p_SENTINEL' } } } }));
    expect(r.vars.S!.env!.prod!.default).toBe(HIDDEN);
    expect('default' in r.vars.S!).toBe(false);
  });
});

describe('specYaml', () => {
  it('round-trips through loadSchema', () => {
    const spec: VarSpec = {
      kind: 'string',
      label: 'a: b',
      description: 'Line # one\n* two\n<script>x</script>\n',
      placeholder: 'no',
      pattern: '^sk_(live|test)_',
      default: 'sk_test_no',
      env: { prod: { required: true } },
    };
    const { schema, errors } = loadSchema(specYaml('K', spec));
    expect(errors).toEqual([]);
    expect(schema.vars.K).toEqual(spec);
  });

  it('orders fields and marks hidden defaults', () => {
    const spec: VarSpec = { default: HIDDEN, label: 'L', kind: 'secret' };
    const lines = specYaml('K', spec).split('\n');
    expect(lines.slice(0, 4).map((l) => l.split(':')[0])).toEqual(['K', '  kind', '  label', '  default']);
    expect(lines[3]).toBe('  default: "•••" # hidden');
  });

  it('marks hidden env override defaults too', () => {
    const out = specYaml('K', { kind: 'secret', env: { prod: { default: HIDDEN } } });
    expect(out.split('\n')).toContain('      default: "•••" # hidden');
  });
});
