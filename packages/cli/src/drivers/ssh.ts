/**
 * ssh driver (decision 6): uses the system `ssh` (keys, agent, ProxyJump, known_hosts from ~/.ssh/config)
 * and only POSIX `sh` builtins plus cat, cp -p, mv, rm, mkdir, rmdir (and flock when present) on the server.
 * Nothing is installed remotely. Each operation is one script sent on stdin – values never appear in argv.
 * Writing is a single remote run: lock → etag check → backup → temp file → mv → prune, so a dropped
 * connection leaves the old .env intact. The lock is the directory `<file>.lock.d`, shared with the file driver.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { ExitCode } from '../exit-codes.js';
import { CliError } from '../io.js';
import { ABSENT_ETAG, backupStamp, KEEP_BACKUPS, type EnvStoreDriver, type ReadResult, type WriteOptions } from './types.js';

export interface SshResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

/** Runs `ssh <args>` with `stdin`. Tests replace it with a local `sh -s`. */
export type SshRunner = (args: string[], stdin: string) => Promise<SshResult>;

export const systemSsh: SshRunner = (args, stdin) =>
  new Promise((resolve, reject) => {
    const child = spawn('ssh', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let err = '';
    child.stdout.on('data', (b: Buffer) => out.push(b));
    child.stderr.on('data', (b: Buffer) => (err += b.toString('utf8')));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 255, stdout: Buffer.concat(out), stderr: err }));
    child.stdin.end(stdin);
  });

/** Remote exit codes of our scripts. */
const R = { missing: 10, busy: 20, symlink: 21, changed: 22, io: 23, noBackup: 24 } as const;

/** Single-quoted shell literal. */
export const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

const BACKUP_GLOB_CASE =
  '[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z|[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z-[0-9]*';

export interface SshDriverOptions {
  host: string;
  path: string;
  sudo?: string | undefined;
  runner?: SshRunner;
  now: () => Date;
}

export class SshDriver implements EnvStoreDriver {
  private readonly runner: SshRunner;
  private held = false;

  constructor(private readonly opts: SshDriverOptions) {
    if (!/^[^\s-][^\s]*$/.test(opts.host)) throw new CliError(ExitCode.Usage, `Invalid ssh host: ${JSON.stringify(opts.host)}`);
    if (!opts.path.startsWith('/')) throw new CliError(ExitCode.Usage, `ssh profile path must be absolute: ${opts.path}`);
    if (opts.sudo !== undefined && !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(opts.sudo)) throw new CliError(ExitCode.Usage, `Invalid sudo user: ${JSON.stringify(opts.sudo)}`);
    this.runner = opts.runner ?? systemSsh;
  }

  describe(): string {
    return `ssh://${this.opts.host}:${this.opts.path}${this.opts.sudo ? ` (sudo -u ${this.opts.sudo})` : ''}`;
  }

  /** The argv for ssh: never any option that weakens host key checking. */
  sshArgs(): string[] {
    const remote = this.opts.sudo ? `sudo -n -u ${this.opts.sudo} sh -s` : 'sh -s';
    return ['--', this.opts.host, remote];
  }

  private header(): string {
    return ['set -u', 'LC_ALL=C; export LC_ALL', 'umask 077', `f=${q(this.opts.path)}`, 'lock="$f.lock.d"', ''].join('\n');
  }

  private async exec(script: string, allowed: number[] = [0]): Promise<SshResult> {
    let res: SshResult;
    try {
      res = await this.runner(this.sshArgs(), this.header() + script);
    } catch (e) {
      throw new CliError(ExitCode.TargetUnreachable, `Cannot run ssh: ${(e as Error).message}`);
    }
    if (allowed.includes(res.code)) return res;
    const where = this.describe();
    switch (res.code) {
      case R.busy:
        throw new CliError(ExitCode.TargetUnreachable, `${where} is locked by another envguard run (${this.opts.path}.lock.d); try again later`);
      case R.symlink:
        throw new CliError(ExitCode.TargetUnreachable, `${where} is a symlink; the ssh driver cannot replace it safely – point path at the real file`);
      case R.changed:
        throw new CliError(ExitCode.Unexpected, `${where} changed since it was read; nothing was written, run again`);
      case R.noBackup:
        throw new CliError(ExitCode.Usage, `Backup not found on ${where}`);
      case 255: // ssh itself failed (network, auth, host key) – its own message is safe to show
        throw new CliError(ExitCode.TargetUnreachable, `ssh to ${this.opts.host} failed: ${res.stderr.trim().split('\n')[0] ?? ''}`);
      default:
        // remote stderr is not relayed: it could echo parts of the script
        throw new CliError(ExitCode.TargetUnreachable, `Remote command on ${where} failed (exit ${res.code})`);
    }
  }

  async read(): Promise<ReadResult> {
    const res = await this.exec(`[ -e "$f" ] || exit ${R.missing}\ncat "$f" || exit ${R.io}\n`, [0, R.missing]);
    if (res.code === R.missing) return { text: '', etag: ABSENT_ETAG, exists: false };
    return { text: res.stdout.toString('utf8'), etag: sha256(res.stdout), exists: true };
  }

  /** The script for one atomic write. `old` is the text that was read (compared byte for byte). */
  writeScript(text: string, old: string | undefined, backup: boolean): string {
    const ts = backupStamp(this.opts.now());
    return `t="$f.envguard-tmp.$$"
${this.held ? `trap 'rm -f "$t"' EXIT` : `mkdir "$lock" 2>/dev/null || exit ${R.busy}\ntrap 'rm -f "$t"; rmdir "$lock" 2>/dev/null' EXIT`}
[ -L "$f" ] && exit ${R.symlink}
if command -v flock >/dev/null 2>&1; then exec 9>>"$f.lock" || exit ${R.io}; flock -n 9 || exit ${R.busy}; fi
${
  old === undefined
    ? `[ -e "$f" ] && exit ${R.changed}`
    : `[ -e "$f" ] || exit ${R.changed}
old=${q(old)}
cur="$(cat "$f" && printf x)" || exit ${R.io}
[ "$cur" = "\${old}x" ] || exit ${R.changed}`
}
b=''
if [ ${backup ? 1 : 0} = 1 ] && [ -e "$f" ]; then
  b="$f.bak.${ts}"; n=0
  for x in "$b"-*; do
    [ -e "$x" ] || continue
    k="\${x##*-}"
    case "$k" in ''|*[!0-9]*) continue;; esac
    [ "$k" -gt "$n" ] && n=$k
  done
  if [ -e "$b" ] || [ "$n" -gt 0 ]; then b="$b-$((n + 1))"; fi
  cp -p "$f" "$b" || exit ${R.io}
fi
if [ -e "$f" ]; then cp -p "$f" "$t" || exit ${R.io}; else : > "$t" || exit ${R.io}; fi
new=${q(text)}
printf '%s' "$new" > "$t" || exit ${R.io}
mv -f "$t" "$f" || exit ${R.io}
# ponytail: glob order is by name, so 10+ backups within one second prune slightly out of order
set --
for x in "$f".bak.*; do
  [ -e "$x" ] || continue
  case "\${x#"$f".bak.}" in ${BACKUP_GLOB_CASE}) set -- "$@" "$x";; esac
done
while [ $# -gt ${KEEP_BACKUPS} ]; do rm -f "$1"; shift; done
printf 'backup=%s\\n' "$b"
`;
  }

  async write(text: string, { ifEtag, backup }: WriteOptions): Promise<{ etag: string; backupPath?: string }> {
    // The remote side has no sha256 tool, so the etag check compares the bytes we read.
    const current = await this.read();
    if (current.etag !== ifEtag) throw new CliError(ExitCode.Unexpected, `${this.describe()} changed since it was read; nothing was written, run again`);
    const res = await this.exec(this.writeScript(text, current.exists ? current.text : undefined, backup));
    const backupPath = /^backup=(.+)$/m.exec(res.stdout.toString('utf8'))?.[1];
    return { etag: sha256(Buffer.from(text, 'utf8')), ...(backupPath ? { backupPath } : {}) };
  }

  async lock(): Promise<() => Promise<void>> {
    await this.exec(`mkdir "$lock" 2>/dev/null || exit ${R.busy}\n`);
    this.held = true;
    return async () => {
      this.held = false;
      await this.exec('rmdir "$lock" 2>/dev/null\nexit 0\n');
    };
  }

  async listBackups(): Promise<string[]> {
    const res = await this.exec(`for x in "$f".bak.*; do
  [ -e "$x" ] || continue
  case "\${x#"$f".bak.}" in ${BACKUP_GLOB_CASE}) printf '%s\\n' "$x";; esac
done
`);
    const key = (n: string) => n.replace(/(-(\d+))?$/, (_, _s, d: string | undefined) => `-${(d ?? '0').padStart(6, '0')}`);
    return res.stdout.toString('utf8').split('\n').filter(Boolean).sort((a, b) => (key(a) < key(b) ? 1 : -1));
  }

  async restore(backupPath: string): Promise<void> {
    if (!(await this.listBackups()).includes(backupPath)) throw new CliError(ExitCode.Usage, `Not a backup of ${this.describe()}: ${backupPath}`);
    await this.exec(`t="$f.envguard-tmp.$$"
${this.held ? `trap 'rm -f "$t"' EXIT` : `mkdir "$lock" 2>/dev/null || exit ${R.busy}\ntrap 'rm -f "$t"; rmdir "$lock" 2>/dev/null' EXIT`}
[ -L "$f" ] && exit ${R.symlink}
b=${q(backupPath)}
[ -f "$b" ] || exit ${R.noBackup}
cp -p "$b" "$t" || exit ${R.io}
mv -f "$t" "$f" || exit ${R.io}
`);
  }
}
