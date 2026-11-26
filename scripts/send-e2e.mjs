#!/usr/bin/env node
/**
 * pnpm send:e2e – EnvGuard Send end to end in a real browser against real PostgreSQL (docker compose, 127.0.0.1:5433).
 * Own database envguard_send_e2e (re-created every run) and port 8091 – envguard / envguard_e2e are never touched.
 * Flow: seed → first login (new password + TOTP) → Send a text with a sentinel → open the link in a NEW browser context
 * (no cookies) → reveal → text matches → a second visit shows "already used".
 * Checks: the sentinel and the #k= key never appear in any request URL, header or body; no CSP/console errors;
 * nothing secret in the server log; the blob is gone after the last view; a private-key file goes with 1 view / 24 h and
 * downloads with its name; send.open shows in the audit log; the public rate limit is per client address.
 * Screenshots: tmp/shots/send-*.png.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const requireServer = createRequire(join(repo, 'packages/server/package.json'));
const pg = requireServer('pg');
const { TOTP, Secret } = requireServer('otpauth');
const shots = join(repo, 'tmp/shots');
const BASE = 'postgres://envguard:envguard-local-only@127.0.0.1:5433';
const DB = `${BASE}/envguard_send_e2e`;
const PORT = Number(process.env.E2E_PORT ?? 8091);
const URL0 = `http://localhost:${PORT}`;
const server = join(repo, 'packages/server/dist/index.js');
const dataDir = mkdtempSync(join(tmpdir(), 'envguard-send-e2e-'));
const env = { ...process.env, DATABASE_URL: DB, ENVGUARD_DATA_DIR: dataDir };
const SENTINEL = `SENTINEL-send-e2e-${Date.now().toString(36)}`;
const SEND_PW = `heslo-telefonom-${Date.now().toString(36)}`;
let locked2 = '';

const step = (msg) => console.log(`✓ ${msg}`);
const code = (secret) => new TOTP({ secret: Secret.fromBase32(secret) }).generate({ timestamp: Date.now() });

// --- database + seed (through the maintenance database, not envguard) ---------------------------------------------
const admin = new pg.Client(`${BASE}/postgres`);
await admin.connect();
await admin.query('drop database if exists envguard_send_e2e with (force)');
await admin.query('create database envguard_send_e2e');
await admin.end();
const DOCKER = process.env.E2E_DOCKER === '1';
const dockerArgs = ['--rm', '--network', 'envguard-local_default', '-e', `DATABASE_URL=postgres://envguard:envguard-local-only@postgres:5432/envguard_send_e2e`, '-v', `${dataDir}:/data`, '--read-only', '--tmpfs', '/tmp', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges'];
const seed = DOCKER
  ? spawnSync('docker', ['run', ...dockerArgs, 'envguard-server:local', 'seed-demo'], { encoding: 'utf8' })
  : spawnSync(process.execPath, [server, 'seed-demo'], { env, encoding: 'utf8' });
if (seed.status !== 0) throw new Error(`seed-demo failed: ${seed.stderr}`);
const creds = { email: /admin +(\S+)/.exec(seed.stdout)?.[1], password: /password +(\S+)/.exec(seed.stdout)?.[1] };
step('database envguard_send_e2e seeded');

// --- server ------------------------------------------------------------------------------------------------------
// dual-stack (::) so the rate-limit check below can come from two client addresses (127.0.0.1 and ::1)
const srv = DOCKER
  ? spawn('docker', ['run', ...dockerArgs, '--name', 'envguard-send-e2e', '-p', `127.0.0.1:${PORT}:8080`, 'envguard-server:local', 'serve'], { stdio: ['ignore', 'pipe', 'pipe'] })
  : spawn(process.execPath, [server, 'serve', '--port', String(PORT), '--host', '::'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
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

const requests = [];
const outside = [];
const consoleErrors = [];
/** A page that records every request (URL, headers, body) and reports console/CSP errors. */
async function newPage(context, who) {
  const page = await context.newPage();
  await page.route('**/*', (r) => (r.request().url().startsWith(URL0) ? r.continue() : (outside.push(r.request().url()), r.abort())));
  await page.addInitScript(() => {
    localStorage.setItem('envguard.lang', 'sk');
    addEventListener('securitypolicyviolation', (e) => console.error(`CSP violation: ${e.violatedDirective} ${e.blockedURI}`));
  });
  page.on('request', (r) => requests.push({ who, url: r.url(), headers: JSON.stringify(r.headers()), body: r.postDataBuffer()?.toString('latin1') ?? '' }));
  // expected 4xx responses (401 before login, 410 on a used link) are logged by Chrome as "Failed to load resource"
  page.on('console', (m) => m.type() === 'error' && !m.text().startsWith('Failed to load resource') && consoleErrors.push(`${who}: ${m.text()}`));
  page.on('pageerror', (e) => consoleErrors.push(`${who}: ${e.message}`));
  page.on('response', (r) => r.status() >= 500 && consoleErrors.push(`${who}: ${r.status()} ${r.url()}`));
  return page;
}
const shot = async (page, name) => {
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: join(shots, `send-${name}.png`), fullPage: true });
};

let failed = false;
const senderCtx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await newPage(senderCtx, 'sender');
let current = page;
try {
  // first login (from team-e2e.mjs)
  await page.goto(URL0);
  await page.getByLabel('E-mail').fill(creds.email);
  await page.getByLabel('Heslo', { exact: true }).fill(creds.password);
  await page.getByRole('button', { name: 'Prihlásiť sa', exact: true }).click();
  await page.getByText('Krok 1 z 2').waitFor();
  const newPassword = 'send e2e new password 2026';
  await page.getByLabel('Súčasné heslo').fill(creds.password);
  await page.getByLabel('Nové heslo', { exact: true }).fill(newPassword);
  await page.getByLabel('Nové heslo znova').fill(newPassword);
  await page.getByRole('button', { name: 'Pokračovať' }).click();
  await page.getByText('Dvojfaktorové overenie').waitFor();
  await page.getByTestId('totp-qr').locator('svg').waitFor();
  const totpSecret = (await page.getByTestId('totp-secret').textContent()).trim();
  await page.getByLabel('Kód z aplikácie').fill(code(totpSecret));
  await page.getByRole('button', { name: 'Zapnúť 2FA' }).click();
  await page.getByTestId('project-shop-backend').waitFor();
  step('signed in (new password + TOTP)');

  // send a text
  await page.getByRole('link', { name: 'Send' }).click();
  await page.getByRole('heading', { name: 'Pošli kľúč alebo certifikát odkazom, ktorý sa dá otvoriť len raz' }).waitFor();
  await page.getByText('Zatiaľ si nič neposlal.').waitFor();
  await page.getByLabel('Text na odoslanie').fill(`DB_PASSWORD=${SENTINEL}`);
  await page.getByRole('button', { name: 'Zašifrovať a vytvoriť odkaz' }).click();
  const link = (await page.getByTestId('one-time-value').textContent()).trim();
  const m = /^http:\/\/localhost:\d+\/s\/([0-9a-f-]{36})#k=([A-Za-z0-9_-]{43})$/.exec(link);
  if (!m) throw new Error(`unexpected link ${link}`);
  const [, id, key] = m;
  await page.getByText('čaká · zostáva 1×').waitFor();
  await shot(page, 'sender');
  if (readdirSync(join(dataDir, 'send')).length !== 1) throw new Error('expected one blob on disk');
  step(`text encrypted in the browser and uploaded; link shown once (${link.replace(key, '…')})`);

  // private-key detection (UI only, nothing uploaded)
  await page.getByLabel('Text na odoslanie').fill('-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----');
  await page.getByText('Obsahuje súkromný kľúč').waitFor();
  if (!(await page.getByRole('button', { name: '7 dní' }).isDisabled()) || !(await page.getByRole('button', { name: '3×' }).isDisabled())) throw new Error('private key: 7 d / 3× should be disabled');
  await shot(page, 'private-key');
  await page.getByLabel('Text na odoslanie').fill('');
  step('private key detected: 7 days and 3 views disabled, CSR hint shown');

  // recipient: a fresh context without cookies
  const recvCtx = await browser.newContext({ viewport: { width: 1000, height: 800 } });
  if ((await recvCtx.cookies()).length) throw new Error('recipient context has cookies');
  const recv = await newPage(recvCtx, 'recipient');
  current = recv;
  await recv.goto(link);
  await recv.getByRole('button', { name: 'Zobraziť', exact: true }).waitFor();
  await recv.reload(); // loading the page (a link preview) must not consume the link
  await recv.getByText('Zostáva otvorení: 1').waitFor();
  await shot(recv, 'recipient');
  await recv.getByRole('button', { name: 'Zobraziť', exact: true }).click();
  const text = (await recv.getByTestId('send-text').textContent()).trim();
  if (text !== `DB_PASSWORD=${SENTINEL}`) throw new Error('decrypted text does not match');
  if (recv.url().includes('#k=')) throw new Error('the key stayed in the address bar after reveal');
  await shot(recv, 'revealed');
  if (readdirSync(join(dataDir, 'send')).length !== 0) throw new Error('blob still on disk after the last view');
  step('recipient without login: meta does not consume, reveal decrypts locally, text matches, blob deleted');

  const again = await newPage(recvCtx, 'recipient-2');
  current = again;
  await again.goto(link);
  await again.getByRole('heading', { name: 'Odkaz už bol použitý' }).waitFor();
  await shot(again, 'used');
  step('second visit: "Odkaz už bol použitý"');

  current = page;
  await page.reload();
  await page.getByText('použitý', { exact: true }).waitFor();
  step('sender list shows the send as used');

  // a private-key file: forced 1 view / 24 h, downloaded under its own name
  const keyFile = Buffer.from(`-----BEGIN PRIVATE KEY-----\n${SENTINEL}\n-----END PRIVATE KEY-----\n`);
  await page.locator('input[type=file]').setInputFiles({ name: 'tls.key', mimeType: 'application/octet-stream', buffer: keyFile });
  await page.getByText('tls.key').waitFor();
  await page.getByText('Obsahuje súkromný kľúč').waitFor();
  // the extra password is forced for a private key
  if (!(await page.getByLabel('Heslo navyše').isChecked()) || !(await page.getByLabel('Heslo navyše').isDisabled())) throw new Error('extra password not forced for a private key');
  await page.getByLabel('Heslo pre príjemcu').fill(SEND_PW);
  await page.getByLabel('Heslo znova', { exact: true }).fill(SEND_PW);
  // hold the upload for 3 s so the loader phase is on screen long enough to check and capture it
  let release;
  const held = new Promise((r) => (release = r));
  await page.route('**/api/v1/send?*', async (route) => {
    await held;
    await route.continue();
  });
  await page.getByRole('button', { name: 'Zašifrovať a vytvoriť odkaz' }).click();
  const loader = page.getByRole('status').filter({ hasText: /Nahrávam zašifrované dáta|Kľúč ostáva len v odkaze/ });
  await loader.waitFor({ timeout: 15_000 });
  await loader.scrollIntoViewIfNeeded();
  const box = await loader.boundingBox();
  await page.screenshot({ path: join(shots, 'send-loader.png'), clip: { x: Math.max(0, box.x - 24), y: Math.max(0, box.y - 140), width: 480, height: 200 } });
  release();
  await page.unroute('**/api/v1/send?*');
  await page.waitForFunction((old) => document.querySelector('[data-testid=one-time-value]')?.textContent?.trim() !== old, link);
  const link2 = (await page.getByTestId('one-time-value').textContent()).trim();
  locked2 = /#p=([A-Za-z0-9_-]{118})$/.exec(link2)?.[1];
  if (!locked2) throw new Error(`unexpected link ${link2}`);
  const upload2 = requests.filter((r) => r.url.includes('/api/v1/send?')).at(-1);
  if (!upload2 || !/hours=24&views=1&privateKey=1&password=1$/.test(upload2.url)) throw new Error(`private key upload settings: ${upload2?.url}`);
  const recv2 = await newPage(recvCtx, 'recipient-3');
  current = recv2;
  await recv2.goto(link2);
  // a wrong password is rejected in the browser and does not use up the link
  await recv2.getByLabel('Heslo od odosielateľa').fill('zle heslo 000000');
  await recv2.getByRole('button', { name: 'Zobraziť', exact: true }).click();
  await recv2.getByText('Nesprávne heslo').waitFor();
  const id2 = /\/s\/([0-9a-f-]{36})#/.exec(link2)?.[1];
  if (requests.some((r) => r.url.endsWith(`/api/v1/s/${id2}/open`))) throw new Error('a wrong password consumed the link');
  await shot(recv2, 'wrong-password');
  await recv2.getByLabel('Heslo od odosielateľa').fill(SEND_PW);
  const download = recv2.waitForEvent('download');
  await recv2.getByRole('button', { name: 'Zobraziť', exact: true }).click();
  const dl = await download;
  if (dl.suggestedFilename() !== 'tls.key') throw new Error(`download name ${dl.suggestedFilename()}`);
  if (!readFileSync(await dl.path()).equals(keyFile)) throw new Error('downloaded bytes differ');
  await recv2.getByRole('link', { name: 'Stiahnuť tls.key' }).waitFor();
  await shot(recv2, 'downloaded');
  step('loader shows the current phase with its caption (captured while the upload is held)');
  step('private-key file: extra password forced; sent with hours=24 views=1 privateKey=1 password=1; a wrong password is refused locally without using the link; the right one downloads tls.key with identical bytes');

  // audit: send.create and the anonymous send.open
  current = page;
  await page.getByRole('link', { name: 'Audit log' }).click();
  await page.getByText('send.open').first().waitFor();
  await page.getByText('send.create').first().waitFor();
  await shot(page, 'audit');
  step('audit log lists send.create and send.open');

  if (!DOCKER) {
    // rate limit per client address on the public endpoints (real server, real sockets)
    const meta = (host) => fetch(`http://${host}:${PORT}/api/v1/s/${id}/meta`).then((r) => r.status);
    let limited = false;
    for (let i = 0; i < 31 && !limited; i++) limited = (await meta('127.0.0.1')) === 429;
    if (!limited) throw new Error('no 429 after 31 requests from 127.0.0.1');
    if ((await meta('[::1]')) !== 200) throw new Error('::1 was limited together with 127.0.0.1 (one global bucket?)');
    step('public endpoints: 429 for 127.0.0.1 after 30 requests/min while ::1 still gets 200');
  } else {
    step('public endpoints rate limit: skipped in Docker mode (behind port forwarding every client has the same address)');
  }

  // leaks
  for (const r of requests) {
    for (const [name, s] of [['sentinel', SENTINEL], ['key', key], ['locked key', locked2], ['send password', SEND_PW]]) {
      if (r.url.includes(s) || r.headers.includes(s) || r.body.includes(s)) throw new Error(`${name} sent to the server by ${r.who}: ${r.url}`);
    }
  }
  const upload = requests.find((r) => r.url.includes('/api/v1/send?') && r.body.length > 0);
  if (!upload) throw new Error('upload request not captured');
  if (!requests.some((r) => r.url.endsWith(`/api/v1/s/${id}/open`))) throw new Error('open request not captured');
  for (const s of [SENTINEL, key, locked2, SEND_PW]) if (serverErr.includes(s)) throw new Error('a secret reached the server log');
  if (outside.length) throw new Error(`requests outside the server: ${outside.join(', ')}`);
  if (consoleErrors.length) throw new Error(`console errors: ${consoleErrors.join(' | ')}`);
  step(`${requests.length} requests checked: no sentinel or key in any URL, header or body; no CSP/console errors; clean server log`);
} catch (e) {
  failed = true;
  console.error(`✗ ${e.message}`);
  await current.screenshot({ path: join(shots, 'send-failure.png'), fullPage: true }).catch(() => {});
  console.error('  screenshot: tmp/shots/send-failure.png');
  if (consoleErrors.length) console.error(`  console: ${consoleErrors.join(' | ')}`);
} finally {
  await browser.close();
  srv.kill('SIGINT');
  if (DOCKER) spawnSync('docker', ['rm', '-f', 'envguard-send-e2e'], { stdio: 'ignore' });
  rmSync(dataDir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
