/**
 * envguard send <file> [--expires 24h] [--views 1]: encrypts the file locally and prints a one-time link
 * (docs/ANALYSIS.md → EnvGuard Send). Only the ciphertext goes to the server; the key is only in the link's #k=.
 * Needs a personal token (egp_) in ENVGUARD_TOKEN / ~/.envguardrc: Send acts for the user who created the token.
 * A private key (.pfx/.p12, BEGIN … PRIVATE KEY) is limited to 1 view and 24 h, like in the web.
 */
import { readFileSync, statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { parse } from '../args.js';
import { context } from '../context.js';
import { ExitCode } from '../exit-codes.js';
import { CliError, type Io } from '../io.js';
import { fetchFailure, NO_REDIRECT, printable, registryOf } from '../registry.js';
import { encryptSend, isPrivateKey, lockKey, MIN_PASSWORD } from '../send-crypto.js';

export const help = 'Share a file (e.g. one with secrets) via a one-time link';
const MAX_BYTES = 10 * 1024 * 1024;
export const usage = 'Usage: envguard send <file> [--expires 1h…7d] [--views 1…10] [--password]';

function hoursOf(raw: string): number {
  const m = /^(\d{1,3})([hd])$/.exec(raw);
  const h = m ? Number(m[1]) * (m[2] === 'd' ? 24 : 1) : NaN;
  if (!(h >= 1 && h <= 168)) throw new CliError(ExitCode.Usage, `--expires must be 1h to 7d, e.g. 24h or 3d (got ${raw})`);
  return h;
}

export async function run(args: string[], io: Io): Promise<number> {
  const { values, positionals } = parse(args, { expires: { type: 'string' }, views: { type: 'string' }, registry: { type: 'string' }, password: { type: 'boolean' } }, { positionals: true });
  if (positionals.length !== 1) throw new CliError(ExitCode.Usage, usage);
  let hours = hoursOf(values.expires ?? '24h');
  let views = Number(values.views ?? 1);
  if (!Number.isInteger(views) || views < 1 || views > 10) throw new CliError(ExitCode.Usage, '--views must be a whole number from 1 to 10');

  const file = resolve(io.cwd, positionals[0] as string);
  let size: number;
  try {
    size = statSync(file).size;
  } catch {
    throw new CliError(ExitCode.Usage, 'File not found (envguard send expects a path to a file)'); // never echo: may be a secret typed instead of a file name
  }
  if (size > MAX_BYTES) throw new CliError(ExitCode.Usage, `${basename(file)} is larger than 10 MB`);
  const data = new Uint8Array(readFileSync(file));
  if (!data.length) throw new CliError(ExitCode.Usage, `${basename(file)} is empty`);

  const pk = isPrivateKey(file, data);
  if (pk && (views > 1 || hours > 24)) {
    io.stderr('Private key detected: limited to 1 view and 24 h. Safer: let the recipient generate the key and a CSR.\n');
    views = 1;
    hours = Math.min(hours, 24);
  }

  // extra password: asked in the terminal only (never an argument or environment variable); required for a private key
  let password: string | undefined;
  if (values.password || pk) {
    if (!io.isTTY || !io.prompter) {
      throw new CliError(ExitCode.Usage, pk ? 'A private key needs an extra password – run envguard send in a terminal' : '--password needs a terminal to ask for the password');
    }
    if (pk && !values.password) io.stderr('Private key: an extra password is required (send it to the recipient over another channel).\n');
    password = await io.prompter.text('Extra password for the link (send it over another channel, e.g. by phone)', {
      secret: true,
      validate: (v) => (v.length >= MIN_PASSWORD ? null : `At least ${MIN_PASSWORD} characters`),
    });
    const again = await io.prompter.text('The same password again', { secret: true, validate: () => null });
    if (again !== password) throw new CliError(ExitCode.Usage, 'The passwords do not match – nothing was sent');
  }

  const reg = registryOf(context(io, values.registry ? { registry: values.registry } : {}));
  if (!reg) throw new CliError(ExitCode.Usage, 'No EnvGuard server configured: set registry in ~/.envguardrc or ENVGUARD_REGISTRY');
  const { blob, key } = await encryptSend({ name: basename(file), type: '', data });
  const fragment = password ? `p=${await lockKey(key, password)}` : `k=${key}`;
  const q = new URLSearchParams({ hours: String(hours), views: String(views), ...(pk ? { privateKey: '1' } : {}), ...(password ? { password: '1' } : {}) });
  let res: Response;
  try {
    res = await reg.fetch(`${reg.url}/api/v1/send?${q}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${reg.token}`, 'Content-Type': 'application/octet-stream' },
      body: blob as Uint8Array<ArrayBuffer>,
      signal: AbortSignal.timeout(60_000),
      ...NO_REDIRECT,
    });
  } catch (e) {
    throw new CliError(ExitCode.TargetUnreachable, `Server ${reg.url} is not reachable (${fetchFailure(e)})`);
  }
  const body = (await res.json().catch(() => ({}))) as { id?: string; error?: string };
  const msg = typeof body.error === 'string' ? printable(body.error) : `HTTP ${res.status}`;
  if (res.status === 401 || res.status === 403) throw new CliError(ExitCode.AuthFailed, `Server refused the token: ${msg}`);
  if (!res.ok || !body.id) throw new CliError(res.status >= 500 ? ExitCode.TargetUnreachable : ExitCode.Usage, `Server: ${msg}`);
  io.stdout(`${reg.url}/s/${printable(String(body.id))}#${fragment}\n`);
  return ExitCode.Ok;
}
