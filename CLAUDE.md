# EnvGuard – inštrukcie pre AI asistenta

EnvGuard spravuje, porovnáva a migruje `.env` konfiguráciu medzi verziami aplikácie.
Plná analýza: `docs/ANALYSIS.md`. Vydanie (zatiaľ ručne): `docs/RELEASE.md`. Snímky obrazoviek: `docs/design/screenshots/`.
Interné podklady sú v samostatnom súkromnom repe naklonovanom do `internal/` (v `.gitignore`; u externých prispievateľov chýba): úlohy `internal/ROADMAP.md`, nálezy z testovania (bugy, UX) `internal/QA.md`, návrh UI `internal/DESIGN.md` (statické HTML obrazoviek v `internal/design/static/` – pri práci na webe sa ich drž), pracovný denník `internal/WORKLOG.md`, protokol nočného behu `internal/NIGHT_RUN.md`.
Pred väčšou zmenou si prečítaj príslušnú sekciu analýzy. Ak sa niečo v kóde rozchádza s analýzou, upozorni na to – neprepisuj rozhodnutia potichu.

## Jazyk
- Kód, identifikátory, commity, CLI výstup, chybové hlásenia: **angličtina**.
- Web UI: SK + EN (JSON slovníky `sk.json`, `en.json`).
- Komunikácia s vývojárom a dokumentácia v `docs/`: slovenčina.

## Stack
- TypeScript (strict), Node.js LTS, pnpm workspaces, Vitest.
- `packages/core` – bez I/O, beží aj v prehliadači (YAML schéma, manifest, CST parser `.env`, diff, migrácie, generátor secrets).
- `packages/cli` – príkazy `init, export, codegen, schema lint, check, sync, diff, config, send, login, ui`; drivery `file`, `ssh`.
- `packages/web` (fáza 2b/3), `packages/server` (fáza 3), `ee/` – Enterprise kód (vlastná licencia). `ee/server` = vstupný bod Enterprise servera: volá `main(argv, io, extension)` jadra cez `@envguardhq/server` (`packages/server/src/lib.ts`). **Nič v `packages/` nesmie importovať `ee/`** (test hranice). Jadro: AGPL-3.0-only – nové závislosti len s kompatibilnou licenciou (MIT, ISC, BSD, Apache-2.0; nie SSPL/BUSL).
- Server: PostgreSQL **len** (žiadne SQLite), Drizzle ORM + drizzle-kit, Hono alebo Fastify.
- Šifrovanie dát **len** cez libsodium (XChaCha20-Poly1305). Ostatné primitíva len z knižníc menovaných v analýze: argon2id (`@node-rs/argon2`), TOTP (`otpauth`), WebAuthn (`@simplewebauthn/server`), ID tokeny OIDC (`openid-client`), Shamir (`shamir-secret-sharing`), HMAC-SHA256 a SHA-256 cez WebCrypto / `node:crypto`. Žiadna vlastná kryptografia.

## Záväzné rozhodnutia (detail v docs/ANALYSIS.md → Prijaté rozhodnutia)
1. Schéma je **len** `env.schema.yaml` (YAML 1.2, knižnica `yaml`). TS typy cez `envguard codegen`. Žiadny Zod DSL.
2. V schéme sú povinné len názov premennej a `kind`. Kľúče začínajúce `$` sú rezervované (`$schema`, `$migrations`).
3. Manifest je nemenný pre danú verziu. Neznáme polia sa ignorujú; odmietne sa len vyššia hlavná `manifestVersion`.
4. Parser `.env` je CST: `serialize(parse(s)) === s` bajt po bajte. Neznáme riadky sa nikdy nemenia ani nemažú.
5. Zápis `.env`: zámok → kontrola etagu → záloha `.env.bak.<ts>` (`cp -p`) → temp súbor + `fsync` + `rename`. Ponechať posledných 5 záloh.
6. `ssh` driver používa systémový `ssh` a na serveri len POSIX príkazy: `sh`, `cat`, `cp -p`, `mv`, `rm`, `mkdir`, `rmdir` (zámok cez `mkdir`, `sync`, ak je). Dočasný súbor a záloha sa vytvárajú výhradne (existujúce meno ani symlink sa nepoužije); dočasný súbor má náhodnú príponu od klienta, záloha meno `.env.bak.<ts>` (pri obsadenom mene `-<n>`). Na server sa nič neinštaluje.
7. Predvolené hodnoty: `defaults = write | skip` v `.envguardrc` (predvolene `write`, značka `# envguard:default` na riadku nad hodnotou).
8. Exit kódy CLI: 0 OK · 1 neočakávaná chyba · 2 chybné použitie · 3 treba sync · 4 neplatné hodnoty · 5 len varovania (`--strict`) · 6 cieľ nedostupný · 7 manifest nenájdený · 8 autentifikácia · 9 čaká na schválenie (Enterprise, štyri oči).
9. DB: UUIDv7 ID, `organization_id` v každej tabuľke (prvý stĺpec indexov), audit log rozdelený po mesiacoch, žiadne PG enumy (`text` + `CHECK`), migrácie len dopredu, expand/contract.
10. Vault: hierarchia kľúčov (koreňový → projekt → hodnota), pri každej hodnote `key_version`. Vault sa zapne až po potvrdenej zálohe koreňového kľúča (A balík / B Shamir / C KMS v Enterprise).

## Bezpečnostné pravidlá (nikdy neporušiť)
- Hodnota secretu nikdy nejde na stdout, do `--json`, logov, auditu, chybových hlásení ani na server (okrem vaultu).
- Odtlačky secretov len cez HMAC-SHA256 (jednorazový kľúč pre lokálny diff, trvalý kľúč projektu pre snapshoty). Nikdy holý SHA-256.
- Tokeny: prefix `egp_` (osobný) / `egd_` (deploy) / `egc_` (SCIM klient IdP, Enterprise), na serveri len hash.
- Nikdy `StrictHostKeyChecking=no`.
- Pre každú novú funkciu, ktorá pracuje so secrets, pridaj test, že hodnota sa neobjaví vo výstupe.

## Príkazy
```bash
pnpm install
pnpm test          # všetky testy (Vitest)
pnpm typecheck     # tsc --noEmit vo všetkých balíkoch
pnpm build
```

## Ako pracovať
- Malé, testované kroky. Najprv test, potom implementácia (hlavne parser, diff, migrácie).
- Verejné API `core` exportuj len cez `packages/core/src/index.ts`.
- Web: žiadne natívne `<select>`/`<datalist>` – použi `Select` z `packages/web/src/Select.tsx` (vyhľadávanie pri dlhých zoznamoch, `creatable` pre voľnú hodnotu).
- Pri zmene formátu manifestu alebo schémy aktualizuj `schema/envguard-schema-v1.json` a `docs/ANALYSIS.md`.
