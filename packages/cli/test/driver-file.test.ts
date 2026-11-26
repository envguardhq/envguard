import { existsSync, promises, readdirSync, readFileSync, statSync, writeFileSync, chmodSync, mkdirSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { FileDriver } from '../src/drivers/file.js';
import { ABSENT_ETAG } from '../src/drivers/types.js';
import { CliError } from '../src/io.js';
import { tmpTree } from './helpers.js';

let tick = 0;
const clock = () => new Date(Date.UTC(2026, 10, 26, 1, 0, tick++));
const driver = (dir: string, now: () => Date = clock) => new FileDriver(join(dir, '.env'), { now });

describe('file driver', () => {
  it('reads a missing file as empty', async () => {
    const r = await driver(tmpTree()).read();
    expect(r).toEqual({ text: '', etag: ABSENT_ETAG, exists: false });
  });

  it('writes byte for byte, creates a 0600 file and leaves no temp files', async () => {
    const dir = tmpTree();
    const d = driver(dir);
    const text = '﻿A=1\r\nB="x\ny"\n';
    const { etag } = await d.write(text, { ifEtag: ABSENT_ETAG, backup: true });
    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe(text);
    expect(statSync(join(dir, '.env')).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(['.env']);
    expect((await d.read()).etag).toBe(etag);
  });

  it('keeps the original mode and backs up with cp -p semantics', async () => {
    const dir = tmpTree({ '.env': 'A=1\n' });
    chmodSync(join(dir, '.env'), 0o640);
    utimesSync(join(dir, '.env'), new Date('2020-01-01'), new Date('2020-01-01'));
    const d = driver(dir, () => new Date('2026-11-25T22:41:00Z'));
    const { etag } = await d.read();
    const { backupPath } = await d.write('A=2\n', { ifEtag: etag, backup: true });
    expect(backupPath).toBe(join(dir, '.env.bak.20261125T224100Z'));
    expect(readFileSync(backupPath as string, 'utf8')).toBe('A=1\n');
    expect(statSync(backupPath as string).mode & 0o777).toBe(0o640);
    expect(statSync(backupPath as string).mtime.getUTCFullYear()).toBe(2020);
    expect(statSync(join(dir, '.env')).mode & 0o777).toBe(0o640);
  });

  it('refuses to write when the file changed since it was read', async () => {
    const dir = tmpTree({ '.env': 'A=1\n' });
    const d = driver(dir);
    const { etag } = await d.read();
    writeFileSync(join(dir, '.env'), 'A=changed\n');
    await expect(d.write('A=2\n', { ifEtag: etag, backup: true })).rejects.toThrow(/changed since it was read/);
    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe('A=changed\n');
  });

  it('keeps the newest 5 backups, also when two land in the same second', async () => {
    const dir = tmpTree({ '.env': 'A=0\n', '.env.bak.notes': 'mine' });
    const d = driver(dir, () => new Date('2026-11-26T01:00:00Z'));
    for (let i = 1; i <= 7; i++) await d.write(`A=${i}\n`, { ifEtag: (await d.read()).etag, backup: true });
    const backups = await d.listBackups();
    expect(backups.map((b) => b.split('/').pop())).toEqual([
      '.env.bak.20261126T010000Z-6', '.env.bak.20261126T010000Z-5', '.env.bak.20261126T010000Z-4', '.env.bak.20261126T010000Z-3', '.env.bak.20261126T010000Z-2',
    ]);
    expect(readFileSync(backups[0] as string, 'utf8')).toBe('A=6\n');
    expect(existsSync(join(dir, '.env.bak.notes'))).toBe(true); // only our own pattern is rotated
  });

  it('refuses to rewrite a file that is not valid UTF-8', async () => {
    const dir = tmpTree();
    writeFileSync(join(dir, '.env'), Buffer.from([0x41, 0x3d, 0xff, 0x0a]));
    const d = driver(dir);
    const { etag } = await d.read();
    await expect(d.write('A=1\n', { ifEtag: etag, backup: true })).rejects.toThrow(/not valid UTF-8/);
  });

  it('lock is exclusive, released, and a stale lock is taken over', async () => {
    const dir = tmpTree({ '.env': '' });
    const a = new FileDriver(join(dir, '.env'), { now: () => new Date(), lockTimeoutMs: 200 });
    const release = await a.lock();
    await expect(a.lock()).rejects.toSatisfy((e) => e instanceof CliError && e.code === 6 && /locked by another envguard run/.test(e.message));
    await release();
    const again = await a.lock();
    await again();
    mkdirSync(join(dir, '.env.lock.d'));
    utimesSync(join(dir, '.env.lock.d'), new Date('2020-01-01'), new Date('2020-01-01'));
    const stale = await a.lock();
    await stale();
    expect(existsSync(join(dir, '.env.lock.d'))).toBe(false);
  });

  it('restores a backup atomically', async () => {
    const dir = tmpTree({ '.env': 'A=1\n' });
    const d = driver(dir);
    const { backupPath } = await d.write('A=2\n', { ifEtag: (await d.read()).etag, backup: true });
    await d.restore(backupPath as string);
    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe('A=1\n');
    expect(d.describe()).toBe(`file://${join(dir, '.env')}`);
  });
});

describe('file driver on real servers', () => {
  it('writes through a symlinked .env (release dirs) and keeps the link', async () => {
    const { symlinkSync, lstatSync } = await import('node:fs');
    const dir = tmpTree({ 'shared/.env': 'A=1\n', 'release/x': '' });
    symlinkSync(join(dir, 'shared/.env'), join(dir, 'release/.env'));
    const d = new FileDriver(join(dir, 'release/.env'), { now: clock });
    const { backupPath } = await d.write('A=2\n', { ifEtag: (await d.read()).etag, backup: true });
    expect(lstatSync(join(dir, 'release/.env')).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(dir, 'shared/.env'), 'utf8')).toBe('A=2\n');
    expect(backupPath?.startsWith(join(dir, 'shared/.env.bak.'))).toBe(true);
    expect(readdirSync(join(dir, 'release'))).toEqual(['.env', 'x']);
  });

  it('a failed write exits 6, leaves no temp file with secrets and keeps .env', async () => {
    const dir = tmpTree({ 'app/.env': 'A=1\n' });
    const d = new FileDriver(join(dir, 'app/.env'), { now: clock });
    const { etag } = await d.read();
    chmodSync(join(dir, 'app'), 0o500);
    try {
      await expect(d.write('A=secret\n', { ifEtag: etag, backup: false })).rejects.toSatisfy((e) => e instanceof CliError && e.code === 6);
      await expect(d.write('A=secret\n', { ifEtag: etag, backup: true })).rejects.toSatisfy((e) => e instanceof CliError && e.code === 6);
      await expect(d.lock()).rejects.toSatisfy((e) => e instanceof CliError && e.code === 6);
    } finally {
      chmodSync(join(dir, 'app'), 0o700);
    }
    expect(readdirSync(join(dir, 'app'))).toEqual(['.env']);
    expect(readFileSync(join(dir, 'app/.env'), 'utf8')).toBe('A=1\n');
  });

  it('only one of two runs can take over a stale lock', async () => {
    const dir = tmpTree({ '.env': '' });
    mkdirSync(join(dir, '.env.lock.d'));
    utimesSync(join(dir, '.env.lock.d'), new Date('2020-01-01'), new Date('2020-01-01'));
    const a = new FileDriver(join(dir, '.env'), { now: () => new Date(), lockTimeoutMs: 300 });
    const b = new FileDriver(join(dir, '.env'), { now: () => new Date(), lockTimeoutMs: 300 });
    const results = await Promise.allSettled([a.lock(), b.lock()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(readdirSync(dir).sort()).toEqual(['.env', '.env.lock.d']);
  });

  it('a run that saw the lock stale cannot take it after another run took it over (SEC-22)', async () => {
    for (const owner of ['owner.0123456789abcdef0123456789abcdef', null]) {
      const dir = tmpTree({ '.env': '' });
      const lockDir = join(dir, '.env.lock.d');
      mkdirSync(lockDir);
      if (owner) writeFileSync(join(lockDir, owner), '');
      utimesSync(lockDir, new Date('2020-01-01'), new Date('2020-01-01'));
      const b = new FileDriver(join(dir, '.env'), { now: () => new Date(), lockTimeoutMs: 300 });
      const c = new FileDriver(join(dir, '.env'), { now: () => new Date(), lockTimeoutMs: 300 });
      let releaseB: (() => Promise<void>) | undefined;
      // C reads the stale lock's age; before C acts on it, B takes the lock over
      const realStat = promises.stat.bind(promises);
      const spy = vi.spyOn(promises, 'stat').mockImplementation(async (...args: Parameters<typeof promises.stat>) => {
        const st = await realStat(...args);
        if (!releaseB && String(args[0]) === lockDir) {
          spy.mockImplementation(realStat as typeof promises.stat);
          releaseB = await b.lock();
        }
        return st;
      });
      try {
        await expect(c.lock(), String(owner)).rejects.toSatisfy((e) => e instanceof CliError && e.code === 6 && /locked by another envguard run/.test(e.message));
      } finally {
        spy.mockRestore();
      }
      expect(releaseB).toBeDefined();
      const owners = readdirSync(lockDir).filter((n) => n.startsWith('owner.'));
      expect(owners).toHaveLength(1);
      expect(owners[0]).not.toBe(owner);
      await releaseB?.();
      expect(existsSync(lockDir)).toBe(false);
      expect(readdirSync(dir)).toEqual(['.env']);
    }
  });

  it('a stale run never removes the lock of the run that took it over (SEC-22)', async () => {
    const dir = tmpTree({ '.env': '' });
    const lockDir = join(dir, '.env.lock.d');
    const a = new FileDriver(join(dir, '.env'), { now: () => new Date(), lockTimeoutMs: 300 });
    const b = new FileDriver(join(dir, '.env'), { now: () => new Date(), lockTimeoutMs: 300 });
    const releaseA = await a.lock();
    // A hangs past STALE_LOCK_MS; B takes the lock over
    utimesSync(lockDir, new Date('2020-01-01'), new Date('2020-01-01'));
    const releaseB = await b.lock();
    expect(statSync(lockDir).mtimeMs).toBeGreaterThan(Date.now() - 60_000); // takeover refreshes the age
    await releaseA();
    expect(existsSync(lockDir)).toBe(true);
    await expect(a.lock()).rejects.toSatisfy((e) => e instanceof CliError && e.code === 6);
    await releaseB();
    expect(existsSync(lockDir)).toBe(false);
  });
});
