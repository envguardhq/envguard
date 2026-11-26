/**
 * Local file driver. Write procedure (docs/ANALYSIS.md → Postup zápisu):
 * lock → etag check → backup `.env.bak.<ts>` (cp -p semantics) → temp file + fsync + rename → keep 5 backups.
 * - A symlinked .env (release directories) is resolved: temp file, backups and lock live next to the real file.
 * - The lock is a directory `<file>.lock.d` (mkdir is atomic everywhere) with an owner file; the ssh driver uses the same one.
 * - File system failures (permissions, full disk) exit with 6 and never leave a temp file behind.
 */
import { createHash, randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { ExitCode } from '../exit-codes.js';
import { CliError } from '../io.js';
import { ABSENT_ETAG, backupStamp, KEEP_BACKUPS, STALE_LOCK_MS, type EnvStoreDriver, type ReadResult, type WriteOptions } from './types.js';

const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const codeOf = (e: unknown) => (e as NodeJS.ErrnoException).code;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Turns a file system error into exit code 6 with the error code (no contents). */
function unreachable(action: string, path: string, e: unknown): CliError {
  if (e instanceof CliError) return e;
  return new CliError(ExitCode.TargetUnreachable, `Cannot ${action} ${path}: ${codeOf(e) ?? (e as Error).message}`);
}

export interface FileDriverOptions {
  now: () => Date;
  lockTimeoutMs?: number;
}

export class FileDriver implements EnvStoreDriver {
  private held = false;

  constructor(
    private readonly path: string,
    private readonly opts: FileDriverOptions,
  ) {}

  describe(): string {
    return `file://${this.path}`;
  }

  /** The real file behind a symlink (or the path itself when it does not exist yet). */
  private async real(): Promise<{ file: string; dir: string; base: string; lockDir: string }> {
    let file = this.path;
    try {
      file = await fs.realpath(this.path);
    } catch (e) {
      if (codeOf(e) !== 'ENOENT') throw unreachable('resolve', this.path, e);
      const link = await fs.readlink(this.path).catch(() => undefined);
      if (link !== undefined) file = resolve(dirname(this.path), link); // dangling symlink: create its target
    }
    return { file, dir: dirname(file), base: basename(file), lockDir: `${file}.lock.d` };
  }

  private async bytes(file: string): Promise<Buffer | undefined> {
    try {
      return await fs.readFile(file);
    } catch (e) {
      if (codeOf(e) === 'ENOENT') return undefined;
      throw unreachable('read', this.path, e);
    }
  }

  async read(): Promise<ReadResult> {
    const { file } = await this.real();
    const buf = await this.bytes(file);
    if (!buf) return { text: '', etag: ABSENT_ETAG, exists: false };
    const { mode } = await fs.stat(file);
    const binary = !Buffer.from(buf.toString('utf8'), 'utf8').equals(buf);
    return { text: buf.toString('utf8'), etag: sha256(buf), exists: true, mode: mode & 0o777, ...(binary ? { binary } : {}) };
  }

  async write(text: string, opts: WriteOptions): Promise<{ etag: string; backupPath?: string }> {
    const release = this.held ? undefined : await this.acquire();
    try {
      return await this.writeLocked(text, opts);
    } finally {
      await release?.();
    }
  }

  private async writeLocked(text: string, { ifEtag, backup }: WriteOptions): Promise<{ etag: string; backupPath?: string }> {
    const real = await this.real();
    const current = await this.bytes(real.file);
    if ((current ? sha256(current) : ABSENT_ETAG) !== ifEtag) {
      throw new CliError(ExitCode.Unexpected, `${this.path} changed since it was read; nothing was written, run again`);
    }
    if (current && !Buffer.from(current.toString('utf8'), 'utf8').equals(current)) {
      throw new CliError(ExitCode.Unexpected, `${this.path} is not valid UTF-8; refusing to rewrite it`);
    }
    const st = current ? await fs.stat(real.file) : undefined;
    const backupPath = current && backup ? await this.backup(real).catch((e) => Promise.reject(unreachable('back up', this.path, e))) : undefined;

    const data = Buffer.from(text, 'utf8');
    await this.atomicWrite(real, data, st);
    if (backupPath) await this.prune(real).catch(() => {}); // a failed cleanup must not fail the sync
    return { etag: sha256(data), ...(backupPath ? { backupPath } : {}) };
  }

  /** temp file (0600) next to the real file → owner, group and mode of the original → fsync → rename. */
  private async atomicWrite(real: { file: string; dir: string; base: string }, data: Buffer, st?: { mode: number; uid: number; gid: number }): Promise<void> {
    const tmp = join(real.dir, `.${real.base}.envguard-${randomBytes(6).toString('hex')}.tmp`);
    try {
      const handle = await fs.open(tmp, 'wx', 0o600);
      try {
        await handle.writeFile(data);
        if (st) {
          await handle.chown(st.uid, st.gid).catch((e) => {
            // without root we can only keep our own uid and one of our groups
            if (st.uid !== process.getuid?.() || st.gid !== process.getgid?.()) throw e;
          });
        }
        await handle.chmod(st ? st.mode & 0o777 : 0o600);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.rename(tmp, real.file);
    } catch (e) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw unreachable('write', this.path, e);
    }
    try {
      const d = await fs.open(real.dir, 'r');
      await d.sync().finally(() => d.close());
    } catch {
      // directory fsync is not supported everywhere (Windows) – best effort
    }
  }

  /** Copy with mode and timestamps kept (cp -p); a second backup in the same second gets a -N suffix. */
  private async backup(real: { file: string; dir: string; base: string }): Promise<string> {
    const name = `${real.base}.bak.${backupStamp(this.opts.now())}`;
    // continue after the highest suffix, so a pruned name is never reused
    const taken = (await this.backupsOf(real)).map((p) => basename(p)).filter((n) => n === name || n.startsWith(`${name}-`));
    const next = taken.length === 0 ? 0 : Math.max(...taken.map((n) => Number(n.slice(name.length + 1) || 0))) + 1;
    const target = join(real.dir, next === 0 ? name : `${name}-${next}`);
    await fs.copyFile(real.file, target, fs.constants.COPYFILE_EXCL);
    const st = await fs.stat(real.file);
    await fs.chmod(target, st.mode & 0o777);
    await fs.utimes(target, st.atime, st.mtime);
    await fs.chown(target, st.uid, st.gid).catch(() => {}); // only root can give files away
    return target;
  }

  private async backupsOf(real: { dir: string; base: string }): Promise<string[]> {
    const re = new RegExp(`^${escapeRe(real.base)}\\.bak\\.\\d{8}T\\d{6}Z(-\\d+)?$`);
    const names = (await fs.readdir(real.dir)).filter((n) => re.test(n));
    const key = (n: string) => n.replace(/(-(\d+))?$/, (_, _s, d: string | undefined) => `-${(d ?? '0').padStart(6, '0')}`);
    return names.sort((a, b) => (key(a) < key(b) ? 1 : -1)).map((n) => join(real.dir, n));
  }

  async listBackups(): Promise<string[]> {
    return this.backupsOf(await this.real());
  }

  private async prune(real: { dir: string; base: string }): Promise<void> {
    for (const old of (await this.backupsOf(real)).slice(KEEP_BACKUPS)) await fs.rm(old, { force: true });
  }

  async restore(backupPath: string): Promise<void> {
    const real = await this.real();
    if (!(await this.backupsOf(real)).includes(backupPath)) throw new CliError(ExitCode.Usage, `Not a backup of ${this.path}: ${backupPath}`);
    const release = this.held ? undefined : await this.acquire();
    try {
      const st = await fs.stat(backupPath);
      await this.atomicWrite(real, await fs.readFile(backupPath), st);
    } finally {
      await release?.();
    }
  }

  async lock(): Promise<() => Promise<void>> {
    const release = await this.acquire();
    this.held = true;
    return async () => {
      this.held = false;
      await release();
    };
  }

  /**
   * The lock directory holds `owner.<random token>`. A stale lock (older than STALE_LOCK_MS) is taken over by
   * renaming the owner file seen as stale to our own: rename is atomic, so of several runs only one wins, and a lock
   * that changed hands meanwhile has another owner file, so it is never taken. The rename also refreshes the
   * directory mtime. Release removes the lock only while our owner file is still in it.
   * A lock without an owner file (made by the ssh driver, or a run that died right after mkdir) is claimed with
   * mkdir `claim` inside it, checked to still be the same directory (inode).
   */
  private async acquire(): Promise<() => Promise<void>> {
    const { lockDir } = await this.real();
    const token = randomBytes(16).toString('hex');
    const mine = join(lockDir, `owner.${token}`);
    const release = async () => {
      // ponytail: check-then-rm leaves a microsecond window if our own lock went stale and was taken over just now
      if (await fs.stat(mine).then(() => true, () => false)) await fs.rm(lockDir, { recursive: true, force: true });
    };
    const deadline = Date.now() + (this.opts.lockTimeoutMs ?? 10_000);
    for (;;) {
      const made = await fs.mkdir(lockDir).then(
        () => true,
        (e) => (codeOf(e) === 'EEXIST' ? false : Promise.reject(unreachable('lock', this.path, e))),
      );
      if (made) {
        await fs.writeFile(mine, '', { flag: 'wx', mode: 0o600 }).catch(async (e) => {
          await fs.rm(lockDir, { recursive: true, force: true });
          throw unreachable('lock', this.path, e);
        });
        return release;
      }
      // the owner first, then the age: an owner file seen here is at least as old as the mtime read next
      const owner = await fs.readdir(lockDir).then(
        (names) => names.find((n) => n.startsWith('owner.')) ?? null,
        (e) => (codeOf(e) === 'ENOENT' ? undefined : Promise.reject(unreachable('lock', this.path, e))),
      );
      const st = owner === undefined ? undefined : await fs.stat(lockDir).catch(() => undefined);
      if (!st) continue; // released meanwhile
      if (Date.now() - st.mtimeMs > STALE_LOCK_MS) {
        if (owner) {
          if (await fs.rename(join(lockDir, owner), mine).then(() => true, () => false)) return release;
        } else if (await fs.mkdir(join(lockDir, 'claim')).then(() => true, () => false)) {
          // ponytail: ssh locks have no owner file; inode reuse after rm + mkdir could fool this check (ext4)
          const same = await fs.stat(lockDir).then((now) => now.ino === st.ino && now.dev === st.dev, () => false);
          if (same && (await fs.writeFile(mine, '', { flag: 'wx', mode: 0o600 }).then(() => true, () => false))) return release;
          if (!same) await fs.rmdir(join(lockDir, 'claim')).catch(() => {});
        }
        continue;
      }
      if (Date.now() > deadline) {
        throw new CliError(ExitCode.TargetUnreachable, `${this.path} is locked by another envguard run (${lockDir}); try again later`);
      }
      await sleep(100);
    }
  }
}
