import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DICTS } from '../src/i18n.js';

/** All `action: '…'` codes the server writes to the audit log (src, recursively). */
function serverActions(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = join(dir, d.name);
    if (d.isDirectory()) return serverActions(p);
    if (!d.name.endsWith('.ts')) return [];
    return [...readFileSync(p, 'utf8').matchAll(/action: '([a-z_.]+)'/g)].map((m) => m[1] as string);
  });
}

describe('audit action labels', () => {
  it('every action the server records has a human label in sk and en (the audit log falls back to the raw code)', () => {
    const actions = [...new Set([...serverActions(join(import.meta.dirname, '../../server/src')), ...serverActions(join(import.meta.dirname, '../../../ee/server/src'))])];
    expect(actions.length).toBeGreaterThan(10);
    for (const a of actions) {
      expect(DICTS.sk, a).toHaveProperty([`action_${a}`]);
      expect(DICTS.en, a).toHaveProperty([`action_${a}`]);
    }
  });
});
