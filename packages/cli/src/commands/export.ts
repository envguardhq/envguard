/** envguard export: env.schema.yaml → env.manifest.json (immutable per version once published). */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { compileManifest, parseManifest } from '@envguardhq/core';
import { parse } from '../args.js';
import { configPath, context, readSchema, schemaPath } from '../context.js';
import { ExitCode } from '../exit-codes.js';
import { publishManifest, registryOf } from '../registry.js';
import { CliError, type Io } from '../io.js';

export const help = 'Compile env.schema.yaml into env.manifest.json';

function packageVersion(root: string): string | undefined {
  const file = join(root, 'package.json');
  if (!existsSync(file)) return undefined;
  try {
    return (JSON.parse(readFileSync(file, 'utf8')) as { version?: string }).version;
  } catch {
    return undefined;
  }
}

function gitSha(io: Io, root: string): string | undefined {
  const fromCi = io.env.GITHUB_SHA ?? io.env.CI_COMMIT_SHA;
  if (fromCi) return fromCi;
  const r = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() || undefined : undefined;
}

export async function run(args: string[], io: Io): Promise<number> {
  const { values: opts } = parse(args, {
    version: { type: 'string' },
    'git-sha': { type: 'string' },
    project: { type: 'string' },
    schema: { type: 'string' },
    out: { type: 'string' },
    publish: { type: 'boolean' },
    registry: { type: 'string' },
  });
  const ctx = context(io, opts.registry ? { registry: opts.registry } : {});
  const file = schemaPath(ctx, opts.schema);
  const schema = readSchema(ctx, file);
  const version = opts.version ?? packageVersion(dirname(file));
  if (!version) throw new CliError(ExitCode.Usage, 'Missing --version (or a "version" in package.json next to the schema)');
  const sha = opts['git-sha'] ?? gitSha(io, ctx.root);
  const project = opts.project ?? ctx.config.values.get('project')?.value ?? basename(ctx.root);

  let manifest;
  try {
    manifest = await compileManifest(schema, { project, version, createdAt: io.now().toISOString(), ...(sha ? { gitSha: sha } : {}) });
  } catch (e) {
    throw new CliError(ExitCode.Usage, (e as Error).message);
  }

  const out = configPath(ctx, opts.out, 'manifest', 'env.manifest.json');
  if (existsSync(out)) {
    try {
      const old = parseManifest(readFileSync(out, 'utf8'));
      if (old.version === manifest.version && old.sha256 !== manifest.sha256) {
        io.stderr(`warning: ${basename(out)} already had version ${version} with different content; a published version is immutable – bump the version\n`);
      }
    } catch {
      // not a manifest we can read – just replace it
    }
  }
  mkdirSync(dirname(out), { recursive: true });
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  writeFileSync(out, text);
  io.stdout(`Wrote ${out} (${project} ${version}, ${Object.keys(manifest.vars).length} variables, sha256 ${manifest.sha256.slice(0, 12)})\n`);
  if (opts.publish) {
    const reg = registryOf(ctx);
    if (!reg) throw new CliError(ExitCode.Usage, '--publish needs a registry: set registry = https://… in .envguardrc, ENVGUARD_REGISTRY or --registry');
    const r = await publishManifest(reg, project, text);
    io.stdout(r.created ? `Published ${project} ${version} to ${reg.url}\n` : `${project} ${version} is already published with the same content\n`);
  }
  return ExitCode.Ok;
}
