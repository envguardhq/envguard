import { describe, expect, it } from 'vitest';
import { compareEnvs } from '@envguardhq/core';

describe('cli resolves @envguardhq/core from sources', () => {
  it('sees the newest core exports', () => {
    expect(typeof compareEnvs).toBe('function');
  });
});
