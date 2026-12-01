# Vydanie (release)

**Automaticky** pri každom pushi na `main` (`.github/workflows/release.yml`). Pushe, ktoré menia len dokumentáciu
(`*.md`, `docs/`), release nespúšťajú.

## Čo sa vydáva

| Artefakt | Kam | Poznámka |
| --- | --- | --- |
| Docker image `envguard-server` (Enterprise build, bez licencie beží ako Community) | `ghcr.io/envguardhq/envguard-server:X.Y.Z` (+ `:latest`, ak to nie je pre-release) | `linux/amd64` + `linux/arm64` |
| CLI ako samostatný spustiteľný súbor (Bun `--compile`) | GitHub Release `vX.Y.Z` | `linux-x64`, `linux-arm64` (glibc), `linux-*-musl` (Alpine, potrebuje `apk add libstdc++`), `darwin-x64`, `darwin-arm64` + `SHA256SUMS` + `LICENSE` + `THIRD_PARTY_LICENSES.txt` |
| npm balík `@envguardhq/cli` (`core` zbalený dnu, s webom pre `envguard ui`) | npmjs.com, provenance cez trusted publishing | zapína repo premenná `NPM_PUBLISH=true` |

Licencie závislostí: `scripts/third-party-licenses.mjs` zapíše texty licencií všetkých produkčných závislostí do
`THIRD_PARTY_LICENSES.txt` – pri builde webu (je v npm balíku CLI, v `envguard ui`, v image ako `/app/THIRD_PARTY_LICENSES.txt`
a na `/THIRD_PARTY_LICENSES.txt` servera) a pri binárkach. Licencia mimo povoleného zoznamu (MIT, ISC, BSD, Apache-2.0, …)
build zastaví. Web má v menu aj na prihlásení odkaz na zdrojový kód (AGPL-3.0 §13) – `SOURCE_URL` v `packages/web/src/ui.tsx`.

## npm

Na npm ide len `@envguardhq/cli` (scope `@envguard` patrí inému projektu). `core` je zbalený v `dist/index.js` (esbuild)
a sám sa nepublikuje (`private`) – jeho API tak nie je verejný záväzok. Publikuje job `npm` cez **trusted publishing**
(OIDC, bez tokenu, npm pridá provenance). Stránka balíka na npm je README repa: job ho pred `pack` skopíruje do
`packages/cli/README.md` (`node scripts/npm-readme.mjs vX.Y.Z`, súbor nie je v gite) a relatívne cesty nasmeruje na tag
vydania – obrázky na raw.githubusercontent.com, súbory na github.com. README na npm sa zmení až s ďalšou verziou.
Prvé nastavenie:

1. Prvé publikovanie ručne (trusted publisher sa nastavuje pri existujúcom balíku): po vydaní, na commite s tagom,
   `pnpm install && pnpm build && node scripts/npm-readme.mjs vX.Y.Z`, potom `pnpm --filter @envguardhq/cli publish --no-git-checks`. Potrebuje `npm login` a 2FA.
2. npmjs.com → `@envguardhq/cli` → Settings → **Trusted publisher** → GitHub Actions: organizácia `envguardhq`, repo
   `envguard`, workflow `release.yml`.
3. Repo premenná `NPM_PUBLISH=true` (`gh variable set NPM_PUBLISH -R envguardhq/envguard --body true`). Odvtedy každý
   release publikuje aj na npm.

## Verzia

Zdroj pravdy je `version` v koreňovom `package.json`. `node scripts/bump-version.mjs X.Y.Z` ju zapíše naraz do všetkých
`package.json` a `version.ts` v CLI a serveri. Pri pushi na `main` rozhodne `scripts/next-version.mjs`:

- **verzia ešte nie je vydaná** (neexistuje tag `vX.Y.Z`) → vydá sa presne táto. Takto sa robí minor, major aj pre-release:
  `node scripts/bump-version.mjs 0.2.0`, commit, push. Musí byť vyššia ako posledné vydanie.
- **verzia už je vydaná** → workflow zdvihne patch nad najvyššie vydanie a commitne `release: vX.Y.Z` na `main`.
- po pre-release (`1.0.0-rc.1`) treba ďalšiu verziu nastaviť ručne.

## Priebeh

1. Job `version`: vezme aktuálny `main` (behy idú za sebou, takže obsahuje aj commit predchádzajúceho releasu), určí
   verziu, spustí `typecheck` a `test`. Až potom commitne zdvihnutú verziu, vytvorí tag `vX.Y.Z` a oboje pushne naraz
   (`--atomic`). Ak sa medzitým `main` posunul, nepushne nič a vydanie spraví ďalší beh v poradí.
2. Joby `image` a `binaries` zostavia z toho commitu image a binárky a vytvoria GitHub Release `vX.Y.Z` (publikovaný,
   poznámky z commitov). Poznámky skladá `scripts/release-notes.mjs`: predmety commitov od predchádzajúceho tagu,
   zoskupené podľa prefixu (`web:` → Web UI, `cli:`/`core:` → CLI, `server:`, `ee:` → Enterprise, `docs:`/`site:`), bez
   `test:`, merge a commitov verzie (`release: vX.Y.Z`). PR nepoužívame, takže `--generate-notes` by dal len odkaz na
   porovnanie. Pri väčšom vydaní dopíš úvod ručne: `gh release edit vX.Y.Z --notes-file …`.

Commit, ktorý pushne workflow (`GITHUB_TOKEN`), ďalší beh nespustí – nevznikne slučka. Ručné spustenie (napr. po
zlyhaní buildu): GitHub → Actions → **Release** → Run workflow, alebo opakovanie zlyhaných jobov.

Ak bude `main` chránený pravidlami (len cez PR), treba workflow povoliť pushovať: v rulesete pridaj
**GitHub Actions** do bypass listu.

Nový balík v GHCR je predvolene súkromný – verejný ho urobí GitHub → Packages → envguard-server → Package settings →
Change visibility.

## Pred prvým verejným vydaním

- Názov a ochranná známka (EnvGuard je na npm/GitHub obsadený).
- Repo verejné (inak sú vydania aj image dostupné len členom organizácie).
- macOS binárky nie sú podpísané ani notarizované – stiahnuté prehliadačom ich Gatekeeper zablokuje (`curl` nie).

## Pred prvým predajom Enterprise: AWS KMS (raz ručne)

AWS KMS je v testoch len cez mock klienta, preto ho pred predajom raz overíme proti skutočnému AWS. Transit je overený proti OpenBao 2.7.3 (`ee/server/test/kms-openbao.test.ts`); HashiCorp Vault sa overí ručne v nasledujúcej sekcii.

1. Symetrický kľúč v AWS KMS a IAM politika pre rolu servera len s `kms:Encrypt` a `kms:Decrypt` na tento kľúč, s podmienkou `kms:EncryptionContext:organization_id` = ID organizácie (`StringEquals`; ID vypíše `envguard-server kms-wrap` a riadok `Vault root key: …; KMS: …, organization ID …` pri štarte `serve`). Iný kontext musí byť odmietnutý.
2. Server s `ENVGUARD_KMS=aws`, `ENVGUARD_KMS_KEY=<ARN kľúča>` (alias tiež funguje) a údajmi cez štandardný reťazec SDK (rola, `AWS_*`); región z `AWS_REGION` (ak je nastavená, kľúč musí byť v ňom), inak z ARN kľúča; pri holom `alias/…` nastav `AWS_REGION`.
3. Vault zapnutý metódou A alebo B, potom `envguard-server kms-wrap` (potrebuje licenciu `valid`/`grace`) → vo výstupe „Root key wrapped with AWS KMS …“ a „Organization ID: …“.
4. Reštart servera bez `root.key` (a bez `ENVGUARD_ROOT_KEY`): vault sa odomkne cez KMS bez zásahu, hodnota sa dá zobraziť.
5. Odobratie `kms:Decrypt` rolou, reštart: vault `locked` s dôvodom `AWS KMS decrypt failed: <názov chyby SDK>`; po vrátení práva požiadavka spustí nový pokus (najviac raz za 30 s) a sama ešte dostane 423; vault je odomknutý od nasledujúcej požiadavky. Na prvý pokus po štarte sa čaká (najviac 10 s), ďalšie požiadavky počas výpadku odpovedajú hneď (423).
6. Alias: `ENVGUARD_KMS_KEY=alias/…`, `kms-wrap`, potom alias presmerovať na nový kľúč a reštart – vault sa stále odomkne (rozbaľuje sa bez `KeyId`), ak IAM povoľuje `kms:Decrypt` aj na starý kľúč.

## Pred prvým predajom Enterprise: HashiCorp Vault Transit (raz ručne)

Transit je overený len proti OpenBao 2.7.3. Ak by verzia HashiCorp Vault ignorovala `associated_data`, väzba obalu na organizáciu by sa potichu stratila – preto pred predajom raz ručne:

1. HashiCorp Vault (aktuálna verzia), `vault secrets enable transit`, kľúč typu `aes256-gcm96`, token s právom `update` na `transit/encrypt/<kľúč>` a `transit/decrypt/<kľúč>`.
2. `ENVGUARD_KMS=transit`, `ENVGUARD_KMS_KEY=<kľúč>`, `ENVGUARD_KMS_TRANSIT_ADDR`, `ENVGUARD_KMS_TRANSIT_TOKEN_FILE`; vault A alebo B → `envguard-server kms-wrap` → reštart bez `root.key`: vault sa odomkne.
3. Iná organizácia nesmie obal rozbaliť: v `ee/server` spusti `OPENBAO_ADDR=<adresa HashiCorp Vault> OPENBAO_TOKEN=<root/admin token> pnpm vitest run test/kms-openbao.test.ts` (test si sám vytvorí mount cez `sys/mounts`, preto token z kroku 1 nestačí; adresa `https://` alebo loopback) (test rozbaľuje s iným `organization_id` a čaká chybu), alebo ručne `vault write transit/decrypt/<kľúč> ciphertext=<obal> associated_data=<base64 iného ID>` – musí zlyhať.
4. Až potom písať na webe „overené“ aj pre HashiCorp Vault.
