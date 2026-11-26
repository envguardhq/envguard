/** `envguard <command> --help` / `-h` prints that command's usage and exits 0 – for every command (QA-15). */
import { describe, expect, it } from 'vitest';
import { run } from './helpers.js';

const commands = ['init', 'export', 'codegen', 'schema', 'check', 'sync', 'diff', 'config', 'send', 'login', 'ui'];

describe('envguard <command> --help', () => {
  it.each(commands.flatMap((c) => [[c, '--help'], [c, '-h']]))('%s %s prints usage and exits 0', async (cmd, flag) => {
    const r = await run([cmd, flag]);
    expect(r.stderr).toBe('');
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(new RegExp(`^Usage: envguard ${cmd} `));
    expect(r.stdout).toContain('--help');
  });

  it('lists the command options and wins over missing required input', async () => {
    const r = await run(['sync', '--profile', 'prod', '--help']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('--answers <file.json>');
    expect(r.stdout).toContain('--set <KEY=VALUE>');
    expect(r.stdout).toContain('--dry-run');
  });

  it('the top-level help points to per-command help', async () => {
    expect((await run(['--help'])).stdout).toContain('envguard <command> --help');
  });
});
