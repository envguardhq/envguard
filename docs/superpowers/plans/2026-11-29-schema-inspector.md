# Schema Inspector Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A read-only Schema Inspector screen (table + detail on the right) in the local `envguard ui` and the team web, plus an optional `description` field in `env.schema.yaml`.

**Architecture:** Core gets the `description` field and two pure helpers: redacting sensitive defaults and a YAML snippet of one variable. A pure view module in `packages/web` turns manifests into rows and rule lines. One React component renders them. A thin wrapper per mode loads the data: local `GET /api/schema` in the CLI, and the existing registry API in the team web. Release Diff shows how this pattern works (`ReleaseDiff.tsx` + `team/TeamDiff.tsx`).

**Tech Stack:** TypeScript strict, React (packages/web), Vitest, `yaml` (already a core dependency), Playwright scripts (`scripts/ui-shot.mjs`, `scripts/team-e2e.mjs`, `site/scripts/shots.mjs`).

**Spec:** `docs/superpowers/specs/2026-11-29-schema-inspector-design.md`

## Global Constraints

- Code, identifiers, commits, CLI/API messages: English. UI text: `packages/web/src/i18n/sk.json` + `en.json` (same keys and placeholders, `packages/web/test/i18n.test.ts`). `docs/*.md`: Slovak. `site/`: English.
- `packages/core`: no I/O. Public API only through `packages/core/src/index.ts`.
- No native `<select>`/`<datalist>`. Use `Select` from `packages/web/src/Select.tsx`.
- Nothing in `packages/` imports `ee/`. No new dependencies.
- No server or DB change. Team mode uses only `GET /api/v1/projects/:p/manifests` and `GET /api/v1/projects/:p/manifests/:version` (`manifest:read`).
- Variables are sorted **alphabetically** in both modes (jsonb loses key order). Env overrides are alphabetical. Migrations sort by `since` (semver).
- A sensitive variable (`isSensitive(spec)` from core: `kind: secret` or `source`) never shows its `default`, in the base spec or in any `env.<name>` override. The table shows "default (hidden)", the detail shows "set, hidden", and YAML shows `default: "•••"  # hidden`. Non-sensitive `url` defaults go through `maskUrlPassword`.
- The screen never reads `.env`, the vault or snapshots.
- Design: `internal/DESIGN.md` tokens (navy `#0B1220`, surface `#F6F7F9`, border `#E4E7EC`, radius 14–16 px, indigo `#4F46E5`/`#6366F1`, secret `#5925DC` on `#F4F3FF`, vault/renamed `#3538CD` on `#EEF4FF`, added `#067647` on `#ECFDF3`, changed `#B54708` on `#FFFAEB`, removed `#B42318` on `#FEF3F2`), fonts Inter / Space Grotesk / JetBrains Mono. Layout like `Inspector.tsx` / `team/Vault.tsx`.
- Each task ends green on `pnpm test && pnpm typecheck` (plus `pnpm build` where web or CLI changes).
- Other sessions work in this repo too. Commit only the files your task names (`git commit -- <paths>`), and never `git add -A`.

## Review Focus

1. **Schema with errors in the working copy (local).** The user expects the errors (line:col, path, message) instead of the table, and the other versions still selectable. Test in Task 4.
2. **Renamed variable** (`SMTP_HOST` ← `MAIL_HOST` in 1.18.0). The user expects no "new" badge in 1.30.0 and "Since" to follow the old name. Tests in Task 3.
3. **Override that changes requiredness both ways** (`required: false` + `env.prod.required: true`, or the opposite). The user expects "only prod" / "yes, except staging", never a plain "yes". Test in Task 3.
4. **A text that breaks YAML or HTML** in `description`/`pattern`/`default` (`: `, `#`, leading `*`, `<script>`, multi-line). The user expects a YAML snippet that round-trips through `loadSchema`, and the text shown literally (React escapes it; never `dangerouslySetInnerHTML`). Test in Task 2.
5. **Deep link to an unknown version or variable** (`?version=9.9.9&var=NOPE`). The user expects the latest version and the first variable to be selected, with no error screen. Test in Task 3 (`pickSelection`).

---

### Task 1: Optional `description` field in the schema

**Files:**
- Modify: `packages/core/src/schema/types.ts` (`VarSpec`), `packages/core/src/schema/load.ts` (`KNOWN_FIELDS`; the `default:` branch of the field check already accepts strings – add `description` to that comment), `packages/core/src/codegen/ts.ts` (`doc`), `schema/envguard-schema-v1.json`
- Test: `packages/core/test/schema-load.test.ts`, `packages/core/test/codegen.test.ts`, `packages/core/test/manifest.test.ts`, `packages/core/test/json-schema.test.ts` (existing "knows every field the loader accepts" must pass)

**Interfaces:**
- Produces: `VarSpec.description?: string` (exported type, unchanged name).

- [ ] **Step 1: Write the failing tests**
  - `schema-load.test.ts` › `accepts an optional multi-line description`: `loadSchema('A:\n  kind: string\n  description: |\n    Line one.\n    Line two.\n')` → no errors, no warnings, `schema.vars.A.description === 'Line one.\nLine two.\n'`.
  - `schema-load.test.ts` › `description must be a string`: `description: 3` → one error with `path === 'A.description'` and message `Expected a string`. `description` inside `env.prod` → error `Unknown override (allowed: required, default)` with path `A.env.prod.description` (existing behaviour, `load.ts` `checkEnv`; this test pins it).
  - `manifest.test.ts` › `description is part of the manifest and its hash`: compile the same schema with and without `description` → `m.vars.A.description` is kept, and the two `sha256` values differ.
  - `codegen.test.ts` › `description goes into JSDoc`: `generateTs` for `A: { kind: string, label: 'L', hint: 'H', description: 'Why.\nMore. */ end' }` contains, in this order, lines ending with `/**`, `* L – H`, `*`, `* Why.`, `* More. * / end`, `*/` (indentation as the existing `doc()` output). A spec without `description` keeps the one-line `/** L – H */` exactly as today, so the existing codegen snapshots stay unchanged.
- [ ] **Step 2: Run** `pnpm --filter @envguardhq/core exec vitest run test/schema-load.test.ts test/manifest.test.ts test/codegen.test.ts test/json-schema.test.ts`. Expected: the new tests fail (unknown field warning, missing JSDoc).
- [ ] **Step 3: Implement**
  - Add `description?: string` to `VarSpec`, right after `hint`.
  - Add `'description'` to `KNOWN_FIELDS`.
  - In `doc()`, without `description` keep today's one-line form. With it, emit a multi-line JSDoc: the first line is `label – hint` (if any), then ` *`, then each description line, with `*/` neutralised as today.
  - In the JSON Schema, add `"description": { "type": "string", "description": "Longer explanation shown in the Schema Inspector and in codegen JSDoc." }` next to `hint`.
- [ ] **Step 4: Run** the same command plus `pnpm test`. Expected: PASS.
- [ ] **Step 5: Commit** `core: optional description field in env.schema.yaml (manifest, JSON Schema, codegen JSDoc)`.

### Task 2: Core helpers – redact sensitive defaults, YAML of one variable

**Files:**
- Create: `packages/core/src/schema/view.ts`
- Modify: `packages/core/src/index.ts` (export both functions + `HIDDEN`)
- Test: `packages/core/test/schema-view.test.ts`

**Interfaces:**
- Produces:
  - `export const HIDDEN = '•••';`
  - `export function redactSensitiveDefaults(m: Manifest): Manifest` returns a copy. For every var with `isSensitive(spec)`, `default` becomes `HIDDEN` in the base spec and in every `env.<name>` override that has one. Non-sensitive vars stay unchanged. The input object is never mutated. `vars` stays null-prototype. `sha256` is kept, because the caller only displays the result.
  - `export function specYaml(key: string, spec: VarSpec): string` returns the `env.schema.yaml` text of one variable (`yaml` `stringify` of `{ [key]: orderedSpec }`). Field order: `kind, label, description, hint, placeholder, required, default, options, pattern, min, max, generate, source, since, deprecated, env`. Multi-line strings become `|` blocks. A spec whose `default === HIDDEN` prints `default: "•••" # hidden`.

- [ ] **Step 1: Write the failing tests** (`schema-view.test.ts`)
  - `redacts defaults of secret and vault-sourced variables, including env overrides`: a manifest with `S: { kind: 'secret', default: 'sk_SENTINEL', env: { prod: { default: 'p_SENTINEL' } } }`, `V: { kind: 'string', source: 'vault:a/b', default: 'v_SENTINEL' }`, `N: { kind: 'string', default: 'plain' }` → `JSON.stringify(result)` does not contain `SENTINEL`, `result.vars.S.default === HIDDEN`, `result.vars.S.env.prod.default === HIDDEN`, `result.vars.N.default === 'plain'`, and the input still contains `sk_SENTINEL`.
  - `specYaml round-trips through loadSchema`: for `{ kind: 'string', label: 'a: b', description: 'Line # one\n* two\n<script>x</script>\n', pattern: '^sk_(live|test)_', default: 'no', env: { prod: { required: true } } }`, `loadSchema(specYaml('K', spec))` has no errors, and its `vars.K` deep-equals `spec`.
  - `specYaml orders fields and marks hidden defaults`: the output lines start in the order `K:`, `  kind:`, `  label:`, `  default:`. For `default: HIDDEN` the line is `  default: "•••" # hidden`.
- [ ] **Step 2: Run** `pnpm --filter @envguardhq/core exec vitest run test/schema-view.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** `view.ts` and the exports. For the hidden-default comment, use the `yaml` Document API (set `commentBefore`/`comment` on the `default` pair) or replace the emitted line afterwards. Pick whichever keeps the round-trip test green.
- [ ] **Step 4: Run** the test plus `pnpm test`. Also check `packages/core/test/secrets-leak.test.ts` still passes. Expected: PASS.
- [ ] **Step 5: Commit** `core: redactSensitiveDefaults and specYaml for the Schema Inspector`.

### Task 3: Web view model – rows, filters, rule lines

**Files:**
- Create: `packages/web/src/schemaView.ts`
- Modify: `packages/web/src/i18n/sk.json`, `packages/web/src/i18n/en.json` (all `schema*` keys used here and in Task 5)
- Test: `packages/web/test/schemaView.test.ts`

**Interfaces:**
- Consumes: `HIDDEN`, `isSensitive`, `resolveSpec`, `maskUrlPassword`, `compareVersions`, `Manifest`, `VarSpec` from `@envguardhq/core`. `Key`, `translate` from `./i18n.js`.
- Produces (all pure, no React):
  - `export type T = (k: Key, p?: Record<string, string | number>) => string;`
  - `export interface SchemaFilters { secrets: boolean; vault: boolean; generated: boolean; isNew: boolean; deprecated: boolean }`
  - `export type Required = { type: 'yes' } | { type: 'no' } | { type: 'only'; envs: string[] } | { type: 'except'; envs: string[] }`. Computed with `resolveSpec(spec, env).required !== false` for every env name in `spec.env`.
  - `export type ValueSource = { type: 'default'; text: string } | { type: 'defaultHidden' } | { type: 'generate'; spec: string } | { type: 'vault'; path: string } | { type: 'operator' }`. The checks run in this order: vault → generate → default (`HIDDEN` gives `defaultHidden`, a url gives `maskUrlPassword`) → operator.
  - `export interface SchemaRow { key: string; spec: VarSpec; sensitive: boolean; required: Required; value: ValueSource; isNew: boolean; deprecated: boolean }`
  - `export function schemaRows(m: Manifest, previous: Manifest | undefined, filters: SchemaFilters, query: string): SchemaRow[]` returns the rows alphabetically. The filters combine with AND. The query matches key/label/description case-insensitively. `isNew` is true when `previous` exists, the key is not in `previous.vars`, and the key is not the `to` of a rename migration with `since` > `previous.version`.
  - `export function sinceVersion(key: string, m: Manifest, history: Manifest[]): string | null`. If `spec.since` is set, that wins. Otherwise the result is the oldest manifest in `history` (sorted with `compareVersions`) containing the key, following renames back through `m.migrations` (`to === key` → also look for `rename`). It returns `null` when `history` has fewer than 2 entries.
  - `export function ruleLines(key: string, spec: VarSpec, t: T): { label: string; text: string }[]` covers only filled fields, in the spec's order: type (+ "masked as a secret" when `source`), required, default, options, format (pattern), range (min/max; "characters" for `string`/`secret`), generated (`base64:32` → "base64, 32 bytes", `uuid` → "UUID", `alnum:N` → "N characters"), vault, placeholder, hint, deprecated.
  - `export function overrideLines(spec: VarSpec, t: T): { env: string; text: string }[]` returns the envs alphabetically, with the default hidden when the variable is sensitive.
  - `export function pickSelection(versions: string[], keys: string[], wanted: { version?: string | null; var?: string | null }): { version: string; key: string | null }` uses a known version or the latest, and a known key or the first.
  - `export const NO_FILTERS: SchemaFilters`.

- [ ] **Step 1: Write the failing tests** (`schemaView.test.ts`, fixtures built inline like `model.test.ts`: a 1.2.0 and a 1.30.0 manifest mirroring `examples/shop-backend`, including `MAIL_HOST → SMTP_HOST` and `SENTRY_DSN { required: false, env: { prod: { required: true } } }`)
  - `rows are alphabetical and filters combine`: the keys of `schemaRows(m130, m12, NO_FILTERS, '')` are sorted. `{...NO_FILTERS, vault: true}` gives `['PAYMENT_API_KEY']`. `{secrets: true, generated: true}` gives `['APP_KEY']`. The query `'gateway'` (from label) gives `['PAYMENT_API_KEY']`.
  - `new in this version ignores renames`: with `previous = m12`, `isNew` is true for `MAILER` and `QUEUE_DRIVER` and false for `SMTP_HOST`. With `previous` undefined, no row is new.
  - `requiredness with overrides`: `SENTRY_DSN` → `{ type: 'only', envs: ['prod'] }`. `{ required: true, env: { staging: { required: false } } }` → `{ type: 'except', envs: ['staging'] }`. `{ required: false }` → `{ type: 'no' }`.
  - `value source order and hidden defaults`: `PAYMENT_API_KEY` → vault `payments/gateway`. `APP_KEY` → generate. `{kind:'secret', default: HIDDEN}` → `defaultHidden`. `{kind:'url', default:'postgres://u:pw@h/db'}` → the default text does not contain `pw`. `DATABASE_URL` → operator.
  - `since follows renames and prefers since:`: `sinceVersion('SMTP_HOST', m130, [m12, m130]) === '1.2.0'`. `MAILER` (has `since: 1.30.0`) gives `'1.30.0'`. With a single manifest the result is `null`.
  - `rule lines in sk and en`: with `t = (k, p) => translate('sk', k, p)`, `ruleLines('APP_KEY', …)` contains `{ label: 'Generuje sa', text: 'base64, 32 bajtov' }`. The en version contains `'base64, 32 bytes'`. `ruleLines` for `{kind:'secret', default: HIDDEN}` has default text `'nastavená, skrytá'` / `'set, hidden'`. `PAYMENT_API_KEY` type line contains `maskuje` / `masked`.
  - `pickSelection falls back`: `pickSelection(['1.2.0','1.30.0'], ['A','B'], { version: '9.9.9', var: 'NOPE' })` → `{ version: '1.30.0', key: 'A' }`. Empty keys give `key: null`.
- [ ] **Step 2: Run** `pnpm --filter @envguardhq/web exec vitest run test/schemaView.test.ts`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement** `schemaView.ts`. Add the i18n keys to both dictionaries, including `navSchema` ("Schéma" / "Schema") for the nav in Tasks 5–6. Prefix the rest with `schema` (e.g. `schemaRuleGenerated`, `schemaDefaultHidden`, `schemaRequiredOnly` with `{envs}`). Copy in SK, matching the mockup in the spec: "Generuje sa", "nastavená, skrytá", "len {envs}", "áno, okrem {envs}", "zadá operátor", "z vaultu {path}", "Bez popisu – doplň description v env.schema.yaml.", "Rozpracovaná (env.schema.yaml)", "zatiaľ neexportovaná".
- [ ] **Step 4: Run** the test plus `packages/web/test/i18n.test.ts` and `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `web: schema view model – rows, filters, rule lines (sk/en)`.

### Task 4: Local UI API `GET /api/schema`

**Files:**
- Modify: `packages/cli/src/ui/api.ts` (new route and `schemaWorking` in `/api/info`)
- Test: `packages/cli/test/ui-api.test.ts` (new `describe('GET /api/schema')`). Update the `/api/info` expectation with `schemaWorking: true`.

**Interfaces:**
- Consumes: `listManifests(ctx, opts)`, `schemaPath(ctx)` from `../context.js`, `loadSchema`, `compileManifest`, `redactSensitiveDefaults` from core.
- Produces: `GET /api/schema` → `200 { manifests: Manifest[]; working: Manifest | null; workingErrors: { line: number; col: number; path: string; message: string }[] }`.
  - `manifests` is `listManifests` sorted by semver, each through `redactSensitiveDefaults`.
  - `working` is compiled from `env.schema.yaml` (when it exists and has no errors), redacted. Its version is the latest of `manifests`, or `'0.0.0'` when there are none. Its project is `.envguardrc` `project`, else the latest manifest's project, else `'local'`. `createdAt` is `io.now()`.
  - `workingErrors` is non-empty only when the schema has errors, and `working` is then `null`.
  - `/api/info` gains `schemaWorking: boolean` (whether `env.schema.yaml` exists).
  - The endpoint never opens a target or the registry.

- [ ] **Step 1: Write the failing tests**
  - `returns redacted manifests and the working copy`: `uiProject()`. Append `APP_DEFAULT_SECRET:\n  kind: secret\n  default: ${SENTINEL}\n` to `env.schema.yaml` after export, so only the working copy has it. `GET /api/schema` gives `manifests.map(m => m.version)` equal to `['1.2.0','1.30.0']`, `working.version === '1.30.0'`, and `working.vars.APP_DEFAULT_SECRET.default === '•••'`. `JSON.stringify(body)` does not contain `SENTINEL`. `calls` (localSh) stays `[]`.
  - `schema errors come back as workingErrors`: write `BAD:\n  kind: nope\n` → `working === null`, `workingErrors[0]` has `line: 1` or more and `path` starting with `BAD`, and `manifests.length === 2`.
  - `no exported manifest yet`: a tmp project with only `env.schema.yaml` and `.envguardrc` (`project = demo`) → `manifests: []`, `working.version === '0.0.0'`, `working.project === 'demo'`.
- [ ] **Step 2: Run** `pnpm --filter @envguardhq/cli exec vitest run test/ui-api.test.ts`. Expected: the new tests FAIL with 404.
- [ ] **Step 3: Implement** the route in `handle`. Load the schema with `loadSchema` directly, not with `readSchema`, because `readSchema` prints to stderr and throws.
- [ ] **Step 4: Run** `ui-api.test.ts`, `ui-server.test.ts` and `pnpm test`. Expected: PASS.
- [ ] **Step 5: Commit** `cli: envguard ui serves GET /api/schema (redacted manifests + working copy)`.

### Task 5: `SchemaInspector` component + local wiring

**Files:**
- Create: `packages/web/src/SchemaInspector.tsx`, `packages/web/src/LocalSchema.tsx`
- Modify: `packages/web/src/Layout.tsx` (`Page` gains `'schema'`, the default nav gets the Schema item after Release Diff, `ICONS.schema`), `packages/web/src/App.tsx` (`pageOf`: `/schema`; `go`: pushes `/schema`; renders `LocalSchema`), `packages/web/src/types.ts` (`Info.schemaWorking?: boolean`, `SchemaResponse`), `packages/web/src/ReleaseDiff.tsx:41` (field change `description` renders as `description: changed`, without the texts), `scripts/ui-shot.mjs` (also save `tmp/shots/Schema.png`: open `/schema?var=PAYMENT_API_KEY`, wait for `[data-ready="schema"]`, and assert as today that no secret reached the page)

**Interfaces:**
- Consumes: everything Task 3 produces, plus `specYaml` and `HIDDEN` from core. *Pozn. 30. 11. 2026: implementované cez `snippetYaml` z `./schemaView.js`. Komponent nesmie renderovať core `specYaml` priamo – `specYaml` nič nemaskuje, takže by vypísal heslo v URL; `snippetYaml` samo maskuje citlivé defaulty a heslá v URL.*
- Produces:
  - `export function SchemaInspector(props: { t: T; versions: { value: string; label: string }[]; version: string; onVersion: (v: string) => void; manifest: Manifest | null; previous?: Manifest; history: Manifest[]; errors?: { line: number; col: number; path: string; message: string }[]; selected: string | null; onSelect: (key: string) => void; diffHref?: string; projectPicker?: ReactNode; meta?: { createdAt?: string; sha256?: string } }): JSX.Element`.
  - The component holds no data and does no fetching. Filter and query state are local `useState`. The root element carries `data-ready="schema"` once `manifest` is shown.
  - `LocalSchema({ info, t })` fetches `/api/schema` once. Its versions are `working` (label `schemaWorking`, first) + `manifests` (newest first). The default version is the latest export, or `working` when there is none. `previous` and `history` are the exported manifests (for `working`, `previous` = the latest export). `diffHref` is `/?from=<prev>&to=<version>` and is omitted for `working`. URL state goes through `withQuery` + `history.replaceState` (`version`, `var`). Initial selection comes from `pickSelection`.
- Behaviour from the spec (§ Spoločná komponenta):
  - The header shows the summary on the right (count, migrations, `createdAt`, short `sha256`, or "neexportovaná" for working).
  - The table columns are Premenná+label, Typ badge, Povinná, Hodnota. The "nové" badge comes from `isNew`.
  - Keyboard: ↑/↓ move the selection, Enter selects.
  - An empty filter result shows "Zrušiť filtre".
  - The migrations section sits below the table.
  - The detail shows name + "Kopírovať odkaz" (copies `location.href`), the label, the description block (or the empty hint), `ruleLines`, "Od verzie" (`sinceVersion`, or `schemaUnexported` for working-only keys), `overrideLines` (the section shows only if there are any), `specYaml` in `<pre>` (*pozn. 30. 11. 2026: v kóde `snippetYaml(key, spec)`, nie priamo `specYaml` – ten nemaskuje heslá v URL*) with Kopírovať, and the Release Diff link when `diffHref` is set.
  - `errors` replace the table with a list `line:col path message`.
  - Below 900 px the detail goes under the table.
- [ ] **Step 1: Run** `pnpm typecheck` after creating the files with their signatures. Expected: PASS (no implementation tests here; the logic was tested in Task 3).
- [ ] **Step 2: Implement** the component, `LocalSchema`, nav and routing, and the ReleaseDiff `description` line.
- [ ] **Step 3: Run** `pnpm ui:shot` (it builds first). Expected: the script exits 0 and writes `tmp/shots/Schema.png`. Open the PNG and compare it with the spec mockup (table left, `PAYMENT_API_KEY` detail right, vault badge, no secret value).
- [ ] **Step 4: Run** `pnpm test && pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `web: Schema Inspector in envguard ui (table + detail, version switch, working copy)`.

### Task 6: Team web – `/schema` route

**Files:**
- Create: `packages/web/src/team/TeamSchema.tsx`
- Modify: `packages/web/src/team/TeamApp.tsx` (`ROUTES` gets `{ id: 'schema', href: '/schema', label: 'navSchema', permission: 'manifest:read' }` right after `diff`; render `TeamSchema`), `scripts/team-e2e.mjs` (after the diff step: go to `/schema?project=shop-backend&var=PAYMENT_API_KEY`, wait for `[data-ready="schema"]`, `shot('schema')`, assert that the page text contains `payments/gateway` and not the vault value used earlier in the script)

**Interfaces:**
- Consumes: `SchemaInspector` (Task 5), `redactSensitiveDefaults` (core), `parseManifest`, `useProject`/`replaceQuery` (`./useProject.js`), `api` (`./api.js`), and the same fetch-and-cache pattern as `TeamDiff.tsx:31-55`.
- Produces: `TeamSchema({ s }: { s: Screen })`.
  - Versions come from `GET …/manifests`. It fetches the selected version and its predecessor first, then the rest of the versions (at most 4 requests at a time) for `history`. Every manifest goes through `redactSensitiveDefaults` before it reaches state.
  - The project picker uses `useProject(projects, () => true)`, passed as `projectPicker`. `diffHref` is `/diff?project=<p>&from=<prev>&to=<version>`.
  - Write `// ponytail: loads every version of the project for "Since"; switch to lazy loading if projects reach hundreds of versions`.
- [ ] **Step 1: Implement** `TeamSchema` and the route, using the `navSchema` i18n key from Task 3.
- [ ] **Step 2: Run** `pnpm test && pnpm typecheck && pnpm build`. Expected: PASS.
- [ ] **Step 3: Run** `pnpm team:e2e`. Expected: exit 0 and `tmp/shots/team-schema.png` exists. Check the screenshot: alphabetical rows and the project picker visible.
- [ ] **Step 4: Commit** `web: Schema Inspector in the team web (/schema, manifest:read)`.

### Task 7: Docs, demo data, website

**Files:**
- Modify:
  - `examples/shop-backend/env.schema.yaml`: add `description` to `PAYMENT_API_KEY` and `DATABASE_URL`. Use fake, factual text, e.g. "Stripe key. Live key only in prod; staging and local use sk_test_." Do **not** touch `history/` – it holds immutable 1.2.0.
  - `docs/ANALYSIS.md`: the field table near the `source` row (~line 102) gets `description`. The package table (line 47) lists Schema Inspector. The web/local UI section mentions it. *Prijaté rozhodnutia* gets a 29. 11. 2026 row: optional `description` (part of `sha256`; publish with the newer CLI), Schema Inspector in both modes, alphabetical order, sensitive defaults hidden.
  - `docs/LOCAL.md`: a "Schéma" item in "Čo si vyskúšať vo webe", and a mention in the CLI/local UI part.
  - `README.md`: mention it in the list of screens.
  - `site/src/content/docs/docs/reference/schema.mdx`: a `description` row in the field table, plus the example and a note "the manifest hash includes it; publish with a CLI that knows the field".
  - `site/src/content/docs/docs/guides/local-ui.mdx`: a **Schema Inspector** bullet and the screenshot `../../../../assets/shots/Schema.webp` with an alt text describing it.
  - `site/src/content/docs/docs/guides/typescript.mdx`: one sentence that `description` goes into JSDoc.
  - `site/scripts/shots.mjs`: a local shot `Schema` (`/schema?var=PAYMENT_API_KEY`, ready `[data-ready="schema"]`).
  - `site/src/assets/shots/Schema.webp`, generated with `pnpm --dir site shots`.
  - `docs/design/screenshots/Schema.png`, copied from `tmp/shots/Schema.png`.
  - Only if the working tree of `site/src/pages/index.astro` is clean (another session is editing it now): add the shot to the screens section, otherwise skip it and say so in the commit message.
  - If `internal/` exists: `internal/design/static/{sk,en}/Schema.html`, a static page following the mockup. It is a separate private repo; commit there separately.
- [ ] **Step 1: Run** `pnpm test` after the example schema change. Expected: PASS. `codegen.test.ts`, `export.test.ts` and `check.test.ts` use this file.
- [ ] **Step 2: Write** the doc changes listed above.
- [ ] **Step 3: Run** `pnpm build && pnpm --dir site shots && pnpm --dir site build && pnpm --dir site test`. Expected: all exit 0 (the links validator passes, `Schema.webp` exists).
- [ ] **Step 4: Commit** `docs: Schema Inspector and the description field (ANALYSIS, LOCAL, README, site reference/guides, screenshots)`.
