import { ExitCode } from './exit-codes.js';
import { CliError, type Io } from './io.js';
import * as config from './commands/config.js';

interface Command {
  help: string;
  run?: (args: string[], io: Io) => Promise<number>;
}

const COMMANDS: Record<string, Command> = {
  init: { help: 'Create env.schema.yaml and .envguardrc from an existing .env' },
  export: { help: 'Compile env.schema.yaml into env.manifest.json' },
  codegen: { help: 'Generate typed config loader (--lang ts)' },
  check: { help: 'Check a target .env against a manifest (exit codes for scripts)' },
  sync: { help: 'Bring a target .env up to date (interactive or --answers)' },
  diff: { help: 'Compare versions or environments (secrets masked)' },
  config,
  send: { help: 'Share a file or secret via a one-time link' },
  login: { help: 'Sign in to the EnvGuard server' },
  ui: { help: 'Open the local web UI' },
};

function help(io: Io): void {
  io.stdout('Usage: envguard <command> [options]\n\nCommands:\n');
  for (const [name, c] of Object.entries(COMMANDS)) io.stdout(`  ${name.padEnd(9)} ${c.help}\n`);
}

export async function main(argv: string[], io: Io): Promise<number> {
  const [name, ...args] = argv;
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
    if (e instanceof CliError) {
      io.stderr(`error: ${e.message}\n`);
      return e.code;
    }
    io.stderr(`unexpected error: ${(e as Error).message}\n`);
    return ExitCode.Unexpected;
  }
}
