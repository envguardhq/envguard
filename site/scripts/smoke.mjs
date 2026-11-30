#!/usr/bin/env node
/**
 * pnpm --dir site smoke – browser smoke test of the built site (run `pnpm site:build` first).
 * Serves dist/ with `astro preview` (base /envguard) and checks in Chromium:
 *   - every page below loads without console errors or page errors, and no request leaves the origin
 *   - every same-origin href/src/srcset on those pages, and everything they load (fonts from CSS), is not ≥ 400
 *   - hero grid `data-anim`: auto → pointer (mouse on the grid) → auto (mouse over the copy) → paused (scrolled
 *     away); static with reduced motion
 *   - docs search (Ctrl/⌘+K) finds results for a few terms
 *   - theme: the header switch and Starlight's select share one choice; Auto follows the system, live;
 *     data-theme is set before <body> is parsed; code samples stay dark on a light page
 *   - at 375 px, in both themes, no page is wider than the viewport and the compare table's sticky column is opaque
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

  await check('hero: auto → pointer → auto over the copy → paused', async () => {
    const { page } = await open(desktop, '/envguard/');
    await anim(page, 'auto');
    const box = await page.locator('#hero').boundingBox();
    await page.mouse.move(box.x + 20, box.y + box.height / 2); // left of the copy
    await anim(page, 'pointer');
    const h1 = await page.locator('#hero-title').boundingBox();
    await page.mouse.move(h1.x + h1.width / 2, h1.y + h1.height / 2);
    await anim(page, 'auto');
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

  const theme = (page) => page.evaluate(() => document.documentElement.dataset.theme);
  const waitTheme = (page, t) =>
    page.waitForFunction((v) => document.documentElement.dataset.theme === v, t, { timeout: 5000 });

  await check('theme: switch → docs → Starlight select → back', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: 'light' });
    const { page } = await open(ctx, '/envguard/');
    assert.equal(await theme(page), 'light');
    const stored = () => page.evaluate(() => localStorage.getItem('starlight-theme'));
    for (let i = 0; i < 3 && (await stored()) !== 'dark'; i++) await page.locator('[data-theme-switch]').click();
    assert.equal(await stored(), 'dark');
    assert.equal(await theme(page), 'dark');
    assert.equal(await page.locator('[data-theme-switch]').getAttribute('aria-label'), 'Theme: Dark');
    await page.goto(`${origin}/envguard/docs/`);
    assert.equal(await theme(page), 'dark');
    await page.locator('starlight-theme-select select').first().selectOption('light');
    assert.equal(await theme(page), 'light');
    await page.goBack();
    await waitTheme(page, 'light');
    await ctx.close();
  });

  await check('theme: Auto follows the system, live', async () => {
    const ctx = await browser.newContext({ colorScheme: 'light' });
    const { page } = await open(ctx, '/envguard/');
    assert.equal(await theme(page), 'light');
    await page.emulateMedia({ colorScheme: 'dark' });
    await waitTheme(page, 'dark');
    await ctx.close();
  });

  await check('theme: set before first paint (dark system, empty storage)', async () => {
    const ctx = await browser.newContext({ colorScheme: 'dark' });
    // Record data-theme when <body> first appears (before any body content or module script) and at DOMContentLoaded.
    await ctx.addInitScript(() => {
      window.__theme = {};
      new MutationObserver((_, mo) => {
        if (!document.body) return;
        window.__theme.body = document.documentElement.dataset.theme;
        mo.disconnect();
      }).observe(document, { childList: true, subtree: true });
      document.addEventListener('DOMContentLoaded', () => (window.__theme.dcl = document.documentElement.dataset.theme));
    });
    const { page } = await open(ctx, '/envguard/pricing/');
    assert.deepEqual(await page.evaluate(() => window.__theme), { body: 'dark', dcl: 'dark' });
    await ctx.close();
  });

  await check('theme: code samples stay dark on the light page', async () => {
    const ctx = await browser.newContext({ colorScheme: 'light' });
    const { page } = await open(ctx, '/envguard/');
    assert.equal(await theme(page), 'light');
    // The background alone is not enough: the frame keeps it dark while EC's light theme turns the text dark.
    const { bg, fg } = await page.evaluate(() => {
      const lum = (css) => {
        const [r, g, b] = css
          .match(/[\d.]+/g)
          .map((v) => Number(v) / 255)
          .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const ec = document.querySelector('.expressive-code');
      return { bg: lum(getComputedStyle(ec.querySelector('pre')).backgroundColor), fg: lum(getComputedStyle(ec.querySelector('.ec-line .code')).color) };
    });
    assert.ok(bg < 0.2, `code background luminance ${bg}`);
    assert.ok(fg > 0.4, `code text luminance ${fg}`);
    await ctx.close();
  });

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
  for (const scheme of ['light', 'dark']) {
    const narrow = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, colorScheme: scheme });
    for (const path of PAGES) {
      await check(`375 px ${scheme} ${path}`, async () => {
        const { page } = await open(narrow, path);
        assert.equal(await theme(page), scheme);
        const width = await page.evaluate(() => document.documentElement.scrollWidth);
        assert.ok(width <= 375, `scrollWidth ${width}`);
        await page.close();
      });
    }
    await check(`375 px ${scheme} compare table: sticky feature column is opaque`, async () => {
      const { page } = await open(narrow, '/envguard/pricing/');
      const cell = await page.evaluate(() => {
        const box = document.querySelector('.scroll');
        box.scrollLeft = box.scrollWidth;
        const td = box.querySelector('tbody tr:first-child > :first-child');
        const cs = getComputedStyle(td);
        return { scrolled: box.scrollLeft, pinned: td.getBoundingClientRect().left - box.getBoundingClientRect().left, color: cs.backgroundColor };
      });
      assert.ok(cell.scrolled > 0, 'table did not scroll');
      assert.ok(Math.abs(cell.pinned - 1) <= 1, `feature cell not pinned (offset ${cell.pinned})`);
      // Other columns scroll under this cell, so its bottom background layer must be opaque.
      const alpha = cell.color.startsWith('rgba') ? Number(cell.color.match(/[\d.]+/g)[3]) : 1;
      assert.equal(alpha, 1, `background ${cell.color}`);
      await page.close();
    });
    await narrow.close();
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
