/** envguard ui: the local web UI (Release Diff, Schema Inspector, Environment Inspector, sync) on 127.0.0.1. */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '../args.js';
import { context } from '../context.js';
import { ExitCode } from '../exit-codes.js';
import { CliError, type Io } from '../io.js';
import { createApi } from '../ui/api.js';
import { startUi } from '../ui/server.js';

export const help = 'Open the local web UI';

/** Built web app: packages/web builds into packages/cli/dist/web, next to the bundled CLI (dist/index.js). */
export const WEB_DIR = join(dirname(fileURLToPath(import.meta.url)), 'web');

function openBrowser(url: string, platform: string): void {
  const [cmd, args] = platform === 'darwin' ? ['open', [url]] : platform === 'win32' ? ['cmd', ['/c', 'start', '""', url]] : ['xdg-open', [url]];
  spawn(cmd as string, args as string[], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
}

export async function run(args: string[], io: Io): Promise<number> {
  const { values: opts } = parse(args, {
    port: { type: 'string' },
    'no-open': { type: 'boolean' },
    manifests: { type: 'string', multiple: true },
    profile: { type: 'string' },
  });
  if (!existsSync(join(WEB_DIR, 'index.html'))) {
    throw new CliError(
      ExitCode.Unexpected,
      `Web UI files not found in ${WEB_DIR} – build packages/web (pnpm build); the standalone binary does not include the web UI`,
    );
  }
  const port = opts.port !== undefined ? Number(opts.port) : 0;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new CliError(ExitCode.Usage, '--port must be 0-65535');
  const ctx = context(io, { profile: opts.profile });
  const api = createApi(ctx, opts.manifests ? { manifestDirs: opts.manifests.map((d) => resolve(io.cwd, d)) } : {});
  const server = await startUi({ staticDir: WEB_DIR, port, api, log: (line) => io.stderr(`${line}\n`) });
  io.stdout(`EnvGuard UI: ${server.url}\nListening on 127.0.0.1 only. Press Ctrl+C to stop.\n`);
  if (io.isTTY && !opts['no-open']) openBrowser(server.url, io.platform);
  await new Promise<void>((done) => {
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
  });
  api.dispose();
  await server.close();
  return ExitCode.Ok;
}
