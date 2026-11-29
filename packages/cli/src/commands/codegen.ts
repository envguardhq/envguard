/** envguard codegen --lang ts: typed, self-contained loader generated from env.schema.yaml. */
import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { generateTs } from '@envguardhq/core';
import { parse } from '../args.js';
import { context, readSchema, schemaPath } from '../context.js';
import { ExitCode } from '../exit-codes.js';
import { CliError, type Io } from '../io.js';

export const help = 'Generate typed config loader (--lang ts)';

export async function run(args: string[], io: Io): Promise<number> {
  const { values: opts } = parse(args, { lang: { type: 'string' }, out: { type: 'string' }, schema: { type: 'string' } });
  if (opts.lang !== 'ts') throw new CliError(ExitCode.Usage, 'Usage: envguard codegen --lang ts [--out src/env.ts] (only ts is supported so far)');
  const ctx = context(io);
  const file = schemaPath(ctx, opts.schema);
  const schema = readSchema(ctx, file);
  const out = opts.out ? resolve(io.cwd, opts.out) : resolve(ctx.root, 'src/env.ts');
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, generateTs(schema, basename(file)));
  io.stdout(`Wrote ${out} (${Object.keys(schema.vars).length} variables)\n`);
  return ExitCode.Ok;
}
