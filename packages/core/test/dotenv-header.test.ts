import { describe, expect, it } from 'vitest';
import { parse, readHeader, serialize, writeHeader } from '../src/index.js';

describe('envguard header', () => {
  it('reads version and synced from the header line', () => {
    expect(readHeader(parse('# envguard: version=1.30.0 synced=2026-11-25T22:41Z\nA=1\n'))).toEqual({
      version: '1.30.0',
      synced: '2026-11-25T22:41Z',
    });
  });

  it('finds the header below other leading comments and keeps unknown fields', () => {
    expect(readHeader(parse('# app config\n\n#envguard: version=1.2 foo=bar\nA=1\n'))).toEqual({ version: '1.2', foo: 'bar' });
  });

  it('returns undefined without a header and ignores the default marker', () => {
    expect(readHeader(parse('A=1\n'))).toBeUndefined();
    expect(readHeader(parse('# envguard:default\nA=1\n'))).toBeUndefined();
    expect(readHeader(parse('A=1\n# envguard: version=9\n'))).toBeUndefined();
  });

  it('inserts a header at the top, after the BOM, using the file line ending', () => {
    const doc = writeHeader(parse('﻿A=1\r\n'), { version: '1.30.0', synced: '2026-11-25T22:41Z' });
    expect(serialize(doc)).toBe('﻿# envguard: version=1.30.0 synced=2026-11-25T22:41Z\r\nA=1\r\n');
    expect(doc.nodes[1]).toMatchObject({ key: 'A', line: 2 });
  });

  it('replaces an existing header in place and keeps unknown fields', () => {
    const out = serialize(writeHeader(parse('# top\n# envguard: version=1.2.0 foo=bar\nA=1\n'), { version: '1.30.0', synced: 'now' }));
    expect(out).toBe('# top\n# envguard: version=1.30.0 synced=now foo=bar\nA=1\n');
  });

  it('works on an empty file', () => {
    expect(serialize(writeHeader(parse(''), { version: '1' }))).toBe('# envguard: version=1\n');
  });
});
