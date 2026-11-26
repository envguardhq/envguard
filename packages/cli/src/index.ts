#!/usr/bin/env node
import { ExitCode } from './exit-codes.js';

const COMMANDS: Record<string, string> = {
  init: 'Create env.schema.yaml and .envguardrc from an existing .env',
  export: 'Compile env.schema.yaml into env.manifest.json',
  codegen: 'Generate typed config loader (--lang ts)',
  check: 'Check a target .env against a manifest (exit codes for scripts)',
  sync: 'Bring a target .env up to date (interactive or --answers)',
  diff: 'Compare versions or environments (secrets masked)',
  send: 'Share a file or secret via a one-time link',
  login: 'Sign in to the EnvGuard server',
  ui: 'Open the local web UI',
};

function help(): void {
  console.log('Usage: envguard <command> [options]\n\nCommands:');
  for (const [name, text] of Object.entries(COMMANDS)) {
    console.log(`  ${name.padEnd(9)} ${text}`);
  }
}

const [command] = process.argv.slice(2);

if (!command || command === '--help' || command === '-h') {
  help();
  process.exit(ExitCode.Ok);
}

if (!(command in COMMANDS)) {
  console.error(`Unknown command: ${command}\n`);
  help();
  process.exit(ExitCode.Usage);
}

console.error(`envguard ${command}: not implemented yet (see docs/ROADMAP.md)`);
process.exit(ExitCode.Unexpected);
