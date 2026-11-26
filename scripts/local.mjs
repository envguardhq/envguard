#!/usr/bin/env node
/**
 * Local environment for trying EnvGuard (docs/LOCAL.md).
 *   node scripts/local.mjs up      PostgreSQL (docker compose) + build + migrations
 *   node scripts/local.mjs seed    demo data on an empty database: admin, shop-backend, manifests 1.2.0 + 1.30.0, tokens
 *   node scripts/local.mjs serve   envguard-server with the web on http://localhost:8080
 *   node scripts/local.mjs reset   delete the local database and vault volumes (all local data)
 *   node scripts/local.mjs docker-seed   demo data through the envguard-server image (pnpm docker:up first)
 * A CLI playground is prepared in tmp/local/shop-backend (file profiles only).
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const local = join(repo, 'tmp/local');
const playground = join(local, 'shop-backend');
const server = join(repo, 'packages/server/dist/index.js');
const cli = join(repo, 'packages/cli/dist/index.js');
// the vault root key and Send files live here – outside the database volume, removed by `reset` together with it
const env = { ...process.env, DATABASE_URL: process.env.DATABASE_URL ?? 'postgres://envguard:envguard-local-only@127.0.0.1:5433/envguard', ENVGUARD_DATA_DIR: process.env.ENVGUARD_DATA_DIR ?? join(local, 'data') };

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', env, cwd: repo, ...opts });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

function playgroundSetup() {
  if (existsSync(join(playground, 'env.manifest.json'))) return;
  mkdirSync(playground, { recursive: true });
  cpSync(join(repo, 'examples/shop-backend/env.schema.yaml'), join(playground, 'env.schema.yaml'));
  cpSync(join(repo, 'examples/shop-backend/history'), join(playground, 'history'), { recursive: true });
  writeFileSync(
    join(playground, '.envguardrc'),
    'project = shop-backend\nmanifest = ./env.manifest.json\n\n[profile.local]\npath = ./.env\n\n[profile.prod]\npath = ./prod.env\nconfirm = true\nenv = prod\n',
  );
  cpSync(join(repo, 'examples/shop-backend/.env.example'), join(playground, '.env'));
  writeFileSync(join(playground, 'prod.env'), '# envguard: version=1.2.0\nAPP_ENV=production\nMAIL_HOST=smtp.example.com\nLOG_LEVEL=warn\n');
  run(process.execPath, [cli, 'export', '--version', '1.30.0', '--git-sha', 'local'], { cwd: playground, env: { ...env, HOME: local } });
}

const cmd = process.argv[2];
if (cmd === 'up') {
  run('docker', ['compose', 'up', '-d', '--wait']);
  run('pnpm', ['build']);
  run(process.execPath, [server, 'migrate']);
  playgroundSetup();
  console.log('\nReady. Next: pnpm local:seed (once), then pnpm local:serve');
} else if (cmd === 'up-playground') {
  playgroundSetup();
} else if (cmd === 'seed') {
  playgroundSetup();
  run(process.execPath, [server, 'seed-demo', '--manifest', join(playground, 'history/env.manifest-1.2.0.json'), '--manifest', join(playground, 'env.manifest.json')]);
} else if (cmd === 'serve') {
  run(process.execPath, [server, 'serve', '--port', process.env.PORT ?? '8080']);
} else if (cmd === 'docker-seed') {
  playgroundSetup();
  run('docker', ['compose', '--profile', 'app', 'run', '--rm', '-v', `${playground}:/seed:ro`, 'server', 'seed-demo', '--manifest', '/seed/history/env.manifest-1.2.0.json', '--manifest', '/seed/env.manifest.json']);
} else if (cmd === 'reset') {
  run('docker', ['compose', '--profile', 'app', 'down', '-v']);
  rmSync(local, { recursive: true, force: true });
  console.log('Local database, vault root key and tmp/local removed.');
} else {
  console.error('Usage: node scripts/local.mjs up | seed | serve | docker-seed | reset');
  process.exit(2);
}
