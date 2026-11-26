import { ExitCode } from './exit-codes.js';
import { VERSION } from './version.js';
import { CliError, type Io } from './io.js';
import { HelpRequested, UnexpectedArgument } from './args.js';
import { loadConfig, profileNames } from './config.js';
import * as config from './commands/config.js';
import * as init from './commands/init.js';
import * as exportCmd from './commands/export.js';
import * as codegen from './commands/codegen.js';
import * as schema from './commands/schema.js';
import * as check from './commands/check.js';
import * as sync from './commands/sync.js';
import * as diff from './commands/diff.js';
import * as send from './commands/send.js';
import * as ui from './commands/ui.js';
import * as login from './commands/login.js';

interface Command {
  help: string;
  /** first line of `<command> --help` when the command takes positionals (default: envguard <name> [options]) */
  usage?: string;
  run?: (args: string[], io: Io) => Promise<number>;
}

const COMMANDS: Record<string, Command> = {
  init,
  export: exportCmd,
  codegen,
  schema,
  check,
  sync,
  diff,
  config,
  send,
  login,
  ui,
};

function help(io: Io): void {
  io.stdout('Usage: envguard <command> [options]\n\nCommands:\n');
  for (const [name, c] of Object.entries(COMMANDS)) io.stdout(`  ${name.padEnd(9)} ${c.help}\n`);
  io.stdout('\nRun envguard <command> --help for its options.\n');
}

function isProfile(io: Io, value: string): boolean {
  try {
    return profileNames(loadConfig(io).values).includes(value);
  } catch {
    return false; // a broken .envguardrc: keep the value hidden
  }
}

export async function main(argv: string[], io: Io): Promise<number> {
  const [name, ...args] = argv;
  if (name === '--version' || name === '-v') {
    io.stdout(`${VERSION}\n`);
    return ExitCode.Ok;
  }
  if (!name || name === '--help' || name === '-h') {
    help(io);
    return ExitCode.Ok;
  }
  const command = COMMANDS[name];
  if (!command) {
    io.stderr(`Unknown command: ${name}\n\n`);
    help(io);
    return ExitCode.Usage;
  }
  if (!command.run) {
    io.stderr(`envguard ${name}: not implemented yet (see docs/ROADMAP.md)\n`);
    return ExitCode.Unexpected;
  }
  try {
    return await command.run(args, io);
  } catch (e) {
    if (e instanceof HelpRequested) {
      io.stdout(`${command.usage ?? `Usage: envguard ${name} [options]`}\n\n${command.help}\n\nOptions:\n${e.options.map((o) => `  ${o}\n`).join('')}`);
      return ExitCode.Ok;
    }
    if (e instanceof UnexpectedArgument && isProfile(io, e.value)) {
      io.stderr(`error: Unexpected argument: ${e.value} (did you mean --profile ${e.value}?)\n`);
      return e.code;
    }
    if (e instanceof CliError) {
      io.stderr(`error: ${e.message}\n`);
      return e.code;
    }
    io.stderr(`unexpected error: ${(e as Error).message}\n`);
    return ExitCode.Unexpected;
  }
}
