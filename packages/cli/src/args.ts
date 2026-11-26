import { parseArgs, type ParseArgsConfig } from 'node:util';
import { ExitCode } from './exit-codes.js';
import { CliError } from './io.js';

type Options = NonNullable<ParseArgsConfig['options']>;

/** Thrown by parse() on --help / -h; main.ts prints the command's usage with these option lines and exits 0. */
export class HelpRequested extends Error {
  constructor(readonly options: string[]) {
    super('help');
  }
}

/**
 * A stray positional (`sync prod`, or `--set KEY value` by mistake). The message hides the value: it may be a secret.
 * main.ts names it only when it is a known profile name (then the --profile hint helps and it is no secret).
 */
export class UnexpectedArgument extends CliError {
  constructor(readonly value: string) {
    super(ExitCode.Usage, 'Unexpected argument (value hidden; did you mean --profile <name>?)');
  }
}

/** What a string option expects, where `<value>` would mislead (--answers takes a file path, never inline JSON). */
const PLACEHOLDER: Record<string, string> = { answers: 'file.json', set: 'KEY=VALUE' };

/** node:util parseArgs with strict checking; bad usage (also stray positionals like `sync prod`) becomes exit code 2. */
export function parse<O extends Options>(args: string[], options: O, opts: { positionals?: boolean } = {}) {
  let result;
  try {
    result = parseArgs({ args, options: { ...options, help: { type: 'boolean', short: 'h' } }, strict: true, allowPositionals: true });
  } catch (e) {
    throw new CliError(ExitCode.Usage, (e as Error).message);
  }
  if ((result.values as { help?: boolean }).help) {
    const lines = Object.entries(options).map(([name, o]) => `--${name}${o.type === 'string' ? ` <${PLACEHOLDER[name] ?? 'value'}>` : ''}${o.multiple ? ' (repeatable)' : ''}`);
    throw new HelpRequested([...lines, '-h, --help']);
  }
  const first = result.positionals[0];
  if (!opts.positionals && first !== undefined) {
    // KEY=value means a forgotten --set: never echo the value
    const eq = first.indexOf('=');
    if (eq !== -1) throw new CliError(ExitCode.Usage, `Unexpected argument ${first.slice(0, eq)}=… (did you mean --set ${first.slice(0, eq)}=…?)`);
    throw new UnexpectedArgument(first);
  }
  return result;
}
