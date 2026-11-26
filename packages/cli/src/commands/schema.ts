/**
 * envguard schema lint [--schema path] [--strict] (docs/ANALYSIS.md → Pasce YAML): validates env.schema.yaml and warns
 * about risky unquoted values (yes/no/on/off, 08, 1e3) that other YAML tools read differently.
 * Exit codes: 0 clean or warnings only · 5 warnings with --strict · 2 schema errors.
 */
import { readFileSync } from 'node:fs';
import { lintSchema } from '@envguard/core';
import { parse } from '../args.js';
import { context, readSchema, schemaPath } from '../context.js';
import { ExitCode } from '../exit-codes.js';
import { CliError, type Io } from '../io.js';

export const help = 'Check env.schema.yaml (schema lint [--strict])';

export async function run(args: string[], io: Io): Promise<number> {
  const [sub, ...rest] = args;
  if (sub !== 'lint') throw new CliError(ExitCode.Usage, 'Usage: envguard schema lint [--schema env.schema.yaml] [--strict]');
  const { values: opts } = parse(rest, { schema: { type: 'string' }, strict: { type: 'boolean' } });
  const ctx = context(io);
  const file = schemaPath(ctx, opts.schema);
  const schema = readSchema(ctx, file); // errors → exit 2 with file:line:col
  const problems = lintSchema(readFileSync(file, 'utf8'));
  for (const p of problems) io.stderr(`${file}:${p.line}:${p.col}: warning: ${p.path ? `${p.path}: ` : ''}${p.message}\n`);
  io.stdout(`${file}: ${Object.keys(schema.vars).length} variables, ${problems.length} warning(s)\n`);
  return problems.length && opts.strict ? ExitCode.WarningsOnly : ExitCode.Ok;
}
