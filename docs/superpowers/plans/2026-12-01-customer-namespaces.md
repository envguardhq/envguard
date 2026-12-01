# Menný priestor zákazníka (`acme/project-one`) – plán implementácie

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Projekt má plné meno `<zákazník>/<projekt>` (alebo holé `<projekt>` bez zákazníka); dvaja zákazníci môžu mať projekt s rovnakým slugom; CLI, API aj web pracujú s plným menom, staré holé mená fungujú s varovaním.

**Architecture:** Plné meno sa neukladá – počíta sa zo `customers.slug` + `projects.slug`. Unikátnosť slugu sa presunie z (organizácia, slug) na (organizácia, zákazník, slug). Vyhľadanie projektu z mena je na jednom mieste (`resolveProject` v `packages/server/src/admin.ts`), ktoré volá `ctx.project` aj ostatné cesty; server v každej odpovedi projektu vráti kanonické meno v hlavičke `EnvGuard-Project` a CLI pri rozdiele varuje na stderr.

**Tech Stack:** TypeScript strict, Hono, Drizzle + drizzle-kit (PostgreSQL, testy nad PGlite), Vitest, React (web), pnpm workspaces.

**Spec:** `docs/superpowers/specs/2026-12-01-customer-namespaces-design.md`

## Global Constraints
- Zápis plného mena: `<customer-slug>/<project-slug>`, oddeľovač `/`, bez predpony. Slug zákazníka aj projektu: `^[a-z0-9][a-z0-9._-]{0,99}$`.
- Projekt bez zákazníka: plné meno = holý slug.
- Formát manifestu, `env.schema.yaml` a `schema/envguard-schema-v1.json` sa nemenia.
- `POST /api/v1/projects` ostáva so vstupom `slug` (krátky) + `customer`; v odpovedi pribudne `ref`.
- V URL je plné meno jeden segment kódovaný `encodeURIComponent` (`acme%2Fproject-one`); dva segmenty sa nepodporujú.
- Hlavička odpovede: `EnvGuard-Project: <kanonické meno>`.
- Kódy chýb: `409 project_ambiguous` („Project <slug> exists for several clients; use <client>/<slug>“ – nikdy nevymenuje zákazníkov), `409 project_name_taken_by_alias` („<slug> is used by client projects; pick another name or a client“), `409 project_exists` pri kolízii v cieľovom zákazníkovi.
- Varovanie CLI (raz na beh, len stderr): `warning: project <sent> is now <canonical> – set project = <canonical> in .envguardrc`.
- Export auditu do SIEM nemení formát (`project` = krátky slug, `customer` zvlášť).
- Kód, identifikátory, commity, CLI výstup a chyby po anglicky; web SK + EN (`sk.json`, `en.json`).
- Commity s predponou ako v repe (`core:`, `server:`, `ee:`, `cli:`, `web:`, `test:`, `docs:`, `docs, site:`), bez akejkoľvek AI atribúcie.
- Nič v `packages/` neimportuje `ee/`.

## Review Focus
1. Staré `project = shop` v CI s **osobným tokenom**, keď vznikne druhý `globex/shop` → musí prísť zrozumiteľná chyba `project_ambiguous`, nikdy cudzí projekt (test v Task 3).
2. Reverzné proxy, ktoré `%2F` dekóduje, vráti pre `acme/x` 404 bez JSON → CLI by hlásilo „manifest nenájdený“ (exit 7) bez vysvetlenia; má pridať radu o `AllowEncodedSlashes` (test v Task 6).
3. Starý odkaz alebo pamäť webu (`?project=shop`, localStorage `envguard.project = shop`) po zavedení menného priestoru → web má otvoriť `acme/shop`, ak je holý slug jednoznačný (test v Task 7).
4. Zle zapísané meno (`acme//x`, `/x`, `acme/`, `Acme/X`, `a/b/c`) → rovnaká 403/404 ako neznámy projekt, nikdy 500 (testy v Task 1 a Task 3).
5. Deploy token v CI s holým menom, keď je slug nejednoznačný → token viazaný na projekt s týmto slugom musí fungovať ďalej (test v Task 3).

---

### Task 1: core – formátovanie a rozbor plného mena

**Files:**
- Create: `packages/core/src/projectRef.ts`
- Modify: `packages/core/src/index.ts` (export)
- Test: `packages/core/test/projectRef.test.ts`

**Interfaces:**
- Produces: `formatProjectRef(customer: string | null, slug: string): string`; `parseProjectRef(ref: string): { customer: string | null; slug: string } | null` (null = nie je platné meno). Konštanta `PROJECT_SLUG = /^[a-z0-9][a-z0-9._-]{0,99}$/`.

- [ ] **Step 1: Failing test**
```ts
expect(formatProjectRef('acme', 'x')).toBe('acme/x');
expect(formatProjectRef(null, 'x')).toBe('x');
expect(parseProjectRef('acme/project-one')).toEqual({ customer: 'acme', slug: 'project-one' });
expect(parseProjectRef('shop')).toEqual({ customer: null, slug: 'shop' });
for (const bad of ['', 'acme//x', '/x', 'acme/', 'Acme/X', 'a/b/c', 'acme x']) expect(parseProjectRef(bad)).toBeNull();
```
- [ ] **Step 2:** `pnpm vitest run packages/core/test/projectRef.test.ts` → FAIL (modul neexistuje).
- [ ] **Step 3:** Implementácia v `projectRef.ts`; oba diely kontroluje `PROJECT_SLUG`. Export z `index.ts`.
- [ ] **Step 4:** Test → PASS; `pnpm typecheck`.
- [ ] **Step 5:** `git commit -m "core: formatProjectRef / parseProjectRef – the client/project name"`

### Task 2: server – unikátnosť slugu v rámci zákazníka (migrácia 0019)

**Files:**
- Modify: `packages/server/src/db/schema.ts` (tabuľka `projects`, index `projects_org_slug`)
- Create: `packages/server/migrations/0019_*.sql` + `meta/` (drizzle-kit)
- Test: `packages/server/test/namespaces.test.ts` (nový súbor, pokračuje v Task 3–5)

**Interfaces:**
- Produces: unikátny index `projects_org_customer_slug` na (`organization_id`, `coalesce(customer_id, '00000000-0000-0000-0000-000000000000'::uuid)`, `slug`); `projects_org_slug` zanikne.

- [ ] **Step 1: Failing test** (`describe('unique slug per client')`, svet podľa `customers.test.ts`: organizácia, zákazníci `acme`, `globex`): projekt `x` pod `acme` aj pod `globex` sa vloží; druhý `x` pod `acme` → unique violation; dva `x` bez zákazníka → unique violation.
- [ ] **Step 2:** Test → FAIL (druhý `x` pod `globex` narazí na `projects_org_slug`).
- [ ] **Step 3:** Zmena indexu v `schema.ts`; `pnpm --filter @envguardhq/server db:generate`; vygenerované SQL skontrolovať – v jednej migrácii najprv `CREATE UNIQUE INDEX projects_org_customer_slug`, potom `DROP INDEX projects_org_slug`.
- [ ] **Step 4:** `pnpm vitest run packages/server/test/namespaces.test.ts packages/server/test/migrate.test.ts` → PASS.
- [ ] **Step 5:** `git commit -m "server: a project slug is unique per client (migration 0019)"`

### Task 3: server – vyhľadanie projektu podľa plného mena

**Files:**
- Modify: `packages/server/src/admin.ts` (`findProject` → `resolveProject`, `projectRefSql`, `assertBareNameFree`)
- Modify: `packages/server/src/app.ts:117-137` (`ctx.project`)
- Modify: `packages/web/src/i18n/sk.json`, `en.json` – kľúč `code_project_ambiguous` (`packages/web/test/serverCodes.test.ts` vyžaduje preklad každého kódu servera)
- Test: `packages/server/test/namespaces.test.ts`

**Interfaces:**
- Consumes: `parseProjectRef`, `formatProjectRef` (Task 1).
- Produces:
  - `type FoundProject = { id: string; slug: string; customerId: string | null; ref: string; viaAlias: boolean }`
  - `resolveProject(db: Db, organizationId: string, ref: string, boundProjectId?: string | null): Promise<FoundProject | 'ambiguous' | undefined>`
  - `findProject(db, organizationId, ref): Promise<FoundProject | undefined>` – ponechaný obal (`'ambiguous'` → `undefined`) pre ostatných volajúcich.
  - `projectRefSql` – `sql<string>` výraz `coalesce(customers.slug || '/', '') || projects.slug` (vyžaduje `leftJoin(customers …)`).
  - `assertBareNameFree(db, organizationId, slug): Promise<void>` – hodí `fail(409, …, { code: 'project_name_taken_by_alias' })`, ak existuje projekt so zákazníkom a týmto slugom.
  - Hlavička `EnvGuard-Project` na každej odpovedi, ktorá prešla `ctx.project`.

Poradie vyhľadania (spec, „Vyhľadanie projektu“): `a/b` → zákazník `a` a jeho projekt `b`; holé `b` → projekt `b` bez zákazníka; inak alias – projekt viazaný na token (`boundProjectId`) so slugom `b`, inak práve jeden projekt so slugom `b` u niektorého zákazníka; viac → `'ambiguous'`. Neplatné meno (`parseProjectRef` = null) → `undefined`.

- [ ] **Step 1: Failing testy** (svet: `acme/shop`, `globex/web`, `blog` bez zákazníka; PAT so `manifest:read`; deploy token na `acme/shop`):
  - `GET /api/v1/projects/acme%2Fshop/manifests` → 200, hlavička `envguard-project: acme/shop`.
  - `GET …/shop/manifests` (holé, alias) → 200, hlavička `acme/shop`.
  - `GET …/blog/manifests` → 200, hlavička `blog`.
  - Pridaj `globex/shop`: PAT s holým `shop` → 409 `project_ambiguous`, telo neobsahuje `acme` ani `globex`; deploy token na `acme/shop` s holým `shop` → 200.
  - Používateľ bez globálneho práva (rola `none`, Enterprise) s holým nejednoznačným `shop` → rovnaká 403 ako pre `nope`.
  - `acme%2F%2Fx`, `%2Fx`, `acme%2F`, `Acme%2FShop`, `a%2Fb%2Fc` → rovnaký status a kód ako `nope` (nie 500).
  - Deploy token na `acme/shop` a `globex%2Fweb` → 403 `token_wrong_project`.
- [ ] **Step 2:** Testy → FAIL.
- [ ] **Step 3:** `resolveProject`, `findProject`, `projectRefSql`, `assertBareNameFree` v `admin.ts`. `ctx.project`: volá `resolveProject(db, org, param, principal.projectId)`; `'ambiguous'` → 409 `project_ambiguous` len ak `global`, inak `refuse()`; po úspechu `c.header('EnvGuard-Project', p.ref)`.
- [ ] **Step 4:** `pnpm vitest run packages/server/test` → PASS (aj existujúce testy).
- [ ] **Step 5:** `git commit -m "server: projects are found by client/project; a bare name still works while unambiguous"`

### Task 4: server – plné meno vo výstupoch, zakladanie a presun

**Files:**
- Modify: `packages/server/src/routes/manage.ts` (`projectRows` ~136-146, POST ~180, move-preview ~205, PATCH ~214, whoami ~126, tokens ~365, audit štítky ~81)
- Modify: `packages/server/src/routes/vault.ts:76-90`
- Modify: `packages/server/src/access.ts:63-83` (granty: `project` = plné meno)
- Modify: `ee/server/src/approvals.ts:285`, `ee/server/src/grants.ts:141` (vstup cez `findProject`)
- Modify: `packages/web/src/i18n/sk.json`, `en.json` – kľúč `code_project_name_taken_by_alias`
- Test: `packages/server/test/namespaces.test.ts`, existujúce `customers.test.ts`, `packages/web/test/serverCodes.test.ts`

**Interfaces:**
- Consumes: `resolveProject`, `findProject`, `projectRefSql`, `assertBareNameFree` (Task 3).
- Produces (API): `GET /api/v1/projects` a POST odpoveď – položka má navyše `ref`; `GET /api/v1/vault` – `projects[].ref`; `project` = plné meno v: `/api/v1/whoami`, `/api/v1/tokens`, `/api/v1/auth/me` granty, granty panel, approvals, audit štítky; `GET …/move-preview` vracia navyše `newRef: string`. Export SIEM (`ee/server/src/audit-export.ts`) bez zmeny.

- [ ] **Step 1: Failing testy:**
  - `GET /api/v1/projects` → `{ slug: 'shop', ref: 'acme/shop' }`, `{ slug: 'blog', ref: 'blog' }`.
  - `POST /api/v1/projects { slug: 'shop', customer: 'globex' }` → 201, `ref: 'globex/shop'`; `{ slug: 'shop' }` bez zákazníka → 409 `project_name_taken_by_alias`.
  - `GET /api/v1/projects/acme%2Fshop/move-preview?customer=globex` → `newRef: 'globex/shop'`; keď `globex/shop` existuje → 409 `project_exists`; `PATCH … { customer: 'globex' }` v tom prípade → 409 `project_exists`; `PATCH blog { customer: null }` bez zmeny ok; presun `acme/shop` na bez zákazníka, keď existuje `globex/shop` → 409 `project_name_taken_by_alias`.
  - `whoami` deploy tokenu na `acme/shop` → `project: 'acme/shop'`.
  - Grant na projekt v `/api/v1/auth/me` → `project: 'acme/shop'`.
- [ ] **Step 2:** Testy → FAIL.
- [ ] **Step 3:** Implementácia: `projectRows` hľadá podľa `id` z `findProject`; výbery slugu vo výstupoch nahradiť `projectRefSql` (s `leftJoin` na `customers`); POST/PATCH volajú `assertBareNameFree` pri projekte bez zákazníka a kolíziu indexu mapujú na 409 `project_exists`.
- [ ] **Step 4:** `pnpm vitest run packages/server/test ee` → PASS; `pnpm typecheck`.
- [ ] **Step 5:** `git commit -m "server, ee: the client/project name in project lists, tokens, grants, approvals and the move preview"`

### Task 5: server CLI – `create-project` a `create-token` s plným menom

**Files:**
- Modify: `packages/server/src/main.ts:102-115` (`create-project`), `~277` (`create-token --project`), usage riadok `:74`
- Test: `packages/server/test/main.test.ts`

**Interfaces:**
- Consumes: `parseProjectRef`, `findCustomer`, `findProject`, `assertBareNameFree`, `createProject(db, { slug, customerId })`.

- [ ] **Step 1: Failing testy:** `create-project acme/shop` (zákazník `acme` existuje) → projekt so `customer_id`; `create-project nope/shop` → UsageError `Client nope does not exist`; `create-project Acme/Shop` → UsageError (neplatné meno); `create-token --project acme/shop --scopes manifest:read` → token viazaný na ten projekt.
- [ ] **Step 2:** FAIL → **Step 3:** implementácia → **Step 4:** `pnpm vitest run packages/server/test/main.test.ts` PASS.
- [ ] **Step 5:** `git commit -m "server: create-project and create-token take client/project"`

### Task 6: CLI – varovanie pri starom mene a rada pri `%2F`

**Files:**
- Modify: `packages/cli/src/registry.ts` (`Registry` typ, `registryOf` ~68, `call` ~77-105)
- Test: `packages/cli/test/registry.test.ts`

**Interfaces:**
- Produces: `Registry` má voliteľné `warn?: (message: string) => void`; `registryOf(ctx)` ho nastaví na `ctx.io.stderr('warning: …\n')`. `call` porovná hlavičku `envguard-project` s menom z cesty `/api/v1/projects/<encoded>` (dekódovaným); pri rozdiele raz na `Registry` objekt (`Set` mien) zavolá `warn` s textom z Global Constraints.

- [ ] **Step 1: Failing testy** (svet z `registry.test.ts`, projekt presunutý pod zákazníka `acme`):
  - `.envguardrc` `project = shop-backend` → `sync` prebehne, stderr obsahuje presne raz `warning: project shop-backend is now acme/shop-backend – set project = acme/shop-backend in .envguardrc`.
  - `project = acme/shop-backend` → bez varovania.
  - `check --json` so starým menom → stdout je platný JSON bez slova `warning`.
  - `fetch`, ktorý pre cestu s `acme%2F` vráti 404 s HTML telom → chyba obsahuje `AllowEncodedSlashes`.
- [ ] **Step 2:** FAIL → **Step 3:** implementácia; rada pri 404: len ak meno obsahuje `/` a telo nie je JSON s `code`, pripojiť ` (a reverse proxy may decode %2F in the URL – Apache: AllowEncodedSlashes NoDecode)`.
- [ ] **Step 4:** `pnpm vitest run packages/cli/test` → PASS.
- [ ] **Step 5:** `git commit -m "cli: warn once when the registry knows the project under its client/project name"`

### Task 7: web – plné meno ako identifikátor projektu, zoskupený výber

**Files:**
- Modify: `packages/web/src/model.ts` (`chooseProject` ~99, `customerForProject` ~199, nové `projectOptions`)
- Modify: `packages/web/src/team/useProject.ts`, `team/api.ts` (typy), `team/TeamDiff.tsx`, `TeamInspector.tsx`, `TeamSchema.tsx`, `Vault.tsx`, `Tokens.tsx`, `Overview.tsx`, `Users.tsx`, `TeamApp.tsx`, `Sso.tsx`, `System.tsx`, `Login.tsx` – všade, kde `p.slug` identifikuje projekt, použiť `p.ref`
- Test: `packages/web/test/model.test.ts`, `customerFilter.test.ts`

**Interfaces:**
- Consumes: API polia `ref` (Task 4).
- Produces: `chooseProject(projects: { ref: string; hasData: boolean }[], wanted: (string | null | undefined)[]): string | null` – zhoda na `ref`, inak na holý slug, ak je jednoznačný (`ref` končí `/<wanted>` alebo sa rovná); `projectOptions(projects: { ref: string; customer: string | { slug: string; name: string } | null }[], grouped: boolean, noCustomer: string): Option[]` – pri `grouped` má každá položka `group` = meno zákazníka (alebo slug, alebo `noCustomer`).

- [ ] **Step 1: Failing testy:** `chooseProject([{ref:'acme/shop'},{ref:'blog'}], ['shop'])` → `'acme/shop'`; pri `acme/shop` + `globex/shop` a `['shop']` → prvý s dátami (nie hádanie); `projectOptions(..., true, 'Bez zákazníka')` → skupiny `ACME`, `Bez zákazníka`; `grouped = false` → bez `group`.
- [ ] **Step 2:** FAIL → **Step 3:** implementácia; stránky dávajú `Select` `options={projectOptions(visible, customer === ALL_CUSTOMERS, t('noCustomer'))}`.
- [ ] **Step 4:** `pnpm vitest run packages/web/test && pnpm typecheck` → PASS.
- [ ] **Step 5:** `git commit -m "web: projects are picked by client/project, grouped by client under All"`

### Task 8: web – nový projekt, presun a zápis do vaultu

**Files:**
- Modify: `packages/web/src/team/Overview.tsx` (formulár ~279-308, presun ~330-360, karty projektov)
- Modify: `packages/web/src/team/Vault.tsx` (`AddValue` ~359-410, hlavička ~115/134)
- Modify: `packages/web/src/i18n/sk.json`, `en.json`
- Test: `packages/web/test/i18n.test.ts` (parita kľúčov)

**Interfaces:**
- Consumes: `newRef` z move-preview (Task 4), `formatProjectRef` (Task 1).
- Produces (i18n kľúče, SK / EN):
  - `vaultAddTo`: „Nová hodnota · {project} · {env}“ / „New value · {project} · {env}“
  - `vaultNewVersionIn`: „Nová verzia {path} · {project} · {env}“ / „New version of {path} · {project} · {env}“
  - `vaultSavesTo`: „Uloží sa do projektu {project}, prostredie {env}.“ / „Saved to project {project}, environment {env}.“
  - `moveNewName`: „Projekt sa bude volať {ref}. Upravte project v .envguardrc a v CI – staré meno {old} prestane fungovať.“ / „The project will be called {ref}. Update project in .envguardrc and CI – the old name {old} stops working.“
  - `navOrgGroup` (Task 9): „Celá organizácia“ / „Whole organization“

- [ ] **Step 1: Failing test:** v `i18n.test.ts` očakávať nové kľúče v oboch slovníkoch.
- [ ] **Step 2:** FAIL → **Step 3:** implementácia podľa náčrtu `internal/design/static/sk/Namespaces.html`: predpona `<customer>/` pred poľom slugu (len keď je zvolený zákazník), nadpis a riadok cieľa v `AddValue` (riadok `vaultSavesTo` nad tlačidlami), text `moveNewName` v potvrdení presunu, karty a hlavičky s plným menom.
- [ ] **Step 4:** `pnpm vitest run packages/web/test && pnpm typecheck && pnpm --filter @envguardhq/web build` → PASS.
- [ ] **Step 5:** `git commit -m "web: the new-project form shows the client prefix, the move and vault forms name the target"`

### Task 9: web – menu v dvoch skupinách

**Files:**
- Modify: `packages/web/src/team/navRoutes.ts` (príznak `byClient` pri `overview, schema, diff, inspector, vault, approvals, audit, tokens`; export `BY_CLIENT`)
- Modify: `packages/web/src/team/TeamApp.tsx:56` (nahradiť `BY_CUSTOMER` za `BY_CLIENT`; `top` zobraziť vždy, keď je `customerPicker`, nielen na filtrovaných stránkach), `packages/web/src/Layout.tsx` (`NavItem.byClient?: boolean`; ak je `top` a niektoré položky majú `byClient` → rámček s `top` + týmito položkami, pod ním nadpis `navOrgGroup` + ostatné; inak jeden zoznam ako dnes)
- Test: `packages/web/test/navRoutes.test.ts`

- [ ] **Step 1: Failing test:** `BY_CLIENT` obsahuje presne 8 ciest vyššie; `users`, `send`, `system` nie.
- [ ] **Step 2:** FAIL → **Step 3:** implementácia podľa náčrtu (rámček `border border-[#243049] rounded-xl bg-[#0F1729]`, nadpis skupiny ako dnešný nadpis „Zákazník“).
- [ ] **Step 4:** `pnpm vitest run packages/web/test && pnpm typecheck` → PASS.
- [ ] **Step 5:** `git commit -m "web: the menu groups the pages the client filters; Users, Send and System sit under Whole organization"`

### Task 10: team e2e

**Files:**
- Modify: `scripts/team-e2e.mjs`

- [ ] **Step 1:** Rozšíriť e2e: založ zákazníka `globex` a projekt so slugom, ktorý už má `acme` (formulár ukazuje predponu `globex/`); Vault so zvoleným `acme/…` – nadpis formulára novej hodnoty obsahuje plné meno a `prod`; v menu je nadpis „Celá organizácia“ a pod ním Používatelia.
- [ ] **Step 2:** `pnpm team:e2e` → PASS.
- [ ] **Step 3:** `git commit -m "test: team e2e covers client/project names"`

### Task 11: dokumentácia a site (na koniec, po zelenom behu všetkého)

**Files:**
- Modify: `docs/ANALYSIS.md` (sekcia Zákazníci ~501-507: plné meno, unikátnosť, alias, pravidlo proti tichej zámene, hlavička; manifest `project` = plné meno; nasadenie: `%2F` cez proxy; riadok do Prijatých rozhodnutí 1. 12. 2026)
- Modify: `docs/GETTING_STARTED.md`, `README.md` (príklad `project = acme/project-one`; riadok edícií „Clients: group projects per customer“ → doplniť `client/project` mená)
- Modify: `site/src/data/editions.ts:14`, stránky v `site/src/content/docs/` s `.envguardrc` alebo nasadením servera (nájsť `grep -rn "project =\|proxy" site/src/content`)
- Modify: `docs/superpowers/specs/2026-12-01-customer-namespaces-design.md` – stav „implementované“
- Internal repo (`internal/`, vlastný commit a push len na pokyn): `DESIGN.md` (menu v dvoch skupinách, predpona v slugu, nadpis formulára vaultu), `design/static/sk/Namespaces.html` + EN kópia, `ROADMAP.md`
- Test: `pnpm site:test`, `pnpm test`

- [ ] **Step 1:** Úpravy dokumentov podľa zoznamu.
- [ ] **Step 2:** `pnpm test && pnpm typecheck && pnpm site:test` → PASS.
- [ ] **Step 3:** `git commit -m "docs, site: client/project names, reverse proxies and %2F"`; v `internal/`: `git commit -m "design: client/project names, menu groups"`.
