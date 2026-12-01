import { describe, expect, it } from 'vitest';
import { formatProjectRef, parseProjectRef } from '../src/index.js';

describe('project full name', () => {
  it('formats client/project and bare project', () => {
    expect(formatProjectRef('acme', 'x')).toBe('acme/x');
    expect(formatProjectRef(null, 'x')).toBe('x');
  });

  it('parses client/project and bare project', () => {
    expect(parseProjectRef('acme/project-one')).toEqual({ customer: 'acme', slug: 'project-one' });
    expect(parseProjectRef('shop')).toEqual({ customer: null, slug: 'shop' });
  });

  it('rejects malformed names', () => {
    for (const bad of ['', 'acme//x', '/x', 'acme/', 'Acme/X', 'a/b/c', 'acme x']) {
      expect(parseProjectRef(bad)).toBeNull();
    }
  });
});
