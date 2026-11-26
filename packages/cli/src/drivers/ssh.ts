/**
 * ssh driver (decision 6): uses the system `ssh` (keys, agent, ProxyJump, known_hosts from ~/.ssh/config)
 * and on the server only `sh` builtins plus cat, cp -p, mv, rm, mkdir, rmdir (and flock, sync when present).
 * Nothing is installed remotely. Each operation is one script sent on stdin – values never appear in argv.
 * A write is a single remote run: lock → byte-exact check → backup → temp file → mv → prune, so a dropped
 * connection leaves the old .env intact. The lock is the directory `<file>.lock.d`, shared with the file driver.
 * Temp and backup files are created exclusively (noclobber, never through a symlink); the temp name has a random
 * suffix from the client, so another user who can write to the directory cannot plant a link there in advance.
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { ExitCode } from '../exit-codes.js';
import { CliError } from '../io.js';
import { ABSENT_ETAG, backupStamp, KEEP_BACKUPS, type EnvStoreDriver, type ReadResult, type WriteOptions } from './types.js';

export interface SshResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

/** Runs `ssh <args>` with `stdin`. Tests use a fake `ssh` binary or a local `sh -s`. */
export type SshRunner = (args: string[], stdin: string) => Promise<SshResult>;

export function makeRunner(bin = 'ssh', env?: NodeJS.ProcessEnv): SshRunner {
  return (args, stdin) =>
    new Promise((resolve, reject) => {
      const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], ...(env ? { env } : {}) });
      const out: Buffer[] = [];
      let err = '';
      child.stdout.on('data', (b: Buffer) => out.push(b));
      child.stderr.on('data', (b: Buffer) => (err += b.toString('utf8')));
      child.stdin.on('error', () => {}); // ssh may exit before reading the script (EPIPE); its exit code tells why
      child.on('error', reject);
      child.on('close', (code) => resolve({ code: code ?? 255, stdout: Buffer.concat(out), stderr: err }));
      child.stdin.end(stdin);
    });
}

export const systemSsh: SshRunner = makeRunner();

/** Remote exit codes of our scripts. */
const R = { missing: 10, busy: 20, symlink: 21, changed: 22, io: 23, noBackup: 24, owner: 25 } as const;

/** Single-quoted shell literal. */
export const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');
/** Unpredictable temp name suffix (not `$$`: a PID can be guessed and a link planted in advance). */
const tmpSuffix = () => randomBytes(12).toString('hex');
const BACKUP_NAME = /\.bak\.\d{8}T\d{6}Z(-\d+)?$/;
const STAMP = '[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]T[0-9][0-9][0-9][0-9][0-9][0-9]Z';

export interface SshDriverOptions {
  host: string;
  path: string;
  sudo?: string | undefined;
  runner?: SshRunner;
  now: () => Date;
}

export interface SshReadResult extends ReadResult {
  /** the remote path is a symlink: readable, but the ssh driver refuses to replace it */
  symlink: boolean;
}

export class SshDriver implements EnvStoreDriver {
  private readonly runner: SshRunner;
  private held = false;

  constructor(private readonly opts: SshDriverOptions) {
    if (!/^[A-Za-z0-9_.@:%[\]][A-Za-z0-9_.@:%[\]-]*$/.test(opts.host)) throw new CliError(ExitCode.Usage, `Invalid ssh host: ${JSON.stringify(opts.host)}`);
    if (!opts.path.startsWith('/')) throw new CliError(ExitCode.Usage, `ssh profile path must be absolute: ${opts.path}`);
    if (opts.sudo !== undefined && !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(opts.sudo)) throw new CliError(ExitCode.Usage, `Invalid sudo user: ${JSON.stringify(opts.sudo)}`);
    this.runner = opts.runner ?? systemSsh;
  }

  describe(): string {
    return `ssh://${this.opts.host}:${this.opts.path}${this.opts.sudo ? ` (sudo -u ${this.opts.sudo})` : ''}`;
  }

  /** The argv for ssh: `--` before the host, and never an option that weakens host key checking. */
  sshArgs(): string[] {
    return ['--', this.opts.host, this.opts.sudo ? `sudo -n -u ${this.opts.sudo} sh -s` : 'sh -s'];
  }

  /**
   * Wraps a body: the whole script is a function called on the last line, so a script cut off in
   * transit never runs; signals turn into a normal exit so the EXIT trap (lock cleanup) always runs.
   */
  private script(body: string): string {
    return `set -u
LC_ALL=C; export LC_ALL
umask 077
f=${q(this.opts.path)}
lock="$f.lock.d"
trap 'exit 129' HUP INT TERM PIPE
take_lock() {
  mkdir "$lock" 2>/dev/null && return 0
  [ -d "$lock" ] && exit ${R.busy}
  exit ${R.io}
}
# a new empty file, never an existing one or a symlink (noclobber alone opens a link to a FIFO or device)
new_file() {
  { [ -e "$1" ] || [ -L "$1" ]; } && return 1
  (set -C; : > "$1") 2>/dev/null || return 1
  [ -f "$1" ] && [ ! -L "$1" ]
}
# fsync before rename where the server has sync (GNU/busybox sync one file, BSD sync all); harmless without
flush() {
  command -v sync >/dev/null 2>&1 || return 0
  sync "$1" 2>/dev/null || sync
}
main() {
${body}
}
main
`;
  }

  private lockLines(): string {
    return this.held ? `trap 'rm -f "$t"' EXIT` : `take_lock\ntrap 'rm -f "$t"; rmdir "$lock" 2>/dev/null' EXIT`;
  }

  private async exec(body: string, allowed: number[] = [0]): Promise<SshResult> {
    let res: SshResult;
    try {
      res = await this.runner(this.sshArgs(), this.script(body));
    } catch (e) {
      throw new CliError(ExitCode.TargetUnreachable, `Cannot run ssh: ${(e as Error).message}`);
    }
    if (allowed.includes(res.code)) return res;
    const where = this.describe();
    switch (res.code) {
      case R.busy:
        throw new CliError(
          ExitCode.TargetUnreachable,
          `${where} is locked by another envguard run; if none is running, remove the stale lock on the server: rm -r ${this.opts.path}.lock.d`,
        );
      case R.symlink:
        throw new CliError(ExitCode.TargetUnreachable, `${where} is a symlink; the ssh driver cannot replace it safely – set path to the real file`);
      case R.changed:
        throw new CliError(ExitCode.Unexpected, `${where} changed since it was read; nothing was written, run again`);
      case R.owner:
        throw new CliError(ExitCode.TargetUnreachable, `Writing ${where} would change its owner or group; set "sudo = <owner>" in the profile`);
      case R.noBackup:
        throw new CliError(ExitCode.Usage, `Backup not found on ${where}`);
      case 255: // ssh itself failed (network, auth, host key) – its own message is safe to show
        throw new CliError(ExitCode.TargetUnreachable, `ssh to ${this.opts.host} failed: ${res.stderr.trim().split('\n')[0] ?? ''}`);
      default:
        // remote stderr is not relayed: it could echo parts of the script
        throw new CliError(ExitCode.TargetUnreachable, `Remote command on ${where} failed (exit ${res.code})`);
    }
  }

  /** Output after a random marker line – anything a noisy .bashrc prints before it is ignored. */
  private afterMarker(res: SshResult, marker: string): { head: string; body: Buffer } {
    const start = res.stdout.indexOf(`${marker} `);
    const nl = start === -1 ? -1 : res.stdout.indexOf('\n', start);
    if (nl === -1) throw new CliError(ExitCode.TargetUnreachable, `Unexpected output from ${this.describe()}`);
    return { head: res.stdout.subarray(start + marker.length + 1, nl).toString('utf8'), body: res.stdout.subarray(nl + 1) };
  }

  private marker(): string {
    return `__envguard_${randomBytes(8).toString('hex')}__`;
  }

  async read(): Promise<SshReadResult> {
    const m = this.marker();
    const res = await this.exec(
      `[ -L "$f" ] && l=1 || l=0
[ -e "$f" ] || { printf '%s %s\\n' ${m} "missing $l"; exit 0; }
printf '%s %s\\n' ${m} "file $l"
cat "$f" || exit ${R.io}`,
    );
    const { head, body } = this.afterMarker(res, m);
    const [state, link] = head.split(' ');
    if (state === 'missing') return { text: '', etag: ABSENT_ETAG, exists: false, symlink: link === '1' };
    return { text: body.toString('utf8'), etag: sha256(body), exists: true, symlink: link === '1', ...(isText(body) ? {} : { binary: true }) };
  }

  /** The body of one atomic write. `old` is the text that was read (compared byte for byte under the lock). */
  writeBody(text: string, old: string | undefined, backup: boolean, marker = this.marker()): string {
    const ts = backupStamp(this.opts.now());
    return `t="$f.envguard-tmp.${tmpSuffix()}"
${this.lockLines()}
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
    [ -e "$x" ] || [ -L "$x" ] || continue
    k="\${x##*-}"
    case "$k" in ''|*[!0-9]*) continue;; esac
    [ "$k" -gt "$n" ] && n=$k
  done
  if [ -e "$b" ] || [ -L "$b" ] || [ "$n" -gt 0 ]; then b="$b-$((n + 1))"; fi
  new_file "$b" || exit ${R.io}
  cp -p "$f" "$b" || { rm -f "$b"; exit ${R.io}; }
fi
new_file "$t" || exit ${R.io}
if [ -e "$f" ]; then
  cp -p "$f" "$t" || exit ${R.io}
  # cp -p keeps owner and group only when allowed; never hand the app a file it cannot read
  if [ -O "$t" ] && [ ! -O "$f" ]; then exit ${R.owner}; fi
  if [ -G "$t" ] && [ ! -G "$f" ]; then exit ${R.owner}; fi
fi
new=${q(text)}
printf '%s' "$new" > "$t" || exit ${R.io}
flush "$t"
mv -f "$t" "$f" || exit ${R.io}
# ponytail: glob order is by name, so 10+ backups within one second prune slightly out of order
set --
for x in "$f".bak.*; do
  [ -e "$x" ] || continue
  case "\${x#"$f".bak.}" in ${STAMP}|${STAMP}-[0-9]*) set -- "$@" "$x";; esac
done
while [ $# -gt ${KEEP_BACKUPS} ]; do rm -f "$1"; shift; done
printf '%s backup=%s\\n' ${marker} "$b"`;
  }

  async write(text: string, { ifEtag, backup }: WriteOptions): Promise<{ etag: string; backupPath?: string }> {
    // No sha256 tool on the server: the remote check compares the bytes we read.
    const current = await this.read();
    if (current.etag !== ifEtag) throw new CliError(ExitCode.Unexpected, `${this.describe()} changed since it was read; nothing was written, run again`);
    if (current.symlink) throw new CliError(ExitCode.TargetUnreachable, `${this.describe()} is a symlink; the ssh driver cannot replace it safely – set path to the real file`);
    if (current.binary) throw new CliError(ExitCode.Unexpected, `${this.describe()} is not valid UTF-8 text; refusing to rewrite it`);
    if (text.includes('\0')) throw new CliError(ExitCode.Unexpected, 'Refusing to write a NUL byte over ssh');
    const m = this.marker();
    const res = await this.exec(this.writeBody(text, current.exists ? current.text : undefined, backup, m));
    const backupPath = /^backup=(.+)$/.exec(this.afterMarker(res, m).head)?.[1];
    return { etag: sha256(Buffer.from(text, 'utf8')), ...(backupPath ? { backupPath } : {}) };
  }

  async lock(): Promise<() => Promise<void>> {
    await this.exec('take_lock');
    this.held = true;
    return async () => {
      this.held = false;
      await this.exec('rmdir "$lock" 2>/dev/null\nexit 0');
    };
  }

  async listBackups(): Promise<string[]> {
    const m = this.marker();
    const res = await this.exec(`printf '%s list\\n' ${m}
for x in "$f".bak.*; do
  [ -e "$x" ] || continue
  printf '%s\\n' "$x"
done`);
    const key = (n: string) => n.replace(/(-(\d+))?$/, (_, _s, d: string | undefined) => `-${(d ?? '0').padStart(6, '0')}`);
    return this.afterMarker(res, m)
      .body.toString('utf8')
      .split('\n')
      .filter((p) => p.startsWith(`${this.opts.path}.bak.`) && BACKUP_NAME.test(p))
      .sort((a, b) => (key(a) < key(b) ? 1 : -1));
  }

  async restore(backupPath: string): Promise<void> {
    if (!(await this.listBackups()).includes(backupPath)) throw new CliError(ExitCode.Usage, `Not a backup of ${this.describe()}: ${backupPath}`);
    await this.exec(`t="$f.envguard-tmp.${tmpSuffix()}"
${this.lockLines()}
[ -L "$f" ] && exit ${R.symlink}
b=${q(backupPath)}
[ -f "$b" ] || exit ${R.noBackup}
new_file "$t" || exit ${R.io}
cp -p "$b" "$t" || exit ${R.io}
flush "$t"
mv -f "$t" "$f" || exit ${R.io}`);
  }
}

/** Valid UTF-8 without NUL bytes – what a shell variable can carry back unchanged. */
function isText(b: Buffer): boolean {
  return !b.includes(0) && Buffer.from(b.toString('utf8'), 'utf8').equals(b);
}
