import type { SshRunner } from './drivers/ssh.js';
import type { ExitCode } from './exit-codes.js';
import type { Prompter } from './prompter.js';

/** Everything a command may touch outside its arguments. index.ts wires the real process; tests pass fakes. */
export interface Io {
  cwd: string;
  env: Record<string, string | undefined>;
  home: string;
  platform: string;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  isTTY: boolean;
  now: () => Date;
  /** tests replace the system ssh */
  sshRunner?: SshRunner;
  /** All of stdin (envguard login without a terminal); tests pass a fake */
  stdin?: () => Promise<string>;
  /** HTTP to the registry; tests pass the server app's fetch */
  fetch?: typeof fetch;
  /** interactive questions (only used on a TTY) */
  prompter?: Prompter;
}

/** An expected failure with a defined exit code. The message is English and never contains a value. */
export class CliError extends Error {
  readonly code: ExitCode;
  constructor(code: ExitCode, message: string) {
    super(message);
    this.name = 'CliError';
    this.code = code;
  }
}
