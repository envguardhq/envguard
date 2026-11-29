# Prezentačný web EnvGuard – návrh

Dátum: 29. 11. 2026 · Stav: na schválenie

## Zámer
EnvGuard 1.0.0 je verejný (npm `@envguardhq/cli`, GHCR image, GitHub). Chýba miesto, kam poslať človeka, ktorý o nástroji počuje prvý raz: čo to je, prečo to používať, koľko to stojí a ako začať. Web má (1) presvedčiť vývojára / DevOps, aby skúsil Community, (2) priviesť záujemcov o Enterprise ku kontaktu, (3) dať plnohodnotnú dokumentáciu v angličtine s vyhľadávaním ako na tailwindcss.com (okno na Cmd+K / `/`).

## Ciele
- Úvodná stránka: popis, ilustračné obrázky (skutočné snímky UI a CLI), „prečo“, ako to funguje, CTA.
- Cenník: Community **Free** · Enterprise **Contact us**, porovnávacia tabuľka CE vs EE, krátke FAQ.
- Dokumentácia v angličtine s fulltextovým vyhľadávaním.
- Dizajnový prvok: pozadie reagujúce na myš (popis nižšie).
- Hosting zadarmo, nasadenie automaticky pri zmene webu na `main`.

## Non-goals
- Žiadna slovenčina na webe (slovenské `docs/*.md` ostávajú v repe ako zdroj; CLAUDE.md „dokumentácia v docs/ po slovensky“ platí ďalej – web je samostatný anglický výstup).
- Žiadny blog, newsletter, analytika, cookie banner, prihlásenie, platby, formulár s backendom.
- Žiadna Algolia na začiatku (dá sa doplniť pluginom `@astrojs/starlight-docsearch`, keď ju schvália).

## Anti-goals (zlyhanie, aj keby to fungovalo)
- Web vyzerá ako generická šablóna (fialový gradient + 3 karty) – má niesť vizuál produktu.
- Docs tvrdia niečo, čo CLI/server nerobí (vymyslené flagy, funkcie z roadmapy podané ako hotové). Roadmapa sa vždy označí „on the roadmap“.
- Obrázok alebo ukážka obsahuje skutočný secret / niečo, čo vyzerá ako únik.
- Efekt na myš spomaľuje stránku alebo ruší čítanie (beží len v hero, pauza mimo viewportu, `prefers-reduced-motion` rešpektované).
- Pomenovanie alebo porovnanie konkurencie, ktoré by sa dalo čítať ako nepravdivé tvrdenie o nich.

## Obmedzenia
- Web nesmie zasahovať do `packages/` ani `ee/`, nesmie spomaliť ani rozbiť `pnpm test / typecheck / build` jadra.
- Závislosti webu: len permisívne licencie (Astro, Starlight, Pagefind – MIT). Web nie je súčasť AGPL distribúcie, ale pravidlo z CLAUDE.md dodržíme aj tak.
- Pravidlá bezpečnosti z CLAUDE.md platia pre obsah: v ukážkach len zjavne falošné hodnoty (`sk_test_…`, `change-me`), nikdy `StrictHostKeyChecking=no`.
- Fakty o produkte len z: `README.md`, `docs/ANALYSIS.md`, `docs/GETTING_STARTED.md`, `docs/LOCAL.md`, `ee/README.md`, `schema/envguard-schema-v1.json`, `envguard --help` / zdroj CLI. Pri rozpore má prednosť kód; rozpor zapísať do zoznamu pre vývojára, neprepísať potichu.

## Prístupy
| | Popis | Za | Proti |
| --- | --- | --- | --- |
| **A · Astro + Starlight (zvolené)** | `site/` – vlastné Astro stránky pre úvod a cenník, docs v Starlight | Docs hotové (sidebar, TOC, dark mode, Pagefind Cmd+K, mobil), úvod bez obmedzení dizajnu, statický výstup | Ďalší nástroj v repe |
| B · VitePress | Vue SSG s lokálnym vyhľadávaním | Rýchle docs | Šablónovitý úvod, Vue v React repe |
| C · Ručné HTML + Pagefind | Všetko vlastné | Plná kontrola | Sidebar, TOC, mobilné menu, odkazy treba napísať – viac kódu bez prínosu |

Vyradené: Docusaurus (lokálne vyhľadávanie len pluginom tretej strany, ťažší). Vývojár vybral **A**.

## Rozhodnuté
- **Jazyk:** len angličtina.
- **Stack:** Astro + Starlight + Pagefind (vstavané v Starlight). Úvod a cenník ako vlastné `.astro` stránky (nie Starlight splash), aby mali vlastný layout; zdieľajú farby a písma so Starlight cez CSS premenné.
- **Hosting:** GitHub Pages, nasadenie GitHub Actions workflow `site.yml` (trigger: push na `main` so zmenou v `site/**`, plus `workflow_dispatch`). URL `https://envguardhq.github.io/envguard/` → Astro `base: '/envguard'`. `site` a `base` na jednom mieste v `astro.config`, aby sa vlastná doména dala pripojiť zmenou dvoch hodnôt (+ `public/CNAME`).
- **Enterprise kontakt:** jedna konštanta v konfigurácii webu. Kým vývojár nedodá e-mail, odkaz vedie na `https://github.com/envguardhq/envguard/issues/new?title=Enterprise%20inquiry` *(Discussions sú v repe vypnuté)*. Všetky „Contact us“ tlačidlá čítajú túto konštantu.
- **Vizuál:** podľa `internal/DESIGN.md` → navy `#0B1220`, indigo `#4F46E5`/`#6366F1`, farby diffu (pridané `#067647`, zmenené `#B54708`, premenované `#3538CD`, odstránené `#B42318`, secret `#5925DC`), písma Inter / Space Grotesk / JetBrains Mono (self-hosted cez `@fontsource`, nie Google Fonts CDN). Logo `.github/assets/logo.svg`. Tmavý hero, svetlé sekcie obsahu; docs v Starlight svetlá aj tmavá téma s indigo akcentom.

### Efekt pozadia (hero)
- Jeden `<canvas>` za hero, bez knižnice. Mriežka slabo viditeľných názvov premenných v JetBrains Mono (zoznam ~40 realistických názvov: `DATABASE_URL`, `APP_KEY`, `SMTP_HOST`, `PAYMENT_API_KEY`, `SENTRY_DSN`, …), ako „obrovský `.env`“.
- Okolo kurzora (polomer ~160 px) sa premenné „skontrolujú“: rozsvietia sa a dostanú stabilne priradený stav diffu (pridaná `+` zelená, zmenená `~` oranžová, premenovaná `→` indigo, odstránená `−` červená, secret `●` fialová, väčšina „ok“ len zjasní). Za kurzorom vyhasínajú ~1 s.
- Dotyk / žiadna myš: pomalý automatický „sken“ (svetelný bod putuje po mriežke). `prefers-reduced-motion`: statická mriežka bez animácie. Mimo viewportu (IntersectionObserver) a na skrytej karte sa `requestAnimationFrame` nespúšťa.
- Rozlíšenie: devicePixelRatio, prekreslenie pri resize. Cieľ: < 2 ms na snímku na bežnom notebooku; text hero musí ostať čitateľný (kontrast AA) aj nad zasvietenými bunkami.
- Sekundárny prvok: pod cenníkom a v záverečnom CTA jemný indigový „spotlight“ sledujúci kurzor (CSS `radial-gradient` cez CSS premenné `--x/--y`, pár riadkov JS).

## Štruktúra webu
```
/                 Home
/pricing/         Pricing (CE vs EE)
/security/        Security model (návrh navyše – pre toho, kto schvaľuje nástroj so secrets)
/docs/…           Starlight dokumentácia
/404
```
Hlavička: logo · Docs · Pricing · Security · GitHub (hviezdičky netreba) · tlačidlo „Get started“. Vyhľadávanie (Cmd+K) dostupné v docs; na úvode tlačidlo „Search docs ⌘K“ v hlavičke, ktoré otvorí docs vyhľadávanie (stačí odkaz na `/docs/` s otvoreným dialógom, alebo vložený Pagefind – nechávam na builderovi). Pätička: licencia (AGPL-3.0 core, Enterprise licence), odkaz na zdrojový kód, Security advisories, GitHub Releases, npm.

### Home – sekcie
1. **Hero** (tmavý, s efektom): štítok nad nadpisom „Self-hosted · Open source“ + „Keep your `.env` in sync with every release.“ + podtitul (schema in code · immutable manifest per version · safe check & sync at deploy time) + jedna veta „Runs on your infrastructure – your values never leave it.“ + príkaz na skopírovanie `npx @envguardhq/cli init` (overiť, že funguje; inak `npm i -g @envguardhq/cli`) + CTA Get started / View on GitHub.
2. **Problém:** krátky príbeh z README (nová verzia pridá premennú, deploy prejde, aplikácia padne na `PAYMENT_API_KEY`, niekto ručne edituje produkčný `.env`).
3. **Ako to funguje:** 4 kroky Schema → Manifest → Check → Sync, každý s krátkou ukážkou (YAML schémy, `deploy.sh` s exit kódmi).
4. **Snímky:** Release Diff, Environment Inspector, CLI check/sync, Vault (EN, pozri Obrázky).
5. **Why EnvGuard** (odpoveď na „prečo“), ako prvá a najväčšia karta **Self-hosted**: žiadny SaaS ani cloud účet; CLI funguje aj úplne bez servera (lokálne UI na `127.0.0.1`), server je jeden Docker image + PostgreSQL vo vašej sieti, `.env` ostáva na serveri, kde vždy bol, a hodnoty secretov nejdú nikam okrem vášho vaultu. Drobná poznámka v karte: „Prefer not to run it? Enterprise is also available as managed cloud.“ Ďalej: knows what changed · knows what's missing/invalid · fixes it (generuje secrets, prenesie hodnotu pri rename, vault) · touches nothing else (byte-for-byte) · nič sa neinštaluje na server (len `sh`, `cat`, `cp`, `mv`) · nemení spôsob deployu · stabilné exit kódy pre skripty.
6. **Čo je v balení:** CLI, lokálne UI, server & web, Vault, Send (z tabuľky README).
7. **Security v skratke** + odkaz na /security.
8. **Edície v skratke** (2 karty) + odkaz na /pricing.
9. **Záverečné CTA** so spotlight efektom.

### Pricing
- Dve karty: **Community** – Free, AGPL-3.0, self-hosted, CTA „Get started“. **Enterprise** – „Contact us“, subscription, self-hosted (ten istý image + licenčný kľúč) **alebo voliteľne managed cloud – prevádzkuje ho tím EnvGuard, na vyžiadanie** („Self-hosted, or managed cloud on request“), CTA na kontakt (formulácia „on request“ potvrdená vývojárom 29. 11. 2026 – cloud sa dá zákazníkovi spustiť na požiadanie); v porovnávacej tabuľke riadok „Deployment: self-hosted | self-hosted or managed cloud“; poznámka „free for development and testing; trial licence on request“.
- Porovnávacia tabuľka = tabuľka „Editions“ z README (zdroj pravdy; pri zmene README treba zmeniť aj web – v kóde webu komentár s odkazom).
- Pod tabuľkou „On the Enterprise roadmap“ ako samostatný zoznam, jasne oddelený od hotových funkcií.
- FAQ: Expired licence never stops deploys (30 dní lehota, potom read-only) · Jeden image pre obe edície · Čo znamená AGPL pre mňa · Limit používateľov v Community (žiadny – overiť s ANALYSIS „Na rozhodnutie“; ak nie je rozhodnuté, otázku vynechať) · Is there a hosted / cloud version? (Community je vždy self-hosted. Enterprise štandardne tiež; ak nechcete prevádzkovať server, managed cloud vám na vyžiadanie prevádzkuje tím EnvGuard. Pri self-hosted hodnoty secretov nikdy neopustia vašu infraštruktúru.) · Kde sú moje secrets (u vás).

### Security
Preklad sekcií `ANALYSIS.md → Bezpečnosť`, zápis `.env`, vault (hierarchia kľúčov, záloha koreňového kľúča A/B/C), Send (kľúč za `#`), tokeny, HMAC odtlačky, hlásenie zraniteľností. Pre bezpečnostného recenzenta, nie marketing.

### Docs (Starlight, preložené a prispôsobené do EN)
```
Getting started
  Introduction            – čo to je, pojmy (schema, manifest, profile, driver)
  Installation            – npm, binárky (SHA256SUMS), Docker image
  Quick start (new project)
  Adopt in an existing project   – envguard init z existujúceho .env
Guides
  Deploy integration      – deploy.sh, CI, --answers, --non-interactive, exit kódy
  SSH targets             – ssh driver, požiadavky na server, zámok, zálohy
  Local UI                – envguard ui
  Self-hosting the server – docker compose, PostgreSQL, ENVGUARD_PUBLIC_URL, seed demo
  Vault                   – zapnutie, záloha kľúča, source: vault:…
  Send                    – jednorazové odkazy
  TypeScript types        – envguard codegen
Reference
  Schema (env.schema.yaml) – všetky polia, kinds, $migrations, env overrides, JSON Schema pre editor
  Manifest
  .envguardrc             – kaskáda, profily, defaults = write | skip
  CLI commands            – každý príkaz, flagy (podľa skutočného --help)
  Exit codes
Examples                  – kompletné, skopírovateľné recepty; každý: situácia → súbory → príkazy → očakávaný výstup a exit kód
  Example project shop-backend – prechod z examples/shop-backend (1.2.0 → 1.30.0), Release Diff
  Rename a variable without losing its value ($migrations rename)
  Remove a variable safely ($migrations remove)
  Generate secrets on first deploy (kind: secret, generate)
  Per-environment rules (env: prod: required)
  Secret from the vault (source: vault:…)
  Deploy over SSH (deploy.sh + ssh profil)
  GitHub Actions (export --publish pri release, check/sync v deploy jobe, ENVGUARD_TOKEN)
  GitLab CI
  Docker Compose app (.env vedľa compose.yaml)
  CI without prompts (--non-interactive --answers)
  Machine-readable check (--json, napr. pre dashboard alebo AI agenta)
Enterprise
  Overview & licensing    – licenčný kľúč, expirácia, ee/
  SSO (OIDC)  ·  SCIM 2.0  ·  Four-eyes approvals  ·  Audit export (SIEM)  ·  Device login
```
Každý príklad musí byť **overený spustením** proti aktuálnemu CLI (skript, ktorý príklady prejde v dočasnom priečinku s `file` driverom a porovná exit kódy – ponechať v `site/scripts/` ako check, nech príklady nezastarajú). Príklady CI (GitHub Actions, GitLab) a SSH sa nespúšťajú, ale ich príkazy a flagy sa overia proti `--help`.

### AI agent friendly
Cieľ: agent (Claude Code, Cursor, Copilot…) vie EnvGuard nasadiť a používať len z webu, bez hádania.
- **`/llms.txt`** (prehľad + odkazy na stránky) a **`/llms-full.txt`** (celé docs ako jeden Markdown) podľa llmstxt.org – plugin `starlight-llms-txt` (MIT; overiť licenciu pri inštalácii).
- **Každá docs stránka ako čistý Markdown** (`/docs/<stránka>.md` alebo ekvivalent z pluginu) a tlačidlo **„Copy page as Markdown“** na stránke.
- **Stránka „Using EnvGuard with AI agents“** (Guides): hotový blok do `AGENTS.md` / `CLAUDE.md` projektu (ako agent pridá premennú: upraviť `env.schema.yaml`, nikdy nečítať ani nevypisovať `.env` hodnoty, spustiť `envguard check --json`, význam exit kódov), odkaz na `llms-full.txt`, JSON Schema pre validáciu.
- **JSON Schema** `schema/envguard-schema-v1.json` publikovaná na stabilnej URL webu (`/schema/v1.json`) a odkazovaná v `$schema` príkladoch.
- Docs písané pre stroje aj ľudí: každý príkaz s presnými flagmi, exit kódy v tabuľke, žiadne informácie len v obrázkoch (snímky majú alt text a obsah je aj v texte), sémantické HTML, stabilné URL a nadpisy.
- Vynechané: vlastný MCP server pre docs (YAGNI – `llms-full.txt` stačí; pridať, keď o to niekto požiada).

Zdroje: viď Obmedzenia. Nie celý `ANALYSIS.md` – len to, čo potrebuje používateľ (žiadne interné SEC-čísla, DB schéma, plán fáz).

## Obrázky
- Snímky v angličtine, 1440 px, zo **skutočnej aplikácie** (lokálne UI cez mechanizmus `scripts/ui-shot.mjs`, tímový web cez `pnpm docker:up` + `docker:seed` + Playwright). Ak tímové obrazovky v EN nejdú rozumne nasnímať, záložne statické EN návrhy z `internal/design/static/en/` – len ak zodpovedajú skutočnému UI.
- Skript na snímky do `site/scripts/` (alebo rozšírenie `ui-shot.mjs` o EN), výsledné PNG/WebP commitnuté v `site/src/assets/` (Astro ich optimalizuje cez `sharp`; jeho prebuilt `libvips` je LGPL-3.0 – *moje rozhodnutie:* prijateľné, lebo je len build-time devDependency samostatného webu a nič z neho sa nedistribuuje s produktom). Skript musí – ako `ui-shot.mjs` – overiť, že na snímke nie je hodnota secretu (sentinel).
- Žiadne AI-generované „ilustrácie“ – produkt sa ukazuje sám; doplnkové jednoduché SVG diagramy (tok Schema → Manifest → Registry → check/sync → .env) ručne.
- OG obrázok (1200×630) pre zdieľanie odkazu.

## Repo
- Priečinok `site/` ako **samostatný projekt mimo pnpm workspace** (vlastný `package.json`, `private: true`, vlastný `site/pnpm-lock.yaml`; do `pnpm-workspace.yaml` sa **nepridáva**). *Moje rozhodnutie po kontrole:* vo workspace by závislosti webu išli do root lockfilu (každá zmena by spustila release), `pnpm install` v CI, release a Dockerfile by inštaloval Astro, a `scripts/third-party-licenses.mjs` (`pnpm -r licenses list --prod`) by ich zapísal do `THIRD_PARTY_LICENSES.txt` v npm balíku a image.
- Root skripty `pnpm site:dev`, `pnpm site:build` (`pnpm --dir site …`).
- **`release.yml` → `paths-ignore` doplniť o `site/**` a `.github/workflows/site.yml`.** Dnes release beží pri každom pushi na `main` mimo `**/*.md`, `docs/**`, `.github/assets/**`, `.cursor/**`, `CLA.md` – bez tejto zmeny by každá úprava webu vydala novú verziu (tag, image, binárky, npm). Rovnako `ci.yml`, ak beží na push. *Moje rozhodnutie – jediný zásah do pipeline produktu.*
- Workflow `.github/workflows/site.yml`: build → `actions/upload-pages-artifact` → `actions/deploy-pages`. V nastaveniach repa treba zapnúť Pages zo „GitHub Actions“ (urobí vývojár alebo `gh api`, so súhlasom).
- README: odkaz na web pri dokumentácii. `homepageUrl` repa nastaviť na web (so súhlasom).
- `release.yml` má `[skip ci]` commity a vetvové pravidlá – overiť, že site workflow nebude kolidovať (len čítanie, deploy Pages nepíše do repa).

## Overenie (čo musí prejsť)
- `pnpm site:build` bez chýb a bez nefunkčných interných odkazov (Starlight / `astro check`; kontrola odkazov skriptom alebo pluginom).
- Skript príkladov prejde (exit kódy sedia s docs).
- `/llms.txt`, `/llms-full.txt` a `/schema/v1.json` existujú vo výstupe buildu; `llms-full.txt` obsahuje všetky docs stránky.
- Pagefind index vytvorený; Cmd+K nájde napr. „exit code“, „vault“, „rename“.
- Playwright smoke: home, pricing, security, jedna docs stránka sa načítajú bez chýb v konzole; efekt beží (canvas existuje) a pri emulovanom `prefers-reduced-motion` nebeží animácia.
- Lighthouse (mobil) na home: Performance ≥ 90, Accessibility ≥ 95.
- Žiadny secret na snímkach (sentinel), žiadne `StrictHostKeyChecking=no` v obsahu (grep).
- `pnpm test`, `pnpm typecheck`, `pnpm build` jadra bezo zmeny.

## Nechávam na builderovi
- Presné texty (copywriting) v duchu README – vecné, bez superlatívov.
- Presný layout sekcií, ikony (inline SVG, napr. Lucide – ISC), animácie mimo hero.
- Ako presne prepojiť „Search docs“ z úvodnej stránky.
- Formát obrázkov (PNG vs WebP) a ich počet.

## Otvorené (vývojár)
- E-mail pre Enterprise kontakt (dovtedy GitHub issue odkaz).
- Vlastná doména (dovtedy `envguardhq.github.io/envguard`).

## Dodatok: tmavá téma (29. 11. 2026, schválené – prístup A)

**Zámer:** celý web (úvod, cenník, Security, 404 aj docs) má svetlú aj tmavú tému s jedným prepínačom.

**Prístupy:** A · jeden prepínač Auto/Light/Dark zdieľaný so Starlightom (zvolené) · B · len `prefers-color-scheme` bez prepínača (nejednotné s docs, ktoré prepínač majú) · C · web natrvalo tmavý (berie svetlé docs).

**Rozhodnuté:**
- Stav témy = Starlightov kľúč `localStorage['starlight-theme']` (`'light' | 'dark' | ''` = auto) a atribút `data-theme` na `<html>`; marketingové stránky ho nastavia inline skriptom v `<head>` pred vykreslením (bez bliknutia), rovnako ako Starlight. Predvolené Auto podľa systému.
- Prepínač Auto/Light/Dark aj v hlavičke marketingových stránok (bez natívneho `<select>`; prístupný z klávesnice, `aria-label`), voľba platí naprieč webom.
- Napevno zapísané farby na marketingových stránkach a v komponentoch nahradiť sémantickými premennými v `tokens.css` (`--eg-bg`, `--eg-bg-alt`, `--eg-card`, `--eg-line`, `--eg-fg`, `--eg-fg-muted`, `--eg-link`, …) so sadou pre `[data-theme='dark']`.
- Tmavá paleta: pozadie `#0B1220`, striedavé pásy `#0F1729`, karty `#131C2E` / okraj `#1F2A3F`, text `#E6EAF2` / tlmený `#98A2B3`, odkazy a akcent `#818CF8`; diff farby svetlejšie odtiene (`+ #4ADE80`, `~ #FBBF24`, `→ #A5B4FC`, `− #F87171`, `● #C4B5FD`) – zhodné s hero mriežkou.
- Terminály a ukážky kódu ostávajú tmavé v oboch témach (Expressive Code na marketingových stránkach nesmie prejsť na svetlú tému). Hero ostáva tmavý; v tmavej téme ho od obsahu oddelí jemný prechod/čiara.
- Snímky aplikácie (svetlé) dostanú v tmavej téme tenký rám a jemne znížený jas; nové tmavé snímky nie (aplikácia tmavú tému nemá).
- Docs: Starlight téma zladená s paletou (akcent, pozadia) v oboch režimoch.

**Overenie:** smoke test – prepnutie na Dark na úvode → `data-theme="dark"` aj na docs stránke a naopak; Auto rešpektuje emulované `prefers-color-scheme`; žiadne bliknutie (atribút nastavený pred prvým vykreslením). Kontrast AA v oboch témach (Lighthouse Accessibility ≥ 95 v oboch). 375 px bez horizontálneho posunu v oboch.

**Non-goals:** tmavá téma v aplikácii (`packages/web`), tmavé snímky.
