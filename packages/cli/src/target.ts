/** Profile → driver, and manifest loading – shared by check, sync and diff. */
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { compareVersions, parseManifest, type Manifest } from '@envguardhq/core';
import { profileNames, profileValues } from './config.js';
import { configPath, type Context } from './context.js';
import { FileDriver } from './drivers/file.js';
import { SshDriver } from './drivers/ssh.js';
import type { EnvStoreDriver } from './drivers/types.js';
import { ExitCode } from './exit-codes.js';
import { fetchManifest, registryOf } from './registry.js';
import { CliError } from './io.js';

export interface Target {
  name: string;
  driver: EnvStoreDriver;
  /** sync must ask for confirmation (and the environment name) */
  confirm: boolean;
  defaults: 'write' | 'skip';
  /** environment name for `env` overrides in the schema: `env =` in the profile, else the profile name */
  env: string;
}

/** --profile / ENVGUARD_PROFILE / `profile =` in rc, else `local` or the only profile. */
export function profileName(ctx: Context): string {
  const chosen = ctx.config.values.get('profile')?.value;
  if (chosen) return chosen;
  const names = profileNames(ctx.config.values);
  if (names.includes('local')) return 'local';
  if (names.length === 1) return names[0] as string;
  throw new CliError(ExitCode.Usage, names.length ? `Choose a profile with --profile (${names.join(', ')})` : 'No profile configured in .envguardrc');
}

export function openTarget(ctx: Context, name: string): Target {
  const p = profileValues(ctx.config.values, name);
  if (p.size === 0) throw new CliError(ExitCode.Usage, `Unknown profile: ${name}`);
  const driver = p.get('driver')?.value ?? 'file';
  const defaults = p.get('defaults')?.value ?? 'write';
  if (defaults !== 'write' && defaults !== 'skip') throw new CliError(ExitCode.Usage, `profile.${name}.defaults must be write or skip`);
  const confirm = p.get('confirm')?.value === 'true';
  const path = p.get('path');
  const env = p.get('env')?.value ?? name;

  if (driver === 'file') {
    const file = path ? (isAbsolute(path.value) ? path.value : resolve(path.dir ?? ctx.root, path.value)) : resolve(ctx.root, '.env');
    return { name, confirm, defaults, env, driver: new FileDriver(file, { now: ctx.io.now }) };
  }
  if (driver === 'ssh') {
    const host = p.get('host')?.value;
    if (!host || !path) throw new CliError(ExitCode.Usage, `profile.${name} needs host and path for the ssh driver`);
    const sudo = p.get('sudo')?.value;
    return {
      name, confirm, defaults, env,
      driver: new SshDriver({ host, path: path.value, sudo, now: ctx.io.now, ...(ctx.io.sshRunner ? { runner: ctx.io.sshRunner } : {}) }),
    };
  }
  throw new CliError(ExitCode.Usage, `profile.${name}.driver must be file or ssh (got ${driver})`);
}

/**
 * The manifest for a command. --manifest → that file. Otherwise the local manifest file when it is the requested
 * version (or no version was asked for); else, with a registry configured, the version from the registry
 * (newest when no --to). Exit 7 when it is nowhere.
 */
export async function loadManifest(ctx: Context, flag: string | undefined, to?: string): Promise<Manifest> {
  const file = configPath(ctx, flag, 'manifest', 'env.manifest.json');
  let local: Manifest | undefined;
  if (existsSync(file)) {
    try {
      local = parseManifest(readFileSync(file, 'utf8'));
    } catch (e) {
      throw new CliError(ExitCode.ManifestNotFound, `${file}: ${(e as Error).message}`);
    }
  }
  if (local && (to === undefined || compareVersions(local.version, to) === 0)) return local;
  const reg = flag ? undefined : registryOf(ctx);
  if (reg) {
    const project = ctx.config.values.get('project')?.value ?? local?.project;
    if (!project) throw new CliError(ExitCode.Usage, 'Set project = <name> in .envguardrc to fetch manifests from the registry');
    const m = await fetchManifest(reg, project, to);
    ctx.io.stderr(`Using manifest ${m.version} from ${reg.url}\n`);
    return m;
  }
  if (!local) throw new CliError(ExitCode.ManifestNotFound, `Manifest not found: ${file} (run envguard export, or configure a registry)`);
  throw new CliError(ExitCode.ManifestNotFound, `Version ${to} not found: ${file} is version ${local.version} (configure a registry to fetch other versions)`);
}
