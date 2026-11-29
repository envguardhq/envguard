/** Paths shared by commands: project root, schema and manifest (flags > .envguardrc > defaults). */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { loadSchema, type Schema } from '@envguardhq/core';
import { loadConfig, type ConfigFlags, type LoadedConfig } from './config.js';
import { ExitCode } from './exit-codes.js';
import { CliError, type Io } from './io.js';

export interface Context {
  io: Io;
  config: LoadedConfig;
  /** directory of the project .envguardrc, or cwd */
  root: string;
}

export function context(io: Io, flags: ConfigFlags = {}): Context {
  const config = loadConfig(io, flags);
  for (const w of config.warnings) io.stderr(`warning: ${w}\n`);
  return { io, config, root: config.projectFile ? dirname(config.projectFile) : io.cwd };
}

/** A path from a flag (relative to cwd) or from config (relative to the rc file it came from). */
export function configPath(ctx: Context, flag: string | undefined, key: string, fallback: string): string {
  if (flag) return resolve(ctx.io.cwd, flag);
  const v = ctx.config.values.get(key);
  if (v) return isAbsolute(v.value) ? v.value : resolve(v.dir ?? ctx.root, v.value);
  return join(ctx.root, fallback);
}

export function schemaPath(ctx: Context, flag?: string): string {
  return flag ? resolve(ctx.io.cwd, flag) : join(ctx.root, 'env.schema.yaml');
}

/** Loads and validates the schema; prints problems as file:line:col and exits 2 on errors. */
export function readSchema(ctx: Context, path: string): Schema {
  if (!existsSync(path)) throw new CliError(ExitCode.Usage, `Schema not found: ${path}`);
  const { schema, errors, warnings } = loadSchema(readFileSync(path, 'utf8'));
  for (const w of warnings) ctx.io.stderr(`${path}:${w.line}:${w.col}: warning: ${w.path ? `${w.path}: ` : ''}${w.message}\n`);
  for (const e of errors) ctx.io.stderr(`${path}:${e.line}:${e.col}: error: ${e.path ? `${e.path}: ` : ''}${e.message}\n`);
  if (errors.length) throw new CliError(ExitCode.Usage, `${errors.length} error(s) in ${path}`);
  return schema;
}
