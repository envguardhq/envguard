import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig, profileValues } from '../src/config.js';
import type { Io } from '../src/io.js';
import { run, tmpTree } from './helpers.js';

const projectRc = `project = shop
registry = https://envguard.example.com/
manifest = ./dist/env.manifest.json ; fallback

[profile.local]
driver = file
path = ./.env

[profile.prod]
driver = ssh
host = deploy@app1.example.com
path = /srv/shop/.env
confirm = true
`;
const homeRc = `//envguard.example.com/:_authToken = egp_7FqSECRETTOKEN
[profile.prod]
host = fero@app1.example.com
user_only = 1
`;

function io(root: string, over: Partial<Io> = {}): Io {
  return { cwd: root, env: {}, home: join(root, 'home'), platform: 'linux', stdout: () => {}, stderr: () => {}, isTTY: false, now: () => new Date(), ...over };
}

function project() {
  const root = tmpTree({ 'app/.git/HEAD': '', 'app/.envguardrc': projectRc, 'home/.envguardrc': homeRc, 'app/src/deep/x': '' });
  chmodSync(join(root, 'home/.envguardrc'), 0o600);
  return root;
}

describe('loadConfig', () => {
  it('finds the project rc upwards from a subdirectory', () => {
    const root = project();
    const { values, projectFile } = loadConfig(io(root, { cwd: join(root, 'app/src/deep') }));
    expect(projectFile).toBe(join(root, 'app/.envguardrc'));
    expect(values.get('project')).toMatchObject({ value: 'shop', line: 1, dir: join(root, 'app') });
  });

  it('does not search above the git root', () => {
    const root = tmpTree({ '.envguardrc': 'project = outer\n', 'repo/.git/HEAD': '' });
    expect(loadConfig(io(root, { cwd: join(root, 'repo') })).projectFile).toBeUndefined();
  });

  it('merges per key: project overrides home, .envguardrc.local overrides project', () => {
    const root = project();
    const cfg = loadConfig(io(root, { cwd: join(root, 'app') })).values;
    expect(cfg.get('profile.prod.host')?.value).toBe('deploy@app1.example.com');
    expect(cfg.get('profile.prod.user_only')?.value).toBe('1');
    expect(cfg.get('//envguard.example.com/:_authToken')?.origin).toBe(join(root, 'home/.envguardrc'));
  });

  it('applies .envguardrc.local, environment variables and flags on top', () => {
    const root = project();
    writeFileSync(join(root, 'app/.envguardrc.local'), '[profile.prod]\nhost = me@app1\n');
    const cfg = loadConfig(io(root, { cwd: join(root, 'app'), env: { ENVGUARD_PROFILE: 'staging', ENVGUARD_REGISTRY: 'https://env/' } }), { profile: 'prod' }).values;
    expect(cfg.get('profile.prod.host')).toMatchObject({ value: 'me@app1', origin: join(root, 'app/.envguardrc.local') });
    expect(cfg.get('profile')).toEqual({ value: 'prod', origin: 'flag:--profile' });
    expect(cfg.get('registry')).toEqual({ value: 'https://env/', origin: 'env:ENVGUARD_REGISTRY' });
    expect(profileValues(cfg, 'prod').get('confirm')?.value).toBe('true');
  });

  it('refuses a token in the project rc without printing it', async () => {
    const root = tmpTree({ '.git/HEAD': '', '.envguardrc': 'project = x\n//h/:_authToken = egp_LEAKME\n' });
    const r = await run(['config', 'list'], { cwd: root });
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/\.envguardrc:2: tokens must not be stored in the project \.envguardrc/);
    expect(r.stderr + r.stdout).not.toContain('LEAKME');
  });

  it('warns when ~/.envguardrc is readable by others (not on Windows)', () => {
    const root = project();
    chmodSync(join(root, 'home/.envguardrc'), 0o644);
    expect(loadConfig(io(root, { cwd: join(root, 'app') })).warnings).toEqual([
      '~/.envguardrc is accessible by others (mode 0644); run: chmod 600 ~/.envguardrc',
    ]);
    expect(loadConfig(io(root, { cwd: join(root, 'app'), platform: 'win32' })).warnings).toEqual([]);
  });

  it('warns when a token-bearing .envguardrc.local is readable by others (SEC-24)', () => {
    const root = project();
    writeFileSync(join(root, 'app/.envguardrc.local'), '//h/:_authToken = egp_LOCAL\n');
    chmodSync(join(root, 'app/.envguardrc.local'), 0o644);
    expect(loadConfig(io(root, { cwd: join(root, 'app') })).warnings).toEqual([
      '.envguardrc.local holds a token and is accessible by others (mode 0644); run: chmod 600 .envguardrc.local',
    ]);
    chmodSync(join(root, 'app/.envguardrc.local'), 0o600);
    expect(loadConfig(io(root, { cwd: join(root, 'app') })).warnings).toEqual([]);
    writeFileSync(join(root, 'app/.envguardrc.local'), 'profile.local.path = ./x.env\n'); // no token → mode does not matter
    chmodSync(join(root, 'app/.envguardrc.local'), 0o644);
    expect(loadConfig(io(root, { cwd: join(root, 'app') })).warnings).toEqual([]);
  });

  it('reports a malformed rc with file and line (exit 2)', async () => {
    const root = tmpTree({ '.git/HEAD': '', '.envguardrc': 'project = x\noops\n' });
    const r = await run(['config', 'list'], { cwd: root });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('.envguardrc:2: Expected key = value');
  });
});

describe('envguard config list', () => {
  it('prints merged values with --show-origin and masks tokens', async () => {
    const root = project();
    mkdirSync(join(root, 'home'), { recursive: true });
    const r = await run(['config', 'list', '--show-origin'], { cwd: join(root, 'app'), home: join(root, 'home') });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('profile.prod.host = deploy@app1.example.com    (');
    expect(r.stdout).toContain('//envguard.example.com/:_authToken = egp_****    (~/.envguardrc:1)');
    expect(r.stdout).not.toContain('SECRETTOKEN');
  });

  it('supports --json and rejects unknown options', async () => {
    const root = project();
    const r = await run(['config', 'list', '--json'], { cwd: join(root, 'app'), home: join(root, 'home') });
    expect(JSON.parse(r.stdout)).toContainEqual({ key: 'project', value: 'shop' });
    expect(r.stdout).not.toContain('SECRETTOKEN');
    expect((await run(['config', 'list', '--nope'])).code).toBe(2);
    expect((await run(['config'])).code).toBe(2);
  });
});
