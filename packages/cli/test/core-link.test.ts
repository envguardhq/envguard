import { describe, expect, it } from 'vitest';
import { compareEnvs } from '@envguard/core';

describe('cli resolves @envguard/core from sources', () => {
  it('sees the newest core exports', () => {
    expect(typeof compareEnvs).toBe('function');
  });
});
