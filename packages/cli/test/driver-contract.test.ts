/** The same contract for every EnvStoreDriver (ssh runs its script locally with sh -s). */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FileDriver } from '../src/drivers/file.js';
import { SshDriver } from '../src/drivers/ssh.js';
import { ABSENT_ETAG, type EnvStoreDriver } from '../src/drivers/types.js';
import { CliError } from '../src/io.js';
import { tmpTree } from './helpers.js';

let tick = 0;
const now = () => new Date(Date.UTC(2026, 10, 26, 2, 0, tick++));
const drivers: [string, (path: string) => EnvStoreDriver][] = [
  ['file', (path) => new FileDriver(path, { now, lockTimeoutMs: 150 })],
  [
    'ssh',
    (path) =>
      new SshDriver({
        host: 'h', path, now,
        runner: async (_args, stdin) => {
          const r = spawnSync('/bin/sh', ['-s'], { input: stdin });
          return { code: r.status ?? 255, stdout: r.stdout, stderr: r.stderr.toString() };
        },
      }),
  ],
];

describe.each(drivers)('%s driver contract', (_name, make) => {
  it('missing file → empty, then create, read back, update with backup', async () => {
    const path = join(tmpTree(), '.env');
    const d = make(path);
    expect(await d.read()).toMatchObject({ text: '', etag: ABSENT_ETAG, exists: false });
    const first = await d.write('A=1\n', { ifEtag: ABSENT_ETAG, backup: true });
    expect(first.backupPath).toBeUndefined();
    expect(await d.read()).toMatchObject({ text: 'A=1\n', etag: first.etag, exists: true });
    const second = await d.write('A=2\n', { ifEtag: first.etag, backup: true });
    expect(readFileSync(second.backupPath as string, 'utf8')).toBe('A=1\n');
    expect(await d.listBackups()).toEqual([second.backupPath]);
  });

  it('a stale etag exits 1 and writes nothing', async () => {
    const path = join(tmpTree({ '.env': 'A=1\n' }), '.env');
    const d = make(path);
    const { etag } = await d.read();
    writeFileSync(path, 'A=x\n');
    await expect(d.write('A=2\n', { ifEtag: etag, backup: true })).rejects.toSatisfy((e) => e instanceof CliError && e.code === 1);
    expect(readFileSync(path, 'utf8')).toBe('A=x\n');
  });

  it('write locks by itself; a held lock blocks others but not the holder', async () => {
    const path = join(tmpTree({ '.env': 'A=1\n' }), '.env');
    const a = make(path);
    const b = make(path);
    const release = await a.lock();
    await expect(b.write('A=2\n', { ifEtag: (await b.read()).etag, backup: false })).rejects.toSatisfy((e) => e instanceof CliError && e.code === 6);
    await a.write('A=3\n', { ifEtag: (await a.read()).etag, backup: false });
    await release();
    await b.write('A=4\n', { ifEtag: (await b.read()).etag, backup: false });
    expect(readFileSync(path, 'utf8')).toBe('A=4\n');
  });

  it('restores a backup', async () => {
    const path = join(tmpTree({ '.env': 'A=1\n' }), '.env');
    const d = make(path);
    const { backupPath } = await d.write('A=2\n', { ifEtag: (await d.read()).etag, backup: true });
    await d.restore(backupPath as string);
    expect(readFileSync(path, 'utf8')).toBe('A=1\n');
    await expect(d.restore('/etc/passwd')).rejects.toSatisfy((e) => e instanceof CliError && e.code === 2);
  });
});
