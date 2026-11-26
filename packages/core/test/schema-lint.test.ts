import { describe, expect, it } from 'vitest';
import { lintSchema, loadSchema } from '../src/index.js';

const lint = (yaml: string) => lintSchema(yaml).map((w) => `${w.line}:${w.path}: ${w.message}`);

describe('lintSchema', () => {
  it('flags YAML 1.1 booleans that YAML 1.2 keeps as strings', () => {
    expect(lint('A:\n  kind: select\n  options: [yes, no, maybe]\n  default: off\n')).toEqual([
      '3:A.options[0]: Unquoted yes is a string here but a boolean in YAML 1.1 tools; write "yes"',
      '3:A.options[1]: Unquoted no is a string here but a boolean in YAML 1.1 tools; write "no"',
      '4:A.default: Unquoted off is a string here but a boolean in YAML 1.1 tools; write "off"',
    ]);
  });

  it('flags numbers that lose their original spelling', () => {
    expect(lint('A:\n  kind: string\n  default: 08\nB:\n  kind: number\n  default: 1e3\nC:\n  kind: string\n  default: 1.10\nD:\n  kind: string\n  default: 0x1F\n')).toEqual([
      '3:A.default: Unquoted 08 is read as the number 8; quote it to keep the text',
      '6:B.default: Unquoted 1e3 is read as the number 1000; quote it to keep the text',
      '9:C.default: Unquoted 1.10 is read as the number 1.1; quote it to keep the text',
      '12:D.default: Unquoted 0x1F is read as the number 31; quote it to keep the text',
    ]);
  });

  it('accepts quoted values, plain numbers and keys', () => {
    expect(lint('A:\n  kind: select\n  options: ["yes", \'no\']\n  default: "08"\nP:\n  kind: port\n  default: 587\nno:\n  kind: string\n')).toEqual([]);
  });

  it('is part of loadSchema warnings, without duplicating errors', () => {
    const r = loadSchema('A:\n  kind: string\n  default: 08\n  since: 1.30\n');
    expect(r.warnings.map((w) => w.line)).toEqual([3]);
    expect(r.errors.map((e) => e.line)).toEqual([4]);
  });
});
