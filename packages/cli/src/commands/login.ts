/**
 * envguard login [--registry URL]
 * Asks for a personal token (created in the web: Tokens → Personal), checks it against the registry and stores
 * `registry` + `token` in ~/.envguardrc (mode 0600). Without a terminal the token is read from stdin.
 * Machines do not log in: they pass ENVGUARD_TOKEN (docs/ANALYSIS.md → Príkaz login).
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from '../args.js';
import { context } from '../context.js';
import { ExitCode } from '../exit-codes.js';
import { CliError, type Io } from '../io.js';
import { call } from '../registry.js';

export const help = 'Store a registry URL and a personal token in ~/.envguardrc';

const TOKEN = /^eg[pd]_[A-Za-z0-9_-]{43}$/;

/** Replaces top-level `registry` / `token` lines (before the first [section]); keeps everything else. */
export function withLogin(text: string, registry: string, token: string): string {
  const lines = text ? text.split('\n') : [];
  const firstSection = lines.findIndex((l) => l.trim().startsWith('['));
  const head = (firstSection === -1 ? lines : lines.slice(0, firstSection)).filter((l) => !/^\s*(registry|token)\s*=/.test(l));
  const rest = firstSection === -1 ? [] : lines.slice(firstSection);
  const top = [`registry = ${registry}`, `token = ${token}`, ...head].join('\n').replace(/\n+$/, '');
  return `${top}\n${rest.length ? `\n${rest.join('\n').replace(/\n+$/, '')}\n` : ''}`;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8').trim();
}

export async function run(args: string[], io: Io): Promise<number> {
  const { values: opts } = parse(args, { registry: { type: 'string' } });
  const ctx = context(io, opts.registry ? { registry: opts.registry } : {});
  const url = (opts.registry ?? ctx.config.values.get('registry')?.value ?? '').replace(/\/+$/, '');
  if (!/^https?:\/\/[^/]+/.test(url)) throw new CliError(ExitCode.Usage, 'Pass --registry https://envguard.example.com (the URL of envguard-server)');

  let token: string;
  if (io.isTTY && io.prompter) {
    token = await io.prompter.text(`Personal token for ${url} (web → Tokens → Personal)`, { secret: true, validate: (v) => (TOKEN.test(v.trim()) ? null : 'Expected a token starting with egp_') });
  } else {
    token = await (io.stdin ?? readStdin)();
  }
  token = token.trim();
  if (!TOKEN.test(token)) throw new CliError(ExitCode.Usage, 'That is not an EnvGuard token (egp_… or egd_…)');

  const who = await call<{ kind: string; type?: string; name?: string; email?: string; project?: string | null; env?: string | null; scopes?: string[] }>(
    { url, token, fetch: io.fetch ?? globalThis.fetch },
    'GET',
    '/api/v1/whoami',
  );
  const file = join(io.home, '.envguardrc');
  const next = withLogin(existsSync(file) ? readFileSync(file, 'utf8') : '', url, token);
  mkdirSync(io.home, { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, next, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  const what = who.kind === 'token' ? `${who.type === 'pat' ? 'personal' : 'deploy'} token ${who.name ?? ''}${who.project ? ` (${who.project}${who.env ? `/${who.env}` : ''})` : ''}` : `user ${who.email}`;
  io.stdout(`Logged in to ${url} as ${what.trim()}. Saved to ${file} (mode 0600).\n`);
  return ExitCode.Ok;
}
