import { describe, expect, it } from 'vitest';
import { getValue, parse, serialize } from '../src/index.js';

const samples: Record<string, string> = {
  empty: '',
  simple: 'APP_ENV=production\nLOG_LEVEL=warn\n',
  noTrailingNewline: 'APP_ENV=production\nLOG_LEVEL=warn',
  crlf: 'APP_ENV=production\r\n# comment\r\n\r\nLOG_LEVEL=warn\r\n',
  bom: '﻿APP_ENV=production\n',
  commentsAndBlanks: '# Database\n\nDATABASE_URL=postgres://u:p@db:5432/shop\n\n# Mail\nSMTP_PORT=587 # submission\n',
  exportAndQuotes: 'export APP_KEY="q3J0eXBl"\nNAME=\'Shop Backend\'\nEMPTY=\n',
  invalidLines: 'this is not valid\nAPP_ENV=production\nBROKEN="unterminated\n',
  interpolation: 'BASE=https://shop.sk\nCALLBACK=${BASE}/auth/callback\n',
};

describe('dotenv CST parser', () => {
  it.each(Object.entries(samples))('round-trips %s byte for byte', (_name, text) => {
    expect(serialize(parse(text))).toBe(text);
  });

  it('reads plain, quoted and exported values', () => {
    const doc = parse(samples.exportAndQuotes as string);
    expect(getValue(doc, 'APP_KEY')).toBe('q3J0eXBl');
    expect(getValue(doc, 'NAME')).toBe('Shop Backend');
    expect(getValue(doc, 'EMPTY')).toBe('');
    const appKey = doc.nodes.find((n) => n.type === 'entry' && n.key === 'APP_KEY');
    expect(appKey).toMatchObject({ exported: true, quote: 'double' });
  });

  it('splits inline comments from unquoted values', () => {
    const doc = parse(samples.commentsAndBlanks as string);
    const port = doc.nodes.find((n) => n.type === 'entry' && n.key === 'SMTP_PORT');
    expect(port).toMatchObject({ value: '587', inlineComment: 'submission' });
  });

  it('keeps interpolation text as-is', () => {
    expect(getValue(parse(samples.interpolation as string), 'CALLBACK')).toBe('${BASE}/auth/callback');
  });

  it('marks unknown lines as invalid with their line number and never drops them', () => {
    const doc = parse(samples.invalidLines as string);
    const invalid = doc.nodes.filter((n) => n.type === 'invalid');
    expect(invalid.map((n) => n.line)).toEqual([1, 3]);
    expect(getValue(doc, 'APP_ENV')).toBe('production');
  });

  it('uses the last occurrence of a duplicated key', () => {
    expect(getValue(parse('A=1\nA=2\n'), 'A')).toBe('2');
  });
});
