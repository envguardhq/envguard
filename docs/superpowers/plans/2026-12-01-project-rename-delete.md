# Premenovanie a zmazanie projektu – plán implementácie

> Historický plán – konečný stav pozri spec a `docs/ANALYSIS.md` (odchýlky: `deleteImpact` = `{items}` + kľúče po položkách, `auditProjectSlug`, `Menu({ label, items, className })`, doplnené `project_changed` a ochrana pred dvojklikom).

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Admin (globálne `project:create`) vo webe premenuje projekt (zmena slugu) a natrvalo ho zmaže, s náhľadom dopadu, 2FA a potvrdením menom.

**Architecture:** Server rozšíri existujúci `PATCH /api/v1/projects/:p` a `move-preview` o `slug`, pribudne `delete-preview` a `DELETE` (jedna transakcia, audit `project.delete`). Web nahradí tlačidlo *Presunúť…* v karte projektu menu **Spravovať ▾** s panelmi Presunúť / Premenovať / Zmazať.

**Tech Stack:** TypeScript strict, Hono, Drizzle + PostgreSQL (testy PGlite), React, Vitest.

**Spec:** `docs/superpowers/specs/2026-12-01-project-rename-delete-design.md`

## Global Constraints

- Prístup: `ctx.user(c, 'project:create')` (len relácia, globálne právo; grant nestačí); 2FA cez `ctx.requireReauth(c)`.
- Zápis mien projektov len pod `lockProjectNames(tx, organizationId)`.
- Nič v `packages/` neimportuje `ee/`.
- Hodnota secretu sa nikdy neobjaví v náhľade, odpovedi, audite ani chybe – náhľady vracajú len počty a mená projektov.
- Kód, identifikátory, commity, chybové hlásenia: angličtina. Web texty SK + EN (`packages/web/src/i18n/sk.json`, `en.json`). Dokumentácia v `docs/` po slovensky.
- Žiadne natívne `<select>`/`<datalist>` (použi `Select`).
- Migrácie len dopredu; CHECK `audit_events_action` na partíciovanej tabuľke meniť rovnako ako `migrations/0018_customers.sql` (DROP CONSTRAINT + ADD CONSTRAINT s plným zoznamom).
- Commity bez akejkoľvek AI atribúcie.

## Review Focus

1. Projekt nájdený cez alias holého mena (`DELETE /api/v1/projects/shop`, kde `shop` je alias pre `x/shop`) – zmazanie musí odmietnuť `confirm: 'shop'`; prejde len `confirm: 'x/shop'`. → test v Task 2.
2. Premenovanie na rovnaký slug (alebo `slug` chýba) – žiadne 2FA, žiadny audit `slug`. → test v Task 1.
3. Dva súbežné požiadavky na premenovanie na rovnaké nové meno – druhý dostane 409 `project_exists`, nie 500 (unique violation v `.catch`). → test v Task 1.
4. Zmazanie projektu s čakajúcim schválením, zrušenými tokenmi a viacerými verziami hodnôt vo vaulte – nič nezostane, transakcia neskončí FK chybou. → test v Task 2.
5. Po premenovaní ostane v `localStorage` (`envguard.project`) staré meno – výber musí prejsť na nové meno, nie spadnúť na iný projekt. → test v Task 3.

---

### Task 1: Server – premenovanie (slug v PATCH a v náhľade, `oldNameGoesTo`)

**Files:**
- Modify: `packages/server/src/admin.ts` (nová funkcia vedľa `assertBareNameFree`)
- Modify: `packages/server/src/routes/manage.ts:225-279` (`assertMoveFree`, `move-preview`, `PATCH`)
- Test: `packages/server/test/project-manage.test.ts` (nový; `world()` podľa `test/namespaces.test.ts:159-190` – acme/shop, globex/web, blog bez zákazníka, admin s TOTP, `reauth()`)

**Interfaces:**
- Produces: `bareNameHeir(db: Pick<Db, 'select'>, organizationId: string, p: { id: string; slug: string; customerId: string | null }): Promise<string | null>` v `admin.ts` – plné meno jediného *iného* projektu zákazníka so slugom `p.slug`, ak `p.customerId === null`; inak (má zákazníka, žiadny alebo viac takých) `null`.
- Produces: `GET /api/v1/projects/:p/move-preview?customer=&slug=` → `{ gain, lose, tokens, newRef, oldNameGoesTo: string | null }`; `PATCH /api/v1/projects/:p` prijme `slug`.
- Produces: audit `project.update` s `key: 'slug'`, `fromVersion` = starý slug, `toVersion` = nový slug.

- [ ] **Step 1: Napíš padajúce testy** v `project-manage.test.ts`, `describe('rename a project')`:
  - `PATCH acme%2Fshop {slug:'eshop'}` bez reauth → 403 `reauth_required`; po `reauth()` → 200 `{ ref: 'acme/eshop', slug: 'eshop' }`, hlavička `EnvGuard-Project: acme/eshop`; `GET /api/v1/projects/acme%2Fshop/move-preview` → 404 `project_not_found`.
  - deploy token viazaný na acme/shop (vytvorený pred premenovaním) volá `GET /api/v1/projects/acme%2Feshop/manifests` → 200.
  - audit obsahuje `{ action: 'project.update', key: 'slug', fromVersion: 'shop', toVersion: 'eshop' }`.
  - `{slug:'shop'}` (rovnaký) bez reauth → 200, žiadny nový audit riadok s `key: 'slug'`.
  - `{slug:'Bad Slug'}` → 400 `slug_invalid`.
  - obsadené: založ `acme/web`; `move-preview?slug=web` → 409 `project_exists`; `PATCH {slug:'web'}` → 409 `project_exists`.
  - alias pravidlo: `PATCH blog {slug:'web'}` (globex/web existuje, blog bez zákazníka) → 409 `project_name_taken_by_alias`.
  - `oldNameGoesTo`: založ `acme/blog` (vedľa holého `blog`); `GET blog/move-preview?slug=diary` → `{ newRef: 'diary', oldNameGoesTo: 'acme/blog' }`; po `PATCH blog {slug:'diary'}` vedie `GET /api/v1/projects/blog/...` na `acme/blog`. Pridaj ešte `globex/blog` → `oldNameGoesTo: null`. `acme/shop` (má zákazníka) → vždy `null`. Samotný presun (`?customer=acme` bez `slug`) → `null`.
  - súbeh: dva paralelné `PATCH` (`acme%2Fshop` → `{slug:'x'}` a `acme%2Fweb` → `{slug:'x'}`) → jeden 200, druhý 409 `project_exists`.

- [ ] **Step 2: Spusti** `pnpm --filter @envguardhq/server exec vitest run test/project-manage.test.ts` → FAIL (slug sa ignoruje).

- [ ] **Step 3: Implementuj.** `bareNameHeir` v `admin.ts` (select projektov so slugom `p.slug`, `customerId is not null`, `id <> p.id`, join zákazníka pre `projectRefSql`, limit 2; jeden → jeho ref). V `manage.ts`: `assertMoveFree(q, org, p, to, slug = p.slug)` počíta `newRef` z nového slugu a `assertBareNameFree(q, org, slug, p.id)`. `move-preview` číta `?slug=` (validácia `SLUG` → 400 `slug_invalid`), pri nezmenenom mene ako dnes; `oldNameGoesTo = slug !== p.slug ? await bareNameHeir(db, org, p) : null`. `PATCH`: `slug = b.slug === undefined ? p.slug : str(b.slug,'slug',100)` + `SLUG` test; `renamed = slug !== p.slug`; `if (moved || renamed) ctx.requireReauth(c)`; lock + `assertMoveFree` aj pri `renamed`; `set({ name, slug, customerId })`; audit `key: 'slug'` pri `renamed`.

- [ ] **Step 4: Spusti** testy z kroku 2 a `test/namespaces.test.ts` → PASS.

- [ ] **Step 5: Commit** `server: rename a project's slug (2FA, same name rules as a move, preview names where the old bare name goes)`

### Task 2: Server – zmazanie projektu

**Files:**
- Modify: `packages/server/src/db/schema.ts:36` (`'project.delete'` do `AUDIT_ACTIONS`)
- Create: `packages/server/migrations/0020_project_delete.sql` (+ `meta/` cez `pnpm --filter @envguardhq/server db:generate`, potom ručne prepísať na vzor 0018 pre CHECK na partíciovanej tabuľke)
- Modify: `packages/server/src/routes/manage.ts` (nové routy za `PATCH /api/v1/projects/:p`)
- Modify: `packages/web/src/i18n/sk.json`, `en.json` – `action_project.delete`, `code_confirm_mismatch` (inak padnú `auditActions.test.ts` a `serverCodes.test.ts` vo webe)
- Test: `packages/server/test/project-manage.test.ts`, `describe('delete a project')`

**Interfaces:**
- Consumes: `bareNameHeir` (Task 1).
- Produces: `GET /api/v1/projects/:p/delete-preview` → `{ ref: string, manifests: number, snapshots: number, vaultValues: number, deployTokens: number, personalTokens: number, grants: number, approvals: number, oldNameGoesTo: string | null }`.
- Produces: `DELETE /api/v1/projects/:p` s telom `{ confirm: string }` → 204; chyby 400 `confirm_mismatch`, 403 `reauth_required`.
- Produces: audit `project.delete` – `projectId` = id zmazaného, `key` = plné meno, `customerId` = jeho zákazník alebo null.

- [ ] **Step 1: Napíš padajúce testy:**
  - fixture na `acme/shop`: 2 manifesty, 1 snapshot, vault s hodnotou `DB_PASS` v `prod` v 2 verziách + `API_KEY` (hodnota obsahuje `s3cr3t-value`), deploy token, zrušený deploy token, PAT viazaný na projekt, grant na projekt (Enterprise ext), čakajúce schválenie `vault.write`.
  - `delete-preview` → `{ ref: 'acme/shop', manifests: 2, snapshots: 1, vaultValues: 2, deployTokens: 1, personalTokens: 1, grants: 1, approvals: 1, oldNameGoesTo: null }`; telo odpovede neobsahuje `s3cr3t-value`; preview nič nezapíše (počet audit riadkov rovnaký).
  - `DELETE` bez reauth → 403 `reauth_required`; s reauth a `confirm: 'shop'` → 400 `confirm_mismatch`; `confirm: 'acme/shop '` → 400; bez tela → 400.
  - alias: holé `blog` neexistuje, len `acme/blog` → `DELETE /api/v1/projects/blog {confirm:'blog'}` → 400 `confirm_mismatch`; `{confirm:'acme/blog'}` → 204.
  - `confirm: 'acme/shop'` → 204; potom pre `project_id` 0 riadkov v `manifests, snapshots, vault_values, vault_keys, tokens, role_grants, approval_requests`, `projects`; deploy token → 401/403 (nie 200); audit riadky projektu zostali + `{ action: 'project.delete', key: 'acme/shop' }`; žiadny audit riadok neobsahuje `s3cr3t-value`.
  - používateľ s rolou `viewer` + grant `maintainer` na projekt → `delete-preview` aj `DELETE` 403 `forbidden_permission`.
  - `oldNameGoesTo`: holé `blog` + `acme/blog` → `delete-preview` holého `blog` vráti `oldNameGoesTo: 'acme/blog'`.
  - migrácia: `test/migrate.test.ts` prejde (CHECK prijme `project.delete`).

- [ ] **Step 2: Spusti** `pnpm --filter @envguardhq/server exec vitest run test/project-manage.test.ts test/migrate.test.ts` → FAIL.

- [ ] **Step 3: Implementuj** routy. Počty: `vaultValues` = `count(distinct (env, path))`, tokeny `revoked_at is null and (expires_at is null or expires_at > now)` podľa `type` (`deploy` / `pat`), schválenia `status = 'pending' and expires_at > now`. `DELETE`: `ctx.user` → `body` → `confirm !== p.ref` → 400 `confirm_mismatch` (`fail(400, 'Type the full project name to confirm', { code: 'confirm_mismatch' })`) → `ctx.requireReauth` → transakcia pod `lockProjectNames`: delete z `vault_values, vault_keys, snapshots, manifests, approval_requests, role_grants, tokens` (filter `organization_id` + `project_id`), potom `projects`; `ctx.audit({... action: 'project.delete', projectId: p.id, customerId: p.customerId, key: p.ref }, tx)`. Poradie: kontrola `confirm` pred 2FA, aby preklep nevyžadoval kód.

- [ ] **Step 4: Spusti** testy z kroku 2 + `pnpm --filter @envguardhq/web exec vitest run test/auditActions.test.ts test/serverCodes.test.ts` → PASS.

- [ ] **Step 5: Commit** `server: delete a project for good – preview of what goes, the full name to confirm, 2FA, audit project.delete`

### Task 3: Web – pomocné funkcie, texty a audit

**Files:**
- Modify: `packages/web/src/model.ts` (vedľa `moveNewNameKey`)
- Modify: `packages/web/src/team/auditDetail.ts` (`auditTarget`, `auditDetail`)
- Modify: `packages/web/src/team/Audit.tsx:39` (filter admin zahrnie `project.delete`)
- Modify: `packages/web/src/i18n/sk.json`, `en.json`
- Test: `packages/web/test/model.test.ts`, `packages/web/test/auditDetail.test.ts`

**Interfaces:**
- Produces (v `model.ts`):
  - `renameRef(p: { customer: { slug: string } | null }, slug: string): string` – nové plné meno (`acme/eshop` / `eshop`).
  - `deleteConfirmed(typed: string, ref: string): boolean` – presná zhoda, bez orezania.
  - `rememberedAfterRename(stored: string | null, oldRef: string, newRef: string): string | null` – `newRef`, ak `stored === oldRef`, inak `stored`.
- Produces i18n kľúče (SK/EN): `manage` („Spravovať“ / „Manage“), `renameProject` („Premenovať…“), `renameProjectTitle` („Premenovať projekt {ref}“), `renameNewName` („Nové meno“), `renameNewNameText` („Projekt sa bude volať {ref}. Upravte project v .envguardrc a v CI – staré meno {old} prestane fungovať.“), `renameKeeps` („Deploy tokeny, prístupy a vault zostanú.“), `renameConfirm` („Premenovať“), `deleteProject` („Zmazať…“), `deleteProjectTitle` („Zmazať projekt {ref} natrvalo?“), `deleteImpact` („Zanikne: {manifests} · {snapshots} · {vaultValues} · {deployTokens} · {personalTokens} · {grants} · {approvals}“ s plurálnymi pod-kľúčmi podľa vzoru `versionsCount`), `deleteVaultWarning` („Hodnoty vo vaulte sa nedajú obnoviť – ak ich nemáte inde, stratíte ich.“), `deleteText` („Deploy tokeny prestanú fungovať hneď, CI s týmto projektom zlyhá. Audit log zostane.“), `deleteTypeName` („Pre potvrdenie napíšte {ref}:“), `deleteConfirm` („Zmazať natrvalo“), `oldNameGoesTo` („Pozor: staré meno {old} potom povedie na projekt {ref}. Ak ho niekde ešte používate, sync tam načíta hodnoty iného projektu.“), `projectSlug` (label pre audit „Meno projektu“), `action_project.delete` („Zmazanie projektu“), `code_confirm_mismatch`. EN preklady v rovnakom duchu.

- [ ] **Step 1: Napíš padajúce testy:**
  - `renameRef({customer:{slug:'acme'}}, 'eshop') === 'acme/eshop'`; `renameRef({customer:null}, 'eshop') === 'eshop'`.
  - `deleteConfirmed('acme/shop','acme/shop')` true; `'acme/shop '`, `'Acme/shop'`, `'shop'`, `''` false.
  - `rememberedAfterRename('acme/shop','acme/shop','acme/eshop') === 'acme/eshop'`; `('globex/web', …) === 'globex/web'`; `(null, …) === null`.
  - `auditDetail({action:'project.update', key:'slug', fromVersion:'shop', toVersion:'eshop'})` → `'Meno projektu: shop → eshop'` (SK `t`).
  - `auditTarget({action:'project.delete', project:null, key:'acme/shop', env:null, targetLabel:null})` → `'acme/shop'`; `auditDetail` pre `project.delete` → `'—'` (nie meno dvakrát).

- [ ] **Step 2: Spusti** `pnpm --filter @envguardhq/web exec vitest run test/model.test.ts test/auditDetail.test.ts` → FAIL.

- [ ] **Step 3: Implementuj** funkcie, kľúče a vetvy v `auditDetail.ts` (`project.delete`: ref z `key`, keď `project` je null – podobne ako `clientSlug` pre `customer.delete`).

- [ ] **Step 4: Spusti** `pnpm --filter @envguardhq/web test` → PASS (aj `i18n.test.ts` – zhodné kľúče SK/EN).

- [ ] **Step 5: Commit** `web: names, texts and audit lines for renaming and deleting a project`

### Task 4: Web – menu Spravovať a panely v karte projektu

**Files:**
- Modify: `packages/web/src/team/Overview.tsx` (`CreateMenu` → všeobecné `Menu`, karta `card_`, nové `RenameProject`, `DeleteProject`)

**Interfaces:**
- Consumes: Task 1 (`move-preview?slug=` → `newRef`, `oldNameGoesTo`; `PATCH {slug}`), Task 2 (`delete-preview`, `DELETE {confirm}`), Task 3 (funkcie a kľúče).
- Produces: `Menu({ label, items, s }: { label: ReactNode; items: { key: string; label: string; danger?: boolean; onPick: () => void }[]; s: Screen })` – správanie ako dnešné `CreateMenu` (fokus na prvú položku, šípky, Esc vráti fokus, klik mimo zavrie); `CreateMenu` ho použije.

- [ ] **Step 1: Uprav kartu.** Stav `moving` nahraď `panel: { ref: string; kind: 'move' | 'rename' | 'delete' } | null` (naraz jeden panel). Riadok zákazníka sa pre `manage` ukáže vždy; text zákazníka len ak `p.customer || customers.length > 0`. Vpravo `Menu` „Spravovať ▾“: *Presunúť…* (len ak má cieľ – ako dnes), *Premenovať…*, *Zmazať…* (`danger`, text `text-removed`).
- [ ] **Step 2: `RenameProject`** – žltý panel ako `MoveProject`. Vstup: pevná predpona `acme/` (ak má zákazníka) + pole slugu (predvyplnené aktuálnym). Po 300 ms ticha `GET …/move-preview?slug=` (+ zrušenie starej odpovede ako v `MoveProject`). Text `renameNewNameText`, `renameKeeps`, pri `oldNameGoesTo` výrazný riadok `oldNameGoesTo`. *Zrušiť* (autoFocus), *Premenovať* (`btn.dangerFill`, zakázané kým niet náhľadu, slug nezmenený alebo chyba). Odoslanie `s.run(() => api.patch(path, { slug }))`; po úspechu `localStorage['envguard.project'] = rememberedAfterRename(...)` a `changed()`.
- [ ] **Step 3: `DeleteProject`** – červený panel (`bg-removed-bg`, okraj ako `dangerFill`). Pri otvorení `GET …/delete-preview`; riadok `deleteImpact`; `deleteVaultWarning` len pri `vaultValues > 0`; `oldNameGoesTo` riadok; `deleteText`; pole s `autoComplete="off"`, `spellCheck={false}`, label `deleteTypeName`. *Zrušiť* (autoFocus), *Zmazať natrvalo* (`btn.dangerFill`, `disabled={!preview || !deleteConfirmed(typed, p.ref)}`) → `s.run(() => api.call('DELETE', path, { confirm: typed }))` → `changed()`.
- [ ] **Step 4: Over** `pnpm typecheck` a `pnpm --filter @envguardhq/web test` → PASS. Potom spusti aplikáciu (skill `run`), prihlás sa ako admin a prejdi: menu klávesnicou (šípky, Esc), premenovanie na obsadené meno (chyba hneď), premenovanie s 2FA, zmazanie (tlačidlo zakázané do presnej zhody, varovanie vaultu, 2FA). Screenshoty SK aj EN.
- [ ] **Step 5: Commit** `web: Manage menu on a project card – move, rename, delete with a preview and the name to confirm`

### Task 5: Dokumentácia a statický návrh

**Files:**
- Modify: `docs/ANALYSIS.md:508` (popis `PATCH` – aj `slug`, 2FA; `delete-preview`, `DELETE`, `confirm_mismatch`, audit `project.delete`, `oldNameGoesTo`), `docs/ANALYSIS.md:515` (nahradiť „Mazanie projektu zatiaľ neexistuje.“: premenovanie a zmazanie projektu vyžadujú opätovné overenie), `docs/ANALYSIS.md:512` (karta: menu Spravovať namiesto tlačidla Presunúť…)
- Modify: `internal/DESIGN.md:33,57-58` (menu Spravovať, panely Premenovať a Zmazať, texty z Task 3)
- Modify: `internal/design/static/sk/Projects.html`, `internal/design/static/en/Projects.html` (menu otvorené na jednej karte, panel Zmazať otvorený na inej)
- Modify: `docs/superpowers/specs/2026-12-01-project-rename-delete-design.md` – `Stav: implementované`

- [ ] **Step 1:** Uprav texty podľa implementácie (presné kódy chýb, názvy polí náhľadu).
- [ ] **Step 2:** `pnpm test && pnpm typecheck` → PASS.
- [ ] **Step 3: Commit** `docs: renaming and deleting a project` (súbory v `internal/` sú v samostatnom repe – commitni ich tam zvlášť s rovnakou správou).
