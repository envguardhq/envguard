import { describe, expect, it } from 'vitest';
import { generateSecret } from '../src/index.js';

describe('generateSecret', () => {
  it('hex:N gives N random bytes as 2N hex characters', () => {
    expect(generateSecret('hex:32')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('base64:N gives N bytes in standard base64 with padding', () => {
    const v = generateSecret('base64:32');
    expect(v).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    expect(atob(v)).toHaveLength(32);
    expect(generateSecret('base64:1')).toMatch(/^[A-Za-z0-9+/]{2}==$/);
  });

  it('base64url:N is URL-safe without padding', () => {
    expect(generateSecret('base64url:32')).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('alnum:N gives N letters and digits', () => {
    expect(generateSecret('alnum:24')).toMatch(/^[A-Za-z0-9]{24}$/);
  });

  it('uuid is a v4 UUID', () => {
    expect(generateSecret('uuid')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('never repeats and alnum is roughly uniform (no modulo bias)', () => {
    const values = new Set(Array.from({ length: 200 }, () => generateSecret('hex:16')));
    expect(values.size).toBe(200);
    const counts = new Map<string, number>();
    for (const ch of Array.from({ length: 400 }, () => generateSecret('alnum:62')).join('')) counts.set(ch, (counts.get(ch) ?? 0) + 1);
    expect(counts.size).toBe(62);
    const expected = (400 * 62) / 62;
    for (const n of counts.values()) expect(Math.abs(n - expected) / expected).toBeLessThan(0.35);
  });

  it('rejects unknown specs', () => {
    expect(() => generateSecret('sha:32' as never)).toThrow(/Unknown generate spec/);
    expect(() => generateSecret('hex:0' as never)).toThrow(/Unknown generate spec/);
  });
});
