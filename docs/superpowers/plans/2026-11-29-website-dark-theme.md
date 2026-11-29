# EnvGuard Website – Dark Theme Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Light + dark theme across the whole site with one Auto/Light/Dark switch shared with Starlight docs.

**Architecture:** Starlight already stores the theme in `localStorage['starlight-theme']` and sets `<html data-theme>`. Marketing pages (Base.astro) adopt the same key and attribute via a pre-paint inline script, get a header switch, and all hard-coded colours move to semantic CSS variables with a `[data-theme='dark']` set. Code/terminal blocks stay dark in both themes.

**Tech Stack:** Astro 7.4, Starlight 0.43, Expressive Code (via Starlight), Playwright smoke (`site/scripts/smoke.mjs`).

**Spec:** `docs/superpowers/specs/2026-11-29-website-design.md` → section "Dodatok: tmavá téma".

## Global Constraints
- Theme key exactly `starlight-theme`, values `'light' | 'dark' | ''` (auto); attribute `data-theme` on `<html>` with `light`/`dark`.
- Dark palette exactly: bg `#0B1220`, alt band `#0F1729`, card `#131C2E`, border `#1F2A3F`, text `#E6EAF2`, muted `#98A2B3`, link/accent `#818CF8`; diff tints add `#4ADE80`, chg `#FBBF24`, ren `#A5B4FC`, rem `#F87171`, sec `#C4B5FD`.
- Light theme must look exactly as today (no visual regressions).
- Terminals and code samples dark in both themes; hero dark in both themes.
- No native `<select>` for the switch; keyboard accessible; accessible name.
- No external requests, no new dependencies.
- Base path: all links via `withBase`/Starlight; nothing hard-codes `/envguard`.

## Review Focus
1. Flash of wrong theme on load (attribute must be set before first paint on marketing pages).
2. Light-theme regression on pages not obviously touched (CompareTable, EditionCards, CopyCommand, Footer, 404).
3. Contrast in dark: muted text on cards, diff chips, links, focus rings (AA).
4. Expressive Code blocks on marketing pages flipping to light theme when `data-theme="light"`.
5. Choice persisting across marketing ↔ docs navigation, and Auto following `prefers-color-scheme` changes live.

---

### Task 1: Dark theme across the site

**Files:**
- Modify: `site/src/styles/tokens.css` (semantic vars + dark set), `site/src/styles/starlight.css` (docs palette), `site/src/layouts/Base.astro` (pre-paint script; remove fixed `data-theme="dark"`), `site/src/components/Header.astro` (switch), `site/src/pages/{index,pricing,security,404}.astro`, `site/src/components/{EditionCards,CompareTable,CopyCommand,Footer,Shot,Terminal}.astro` (replace hard-coded colours), `site/scripts/smoke.mjs` (theme checks)
- Create: `site/src/components/ThemeSwitch.astro`, `site/src/scripts/theme.ts`, `site/test/theme.test.ts`

**Interfaces:**
- `theme.ts` (pure, testable): `type ThemeChoice = 'light' | 'dark' | ''`; `readChoice(storage: Pick<Storage,'getItem'>): ThemeChoice` (invalid/missing → `''`); `resolve(choice: ThemeChoice, prefersDark: boolean): 'light' | 'dark'`; `nextChoice(c: ThemeChoice): ThemeChoice` cycling `'' → 'light' → 'dark' → ''` (only if the switch is a cycle button; a 3-button segmented control is also fine — then omit `nextChoice`).
- Base.astro inline head script does the same as `readChoice`+`resolve` (inline, tiny, duplicated logic is acceptable here because it must run before modules load — add a comment pointing at theme.ts and a test that both agree on the same inputs is NOT required).

- [ ] **Step 1: Failing test** `site/test/theme.test.ts`: `readChoice` returns `'dark'` for `'dark'`, `''` for `null`, `''` for `'blue'`; `resolve('', true) === 'dark'`, `resolve('', false) === 'light'`, `resolve('light', true) === 'light'`, `resolve('dark', false) === 'dark'`.
- [ ] **Step 2:** `pnpm --dir site test` → FAIL (module missing).
- [ ] **Step 3:** Implement theme.ts, Base.astro pre-paint script, ThemeSwitch in Header (writes `starlight-theme`, sets `data-theme`, listens to `prefers-color-scheme` change when Auto), semantic variables + dark set, replace hard-coded colours, keep EC/terminal dark in both themes, hero separator in dark, Shot frame + `filter: brightness(.9)` in dark, Starlight dark/light accents aligned with palette.
- [ ] **Step 4:** Smoke additions in `smoke.mjs`: (a) set Dark via the switch on `/envguard/` → `html[data-theme=dark]`; navigate to `/envguard/docs/` → still dark; set Light in Starlight's selector → back on `/envguard/` light. (b) new context with `colorScheme: 'dark'` and empty storage → `data-theme=dark` on first `domcontentloaded` of `/envguard/pricing/` (attribute present before scripts run: check via `page.evaluate` in an `addInitScript` that records `document.documentElement.dataset.theme` at `DOMContentLoaded`). (c) existing 375 px width check runs in both themes. (d) in light theme, an Expressive Code block on home has a dark background (computed `background-color` luminance < 0.2).
- [ ] **Step 5:** `pnpm --dir site test`, `pnpm site:build`, `PLAYWRIGHT_CHANNEL=chrome pnpm --dir site smoke`, `node site/scripts/check-flags.mjs`. Screenshots of home, pricing, security, one docs page in both themes at 1440 and 375 into the scratchpad; look at them. Lighthouse accessibility ≥ 95 on home in both themes (emulate via `--emulated-user-agent`/preset is not enough — set `localStorage` through a small Playwright run or use `colorScheme` emulation for Auto).
- [ ] **Step 6: Commit** `site: dark theme with one switch shared with the docs`
