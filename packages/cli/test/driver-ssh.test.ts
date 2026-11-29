/**
 * The ssh driver is tested without any server: the runner executes the very same script
 * locally with `sh -s` (and `/bin/dash` when present). Nothing ever connects anywhere.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, statSync, chmodSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FileDriver } from '../src/drivers/file.js';
import { makeRunner, SshDriver, type SshRunner } from '../src/drivers/ssh.js';
import { ABSENT_ETAG } from '../src/drivers/types.js';
import { CliError } from '../src/io.js';
import { tmpTree } from './helpers.js';

const SECRET = 'sentinel-ssh-9d1c';
const shells = ['/bin/sh', '/bin/dash'].filter((s) => existsSync(s));
/** Linux has flock (macOS not): the script then also locks `<file>.lock`, which stays – deleting a flock file races. */
const flockFile = spawnSync('sh', ['-c', 'command -v flock']).status === 0 ? ['.env.lock'] : [];

/** Runs the script locally; records argv and stdin so tests can inspect them. */
function localRunner(shell: string, calls: { args: string[]; stdin: string }[] = [], env?: NodeJS.ProcessEnv): SshRunner {
  return async (args, stdin) => {
    calls.push({ args, stdin });
    const r = spawnSync(shell, ['-s'], { input: stdin, ...(env ? { env } : {}) });
    return { code: r.status ?? 255, stdout: r.stdout, stderr: r.stderr.toString() };
  };
}

/** A directory with an executable stub, put first on PATH. */
function stubBin(name: string, body: string): NodeJS.ProcessEnv {
  const dir = tmpTree({ [name]: `#!/bin/sh\n${body}\n` });
  chmodSync(join(dir, name), 0o755);
  return { ...process.env, PATH: `${dir}:${process.env.PATH}` };
}

let tick = 0;
const now = () => new Date(Date.UTC(2026, 10, 26, 1, 0, tick++));

describe.each(shells)('ssh driver script under %s', (shell) => {
  const make = (path: string, calls?: { args: string[]; stdin: string }[]) =>
    new SshDriver({ host: 'deploy@app1.example.com', path, runner: localRunner(shell, calls), now });

  it('reads a missing file as empty and an existing one byte for byte', async () => {
    const dir = tmpTree({ 'x.env': '\uFEFFA=1\r\nB="m\nl"' });
    expect(await make(join(dir, 'none.env')).read()).toEqual({ text: '', etag: ABSENT_ETAG, exists: false, symlink: false });
    const r = await make(join(dir, 'x.env')).read();
    expect(r.text).toBe('\uFEFFA=1\r\nB="m\nl"');
    expect(r.etag).toBe((await new FileDriver(join(dir, 'x.env'), { now }).read()).etag);
  });

  it('writes atomically with backup, keeps mode and leaves no temp file', async () => {
    const dir = tmpTree({ '.env': "A='it''s'\n" });
    chmodSync(join(dir, '.env'), 0o640);
    const d = make(join(dir, '.env'));
    const text = `A='x'\\''y'\nS=${SECRET}\nT="tab\\t\nnl"\nNO_NL=$HOME \`id\` $(id)`;
    const { backupPath, etag } = await d.write(text, { ifEtag: (await d.read()).etag, backup: true });
    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe(text);
    expect(statSync(join(dir, '.env')).mode & 0o777).toBe(0o640);
    expect(readFileSync(backupPath as string, 'utf8')).toBe("A='it''s'\n");
    expect(statSync(backupPath as string).mode & 0o777).toBe(0o640);
    expect(readdirSync(dir).sort()).toEqual(['.env', (backupPath as string).split('/').pop(), ...flockFile].sort());
    expect((await d.read()).etag).toBe(etag);
  });

  it('creates a new file with 0600', async () => {
    const dir = tmpTree();
    const d = make(join(dir, '.env'));
    await d.write('A=1\n', { ifEtag: ABSENT_ETAG, backup: true });
    expect(statSync(join(dir, '.env')).mode & 0o777).toBe(0o600);
  });

  it('refuses when the file changed, also between read and write', async () => {
    const dir = tmpTree({ '.env': 'A=1\n' });
    const d = make(join(dir, '.env'));
    const { etag } = await d.read();
    writeFileSync(join(dir, '.env'), 'A=other\n');
    await expect(d.write('A=2\n', { ifEtag: etag, backup: true })).rejects.toThrow(/changed since it was read/);
    // someone writes between our read and the remote write: the byte check under the lock catches it
    const inner = localRunner(shell);
    const racing = new SshDriver({
      host: 'h', path: join(dir, '.env'), now,
      runner: async (args, stdin) => {
        if (stdin.includes('mv -f')) writeFileSync(join(dir, '.env'), 'A=race\n');
        return inner(args, stdin);
      },
    });
    await expect(racing.write('A=2\n', { ifEtag: (await racing.read()).etag, backup: true })).rejects.toThrow(/changed since it was read/);
    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe('A=race\n');
  });

  it('uses flock when the server has it (stub), on top of the mkdir lock', async () => {
    const dir = tmpTree({ '.env': 'A=1\n' });
    const ok = new SshDriver({ host: 'h', path: join(dir, '.env'), now, runner: localRunner(shell, [], stubBin('flock', 'exit 0')) });
    await ok.write('A=2\n', { ifEtag: (await ok.read()).etag, backup: false });
    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe('A=2\n');
    expect(existsSync(join(dir, '.env.lock'))).toBe(true);
    const busy = new SshDriver({ host: 'h', path: join(dir, '.env'), now, runner: localRunner(shell, [], stubBin('flock', 'exit 1')) });
    await expect(busy.write('A=3\n', { ifEtag: (await busy.read()).etag, backup: false })).rejects.toSatisfy((e) => e instanceof CliError && e.code === 6 && /rm -r /.test(e.message));
    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe('A=2\n');
    expect(existsSync(join(dir, '.env.lock.d'))).toBe(false);
  });

  it('ignores output a noisy .bashrc prints before ours', async () => {
    const dir = tmpTree({ '.env': 'A=1\n' });
    const inner = localRunner(shell);
    const d = new SshDriver({
      host: 'h', path: join(dir, '.env'), now,
      runner: async (args, stdin) => {
        const r = await inner(args, stdin);
        return { ...r, stdout: Buffer.concat([Buffer.from('Welcome to app1!\nbackup=/nope\n'), r.stdout]) };
      },
    });
    const r = await d.read();
    expect(r.text).toBe('A=1\n');
    const { backupPath } = await d.write('A=2\n', { ifEtag: r.etag, backup: true });
    expect(backupPath?.startsWith(join(dir, '.env.bak.'))).toBe(true);
    expect((await d.listBackups()).length).toBe(1);
  });

  it('a script cut off in transit does nothing', async () => {
    const dir = tmpTree({ '.env': 'A=1\n' });
    const inner = localRunner(shell);
    const d = new SshDriver({ host: 'h', path: join(dir, '.env'), now, runner: (args, stdin) => inner(args, stdin.includes('mv -f') ? stdin.slice(0, stdin.indexOf('mv -f') + 20) : stdin) });
    await expect(d.write('A=2\n', { ifEtag: (await d.read()).etag, backup: true })).rejects.toSatisfy((e) => e instanceof CliError && e.code === 6);
    expect(readdirSync(dir)).toEqual(['.env']);
    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe('A=1\n');
  });

  it('refuses to rewrite a file that is not UTF-8 text', async () => {
    const dir = tmpTree();
    writeFileSync(join(dir, '.env'), Buffer.from([0x41, 0x3d, 0xff, 0x0a]));
    const d = make(join(dir, '.env'));
    await expect(d.write('A=1\n', { ifEtag: (await d.read()).etag, backup: true })).rejects.toThrow(/not valid UTF-8/);
  });

  it('reports a missing directory as an error, not as a busy lock', async () => {
    const d = make(join(tmpTree(), 'no/such/dir/.env'));
    await expect(d.write('A=1\n', { ifEtag: ABSENT_ETAG, backup: true })).rejects.toSatisfy((e) => e instanceof CliError && e.code === 6 && !/locked/.test(e.message));
  });

  it('keeps 5 backups and never reuses a pruned name', async () => {
    const dir = tmpTree({ '.env': 'A=0\n', '.env.bak.mine': 'keep' });
    const d = new SshDriver({ host: 'h', path: join(dir, '.env'), runner: localRunner(shell), now: () => new Date('2026-11-26T01:00:00Z') });
    for (let i = 1; i <= 7; i++) await d.write(`A=${i}\n`, { ifEtag: (await d.read()).etag, backup: true });
    const backups = await d.listBackups();
    expect(backups.map((b) => b.split('/').pop())).toEqual([
      '.env.bak.20261126T010000Z-6', '.env.bak.20261126T010000Z-5', '.env.bak.20261126T010000Z-4', '.env.bak.20261126T010000Z-3', '.env.bak.20261126T010000Z-2',
    ]);
    expect(existsSync(join(dir, '.env.bak.mine'))).toBe(true);
    await d.restore(backups[1] as string);
    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe('A=5\n');
  });

  it('refuses a symlinked .env loudly', async () => {
    const dir = tmpTree({ 'shared.env': 'A=1\n' });
    symlinkSync(join(dir, 'shared.env'), join(dir, '.env'));
    const d = make(join(dir, '.env'));
    await expect(d.write('A=2\n', { ifEtag: (await d.read()).etag, backup: true })).rejects.toThrow(/is a symlink/);
    expect(readFileSync(join(dir, 'shared.env'), 'utf8')).toBe('A=1\n');
  });

  it('never writes through a link planted at the temp name (SEC-17)', async () => {
    for (const target of ['file', 'dangling', '/dev/null'] as const) {
      const dir = tmpTree({ '.env': 'A=1\n', 'attacker.txt': 'attacker' });
      chmodSync(join(dir, 'attacker.txt'), 0o666);
      const inner = localRunner(shell);
      const names: string[] = [];
      const d = new SshDriver({
        host: 'h', path: join(dir, '.env'), now,
        runner: async (args, stdin) => {
          // the client picks the temp name; plant a link there just before the script runs
          const t = /^t="\$f\.envguard-tmp\.([0-9a-f]+)"$/m.exec(stdin)?.[1];
          if (t) {
            names.push(t);
            const to = target === 'file' ? join(dir, 'attacker.txt') : target === 'dangling' ? join(dir, 'planted.txt') : '/dev/null';
            symlinkSync(to, join(dir, `.env.envguard-tmp.${t}`));
          }
          return inner(args, stdin);
        },
      });
      await expect(d.write(`S=${SECRET}\n`, { ifEtag: (await d.read()).etag, backup: false }), target).rejects.toSatisfy((e) => e instanceof CliError && e.code === 6);
      expect(readFileSync(join(dir, 'attacker.txt'), 'utf8')).toBe('attacker');
      expect(existsSync(join(dir, 'planted.txt'))).toBe(false);
      expect(lstatSync(join(dir, '.env')).isSymbolicLink()).toBe(false);
      expect(readFileSync(join(dir, '.env'), 'utf8')).toBe('A=1\n');
      expect(names[0]).toMatch(/^[0-9a-f]{24}$/);
    }
    // the suffix is random per run, not the remote PID
    const dir = tmpTree({ '.env': 'A=1\n' });
    const calls: { args: string[]; stdin: string }[] = [];
    const d = make(join(dir, '.env'), calls);
    await d.write('A=2\n', { ifEtag: (await d.read()).etag, backup: true });
    await d.restore((await d.listBackups())[0] as string);
    const temps = calls.map((c) => /^t=(.*)$/m.exec(c.stdin)?.[1]).filter(Boolean);
    expect(temps).toHaveLength(2);
    expect(new Set(temps).size).toBe(2);
    expect(temps.join()).not.toContain('$$');
  });

  it('never writes the old file through a link planted at the backup name (SEC-17)', async () => {
    for (const target of ['file', 'dangling'] as const) {
      const dir = tmpTree({ '.env': `S=${SECRET}\n`, 'attacker.txt': 'attacker' });
      // the backup name is predictable from the clock: .env.bak.<stamp>
      const at = new Date('2026-11-26T02:00:00Z');
      symlinkSync(target === 'file' ? join(dir, 'attacker.txt') : join(dir, 'planted.txt'), join(dir, '.env.bak.20261126T020000Z'));
      symlinkSync(join(dir, 'attacker.txt'), join(dir, '.env.bak.20261126T020000Z-1'));
      const d = new SshDriver({ host: 'h', path: join(dir, '.env'), runner: localRunner(shell), now: () => at });
      const { backupPath } = await d.write('S=new\n', { ifEtag: (await d.read()).etag, backup: true });
      expect(backupPath).toBe(join(dir, '.env.bak.20261126T020000Z-2'));
      expect(lstatSync(backupPath as string).isSymbolicLink()).toBe(false);
      expect(readFileSync(backupPath as string, 'utf8')).toBe(`S=${SECRET}\n`);
      expect(readFileSync(join(dir, 'attacker.txt'), 'utf8')).toBe('attacker');
      expect(existsSync(join(dir, 'planted.txt'))).toBe(false);
      expect(readFileSync(join(dir, '.env'), 'utf8')).toBe('S=new\n');
    }
  });

  it('syncs the temp file before mv when the server has sync (stub)', async () => {
    const dir = tmpTree({ '.env': 'A=1\n' });
    const log = join(tmpTree(), 'sync.log');
    const d = new SshDriver({ host: 'h', path: join(dir, '.env'), now, runner: localRunner(shell, [], stubBin('sync', `echo "$@" >> ${log}`)) });
    await d.write('A=2\n', { ifEtag: (await d.read()).etag, backup: false });
    expect(readFileSync(log, 'utf8')).toMatch(new RegExp(`^${join(dir, '.env')}\\.envguard-tmp\\.[0-9a-f]{24}\n$`));
    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe('A=2\n');
  });

  it('shares the lock with the file driver in both directions', async () => {
    const dir = tmpTree({ '.env': 'A=1\n' });
    const file = new FileDriver(join(dir, '.env'), { now, lockTimeoutMs: 150 });
    const ssh = make(join(dir, '.env'));
    const release = await file.lock();
    await expect(ssh.write('A=2\n', { ifEtag: (await ssh.read()).etag, backup: false })).rejects.toSatisfy(
      (e) => e instanceof CliError && e.code === 6 && /locked/.test(e.message),
    );
    await release();
    const sshRelease = await ssh.lock();
    await expect(file.lock()).rejects.toSatisfy((e) => e instanceof CliError && e.code === 6);
    // the holder itself can still write
    await ssh.write('A=3\n', { ifEtag: (await ssh.read()).etag, backup: false });
    await sshRelease();
    expect(existsSync(join(dir, '.env.lock.d'))).toBe(false);
    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe('A=3\n');
  });
});

describe('ssh driver through a real spawn (fake ssh binary, no network)', () => {
  it('runs every operation through child_process.spawn', async () => {
    const bin = tmpTree({ ssh: '#!/bin/sh\n# argv: -- host "sh -s"\nexec /bin/sh -s\n' });
    chmodSync(join(bin, 'ssh'), 0o755);
    const dir = tmpTree({ '.env': 'A=1\n' });
    const d = new SshDriver({ host: 'h', path: join(dir, '.env'), runner: makeRunner(join(bin, 'ssh')), now });
    const { backupPath } = await d.write(`S=${SECRET}\n`, { ifEtag: (await d.read()).etag, backup: true });
    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe(`S=${SECRET}\n`);
    expect(await d.listBackups()).toEqual([backupPath]);
  });

  it('maps an ssh that dies before reading a large script to exit 6 (no EPIPE crash)', async () => {
    const bin = tmpTree({ ssh: '#!/bin/sh\necho "ssh: Could not resolve hostname h" >&2\nexit 255\n' });
    chmodSync(join(bin, 'ssh'), 0o755);
    const runner = makeRunner(join(bin, 'ssh'));
    const r = await runner(['--', 'h', 'sh -s'], `: '${'X'.repeat(4 * 1024 * 1024)}'\n`);
    expect(r.code).toBe(255);
    const d = new SshDriver({ host: 'h', path: '/srv/.env', runner, now });
    await expect(d.read()).rejects.toSatisfy((e) => e instanceof CliError && e.code === 6 && /Could not resolve hostname/.test(e.message));
  });
});

describe('ssh driver safety', () => {
  it('sends values only on stdin and never weakens host key checking', async () => {
    const dir = tmpTree({ '.env': 'A=1\n' });
    const calls: { args: string[]; stdin: string }[] = [];
    const d = new SshDriver({ host: 'deploy@app1.example.com', path: join(dir, '.env'), sudo: 'shop', runner: localRunner('/bin/sh', calls), now });
    await d.write(`S=${SECRET}\n`, { ifEtag: (await d.read()).etag, backup: true });
    for (const c of calls) {
      expect(c.args).toEqual(['--', 'deploy@app1.example.com', 'sudo -n -u shop sh -s']);
      expect(c.args.join(' ')).not.toMatch(/StrictHostKeyChecking|UserKnownHostsFile/);
      expect(c.args.join(' ')).not.toContain(SECRET);
    }
    expect(calls.some((c) => c.stdin.includes(SECRET))).toBe(true);
  });

  it('rejects hosts that look like ssh options and odd sudo users', () => {
    expect(() => new SshDriver({ host: '-oProxyCommand=touch /tmp/x', path: '/srv/.env', now })).toThrow(/Invalid ssh host/);
    expect(() => new SshDriver({ host: 'a b', path: '/srv/.env', now })).toThrow(/Invalid ssh host/);
    // SEC-21: shell metacharacters could reach a local ProxyCommand via %h on older OpenSSH
    for (const host of ['h`id`', 'h$(id)', 'h;id', 'h|id', "h'x", 'h"x', 'h&x', 'h\\x', 'h\nx', '']) {
      expect(() => new SshDriver({ host, path: '/srv/.env', now }), host).toThrow(expect.objectContaining({ code: 2, message: expect.stringMatching(/Invalid ssh host/) }));
    }
    for (const host of ['deploy@app1.example.com', 'app_1', 'u@[2001:db8::1]', '10.0.0.5', 'fe80::1%eth0', 'alias-name']) {
      expect(() => new SshDriver({ host, path: '/srv/.env', now }), host).not.toThrow();
    }
    expect(() => new SshDriver({ host: 'h', path: 'relative/.env', now })).toThrow(/must be absolute/);
    expect(() => new SshDriver({ host: 'h', path: '/srv/.env', sudo: 'x; rm -rf /', now })).toThrow(/Invalid sudo user/);
  });

  it('maps ssh failures to exit 6 and does not relay remote stderr', async () => {
    const fail = (code: number, stderr: string): SshRunner => async () => ({ code, stdout: Buffer.alloc(0), stderr });
    const unreachable = new SshDriver({ host: 'h', path: '/srv/.env', runner: fail(255, 'ssh: connect to host h port 22: Connection refused\n'), now });
    await expect(unreachable.read()).rejects.toSatisfy((e) => e instanceof CliError && e.code === 6 && /Connection refused/.test(e.message));
    const remote = new SshDriver({ host: 'h', path: '/srv/.env', runner: fail(2, `sh: 5: Syntax error near ${SECRET}`), now });
    await expect(remote.read()).rejects.toSatisfy((e) => e instanceof CliError && e.code === 6 && !e.message.includes(SECRET));
  });

  it('describes the target', () => {
    expect(new SshDriver({ host: 'deploy@app1', path: '/srv/shop/.env', sudo: 'shop', now }).describe()).toBe('ssh://deploy@app1:/srv/shop/.env (sudo -u shop)');
  });
});
