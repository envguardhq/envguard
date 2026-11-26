import { describe, expect, it } from 'vitest';
import { loadSchema } from '../src/index.js';

const errorsOf = (yaml: string) => loadSchema(yaml).errors.map((e) => `${e.line}:${e.path}: ${e.message}`);
const warningsOf = (yaml: string) => loadSchema(yaml).warnings.map((e) => `${e.line}:${e.path}: ${e.message}`);

describe('schema validation', () => {
  it('requires kind and checks its value', () => {
    expect(errorsOf('A:\n  label: x\n')).toEqual(['2:A: Missing required field "kind"']);
    expect(errorsOf('A:\n  kind: text\n')).toEqual([
      '2:A.kind: Unknown kind "text" (expected one of: secret, select, string, url, email, number, port, boolean)',
    ]);
  });

  it('rejects invalid variable names and unknown $ keys', () => {
    expect(errorsOf('my-var:\n  kind: string\n')).toEqual(['1:my-var: Invalid variable name (use letters, digits and _; must not start with a digit)']);
    expect(errorsOf('$foo: 1\n')).toEqual(['1:$foo: Keys starting with $ are reserved for EnvGuard ($schema, $migrations)']);
  });

  it('requires a map per variable', () => {
    expect(errorsOf('A: string\n')).toEqual(['1:A: Expected a map with at least "kind"']);
  });

  it('checks field types', () => {
    expect(
      errorsOf('A:\n  kind: number\n  required: maybe\n  min: low\n  label: 3\n  default: [1]\n'),
    ).toEqual([
      '3:A.required: Expected true or false',
      '4:A.min: Expected a number',
      '5:A.label: Expected a string',
      '6:A.default: Expected a string, number or boolean',
    ]);
  });

  it('checks select options', () => {
    expect(errorsOf('A:\n  kind: select\n')).toEqual(['2:A: A select needs "options"']);
    expect(errorsOf('A:\n  kind: select\n  options: []\n')).toEqual(['3:A.options: Expected a non-empty list of strings']);
    expect(errorsOf('A:\n  kind: select\n  options: [a, b]\n  default: c\n')).toEqual(['4:A.default: Default must be one of the options']);
  });

  it('checks pattern and generate', () => {
    expect(errorsOf('A:\n  kind: string\n  pattern: "["\n')).toEqual(['3:A.pattern: Invalid regular expression']);
    expect(errorsOf('A:\n  kind: secret\n  generate: hex\n')).toEqual([
      '3:A.generate: Expected hex:N, base64:N, base64url:N, alnum:N or uuid',
    ]);
    expect(errorsOf('A:\n  kind: string\n  generate: uuid\n')).toEqual(['3:A.generate: Only a secret can be generated']);
  });

  it('requires versions to be strings, so 1.30 is not read as 1.3', () => {
    expect(errorsOf('A:\n  kind: string\n  since: 1.30\n')).toEqual([
      '3:A.since: Write the version as a string, e.g. "1.30" (YAML reads 1.30 as the number 1.3)',
    ]);
    expect(errorsOf('A:\n  kind: string\n  since: 1.30.0\n  deprecated: soon\n')).toEqual([]);
  });

  it('checks env overrides and source', () => {
    expect(errorsOf('A:\n  kind: url\n  env:\n    prod: { required: yes }\n')).toEqual(['4:A.env.prod.required: Expected true or false']);
    expect(errorsOf('A:\n  kind: url\n  env:\n    prod: { label: x }\n')).toEqual([
      '4:A.env.prod.label: Unknown override (allowed: required, default)',
    ]);
    expect(errorsOf('A:\n  kind: string\n  source: payments/gateway\n')).toEqual(['3:A.source: Expected vault:<path>']);
  });

  it('warns about unknown fields and options outside select', () => {
    const yaml = 'A:\n  kind: string\n  requird: false\n  options: [a]\n';
    expect(errorsOf(yaml)).toEqual([]);
    expect(warningsOf(yaml)).toEqual(['3:A.requird: Unknown field "requird" is ignored', '4:A.options: "options" is only used by kind select']);
    expect(loadSchema(yaml).schema.vars.A).toEqual({ kind: 'string', options: ['a'] });
  });

  it('collects several errors at once', () => {
    expect(errorsOf('A:\n  kind: nope\nB:\n  label: x\n')).toHaveLength(2);
  });
});
