#!/usr/bin/env node
/**
 * pnpm --dir site shots [--team] – English screenshots of the real EnvGuard web UI for the site.
 * Needs the root `pnpm build` (packages/cli/dist, packages/server/dist).
 *
 * Part A (always): demo data from examples/shop-backend in a temp dir, the real `envguard ui`
 *   -> ReleaseDiff.webp, Schema.webp, Inspector.webp
 * Part B (--team, needs the docker compose PostgreSQL on 127.0.0.1:5433; server on SHOTS_PORT, default 8099, so `pnpm docker:up` on 8080 can stay running): a separate database
 *   `envguard_shots` (re-created every run; the developer's `envguard` database is never touched),
 *   seed-demo, the real server on the host, login with password + TOTP
 *   -> Projects.webp, Vault.webp, Audit.webp
 *
 * Every request outside localhost is blocked. If any secret / sentinel string is in the page HTML, the visible text
 * (innerText) or any input/textarea value before a shot, the script fails (canvas and CSS content are not checked). SHOTS_SELFTEST=1 injects the sentinel to prove that check works.
 */
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import sharp from 'sharp';

const repo = join(dirname(fileURLToPath(import.meta.url)), '../..');
const out = join(repo, 'site/src/assets/shots');
const cli = join(repo, 'packages/cli/dist/index.js');
const serverJs = join(repo, 'packages/server/dist/index.js');
const SENTINEL = 'envguard-demo-sentinel';
const team = process.argv.includes('--team');
const selftest = process.env.SHOTS_SELFTEST === '1';
const secrets = new Set([SENTINEL]);
mkdirSync(out, { recursive: true });

let browser;
try {
  browser = await chromium.launch({ headless: true });
} catch {
  browser = await chromium.launch({ headless: true, channel: 'chrome' }); // no Playwright download – use the installed Chrome
}
const cleanups = [];
const blocked = [];

async function newPage(origin, height = 900) {
  const context = await browser.newContext({ viewport: { width: 1440, height }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  await page.route('**/*', (route) => {
    const u = route.request().url();
    if (u.startsWith(origin)) return route.continue();
    blocked.push(u);
    return route.abort();
  });
  await page.addInitScript(() => localStorage.setItem('envguard.lang', 'en'));
  return page;
}

async function shot(page, name, ready) {
  await page.waitForSelector(ready, { timeout: 10_000 });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(250);
  if (selftest) await page.evaluate((s) => document.body.append(s), SENTINEL);
  const html = await page.content();
  const visible = await page.evaluate(() => document.body.innerText + '\n' + [...document.querySelectorAll('input, textarea')].map((e) => e.value).join('\n'));
  for (const s of secrets) if (html.includes(s) || visible.includes(s)) throw new Error(`${name}: a secret value reached the page`);
  const png = await page.screenshot({ type: 'png' });
  const webp = await sharp(png).webp({ quality: 80 }).toBuffer();
  writeFileSync(join(out, `${name}.webp`), webp);
  console.log(`saved site/src/assets/shots/${name}.webp (${Math.round(webp.length / 1024)} KB)`);
}

// --- Part A: the local UI ------------------------------------------------------------------------------------------
async function partA(demo) {
  const env = { ...process.env, HOME: join(demo, 'home'), NO_COLOR: '1' };
  mkdirSync(env.HOME);
  const eg = (args) => {
    const r = spawnSync(process.execPath, [cli, ...args], { cwd: demo, encoding: 'utf8', env });
    if (r.status !== 0) throw new Error(`envguard ${args.join(' ')} -> ${r.status}\n${r.stdout}${r.stderr}`);
  };
  cpSync(join(repo, 'examples/shop-backend/env.schema.yaml'), join(demo, 'env.schema.yaml'));
  cpSync(join(repo, 'examples/shop-backend/history'), join(demo, 'history'), { recursive: true });
  writeFileSync(join(demo, '.envguardrc'), 'project = shop-backend\nmanifest = ./env.manifest.json\n\n[profile.local]\npath = ./.env\n\n[profile.prod]\npath = ./prod.env\nconfirm = true\nenv = prod\n');
  const example = readFileSync(join(repo, 'examples/shop-backend/.env.example'), 'utf8');
  writeFileSync(join(demo, '.env'), example.replace('sk_test_example', `sk_test_${SENTINEL}`));
  writeFileSync(
    join(demo, 'prod.env'),
    `# envguard: version=1.2.0\nAPP_KEY=base64:cHJvZC1rZXktZXhhbXBsZS1ub3QtcmVhbC0wMDAwMDA=\nAPP_ENV=production\nDATABASE_URL=postgres://shop:${SENTINEL}@db1.int:5432/shop\nLOG_LEVEL=warn\nMAIL_HOST=smtp.example.com\nSMTP_PORT=587\nSESSION_TTL=7200\nLEGACY_CACHE=memcached://10.0.0.5\nPAYMENT_API_KEY=sk_live_${SENTINEL}\n`,
  );
  eg(['export', '--version', '1.30.0', '--git-sha', 'demo']);
  eg(['sync', '--profile', 'local', '--accept-defaults', '--non-interactive']);

  const server = spawn(process.execPath, [cli, 'ui', '--no-open'], { cwd: demo, env });
  cleanups.push(() => server.kill('SIGINT'));
  const url = await new Promise((resolve, reject) => {
    let buf = '';
    server.stdout.on('data', (b) => {
      buf += b;
      const m = /(http:\/\/127\.0\.0\.1:\d+\/#code=[\w-]+)/.exec(buf);
      if (m) resolve(m[1]);
    });
    server.on('exit', (c) => reject(new Error(`envguard ui exited early (${c})`)));
    setTimeout(() => reject(new Error('envguard ui did not print a URL')), 10_000);
  });
  const page = await newPage(new URL(url).origin);
  await page.goto(url);
  await page.click('text=Release Diff');
  await page.waitForSelector('text=What the upgrade brings');
  await shot(page, 'ReleaseDiff', 'text=Variable changes');
  await page.getByRole('link', { name: 'Schema', exact: true }).click(); // in-app navigation keeps the session token
  await page.getByRole('row', { name: /PAYMENT_API_KEY/ }).click();
  await shot(page, 'Schema', '[data-ready="schema"]');
  await page.click('text=Environment Inspector');
  await shot(page, 'Inspector', '[data-ready="inspector"]');
  await page.context().close();
}

// --- Part B: the team web (real server + PostgreSQL) -----------------------------------------------------------------
async function partB(demo) {
  const requireServer = createRequire(join(repo, 'packages/server/package.json'));
  const pg = requireServer('pg');
  const { TOTP, Secret } = requireServer('otpauth');
  const code = (secret, offsetSteps = 0) => new TOTP({ secret: Secret.fromBase32(secret) }).generate({ timestamp: Date.now() + offsetSteps * 30_000 });
  const BASE = 'postgres://envguard:envguard-local-only@127.0.0.1:5433';
  const PORT = Number(process.env.SHOTS_PORT ?? 8099);
  const origin = `http://localhost:${PORT}`;
  // The Vault screen shows the root key location verbatim: a relative ENVGUARD_DATA_DIR (server cwd = a temp dir) reads
  // `data/root.key` instead of a random /tmp path. Nothing in the shot is edited.
  const serverDir = mkdtempSync(join(tmpdir(), 'envguard-shots-server-'));
  cleanups.push(() => rmSync(serverDir, { recursive: true, force: true }));
  const env = { ...process.env, DATABASE_URL: `${BASE}/envguard_shots`, ENVGUARD_DATA_DIR: 'data' };
  delete env.ENVGUARD_ROOT_KEY; // never pick up the developer's real keys
  delete env.ENVGUARD_SERVER_KEY;

  spawnSync('docker', ['compose', 'up', '-d', '--wait'], { cwd: repo, stdio: 'ignore' }); // PostgreSQL only; no-op when it already runs
  const admin = new pg.Client(`${BASE}/envguard`);
  await admin.connect();
  await admin.query('drop database if exists envguard_shots with (force)'); // only our own scratch database
  await admin.query('create database envguard_shots');
  await admin.end();
  const seed = spawnSync(process.execPath, [serverJs, 'seed-demo', '--manifest', join(demo, 'history/env.manifest-1.2.0.json'), '--manifest', join(demo, 'env.manifest.json')], { cwd: serverDir, env, encoding: 'utf8' });
  if (seed.status !== 0) throw new Error(`seed-demo failed: ${seed.stderr}`);
  const creds = { email: /admin +(\S+)/.exec(seed.stdout)?.[1], password: /password +(\S+)/.exec(seed.stdout)?.[1] };
  for (const k of ['deploy', 'ci']) {
    const token = new RegExp(`${k} token +(\\S+)`).exec(seed.stdout)?.[1];
    if (!token) throw new Error(`seed-demo output has no ${k} token (format changed?)`);
    secrets.add(token);
  }
  if (!creds.email || !creds.password) throw new Error('seed-demo output has no admin email/password (format changed?)');
  secrets.add(creds.password);

  const srv = spawn(process.execPath, [serverJs, 'serve', '--port', String(PORT)], { cwd: serverDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  cleanups.push(() => srv.kill('SIGINT'));
  cleanups.push(() => {
    const r = spawnSync('docker', ['exec', 'envguard-local-postgres-1', 'psql', '-U', 'envguard', '-d', 'envguard', '-c', 'drop database if exists envguard_shots with (force)'], { stdio: 'ignore' });
    if (r.status !== 0) console.warn('could not drop scratch database envguard_shots');
  });
  await new Promise((resolve, reject) => {
    srv.stdout.on('data', (b) => String(b).includes('listening') && resolve());
    srv.on('exit', (c) => reject(new Error(`server exited ${c}`)));
    setTimeout(() => reject(new Error('server did not start')), 15_000);
  });

  const page = await newPage(origin, 900);
  await page.addInitScript(() => localStorage.setItem('envguard.lang', 'sk')); // the setup flow below uses the Slovak labels of scripts/team-e2e.mjs
  await page.goto(origin);
  await page.getByLabel('E-mail').fill(creds.email);
  await page.getByLabel('Heslo', { exact: true }).fill(creds.password);
  await page.getByRole('button', { name: 'Prihlásiť sa', exact: true }).click();
  await page.getByText('Krok 1 z 2').waitFor();
  const newPassword = 'shots demo password 2026';
  secrets.add(newPassword);
  await page.getByLabel('Súčasné heslo').fill(creds.password);
  await page.getByLabel('Nové heslo', { exact: true }).fill(newPassword);
  await page.getByLabel('Nové heslo znova').fill(newPassword);
  await page.getByRole('button', { name: 'Pokračovať' }).click();
  await page.getByTestId('totp-qr').locator('svg').waitFor();
  const totpSecret = (await page.getByTestId('totp-secret').textContent()).trim();
  secrets.add(totpSecret);
  await page.getByLabel('Kód z aplikácie').fill(code(totpSecret));
  await page.getByRole('button', { name: 'Zapnúť 2FA' }).click();
  await page.getByTestId('project-shop-backend').waitFor({ timeout: 10_000 });

  // a token (audit entries; needs a fresh 2FA code) – its value is never shown in a shot
  await page.getByRole('link', { name: 'Tokeny' }).click();
  await page.getByRole('heading', { name: 'Tokeny pre deploy a CLI' }).waitFor();
  await page.getByRole('button', { name: /Vytvoriť token/ }).click();
  await page.getByRole('dialog', { name: 'Potvrď kódom 2FA' }).waitFor();
  await page.getByRole('dialog').getByRole('textbox').fill(code(totpSecret, 1));
  await page.getByRole('dialog').getByRole('button', { name: 'Potvrdiť' }).click();
  secrets.add((await page.getByTestId('one-time-value').textContent()).trim());

  // vault: backup gate in System, enable for the project, store one value (kept masked)
  await page.getByRole('link', { name: 'Systém' }).click();
  await page.getByRole('button', { name: /Nastaviť zálohu kľúča/ }).click();
  await page.getByRole('button', { name: 'Vygenerovať koreňový kľúč' }).click();
  const bundle = (await page.getByTestId('recovery-bundle').textContent()).trim();
  secrets.add(bundle);
  const groups = bundle.split('-').slice(1);
  await page.getByLabel(/Kľúč mám uložený/).check();
  for (const label of await page.getByText(/^Skupina \d+$/).allTextContents()) {
    await page.getByLabel(label, { exact: true }).fill(groups[Number(label.replace(/\D/g, '')) - 1]);
  }
  await page.getByRole('button', { name: 'Overiť a zapnúť vault' }).click();
  await page.getByText('Vault je zapnutý').first().waitFor();
  await page.getByRole('button', { name: 'Otvoriť vault' }).click();
  await page.getByRole('button', { name: 'Zapnúť vault pre projekt' }).click();
  await page.getByText(/payments\/gateway/).first().click();
  const vaultValue = `sk_live_${SENTINEL}-vault`;
  secrets.add(vaultValue);
  await page.getByTestId('vault-input').fill(vaultValue);
  await page.getByRole('button', { name: 'Uložiť do vaultu' }).click();
  await page.getByTestId('vault-value').waitFor();

  // English from here on: set the language, then each screen is reloaded fresh
  await page.getByRole('button', { name: 'EN', exact: true }).click();
  await page.waitForSelector('text=Audit log');
  await shot(page, 'Vault', '[data-testid="vault-value"]');
  await page.getByRole('link', { name: 'Audit log' }).click();
  await shot(page, 'Audit', 'text=token.create');
  await page.getByRole('link', { name: /Overview|Projects/ }).first().click();
  await page.getByTestId('project-shop-backend').getByRole('button', { name: 'Manage' }).click(); // the card's menu open: Rename…, Delete… (Move… needs a client)
  await shot(page, 'Projects', '[role="menu"]');
  await page.context().close();
}

const demo = mkdtempSync(join(tmpdir(), 'envguard-shots-'));
cleanups.push(() => rmSync(demo, { recursive: true, force: true }));
try {
  await partA(demo);
  if (team) await partB(demo);
} finally {
  await browser.close();
  for (const c of cleanups.reverse()) c();
}

if (blocked.length) throw new Error(`requests outside localhost were attempted: ${blocked.join(', ')}`);
