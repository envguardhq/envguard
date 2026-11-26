# EnvGuard – technická analýza

Nov 25, 2026 · @Fero

## Zhrnutie

Návrh je realizovateľný a dobre rozdelený. Najväčšiu hodnotu prinesú fázy 1–2 (core + CLI s driverom `file` a `ssh`), ktoré fungujú aj bez centrálneho servera. Server a web s auditom sú najdrahšia časť a dajú sa odložiť bez straty hlavného workflow.

**Silné stránky návrhu**

- Schéma žije v kóde a manifest sa generuje pri builde – jeden zdroj pravdy pre runtime validáciu aj pre deploy.
- `.env` zostáva na serveri, takže EnvGuard nemení existujúci deploy model; vault na externé kľúče je voliteľné rozšírenie zapínané per projekt.
- `envguard check` s exit kódmi a `--json` sa dá zapojiť do existujúcich bash skriptov bez ich prepisovania.

**Čo v návrhu chýba alebo treba upraviť** (detail v sekcii Riziká)

1. **Migrácie v manifeste.** Samotný diff nerozozná premenovanie premennej od zmazania a pridania. Manifest potrebuje kroky `rename` a `transform`, inak sa pri premenovaní stratí hodnota.
2. **Neinteraktívny `sync`.** Pre CI treba `--set`, `--answers` a `--non-interactive`, inak deploy bez terminálu zamrzne na otázke.
3. **Odtlačok secretov cez HMAC, nie holý SHA-256.** SHA-256 slabého hesla sa dá spätne uhádnuť slovníkom.
4. **Environment Inspector nemôže bežať len v prehliadači.** Prehliadač nevie čítať lokálny `.env` ani sa pripojiť cez SSH. Riešením je `envguard ui` – lokálny web spustený z CLI – a voliteľne maskované snapshoty posielané na server.
5. **Značka verzie v `.env`.** Hlavička `# envguard: version=1.2` povie nástroju, odkiaľ migrovať, bez hádania.
6. **Jedna schéma pre všetky jazyky.** Schéma je len v súbore `env.schema.yaml` pre PHP, WordPress aj Node; TypeScript projekty z neho dostanú typy cez envguard codegen.

## Architektúra

Systém má štyri balíky v jednom monorepe a všetky zdieľajú ten istý diff engine z `core`. CLI, web aj server preto ukážu pri rovnakých vstupoch vždy rovnaký výsledok.

```mermaid
flowchart LR
  A[Kód aplikácie<br/>env.schema.yaml] -->|schéma| B[Release build v CI<br/>envguard export + publish]
  B -->|publish| C[Register manifestov<br/>verzie, tokeny, audit]
  C -->|stiahne manifest| E[envguard CLI<br/>check · sync · diff · ui]
  C -->|API| F[Web UI<br/>Release Diff · Inspector]
  D[Deploy skript bash] -->|volá| E
  E -.->|lokálne| F
  G[.envguardrc<br/>profily, register, tokeny] -->|konfigurácia| E
  E --> H[EnvStoreDriver<br/>file · ssh · api]
  H -->|zápis| I[.env na serveroch<br/>hodnoty, zálohy, zámok]
```

CLI je jediná časť, ktorá sa dotýka hodnôt v `.env`; register a web pracujú len so schémou, prípadne s maskovanými snapshotmi. Prerušovaná šípka je lokálny režim `envguard ui`.

| Balík | Obsah | Závislosti |
| --- | --- | --- |
| `@envguard/core` | Parser a validátor YAML schémy, codegen pre TypeScript, typy manifestu, CST parser `.env`, diff engine, migrácie, generátor secrets | `yaml` (YAML 1.2); žiadne I/O, beží aj v prehliadači |
| `@envguard/cli` | Príkazy `export`, `codegen`, `check`, `sync`, `diff`, `send`, `login`, `ui`; loader `.envguardrc`; drivery `file` a `ssh` (neskôr `api`) | core, `@clack/prompts` |
| `@envguard/web` | React aplikácia: Release Diff, Environment Inspector, Vault, Send, používatelia | core |
| `@envguard/server` | REST API, používatelia a roly, tokeny, audit, snapshoty, vault, Send; servíruje aj web | core, `libsodium`, databáza |

## Schéma (env.schema.yaml) a manifest

Jediným zdrojom pravdy je súbor `env.schema.yaml` v repozitári aplikácie. Funguje rovnako pre PHP, WordPress aj Node. Pri release builde z neho `envguard export` vyrobí nemenný manifest `env.manifest.json` pre danú verziu.

Povinné sú len názov premennej a `kind`. Všetko ostatné je voliteľné s rozumnými predvolenými hodnotami, takže jednoduchá premenná má dva riadky a zložitosť sa pridáva len tam, kde je potrebná.

```yaml
# env.schema.yaml
$schema: ./.envguard/schema-v1.json      # dopĺňanie a kontrola priamo vo VS Code

APP_KEY:
  kind: secret
  generate: base64:32

MAILER:
  kind: select
  options: [smtp, ses, log]
  default: smtp
  label: Spôsob odosielania e-mailov
  since: 1.30.0

SMTP_PORT:
  kind: port
  default: 587

SENTRY_DSN:
  kind: url
  required: false
  env:
    prod: { required: true }             # rozdiel len pre prod

PAYMENT_API_KEY:
  kind: string
  pattern: ^sk_(live|test)_
  source: vault:payments/gateway         # hodnota z vaultu, keď bude zapnutý

$migrations:
  - { since: 1.18.0, rename: MAIL_HOST, to: SMTP_HOST }
  - { since: 1.30.0, remove: LEGACY_CACHE, reason: Nahradené Redisom }
```

| Pole | Povinné | Význam |
| --- | --- | --- |
| názov premennej | áno | Kľúč v `.env` |
| `kind` | áno | `secret`, `select`, `string`, `url`, `email`, `number`, `port`, `boolean` |
| `required` | nie (predvolene áno) | Či musí byť nastavená |
| `default` | nie | Predvolená hodnota |
| `options` | pri `select` | Povolené hodnoty |
| `pattern`, `min`, `max` | nie | Validácia |
| `generate` | pri `secret` | `hex:32`, `base64:32`, `alnum:24`, `uuid` |
| `label`, `hint`, `placeholder` | nie | Texty pre sync a web |
| `env` | nie | Prepisy pre konkrétne prostredie |
| `source` | nie | `vault:<cesta>` – hodnota z vaultu |
| `since`, `deprecated` | nie | Verzia pridania alebo zastarania |

Kľúče začínajúce `$` sú rezervované pre EnvGuard (`$schema`, `$migrations`), takže nikdy nekolidujú s názvom premennej.

**TypeScript projekty** nepotrebujú vlastnú schému v kóde. `envguard codegen --lang ts --out src/env.ts` z YAML vygeneruje typy a validátor, takže aplikácia dostane typovo bezpečný objekt a pri štarte zlyhá so zrozumiteľnou chybou. PHP projekty môžu pri štarte volať `envguard check --profile local`; generátor pre PHP príde neskôr.

**Pasce YAML a ich riešenie**

- Parser podľa YAML 1.2 (knižnica `yaml`), v ktorom `no` alebo `on` nie sú automaticky boolean.
- JSON Schema pre editor označí chybu už pri písaní.
- `envguard schema lint` v CI upozorní na riskantné neuvodzovkové hodnoty (napr. `08`, `1e3`, `yes`).

**Manifest a verziovanie**

- Manifest je skompilovaná schéma v JSON + `project`, `version`, `gitSha`, `createdAt`, `sha256` a kumulatívne migrácie zo všetkých predchádzajúcich verzií.
- `sha256` je SHA-256 (hex) kanonického JSON manifestu (kľúče zoradené rekurzívne) bez polí `sha256` a `createdAt`, takže opätovný build tej istej verzie dá rovnaký hash. Migrácie sú v manifeste zoradené podľa semver `since`.
- Pre danú verziu je nemenný. Druhý publish tej istej verzie s iným obsahom register odmietne.
- Verzie sa radia podľa semver, nie abecedne – `1.30` je novšia ako `1.4`.
- Diff 1.2 → 1.30 porovnáva dva koncové manifesty, migrácie sa aplikujú v poradí všetkých medziverzií.
- **Dopredná kompatibilita:** `manifestVersion` je verzia formátu. CLI neznáme polia ignoruje a odmietne len manifest s vyššou hlavnou verziou formátu, takže formát sa dá rozširovať bez rozbitia starých inštalácií.
- Vrstvy `.env` súborov (`.env` + `.env.local`) manifest neovplyvňujú – sú vecou profilu a drivera a dajú sa doplniť neskôr.

## Parser .env a bezpečný zápis

Parser má vytvárať konkrétny syntaktický strom (CST), nie len mapu `kľúč → hodnota`. Každý riadok si pamätá pôvodný text a zápis mení iba uzly, ktoré sa naozaj zmenili. Základný test: `serialize(parse(s)) === s` bajt po bajte pre každý vstup.

```ts
type EnvNode =
  | { type: 'blank';   raw: string }
  | { type: 'comment'; raw: string }
  | { type: 'entry';   raw: string; key: string; value: string;
      quote: 'none' | 'single' | 'double'; exported: boolean;
      inlineComment?: string; line: number }
  | { type: 'invalid'; raw: string; line: number }   // nepoznáme → necháme tak
```

**Prípady, ktoré musí parser zvládnuť**

- `export KEY=value`, medzery okolo `=`, prázdna hodnota `KEY=`.
- Jednoduché a dvojité úvodzovky, escape `\n` v dvojitých, viacriadkové hodnoty (PEM kľúče).
- Inline komentár `KEY=value # poznámka` len pri hodnote bez úvodzoviek.
- Interpolácia `${OTHER}` – EnvGuard ju nerozbaľuje, uchová text tak, ako je.
- Duplicitný kľúč – varovanie; platí posledný výskyt (správanie dotenv).
- Konce riadkov CRLF/LF, BOM a chýbajúci posledný nový riadok sa zachovajú.

**Kam sa zapíšu nové premenné:** na koniec súboru do bloku s hlavičkou, aby bolo vždy jasné, čo pridal nástroj:

```bash
# envguard: version=1.30.0 synced=2026-11-25T22:41Z
...pôvodný obsah bez zmeny...

# --- pridané envguard 1.30.0 (2026-11-25) ---
# Mailer – spôsob odosielania e-mailov
MAILER=smtp
APP_KEY="q3J…"      # vygenerované

# [envguard] zastarané od 1.30.0: Nahradené Redisom
# LEGACY_CACHE=memcached://10.0.0.5
```

**Postup zápisu (rovnaký pre `file` aj `ssh`)**

1. Získať zámok `.env.lock` (flock), aby nebežali dva deploye naraz.
2. Prečítať súbor a zapamätať si jeho SHA-256 ako `etag`.
3. Tesne pred zápisom overiť, že `etag` sedí – ak nie, niekto súbor medzitým zmenil a zápis sa zastaví.
4. Vytvoriť zálohu `.env.bak.20261125T224100Z` cez `cp -p` (zachová práva a vlastníka).
5. Zapísať do dočasného súboru v tom istom adresári, `fsync`, potom `rename` – atomická výmena, nikdy nevznikne polovičný `.env`.
6. Ponechať posledných N záloh (predvolene 5) – zálohy obsahujú secrets, nesmú sa hromadiť donekonečna.

Ak súbor obsahuje riadky typu `invalid`, `sync` ich ponechá nedotknuté a vypíše varovanie s číslom riadku. Nikdy ich potichu nezmaže.

## EnvStoreDriver – abstrakcia úložiska

Rozhranie je malé a celá logika (diff, migrácie, generátor) žije v core. Driver len presúva text a stráži atomicitu.

```ts
interface EnvStoreDriver {
  describe(): string                    // "ssh://deploy@app1:/srv/shop/.env"
  read(): Promise<{ text: string; etag: string; mode?: number }>
  write(text: string, opts: { ifEtag: string; backup: boolean }): Promise<{ etag: string; backupPath?: string }>
  lock(): Promise<() => Promise<void>>  // vráti funkciu na uvoľnenie
  listBackups(): Promise<string[]>
  restore(backupPath: string): Promise<void>
}
```

| Driver | Čítanie | Zápis | Poznámka |
| --- | --- | --- | --- |
| `file` | `fs.readFile` | temp súbor + `rename` | Lokálny vývoj aj CLI spustené priamo na serveri |
| `ssh` | `ssh host 'cat path'` | `ssh host` so skriptom: lock, kontrola etagu, `cp -p`, temp + `mv` | Použije systémový `ssh` – číta `~/.ssh/config`, agenta, ProxyJump aj `known_hosts`; volitelné `sudo -u app` |
| `api` | `GET /envs/:env/state` | `PUT` s `If-Match: etag` | Len ak server ukladá šifrované stavy; dá sa odložiť |

**Prečo systémový `ssh` namiesto knižnice `ssh2`:** operátor už má nastavené kľúče a jump hosty pre bash deploy. EnvGuard sa potom správa presne ako jeho skripty a nepotrebuje vlastnú konfiguráciu SSH. OpenSSH klient je súčasťou Windows 10/11, takže to funguje aj z Windows stanice.

Celý zápis cez SSH je jeden príkaz na vzdialenej strane (lock + kontrola + záloha + výmena), takže pri výpadku spojenia uprostred zostane starý `.env` nepoškodený.

## Kaskádová konfigurácia .envguardrc

Formát INI ako `.npmrc` – je známy a dá sa upravovať v bashi. Hodnoty sa spájajú po jednotlivých kľúčoch, nie po celých súboroch, takže používateľ môže prepísať napríklad len `host` profilu `prod`.

| Priorita | Zdroj | Typický obsah |
| --- | --- | --- |
| 1 (najvyššia) | CLI parametre `--profile`, `--to`, `--registry` | Konkrétny deploy |
| 2 | Premenné `ENVGUARD_PROFILE`, `ENVGUARD_TOKEN`, `ENVGUARD_REGISTRY` | CI a bash skripty |
| 3 | `./.envguardrc` (hľadá sa smerom hore po koreň gitu) | Projekt, profily, URL registra – bez tajomstiev |
| 4 | `~/.envguardrc` s právami 0600 | Tokeny, osobné SSH prepisy |
| 5 | Predvolené hodnoty CLI | – |

```ini
# ./.envguardrc – v gite
project  = shop-backend
registry = https://envguard.firma.sk/
manifest = ./dist/env.manifest.json   ; fallback bez registra

[profile.local]
driver = file
path   = ./.env

[profile.staging]
driver = ssh
host   = deploy@staging.firma.sk
path   = /srv/shop/.env

[profile.prod]
driver = ssh
host   = deploy@app1.firma.sk
path   = /srv/shop/.env
sudo   = shop
confirm = true          ; sync na prod vždy vyžaduje potvrdenie
```

```ini
# ~/.envguardrc – chmod 600
//envguard.firma.sk/:_authToken = egp_7Fq…

[profile.prod]
host = fero@app1.firma.sk
```

**Ochranné pravidlá**

- `_authToken` v projektovom `.envguardrc` je chyba, nie varovanie – súbor ide do gitu.
- `~/.envguardrc` širší než 0600 vypíše varovanie ako `ssh` pri kľúčoch (na Windows sa kontrola preskakuje).
- `envguard config list --show-origin` ukáže každú výslednu hodnotu aj súbor, z ktorého pochádza – rýchla diagnostika „prečo sa to pripája inam“.

## CLI príkazy

Každý príkaz má čitateľný výstup pre človeka a `--json` pre skripty. Exit kódy rozlišujú „treba sync“ od „niečo je rozbité“, aby skript vedel, čo má urobiť.

**Jazyk:** výstup CLI je iba v angličtine (logy, `--json`, chybové hlásenia), aby sa dal jednoducho hľadať a parsovať. Webové rozhranie má prepínač SK/EN; texty sú v JSON slovníkoch (`sk.json`, `en.json`) a voľba sa pamätá v prehliadači.

| Exit kód | Význam | Čo urobí deploy skript |
| --- | --- | --- |
| 0 | Všetko v poriadku | Pokračuje |
| 3 | Chýbajú povinné premenné alebo čakajú migrácie | Spustí `envguard sync` |
| 4 | Niektorá hodnota neprešla validáciou | Spustí `sync` alebo zastaví |
| 5 | Len varovania (zastarané premenné) – iba s `--strict` | Podľa politiky |
| 6 | Cieľ nedostupný (SSH, súbor, API) | Zastaví deploy |
| 7 | Manifest alebo verzia nenájdená | Zastaví deploy |
| 8 | Chyba autentifikácie | Zastaví deploy |
| 2 | Chybné použitie (parametre, konfigurácia) | Zastaví deploy |
| 1 | Neočakávaná chyba | Zastaví deploy |

```json
// envguard check --profile prod --to 1.30.0 --json
{
  "ok": false, "exitCode": 3,
  "target": "ssh://deploy@app1:/srv/shop/.env",
  "fromVersion": "1.2.0", "toVersion": "1.30.0",
  "summary": { "missing": 3, "invalid": 0, "deprecated": 1, "renamed": 1 },
  "items": [
    { "key": "APP_KEY",  "status": "missing", "kind": "secret", "autoFix": true },
    { "key": "MAILER",   "status": "missing", "kind": "select", "autoFix": false },
    { "key": "SMTP_HOST","status": "rename",  "from": "MAIL_HOST", "autoFix": true },
    { "key": "LEGACY_CACHE", "status": "deprecated" }
  ],
  "needsInput": ["MAILER"]
}
```

Pole `needsInput` povie skriptu vopred, či sync zvládne bez človeka.

**Príkaz `sync` – poradie krokov**

1. Načíta cieľový manifest a zistí východiskovú verziu z hlavičky `.env` (alebo `--from`).
2. Aplikuje migrácie `rename` – hodnota sa prenesie pod nový názov.
3. Vygeneruje chýbajúce `secret` premenné (`crypto.randomBytes`; formáty `hex`, `base64`, `base64url`, `alnum`, `uuid`).
4. Pre `select` zobrazí výber šípkami s predvolenou hodnotou.
5. Pre `string`, `url`, `number` vypýta hodnotu a hneď ju zvaliduje; chybu ukáže pod políčkom.
6. Pri zastaraných premenných ponúkne *zakomentovať* (predvolené) alebo *odstrániť*.
7. Ukáže súhrn zmien (secrets maskované) a požiada o potvrdenie.
8. Záloha, atomický zápis, opätovný `check` a exit 0.

**Predvolené hodnoty – voľba používateľa.** Nastavuje sa v `.envguardrc` pre každý profil (`defaults = write | skip`) alebo jednorazovo prepínačom `--defaults`.

- **`write` (predvolené):** sync zapíše predvolenú hodnotu do `.env` explicitne a nad ňu dá riadok `# envguard:default`. Je to nutné pre aplikácie bez codegenu (PHP, WordPress), ktoré predvolené hodnoty zo schémy nepoznajú.
- **`skip`:** premenná s predvolenou hodnotou sa do `.env` nezapíše a aplikácia použije hodnotu z vygenerovaného kódu. Hodí sa pre TypeScript projekty s codegenom, ktoré chcú mať `.env` čo najkratší. `check` vtedy chýbajúcu premennú s predvolenou hodnotou neberie ako chybu.
- **Interaktívny sync** v oboch režimoch ponúkne predvolenú hodnotu ako predvybratú, operátor ju môže zmeniť.
- **Zmena predvolenej hodnoty v novej verzii** (napr. `SESSION_TTL` 3600 → 7200): vďaka značke `# envguard:default` sync rozpozná, že hodnota je stále pôvodná predvolená, a ponúkne aktualizáciu. Hodnoty, ktoré niekto zmenil ručne, nechá tak.

**Neinteraktívny režim** – bez neho by deploy v CI zamrzol:

- `--set MAILER=ses` a `--answers answers.json` dodajú odpovede vopred.
- `--accept-defaults` použije predvolené hodnoty pre `select` a volitelné polia.
- `--non-interactive` (automaticky, ak nie je TTY): ak by bolo treba otázku, skončí kódom 3 a vypíše, čo chýba.
- `--dry-run` ukáže plánované zmeny a nič nezapíše.

**Príkaz `diff`** má tri režimy: verzia vs. verzia (`--from 1.2 --to 1.30`, len manifesty), lokál vs. profil (hodnoty) a profil vs. profil (napr. `staging` vs. `prod`). Secrets sa nikdy nevypíšu, len `SET` / `MISSING` a zhoda.

**Integrácia do existujúceho deploy skriptu**

```bash
VERSION="1.30.0"

set +e
envguard check --profile prod --to "$VERSION" --quiet
rc=$?
set -e

case $rc in
  0)   echo "env OK" ;;
  3|4) envguard sync --profile prod --to "$VERSION" ;;   # interaktívne, alebo --answers v CI
  *)   echo "envguard zlyhal (kód $rc)" >&2; exit 1 ;;
esac

# ... pokračovanie pôvodného deployu
```

**Príkaz `login`** uloží token do `~/.envguardrc`. Pre vývojára otvorí prehliadač (device flow), pre stroje sa token odovzdá cez `ENVGUARD_TOKEN` a nikam sa neukladá.

**Príkaz `init`** pripraví existujúci projekt. Z aktuálneho `.env` vygeneruje `env.schema.yaml` – typy odhadne (URL, port, číslo, boolean; dlhé náhodné reťazce označí ako `secret`) – a založí `.envguardrc` s profilom `local`. Odhad typov treba skontrolovať; hodnoty z `.env` sa do schémy nikdy neprepíšu.

## Centrálny server a Web UI

Server je v prvom rade register nemenných manifestov s tokenmi a auditom. Ukladanie hodnôt prostredí je voliteľné a odporúčam ho až po overení základu.

| Metóda a cesta | Účel | Oprávnenie tokenu |
| --- | --- | --- |
| `POST /api/v1/projects/:p/manifests` | Publish manifestu z CI pri release builde | `manifest:publish` |
| `GET /api/v1/projects/:p/manifests` | Zoznam verzií (semver zoradené) | `manifest:read` |
| `GET /api/v1/projects/:p/manifests/:version` | Konkrétny manifest | `manifest:read` |
| `GET /api/v1/projects/:p/diff?from=1.2.0&to=1.30.0` | Release Diff vrátane kumulovaných migrácií | `manifest:read` |
| `POST /api/v1/projects/:p/envs/:env/snapshots` | CLI pošle maskovaný stav po `sync` | `env:report` |
| `GET /api/v1/projects/:p/envs/:env/snapshots/latest` | Posledný známy stav prostredia pre web | `env:read` |
| `GET /api/v1/projects/:p/audit` | Audit log s filtrami | `audit:read` |
| `POST /api/v1/tokens`, `DELETE /api/v1/tokens/:id` | Správa PAT a deploy tokenov | admin |

**Dátový model (PostgreSQL)**

- `projects` – id, slug, názov, `fingerprint_key` (náhodný kľúč pre HMAC odtlačky).
- `manifests` – projekt, verzia, semver triediaci kľúč, JSON, sha256, git sha, kto publikoval, kedy. Unikátne (projekt, verzia).
- `tokens` – typ (PAT / deploy), hash tokenu (nikdy nie token), rozsahy, projekt a prostredie, expirácia, posledné použitie.
- `snapshots` – prostredie, verzia, pre každý kľúč stav a HMAC odtlačok; hodnoty len pre ne-secret premenné, ak to projekt povolí.
- `audit_events` – kto (používateľ alebo token), čo (`publish`, `sync`, `generate`, `rename`, `remove`), kľúč, verzie od/do, hostiteľ, čas. Nikdy nie hodnota.

**Environment Inspector – odkiaľ berá dáta.** Prehliadač nevie čítať lokálny `.env` ani sa pripojiť cez SSH, preto má web dva režimy s tou istou React aplikáciou:

| Režim | Spustenie | Čo vidí |
| --- | --- | --- |
| Lokálny | `envguard ui` otvorí `http://127.0.0.1:<port>` s jednorazovým tokenom v URL | Živé porovnanie lokál vs. ľubovoľný profil cez drivery CLI; funguje bez servera |
| Tímový | Web na centrálnom serveri | Release Diff, posledné snapshoty prostredí a audit log |

Lokálny režim zodpovedá tomu, čo si žiada časť 3.3 návrhu, a dá sa dodatíš už vo fáze 2. Tímový režim prináša prehľad pre viac ľudí a patrí do fázy 3.

**Spustenie sync z webu** je možné len v lokálnom režime (`envguard ui`), kde web beží nad CLI a jeho drivermi. Akcia vyžaduje potvrdenie; pri profile s `confirm = true` aj napísanie názvu prostredia. Tímový web na serveri k cieľovým serverom prístup nemá a mať nebude – namiesto tlačidla zobrazí príkaz na skopírovanie. V tímovom režime Inspector porovnáva dve prostredia zo snapshotov (napr. staging vs. prod) s odtlačkami cez trvalý kľúč projektu.

## Migrácie databázy

Schéma databázy servera sa mení len cez verzované SQL migrácie v gite, ktoré idú iba dopredu. Každý upgrade self-hosted inštalácie musí prejsť aj počas behu a z každej podporovanej staršej verzie.

**Nástroj a postup**

- Drizzle ORM a `drizzle-kit` vygenerujú SQL súbory, ktoré sa skontrolujú a commitnú. Žiadna automatická synchronizácia schémy v produkcii.
- Migrácie sa spúšťajú pri štarte servera alebo ručne cez `envguard-server migrate` (`--dry-run` ukáže, čo sa spustí). Zámok `pg_advisory_lock` zabezpečí, že ich naraz spustí len jedna inštancia.
- Tabuľka spustených migrácií ukladá kontrolný súčet každej z nich. Ak niekto dodatočne upraví už nasadenú migráciu, server odmietne štart.
- V produkcii žiadne „down“ migrácie. Chyba sa opravuje ďalšou migráciou; pred každým upgradom vzniká automatická záloha.

**Pravidlá pre písanie migrácií**

1. **Expand/contract:** stĺpec sa nikdy nepremenuje ani nezmaže v jednom kroku. Najprv sa pridá nový, doplnia sa dáta, kód sa prepne a starý stĺpec sa zmaže až v ďalšej verzii.
2. **Žiadne enum typy PostgreSQL:** namiesto nich `text` + obmedzenie `CHECK`, ktoré sa mení jednoducho.
3. **Ochrana pred dlhým zamknutím:** indexy cez `CREATE INDEX CONCURRENTLY` (mimo transakcie) a `SET lock_timeout`, aby migrácia radšej zlyhala, než zamkne server na minúty.
4. **Veľké presuny dát mimo migrácie:** bežia ako úloha na pozadí po dávkach, nie v jednej obrovskej transakcii.

**Rozhodnuté pred prvou migráciou** (neskôr sa menia najhúšť)

- **ID typu UUIDv7** vo všetkých tabuľkách – bez kolízií pri exporte a importe medzi inštaláciami a pri prechode do cloudu, pritom zoradené podľa času, takže indexy ostávajú rýchle.
- **`organization_id` v každej tabuľke** a ako prvý stĺpec v indexoch.
- **Audit log rozdelený podľa mesiacov** (partitioning) od začiatku. Je to najrýchlejšie rastúca tabuľka; staré mesiace sa dajú archivovať alebo zmazať naraz (Community drží 90 dní).

**Testovanie v CI**

- Všetky migrácie sa spustia na prázdnu databázu.
- Upgrade sa testuje z databázy každej podporovanej staršej verzie – pri každom vydaní sa do repozitára uloží jej malý vzorový dump.
- Kontrola, že schéma v kóde zodpovedá migráciám (žiadna zmena bez migrácie).

## Bezpečnosť

Hlavné pravidlo: raw hodnota secretu nikdy neopustí pamäť CLI – ani na obrazovku, ani do JSON výstupu, logu, auditu či na server.

**Odtlačky namiesto holého SHA-256**

- Skrátený SHA-256 nízkoentropickej hodnoty (napr. heslo `Admin123`) sa dá uhádnuť slovníkom za sekundy. Preto odtlačok = prvých 8 znakov z `HMAC-SHA256(kľúč, hodnota)`.
- Pri `envguard diff` medzi lokálom a serverom číta obe hodnoty to isté CLI, takže stačí jednorazový náhodný kľúč pre daný beh. Odtlačok sa z jedného behu do druhého nedá porovnať, a teda ani zneužiť.
- Pre snapshoty na serveri sa použije trvalý `fingerprint_key` projektu, aby web vedel ukázať „zhodné so stagingom“.

**Tokeny**

- Prefix podľa typu: `egp_` pre PAT, `egd_` pre deploy tokeny. Nástroje na hľadanie secretov v kóde ich tak vedia zachytiť.
- Server ukladá len hash tokenu; samotný token sa zobrazí raz pri vytvorení.
- Deploy token je viazaný na projekt + prostredie + rozsahy (napr. `manifest:read`, `env:report`) a má expiráciu.

**Súbory na serveri**

- `.env` aj zálohy majú práva 0600 alebo 0640 a rovnakého vlastníka ako pôvodný súbor.
- Staré zálohy sa mažú (predvolene ostáva 5), pretože obsahujú tie isté secrets.
- SSH sa späť na `known_hosts`; EnvGuard nikdy nenastaví `StrictHostKeyChecking=no`.

**Ostatné**

- `--reveal` na zobrazenie hodnoty funguje len v interaktívnom termináli a zapíše sa do auditu.
- Chybové hlásenia validácie nikdy neopakujú zadanú hodnotu („neplatná URL“, nie „xyz nie je URL“).
- Ak sa pridajú šifrované stavy prostredí na serveri, šifrovať na strane klienta (napr. libsodium sealed box s kľúčom tímu). Server ich potom nevie prečítať a pri jeho kompromitácii secrets neuniknú.

## Prihlásenie do administrácie a edície

Základná edícia **Community** má lokálne účty s heslom a 2FA. **Enterprise** pridáva SSO (OIDC a SAML), automatickú správu účtov z firemného adresára a rozšírený audit. Obe edície sú ten istý kód; Enterprise funkcie odomkne podpísaný licenčný kľúč.

| Funkcia | Community | Enterprise |
| --- | --- | --- |
| Lokálne účty (e-mail + heslo, argon2id) | áno | áno, ako núdzový prístup admina |
| 2FA: TOTP a passkeys, vynútiteľné pre všetkých | áno | áno |
| Roly Admin / Maintainer / Operator / Viewer | globálne | per projekt a prostredie |
| SSO cez OIDC (Keycloak, Microsoft Entra ID, Google, Okta) | – | áno |
| SSO cez SAML 2.0 (staršie firemné IdP, ADFS) | – | áno |
| Mapovanie skupín z IdP na roly | – | áno |
| SCIM – automatické založenie a zrušenie účtu pri odchode zamestnanca | – | áno |
| Vynútenie SSO a vypnutie lokálnych účtov | – | áno |
| Audit log | posledných 90 dní | bez limitu + export cez webhook alebo syslog do SIEM |
| Prihlásenie CLI | osobný token vytvorený vo webe | `envguard login` cez device flow firemného IdP |

**Architektúra prihlásenia**

Každý spôsob prihlásenia je poskytovateľ s rovnakým rozhraním. Po úspešnom prihlásení vznikne vždy rovnaká relácia, takže zvyšok aplikácie nerieši, odkiaľ používateľ prišiel.

```ts
interface AuthProvider {
  id: string                         // "local", "keycloak", "entra" ...
  kind: 'local' | 'oidc' | 'saml'
  beginLogin(req: Request): Promise<Response>          // formulár alebo presmerovanie na IdP
  completeLogin(req: Request): Promise<{
    subject: string; email: string; name: string; groups: string[]
  }>
}
```

- **Dáta:** `users` (e-mail, meno, stav) a `identities` (používateľ, poskytovateľ, subject). Jeden používateľ môže mať lokálnu aj SSO identitu.
- **Prvé SSO prihlásenie:** účet sa založí automaticky (just-in-time) a rola sa odvodí zo skupín v IdP. Bez zhody so skupinou dostane používateľ len rolu Viewer alebo žiadny prístup – podľa nastavenia.
- **Knižnice:** `openid-client` pre OIDC, `@node-saml/node-saml` pre SAML, `@node-rs/argon2` pre heslá, `otpauth` pre TOTP, `@simplewebauthn/server` pre passkeys.
- **Relácia:** záznam na serveri + cookie `__Host-eg_session` (`HttpOnly`, `Secure`, `SameSite=Lax`), CSRF token pre zmeny, odhlásenie po nečinnosti (predvolene 1 h, maximálne 12 h). Admin vie relácie zrušiť.
- **Opätovné overenie:** vytvorenie tokenu, zmena rolí alebo zmazanie projektu si vyžiada nové overenie (pri OIDC `max_age=0`, lokálne TOTP alebo passkey).
- **Núdzový prístup:** pri vynútenom SSO ostávajú 1–2 lokálne admin účty s passkey pre prípad výpadku IdP. Každé ich prihlásenie pošle upozornenie.
- **Prvý admin:** vytvorí sa príkazom `envguard-server create-admin` na serveri. Žiadne predvolené heslo.

**Licencia**

- Licenčný kľúč je JSON (zákazník, edícia, platnosť, počet používateľov) podpísaný Ed25519. Server ho overí offline verejným kľúčom zabudovaným v kóde – žiadne volanie domov, vhodné pre self-hosted inštalácie bez internetu.
- Po expirácii platí 30-dňová lehota. Potom sa Enterprise nastavenia uzamknú len na čítanie, ale **deploye nikdy nezastaví**: `check` a `sync` fungujú ďalej a adminov to nevyhodí zo systému.
- Enterprise kód môže žiť v priečinku `ee/` s vlastnou licenciou (model „open core“), zvyšok ostáva otvorený.

**Na rozhodnutie:** názov a cena edícií, limit používateľov v Community a či stačí v prvej verzii OIDC (pokrýva Keycloak, Entra ID, Google aj Okta) a SAML príde až na žiadosť zákazníka.

## Vault na API kľúče a secrets

Vault je rozšírenie: externé kľúče (platobná brána, SMTP, API tretích strán) sa uložia raz v EnvGuarde a `sync` ich sám doplní do `.env` na serveri. Aplikácia stále číta `.env`, len odpadá ručné kopírovanie kľúčov a súbor `--answers` v CI.

**Ako to robia iné nástroje – dva modely šifrovania**

| Model | Kto vie dešifrovať | Príklady | Výhody | Nevýhody |
| --- | --- | --- | --- | --- |
| Šifrovanie na serveri (envelope encryption) | Server s koreňovým kľúčom mimo databázy | [Infisical](https://infisical.com/docs/internals/security) (dnes predvolene), [Doppler](https://docs.doppler.com/docs/security-fact-sheet), HashiCorp Vault | Zobrazenie vo webe, automatický sync na servery, integrácie, rotácia | Napadnutý server + koreňový kľúč = únik |
| End-to-end (zero-knowledge) | Len klienti s kľúčmi používateľov | [Phase](https://docs.phase.dev/security), 1Password | Ukradnutá databáza ani server nič neprezradia | Zložité integrácie, strata kľúča = strata dát |

Infisical začal ako E2EE, no nové projekty má [predvolene bez E2EE](https://infisical.com/docs/documentation/platform/project-upgrade) kvôli obmedzeniam pri integráciách. Pre EnvGuard preto odporúčam šifrovanie na serveri s pevnou hierarchiou kľúčov a E2EE len pre jednorazové zdieľanie (ako [Doppler Share](https://docs.doppler.com/docs/share-security)).

**Hierarchia kľúčov**

1. **Koreňový kľúč** – 256-bit, nikdy v databáze. Community: premenná prostredia alebo súbor s právami 0400. Enterprise: obalený externým KMS alebo HSM (AWS KMS, Azure Key Vault, HashiCorp Vault Transit).
2. **Kľúč projektu** – náhodný, uložený zašifrovaný koreňovým kľúčom. Dá sa rotovať bez prepisu všetkých hodnôt.
3. **Hodnota secretu** – šifrovaná kľúčom projektu (XChaCha20-Poly1305 cez libsodium), názov a prostredie sú viazané ako dodatočné dáta, takže ciphertext sa nedá presunúť k inému kľúču.

**Záloha a obnova koreňového kľúča**

Bez koreňového kľúča sú secrets v zálohe databázy nečitateľné – nikto, ani autor EnvGuardu, ich neobnoví. Vault sa preto zapne až po potvrdenej zálohe kľúča.

| Spôsob | Ako funguje | Edícia |
| --- | --- | --- |
| A · Obnovovací balík | Server ukáže kľúč raz ako text a PDF na vytlačenie. Admin ho uloží do trezoru alebo správcu hesiel a potvrdí to zadaním niekoľkých znakov. | Community, Enterprise |
| B · Rozdelenie na časti | Shamirovo delenie: napr. 5 častí pre 5 ľudí, na obnovu stačia 3. Nikto sám nemá celý kľúč. Voliteľné namiesto A. | Community, Enterprise |
| C · KMS | Kľúč obalí AWS alebo Azure KMS; zálohu a dostupnosť rieši poskytovateľ. | Enterprise |

- **Kontrolná hodnota:** databáza ukladá odtlačok kľúča (nie kľúč), aby server pri obnove overil, že zadaný kľúč alebo zložené časti sú správne.
- **Obnova:** `envguard-server recover` na novom serveri načíta kľúč alebo časti, overí kontrolnú hodnotu a až potom spustí vault. Zapíše sa do auditu.
- **Skúška obnovy:** admin raz za čas (pripomienka napr. každých 6 mesiacov) zadá kľúč alebo časti a server len overí, že sedia – bez akejkoľvek zmeny. Obrazovka Systém ukazuje dátum poslednej úspešnej skúšky.
- **Pravidlo:** kľúč ani jeho časti nikdy nie sú v zálohe databázy, v logoch ani v exporte organizácie.

**Napojenie na manifest a sync**

```ts
PAYMENT_API_KEY: e.string().regex(/^sk_(live|test)_/)
  .fromVault('payments/gateway')        // cesta vo vaulte, hodnota podľa prostredia
```

- `sync` si s deploy tokenom (rozsah `vault:read` len pre dané prostredie) vyžiada hodnotu a zapíše ju do `.env`. Ak vo vaulte chýba, spýta sa operátora ako doteraz.
- Vygenerované secrets (napr. `APP_KEY`) sa môžu voliteľne uložiť aj do vaultu ako záloha pre prípad straty servera.
- Pri zmene hodnoty vo vaulte web ukáže, ktoré prostredia majú starú verziu (porovnanie odtlačkov), a ponúkne príkaz na sync.

**Funkcie vaultu**

- Verzie každej hodnoty s návratom na predchádzajúcu.
- Zobrazenie hodnoty vo webe len po opätovnom overení (2FA alebo passkey), na 30 s, s auditom „kto a kedy zobrazil“. Kopírovanie bez zobrazenia.
- Upozornenie na staré kľúče a pripomienka rotácie – budúca funkcia, príde spolu s rotáciami.
- **Bezpečné odovzdanie cez UI:** jednorazový odkaz s platnosťou (napr. 24 h, 1 zobrazenie). Hodnota sa zašifruje v prehliadači a kľúč je len v časti URL za `#`, takže server ho nikdy nevidí. Opačný smer – „požiadavka na secret“ – pošle externému dodávateľovi odkaz, cez ktorý kľúč vloží priamo do vaultu.

| Funkcia vaultu | Community | Enterprise |
| --- | --- | --- |
| Šifrované uloženie, verzie, `fromVault` v sync | áno | áno |
| Jednorazové odkazy na zdieľanie a požiadavky na secret | áno | áno |
| Koreňový kľúč v KMS / HSM | – | áno |
| Schvaľovanie prístupu k produkčným secrets | – | áno |
| Automatická rotácia cez API poskytovateľa | – | áno |
| Externý vault ako zdroj (Infisical, HashiCorp Vault, 1Password Connect) | – | áno |

**Jednorazové odoslanie súboru alebo kľúča (EnvGuard Send)**

Nahráš certifikát, kľúč alebo text, pošleš odkaz a príjemca si obsah zobrazí alebo stiahne práve raz. Server po celý čas drží len zašifrované dáta, ktoré nevie prečítať.

1. Prehliadač odosielateľa vygeneruje náhodný 256-bit kľúč a cez WebCrypto (AES-256-GCM) zašifruje súbor aj jeho názov a typ.
2. Na server ide len ciphertext s nastavením: platnosť (1 h – 7 dní), počet otvorení (predvolene 1), voliteľné heslo.
3. Odkaz má tvar `https://envguard.firma.sk/s/7Qk2…#k=Zx9…`. Časť za `#` prehliadač nikdy neposiela na server, takže kľúč server nevidí.
4. Príjemca otvorí stránku a klikne na „Zobraziť“. Až toto kliknutie (POST) atomicky „spotrebuje“ odkaz v databáze (`UPDATE … WHERE views_left > 0`), vráti ciphertext a server ho hneď zmaže.
5. Prehliadač príjemcu obsah dešifruje a ponúkne stiahnutie. Druhé otvorenie ukáže „Odkaz už bol použitý“.

- **Náhľady v Slacku, Teams a Outlooku:** tieto nástroje odkaz automaticky otvoria kvôli náhľadu. Preto samotné načítanie stránky odkaz nespotrebuje – až tlačidlo. Inak by si príjemca našiel už „spotrebovaný“ odkaz.
- **Heslo navyše:** kľúč sa ešte raz zašifruje kľúčom odvodeným z hesla (Argon2id). Heslo sa posiela iným kanálom, napr. SMS alebo telefonicky, takže samotný odkaz na otvorenie nestačí.
- **Notifikácia a zrušenie:** odosielateľ dostane správu, keď bol odkaz otvorený (čas a krajina). Do otvorenia ho môže kedykoľvek zrušiť.
- **Limity:** súbor do 10 MB, nespotrebované odkazy sa po expirácii zmažú automaticky. Audit ukladá len kto, komu a kedy – nikdy obsah.
- **Z CLI:** `envguard send cert.pem --expires 24h --views 1` vypíše odkaz. Opačný smer `envguard request` pošle odkaz, cez ktorý ti niekto súbor bezpečne nahrá.
- **Enterprise:** politiky (maximálna platnosť, povinné heslo, povolené domény príjemcov, otvorenie len po prihlásení cez SSO).
- **Hranica riešenia:** jednorazový odkaz zabráni opakovanému použitiu a úniku starého odkazu z mailu či chatu. Nezabráni tomu, aby si príjemca obsah po otvorení uložil – to žiadna technika nevie.

**Certifikáty a súkromné kľúče**

Certifikát (`.crt`, verejná časť) nie je tajomstvo. Tajomstvom je len súkromný kľúč. Send ich preto rozlišuje už v prehliadači, ešte pred šifrovaním a nahraním.

- **Detekcia:** ak obsah obsahuje `-----BEGIN PRIVATE KEY-----`, `BEGIN RSA PRIVATE KEY`, `BEGIN EC PRIVATE KEY` alebo je to `.pfx`/`.p12`, Send ho označí ako súkromný kľúč.
- **Automatické sprisnenie:** pri súkromnom kľúči sa vynúti heslo navyše, jedno otvorenie a platnosť najviac 24 h. V Enterprise to určuje politika organizácie.
- **Odporúčanie CSR:** pri súkromnom kľúči sa zobrazí tip, že bezpečnejšie je necháť príjemcu vygenerovať kľúč a žiadosť o certifikát (CSR) na jeho serveri. Späť sa potom posiela len podpísaný certifikát, ktorý tajný nie je.
- **Odporúčanie .pfx:** ak kľúč poslať treba, Send ponúkne zabaliť ho do heslom chráneného `.pfx`. Aj súbor, ktorý ostane v priečinku Stiahnuté, je tak bez hesla nepoužiteľný.
- **Pokyny pre príjemcu:** po stiahnutí stránka ukáže krátky postup – nahrať kľúč na server s právami 0600 a zmazať ho zo Stiahnutých.
- **Ak kľúč unikne:** jediná skutočná náprava je certifikát zrušiť a vydať nový. To Send nevie urobiť za teba, len to pripomenie.

**Dôležitá zmena oproti pôvodnému návrhu:** server sa tým stáva cieľom útočníkov, pretože drží skutočné kľúče. Treba zapínať vault per projekt (nie pre všetky naraz), držať koreňový kľúč mimo záloh databázy a server ideálne sprístupniť len cez VPN. Treba tiež zvážiť, či vlastný vault dáva zmysel oproti napojeniu na existujúci open-source riešenie – rozhranie `VaultProvider` umožní oboje.

## Riziká a otvorené otázky

Najväčšie riziko je rozsah: fáza 3 (server, tokeny, audit, web) je práce viac než fázy 1 a 2 dokopy a začína sa prekrývať s hotovými nástrojmi ako Infisical, Doppler či HashiCorp Vault. Tie však držia hodnoty centrálne. Odlišnosť EnvGuardu je, že hodnoty ostávajú na serveroch – vault preto ostáva voliteľný a nesmie sa stať podmienkou základného workflow.

| Riziko | Dopad | Opatrenie |
| --- | --- | --- |
| Diff nerozozná premenovanie | Stratí sa hodnota, operátor ju zadáva znova alebo vznikne nový secret | Migrácie `rename` v manifeste; `check` ich ukáže ako samostatný stav |
| Exotický `.env` (viacriadkové, interpolácia) | Poškodený súbor na produkcii | CST parser, roundtrip testy, neznáme riadky sa nemenia, vždy záloha |
| Dva deploye naraz | Prepísané zmeny jedného z nich | `.env.lock` + kontrola etagu pred zápisom |
| Sync v CI čaká na vstup | Zaseknutý deploy | Detekcia TTY, `--non-interactive`, `needsInput` v `check --json` |
| Aplikácie mimo JS/TS | Nástroj sa nedá použiť na PHP/WordPress projekty | `env.schema.yaml` ako jediný zdroj schémy (vyriešené) |
| Server bez Node.js | CLI sa nedá spustiť priamo na serveri | Jeden spustiteľný súbor (Bun `--compile` alebo Node SEA) |
| Rozpad scope vo fáze 3 | Projekt sa nedokončí | MVP = fáza 1 + 2 + lokálne `envguard ui`; server až po nasadení na prvý reálny projekt |

**Prijaté rozhodnutia**

| Dátum | Rozhodnutie | Dôsledok pre návrh |
| --- | --- | --- |
| 26. 11. 2026 | Záloha koreňového kľúča: A obnovovací balík, voliteľne B delenie na časti, v Enterprise aj C KMS | Vault sa zapne až po potvrdenej zálohe. Kontrolná hodnota kľúča v DB, príkaz envguard-server recover a pravidelná skúška obnovy sú súčasťou fázy F3v. |
| 26. 11. 2026 | Zápis predvolených hodnôt si vyberá používateľ | defaults = write \| skip v .envguardrc pre každý profil, predvolene write. Značka # envguard:default umožní neskôr aktualizovať nezmenené predvolené hodnoty. |
| 26. 11. 2026 | Základ dátového modelu: UUIDv7, organization\_id v každej tabuľke, audit log rozdelený po mesiacoch | Platí od prvej migrácie. Migrácie len dopredu, expand/contract, bez PG enumov; postup v sekcii Migrácie databázy. |
| 26. 11. 2026 | Databáza len PostgreSQL | SQLite sa nepodporuje. Self-hosted inštalácia cez docker compose s pripraveným PostgreSQL; relácie, rate limiting aj fronty úloh v PostgreSQL, bez Redisu. Súbory zo Sendu cez BlobStore, nie v databáze. CLI a envguard ui databázu nepotrebujú. Zálohy databázy oddelene od koreňového kľúča vaultu. |
| 26. 11. 2026 | Drivery file aj ssh v fáze 2 | Najprv file, hneď potom ssh s rovnakou logikou zápisu ako shell skript na serveri. Na serveri sa nič neinštaluje; kde chýba flock (macOS), zámok cez mkdir. |
| 26. 11. 2026 | Vlastný vault | Vault je súčasťou produktu, nie integrácia. Kryptografia cez libsodium (XChaCha20-Poly1305), žiadna vlastná. Rotácie zatiaľ neriešime – čaká nás to neskôr (pozri otázky nižšie). Pred predajom treba externý penetračný test a postup obnovy koreňového kľúča. |
| 26. 11. 2026 | Zatiaľ self-hosted, neskôr aj cloud | Súbory (Send, zálohy) a kľúče idú cez rozhrania `BlobStore` a `KeyProvider`, aby cloud nevyžadoval prepis. |
| 26. 11. 2026 | Schéma len v YAML | `env.schema.yaml` je jediný zdroj schémy pre všetky jazyky. Pre TypeScript generuje typy a validátor príkaz envguard codegen; Zod DSL sa nerobí. |
| 26. 11. 2026 | Formát manifestu: čo najflexibilnejší a zároveň jednoduchý | Povinné sú len `key` a `kind`, zvyšok voliteľný s rozumnými predvolenými hodnotami. Rozdiely podľa prostredia a pole `source` (vault) sú v1. Neznáme polia sa ignorujú. |
| 26. 11. 2026 | EnvGuard bude produkt, neskôr aj na predaj | Dátový model má od začiatku entitu `organization` (aj keď zatiaľ jedna). Enterprise kód žije v `ee/` od prvého commitu. Treba zvoliť licenciu jadra a pred verejným vydaním overiť názov a ochrannú známku. |

**Otázky na rozhodnutie**

- [x] Sú všetky cieľové aplikácie v TypeScripte, alebo treba hneď vo fáze 1 aj `env.schema.yaml`?
- [x] Kde beží CLI pri deployi – na stanici operátora (cez `ssh` driver) alebo priamo na serveri (`file` driver)?
- [x] Zapisovať predvolené hodnoty do `.env` explicitne, alebo ich nechať len v schéme a aplikácii?
- [x] Potrebuje schéma rozdiely podľa prostredia (napr. `SENTRY_DSN` povinné len v `prod`)?
- [ ] Pracuje sa len s jedným `.env`, alebo aj s vrstvami `.env` + `.env.local` + `.env.production`?
- [ ] Majú sa vo v1 ukladať šifrované stavy prostredí na serveri, alebo stačia maskované snapshoty?

* [ ] **Neskôr vyriešiť rotácie vo vaulte:** (1) rotácia kľúča projektu – prebalenie hodnôt bez výpadku, (2) výmena koreňového kľúča (záloha a obnova sú už rozhodnuté), (3) automatická rotácia secretov cez API poskytovateľov (Enterprise), (4) pripomienky starých kľúčov. Návrh dát musí už teraz umožniť viac verzií kľúča projektu (pole `key_version` pri každej hodnote).

## Technologický stack a plán fáz

Celý projekt v TypeScripte; použiteľné MVP vznikne po fázach 1 a 2, zhruba za 5–7 týždňov práce jedného vývojára (odhad).

| Oblasť | Voľba | Prečo |
| --- | --- | --- |
| Jazyk a runtime | TypeScript, Node.js LTS | Jeden jazyk pre všetky balíky; schéma je jazykovo nezávislý YAML |
| Monorepo | pnpm workspaces | Jednoduché zdieľanie `core` medzi balíkmi |
| CLI | `citty` alebo `commander`, `@clack/prompts`, `picocolors` | Prehľadné interaktívne výbery šípkami a validácia priamo pri vstupe |
| Distribúcia CLI | npm balík + samostatný spustiteľný súbor (Bun `--compile`) | Funguje aj na serveri bez Node.js |
| Server | Hono alebo Fastify, Drizzle ORM, PostgreSQL | Ľahký, typový, dá sa nasadiť ako jeden kontajner |
| Web | React + Vite + Tailwind | `core` beží priamo v prehliadači, diff sa nepočíta inak než v CLI |
| Testy | Vitest, fast-check pre roundtrip parsera, zbierka reálnych `.env` súborov | Parser je najrizikovejšia časť |

| Fáza | Odhad | Obsah |
| --- | --- | --- |
| F1 · Core | 2–3 týždne | YAML schéma, manifest, CST parser .env, diff, migrácie, secrets |
| F2 · CLI | 3–4 týždne | init, export, codegen, check, sync, diff · drivery file + ssh |
| **Brána MVP** | | prvý reálny deploy · check + sync v bash skripte |
| F2b · Lokálne UI | 2 týždne | envguard ui · Release Diff · Inspector v lokálnom režime |
| F3 · Server a web | 4–6 týždňov | register, 2FA, roly, tokeny, audit, snapshoty, migrácie DB |
| **Brána Pred vaultom** | | záloha kľúča (balík / 3 z 5 / KMS) a skúška obnovy hotové |
| F3v · Vault a Send | 5–7 týždňov | libsodium, verzie, source: vault v sync, zobrazenie s 2FA, Send |
| F4 · Enterprise | 3–4 týždne | SSO (OIDC), SCIM, roly podľa prostredia, licencia, KMS |
| **Brána Pred predajom** | | externý pentest · licencia jadra · kontrola názvu |
| Neskôr | | rotácie kľúčov, SAML, cloud, import z iných nástrojov |

Oproti pôvodnému plánu pribudla fáza 2b: lokálne `envguard ui` dodá Release Diff aj Inspector bez servera. Server (F3) príde hneď po MVP, keďže EnvGuard bude produkt.

Lokálne účty s 2FA a roly (Community) sú súčasťou fázy 3. SSO, SCIM, roly per prostredie a licenčný kľúč tvoria samostatnú fázu F4 · Enterprise, odhadom 3–4 týždne. Medzi serverom a Enterprise je nová fáza F3v · Vault a Send (5–7 týždňov) – pred ňou musí byť navrhnutý postup zálohy a obnovy koreňového kľúča. Spolu 19–26 týždňov do predajnej verzie; pred predajom ešte externý penetračný test.
