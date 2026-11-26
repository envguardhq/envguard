/**
 * .envguardrc cascade (docs/ANALYSIS.md → Kaskádová konfigurácia), lowest → highest priority:
 * ~/.envguardrc · ./.envguardrc (searched upwards to the git root) · ./.envguardrc.local · ENVGUARD_* · CLI flags.
 * Values merge per key; sections are flattened: [profile.prod] host → profile.prod.host.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, parse as parsePath } from 'node:path';
import { ExitCode } from './exit-codes.js';
import { parseIni } from './ini.js';
import { CliError, type Io } from './io.js';

export interface ConfigValue {
  value: string;
  /** file path, `env:NAME` or `flag:--name` */
  origin: string;
  line?: number;
  /** directory of the file the value came from (relative paths resolve against it) */
  dir?: string;
}

export type Config = Map<string, ConfigValue>;

export interface LoadedConfig {
  values: Config;
  warnings: string[];
  /** the project .envguardrc, if found */
  projectFile?: string;
}

export interface ConfigFlags {
  profile?: string | undefined;
  registry?: string | undefined;
}

const TOKEN_KEY = /(^|[:.])(_authToken|_auth|token)$/;
const ENV_KEYS: Record<string, string> = { ENVGUARD_PROFILE: 'profile', ENVGUARD_TOKEN: 'token', ENVGUARD_REGISTRY: 'registry' };

export function isTokenKey(key: string): boolean {
  return TOKEN_KEY.test(key);
}

/** Masks a token for display: keeps the type prefix (egp_ / egd_) only. */
export function maskToken(value: string): string {
  const prefix = /^eg[pd]_/.exec(value)?.[0] ?? '';
  return `${prefix}****`;
}

function findProjectRc(cwd: string): string | undefined {
  let dir = cwd;
  for (;;) {
    const file = join(dir, '.envguardrc');
    if (existsSync(file)) return file;
    if (existsSync(join(dir, '.git')) || dir === parsePath(dir).root) return undefined;
    dir = dirname(dir);
  }
}

function readRc(file: string, into: Config, opts: { forbidTokens: boolean }): void {
  const { values, errors } = parseIni(readFileSync(file, 'utf8'));
  if (errors.length) {
    const e = errors[0] as { line: number; message: string };
    throw new CliError(ExitCode.Usage, `${file}:${e.line}: ${e.message}`);
  }
  for (const v of values) {
    if (opts.forbidTokens && isTokenKey(v.key)) {
      throw new CliError(
        ExitCode.Usage,
        `${file}:${v.line}: tokens must not be stored in the project .envguardrc (it is committed to git); move it to ~/.envguardrc`,
      );
    }
    into.set(v.key, { value: v.value, origin: file, line: v.line, dir: dirname(file) });
  }
}

export function loadConfig(io: Io, flags: ConfigFlags = {}): LoadedConfig {
  const values: Config = new Map();
  const warnings: string[] = [];
  const projectFile = findProjectRc(io.cwd);
  const homeFile = join(io.home, '.envguardrc');

  if (existsSync(homeFile) && homeFile !== projectFile) {
    if (io.platform !== 'win32') {
      const mode = statSync(homeFile).mode & 0o777;
      if (mode & 0o077) {
        warnings.push(`~/.envguardrc is accessible by others (mode ${mode.toString(8).padStart(4, '0')}); run: chmod 600 ~/.envguardrc`);
      }
    }
    readRc(homeFile, values, { forbidTokens: false });
  }
  if (projectFile) {
    readRc(projectFile, values, { forbidTokens: true });
    const local = `${projectFile}.local`;
    if (existsSync(local)) {
      readRc(local, values, { forbidTokens: false });
      // SEC-24: the local rc may hold tokens (it is git-ignored) – then it must be as private as ~/.envguardrc
      if (io.platform !== 'win32' && [...values].some(([k, v]) => v.origin === local && isTokenKey(k))) {
        const mode = statSync(local).mode & 0o777;
        if (mode & 0o077) warnings.push(`.envguardrc.local holds a token and is accessible by others (mode ${mode.toString(8).padStart(4, '0')}); run: chmod 600 .envguardrc.local`);
      }
    }
  }
  for (const [name, key] of Object.entries(ENV_KEYS)) {
    const v = io.env[name];
    if (v) values.set(key, { value: v, origin: `env:${name}` });
  }
  if (flags.profile) values.set('profile', { value: flags.profile, origin: 'flag:--profile' });
  if (flags.registry) values.set('registry', { value: flags.registry, origin: 'flag:--registry' });
  return { values, warnings, ...(projectFile ? { projectFile } : {}) };
}

/** All `profile.<name>.*` values without the prefix. */
export function profileValues(config: Config, name: string): Map<string, ConfigValue> {
  const prefix = `profile.${name}.`;
  const out = new Map<string, ConfigValue>();
  for (const [k, v] of config) if (k.startsWith(prefix)) out.set(k.slice(prefix.length), v);
  return out;
}

/** Environment of every profile (`env =`, else the profile name) – the names `env.<name>` overrides can match. */
export function profileEnvs(config: Config): string[] {
  return profileNames(config).map((name) => profileValues(config, name).get('env')?.value ?? name);
}

export function profileNames(config: Config): string[] {
  const names = new Set<string>();
  for (const k of config.keys()) {
    const m = /^profile\.(.+)\.[^.]+$/.exec(k);
    if (m) names.add(m[1] as string);
  }
  return [...names];
}
