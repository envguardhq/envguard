import { parse } from '../args.js';
import { isTokenKey, loadConfig, maskToken } from '../config.js';
import { ExitCode } from '../exit-codes.js';
import { CliError, type Io } from '../io.js';

export const help = 'Show the merged .envguardrc configuration (config list [--show-origin] [--json])';

export const usage = 'Usage: envguard config list [--show-origin] [--json]';

export async function run(args: string[], io: Io): Promise<number> {
  const { values: opts, positionals } = parse(args, {
    'show-origin': { type: 'boolean' },
    json: { type: 'boolean' },
    profile: { type: 'string' },
    registry: { type: 'string' },
  }, { positionals: true });
  if (positionals[0] !== 'list') throw new CliError(ExitCode.Usage, usage);
  const { values, warnings } = loadConfig(io, { profile: opts.profile, registry: opts.registry });
  for (const w of warnings) io.stderr(`warning: ${w}\n`);

  const pretty = (origin: string) => (origin.startsWith(io.home) ? `~${origin.slice(io.home.length)}` : origin);
  const rows = [...values.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, v]) => ({
      key,
      value: isTokenKey(key) ? maskToken(v.value) : v.value,
      origin: pretty(v.origin) + (v.line ? `:${v.line}` : ''),
    }));

  if (opts.json) {
    io.stdout(`${JSON.stringify(rows.map((r) => (opts['show-origin'] ? r : { key: r.key, value: r.value })), null, 2)}\n`);
  } else {
    for (const r of rows) io.stdout(`${r.key} = ${r.value}${opts['show-origin'] ? `    (${r.origin})` : ''}\n`);
  }
  return ExitCode.Ok;
}
