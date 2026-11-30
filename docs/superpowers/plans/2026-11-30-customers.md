# Zákazníci – plán implementácie

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Zákazník ako skupina projektov v jednej organizácii, globálna rola `none`, granty na zákazníka (ručné aj zo SSO skupín) a výber zákazníka v menu webu.

**Architecture:** Nová tabuľka `customers` + `projects.customer_id`. `role_grants` dostane `customer_id`, `source`, `provider_id`; `loadGrants` rozvinie grant na zákazníka na jeho projekty, takže `ctx.project` a `grantAllows` sa nemenia. Zoznamy (projekty, zákazníci, vault, schválenia) filtrujú podľa viditeľnosti. SSO prihlásenie synchronizuje granty z pravidiel `{ group, role, customer? }`. Web drží vybraného zákazníka v `useCustomer` a `useProject` podľa neho filtruje.

**Tech Stack:** TypeScript strict, Hono, Drizzle + drizzle-kit (PostgreSQL, testy na PGlite), Vitest, React (packages/web), Astro/Starlight (site).

**Spec:** `docs/superpowers/specs/2026-11-30-customers-design.md`

## Global Constraints
- Kód, identifikátory, commity, chybové hlásenia: angličtina; web SK + EN (`packages/web/src/i18n/sk.json`, `en.json`); `docs/` po slovensky.
- DB: UUIDv7, `organization_id` prvý stĺpec každého indexu, `text` + `CHECK` (žiadne PG enumy), migrácie len dopredu; CHECK na partíciovanej `audit_events` s nekvalifikovanými menami stĺpcov (QA-18, vzor `migrations/0017_license_audit.sql`).
- Nič v `packages/` neimportuje `ee/` (test hranice).
- Web: žiadne natívne `<select>`/`<datalist>` – `Select` z `packages/web/src/Select.tsx` (`creatable` pre novú hodnotu).
- Používateľ s rolou `none` nesmie v žiadnej odpovedi ani chybe vidieť slug/názov projektu alebo zákazníka bez grantu; cudzí aj neexistujúci projekt → rovnaká 403.
- Community / bez licencie: granty sa ignorujú → `none` nevidí nič; rolu `none` nastaviť → 400 `role_requires_enterprise`.
- Názov v UI: „Zákazník“ / EN „Client“, nikdy „Organizácia“.
- Commity bez akýchkoľvek AI/Co-Authored-By riadkov.
- Príkazy: `pnpm test`, `pnpm typecheck`, `pnpm build` (z koreňa).

## Review Focus
1. Projekt presunutý medzi zákazníkmi: ľudia so starým grantom stratia prístup a ich deploy tokeny nad rámec sa zrušia (Task 3, test `moving a project revokes deploy tokens of lost access`).
2. Používateľ s `none` a jediným grantom na prostredie (`env: prod`) zákazníka – vidí projekt v zozname, ale nie iné prostredia (Task 2, test `customer grant for one env`).
3. Zmazaný zákazník, na ktorého ukazuje SSO pravidlo – prihlásenie nespadne, pravidlo sa ignoruje (Task 5, test `rule for a deleted customer is ignored`).
4. Starý odkaz `?project=` na projekt iného zákazníka – web prepne výber zákazníka, nie prázdna stránka (Task 6, test v `customerFilter.test.ts`).
5. Dva rovnaké granty (ručný aj SSO) na ten istý rozsah – zmazanie ručného nechá SSO grant platný a naopak (Task 4, test `manual and sso grant on one scope`).

---

### Task 1: Schéma a migrácia 0018

**Files:**
- Modify: `packages/server/src/db/schema.ts` (`ROLES`, `AUDIT_ACTIONS`, `projects`, `roleGrants`, `auditEvents`, nová `customers`)
- Create: `packages/server/migrations/0018_customers.sql` (+ `meta/` cez `pnpm --filter @envguardhq/server db:generate`, potom ručne doplniť CHECKy podľa 0017)
- Modify: `packages/server/src/auth.ts` (`ROLE_PERMISSIONS.none = []`)
- Test: `packages/server/test/migrate.test.ts`

**Interfaces:**
- Produces: `customers` tabuľka (`organizationId`, `id`, `slug`, `name`, `createdAt`; PK (`organization_id`,`id`), unique `customers_org_slug`); `projects.customerId: uuid | null` (FK na customers, index `projects_org_customer`); `roleGrants.projectId` nullable, `roleGrants.customerId: uuid | null`, `roleGrants.source: 'manual' | 'sso'` (default `'manual'`), `roleGrants.providerId: uuid | null`; CHECK `role_grants_target` = `(project_id is null) <> (customer_id is null)`, CHECK `role_grants_source` = `source in ('manual','sso') and (source = 'sso') = (provider_id is not null)`; unique `role_grants_scope` nahradiť (`organization_id`, `user_id`, `source`, `coalesce(provider_id, '00000000-0000-0000-0000-000000000000')`, `coalesce(project_id, customer_id)`, `coalesce(env, '')`); `ROLES = ['admin','maintainer','operator','viewer','none']`; `auditEvents.customerId: uuid | null`; `AUDIT_ACTIONS` + `'customer.create','customer.update','customer.delete','project.update'`; `export const GRANT_SOURCES = ['manual','sso'] as const`.

- [ ] **Step 1: Failing test** v `migrate.test.ts`: `it('0018 keeps existing grants manual and valid; enforces one target')` – na DB migrovanej po 0017 vlož grant (projekt), migruj na koniec, over `source = 'manual'`, `provider_id is null`; insert s `project_id` aj `customer_id` → chyba s `role_grants_target`; `users.role = 'none'` sa dá vložiť; `audit_events` s `action = 'customer.create'` sa dá vložiť.
- [ ] **Step 2:** `pnpm vitest run packages/server/test/migrate.test.ts` → FAIL.
- [ ] **Step 3:** Upraviť `schema.ts`, vygenerovať migráciu, doplniť CHECK `audit_events_action` (drop + add, celý zoznam) a `users_role`.
- [ ] **Step 4:** `pnpm vitest run packages/server/test/migrate.test.ts packages/server/test/audit-partitions.test.ts` → PASS; `pnpm typecheck` → bez chýb.
- [ ] **Step 5: Commit** `server: customers table, customer and SSO-sourced role grants, role none; migration 0018`

### Task 2: Vyhodnotenie grantov na zákazníka (`access.ts`)

**Files:**
- Modify: `packages/server/src/access.ts`
- Test: `packages/server/test/customers.test.ts` (nový; vzor `world()` z `ee/server/test/grants.test.ts`, extension s `edition: enterprise`, granty vkladať priamo cez `db.insert(roleGrants)`)

**Interfaces:**
- Consumes: Task 1.
- Produces:
  - `interface Grant { id: string; projectId: string; env: string | null; role: GrantRole; customerId: string | null; source: 'manual' | 'sso' }` – grant na zákazníka je rozvinutý do jedného `Grant` na každý projekt zákazníka (`customerId` nastavené).
  - `loadGrants(db, organizationId, userId, projectId?)` – rovnaký podpis, vracia aj rozvinuté granty na zákazníka.
  - `grantRows(db, organizationId, userId): Promise<{ id; project: string | null; customer: string | null; env; role; source }[]>` – nerozvinuté, pre panel grantov (nahrádza `grantsWithSlugs` v `ee/server/src/grants.ts`).
  - `grantsWithSlugs` – rozvinuté (`{ id, project, customer, env, role }`), pre `/api/v1/auth/me`; web `canIn` ostáva nezmenený.
  - `visibleProjectIds(db, principal, enterprise: boolean): Promise<Set<string> | 'all'>` – `'all'` pri globálnom `manifest:read`; inak projekty z `loadGrants` (prázdne v Community).

- [ ] **Step 1: Failing testy** v `customers.test.ts`:
  - `customer grant gives access to every project of the customer, also one added later` – `none` + grant `viewer` na ACME: `GET /api/v1/projects/shop/manifests` 200; po `UPDATE projects SET customer_id` pre `blog` → 200 aj pre `blog`.
  - `foreign project and missing project answer the same 403` – `none` bez grantu na `beta-app`: status aj `code` zhodné s `nope`.
  - `customer grant for one env` – grant `operator` na ACME s `env: 'prod'`: `GET /api/v1/projects/shop/envs/prod/snapshots/latest` povolené, `.../staging/...` 403.
  - `community ignores customer grants and role none sees nothing` – extension `community`: `none` → 403 na `shop`.
- [ ] **Step 2:** `pnpm vitest run packages/server/test/customers.test.ts` → FAIL.
- [ ] **Step 3:** `loadGrants`: union priamych grantov a grantov na zákazníka (join `projects.customer_id = role_grants.customer_id`, voliteľne filtrovaný na `projectId`).
- [ ] **Step 4:** → PASS; `pnpm vitest run ee/server/test/grants.test.ts` → PASS (bez regresie).
- [ ] **Step 5: Commit** `server: role grants for a customer apply to all of its projects`

### Task 3: Zákazníci v jadre – API, projekty, viditeľnosť zoznamov

**Files:**
- Create: `packages/server/src/routes/customers.ts` (registrovať v `app.ts` vedľa `manageRoutes`)
- Modify: `packages/server/src/routes/manage.ts` (`GET/POST /api/v1/projects`, nový `PATCH /api/v1/projects/:p`, `GET /api/v1/audit` + `?customer=`), `packages/server/src/routes/vault.ts:66-83`, `packages/server/src/admin.ts` (`createProject` prijme `customerId?`), `packages/server/src/edition.ts` (`ServerExtension.projectAccessChanged`), `packages/server/src/lib.ts` (exporty), `packages/server/src/app.ts` (`ctx.projectAccessChanged`)
- Test: `packages/server/test/customers.test.ts`

**Interfaces:**
- Consumes: Task 2 (`visibleProjectIds`, `loadGrants`).
- Produces:
  - `GET /api/v1/customers` → `{ customers: { slug, name, projects: number }[] }` (len viditeľní: s grantom alebo s viditeľným projektom; `'all'` → všetci).
  - `POST /api/v1/customers { slug, name? }` → 201 `{ slug, name }`; 409 `customer_exists`; 400 `slug_invalid` (rovnaký `SLUG` ako projekt). Práva: globálne `project:create`. Audit `customer.create` s `customerId`.
  - `PATCH /api/v1/customers/:slug { name }` → 200; audit `customer.update`.
  - `DELETE /api/v1/customers/:slug` → 200; 409 `customer_not_empty` ak má projekty; zmaže granty na neho (audit `grant.remove` za každý); audit `customer.delete`.
  - `GET /api/v1/projects` → každý projekt má `customer: { slug, name } | null`; bez globálneho `manifest:read` (Enterprise) len viditeľné projekty; v Community bez práva 403 ako dnes.
  - `POST /api/v1/projects { slug, name?, customer? }` – `customer` = slug existujúceho zákazníka (404 `customer_not_found`).
  - `PATCH /api/v1/projects/:p { customer: string | null, name? }` – globálne `project:create`; audit `project.update` s `key = 'customer'`, `fromVersion`/`toVersion` = staré/nové `customer_id` (nie slug); potom `await ctx.projectAccessChanged(c, organizationId, projectId)`.
  - `ServerExtension.projectAccessChanged?(ctx: AppCtx, c: Ctx, organizationId: string, projectId: string): Promise<void>` a `AppCtx.projectAccessChanged(c, organizationId, projectId)` (no-op bez rozšírenia).
  - `GET /api/v1/vault` → `projects` len viditeľné; každý s `customer: string | null` (slug).
  - `GET /api/v1/audit?customer=<slug>` – len udalosti projektov zákazníka (aj `customer_id` udalosti toho zákazníka).
  - `GET /api/v1/approvals?customer=<slug>` (v `ee/server/src/approvals.ts`) – filter na projekty zákazníka.

- [ ] **Step 1: Failing testy** v `customers.test.ts`:
  - `maintainer creates, renames and deletes a customer; non-empty delete is 409; all audited`.
  - `project gets and changes its customer; audit stores ids, not slugs` – `project.update` riadok nemá `'acme'` ani `'beta'` v žiadnom stĺpci.
  - `role none lists only granted projects and customers` – `JSON.stringify` odpovedí `/projects`, `/customers`, `/vault` neobsahuje `beta-app` ani `Beta s.r.o.`.
  - `viewer (global) sees all projects with their customer`.
  - `moving a project revokes deploy tokens of lost access` – s testovacím rozšírením, ktoré v `projectAccessChanged` zapíše volanie; over, že sa zavolalo s id projektu (samotné rušenie testuje Task 4).
  - `audit and approvals filter by customer`.
- [ ] **Step 2:** → FAIL.
- [ ] **Step 3:** Implementovať podľa Interfaces.
- [ ] **Step 4:** `pnpm vitest run packages/server` → PASS; `pnpm typecheck`.
- [ ] **Step 5: Commit** `server: customers API, project customer, lists show only what the user may see`

### Task 4: Enterprise granty na zákazníka a rola `none`

**Files:**
- Modify: `ee/server/src/grants.ts`, `ee/server/src/extension.ts` (`projectAccessChanged` → `revokeBeyond` pre každého používateľa s grantom na projekt/zákazníka), `packages/server/src/routes/manage.ts:203` (`PATCH /api/v1/users/:id` – `role: 'none'`), `packages/server/src/routes/auth.ts:89-107` (`/auth/me` granty s `customer`), `packages/server/src/routes/manage.ts:303` (`POST /api/v1/tokens` osobný token), `ee/server/src/device.ts:130` (approve)
- Test: `ee/server/test/grants.test.ts`, `ee/server/test/device.test.ts`, `packages/server/test/tokens.test.ts`

**Interfaces:**
- Consumes: Task 2 (`grantRows`, `loadGrants`), Task 3 (`projectAccessChanged`).
- Produces:
  - `PUT /api/v1/users/:id/grants { project? | customer?, env?, role }` – presne jedno z `project`/`customer` (inak 400 `grant_target_invalid`); vždy `source = 'manual'`; odpoveď `{ id, project | customer, env, role, changed, revokedTokens }`; audit `grant.set` s `projectId` alebo `customerId`.
  - `GET /api/v1/users/:id/grants` → `grantRows(...)` (s `source`).
  - `DELETE /api/v1/users/:id/grants/:grant` – zmaže aj `source = 'sso'`; `revokeBeyond` pre projekt alebo všetky projekty zákazníka.
  - `revokeBeyond(c, organizationId, user, projectId)` ostáva; nová `revokeBeyondCustomer(c, organizationId, user, customerId)` = cyklus cez projekty zákazníka. Obe exportované z `grants.ts` (pre Task 5).
  - `PATCH /api/v1/users/:id { role: 'none' }` – v Community 400 `role_requires_enterprise`; existujúce pravidlá (seba, posledný admin) platia.
  - Osobný token aj device approve pre rolu `none` → 403 `cli_role_none` („Your role gives no access from the CLI – use the web“).

- [ ] **Step 1: Failing testy:**
  - `grants.test.ts`: `admin grants a customer; the user sees its projects`, `manual and sso grant on one scope` (vlož SSO grant priamo, zmaž ručný → prístup ostáva), `admin deletes an sso grant and its deploy tokens beyond go`, `moving a project out of the customer revokes deploy tokens of lost access` (cez `PATCH /api/v1/projects/:p`), `role none only in enterprise`.
  - `tokens.test.ts`: `role none cannot create a personal token` → 403 `cli_role_none`.
  - `device.test.ts`: `role none cannot approve a device login` → 403 `cli_role_none`.
- [ ] **Step 2:** → FAIL.
- [ ] **Step 3:** Implementovať.
- [ ] **Step 4:** `pnpm vitest run ee packages/server` → PASS.
- [ ] **Step 5: Commit** `ee: grants for a customer, role none, sso grants removable by an admin`

### Task 5: SSO – skupina → zákazník, synchronizácia, len SSO, SCIM `none`

**Files:**
- Modify: `ee/server/src/sso.ts` (`RoleRule`, `mappedRole` → `mapGroups`, validácia `roleMap`, prihlásenie ~riadky 190–300), `packages/server/src/auth.ts:203` (`ssoEnforced` → `ssoRequired`), volajúci: `packages/server/src/routes/auth.ts:74,269`, `packages/server/src/routes/passkeys.ts:160`, `packages/server/src/main.ts:153`, `packages/server/src/routes/manage.ts:213`; `ee/server/src/scim.ts:158`
- Test: `ee/server/test/sso.test.ts`, `ee/server/test/scim.test.ts`, `packages/server/test/passkeys.test.ts`

**Interfaces:**
- Consumes: Task 4 (`revokeBeyond`, `revokeBeyondCustomer`).
- Produces:
  - `type RoleRule = { group: string; role: GrantRole; customer?: string }` (customer = slug; validácia: existujúci zákazník, inak 400 `customer_not_found`; max 100 pravidiel ostáva).
  - `mapGroups(rules, groups, customers: Map<string, string /* slug → id */>): { role: GrantRole | null; customerGrants: { customerId: string; role: GrantRole }[]; anyMatch: boolean }` – pravidlá s neexistujúcim zákazníkom sa ignorujú; viac pravidiel na toho istého zákazníka → najvyššia rola.
  - Prihlásenie existujúceho ne-admina: globálna rola = `role` ak nie null; inak `'none'` ak `customerGrants.length`; inak bez zmeny. JIT: `role ?? (customerGrants.length ? 'none' : defaultRole)`; nič → `sso_no_access`.
  - Sync v jednej transakcii: zmaž `source='sso' and provider_id = p.id` granty používateľa, ktoré nie sú v `customerGrants`, vlož chýbajúce (audit `grant.set`/`grant.remove`, `key = 'sso:<slug>'`, `customerId`); pri licencii `expired` len mazanie. Po transakcii `revokeBeyondCustomer` pre odobraté/znížené.
  - `ssoRequired(db, organizationId, userId, enterprise): Promise<boolean>` = `ssoEnforced(...)` alebo existuje grant `source='sso'` používateľa; admin vždy false (ako dnes – volajúci kontroluje `role !== 'admin'`).
  - SCIM `POST /Users` vytvára `role: 'none'`.

- [ ] **Step 1: Failing testy** v `sso.test.ts` (fake IdP z `fake-idp.ts`):
  - `only a customer group matches: account is none with an sso grant`.
  - `leaving the group removes the sso grant and revokes deploy tokens beyond it`.
  - `a manual grant survives sso sign-in`.
  - `grants from provider A survive sign-in through provider B`.
  - `a global group still wins; admin is never changed`.
  - `rule for a deleted customer is ignored`.
  - `after licence expiry sync only removes`.
  - `roleMap with an unknown customer is 400 customer_not_found`.
  - `passkeys.test.ts` + `security-auth.test.ts`: `user with an sso grant cannot sign in with password or passkey` → 403 `sso_required`.
  - `scim.test.ts`: `scim creates accounts with role none`.
- [ ] **Step 2:** → FAIL.
- [ ] **Step 3:** Implementovať.
- [ ] **Step 4:** `pnpm vitest run ee packages/server` → PASS.
- [ ] **Step 5: Commit** `ee: SSO groups map to customer grants, synced at every SSO sign-in; SSO-only for holders; SCIM starts as none`

### Task 6: Web – výber zákazníka v menu, Prehľad, projekt

**Files:**
- Create: `packages/web/src/team/useCustomer.ts`, `packages/web/test/customerFilter.test.ts`
- Modify: `packages/web/src/team/useProject.ts` (vracia aj filtrovaný zoznam), `packages/web/src/team/TeamApp.tsx` (`top` → `Select` zákazníka), `packages/web/src/team/Overview.tsx` (zoskupenie, nový projekt so zákazníkom, sekcia správy zákazníkov, zmena zákazníka projektu), `TeamSchema.tsx`, `TeamDiff.tsx`, `TeamInspector.tsx`, `Vault.tsx`, `Tokens.tsx`, `Audit.tsx`, `Approvals.tsx`, `packages/web/src/team/api.ts` / `types.ts` (typ `customer`), `packages/web/src/model.ts` (čisté funkcie), `i18n/sk.json`, `i18n/en.json`
- Test: `packages/web/test/customerFilter.test.ts`, `packages/web/test/i18n.test.ts` (existujúci – kľúče v oboch jazykoch)

**Interfaces:**
- Consumes: Task 3 API (`/api/v1/customers`, `customer` na projektoch a vo vaulte, `?customer=` pre audit/schválenia).
- Produces:
  - `model.ts`: `export const ALL_CUSTOMERS = '*'; export const NO_CUSTOMER = '-';` `filterByCustomer<P extends { customer: string | { slug: string } | null }>(projects: P[], customer: string): P[]`; `customerForProject(projects, projectSlug): string | null` (pre starý odkaz).
  - `useCustomer(): [string /* ALL_CUSTOMERS | NO_CUSTOMER | slug */, (v: string) => void]` – `localStorage` kľúč `envguard.customer`, URL `?customer=`.
  - `useProject(projects, hasData)` → `[project, setProject, visible: P[]]`; ak `?project=` patrí inému zákazníkovi, zavolá `setCustomer(customerForProject(...))`.
  - Výber v menu sa zobrazí, ak `GET /api/v1/customers` vráti ≥ 1 zákazníka a používateľ ich vidí > 1 (alebo má aj projekty bez zákazníka).

- [ ] **Step 1: Failing testy** `customerFilter.test.ts`: `filterByCustomer` pre `ALL_CUSTOMERS`, `NO_CUSTOMER`, slug; `customerForProject` vráti slug zákazníka projektu z URL a `NO_CUSTOMER` pre projekt bez zákazníka.
- [ ] **Step 2:** `pnpm vitest run packages/web` → FAIL.
- [ ] **Step 3:** Implementovať funkcie, hooky a obrazovky. Texty (SK/EN): `customer` „Zákazník“/„Client“, `allCustomers` „Všetci“/„All clients“, `noCustomer` „Bez zákazníka“/„No client“, `customersTitle` „Zákazníci“/„Clients“, `customerNotEmpty` „Zákazník má projekty – najprv ich presuňte.“/„The client still has projects – move them first.“. Overiť v prehliadači (skill `run`): výber v menu, prepnutie filtruje Schému/Vault/Tokeny, starý odkaz `?project=` prepne zákazníka.
- [ ] **Step 4:** `pnpm vitest run packages/web` → PASS; `pnpm typecheck`.
- [ ] **Step 5: Commit** `web: client picker in the menu filters every project page; clients on the overview`

### Task 7: Web – roly, panel grantov, SSO pravidlá, CLI hláška

**Files:**
- Modify: `packages/web/src/team/Users.tsx` (rola `none` „Len pridelené“/„Assigned only“ len v Enterprise; panel grantov – rozsah `Select` so skupinami Zákazníci/Projekty; odznak „zo SSO“/„from SSO“), `packages/web/src/team/Sso.tsx` (stĺpec Zákazník v `roleMap`, `Select`, prázdne = globálna rola; pravidlo so zmazaným zákazníkom označené), `packages/web/src/team/Tokens.tsx` + `Device.tsx` (kód `cli_role_none` → text), `packages/web/src/team/auditDetail.ts` (`customer.*`, `project.update`), `i18n/*.json`, `packages/web/test/auditActions.test.ts`, `serverCodes.test.ts`
- Test: `packages/web/test/auditDetail.test.ts`, `serverCodes.test.ts` (nové kódy `customer_exists`, `customer_not_found`, `customer_not_empty`, `grant_target_invalid`, `role_requires_enterprise`, `cli_role_none` majú preklad)

**Interfaces:**
- Consumes: Task 4 a 5 API.
- Produces: nič pre ďalšie tasky.

- [ ] **Step 1: Failing testy:** `auditDetail.test.ts` – `customer.create` a `project.update` (`key = customer`) majú preložený popis; `serverCodes.test.ts` – nové kódy preložené.
- [ ] **Step 2:** → FAIL.
- [ ] **Step 3:** Implementovať; overiť v prehliadači panel grantov a SSO pravidlo so zákazníkom.
- [ ] **Step 4:** `pnpm test` → PASS; `pnpm typecheck`; `pnpm build`.
- [ ] **Step 5: Commit** `web: role none, client grants and SSO client rules`

### Task 8: Dokumentácia a návrhy obrazoviek

**Files:**
- Modify: `docs/ANALYSIS.md` (Enterprise funkcie → roly: rola `none`, grant na zákazníka, zákazník ako skupina; SSO: pravidlo so zákazníkom, synchronizácia, len SSO pre držiteľov SSO grantu, uzavrieť otázky (3) a (4) v odseku „Na rozhodnutie“; tabuľka Community/Enterprise riadok rolí; SCIM `none`), `README.md` (Editions – riadok rolí „per client, project & environment“), `site/src/data/editions.ts` (`COMPARE` rovnako), `site/src/content/docs/docs/enterprise/index.mdx` + `sso.mdx` + návod Keycloak (skupina `customer-acme` → pravidlo so zákazníkom), `internal/DESIGN.md` + `internal/design/static/sk/Main.html`, `Projects.html`, `Users.html` (výber zákazníka v menu, panel grantov), `internal/ROADMAP.md` (F4 nová položka `[x] Zákazníci …`)
- Test: `site/test/editions.test.ts` (existujúci)

- [ ] **Step 1:** Upraviť dokumenty; fakty len z kódu Taskov 1–7.
- [ ] **Step 2:** `pnpm test` (vrátane `editions.test.ts`) → PASS; `pnpm --filter site build` → bez chýb.
- [ ] **Step 3: Commit** `docs: clients – role none, client grants, SSO group to client` (internal/ commitnúť v jeho vlastnom repe).
