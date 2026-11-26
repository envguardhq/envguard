import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { run, tmpTree } from './helpers.js';

describe('envguard codegen', () => {
  it('writes src/env.ts next to the project rc', async () => {
    const dir = tmpTree({ 'env.schema.yaml': 'PORT: { kind: port, default: 3000, label: HTTP port }\n', '.envguardrc': 'project = x\n', 'a/b': '' });
    const r = await run(['codegen', '--lang', 'ts'], { cwd: join(dir, 'a') });
    expect(r.code).toBe(0);
    const ts = readFileSync(join(dir, 'src/env.ts'), 'utf8');
    expect(ts).toContain('/** HTTP port */\n  PORT: number;');
    expect(ts).toContain('export function loadEnv(');
  });

  it('requires --lang ts and a valid schema', async () => {
    const dir = tmpTree({ 'env.schema.yaml': 'A: { kind: nope }\n' });
    expect((await run(['codegen'], { cwd: dir })).code).toBe(2);
    expect((await run(['codegen', '--lang', 'php'], { cwd: dir })).code).toBe(2);
    expect((await run(['codegen', '--lang', 'ts', '--out', 'x.ts'], { cwd: dir })).code).toBe(2);
  });
});
