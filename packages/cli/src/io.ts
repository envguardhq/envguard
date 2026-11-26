import type { ExitCode } from './exit-codes.js';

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
}

/** An expected failure with a defined exit code. The message is English and never contains a value. */
export class CliError extends Error {
  constructor(
    public readonly code: ExitCode,
    message: string,
  ) {
    super(message);
    this.name = 'CliError';
  }
}
