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
  const first = result.positionals[0];
  if (!opts.positionals && first !== undefined) {
    // KEY=value means a forgotten --set: never echo the value
    const eq = first.indexOf('=');
    if (eq !== -1) throw new CliError(ExitCode.Usage, `Unexpected argument ${first.slice(0, eq)}=… (did you mean --set ${first.slice(0, eq)}=…?)`);
    throw new CliError(ExitCode.Usage, `Unexpected argument: ${first} (did you mean --profile ${first}?)`);
  }
  return result;
}
