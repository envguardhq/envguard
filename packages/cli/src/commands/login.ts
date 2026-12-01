/**
 * envguard login [--registry URL] [--device]
 * Asks for a personal token (created in the web: Tokens → Personal) – or, with --device (Enterprise), shows a code to
 * confirm in the web (company SSO + 2FA) and receives the token – checks it against the registry and stores
 * `registry` + `token` in ~/.envguardrc (mode 0600). Without a terminal the token is read from stdin.
 * Machines do not log in: they pass ENVGUARD_TOKEN (docs/ANALYSIS.md → Príkaz login).
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { parse } from '../args.js';
import { context } from '../context.js';
import { ExitCode } from '../exit-codes.js';
import { CliError, type Io } from '../io.js';
import { call, checkRegistryUrl, printable, registryKey } from '../registry.js';


export const help = 'Store a registry URL and a personal token in ~/.envguardrc';

const TOKEN = /^eg[pd]_[A-Za-z0-9_-]{43}$/;

/**
 * Stores the token npm-style as `//host/path/:_authToken = …` (one token per registry; docs/ANALYSIS.md → Kaskádová
 * konfigurácia) and `registry = url` when `setRegistry`. Replaces the same keys and an old top-level `token = …`
 * written by earlier versions; keeps everything else, including [profile.*] sections.
 */
export function withLogin(text: string, registry: string, token: string, setRegistry: boolean): string {
  const authKey = `${registryKey(registry)}:_authToken`;
  const lines = text ? text.split('\n') : [];
  const firstSection = lines.findIndex((l) => l.trim().startsWith('['));
  const drop = (l: string) => /^\s*token\s*=/.test(l) || l.trim().startsWith(`${authKey} `) || l.trim().startsWith(`${authKey}=`) || (setRegistry && /^\s*registry\s*=/.test(l));
  const head = (firstSection === -1 ? lines : lines.slice(0, firstSection)).filter((l) => !drop(l));
  const rest = firstSection === -1 ? [] : lines.slice(firstSection);
  const top = [...(setRegistry ? [`registry = ${registry}`] : []), `${authKey} = ${token}`, ...head].join('\n').replace(/\n+$/, '');
  return `${top}\n${rest.length ? `\n${rest.join('\n').replace(/\n+$/, '')}\n` : ''}`;
}

/**
 * Device sign-in: the server hands out a code, the user confirms it in the web, we poll for the token. The token is
 * never printed. Exit 8 when it is denied or expires; a server without the feature (Community) answers 404 → exit 2.
 */
async function deviceToken(url: string, io: Io): Promise<string> {
  const f = io.fetch ?? globalThis.fetch;
  const post = async (path: string, body: unknown) => {
    let res: Response;
    try {
      res = await f(`${url}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000), redirect: 'error' });
    } catch (e) {
      throw new CliError(ExitCode.TargetUnreachable, `Registry ${url} is not reachable (${(e as Error).message})`);
    }
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: res.status, data };
  };
  const start = await post('/api/v1/auth/device', { name: hostname().slice(0, 60) });
  if (start.status === 404) throw new CliError(ExitCode.Usage, 'This server has no device sign-in (Enterprise) – create a personal token in the web and run envguard login');
  if (start.status !== 200) throw new CliError(start.status === 403 ? ExitCode.AuthFailed : ExitCode.Unexpected, `Registry: ${printable(String(start.data.error ?? `HTTP ${start.status}`))}`);
  const { deviceCode, userCode, verificationUri } = start.data as { deviceCode: string; userCode: string; verificationUri: string };
  let interval = Number(start.data.interval ?? 5);
  const until = Date.now() + Number(start.data.expiresIn ?? 600) * 1000;
  io.stdout(`Open ${printable(String(verificationUri))} and enter the code ${printable(String(userCode))}\nWaiting for the confirmation…\n`);
  for (;;) {
    if (Date.now() > until) throw new CliError(ExitCode.AuthFailed, 'The code expired – run envguard login --device again');
    await new Promise((r) => setTimeout(r, interval * 1000));
    const r = await post('/api/v1/auth/device/token', { deviceCode });
    if (r.status === 200 && typeof r.data.token === 'string') return r.data.token;
    if (r.data.code === 'authorization_pending') continue;
    if (r.data.code === 'slow_down') {
      interval += 5;
      continue;
    }
    throw new CliError(ExitCode.AuthFailed, printable(String(r.data.error ?? `HTTP ${r.status}`)));
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8').trim();
}

export async function run(args: string[], io: Io): Promise<number> {
  const { values: opts } = parse(args, { registry: { type: 'string' }, device: { type: 'boolean' } });
  const ctx = context(io, opts.registry ? { registry: opts.registry } : {});
  const url = (opts.registry ?? ctx.config.values.get('registry')?.value ?? '').replace(/\/+$/, '');
  if (!/^https?:\/\/[^/]+/.test(url)) throw new CliError(ExitCode.Usage, 'Pass --registry https://envguard.example.com (the URL of envguard-server)');
  checkRegistryUrl(url); // before asking for the token

  let token: string;
  if (opts.device) {
    token = await deviceToken(url, io);
  } else if (io.isTTY && io.prompter) {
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
  // the project .envguardrc or ENVGUARD_REGISTRY may already name the registry – then only the token is stored
  // (a `registry` in ~/.envguardrc never overrides the project's, the project file has priority)
  const configured = ctx.config.values.get('registry');
  const setRegistry = !configured || configured.origin === 'flag:--registry';
  const next = withLogin(existsSync(file) ? readFileSync(file, 'utf8') : '', url, token, setRegistry);
  mkdirSync(io.home, { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, next, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  const what = who.kind === 'token' ? `${who.type === 'pat' ? 'personal' : 'deploy'} token ${who.name ?? ''}${who.project ? ` (${who.project}${who.env ? `/${who.env}` : ''})` : ''}` : `user ${who.email}`;
  io.stdout(`Logged in to ${url} as ${printable(what).trim()}. Saved to ${file} (mode 0600).\n`);
  return ExitCode.Ok;
}
