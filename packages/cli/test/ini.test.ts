import { describe, expect, it } from 'vitest';
import { parseIni } from '../src/ini.js';

describe('parseIni', () => {
  it('reads root keys and sections as flat dotted keys with line numbers', () => {
    const r = parseIni('; c\nproject  = shop\n\n[profile.local]\ndriver = file\n# c\npath=./.env\n');
    expect(r.errors).toEqual([]);
    expect(r.values).toEqual([
      { key: 'project', value: 'shop', line: 2 },
      { key: 'profile.local.driver', value: 'file', line: 5 },
      { key: 'profile.local.path', value: './.env', line: 7 },
    ]);
  });

  it('strips inline comments only after whitespace', () => {
    const r = parseIni('manifest = ./dist/m.json   ; fallback\nconfirm = true # note\nurl = https://x.sk/#a;b\n');
    expect(r.values.map((v) => v.value)).toEqual(['./dist/m.json', 'true', 'https://x.sk/#a;b']);
  });

  it('splits on the first = so npm-style token keys work', () => {
    expect(parseIni('//envguard.firma.sk/:_authToken = egp_abc=def\n').values).toEqual([
      { key: '//envguard.firma.sk/:_authToken', value: 'egp_abc=def', line: 1 },
    ]);
  });

  it('unquotes quoted values and keeps ; # inside quotes', () => {
    expect(parseIni('a = "x ; y"\nb = \'z # w\'\n').values.map((v) => v.value)).toEqual(['x ; y', 'z # w']);
  });

  it('handles CRLF and BOM', () => {
    expect(parseIni('﻿a = 1\r\n[s]\r\nb = 2\r\n').values.map((v) => [v.key, v.value])).toEqual([['a', '1'], ['s.b', '2']]);
  });

  it('reports malformed lines with their number', () => {
    expect(parseIni('a = 1\nnot a pair\n[broken\n = x\n').errors).toEqual([
      { line: 2, message: 'Expected key = value' },
      { line: 3, message: 'Expected [section]' },
      { line: 4, message: 'Missing key before =' },
    ]);
  });
});
