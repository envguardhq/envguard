import { parseArgs, type ParseArgsConfig } from 'node:util';
import { ExitCode } from './exit-codes.js';
import { CliError } from './io.js';

type Options = NonNullable<ParseArgsConfig['options']>;

/** node:util parseArgs with strict checking; bad usage (also stray positionals like `sync prod`) becomes exit code 2. */
export function parse<O extends Options>(args: string[], options: O, opts: { positionals?: boolean } = {}) {
  let result;
  try {
    result = parseArgs({ args, options, strict: true, allowPositionals: true });
  } catch (e) {
    throw new CliError(ExitCode.Usage, (e as Error).message);
  }
  if (!opts.positionals && result.positionals.length) {
    throw new CliError(ExitCode.Usage, `Unexpected argument: ${result.positionals[0]} (did you mean --profile ${result.positionals[0]}?)`);
  }
  return result;
}
