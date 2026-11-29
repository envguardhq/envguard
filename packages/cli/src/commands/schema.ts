/**
 * envguard schema lint [--schema path] [--strict] (docs/ANALYSIS.md → Pasce YAML): validates env.schema.yaml and warns
 * about risky unquoted values (yes/no/on/off, 08, 1e3) that other YAML tools read differently.
 * Exit codes: 0 clean or warnings only · 5 warnings with --strict · 2 schema errors.
 */
import { readFileSync } from 'node:fs';
import { lintSchema, unknownEnvOverrides } from '@envguardhq/core';
import { profileEnvs } from '../config.js';
import { parse } from '../args.js';
import { context, readSchema, schemaPath } from '../context.js';
import { ExitCode } from '../exit-codes.js';
import { CliError, type Io } from '../io.js';

export const help = 'Check env.schema.yaml (schema lint [--strict])';

export const usage = 'Usage: envguard schema lint [--schema env.schema.yaml] [--strict]';

export async function run(args: string[], io: Io): Promise<number> {
  const { values: opts, positionals } = parse(args, { schema: { type: 'string' }, strict: { type: 'boolean' } }, { positionals: true });
  if (positionals.length !== 1 || positionals[0] !== 'lint') throw new CliError(ExitCode.Usage, usage);
  const ctx = context(io);
  const file = schemaPath(ctx, opts.schema);
  const schema = readSchema(ctx, file); // errors → exit 2 with file:line:col
  const problems = lintSchema(readFileSync(file, 'utf8'));
  for (const p of problems) io.stderr(`${file}:${p.line}:${p.col}: warning: ${p.path ? `${p.path}: ` : ''}${p.message}\n`);
  // overrides for an environment no profile uses never apply (QA-04); without profiles there is nothing to compare
  const overrides = unknownEnvOverrides(schema.vars, profileEnvs(ctx.config.values));
  for (const w of overrides) io.stderr(`${file}: warning: ${w.key}: ${w.message}\n`);
  const count = problems.length + overrides.length;
  io.stdout(`${file}: ${Object.keys(schema.vars).length} variables, ${count} warning(s)\n`);
  return count && opts.strict ? ExitCode.WarningsOnly : ExitCode.Ok;
}
