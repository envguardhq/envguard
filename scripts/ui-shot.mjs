#!/usr/bin/env node
/**
 * pnpm ui:shot – screenshots of the local UI for visual comparison with docs/design/screenshots.
 * 1. builds demo data in tmp/demo from examples/shop-backend (file profiles only – never ssh anywhere)
 * 2. starts the real CLI: node packages/cli/dist/index.js ui --no-open
 * 3. Playwright (Chromium, headless, 1440 px, SK) – every request outside 127.0.0.1 is blocked and fails the run
 * 4. saves tmp/shots/{Main,Inspector,Schema}.png, checks that no secret value reached the page
 *    (also the Schema working copy, where the script adds a secret and a url with a password as literal defaults)
 * 5. runs a sync on the demo prod profile through the dialog (SyncDialog.png) and checks the written file and backup
 * 6. stops the server with SIGINT while the page is still open (must exit 0)
 */
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const demo = join(repo, 'tmp/demo');
const shots = join(repo, 'tmp/shots');
const cli = join(repo, 'packages/cli/dist/index.js');
const SENTINEL = 'envguard-demo-sentinel';

function eg(args) {
  const r = spawnSync(process.execPath, [cli, ...args], { cwd: demo, encoding: 'utf8', env: { ...process.env, HOME: join(demo, 'home'), NO_COLOR: '1' } });
  if (r.status !== 0) throw new Error(`envguard ${args.join(' ')} → ${r.status}\n${r.stdout}${r.stderr}`);
  return r.stdout;
}

// --- demo data -----------------------------------------------------------------
rmSync(demo, { recursive: true, force: true });
mkdirSync(join(demo, 'home'), { recursive: true });
cpSync(join(repo, 'examples/shop-backend/env.schema.yaml'), join(demo, 'env.schema.yaml'));
cpSync(join(repo, 'examples/shop-backend/history'), join(demo, 'history'), { recursive: true });
writeFileSync(
  join(demo, '.envguardrc'),
  `project = shop-backend
manifest = ./env.manifest.json

[profile.local]
path = ./.env

[profile.prod]
path = ./prod.env
confirm = true
env = prod
`,
);
const example = readFileSync(join(repo, 'examples/shop-backend/.env.example'), 'utf8');
writeFileSync(join(demo, '.env'), example.replace('sk_test_example', `sk_test_${SENTINEL}`));
writeFileSync(
  join(demo, 'prod.env'),
  `# envguard: version=1.2.0
APP_KEY=base64:cHJvZC1rZXktZXhhbXBsZS1ub3QtcmVhbC0wMDAwMDA=
APP_ENV=production
DATABASE_URL=postgres://shop:${SENTINEL}@db1.int:5432/shop
LOG_LEVEL=warn
MAIL_HOST=smtp.example.com
SMTP_PORT=587
SESSION_TTL=7200
LEGACY_CACHE=memcached://10.0.0.5
PAYMENT_API_KEY=sk_live_${SENTINEL}
`,
);
eg(['export', '--version', '1.30.0', '--git-sha', 'demo']);
eg(['sync', '--profile', 'local', '--accept-defaults', '--non-interactive']);
// working copy only (after export and sync, so manifest 1.30.0, .env and the other shots stay as they are):
// literal defaults the Schema page must never show – a secret's (hidden) and a url's password (masked)
writeFileSync(
  join(demo, 'env.schema.yaml'),
  readFileSync(join(demo, 'env.schema.yaml'), 'utf8').replace(
    '\n$migrations:',
    `\nSHOT_SECRET:\n  kind: secret\n  default: ${SENTINEL}\n  env:\n    prod: { default: ${SENTINEL}-prod }\n\nSHOT_DB_URL:\n  kind: url\n  default: postgres://demo:${SENTINEL}@db.example.com/app\n  env:\n    prod: { default: "postgres://demo:${SENTINEL}-prod@db.example.com/app" }\n\n$migrations:`,
  ),
);

// --- server --------------------------------------------------------------------
const server = spawn(process.execPath, [cli, 'ui', '--no-open'], { cwd: demo, env: { ...process.env, HOME: join(demo, 'home') } });
const url = await new Promise((resolve, reject) => {
  let out = '';
  server.stdout.on('data', (b) => {
    out += b;
    const m = /(http:\/\/127\.0\.0\.1:\d+\/#code=[\w-]+)/.exec(out);
    if (m) resolve(m[1]);
  });
  server.stderr.on('data', (b) => process.stderr.write(b));
  server.on('exit', (code) => reject(new Error(`envguard ui exited early (${code})`)));
  setTimeout(() => reject(new Error('envguard ui did not print a URL')), 10_000);
});
const origin = new URL(url).origin;

// --- browser -------------------------------------------------------------------
let browser;
try {
  browser = await chromium.launch({ headless: true });
} catch {
  browser = await chromium.launch({ headless: true, channel: 'chrome' }); // no Playwright download (CDN) – use the installed Chrome
}
const blocked = [];
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
await page.route('**/*', (route) => {
  const u = route.request().url();
  if (u.startsWith(origin)) return route.continue();
  blocked.push(u);
  return route.abort();
});
await page.addInitScript(() => localStorage.setItem('envguard.lang', 'sk'));
mkdirSync(shots, { recursive: true });

async function noLeak(name) {
  if ((await page.content()).includes(SENTINEL)) throw new Error(`${name}: a secret value reached the page`);
}

async function shot(name, ready, fullPage = true) {
  await page.waitForSelector(ready, { timeout: 10_000 });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(150);
  await noLeak(name);
  await page.screenshot({ path: join(shots, `${name}.png`), fullPage });
  console.log(`saved tmp/shots/${name}.png`);
}

let failed = false;
try {
  await page.goto(url);
  await shot('Main', 'text=Zmeny premenných');
  await page.click('text=Environment Inspector');
  await shot('Inspector', '[data-ready="inspector"]');

  // sync from the UI on the demo prod profile (a plain file – nothing leaves this machine)
  await page.click('text=Spustiť sync na prod');
  await page.waitForSelector('[role="dialog"] form');
  // custom select inside the dialog: Esc closes only the list, a click picks the option
  const mailer = page.getByRole('button', { name: /^MAILER:/ });
  await mailer.click();
  await page.getByRole('listbox').waitFor();
  await page.keyboard.press('Escape');
  if ((await page.getByRole('listbox').count()) !== 0 || !(await page.locator('[role="dialog"] form').isVisible())) throw new Error('Escape in a select must close only the list, not the sync dialog');
  await mailer.click();
  await page.getByRole('option', { name: 'ses' }).click();
  if ((await mailer.textContent())?.trim() !== 'ses') throw new Error('MAILER select did not take "ses"');
  await page.fill('[role="dialog"] label:has-text("SENTRY_DSN") input', 'https://public@sentry.example.com/42');
  await page.fill('[role="dialog"] label:has-text("Na potvrdenie") input', 'prod');
  await shot('SyncDialog', '[role="dialog"] form', false); // fixed overlay: viewport only
  await page.click('[role="dialog"] button[type="submit"]');
  await page.waitForSelector('text=Zapísané', { timeout: 10_000 });
  await page.click('[role="dialog"] >> text=Zavrieť');
  await page.waitForSelector('text=Prod je aktuálny pre v1.30.0', { timeout: 10_000 });
  await shot('InspectorAfterSync', '[data-ready="inspector"]');
  const prod = readFileSync(join(demo, 'prod.env'), 'utf8');
  if (!prod.startsWith('# envguard: version=1.30.0') || !prod.includes('SMTP_HOST=smtp.example.com') || !prod.includes('# LEGACY_CACHE=') || !/^MAILER=ses$/m.test(prod)) {
    throw new Error('prod.env was not synced as expected');
  }
  if (!readdirSync(demo).some((f) => f.startsWith('prod.env.bak.'))) throw new Error('no backup of prod.env');
  console.log('sync from the UI: prod.env written, backup created, Inspector shows up to date');
  for (const name of ['Main', 'Inspector']) console.log(`compare: tmp/shots/${name}.png ↔ docs/design/screenshots/${name}.png`);

  // English: switch, check one text per screen, switch back
  await page.click('button[aria-pressed]:has-text("EN")');
  await page.waitForSelector('text=Environment comparison');
  await page.click('text=Release Diff');
  await page.waitForSelector('text=What the upgrade brings');
  await page.waitForSelector('text=Variable changes');
  await page.click('button[aria-pressed]:has-text("SK")');
  await page.waitForSelector('text=Čo prinesie prechod na novú verziu');
  console.log('EN/SK switch: both screens translated');

  // Schema Inspector: deep link to a vault variable (same tab – the session token stays in sessionStorage)
  await page.goto(`${origin}/schema?var=PAYMENT_API_KEY`);
  await shot('Schema', '[data-ready="schema"]');
  if (!(await page.locator('aside h2', { hasText: 'PAYMENT_API_KEY' }).count())) throw new Error('Schema: ?var=PAYMENT_API_KEY was not selected');
  // the working copy with literal defaults: table and YAML snippet of each (no screenshot)
  for (const key of ['SHOT_SECRET', 'SHOT_DB_URL']) {
    await page.goto(`${origin}/schema?version=working&var=${key}`);
    await page.waitForSelector('[data-ready="schema"]', { timeout: 10_000 });
    if (!(await page.locator('aside h2', { hasText: key }).count())) throw new Error(`Schema: working copy, ?var=${key} was not selected`);
    await noLeak(`Schema (working copy, ${key})`);
  }
  if (!(await page.locator('aside pre', { hasText: 'db.example.com' }).count())) throw new Error('Schema: the url default is not in the YAML snippet');
  console.log('Schema working copy: secret and url defaults not on the page');

  // leave tmp/demo ready to try the sync dialog by hand: prod.env back to its pre-sync state
  const backup = readdirSync(demo).filter((f) => f.startsWith('prod.env.bak.')).sort()[0];
  cpSync(join(demo, backup), join(demo, 'prod.env'));
  if (blocked.length) throw new Error(`requests outside 127.0.0.1 were attempted: ${blocked.join(', ')}`);
} catch (e) {
  failed = true;
  console.error(String(e));
} finally {
  server.kill('SIGINT'); // page still open: keep-alive connections must not block the shutdown
  const timer = setTimeout(() => server.kill('SIGKILL'), 5000);
  await browser.close();
  const code = server.exitCode ?? (await new Promise((r) => server.on('exit', r)));
  clearTimeout(timer);
  if (code !== 0) {
    console.error(`envguard ui exited with ${code} after SIGINT`);
    failed = true;
  }
}
process.exit(failed ? 1 : 0);
