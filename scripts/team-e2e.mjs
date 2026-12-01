#!/usr/bin/env node
/**
 * pnpm team:e2e – the team web end to end against real PostgreSQL (docker compose) and the system Chrome.
 * Uses its own database envguard_e2e (re-created every run), so the local database from pnpm local:* is never touched.
 * E2E_DOCKER=1 (pnpm team:e2e:docker): the server runs from the envguard-server:local image instead of the host build,
 * hardened like compose.yaml (read-only root, no capabilities, /data and /tmp as tmpfs).
 * Flow: seed → first login (new password + TOTP from the QR page) → overview → release diff → tokens (2FA confirm)
 * → users → audit → system → EN. Screenshots go to tmp/shots/team-*.png. Exit 1 on any failure.
 */
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const requireServer = createRequire(join(repo, 'packages/server/package.json'));
const pg = requireServer('pg');
const { TOTP, Secret } = requireServer('otpauth');
const shots = join(repo, 'tmp/shots');
const BASE = 'postgres://envguard:envguard-local-only@127.0.0.1:5433';
const DB = `${BASE}/envguard_e2e`;
const PORT = Number(process.env.E2E_PORT ?? 8090);
const URL0 = `http://localhost:${PORT}`;
const server = join(repo, 'packages/server/dist/index.js');
const dataDir = join(repo, 'tmp/e2e-data');
rmSync(dataDir, { recursive: true, force: true }); // the database is new every run, so is the vault root key
const env = { ...process.env, DATABASE_URL: DB, ENVGUARD_DATA_DIR: dataDir };

const step = (msg) => console.log(`✓ ${msg}`);
const code = (secret, offsetSteps = 0) => new TOTP({ secret: Secret.fromBase32(secret) }).generate({ timestamp: Date.now() + offsetSteps * 30_000 });

// --- database + seed ---------------------------------------------------------------------------------------------
spawnSync('docker', ['compose', 'up', '-d', '--wait'], { cwd: repo, stdio: 'ignore' });
const admin = new pg.Client(`${BASE}/envguard`);
await admin.connect();
await admin.query('drop database if exists envguard_e2e with (force)');
await admin.query('create database envguard_e2e');
await admin.end();
spawnSync(process.execPath, [join(repo, 'scripts/local.mjs'), 'up-playground'], { cwd: repo, stdio: 'ignore' });
const playground = join(repo, 'tmp/local/shop-backend');
const DOCKER = process.env.E2E_DOCKER === '1';
const dockerArgs = ['--rm', '--network', 'envguard-local_default', '-e', 'DATABASE_URL=postgres://envguard:envguard-local-only@postgres:5432/envguard_e2e', '--read-only', '--tmpfs', '/tmp', '--tmpfs', '/data:uid=1000,gid=1000,mode=700', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges'];
const seed = DOCKER
  ? spawnSync('docker', ['run', ...dockerArgs, '-v', `${playground}:/seed:ro`, 'envguard-server:local', 'seed-demo', '--manifest', '/seed/history/env.manifest-1.2.0.json', '--manifest', '/seed/env.manifest.json'], { encoding: 'utf8' })
  : spawnSync(process.execPath, [server, 'seed-demo', '--manifest', join(playground, 'history/env.manifest-1.2.0.json'), '--manifest', join(playground, 'env.manifest.json')], { env, encoding: 'utf8' });
if (seed.status !== 0) throw new Error(`seed-demo failed: ${seed.stderr}`);
const creds = {
  email: /admin +(\S+)/.exec(seed.stdout)?.[1],
  password: /password +(\S+)/.exec(seed.stdout)?.[1],
  deploy: /deploy token +(\S+)/.exec(seed.stdout)?.[1],
  ci: /ci token +(\S+)/.exec(seed.stdout)?.[1],
};
step('database envguard_e2e seeded');

// --- server ------------------------------------------------------------------------------------------------------
const srv = DOCKER
  ? spawn('docker', ['run', ...dockerArgs, '--name', 'envguard-e2e', '-e', `ENVGUARD_PUBLIC_URL=${URL0}`, '-p', `127.0.0.1:${PORT}:8080`, 'envguard-server:local', 'serve'], { stdio: ['ignore', 'pipe', 'pipe'] })
  : spawn(process.execPath, [server, 'serve', '--port', String(PORT)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
if (DOCKER) step('server runs from the envguard-server:local image (read-only, no capabilities)');
let serverErr = '';
srv.stderr.on('data', (b) => (serverErr += b));
await new Promise((resolve, reject) => {
  srv.stdout.on('data', (b) => String(b).includes('listening') && resolve());
  srv.on('exit', (c) => reject(new Error(`server exited ${c}: ${serverErr}`)));
  setTimeout(() => reject(new Error('server did not start')), 15_000);
});

let browser;
try {
  browser = await chromium.launch({ headless: true });
} catch {
  browser = await chromium.launch({ headless: true, channel: 'chrome' });
}
mkdirSync(shots, { recursive: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await context.newPage();
const outside = [];
await page.route('**/*', (r) => (r.request().url().startsWith(URL0) ? r.continue() : (outside.push(r.request().url()), r.abort())));
await page.addInitScript(() => localStorage.setItem('envguard.lang', 'sk'));
const consoleErrors = [];
// expected 401/403 responses are logged by Chrome as "Failed to load resource" – those are checked via status codes instead
page.on('console', (m) => m.type() === 'error' && !m.text().startsWith('Failed to load resource') && consoleErrors.push(m.text()));
page.on('pageerror', (e) => consoleErrors.push(e.message));
page.on('response', (r) => r.status() >= 500 && consoleErrors.push(`${r.status()} ${r.url()}`));
const totpSetups = [];
page.on('request', (r) => r.url().endsWith('/api/v1/auth/totp/setup') && totpSetups.push(new Date().toISOString()));
const shot = async (name) => {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(shots, `team-${name}.png`), fullPage: true });
};
const secrets = new Set([creds.password, creds.deploy, creds.ci]);
const checkLeaks = async (where) => {
  const html = await page.content();
  for (const s of secrets) if (s && html.includes(s)) throw new Error(`${where}: a secret value is in the page`);
};

let failed = false;
try {
  // first login
  await page.goto(URL0);
  await page.getByLabel('E-mail').fill(creds.email);
  await page.getByLabel('Heslo', { exact: true }).fill(creds.password);
  await shot('login');
  await page.getByRole('button', { name: 'Prihlásiť sa', exact: true }).click();
  await page.getByText('Krok 1 z 2').waitFor();
  const cookie = (await context.cookies()).find((c) => c.name === '__Host-eg_session');
  if (!cookie || !cookie.secure || !cookie.httpOnly || cookie.sameSite !== 'Lax') throw new Error(`session cookie not accepted as expected: ${JSON.stringify(cookie)}`);
  secrets.add(cookie.value);
  step('login with temporary password; Chrome accepted __Host-eg_session (Secure, HttpOnly, Lax) on http://localhost');

  const newPassword = 'e2e new password 2026';
  secrets.add(newPassword);
  await page.getByLabel('Súčasné heslo').fill(creds.password);
  await page.getByLabel('Nové heslo', { exact: true }).fill(newPassword);
  await page.getByLabel('Nové heslo znova').fill(newPassword);
  await page.getByRole('button', { name: 'Pokračovať' }).click();
  await page.getByText('Dvojfaktorové overenie').waitFor();
  await page.getByTestId('totp-qr').locator('svg').waitFor();
  const totpSecret = (await page.getByTestId('totp-secret').textContent()).trim();
  await shot('setup-totp');
  const enableCode = code(totpSecret);
  const codeAt = new Date().toISOString();
  await page.getByLabel('Kód z aplikácie').fill(enableCode);
  await page.getByRole('button', { name: 'Zapnúť 2FA' }).click();
  await page.getByTestId('project-shop-backend').waitFor({ timeout: 10_000 }).catch(async () => {
    const shown = (await page.getByTestId('totp-secret').textContent().catch(() => ''))?.trim();
    throw new Error(`TOTP enable failed: setup requests ${JSON.stringify(totpSetups)}, secret read ${totpSecret}, secret now on page ${shown}, code generated at ${codeAt}`);
  });
  secrets.add(totpSecret);
  step('new password + TOTP enrollment (QR shown, code accepted)');
  await checkLeaks('overview');
  await shot('overview');
  step('overview shows shop-backend');

  // release diff from the server
  await page.getByRole('button', { name: 'Otvoriť Release Diff' }).click();
  await page.getByText('SMTP_HOST').first().waitFor();
  await shot('diff');
  step('release diff 1.2.0 → 1.30.0 from the registry (core in the browser)');

  // tokens: needs a fresh 2FA code
  await page.getByRole('link', { name: 'Tokeny' }).click();
  await page.getByRole('heading', { name: 'Tokeny pre deploy a CLI' }).waitFor();
  // custom select (no native <select>/<datalist>): open, type a new environment, Enter takes it
  await page.getByRole('button', { name: /^Prostredie:/ }).click();
  await page.getByRole('option', { name: 'žiadne', exact: true }).waitFor(); // tokens may stay unbound
  await page.getByRole('combobox', { name: 'Prostredie' }).fill('staging');
  await page.keyboard.press('Enter');
  if ((await page.getByRole('button', { name: /^Prostredie:/ }).textContent())?.trim() !== 'staging') throw new Error('environment select did not take "staging"');
  await page.getByRole('button', { name: /Vytvoriť token/ }).click();
  await page.getByRole('dialog', { name: 'Potvrď kódom 2FA' }).waitFor();
  await page.getByRole('dialog').getByRole('textbox').fill(code(totpSecret, 1));
  await page.getByRole('dialog').getByRole('button', { name: 'Potvrdiť' }).click();
  const tokenValue = (await page.getByTestId('one-time-value').textContent()).trim();
  if (!/^egd_[A-Za-z0-9_-]{43}$/.test(tokenValue)) throw new Error(`unexpected token ${tokenValue}`);
  await shot('tokens');
  secrets.add(tokenValue);
  step('token for staging created after 2FA confirmation, shown once');

  // vault: backup gate in System → enable for the project → store the payment key → reveal (2FA window from the token step)
  const VAULT_VALUE = 'sk_live_e2e_vault_value_42';
  await page.getByRole('link', { name: 'Systém' }).click();
  await page.getByRole('button', { name: /Nastaviť zálohu kľúča/ }).click();
  await page.getByRole('button', { name: 'Vygenerovať koreňový kľúč' }).click();
  const bundle = (await page.getByTestId('recovery-bundle').textContent()).trim();
  const groups = bundle.split('-').slice(1);
  await shot('vault-setup');
  await page.getByLabel(/Kľúč mám uložený/).check();
  for (const label of await page.getByText(/^Skupina \d+$/).allTextContents()) {
    const n = Number(label.replace(/\D/g, ''));
    await page.getByLabel(label, { exact: true }).fill(groups[n - 1]);
  }
  await page.getByRole('button', { name: 'Overiť a zapnúť vault' }).click();
  await page.getByText('Vault je zapnutý').first().waitFor();
  secrets.add(bundle);
  step('vault backup gate: recovery key shown once, 2 groups retyped, vault enabled');
  await page.getByRole('button', { name: 'Otvoriť vault' }).click();
  await page.getByRole('button', { name: 'Zapnúť vault pre projekt' }).click();
  await page.getByText(/payments\/gateway/).first().click(); // suggested from the manifest (source: vault:payments/gateway)
  await page.getByTestId('vault-input').fill(VAULT_VALUE);
  await page.getByRole('button', { name: 'Uložiť do vaultu' }).click();
  await page.getByTestId('vault-value').waitFor();
  if ((await page.getByTestId('vault-value').textContent()).includes(VAULT_VALUE)) throw new Error('vault value shown without reveal');
  await page.getByRole('button', { name: 'Zobraziť' }).click();
  await page.getByTestId('vault-value').getByText(VAULT_VALUE).waitFor();
  await shot('vault');
  await page.getByRole('button', { name: /Skryť/ }).click();
  step('vault: project enabled, value stored, shown only after Show (audited)');

  // the real CLI against this server: prod with the seeded deploy token, staging with the token from the UI
  const work = join(repo, 'tmp/e2e/shop-backend');
  rmSync(join(repo, 'tmp/e2e'), { recursive: true, force: true });
  cpSync(playground, work, { recursive: true });
  rmSync(join(work, 'env.manifest.json'));
  const SENTINEL = 'e2e-secret-sentinel';
  secrets.add(SENTINEL);
  const envFile = (env) => `# envguard: version=1.2.0\nAPP_ENV=production\nDATABASE_URL=postgres://shop:${SENTINEL}-${env}@db.int:5432/shop\nMAIL_HOST=smtp.example.com\nLOG_LEVEL=warn\n`;
  writeFileSync(join(work, 'prod.env'), envFile('prod'));
  writeFileSync(join(work, 'staging.env'), envFile('staging'));
  writeFileSync(join(work, '.envguardrc'), `project = shop-backend\nmanifest = ./env.manifest.json\n\n[profile.prod]\npath = ./prod.env\nenv = prod\n\n[profile.staging]\npath = ./staging.env\nenv = staging\n`);
  const cli = (args, token) => spawnSync(process.execPath, [join(repo, 'packages/cli/dist/index.js'), ...args], { cwd: work, encoding: 'utf8', env: { ...process.env, HOME: join(repo, 'tmp/e2e'), ENVGUARD_REGISTRY: URL0, ENVGUARD_TOKEN: token, NO_COLOR: '1' } });
  for (const [env, token] of [['prod', creds.deploy], ['staging', tokenValue]]) {
    // prod gets PAYMENT_API_KEY from the vault (deploy token: vault:read for prod); staging has no vault value → given here
    const extra = env === 'staging' ? ['--set', `PAYMENT_API_KEY=sk_live_${SENTINEL}`] : [];
    const r = cli(['sync', '--profile', env, '--to', '1.30.0', '--accept-defaults', '--non-interactive', '--confirm', env, '--set', 'SENTRY_DSN=https://k@sentry.example.com/1', ...extra], token);
    const out = r.stdout + r.stderr;
    for (const x of [...secrets, VAULT_VALUE]) if (x && out.includes(x)) throw new Error(`CLI output for ${env} contains a secret`);
    if (r.status !== 0 || !/Snapshot sent/.test(r.stdout)) throw new Error(`CLI sync ${env} → ${r.status}\n${out}`);
    if (env === 'prod' && (!/PAYMENT_API_KEY {2}from vault payments\/gateway/.test(r.stdout) || !readFileSync(join(work, 'prod.env'), 'utf8').includes(`PAYMENT_API_KEY=${VAULT_VALUE}`))) {
      throw new Error(`prod did not get the key from the vault\n${out}`);
    }
  }
  secrets.add(VAULT_VALUE);
  const denied = cli(['sync', '--profile', 'staging', '--to', '1.30.0', '--accept-defaults', '--non-interactive', '--confirm', 'staging', '--dry-run'], creds.deploy);
  if (denied.status !== 0) throw new Error(`dry run with the prod token failed: ${denied.stderr}`);
  step('CLI: manifest from the registry; prod sync takes PAYMENT_API_KEY from the vault; staging sync; snapshots sent');

  // schema inspector from the registry: sorted rows, the vault source shown, no value of any secret
  await page.goto(`${URL0}/schema?project=shop-backend&var=PAYMENT_API_KEY`);
  await page.locator('[data-ready="schema"]').waitFor();
  await page.getByText(/payments\/gateway/).first().waitFor();
  await shot('schema');
  const schemaText = await page.locator('body').innerText();
  if (VAULT_VALUE && schemaText.includes(VAULT_VALUE)) throw new Error('schema: the vault value is on the page');
  await checkLeaks('schema');
  step('schema inspector: manifest from the registry, vault source shown, no secret value');

  await page.getByRole('link', { name: 'Environment Inspector' }).click();
  await page.getByText('DATABASE_URL').first().waitFor();
  await page.getByText('SET ·').first().waitFor();
  await shot('inspector');
  step('team inspector compares staging ↔ prod from snapshots');

  // users
  await page.getByRole('link', { name: 'Používatelia' }).click();
  await page.getByRole('button', { name: '+ Pridať používateľa' }).click();
  await page.getByLabel('E-mail').fill('operator@envguard.local');
  await page.getByRole('button', { name: 'Vytvoriť' }).click();
  const temp = (await page.getByTestId('one-time-value').textContent()).trim();
  if (!/^[A-Za-z0-9_-]{20}$/.test(temp)) throw new Error('temporary password not shown');
  await page.getByText('operator@envguard.local').first().waitFor();
  await shot('users');
  step('user created (within the 5-minute 2FA window), temporary password shown once');

  // audit + system
  await page.getByRole('link', { name: 'Audit log' }).click();
  await page.getByText('token.create').first().waitFor();
  await page.getByText('user.create').first().waitFor();
  await page.getByText('totp.enroll').first().waitFor();
  await shot('audit');
  step('audit log lists login, totp.enroll, token.create, user.create');
  await page.getByRole('link', { name: 'Systém' }).click();
  await page.getByText(/^\d{4}_[a-z_]+\.sql$/).waitFor();
  await shot('system');
  step('system shows PostgreSQL and migrations');

  // a client from the one Create ▾ menu in the Overview header
  await page.getByRole('link', { name: 'Prehľad' }).click();
  await page.getByRole('button', { name: /Vytvoriť/ }).click();
  await shot('create-menu');
  await page.getByRole('menuitem', { name: 'Zákazník' }).click();
  await page.getByLabel('Nový zákazník').fill('Acme');
  await page.getByRole('button', { name: 'Vytvoriť', exact: true }).click();
  await page.getByText('· 0 projektov').waitFor(); // the Clients panel: short name · projects
  await shot('overview-client');
  // projects from the same menu: only the name typed, the slug made from it; the client picked → fixed "client/" prefix
  const newProject = async (name, clientName, prefix) => {
    await page.getByRole('link', { name: 'Prehľad' }).click();
    await page.getByRole('button', { name: /Vytvoriť/ }).first().click();
    await page.getByRole('menuitem', { name: 'Projekt' }).click();
    const form = page.locator('form').filter({ hasText: 'Projekt (slug)' });
    await form.getByLabel('Názov', { exact: true }).fill(name);
    if ((await form.getByLabel('Projekt (slug)').inputValue()) !== 'billing-api') throw new Error('project slug not made from the name');
    if (await form.getByTestId('slug-prefix').count()) throw new Error('slug prefix shown without a client');
    await form.getByRole('button', { name: /^Zákazník:/ }).click();
    await page.getByRole('option', { name: clientName, exact: true }).click();
    if ((await form.getByTestId('slug-prefix').textContent())?.trim() !== prefix) throw new Error(`slug prefix is not ${prefix}`);
    await shot(`project-form-${prefix.replace('/', '')}`);
    await form.getByRole('button', { name: 'Vytvoriť', exact: true }).click();
    await page.getByTestId(`project-${prefix}billing-api`).waitFor();
  };
  await newProject('Billing API', 'Acme', 'acme/');
  // a second client whose project has the same slug as acme's
  await page.getByRole('button', { name: /Vytvoriť/ }).first().click();
  await page.getByRole('menuitem', { name: 'Zákazník' }).click();
  await page.getByLabel('Nový zákazník').fill('Globex');
  await page.getByRole('button', { name: 'Vytvoriť', exact: true }).click();
  await page.getByText('Globex', { exact: true }).first().waitFor();
  await newProject('Billing API', 'Globex', 'globex/');
  await page.getByTestId('project-acme/billing-api').waitFor();
  await shot('overview-two-clients');
  step('Create ▾: two clients; both have billing-api (acme/billing-api, globex/billing-api), the form shows the client/ prefix');

  // Vault with an acme/… project: the add-value form names the full project and the environment
  await page.getByRole('link', { name: 'Vault' }).click();
  await page.getByRole('button', { name: /^Projekt:/ }).click();
  await page.getByRole('option', { name: 'acme/billing-api', exact: true }).click();
  await page.getByRole('button', { name: 'Zapnúť vault pre projekt' }).click();
  await page.getByRole('button', { name: /Pridať secret/ }).click();
  await page.getByText(/^Nová hodnota · acme\/billing-api · prod$/).waitFor();
  await shot('vault-add-full-name');
  await page.getByRole('button', { name: 'Zrušiť', exact: true }).click();
  step('Vault: add-value form is titled "Nová hodnota · acme/billing-api · prod"');

  // the menu: client-filtered pages in the framed group, the organization-wide ones under their own heading
  const org = page.getByRole('group', { name: 'Celá organizácia' });
  await org.waitFor();
  await org.getByRole('link', { name: 'Používatelia' }).waitFor();
  if (await page.getByRole('group', { name: 'Zákazník', exact: true }).getByRole('link', { name: 'Používatelia' }).count()) throw new Error('Users sit in the client group');
  await shot('menu-org-group');
  step('menu: "Celá organizácia" heading with Používatelia under it');

  // passkeys with Chrome's virtual authenticator (CDP WebAuthn): add one, sign out, sign in with it – no password, no code
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  await page.getByRole('link', { name: 'Demo Admin' }).click();
  await page.getByLabel('Názov zariadenia').fill('e2e virtual authenticator');
  await page.getByRole('button', { name: '+ Pridať passkey' }).click();
  if (await page.getByRole('dialog', { name: 'Potvrď kódom 2FA' }).isVisible().catch(() => false)) {
    await page.getByRole('dialog').getByRole('textbox').fill(code(totpSecret, 2));
    await page.getByRole('dialog').getByRole('button', { name: 'Potvrdiť' }).click();
  }
  await page.getByText('🔑 e2e virtual authenticator').waitFor();
  await shot('account');
  await page.getByRole('button', { name: 'Odhlásiť', exact: true }).click();
  await page.getByLabel('E-mail').fill(creds.email);
  await page.getByRole('button', { name: /Prihlásiť sa cez passkey/ }).click();
  await page.getByTestId('project-shop-backend').waitFor(); // signing out goes to / (QA-16), so the next sign-in lands on Overview
  await page.getByRole('link', { name: 'Demo Admin' }).click();
  await page.getByRole('heading', { name: 'Môj účet' }).waitFor();
  await page.getByText('teraz').nth(1).waitFor(); // "last used: now"
  await page.getByRole('link', { name: 'Systém' }).click(); // the language check below runs on System
  step('passkey added (virtual authenticator), signed out, signed in with the passkey only');

  // English
  await page.getByRole('button', { name: 'EN' }).click();
  await page.getByRole('heading', { name: 'System and server settings' }).waitFor();
  await page.getByRole('button', { name: 'SK' }).click();
  step('EN/SK switch');

  await checkLeaks('end');
  if (outside.length) throw new Error(`requests outside the server: ${outside.join(', ')}`);
  if (consoleErrors.length) throw new Error(`console errors: ${consoleErrors.join(' | ')}`);
  for (const s of secrets) if (s && serverErr.includes(s)) throw new Error('a secret reached the server log');
  step('no secret in the page or the server log, no external requests, no console errors');
} catch (e) {
  failed = true;
  console.error(`✗ ${e.message}`);
  await page.screenshot({ path: join(shots, 'team-failure.png'), fullPage: true }).catch(() => {});
  console.error('  screenshot: tmp/shots/team-failure.png');
} finally {
  await browser.close();
  srv.kill('SIGINT');
  if (DOCKER) spawnSync('docker', ['rm', '-f', 'envguard-e2e'], { stdio: 'ignore' });
}
process.exit(failed ? 1 : 0);
