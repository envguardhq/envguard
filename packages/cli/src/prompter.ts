/** Interactive questions. The real one uses @clack/prompts; tests pass scripted answers. */
import * as clack from '@clack/prompts';
import { ExitCode } from './exit-codes.js';
import { CliError } from './io.js';

export interface Prompter {
  select(message: string, options: { value: string; label?: string; hint?: string }[], initial?: string): Promise<string>;
  /** `validate` returns an error text (never containing the value) or null */
  text(message: string, opts: { initial?: string; placeholder?: string; secret?: boolean; validate: (v: string) => string | null }): Promise<string>;
  confirm(message: string, initial: boolean): Promise<boolean>;
}

function answer<T>(v: T): Exclude<T, symbol> {
  if (typeof v === 'symbol' || clack.isCancel(v)) throw new CliError(ExitCode.Unexpected, 'Cancelled – nothing was written');
  return v as Exclude<T, symbol>;
}

export const clackPrompter: Prompter = {
  async select(message, options, initial) {
    return answer(await clack.select({ message, options: options.map((o) => ({ value: o.value, label: o.label ?? o.value, ...(o.hint ? { hint: o.hint } : {}) })), ...(initial !== undefined ? { initialValue: initial } : {}) }));
  },
  async text(message, opts) {
    const validate = (v: string | undefined) => opts.validate(v ?? '') ?? undefined;
    if (opts.secret) return answer(await clack.password({ message, validate }));
    return answer(
      await clack.text({ message, validate, ...(opts.initial !== undefined ? { initialValue: opts.initial } : {}), ...(opts.placeholder ? { placeholder: opts.placeholder } : {}) }),
    );
  },
  async confirm(message, initial) {
    return answer(await clack.confirm({ message, initialValue: initial }));
  },
};
