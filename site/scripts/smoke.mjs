#!/usr/bin/env node
/**
 * pnpm --dir site smoke – browser smoke test of the built site (run `pnpm site:build` first).
 * Serves dist/ with `astro preview` (base /envguard) and checks in Chromium:
 *   - every page below loads without console errors or page errors, and no request leaves the origin
 *   - every same-origin href/src/srcset on those pages, and everything they load (fonts from CSS), is not ≥ 400
 *   - hero grid `data-anim`: auto → pointer (mouse) → paused (scrolled away); static with reduced motion
 *   - docs search (Ctrl/⌘+K) finds results for a few terms
 *   - at 375 px no page is wider than the viewport
 * PLAYWRIGHT_CHANNEL=chrome uses the installed Chrome instead of Playwright's Chromium.
 */
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { preview } from 'astro';
import { chromium } from 'playwright';

const PAGES = ['/envguard/', '/envguard/pricing/', '/envguard/security/', '/envguard/docs/', '/envguard/docs/reference/cli/', '/envguard/404'];
const SEARCH_TERMS = ['exit code', 'vault', 'rename'];

const server = await preview({ root: fileURLToPath(new URL('..', import.meta.url)), logLevel: 'error' });
const origin = `http://localhost:${server.port}`;
const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL || undefined });
const failures = [];
const check = async (name, fn) => {
  try {
    await fn();
    console.log(`ok    ${name}`);
  } catch (e) {
    failures.push(name);
    console.log(`FAIL  ${name}\n      ${String(e.message).split('\n').join('\n      ')}`);
  }
};

/** A page that records console errors, page errors, failed same-origin responses and off-origin requests. */
async function open(context, path) {
  const page = await context.newPage();
  const problems = [];
  const url = origin + path;
  page.on('pageerror', (e) => problems.push(`page error: ${e.message}`));
  page.on('console', (m) => {
    // The 404 page's own document is the only 404 that is expected.
    if (m.type() === 'error' && !(path === '/envguard/404' && m.location().url === url)) problems.push(`console: ${m.text()}`);
  });
  page.on('request', (r) => {
    if (!r.url().startsWith(origin) && !r.url().startsWith('data:')) problems.push(`off-origin request: ${r.url()}`);
  });
  page.on('response', (r) => {
    if (r.status() >= 400 && r.url() !== url) problems.push(`${r.status()} ${r.url()}`);
  });
  const res = await page.goto(url, { waitUntil: 'networkidle' });
  return { page, res, problems };
}

try {
  const desktop = await browser.newContext({ viewport: { width: 1280, height: 800 } });

  const links = new Set([`${origin}/envguard/og.png`]); // og:image is an absolute production URL, not crawlable
  for (const path of PAGES) {
    await check(`page ${path}`, async () => {
      const { page, res, problems } = await open(desktop, path);
      const ok = path === '/envguard/404' ? [200, 404] : [200];
      assert.ok(ok.includes(res.status()), `HTTP ${res.status()}`);
      assert.deepEqual(problems, []);
      const found = await page.evaluate(() =>
        [...document.querySelectorAll('[href], [src], [srcset]')].flatMap((e) => [
          e.href?.baseVal ?? e.href,
          e.src,
          ...(e.srcset ?? '').split(',').map((s) => s.trim().split(/\s+/)[0]),
        ]),
      );
      for (const u of found) {
        if (!u) continue;
        const abs = new URL(u, page.url());
        if (abs.origin !== origin) continue;
        abs.hash = '';
        links.add(abs.href);
      }
      await page.close();
    });
  }

  await check('crawl same-origin links', async () => {
    assert.ok(links.size > 20, `only ${links.size} links found`);
    const broken = [];
    for (const u of links) {
      const r = await desktop.request.get(u);
      if (r.status() >= 400) broken.push(`${r.status()} ${u}`);
    }
    assert.deepEqual(broken, []);
    console.log(`      crawled ${links.size} URLs`);
  });

  const anim = (page, state) =>
    page.waitForFunction((s) => document.getElementById('env-grid')?.dataset.anim === s, state, { timeout: 5000 });

  await check('hero: auto → pointer → paused', async () => {
    const { page } = await open(desktop, '/envguard/');
    await anim(page, 'auto');
    const box = await page.locator('#hero').boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await anim(page, 'pointer');
    await page.locator('footer').scrollIntoViewIfNeeded();
    await anim(page, 'paused');
    await page.close();
  });

  await check('hero: static with reduced motion', async () => {
    const reduced = await browser.newContext({ reducedMotion: 'reduce' });
    const { page } = await open(reduced, '/envguard/');
    await anim(page, 'static');
    await reduced.close();
  });

  for (const term of SEARCH_TERMS) {
    await check(`search "${term}"`, async () => {
      const { page } = await open(desktop, '/envguard/docs/');
      await page.waitForSelector('site-search button[data-open-modal]:not([disabled])');
      await page.keyboard.press('ControlOrMeta+KeyK');
      const input = page.locator('site-search dialog input[type="text"]');
      await input.fill(term);
      await page.locator('.pagefind-ui__result').first().waitFor({ timeout: 10_000 });
      const message = await page.locator('.pagefind-ui__message').innerText();
      assert.ok(message.includes(term), `results message: ${message}`);
      await page.close();
    });
  }

  const mobile = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });
  await check('hero: touch keeps auto', async () => {
    const { page } = await open(mobile, '/envguard/');
    await anim(page, 'auto');
    // Record every data-anim the grid sets; pointerleave right after a touch would hide a brief 'pointer'.
    await page.evaluate(() => {
      window.__anim = [];
      const grid = document.getElementById('env-grid');
      new MutationObserver(() => window.__anim.push(grid.dataset.anim)).observe(grid, { attributeFilter: ['data-anim'] });
    });
    // A touch drag across the hero's bottom padding (no link there) fires pointermove with pointerType "touch".
    const box = await page.locator('#hero').boundingBox();
    const y = box.y + box.height - 20;
    const cdp = await mobile.newCDPSession(page);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 40, y }] });
    for (const x of [60, 90, 130, 180]) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForTimeout(300);
    const seen = await page.evaluate(() => window.__anim);
    assert.ok(!seen.includes('pointer'), `data-anim went ${seen.join(' → ')}`);
    assert.equal(await page.locator('#env-grid').getAttribute('data-anim'), 'auto');
    await page.close();
  });
  for (const path of PAGES) {
    await check(`375 px ${path}`, async () => {
      const { page } = await open(mobile, path);
      const width = await page.evaluate(() => document.documentElement.scrollWidth);
      assert.ok(width <= 375, `scrollWidth ${width}`);
      await page.close();
    });
  }
} finally {
  await browser.close();
  await server.stop();
}

if (failures.length) {
  console.log(`\n${failures.length} failed`);
  process.exit(1);
}
console.log('\nsmoke: all passed');
