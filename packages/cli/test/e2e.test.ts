/** End-to-end through the built binary: real process, real exit codes. */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { tmpTree } from './helpers.js';

const repo = join(import.meta.dirname, '../../..');
const bin = join(repo, 'packages/cli/dist/index.js');
const cli = (args: string[], cwd: string, env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [bin, ...args], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: join(cwd, 'home'), ...env } });

beforeAll(() => {
  const r = spawnSync('pnpm', ['-r', 'build'], { cwd: repo, encoding: 'utf8' });
  expect(r.status, r.stderr).toBe(0);
}, 120_000);

describe('envguard binary', () => {
  it('help, usage error and unknown command', () => {
    const dir = tmpTree();
    expect(cli(['--help'], dir).status).toBe(0);
    expect(cli(['nope'], dir).status).toBe(2);
    expect(cli(['check', '--bogus'], dir).status).toBe(2);
  });

  it('export → check → exit 3, then 0 once complete', () => {
    const dir = tmpTree({
      'env.schema.yaml': 'A: { kind: string }\nB: { kind: port, default: 80 }\n',
      '.envguardrc': '[profile.local]\npath = ./.env\n',
      '.env': 'A=x\n',
    });
    expect(cli(['export', '--version', '1.0.0'], dir).status).toBe(0);
    const r = cli(['check', '--json'], dir);
    expect(r.status).toBe(3);
    expect(JSON.parse(r.stdout).needsInput).toEqual(['B']);
    expect(cli(['check', '--defaults', 'skip', '--quiet'], dir).status).toBe(0);
    expect(cli(['check', '--to', '2.0.0'], dir).status).toBe(7);
  });
});
