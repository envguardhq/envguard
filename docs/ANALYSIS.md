# EnvGuard – technická analýza

Nov 25, 2026 · @Fero · aktualizované 26. 11. 2026 podľa implementácie F1–F3v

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
  C -->|API| F[Web UI<br/>Release Diff · Schema · Inspector]
  D[Deploy skript bash] -->|volá| E
  E -.->|lokálne| F
  G[.envguardrc<br/>profily, register, tokeny] -->|konfigurácia| E
  E --> H[EnvStoreDriver<br/>file · ssh · api]
  H -->|zápis| I[.env na serveroch<br/>hodnoty, zálohy, zámok]
```

CLI je jediná časť, ktorá sa dotýka hodnôt v `.env`; register a web pracujú len so schémou, prípadne s maskovanými snapshotmi. Prerušovaná šípka je lokálny režim `envguard ui`.

| Balík | Obsah | Závislosti |
| --- | --- | --- |
| `@envguardhq/core` | Parser a validátor YAML schémy, codegen pre TypeScript, typy manifestu, CST parser `.env`, diff engine, migrácie, generátor secrets | `yaml` (YAML 1.2); žiadne I/O, beží aj v prehliadači |
| `@envguardhq/cli` | Príkazy `init`, `export`, `codegen`, `schema lint`, `check`, `sync`, `diff`, `config`, `send`, `login`, `ui`; loader `.envguardrc`; drivery `file` a `ssh` (neskôr `api`) | core, `@clack/prompts`, `picocolors`, libsodium (len `send`) |
| `@envguardhq/web` | React aplikácia (jeden bundle pre lokálny aj tímový režim): Release Diff, Schema Inspector, Environment Inspector, Vault, Send, používatelia, tokeny, audit, systém | core, libsodium (len Send), `@simplewebauthn/browser` |
| `@envguardhq/server` | REST API, používatelia a roly, tokeny, audit, snapshoty, vault, Send; servíruje aj web; príkaz `envguard-server` (`migrate`, `create-admin`, `create-project`, `create-token`, `seed-demo`, `recover`, `reset-2fa`, `serve`) | core, Hono, Drizzle + `pg`, libsodium, `@node-rs/argon2`, `otpauth`, `@simplewebauthn/server`, `shamir-secret-sharing` |

## Schéma (env.schema.yaml) a manifest

Jediným zdrojom pravdy je súbor `env.schema.yaml` v repozitári aplikácie. Funguje rovnako pre PHP, WordPress aj Node. Pri release builde z neho `envguard export` vyrobí nemenný manifest `env.manifest.json` pre danú verziu.

Povinné sú len názov premennej a `kind`. Všetko ostatné je voliteľné s rozumnými predvolenými hodnotami, takže jednoduchá premenná má dva riadky a zložitosť sa pridáva len tam, kde je potrebná.

```yaml
# env.schema.yaml
$schema: https://envguardhq.github.io/envguard/schema/v1.json   # = schema/envguard-schema-v1.json z repa; dopĺňanie a kontrola priamo vo VS Code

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
  description: |                         # voliteľný popis pre web a JSDoc
    Kľúč k platobnej bráne Stripe. Ostrý kľúč len v prod, inde sk_test_.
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
| `generate` | pri `secret` | `hex:N`, `base64:N`, `base64url:N` (N bajtov), `alnum:N` (N znakov), `uuid` – napr. `base64:32` |
| `label`, `hint`, `placeholder` | nie | Texty pre sync a web |
| `description` | nie | Neprázdny viacriadkový obyčajný text (bez Markdownu) o tom, čo premenná robí; zobrazí ho Schema Inspector a `codegen` ho dá do JSDoc. Nie je v override `env`. Je súčasťou manifestu, a teda aj jeho `sha256` – zmena samotného popisu je nová verzia; publikuj CLI, ktoré pole pozná (staršie CLI ho zahodí a vyrobí iný hash, druhý publish dostane 409) |
| `env` | nie | Prepisy pre konkrétne prostredie |
| `source` | nie | `vault:<cesta>` – hodnota z vaultu |
| `since`, `deprecated` | nie | Verzia pridania alebo zastarania |

Kľúče začínajúce `$` sú rezervované pre EnvGuard (`$schema`, `$migrations`), takže nikdy nekolidujú s názvom premennej. Názvy `__proto__`, `constructor` a `prototype` schéma odmietne (SEC-18: v JS by kolidovali s prototypom objektu); `vars` v schéme aj manifeste sú objekty bez prototypu.

**TypeScript projekty** nepotrebujú vlastnú schému v kóde. `envguard codegen --lang ts --out src/env.ts` z YAML vygeneruje typy a validátor, takže aplikácia dostane typovo bezpečný objekt a pri štarte zlyhá so zrozumiteľnou chybou. PHP projekty môžu pri štarte volať `envguard check --profile local`; generátor pre PHP príde neskôr.

**Pasce YAML a ich riešenie**

- Parser podľa YAML 1.2 (knižnica `yaml`), v ktorom `no` alebo `on` nie sú automaticky boolean.
- JSON Schema pre editor označí chybu už pri písaní.
- `envguard schema lint` v CI upozorní na riskantné neuvodzovkové hodnoty (napr. `08`, `1e3`, `yes`).

**Manifest a verziovanie**

- Manifest je skompilovaná schéma v JSON + `project` (plné meno projektu, `acme/project-one` alebo holé `project-one`; formát manifestu sa nezmenil – je to ľubovoľný reťazec, mení sa len jeho význam), `version`, `gitSha`, `createdAt`, `sha256` a kumulatívne migrácie zo všetkých predchádzajúcich verzií.
- `sha256` je SHA-256 (hex) kanonického JSON manifestu (kľúče zoradené rekurzívne) bez polí `sha256` a `createdAt`, takže opätovný build tej istej verzie dá rovnaký hash. Migrácie sú v manifeste zoradené podľa semver `since`.
- Pre danú verziu je nemenný. Druhý publish tej istej verzie s iným obsahom register odmietne.
- Verzie sa radia podľa semver, nie abecedne – `1.30` je novšia ako `1.4`.
- Diff 1.2 → 1.30 porovnáva dva koncové manifesty, migrácie sa aplikujú v poradí všetkých medziverzií.
- **Dopredná kompatibilita:** `manifestVersion` je verzia formátu. CLI neznáme polia ignoruje a odmietne len manifest s vyššou hlavnou verziou formátu, takže formát sa dá rozširovať bez rozbitia starých inštalácií.
- **Tvar manifestu (SEC-15):** `parseManifest` v core (CLI, server, web rovnako) odmietne manifest, ktorého `version` nie je platná verzia, názvy premenných nie sú platné/rezervované, premenná nie je objekt s textovým `kind`, alebo migrácia nemá platné `since` a názvy v `rename`/`to`/`remove`. Neznáme polia ostávajú povolené (rozhodnutie 3). Text z manifestu sa do `.env` zapíše vždy len ako jeden riadok.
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
- Jednoduché a dvojité úvodzovky, escape v dvojitých `\n \r \t \" \\ \$ \``, viacriadkové hodnoty (PEM kľúče). Pri zápise do dvojitých úvodzoviek EnvGuard escapuje aj `$` a `` ` `` (SEC-19), aby `.env` načítaný cez `source`, docker compose alebo dotenv-expand nič nerozbalil ani nespustil.
- Inline komentár `KEY=value # poznámka` len pri hodnote bez úvodzoviek.
- Interpolácia `${OTHER}` – EnvGuard ju nerozbaľuje, uchová text tak, ako je (`\$` je escape, nie interpolácia).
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

1. Získať zámok, aby nebežali dva deploye naraz: adresár `<súbor>.lock.d` (`mkdir` je atomický na každom systéme). *Spresnené 29. 11. 2026: `flock` na `<súbor>.lock` driver `ssh` už nepoužíva – nad výhradným `mkdir` nič nepridal a otváral predvídateľné meno, cez ktoré sa dal podstrčiť symlink.* Driver `file` dá do adresára súbor vlastníka (`owner.<náhodný token>`); zaseknutý zámok starší ako 10 min prevezme premenovaním tohto súboru (vyhrá len jeden beh) a uvoľní len vlastný zámok (SEC-22). Pri `ssh` sa zaseknutý zámok zatiaľ odstraňuje ručne (`rm -r <súbor>.lock.d`).
2. Prečítať súbor a zapamätať si jeho SHA-256 ako `etag`.
3. Tesne pred zápisom overiť, že `etag` sedí – ak nie, niekto súbor medzitým zmenil a zápis sa zastaví. Driver `ssh` súbor pred zápisom znova prečíta a porovná `etag` na klientovi; skript na serveri (bez nástroja na SHA-256) potom pod zámkom porovná aktuálny súbor bajt po bajte s prečítaným textom.
4. Vytvoriť zálohu `.env.bak.20261125T224100Z` cez `cp -p` (zachová práva a vlastníka).
5. Zapísať do dočasného súboru v tom istom adresári, `fsync`, potom `rename` – atomická výmena, nikdy nevznikne polovičný `.env`. Dočasný súbor aj zálohu vytvorí driver výhradne – existujúce meno ani symlink sa nepoužije (`file`: `COPYFILE_EXCL`, temp s `wx`; `ssh`: `noclobber` a kontrola, že nejde o symlink). Dočasný súbor má náhodnú príponu od klienta, záloha meno `.env.bak.<ts>` (pri obsadenom mene `-<n>`). Iný používateľ servera tak nemôže vopred podstrčiť symlink ani súbor (SEC-17).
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
| `ssh` | `ssh host 'cat path'` | `ssh host` so skriptom: lock, kontrola obsahu bajt po bajte, `cp -p`, výhradne vytvorený temp + `sync` + `mv` | Použije systémový `ssh` – číta `~/.ssh/config`, agenta, ProxyJump aj `known_hosts`; volitelné `sudo -u app`. Na serveri len POSIX: vstavané príkazy `sh`, `cat`, `cp -p`, `mv`, `rm`, `mkdir`, `rmdir`; `sync` len ak existuje. Host len z povolených znakov `A-Za-z0-9_.@:%[]-`, nezačína `-` (SEC-21) |
| `api` | `GET /envs/:env/state` | `PUT` s `If-Match: etag` | Len ak server ukladá šifrované stavy; dá sa odložiť |

**Prečo systémový `ssh` namiesto knižnice `ssh2`:** operátor už má nastavené kľúče a jump hosty pre bash deploy. EnvGuard sa potom správa presne ako jeho skripty a nepotrebuje vlastnú konfiguráciu SSH. OpenSSH klient je súčasťou Windows 10/11, takže to funguje aj z Windows stanice.

Celý zápis cez SSH je jeden príkaz na vzdialenej strane (lock + kontrola + záloha + výmena), takže pri výpadku spojenia uprostred zostane starý `.env` nepoškodený.

## Kaskádová konfigurácia .envguardrc

Formát INI ako `.npmrc` – je známy a dá sa upravovať v bashi. Hodnoty sa spájajú po jednotlivých kľúčoch, nie po celých súboroch, takže používateľ môže prepísať napríklad len `host` profilu `prod`.

| Priorita | Zdroj | Typický obsah |
| --- | --- | --- |
| 1 (najvyššia) | CLI parametre `--profile`, `--to`, `--registry` | Konkrétny deploy |
| 2 | Premenné `ENVGUARD_PROFILE`, `ENVGUARD_TOKEN`, `ENVGUARD_REGISTRY` | CI a bash skripty |
| 3 | `.envguardrc.local` vedľa projektového `.envguardrc` (v `.gitignore`; ak obsahuje token, práva 0600) | Osobné prepisy projektu (napr. SSH `host`), voliteľne tokeny |
| 4 | `./.envguardrc` (hľadá sa smerom hore po koreň gitu) | Projekt, profily, URL registra – bez tajomstiev |
| 5 | `~/.envguardrc` s právami 0600 | Tokeny |
| 6 | Predvolené hodnoty CLI | – |

`project` je plné meno projektu: `project = acme/project-one` (zákazník a projekt, oddeľovač `/`, bez predpony) alebo holé `project = shop`; rovnako `envguard export --project acme/project-one`. Staré holé meno funguje ďalej, kým je jednoznačné (pre volajúceho, ktorý má oprávnenie cesty globálne – osobný token vždy, lebo granty preň neplatia; deploy token ním nájde svoj projekt vždy, pozri „Meno projektu `:p`“); keď ho server pozná pod iným menom, CLI raz za beh vypíše na stderr `warning: project shop is now acme/shop – set project = acme/shop in .envguardrc` (nikdy na stdout ani do `--json`).

```ini
# ./.envguardrc – v gite
project  = shop-backend
registry = https://envguard.firma.sk/
manifest = ./dist/env.manifest.json   ; použije sa, ak je to požadovaná verzia (alebo bez --to); iné verzie z registra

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
# ~/.envguardrc – chmod 600 (zapisuje envguard login)
//envguard.firma.sk/:_authToken = egp_7Fq…
```

```ini
# ./.envguardrc.local – mimo gitu (envguard init ho pridá do .gitignore)
[profile.prod]
host = fero@app1.firma.sk
```

Token sa vyberá v poradí: `ENVGUARD_TOKEN` (CI) → `//host/cesta/:_authToken`, ktorého cesta je najdlhšou zhodou s URL registra → starší tvar `token = …`.

**Ochranné pravidlá**

- `_authToken` v projektovom `.envguardrc` je chyba, nie varovanie – súbor ide do gitu.
- `~/.envguardrc` širší než 0600 vypíše varovanie ako `ssh` pri kľúčoch (na Windows sa kontrola preskakuje).
- `envguard config list --show-origin` ukáže každú výslednu hodnotu aj súbor, z ktorého pochádza – rýchla diagnostika „prečo sa to pripája inam“.

## CLI príkazy

Každý príkaz má čitateľný výstup pre človeka; `check`, `diff` a `config list` majú navyše `--json` pre skripty. Exit kódy rozlišujú „treba sync“ od „niečo je rozbité“, aby skript vedel, čo má urobiť.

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
| 9 | Vydanie čaká na schválenie (Enterprise, štyri oči) | Zastaví deploy alebo počká a skúsi znova |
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
3. Vygeneruje chýbajúce `secret` premenné (Web Crypto `crypto.getRandomValues`; formáty `hex`, `base64`, `base64url`, `alnum`, `uuid`).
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
  3|4) envguard sync --profile prod --to "$VERSION" ;;   # interaktívne; v CI: --confirm prod --non-interactive --answers …
  9)   echo "vydanie čaká na schválenie (Enterprise) – schváľ vo webe, potom deploy znova" >&2; exit 1 ;;
  *)   echo "envguard zlyhal (kód $rc)" >&2; exit 1 ;;
esac

# ... pokračovanie pôvodného deployu
```

**Príkaz `login`** uloží token do `~/.envguardrc` (`//host/:_authToken`, práva 0600) po overení cez `GET /api/v1/whoami`. V Community si vývojár vytvorí osobný token vo webe (Tokeny → Osobný) a vloží ho do terminálu alebo cez stdin. **Enterprise:** `envguard login --device` ukáže kód (8 písmen bez samohlások, platnosť 10 min) a adresu `<ENVGUARD_PUBLIC_URL>/device`; používateľ sa prihlási do webu (aj cez SSO), skontroluje názov a IP zariadenia a potvrdí s opätovným overením. CLI si token vyzdvihne raz (dotazovanie podľa RFC 8628: `authorization_pending`, `slow_down`, `expired_token`, `access_denied`). Používateľ s rolou `none` kód nepotvrdí (403 `cli_role_none`). Token je bežný osobný `egp_` s rozsahmi globálnej roly okrem `vault:read`, platnosť 90 dní, audit `token.create` s `key = device`. Nesprávne kódy sú obmedzené na 10 na používateľa; čakajúce prihlásenia sú v pamäti servera (jedna inštancia; s HA do tabuľky). Pre stroje sa token odovzdá cez `ENVGUARD_TOKEN` a nikam sa neukladá.

**Príkaz `schema lint`** (`envguard schema lint [--strict]`) overí `env.schema.yaml` a upozorní na riskantné neuvodzovkové hodnoty a na override `env.<name>`, ktorého názov nezodpovedá prostrediu žiadneho profilu v `.envguardrc` (rovnaké varovanie dá aj `check`; QA-04); s `--strict` skončí kódom 5, chyby schémy kódom 2.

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
| `POST /api/v1/tokens`, `DELETE /api/v1/tokens/:id` | Správa PAT a deploy tokenov | rola Maintainer alebo Admin + čerstvé 2FA *(analýza pôvodne: admin – pozri Návrhy na schválenie)* |
| `GET /api/v1/projects/:p/envs` | Prostredia s posledným snapshotom | `env:read` |
| `GET /api/v1/projects/:p/fingerprint-key?env=E` | Kľúč odtlačkov **jedného prostredia** pre CLI, odpoveď `{ key, env }` (každé čítanie v audite); token viazaný na prostredie dostane len svoje | `env:report` |
| `POST /api/v1/projects/:p/reveals` | Záznam `--reveal` z CLI pred zobrazením | prístup k projektu |
| `GET /api/v1/projects/:p/vault/values?env=&path=` | Hodnoty z vaultu pre `sync` | `vault:read`, len token viazaný na to prostredie |
| `GET /api/v1/projects/:p/vault/exists?env=&path=` | Či hodnota existuje (pre `check`, bez hodnôt) | `vault:read`, viazaný na prostredie |
| `GET /api/v1/whoami` | Kto volá (pre `envguard login`) | ľubovoľný token / relácia |
| `GET /api/v1/projects/:p/environments` | Známe prostredia projektu (snapshoty ∪ vault ∪ tokeny) pre výber prostredia vo webe | len relácia webu, rola s `vault:read` alebo `tokens:manage` |

Web (relácia s cookie a CSRF) používa navyše `/api/v1/auth/*` (prihlásenie, TOTP, passkeys, opätovné overenie), `/api/v1/projects`, `/api/v1/users`, `/api/v1/audit`, `/api/v1/system`, `/api/v1/license` (Enterprise build), `/api/v1/vault/*` a `/api/v1/send`. Verejné sú len prihlásenie a stránka príjemcu Sendu (`/api/v1/s/:id/meta`, `/open`).

**Meno projektu `:p` (1. 12. 2026, `docs/superpowers/specs/2026-12-01-customer-namespaces-design.md`).** `:p` je plné meno `<zákazník>/<projekt>` (alebo holé `<projekt>` bez zákazníka) ako **jeden** segment URL kódovaný `encodeURIComponent` (`acme%2Fproject-one`); tvar s dvomi segmentmi sa nepodporuje. Každá odpoveď cesty projektu nesie hlavičku `EnvGuard-Project: <kanonické meno>`. Zoznamy projektov majú navyše `ref` (plné meno), polia `project` v odpovediach nesú plné meno, náhľad presunu pridáva `newRef`; `POST /api/v1/projects` ostáva so vstupom `slug` (krátky) + `customer`. Export auditu do SIEM nemení formát (`project` je krátky slug, `customer` zvlášť; `customer` je zákazník udalosti, inak súčasný zákazník projektu – rovnaké slugy dvoch zákazníkov sa tak dajú rozlíšiť). Holé meno, ktoré nepatrí projektu bez zákazníka, je alias: platí len pre volajúceho, ktorý má oprávnenie danej cesty globálne (nie len cez grant – `ctx.project`: `wanted.some((x) => principal.permissions.has(x))`; pri `POST /api/v1/tokens` globálne `tokens:manage`), a pre deploy token, ktorý ho vždy preloží na svoj projekt, a to kým jeho slug nesie práve jeden projekt zákazníka; viac takých projektov → 409 `project_ambiguous` (zákazníkov nevymenuje) na cestách `:p` aj pri mene v tele či dotaze (`POST /api/v1/tokens`, `/api/v1/audit?project=`, granty). Kto má oprávnenie cesty len z grantu (Enterprise, napr. rola `none`, ale aj globálny Viewer s grantom Maintainer pri ceste s `vault:write`), alias nedostane: musí zadať plné meno (web ho posiela vždy), holé meno projektu zákazníka je preňho rovnaká 403 ako neznámy projekt – inak by z odpovede zistil, či rovnaký slug má aj iný, preňho neviditeľný zákazník. Projekt bez zákazníka `x` sa nedá založiť, presunúť ani premenovať, kým existuje `<zákazník>/x` (409 `project_name_taken_by_alias`), takže holé meno nikdy potichu nezmení cieľ. Založenie, presun, premenovanie aj zmazanie projektu bežia pod zámkom organizácie (`lockProjectNames`, `pg_advisory_xact_lock`) – kontrola mena a zápis, aby medzi kontrolou a zápisom nevznikol `<zákazník>/x`. Neplatný slug zákazníka (napr. v `?customer=`) je neexistujúci zákazník (404 `customer_not_found`; filter schvaľovaní vráti prázdny zoznam), nie 500. CLI vypíše varovanie o novom mene len vtedy, keď je meno z hlavičky `EnvGuard-Project` platné plné meno.

**Reverzná proxy musí `%2F` prepustiť nezmenené.** Apache: `AllowEncodedSlashes NoDecode` (s `ProxyPass` bez dekódovania); nginx: `proxy_pass http://127.0.0.1:8080;` bez časti URI (s `proxy_pass …/` nginx `%2F` dekóduje). Pri proxy, ktorá ho dekóduje, požiadavka pre `acme/x` minie cesty projektu a skončí 404 – buď stránkou proxy bez JSON, alebo všeobecnou 404 servera s kódom `not_found` (vlastné 404 ciest nesú konkrétny kód, napr. `project_not_found`); CLI na takú 404 pre meno s `/` pridá radu o nastavení proxy namiesto holého „manifest not found“.

**Dátový model (PostgreSQL)**

- `projects` – id, slug (unikátny v rámci zákazníka a medzi projektmi bez zákazníka – index `projects_org_customer_slug`, migrácia `0019`; plné meno sa neukladá, počíta sa), názov, `fingerprint_key` (náhodný kľúč projektu; nikdy neopustí server, odvodzujú sa z neho kľúče prostredí – pozri Bezpečnosť → Odtlačky). Migrácia `0008` ho jednorazovo vymenila (starý dostal každý token s `env:report`).
- `manifests` – projekt, verzia, JSON (tak, ako bol zverejnený), sha256, git sha, kto publikoval, kedy. Unikátne (projekt, verzia). Verzie sa zatiaľ zoraďujú podľa semver v pamäti; stĺpec s triediacim kľúčom príde so stránkovaním.
- `tokens` – typ (PAT / deploy), hash tokenu (nikdy nie token), rozsahy, projekt a prostredie, expirácia, posledné použitie.
- `snapshots` – prostredie, verzia, hostiteľ, pre každý kľúč stav (`set`/`empty`/`missing`) a HMAC odtlačok; `fingerprint_scheme` (1 = starý kľúč projektu, 2 = kľúč prostredia, rovnako vo `vault_values`). Hodnoty sa zatiaľ neposielajú ani pri ne-secret premenných (server odmietne každé iné pole); voľba „hodnoty, ak to projekt povolí“ je otvorená.
- `audit_events` – kto (používateľ, token, systém alebo anonym), čo (`publish`, `sync`, `generate`, `rename`, `remove`, `snapshot`, `login`, `token.create`, `vault.reveal`, `send.open`, `env.reveal` …), cieľ, kľúč, prostredie, verzie od/do, hostiteľ, čas. Nikdy nie hodnota. Pri `user.update` nesie `key` kódy zmien (`role`, `disabled`, `enabled`, `resetPassword`, `resetTotp`) a verzie od/do starú a novú rolu; `vault.read` a `vault.reveal` ukladajú prečítanú verziu do „verzie do“ *(stĺpec s JSON detailom zatiaľ nie je – pridať, keď bude treba viac)*. Rozdelené po mesiacoch (UTC); partície na 2 mesiace dopredu, retencia 90 dní (Community).
- `users`, `sessions`, `passkeys` – lokálne účty (argon2id, TOTP; tajomstvo TOTP len zašifrované kľúčom servera v `totp_secret_sealed`, pozri nižšie), relácie (v DB len SHA-256 cookie), verejné kľúče passkeys. Tabuľka `identities` pre SSO príde s F4.
- `vault_config`, `vault_keys`, `vault_values`, `sends` – vault a Send (pozri ich sekcie).

Každá tabuľka má primárny kľúč `(organization_id, id)` a cudzie kľúče `(organization_id, …)`, takže databáza sama nedovolí odkaz na dáta inej organizácie.

**Environment Inspector – odkiaľ berá dáta.** Prehliadač nevie čítať lokálny `.env` ani sa pripojiť cez SSH, preto má web dva režimy s tou istou React aplikáciou:

| Režim | Spustenie | Čo vidí |
| --- | --- | --- |
| Lokálny | `envguard ui` otvorí `http://127.0.0.1:<port>` s jednorazovým kódom v URL (`#code=…`, 2 min, raz; stránka ho vymení za token – SEC-20) | Release Diff a Schema Inspector (exportované verzie + rozpracovaný `env.schema.yaml`), živé porovnanie lokál vs. ľubovoľný profil cez drivery CLI a sync; funguje bez servera |
| Tímový | Web na centrálnom serveri | Release Diff, Schema Inspector, posledné snapshoty prostredí a audit log |

Lokálny režim zodpovedá tomu, čo si žiada časť 3.3 návrhu, a dá sa dodatíš už vo fáze 2. Tímový režim prináša prehľad pre viac ľudí a patrí do fázy 3.

**Schema Inspector** (`/schema`) je obrazovka len na čítanie: tabuľka premenných jednej verzie vľavo, detail vybranej premennej vpravo (popis, pravidlá slovami, prepisy podľa prostredia, úryvok YAML, odkaz do Release Diffu), pod tabuľkou migrácie. Premenné a prepisy prostredí sú zoradené **abecedne**, migrácie podľa `since` (semver), v oboch režimoch – server ukladá manifest ako `jsonb`, ktorý poradie kľúčov nezachová, a jeho zachovanie by vyžadovalo migráciu DB. V lokálnom režime (`GET /api/schema`, len manifesty a `env.schema.yaml`, nikdy `.env`, vault ani snapshoty) ponúkne okrem exportovaných verzií aj **rozpracovanú** (`env.schema.yaml`; bez `sha256` a bez čísla verzie, „Nové“ sa počíta voči poslednej exportovanej verzii; „Od verzie“ je `since` premennej, inak najstaršia exportovaná verzia, ktorá ju obsahuje (aj pod starým názvom cez `$migrations`); premenná, ktorá v žiadnom exporte nie je, má „zatiaľ neexportovaná“); chyby schémy (riadok, stĺpec, cesta, správa) ukáže namiesto tabuľky. V tímovom režime číta len `GET /api/v1/projects`, `GET /api/v1/projects/:p/manifests` a `…/manifests/:version` (`manifest:read`), server sa nemení. **Predvolená hodnota citlivej premennej** (`kind: secret` alebo `source`, aj v prepise `env.<názov>`) sa nezobrazí nikdy: lokálne API ju v odpovedi nahradí maskou `•••`, tímové API vracia manifest celý, takže ju skrýva komponenta. Predvolené hodnoty typu `url` maskuje cez `maskUrlPassword` obrazovka (aj v úryvku YAML); lokálne API ich posiela nezmenené. Release Diff vo webe pri zmene popisu ukáže len „description: zmenený“ (EN „description: changed“); `envguard diff --from … --to …` vypíše starý aj nový text.

**Spustenie sync z webu** je možné len v lokálnom režime (`envguard ui`), kde web beží nad CLI a jeho drivermi. Akcia vyžaduje potvrdenie; pri profile s `confirm = true` aj napísanie názvu prostredia. Tímový web na serveri k cieľovým serverom prístup nemá a mať nebude – namiesto tlačidla zobrazí príkaz na skopírovanie. V tímovom režime Inspector porovnáva dve prostredia zo snapshotov (napr. staging vs. prod) len podľa stavu (`set`/`empty`/`missing`) – každé prostredie má vlastný kľúč odtlačkov, nastavené hodnoty dvoch prostredí sú „neporovnateľné“ (SEC-06).

## Migrácie databázy

Schéma databázy servera sa mení len cez verzované SQL migrácie v gite, ktoré idú iba dopredu. Každý upgrade self-hosted inštalácie musí prejsť aj počas behu a z každej podporovanej staršej verzie.

**Nástroj a postup**

- Drizzle ORM a `drizzle-kit` vygenerujú SQL súbory, ktoré sa skontrolujú a commitnú. Žiadna automatická synchronizácia schémy v produkcii.
- Migrácie sa spúšťajú pri štarte servera alebo ručne cez `envguard-server migrate` (`--dry-run` ukáže, čo sa spustí). Zámok `pg_advisory_lock` na vyhradenom spojení zabezpečí, že ich naraz spustí len jedna inštancia (overené na PostgreSQL 17 s dvoma spojeniami). Každá migrácia beží vo vlastnej transakcii so `SET LOCAL lock_timeout`. Migrácie mimo transakcie (`CREATE INDEX CONCURRENTLY`) runner zatiaľ nepodporuje – pridá sa, keď ich bude treba.
- Tabuľka spustených migrácií ukladá kontrolný súčet každej z nich. Ak niekto dodatočne upraví už nasadenú migráciu, server odmietne štart.
- Kým nie je prvé vydanie, nevydaná migrácia sa môže prepísať na mieste (vývojové DB, kde už prebehla, treba vytvoriť znova). Takto bola opravená `0007` (QA-18).
- `CHECK` na `audit_events` sa píše s nekvalifikovaným stĺpcom (`action in (…)`, nie `"audit_events"."action"`): PostgreSQL kvalifikovaný názov pri pridaní obmedzenia na tabuľku s existujúcimi partíciami odmietne. Test `migrate.test.ts` spustí najnovšiu migráciu na DB, kde už partície sú (ako pri upgrade).
- V produkcii žiadne „down“ migrácie. Chyba sa opravuje ďalšou migráciou; pred každým upgradom vzniká automatická záloha *(zatiaľ neurobené – príde s produkčným docker compose)*.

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
- Pre snapshoty a vault na serveri sa použije trvalý kľúč **prostredia** = `HMAC-SHA256(fingerprint_key projektu, "envguard:v1:fingerprint:" + env)` (SEC-06). Token pre staging tak nedostane kľúč, ktorým sú odtlačkované prod hodnoty. Porovnanie „zhodné so stagingom“ medzi prostrediami preto nie je možné (vedome). Vault prepočíta staré odtlačky (`fingerprint_scheme` 1 → 2) pri čítaní zoznamu, keď je odomknutý; kým sa snapshot neodošle novým CLI, ukazuje stav nasadenia „neznámy“.
- Kto má `env:report`, dostane kľúč prostredia – a s odtlačkom by vedel offline skúšať slabé secrets. Preto odtlačky (zoznam a verzie vo vaulte, `snapshots/latest`) vidí len principal s `vault:reveal`, ktorý smie hodnotu aj tak zobraziť; ostatní (Operator, Viewer, tokeny) dostanú len stav a „deployed“ (rozhodnutie 26. 11. 2026, QA SEC-06).

**Tokeny**

- Prefix podľa typu: `egp_` pre PAT, `egd_` pre deploy tokeny. Nástroje na hľadanie secretov v kóde ich tak vedia zachytiť.
- Server ukladá len hash tokenu; samotný token sa zobrazí raz pri vytvorení.
- Deploy token je viazaný na projekt + rozsahy (napr. `manifest:read`, `env:report`), voliteľne na jedno prostredie, a má expiráciu (1–3650 dní, predvolene 90) – alebo výslovne žiadnu (`expiresDays: null`; web pri voľbe „Bez expirácie“ varuje a v zozname ju zvýrazní; platí aj pre osobný token) (*zmena 1. 12. 2026 – pôvodne expirácia povinná*). Na čítanie vaultu musí byť viazaný presne na dané prostredie. Použitý pre iný projekt – cudzí aj neexistujúci, teda aj pri preklepe v slugu – dostane vždy rovnakú 403 `token_wrong_project` (token nemôže skúšaním hádať názvy projektov); CLI vtedy skončí kódom 8 (autentifikácia), nie 7 „manifest nenájdený“.
- PAT platí, len kým je jeho tvorca aktívny; účinné rozsahy = rozsahy tokenu ∩ aktuálna rola tvorcu (SEC-01). Zablokovanie alebo degradácia používateľa tak okamžite obmedzí aj jeho tokeny. `envguard-server create-token --type pat` preto vyžaduje `--user <email>`.
- PAT so `vault:read` viazaný len na prostredie (bez projektu) číta vault **všetkých projektov** organizácie pre to prostredie – vedomé rozhodnutie (QA SEC-05, 26. 11. 2026); web ho v zozname tokenov označí varovaním.
- CLI posiela token len na `https://` register (výnimka: `localhost`, `127.0.0.0/8`, `[::1]`) a nikdy nenasleduje presmerovanie (SEC-14).

**Súbory na serveri**

- `.env` aj zálohy majú práva 0600 alebo 0640 a rovnakého vlastníka ako pôvodný súbor.
- Staré zálohy sa mažú (predvolene ostáva 5), pretože obsahujú tie isté secrets.
- SSH sa späť na `known_hosts`; EnvGuard nikdy nenastaví `StrictHostKeyChecking=no`.

**Ostatné**

- `--reveal` (`envguard diff <profil> --reveal`) funguje len v interaktívnom termináli, po potvrdení a nikdy s `--json`. S nastaveným registrom sa odhalenie (len názvy premenných a prostredia) najprv zapíše do auditu (`env.reveal`); ak sa to nepodarí, hodnoty sa neukážu. Bez registra CLI upozorní, že sa nič nezaznamenalo.
- Chybové hlásenia validácie nikdy neopakujú zadanú hodnotu („neplatná URL“, nie „xyz nie je URL“).
- Ak sa pridajú šifrované stavy prostredí na serveri, šifrovať na strane klienta (napr. libsodium sealed box s kľúčom tímu). Server ich potom nevie prečítať a pri jeho kompromitácii secrets neuniknú.

## Prihlásenie do administrácie a edície

Základná edícia **Community** má lokálne účty s heslom a 2FA. **Enterprise** pridáva SSO (OIDC; SAML neskôr – F4c), automatickú správu účtov z firemného adresára a rozšírený audit. Oficiálny image je Enterprise build (jadro + `ee/`) a bez licencie beží ako Community; Enterprise funkcie odomkne podpísaný licenčný kľúč. Čistý AGPL build bez `ee/` (`pnpm --filter @envguardhq/server bundle`) je vždy Community. *Spresnené 26. 11. 2026: pôvodne „ten istý kód“ – jadro pod AGPL nesmie `ee/` importovať, preto `ee/` pridáva vlastný vstupný bod.*

| Funkcia | Community | Enterprise |
| --- | --- | --- |
| Lokálne účty (e-mail + heslo, argon2id) | áno | áno, ako núdzový prístup admina |
| 2FA: TOTP a passkeys, vynútiteľné pre všetkých | áno | áno |
| Roly Admin / Maintainer / Operator / Viewer | globálne | per zákazník, projekt a prostredie; navyše rola „Len pridelené“ (`none`) |
| Zákazníci – skupiny projektov v jednej organizácii (výber v menu webu) | áno | áno |
| SSO cez OIDC (Keycloak, Microsoft Entra ID, Google, Okta) | – | áno |
| SSO cez SAML 2.0 (staršie firemné IdP, ADFS) | – | áno (neskôr, F4c) |
| Mapovanie skupín z IdP na roly a na prístup k zákazníkovi (granty sa pri každom prihlásení zosynchronizujú) | – | áno |
| SCIM – automatické založenie a zrušenie účtu pri odchode zamestnanca | – | áno |
| Vynútenie SSO a vypnutie lokálnych účtov | – | áno |
| Audit log | posledných 90 dní | bez limitu + export cez HTTPS webhook do SIEM (syslog neskôr) |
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
- **Relácia:** záznam na serveri + cookie `__Host-eg_session` (`HttpOnly`, `Secure`, `SameSite=Lax`), CSRF token pre zmeny a kontrola hlavičky `Origin` (pri každej zmene bez `Authorization`, aj pri prihlásení a otvorení Sendu – proti login CSRF, kolo 6), odhlásenie po nečinnosti (predvolene 1 h, maximálne 12 h). Po 5 chybných pokusoch sa účet na 15 min zamkne – počítajú sa prihlásenia (heslo, TOTP, passkey) aj overenia citlivých akcií (TOTP pri reauth a zapnutí, aktuálne heslo pri zmene hesla a resete 2FA); počítadlo je atómové (SEC-02, SEC-03). Zámok spustený pri overení citlivej akcie ukončí všetky relácie používateľa. Zamknutý účet odpovedá ako zlé heslo; `login_locked` uvidí len ten, kto zadal správne heslo (SEC-07). Neúspešné overenie sa audituje ako `login.failed` s `host` = krok. Prihlásenie a passkey prihlásenie majú limit 30 požiadaviek/min na IP, výziev passkey je najviac 10 000 (SEC-04). IP klienta = adresa spojenia; `X-Forwarded-For` sa použije len s `ENVGUARD_TRUST_PROXY=1` a proxy, ktorá hlavičku prepisuje (SEC-11). Admin ruší relácie zablokovaním používateľa alebo resetom hesla/2FA; reset hesla alebo 2FA (admin, vlastný aj `envguard-server reset-2fa`) zmaže aj všetky passkeys používateľa a registrácia TOTP čaká na zmenu hesla (SEC-25). Zoznam používateľov ukazuje počet passkeys. Používateľ v „Môj účet“ vidí svoje aktívne relácie a môže zrušiť jednu alebo všetky ostatné; zmena vlastného hesla aj reset vlastnej 2FA ukončia ostatné relácie (QA UX-06, 26. 11. 2026).
- **Roly v Community (globálne):** Viewer – manifesty a snapshoty; Operator – navyše hlásenie stavu, čítanie vaultu pri sync, Send; Maintainer – navyše publish, audit, zápis a zobrazenie vo vaulte, tokeny, projekty; Admin – navyše používatelia a systém (záloha vaultu). Token nikdy nedostane viac, než má rola toho, kto ho vytvára.
- **Roly per projekt a prostredie (Enterprise, `role_grants`):** grant dá používateľovi rolu Maintainer, Operator alebo Viewer pre jeden projekt (všetky prostredia) alebo jedno prostredie projektu. Grant na **zákazníka** (pozri nižšie) platí pre všetky jeho terajšie aj budúce projekty. Grant len **pridáva** ku globálnej role (typicky globálne Viewer + Maintainer pre `prod` jedného projektu) a grant samotný globálnu rolu neobmedzí. Obmedziť sa dá len rolou **`none`** („Len pridelené“, Enterprise): nemá žiadne globálne práva, takže prístup určujú výlučne granty (*zmena 30. 11. 2026 – pôvodné znenie „obmedziť globálnu rolu nevie“*). Admin je len globálny. Nikdy z grantu: `project:create`, `users:manage`, `system:manage`, `send` a celoorganizačný audit (`/api/v1/audit`); audit projektu áno. Kontrola je na jednom mieste – `ctx.project(c, perm, env)` (`packages/server/src/access.ts`): bez `env` platí len globálna rola a granty na celý projekt, s názvom prostredia aj grant pre to prostredie, `ANY_ENV` pre zoznamy, ktoré potom filtrujú riadky (`can`). Používateľ bez prístupu dostane pri neznámom aj cudzom projekte rovnakú 403 (nedá sa zisťovať, ktoré projekty existujú). Deploy tokeny: grant s `tokens:manage` vytvorí, vidí a zruší deploy tokeny len svojho projektu/prostredia a len so scopes, ktoré grant dáva; osobné tokeny (PAT) sa riadia globálnou rolou (SEC-01 ich na ňu orezáva). Granty spravuje admin (`PUT/DELETE /api/v1/users/:id/grants`, opätovné overenie, audit `grant.set`/`grant.remove`); odobratie alebo zníženie grantu odvolá deploy tokeny toho používateľa v projekte, na ktoré už nemá nárok (SEC-42); po expirácii licencie len na čítanie a naďalej platia, bez licencie (Community) sa ignorujú. `/api/v1/auth/me` vracia granty s oprávneniami pre menu webu.
- **Zákazníci a rola `none` (30. 11. 2026, návrh `docs/superpowers/specs/2026-11-30-customers-design.md`, migrácia 0018):** *Zákazník* (v UI „Zákazník“ / „Client“, nikdy „Organizácia“ – to je celá inštalácia) je skupina projektov v jednej organizácii pre agentúry, ktoré držia na jednom serveri projekty viacerých svojich zákazníkov. Zákazníci sa neprihlasujú; nemajú vlastné SSO, vault, audit ani licenciu (to by bola F4b „viac organizácií“, ostáva v roadmape). Projekt patrí najviac jednému zákazníkovi. Od 1. 12. 2026 je zákazník aj **menný priestor** projektu: plné meno `acme/project-one` (pozri „Meno projektu `:p`“ vyššie); zákazník a menný priestor sú v jadre (Community), Enterprise pridáva prístup podľa zákazníka.
  - **Jadro (Community aj Enterprise):** tabuľka `customers` (`slug`, `name`), `projects.customer_id`. API: `GET/POST /api/v1/customers`, `PATCH/DELETE /api/v1/customers/:slug` (zakladanie, premenovanie a mazanie vyžaduje globálne `project:create`; mazať sa dá len prázdny zákazník, inak 409 `customer_not_empty`, a zmažú sa jeho granty aj pravidlá SSO poskytovateľov pre neho – audit `sso.provider.set`); `customer` pri `POST /api/v1/projects` a nový `PATCH /api/v1/projects/:p` (`customer` slug alebo `null`; od 1. 12. 2026 aj `slug` – premenovanie). **Presun projektu k inému zákazníkovi** (*rozhodnutie 30. 11. 2026*): zákazník sa určí pri zakladaní projektu; zmeniť sa dá len výslovne – `PATCH` so zmeneným `customer` alebo `slug` vyžaduje opätovné overenie (2FA, `reauth_required`), zmena názvu (`name`) ani rovnaký zákazník a slug nie. Predtým web ukáže dopad z `GET /api/v1/projects/:p/move-preview?customer=<slug|''>` (globálne `project:create`, len relácia; nič nezapisuje; neznámy zákazník 404 `customer_not_found`): `{ gain, lose, tokens, newRef, oldNameGoesTo }` – počty bez mien: koľko používateľov projekt cez granty začne / prestane vidieť (ako `visibleProjectIds`: globálna rola s `manifest:read` sa nepočíta, ani ten, kto má grant priamo na projekt alebo na oboch zákazníkov) a koľko deploy tokenov presun odvolá (SEC-42), k tomu nové plné meno `newRef` a `oldNameGoesTo` (pozri „Premenovanie a zmazanie projektu“ nižšie). V Community sú počty nuly (granty neplatia). Obsadené cieľové meno je 409 `project_exists` alebo `project_name_taken_by_alias` (ako pri `PATCH`); rovnaký zákazník aj slug vráti nuly a `newRef` = súčasné meno. `GET /api/v1/customers` vracia `slug`, `name`, `id` a počet viditeľných projektov, a len zákazníkov, ktorých používateľ vidí. Audit: `customer.create|update|delete` (pri `delete` a pri `grant.remove` jeho grantov je slug zmazaného zákazníka v `key`, lebo `customer_id` už neukazuje na nič), `project.update` (pri zmene zákazníka `key = 'customer'` a do auditu ide `customer_id` starého a nového, nie meno; pri premenovaní `key = 'slug'` a starý/nový slug vo `fromVersion`/`toVersion`; pri zmene názvu `key = 'name'` a starý/nový názov), `project.delete` (pozri „Premenovanie a zmazanie projektu“ nižšie) a stĺpec `audit_events.customer_id` (globálny audit ukazuje zákazníka).
  - **Enterprise:** rola `none` (`ROLE_PERMISSIONS.none = []`; v Community nastaviteľná len s chybou 400 `role_requires_enterprise`, a bez licencie alebo s neplatnou licenciou – Community – sa granty ignorujú, takže `none` nevidí nič, zlyhá zatvorene; po expirácii licencie granty ďalej platia, len sa nedajú meniť) a **grant na zákazníka** (`role_grants.customer_id`, rola Maintainer/Operator/Viewer pre všetky projekty zákazníka, voliteľne len jedno prostredie; zdroj `manual` alebo `sso`). `loadGrants` rozvinie grant na projekty zákazníka, takže zvyšok kontroly (`ctx.project`) sa nezmenil a grant platí aj pre projekty pridané neskôr. Po presune projektu od zákazníka (`PATCH` projektu) sa deploy tokeny nad rámec nového prístupu odvolajú (SEC-42 cez háčik `projectAccessChanged`); náhľad toho istého počíta háčik `previewProjectMove` (`ee/server/src/grants.ts`, rovnaké pravidlo ako `revokeBeyond`, nič nezapíše). Admin môže zmazať aj SSO grant (okamžité odobratie bez čakania na IdP).
  - **Viditeľnosť:** používateľ bez globálneho `manifest:read` (typicky `none`) vidí v zoznamoch projektov, zákazníkov a vaultu len to, k čomu má grant; v schváleniach svoje vlastné skoršie žiadosti (tie ako žiadateľ pozná) a inak len žiadosti pre projekty, na ktoré má grant; cudzí aj neexistujúci projekt odpovie rovnakou 403, takže sa nedá zisťovať, čo existuje.
  - **CLI:** osobné tokeny (`egp_`) a `envguard login --device` sú pre rolu `none` odmietnuté (403 `cli_role_none`, „Your role gives no access from the CLI – use the web“) – CLI pre nich nie je; deploy tokeny z grantu fungujú ako dnes. SEC-01 (token ∩ rola) sa nemení.
  - **Web:** všade sa ukazuje plné meno projektu (`acme/project-one`). Kým sa zobrazuje výber zákazníka (`showCustomerPicker`), bočné menu má dve skupiny (inak je to jeden zoznam ako predtým): rámček zákazníka s výberom a ôsmimi stránkami, ktoré výber filtruje (Prehľad, Schéma, Release diff, Inspector, Vault, Schvaľovanie, Audit, Tokeny), a skupinu **Celá organizácia** / *Whole organization* (Používatelia, Send, Systém), ktorú výber nefiltruje; skupina sa ukáže, len ak má používateľ aspoň jednu z týchto stránok (`navGroups` v `Layout.tsx`). Výber projektov je pod *Všetci* zoskupený podľa zákazníka, len keď niektorý viditeľný projekt má zákazníka (`projectOptions`); starý odkaz `?project=shop` alebo uložené holé meno otvorí `acme/shop`, ak je holý slug jednoznačný (posudzuje sa voči všetkým viditeľným projektom, nie len voči zoznamu filtrovanému zákazníkom). Výber zákazníka sa pamätá v prehliadači a je v URL (`?customer=<slug>`). Skrytý je, keď zákazník neexistuje, alebo keď používateľ vidí len jedného zákazníka a žiadny viditeľný projekt bez zákazníka (`showCustomerPicker`). Je to len filter zobrazenia, prístup určuje server. Zákazníkov spravuje malá sekcia na Prehľade (pre `project:create` aj bez jediného zákazníka: *+ Nový zákazník* – názov, krátky názov sa odvodí ako vo formulári nového projektu, rovnaký názov sa použije znova, iný názov s rovnakým krátkym názvom sa odmietne; premenovanie, zmazanie prázdneho). Karta projektu ukazuje zákazníka ako text („Zákazník: …“ / „Bez zákazníka“, bez výberu; riadok sa pre `project:create` ukazuje vždy – kým organizácia nemá zákazníka, je v ňom len menu –, inak len kým organizácia má zákazníka); s `project:create` je v ňom menu **Spravovať ▾** / *Manage* (*Presunúť…* – len ak existuje cieľ, *Premenovať…*, *Zmazať…*; od 1. 12. 2026 namiesto tlačidla Presunúť…). *Presunúť…* otvorí potvrdenie priamo na stránke: cieľ (iný existujúci zákazník alebo *Bez zákazníka*, nový sa tu nezakladá), dopad z náhľadu („Prístup získajú · stratia · zrušené deploy tokeny“), fokus na *Zrušiť*, *Presunúť* potom žiada 2FA. Potvrdenie presunu pomenuje nové meno projektu a povie, či staré meno prestane fungovať (projekt so zákazníkom), alebo bude fungovať s varovaním, kým bude jednoznačné (projekt bez zákazníka – jeho holé meno sa stane aliasom; `moveNewName` / `moveNewNameBare`). Zákazníka pri novom projekte vyberá (aj zakladá) formulár nového projektu, ktorý ukazuje pevnú predponu `<zákazník>/` pred slugom. Formulár pridania hodnoty vo vaulte má nadpis `Nová hodnota · <projekt> · <prostredie>` a text „Uloží sa do projektu …“. V Používateľoch má rola „Len pridelené“ a panel grantov rozsah zákazník alebo projekt (SSO granty s odznakom „zo SSO“).
  - **Menný priestor (1. 12. 2026):** projekt má plné meno `<zákazník>/<projekt>`, oddeľovač `/`, bez predpony; zákazník je voliteľný (bez neho je plné meno holý slug). Slug projektu je unikátny v rámci zákazníka. Presun projektu k inému zákazníkovi meno zmení a staré meno `acme/x` zanikne (bez presmerovania); projekt, ktorý zákazníka nemal, ostane pod holým menom `x` dostupný ako alias (s varovaním, kým je jednoznačné). Náhľad presunu preto vracia aj `newRef`. Slug zákazníka sa nepremenúva. Server: `envguard-server create-project acme/shop` (zákazník musí existovať), `create-token --project acme/shop`. Predvolený názov tokenu z webu a `POST /api/v1/tokens` používa krátky slug (`deploy-prod-shop`, nikdy `acme/shop`); `envguard-server create-token` bez `--name` použije `--project`, ako bol zadaný (`deploy acme/shop/prod`). `seed-demo` zakladá projekt bez zákazníka – meno `zákazník/projekt` (z `--project` alebo z manifestu) odmietne ako chybné použitie (exit 2). Nič z toho nemení formát manifestu, `env.schema.yaml` ani `schema/envguard-schema-v1.json`.
  - **Premenovanie a zmazanie projektu (1. 12. 2026, návrh `docs/superpowers/specs/2026-12-01-project-rename-delete-design.md`):** obe akcie vyžadujú globálne `project:create` (grant nestačí), len prihlásená relácia (nie token), a opätovné overenie (2FA). Mená sa zapisujú pod `lockProjectNames`. V transakcii sa projekt načíta znova (`FOR UPDATE`): ak ho medzitým niekto zmazal, odpoveď je 404 `project_not_found`, ak ho premenoval alebo presunul, 409 `project_changed` – zápis zo staršieho načítania by tú zmenu potichu vrátil. Druhé `DELETE` (dvojklik) tak dostane 404 (alebo 400 `confirm_mismatch`, ak staré holé meno už vedie cez alias na iný projekt) a v audite je jedno `project.delete`; `PATCH` bez `name` ponechá súčasný názov.
    - **Premenovanie** = zmena slugu: `PATCH /api/v1/projects/:p` prijme `slug` (rovnaké pravidlá mena ako pri zakladaní, neplatný slug 400 `slug_invalid` – aj v `move-preview?slug=`; nové meno = zákazník + nový slug, zákazník sa nemení). Rovnaké 409 ako pri presune: `project_exists`, `project_name_taken_by_alias`. Zmena slugu žiada 2FA (`reauth_required`), rovnaký slug nie. Deploy tokeny, granty, vault a snapshoty ostanú (sú viazané na `project_id`; slug nie je súčasťou šifrovaných dát ani odtlačkov, nič sa neprešifrováva). Audit `project.update`, `key = 'slug'`. Staré meno zanikne bez presmerovania; manifesty ostanú nemenné a ich pole `project` si ponechá staré meno. Náhľad: `GET …/move-preview?slug=<nový>` bez `customer` ponechá súčasného zákazníka a vráti nulové počty (`gain`/`lose`/`tokens`), `newRef` a pri obsadenom mene 409.
    - **`oldNameGoesTo`:** `move-preview` aj `delete-preview` vracajú `oldNameGoesTo: string | null` – plné meno projektu, na ktorý povedie staré holé meno projektu bez zákazníka (premenovanie alebo zmazanie), ak existuje práve jeden iný projekt zákazníka s týmto slugom (alias, `resolveProject`); inak `null`. Web to ukáže ako varovanie, akciu nezakáže (*rozhodnutie vývojára: upozorniť, nie odmietnuť*).
    - **Zmazanie:** `GET /api/v1/projects/:p/delete-preview` (nič nezapisuje) vráti len počty `{ ref, manifests, snapshots, vaultValues, deployTokens, personalTokens, grants, approvals, oldNameGoesTo }` (`vaultValues` = rôzne (prostredie, cesta), nie verzie; tokeny len nezrušené a neexpirované; schválenia len čakajúce a neexpirované). `DELETE /api/v1/projects/:p` s telom `{ confirm: "<plné meno>" }` odpovie 204. Poradie kontrol: relácia a globálne `project:create` (403 `session_required` / `forbidden_permission`) → projekt podľa `:p` (404 `project_not_found`, 409 `project_ambiguous`) → `confirm` sa musí presne rovnať plnému menu (nie alias, nie holý slug), inak 400 `confirm_mismatch` → 2FA (403 `reauth_required`), takže preklep nikdy nežiada kód → transakcia (`lockProjectNames`, projekt znova `FOR UPDATE`: 404, ak už neexistuje, 409 `project_changed`, ak sa medzitým premenoval alebo presunul). Všetko v jednej transakcii: zmaže sa `vault_values`, `vault_keys`, `snapshots`, `manifests`, `approval_requests`, `role_grants` a všetky `tokens` projektu (aj zrušené), potom projekt; deploy tokeny a osobné tokeny viazané na projekt teda prestanú platiť. Audit `project.delete` (`key` = plné meno, v tej istej transakcii); audit log sa nemaže, ale staré udalosti zmazaného projektu stratia meno projektu (ako pri zmazanom zákazníkovi). Zmazanie je natrvalo (žiadny kôš) a hodnoty vo vaulte sa nedajú obnoviť. Žiadny príkaz v CLI; schvaľovanie štyrmi očami sa pre tieto akcie nepoužíva (dá sa doplniť cez `ctx.intercept`).
    - **Web:** panely *Premenovať* (žltý pás, pevná predpona zákazníka, náhľad mena s oneskorením) a *Zmazať* (červený pás: počty z náhľadu, upozornenie na vault len pri `vaultValues > 0`, upozornenie `oldNameGoesTo`, tlačidlo *Zmazať natrvalo* sa zapne až po presnom napísaní plného mena a načítaní náhľadu) sú v karte projektu; na celom Prehľade je naraz otvorený najviac jeden panel (aj presun) a menu Spravovať je na jeho karte skryté. Fokus je v oboch na *Zrušiť*; kým sa náhľad načítava, panel ukazuje „Načítavam náhľad…“. *Premenovať* sa zapne, až keď sa bez chyby načítal náhľad presne napísaného mena (neúspešné alebo zrušené odoslanie, napr. 2FA, ho nezablokuje). *Premenovať* aj *Zmazať natrvalo* pošlú pri dvojkliku jednu požiadavku. Po premenovaní zapamätaný projekt (`envguard.project` v prehliadači) prejde na nové meno, po zmazaní sa zabudne; výber projektu a `?project=` na ďalších stránkach z neho vychádzajú.
  - **Neskôr:** prechod zákazník → organizácia (F4b; „viac organizácií a hostia“ – `docs/superpowers/specs/2026-12-01-organizations-design.md` – je odložené, menný priestor zákazníka pokrýva prípad agentúry) vyžaduje prebalenie kľúčov projektu pod koreňový kľúč novej organizácie a nové zašifrovanie vaultu (AAD obsahuje `organization_id`); pozri `internal/ROADMAP.md`.
- **Opätovné overenie:** vytvorenie tokenu, správa používateľov, pridanie passkey, nastavenie vaultu, zobrazenie, zápis a obnovenie (rollback) hodnoty vo vaulte, zmena vlastného hesla (mimo prvého prihlásenia) a reset vlastnej 2FA si vyžiada nové overenie (pri OIDC `max_age=0`, lokálne TOTP alebo passkey), platné 5 min. Premenovanie (zmena slugu), presun k inému zákazníkovi a zmazanie projektu si tiež vyžiadajú nové overenie; pri zmazaní až po správnom `confirm`.
- **Núdzový prístup:** pri vynútenom SSO ostávajú 1–2 lokálne admin účty s passkey pre prípad výpadku IdP. Každé ich prihlásenie pošle upozornenie.
- **Prvý admin:** vytvorí sa príkazom `envguard-server create-admin` na serveri. Žiadne predvolené heslo.

**Licencia**

- Licenčný kľúč je JSON (zákazník, edícia, platnosť, počet používateľov) podpísaný Ed25519. Server ho overí offline verejným kľúčom zabudovaným v kóde – žiadne volanie domov, vhodné pre self-hosted inštalácie bez internetu.
- **Formát:** `EGL1.<base64url JSON>.<base64url podpis>`; podpis pokrýva presne bajty `EGL1.<base64url JSON>` (nie znova serializovaný JSON). Polia `v` (1), `id`, `customer`, `edition` (`enterprise`), `issuedAt`, `expiresAt`, voliteľne `users`; neznáme polia sa ignorujú, vyššie `v` sa odmietne. Overenie cez libsodium (`crypto_sign_verify_detached`). Dôveryhodných verejných kľúčov môže byť viac (rotácia) – `ee/server/src/trusted-keys.ts`.
- **Kde je licencia:** `ENVGUARD_LICENSE` (text), inak `ENVGUARD_LICENSE_FILE` alebo `<ENVGUARD_DATA_DIR>/license.key`. Server ju načíta znova najviac raz za minútu, takže obnovená licencia platí bez reštartu. Chýbajúca, nečitateľná alebo neplatná licencia server nikdy nezastaví – beží ako Community a admin v Systéme vidí dôvod.
- **Aktivácia z webu:** admin vloží kľúč v Systéme (`PUT /api/v1/license`, `system:manage`, opätovné overenie, audit `license.set` s ID licencie a dátumom platnosti – nikdy text kľúča). Server kľúč najprv overí; uloží len platný alebo v lehote, takže preklep nikdy nenahradí funkčnú licenciu. Zápis ide do toho istého súboru, z ktorého server číta (`ENVGUARD_LICENSE_FILE` alebo `<ENVGUARD_DATA_DIR>/license.key`; dočasný súbor + `fsync` + `rename`, 0600) a platí hneď – druhý zdroj pravdy nevzniká. Routa nie je viazaná na licenciu: Community server sa musí dať aktivovať a vypršaný obnoviť. Pri `ENVGUARD_LICENSE` web licenciu nemení (`license_from_env`), pri súbore len na čítanie (napr. k8s secret) vráti `license_unwritable`.
- **Kto čo vidí:** zákazníka, platnosť a limit používateľov len admin (`/api/v1/system`). Verejný `GET /api/v1/edition` (odznak na prihlásení) vracia len názov edície.
- **Limit používateľov** len upozorní (System, červený text) – nikdy neblokuje prihlásenie, nových používateľov ani deploy.
- **Audit:** Community 90 dní; Enterprise bez limitu – aj po expirácii licencie (vypršaná licencia nikdy nemaže dáta).
- **Vystavenie licencie** (offline, na stroji so súkromným kľúčom, nikdy na serveri zákazníka): `pnpm --filter @envguardhq/ee-server license keygen --out <súbor>` a `… license sign --key <súbor> --customer "…" --expires 2027-12-31 [--users 50]`.
- **Hranica AGPL:** nič v `packages/` neimportuje `ee/` (test v `packages/server/test/edition.test.ts`). `ee/server` volá `main(argv, io, extension)` jadra cez `@envguardhq/server` (`src/lib.ts`, bez vedľajších efektov); rozšírenie je zatiaľ len `edition(now)` – ďalšie body napojenia (routy, `AuthProvider`, kontroly pred akciou) pribudnú s funkciami, ktoré ich potrebujú.
- Po expirácii platí 30-dňová lehota. Potom sa Enterprise nastavenia uzamknú len na čítanie, ale **deploye nikdy nezastaví**: `check` a `sync` fungujú ďalej a adminov to nevyhodí zo systému.
- Model „open core“: jadro je pod **AGPL-3.0-only**, Enterprise kód v priečinku `ee/` má proprietárnu licenciu `ee/LICENSE` (predloha GitLab EE: zdrojový kód viditeľný, úpravy a vývoj/testovanie zadarmo, produkcia len s predplatným na počet používateľov; z Elastic License 2.0 zákaz obchádzať licenčný kľúč; zákaz ponúkať ako službu). Docker image nesie oba texty (`/app/LICENSE`, `/app/LICENSE.ee`). Keďže `ee/` ide spolu s jadrom pod inou licenciou, treba vlastniť autorské práva k celému jadru – od prvého externého príspevku sa vyžaduje CLA (`CLA.md`, podľa Apache ICLA 2.2: prispievateľ dáva držiteľovi práv – Ing. František Ferko – licenciu aj na iné, vrátane proprietárnych licencií). Podpis komentárom v PR cez CLA Assistant Lite (`.github/workflows/cla.yml`), podpisy na vetve `cla-signatures`.

**SSO cez OIDC (Enterprise, implementované 27. 11. 2026 – `ee/server/src/sso.ts`)**

- **Tok:** authorization code + PKCE (S256), `state` a `nonce`; `state`, `nonce` a PKCE verifier sú v zapečatenej (kľúč servera, libsodium) jednorazovej cookie `__Host-eg_sso` s platnosťou 10 min. Callback je GET (prežije `SameSite=Lax` aj kontrolu `Origin`). Redirect URI sa skladá **len** z `ENVGUARD_PUBLIC_URL` (nikdy z hlavičky `Host`); bez nej sa poskytovateľ nedá pridať. Štart aj callback spadajú pod limit prihlásení na IP. Overenie ID tokenu (podpis proti kľúčom IdP – `enableNonRepudiationChecks`, issuer, audience, nonce, exp, `auth_time`) robí `openid-client` – **výnimka z pravidla „len libsodium“** ako pri passkeys: JWT/JWK overuje auditovaná knižnica, nič vlastné.
- **Účet:** identita sa hľadá **len** podľa (poskytovateľ, `sub`). E-mail z IdP rozhoduje len vtedy, keď ho IdP overil (`email_verified`) alebo admin pri poskytovateľovi zapol „Dôverovať e-mailu z IdP“ (`trust_email`, Entra ID neposiela `email_verified`) – SEC-31. Prvé prihlásenie založí účet (JIT) s rolou podľa skupín v IdP (`role_map`, platí najvyššia zhoda) alebo `default_role`; zhoda len so zákazníckymi pravidlami dá účet s rolou `none` a SSO grantmi; bez zhody a bez `default_role` prístup nie je; s neovereným e-mailom účet nevznikne (`sso_email_unverified`). Prepojenie s existujúcim účtom podľa e-mailu je **predvolene vypnuté** (výnimka: účet založený cez SCIM POST); vždy len s dôveryhodným e-mailom, nikdy do admina, do zablokovaného účtu ani do účtu, ktorý už identitu u tohto poskytovateľa má (SEC-32). Admin s rovnakým overeným e-mailom dostane pri SSO prihlásení `sso_link_admin` aj pri vypnutom prepájaní – návod, že si účet prepojí sám (neoverený e-mail stále dostane `sso_email_taken`). Používateľ (aj admin) si môže svoj účet prepojiť sám: `POST /api/v1/sso/link` (web má tlačidlo „Prepojiť môj účet“ len v SSO paneli v Používateľoch, teda len pre admina; ostatní sa prepoja podľa e-mailu) z prihlásenej relácie (CSRF, opätovné overenie ako pri pridaní passkey) vráti adresu IdP – dokazuje obe strany naraz. Reset hesla alebo 2FA (SEC-25) zmaže spolu s passkeys aj prepojené SSO účty.
- **Roly a zákazníci (zmena 30. 11. 2026):** pravidlo mapovania je `{ group, role, customer? }` (`role_map` poskytovateľa; `customer` = slug). Bez `customer` ide o globálnu rolu, s `customer` o grant na zákazníka. Pri každom SSO prihlásení existujúceho účtu (v jednej transakcii, rola sa číta pod zámkom):
  1. *Globálna rola:* zhoda s globálnym pravidlom → najvyššia z nich; zhoda len so zákazníckymi pravidlami → `none` (prepíše aj ručne nastavenú rolu); bez zhody rola **ostáva** (`default_role` platí len pri založení účtu, nikdy nepovýši obmedzeného človeka). Audit `user.update`.
  2. *Granty:* SSO granty tohto poskytovateľa sa nahradia tými, čo vyplývajú z aktuálnych skupín – pridajú sa aj **odoberú** (audit `grant.set`/`grant.remove`, `key = sso:<poskytovateľ>`, `customer_id`), potom sa odvolajú deploy tokeny nad rámec. Granty iného poskytovateľa a ručné granty ostanú; ručný a SSO grant na ten istý rozsah môžu byť súčasne, platí vyšší. Zmazanie zákazníka odstráni pravidlá pre neho zo všetkých poskytovateľov (audit `sso.provider.set`), takže znovu založený zákazník s rovnakým slugom žiadne nezdedí; pravidlo pre chýbajúceho zákazníka sa pri prihlásení aj tak ignoruje.
  3. *Po expirácii licencie* sa **globálna rola** naďalej riadi skupinami (aj sa môže zvýšiť); zmrazené sú len **granty na zákazníka** – synchronizácia ich len odoberá alebo znižuje, nikdy nepridáva ani nezvyšuje (zlyhá zatvorene). Bez licencie alebo s neplatnou SSO nefunguje vôbec.
  Admina SSO nikdy nevytvorí, nezmení ani mu nedá SSO grant – admin je lokálny alebo prepojený účet. Odchod zo skupiny sa prejaví pri ďalšom SSO prihlásení; otvorená relácia dovtedy dobehne (najviac 12 h). Okamžite: admin zmaže grant vo webe. Zníženie **globálnej** roly (ručne alebo preto, že SSO človeka teraz mapuje na `none`) neodvolá deploy tokeny, ktoré predtým vytvoril – staré treba odvolať v Tokenoch.
  *Uzavreté otázky (3) a (4) z „Na rozhodnutie“: skupiny sa mapujú aj na granty (na zákazníka; granty na jeden projekt/prostredie zo skupín zatiaľ nie) a granty zo SSO sa pri odchode zo skupiny odoberajú.*
- **Relácia:** SSO relácia (`sessions.method = 'sso'`) preskakuje lokálne nastavenie hesla a 2FA – MFA robí IdP. Prihlásenie heslom toho istého účtu 2FA vyžaduje vždy. SSO účet má heslo, ktoré nikto nepozná (hash náhodnej hodnoty), kým mu admin heslo neresetuje.
- **Opätovné overenie:** `?reauth=1` pošle `max_age=0` a `prompt=login`; prijme sa len čerstvý `auth_time` (≤ 5 min) a **tá istá identita**, s ktorou sa SSO relácia prihlásila (heslová relácia: ktorákoľvek identita toho používateľa). Zapnutie TOTP mimo prvého nastavenia vyžaduje opätovné overenie (SEC-30) – inak by si ukradnutá SSO relácia pridala faktor, ktorým prejde každou kontrolou. Návratová adresa len relatívna cesta na tomto webe (nie `//…`, nie `/api/…`; `%` len v query, napr. `project=acme%2Fshop`). Web robí opätovné overenie v **popup okne** (návrat na `/sso-return?n=<id>`, výsledok cez `BroadcastChannel` – COOP `same-origin` odstrihne `window.opener`), takže rozpracovaná akcia sa po potvrdení dokončí sama ako po TOTP kóde; pri zablokovanom popupe ostáva presmerovanie celej stránky späť na pôvodnú stránku a akciu treba zopakovať.
- **Len SSO:** zapnúť sa dá len z relácie prihlásenej cez SSO (overí, že funguje). Potom heslo a passkey odmietne (`sso_required`) všetkým okrem adminov (núdzový prístup) a ich heslové/passkey relácie hneď skončia. Reset hesla/2FA ne-admina je vtedy odmietnutý (`sso_enforced_reset`, SEC-35) – zmazal by prepojenie a účet by sa už neprihlásil; namiesto toho účet zablokovať.
- **Držiteľ SSO grantu sa prihlási len cez SSO** (30. 11. 2026): kto má aspoň jeden grant `source = 'sso'`, má heslo aj passkey odmietnuté (`sso_required`, rovnako ako pri vynútenom SSO a aj bez neho), aby sa granty pri každom prihlásení zosynchronizovali. Admin SSO granty nemá, jeho núdzový prístup sa nemení. Reset hesla/2FA takého účtu odmietne tá istá kontrola (409 `sso_enforced_reset`) – admin mu ho neresetuje a ani on sám si 2FA neresetuje (`routes/auth.ts`); najprv zmazať jeho SSO granty alebo účet zablokovať.
- **Poskytovateľ:** zmena `issuer`/`clientId` je odmietnutá, kým sú prepojené účty (`sso_provider_in_use`, SEC-34); vypnutie alebo zmazanie ukončí jeho SSO relácie **a odoberie jeho SSO granty** (audit `grant.remove` a `sso.provider.set` v tej istej transakcii, potom odvolanie deploy tokenov nad rámec; zmena 30. 11. 2026) – inak by granty ostali bez synchronizácie navždy. Synchronizácia pri prihlásení číta poskytovateľa v transakcii znova (zámok `FOR SHARE`): ak ho admin medzitým vypol, nič nezapíše a prihlásenie odmietne ako callback vypnutého poskytovateľa (`sso_state_invalid`). Po expirácii licencie ostáva možné vypnúť, zmazať, odvolať (SEC-33).
- **Licencia:** po expirácii prihlásenie cez SSO funguje, nastavenia sú len na čítanie. **Bez platnej licencie** (žiadna, neplatná) SSO nefunguje a „len SSO“ sa ignoruje – lokálni admini sa prihlásia vždy; SSO používatelia bez hesla sa neprihlásia, kým admin licenciu neopraví alebo im neresetuje heslo.
- **Tajomstvá:** client secret je v DB zapečatený kľúčom servera (AAD = organizácia + ID poskytovateľa), API ho nikdy nevracia; chyby IdP sa ďalej neposielajú (do logu ide len trieda chyby). Test: secret, ID tokeny ani kódy sa neobjavia v odpovediach, logoch, audite.
- **Zatiaľ jedna organizácia:** poskytovateľ sa v adrese hľadá podľa `slug` naprieč inštaláciou; s viacerými organizáciami pribudne organizácia do adresy.
- **Odhlásenie (RP-initiated logout, 27. 11. 2026):** web pri SSO relácii volá `POST /api/v1/sso/logout` – ukončí reláciu v EnvGuard (vždy) a vráti `end_session_endpoint` IdP s `id_token_hint`, `client_id` a `post_logout_redirect_uri` = `ENVGUARD_PUBLIC_URL/`; prehliadač tam prejde a IdP ho po odhlásení vráti na prihlásenie. Bez toho by ďalšie „Prihlásiť cez …“ na zdieľanom počítači prešlo bez hesla. `post_logout_redirect_uri` musí admin zaregistrovať v IdP (Keycloak: *Valid post logout redirect URIs*) – panel SSO ju ukazuje pri Redirect URI. ID token sa pre `id_token_hint` ukladá pri relácii zapečatený kľúčom servera (`sessions.id_token_sealed`, AAD = organizácia + identita) a pri odhlásení sa zmaže; v adrese pre IdP ide ID token ako v špecifikácii OIDC. IdP bez `end_session_endpoint` (Google) alebo nedostupný IdP = len lokálne odhlásenie. Odhlásenie iniciované z IdP (back-channel logout) zatiaľ nie je.
- **Issuer** sa ukladá presne tak, ako ho admin zadá (len bez medzier na okrajoch) – discovery ho porovnáva bajt po bajte; authentik a Auth0 ho majú s lomítkom na konci (QA-27).
- **Nastavenie v IdP (overené):** Keycloak – *Valid post logout redirect URIs* = `ENVGUARD_PUBLIC_URL/`. authentik – grant `authorization_code`, redirect URI typu *logout* = `ENVGUARD_PUBLIC_URL/`, invalidation flow `default-invalidation-flow` (predvolený `default-provider-invalidation-flow` odhlási len z aplikácie, relácia v authentiku žije ďalej), prístup k aplikácii cez policy binding skupiny – riadi aj, koho SCIM posiela (`group_filters` filtruje len skupiny); authentik posiela `email_verified=false`, preto treba „Dôverovať e-mailu z IdP“.
- **Overenie s reálnym IdP:** Keycloak 26.8 (kolo 9) a authentik 2026.8 vrátane SCIM (kolo 10) – prihlásenie, opätovné overenie (`auth_time`), prepojenie, len SSO, odhlásenie, provisioning. Entra ID a Okta zatiaľ nie; testy bežia aj proti falošnému IdP (`ee/server/test/fake-idp.ts`).

**Na rozhodnutie:** názov a cena edícií a limit používateľov v Community (návrh: žiadny alebo veľkorysý – edície sa líšia funkciami, nie počtom ľudí). SSO je len v Enterprise; prvá verzia má OIDC (Keycloak, Entra ID, Google, Okta), SAML príde neskôr (F4c). Pri SSO: (1) či povoliť mapovanie skupiny na rolu Admin (dnes nie), (2) či prepojenie podľa e-mailu zapínať predvolene (dnes vypnuté), (3) ~~či skupiny mapovať aj na granty~~ – **uzavreté 30. 11. 2026:** áno, na granty na zákazníka (nie na jeden projekt/prostredie), (4) ~~či odoberať rolu, keď používateľ zo skupín vypadne~~ – **uzavreté 30. 11. 2026:** granty zo SSO sa odoberajú pri každom prihlásení; globálna rola ostáva, kým sa nezhoduje iná skupina (zhoda len so zákazníckymi skupinami ju zníži na `none`).

## Enterprise funkcie

Pravidlo delenia: do Enterprise patrí to, čo si pýta ten, kto platí (bezpečnosť, compliance, vedenie platformy) – nie to, čo potrebuje vývojár, aby nástroj vôbec použil. 2FA, passkeys, záloha koreňového kľúča, vault, Send, celé CLI a 90 dní auditu ostávajú v Community. Rozhodnutie 26. 11. 2026.

| Funkcia | Obsah | Fáza |
| --- | --- | --- |
| Licenčný kľúč | Ed25519, offline, 30 dní lehota, deploye nikdy nezastaví | F4 |
| SSO cez OIDC, vynútenie SSO, mapovanie skupín | pozri tabuľku vyššie | F4 |
| SCIM | založenie a zrušenie účtu z firemného adresára | F4 |
| Roly per projekt a prostredie | namiesto globálnych rolí | F4 |
| **Schvaľovanie (štyri oči)** | zapína sa v organizácii, pozri nižšie | F4 |
| Audit bez limitu + export do SIEM | HTTPS webhook (syslog neskôr) | F4 |
| `envguard login` cez device flow IdP | | F4 |
| Politiky organizácie | pravidlá nad schémami všetkých projektov (napr. v `prod` každý `secret` zo `source: vault:`, žiadne `# envguard:default`, max. vek secretu); vynucuje `check` aj publish, vývojár ich nevypne | F4b |
| Just-in-time prístup a break-glass | dočasné zvýšenie roly so zdôvodnením (a schválením, ak je zapnuté), po uplynutí sa vráti; núdzové zobrazenie secretu s dôvodom a notifikáciou | F4b |
| Prehľad prístupov a reporty pre audit | štvrťročné potvrdenie prístupov manažérom, export dôkazov (čítania secretov, zmeny rolí, skúšky obnovy) | F4b |
| Audit odolný voči úprave | hash reťaz záznamov | F4b |
| Drift a upozornenia vo flotile | server pravidelne spúšťa `check` na všetkých cieľoch, upozornenie do Slacku/Teams/PagerDuty; ručný `check` a stav v UI ostávajú v Community | F4b |
| Viac organizácií v jednej inštalácii (odložené 1. 12. 2026 – agentúru pokrýva zákazník s menným priestorom) | agentúry, MSP, holdingy (entita `organization` už existuje) | F4b |
| Report hygieny secretov | staré, nepoužívané, duplicitné a medzi prostrediami zdieľané secrets, premenné mimo schémy – z existujúcich snapshotov a odtlačkov | F4b |
| Politiky Sendu | pozri sekciu Send | F4b |
| SAML 2.0 | | F4c |
| Koreňový kľúč v KMS (záloha C; priame HSM/PKCS#11 nie) | AWS KMS a HashiCorp Vault / OpenBao Transit hotové (1. 12. 2026), Azure Key Vault zatiaľ len na požiadanie; pozri „Stav implementácie zálohy C“ v sekcii Záloha a obnova | F4c |
| HA a offline inštalačný balík | viac inštancií servera, spoločné zámky v PostgreSQL; balík pre siete bez internetu | F4c |
| Automatická rotácia cez API poskytovateľa, externý vault ako zdroj | | neskôr |

Mimo kódu sa k Enterprise predáva LTS vetva s bezpečnostnými opravami a podpora so SLA. Do Community patrí aj workload identity (napr. GitHub Actions OIDC namiesto statického deploy tokenu) – zlepšuje bezpečnosť všetkých.

**Schvaľovanie (štyri oči)**

- **Zapnutie:** nastavenie organizácie, predvolene vypnuté. Admin určí chránené prostredia (predvolene `prod`) a akcie, ktoré vyžadujú schválenie: zápis a rollback hodnoty vo vaulte, publish manifestu, nasadenie verzie do chráneného prostredia, zmena rolí a tokenov s prístupom k nemu.
- **Žiadosť:** akcia sa neuskutoční hneď, vznikne žiadosť (kto, čo, prečo, platnosť predvolene 24 h). Pri zápise do vaultu sa nová hodnota uloží zašifrovaná ako čakajúca verzia; schvaľovateľ vidí len metadáta a odtlačok, nie hodnotu.
- **Schválenie:** nikdy nie vlastnou žiadosťou, schvaľovateľ potrebuje aspoň rolu Maintainer pre dané prostredie a opätovné overenie (2FA/SSO). Schválenie platí raz. Žiadosť, schválenie, zamietnutie aj expirácia idú do auditu.
- **Vypnutie a zmena nastavenia:** kým je schvaľovanie zapnuté, aj jeho vypnutie, zúženie chránených prostredí alebo akcií je akcia, ktorú musí schváliť druhá osoba. Inak by ho admin vypol, urobil zmenu a znova zapol.
- **Deploy:** CI nečaká na človeka. Schvaľuje sa vydanie (verzia manifestu → prostredie) vopred; `sync` deploy tokenom pre neschválenú verziu chráneného prostredia server odmietne. CLI vtedy skončí s exit kódom 9 (rozhodnutie 26. 11. 2026).
- **Break-glass:** pri výpadku schvaľovateľov núdzová akcia s dôvodom; vykoná sa hneď, ale všetci admini dostanú upozornenie a v audite je označená.
- **Licencia po expirácii:** schvaľovanie ostáva zapnuté (bezpečnejší stav), nastavenia sú len na čítanie – v súlade s pravidlom „deploye nikdy nezastaví“ sa už schválené vydania nasadiť dajú.

**Export auditu do SIEM (Enterprise, `ee/server/src/audit-export.ts`, 27. 11. 2026)**

- HTTPS webhook (len `https://`, bez mena/hesla v URL, presmerovania sa nenasledujú; nie loopback, link-local ani `localhost` – pri uložení aj pred odoslaním, SEC-29; súkromné siete áno). Zmena pôvodu URL zmaže uloženú hodnotu hlavičky, `/test` vyžaduje opätovné overenie a vracia len hrubý stav (SEC-41). Posielajú sa udalosti staršie ako 60 s (`occurred_at` vzniká pred commitom – SEC-40). Úloha na pozadí (len `envguard-server serve`, každých 30 s) posiela udalosti po kurzore (`occurred_at`, `id`) v dávkach po 500 – nikdy počas požiadavky. Pri chybe sa kurzor neposunie a tá istá dávka ide znova (príjemca dostane udalosť aspoň raz; deduplikuje podľa `id`). Odpoveď príjemcu sa neukladá ani nelogguje, len HTTP stav.
- Podpis: `X-EnvGuard-Timestamp` a `X-EnvGuard-Signature: v1=<hex HMAC-SHA256(kľúč, timestamp + "." + telo)>`. Kľúč (`egs_…`) vygeneruje server a ukáže ho raz; v DB je zapečatený kľúčom servera rovnako ako voliteľná hlavička na prihlásenie (Splunk HEC `Authorization`, Datadog `DD-API-KEY`). HMAC cez `node:crypto` ako odtlačky – non-sumo libsodium má len HMAC-SHA512-256, ktorý SIEM neoverí.
- Export začína od svojho vytvorenia (bez spätného dosypania). Telo: `{ source, organizationId, events: [{ id, occurredAt, action, actor { type, id, email }, targetId, project, customer, env, key, fromVersion, toVersion, host }] }` (`project` a `customer` sú slugy alebo `null`; `project` je súčasný krátky slug projektu udalosti; `customer` je zákazník udalosti (`audit_events.customer_id` – napr. grant na zákazníka, `customer.create|update`, `project.create`, presun projektu k zákazníkovi (nový zákazník), `project.delete`), inak súčasný zákazník projektu udalosti, inak `null`; zmazaný zákazník sa nepreloží – jeho udalosti dostanú súčasného zákazníka projektu, ak ho majú, inak `null`; udalosti samotného mazania (`customer.delete` a `grant.remove` jeho grantov) nesú slug zákazníka v `key`; udalosti zmazaného projektu, aj skoršie, majú `project: null` – `project.delete` nesie plné meno projektu v `key` a exportuje `customer`, kým jeho zákazník existuje) – audit nikdy neobsahuje hodnoty secretov.
- Bez licencie sa nič neposiela; po expirácii posielanie beží ďalej, nastavenia sú len na čítanie. Syslog zatiaľ nie.

**SCIM 2.0 (Enterprise, `ee/server/src/scim.ts`, 27. 11. 2026)**

- Endpointy `/scim/v2/Users` (GET so `filter=userName eq "…"` / `externalId eq "…"`, POST, GET/PUT/PATCH/DELETE `/:id`), `ServiceProviderConfig`, `ResourceTypes`; `Groups` vracia prázdny zoznam, zmeny 501 – roly idú zo SSO skupín pri prihlásení. Odpovede `application/scim+json`, chyby vo formáte SCIM.
- Autentifikácia: `Bearer egc_…` (nový prefix tokenu – rozšírenie pravidla v CLAUDE.md, na serveri len SHA-256), vytvára a ruší admin v Používatelia → SSO (opätovné overenie, audit `scim.token.*`).
- Založenie: rola `none` (do 30. 11. 2026 Viewer; rolu a granty dostane pri prvom SSO prihlásení zo skupín, inak by externista s chybným claimom skupín ostal Viewer nad všetkými zákazníkmi – nasadenia, ktoré sa spoliehali na Viewer, musia mať pravidlo s globálnou rolou), heslo nikto nepozná (prihlasuje sa cez SSO), `scim_external_id` = ID v IdP. Rovnaký e-mail → 409 `uniqueness`. E-mail (userName) sa nemení (`mutability`).
- Zablokovanie (`active=false` aj ako `"False"` z Entra ID, PATCH s cestou aj bez, alebo DELETE – účet a jeho história ostávajú) ide rovnakou cestou ako v jadre: relácie skončia, osobné tokeny prestanú platiť. Audit `scim.user.*` s aktérom = SCIM token.
- **Admina SCIM nikdy nezmení** (403) – núdzové účty zostávajú v rukách EnvGuard.
- SSO: účet založený cez SCIM sa pri prvom SSO prihlásení prepojí podľa e-mailu, ak je e-mail overený (`email_verified`) alebo je poskytovateľ jediný zapnutý v organizácii (druhý IdP si nesmie privlastniť cudzí e-mail).

**Hranica `ee/` – na rozhodnutie pred predajom (27. 11. 2026):** časť Enterprise je dnes v AGPL balíkoch: obrazovky webu (`packages/web/src/team/Sso.tsx`, `Approvals.tsx`, panel grantov v `Users.tsx`), vyhodnotenie grantov (`packages/server/src/access.ts`), tabuľky v schéme a háčiky jadra (`intercept`, SSO relácia, vynútenie SSO). Odchyľuje sa to od rozhodnutia „Enterprise kód žije v `ee/`“. Pod AGPL si navyše ktokoľvek môže napísať vlastné rozšírenie, ktoré hlási `enterprise` a tieto časti zapne. Možnosti: (a) ponechať – EE webu je len UI nad API v `ee/server`, jadro z nich bez `ee/` nič nespraví; (b) presunúť web EE do `ee/web` (samostatný bundle) a granty/vynútenie za háčik rozšírenia. Ochrana predaja aj tak stojí na licencii `ee/` a zmluve, nie na kóde (pozri Licencia).

**Stav implementácie (27. 11. 2026, `ee/server/src/approvals.ts`, web „Schvaľovanie“):**

- **Hotové:** nastavenie organizácie (`organizations.approval_envs`, null = vypnuté); zápis a rollback vo vaulte chráneného prostredia → žiadosť (HTTP 202, hodnota zapečatená **kľúčom projektu vo vaulte** – rovnaká hierarchia kľúčov ako uložené hodnoty, AAD viaže hodnotu na žiadosť; schvaľovateľ vidí len odtlačok; po rozhodnutí aj po vypršaní sa zapečatená hodnota maže – vypršaná pri najbližšej aktivite); schválenie vydania verzia → prostredie; oslabenie nastavení ako žiadosť (schvaľuje iný admin); break-glass (dôvod ≥ 10 znakov, audit `approval.break_glass` s dôvodom, riadok `BREAK-GLASS` v logu servera); expirácia čakajúcej žiadosti po 24 h; rozhodnutie atómové (dve súčasné rozhodnutia – vyhrá jedno).
- **Kto schvaľuje:** zápis a vydanie – ktokoľvek s `vault:write` pre daný projekt/prostredie (Maintainer globálne alebo grant), nikdy žiadateľ – ani tvorca deploy tokenu, ktorým CI o vydanie požiadalo (inak by jeden človek nasadil sám); nastavenia – `system:manage`. Break-glass smie len žiadateľ, ktorý má rovnaké oprávnenie ako schvaľovateľ (preskočí sa druhá osoba, nikdy rola). *Na rozhodnutie:* či tvorcovi tokenu schválenie povoliť (dnes nie).
- **Vydanie (SEC-36):** schvaľuje sa publikovaný manifest (odtlačok `sha256` v žiadosti; nepublikovaná verzia → 404), žiadať smie len token alebo používateľ s `env:report`/`vault:read` v tom prostredí, hodnoty vaultu sa vydajú len pre cesty, ktoré schválená verzia berie z vaultu, a schválenie tvorcom deploy tokenu pre ten token neplatí. Verzia podľa `isVersion` z core. Schválené vydanie sa dá odvolať (`POST /approvals/:id/revoke`, SEC-38). Pred vykonaním sa žiadosť overí znova (zablokovaný žiadateľ, odvolaný token, zmenené nastavenia → zrušená, `approval_stale`, SEC-37); žiadosť o oslabenie nastavení si pamätá východiskový stav. `envguard check` aj `sync` sa najprv opýtajú servera (`GET …/releases/check`). Neschválené vydanie chráneného prostredia → CLI samo založí žiadosť (opakovanie vráti tú istú) a skončí **exit 9** – aj keď `.env` nepotrebuje zmenu (inak by `check || sync` nasadil bez schválenia). Schválenie vydania platí 24 h pre všetky servery prostredia (nie „raz“ – jeden deploy často zasiahne viac hostov). Server navyše odmietne hodnoty vaultu pre chránené prostredie bez schváleného vydania (`GET …/vault/values` posiela `version`) – to je skutočná ochrana; brána v CLI je pre skripty. Community alebo starší server (404) sa CLI nijako nedotkne; nedostupný server = varovanie (kontrolu urobí čítanie vaultu).
- **Bez licencie** (žiadna, neplatná) je schvaľovanie vypnuté – rovnako ako ostatné Enterprise funkcie.
- **Zatiaľ nie:** schvaľovanie publish manifestu (manifest nepatrí jednému prostrediu – nasadenie do chráneného prostredia aj tak chráni schválenie vydania), zmien rolí, grantov a tokenov s prístupom k chránenému prostrediu, výber akcií (dnes vždy vault + vydanie), notifikácie (e-mail/Slack) o čakajúcich žiadostiach a o break-glass.

## Vault na API kľúče a secrets

Vault je rozšírenie: externé kľúče (platobná brána, SMTP, API tretích strán) sa uložia raz v EnvGuarde a `sync` ich sám doplní do `.env` na serveri. Aplikácia stále číta `.env`, len odpadá ručné kopírovanie kľúčov a súbor `--answers` v CI.

**Ako to robia iné nástroje – dva modely šifrovania**

| Model | Kto vie dešifrovať | Príklady | Výhody | Nevýhody |
| --- | --- | --- | --- | --- |
| Šifrovanie na serveri (envelope encryption) | Server s koreňovým kľúčom mimo databázy | [Infisical](https://infisical.com/docs/internals/security) (dnes predvolene), [Doppler](https://docs.doppler.com/docs/security-fact-sheet), HashiCorp Vault | Zobrazenie vo webe, automatický sync na servery, integrácie, rotácia | Napadnutý server + koreňový kľúč = únik |
| End-to-end (zero-knowledge) | Len klienti s kľúčmi používateľov | [Phase](https://docs.phase.dev/security), 1Password | Ukradnutá databáza ani server nič neprezradia | Zložité integrácie, strata kľúča = strata dát |

Infisical začal ako E2EE, no nové projekty má [predvolene bez E2EE](https://infisical.com/docs/documentation/platform/project-upgrade) kvôli obmedzeniam pri integráciách. Pre EnvGuard preto odporúčam šifrovanie na serveri s pevnou hierarchiou kľúčov a E2EE len pre jednorazové zdieľanie (ako [Doppler Share](https://docs.doppler.com/docs/share-security)).

**Hierarchia kľúčov**

1. **Koreňový kľúč** – 256-bit, nikdy v databáze v čitateľnej podobe. Community: premenná prostredia alebo súbor s právami 0400. Enterprise: obalený externým KMS (AWS KMS, HashiCorp Vault / OpenBao Transit; Azure Key Vault zatiaľ nie je k dispozícii, len na požiadanie; priame HSM/PKCS#11 nie) – obalený kľúč (ciphertext, ktorý bez KMS nikto nerozbalí) je v DB, ako pri auto-unseal v HashiCorp Vault (rozhodnutie 1. 12. 2026).
2. **Kľúč projektu** – náhodný, uložený zašifrovaný koreňovým kľúčom. Dá sa rotovať bez prepisu všetkých hodnôt.
3. **Hodnota secretu** – šifrovaná kľúčom projektu (XChaCha20-Poly1305 cez libsodium); organizácia, projekt, prostredie, cesta a verzia sú viazané ako dodatočné dáta, takže ciphertext presunutý k inej hodnote, prostrediu, verzii či projektu sa nedešifruje. Každá hodnota nesie `key_version`.

**Kľúč servera (TOTP).** Tajomstvá TOTP lokálnych účtov sú v DB zašifrované XChaCha20-Poly1305 (libsodium) kľúčom servera, s ID organizácie a používateľa ako pridruženými dátami (presun do iného riadku sa nedešifruje). Kľúč: `ENVGUARD_SERVER_KEY` (base64, len na čítanie), inak `ENVGUARD_SERVER_KEY_FILE` alebo `<ENVGUARD_DATA_DIR>/server.key` (0400), ktorý server vytvorí pri prvom štarte a nikdy neprepíše. Existuje od prvého štartu, nezávisle od vaultu. Pri štarte server zašifruje staré čitateľné tajomstvá (`totp_secret`) a vymaže ich v tej istej transakcii; stĺpec `totp_secret` sa zmaže v ďalšej migrácii (contract). Pri strate kľúča nikto neprejde TOTP (server vráti `server_key_mismatch`, nikdy neprepustí bez kódu); východisko je `envguard-server reset-2fa --email E` (zmaže TOTP a relácie, nová registrácia pri ďalšom prihlásení, audit `totp.reset`). Kľúč servera patrí do zálohy spolu s `root.key`, nie do zálohy DB.

Koreňový kľúč poskytuje rozhranie `KeyProvider`: v Community súbor `<ENVGUARD_DATA_DIR>/root.key` s právami 0400 (mimo zväzku databázy) alebo `ENVGUARD_ROOT_KEY` (len na čítanie). Existujúci kľúč sa nikdy neprepíše. Ak kľúč chýba alebo nesedí s kontrolnou hodnotou, vault je zamknutý (423) a všetko ostatné funguje; `envguard-server recover` ho odomkne bez reštartu.

**Záloha a obnova koreňového kľúča**

Bez koreňového kľúča sú secrets v zálohe databázy nečitateľné – nikto, ani autor EnvGuardu, ich neobnoví. Vault sa preto zapne až po potvrdenej zálohe kľúča.

| Spôsob | Ako funguje | Edícia |
| --- | --- | --- |
| A · Obnovovací balík | Server ukáže kľúč raz ako text `EGRK1-…` (base32 s kontrolným súčtom; tlač z prehliadača, PDF zatiaľ nie). Admin ho uloží do trezoru alebo správcu hesiel a potvrdí to prepísaním 2 náhodných skupín znakov. | Community, Enterprise |
| B · Rozdelenie na časti | Shamirovo delenie: 5 častí `EGRS1-…` pre 5 ľudí, na obnovu stačia 3. Nikto sám nemá celý kľúč. Potvrdenie zálohy = vložiť späť 3 časti. Voliteľné namiesto A. | Community, Enterprise |
| C · KMS | Kľúč obalí AWS KMS alebo HashiCorp Vault / OpenBao Transit (Azure Key Vault zatiaľ nie je k dispozícii, na požiadanie); zálohu a dostupnosť rieši poskytovateľ. Voliteľne aj núdzový balík ako pri A (predvolene zapnutý). | Enterprise |

- **Kontrolná hodnota:** databáza ukladá odtlačok kľúča (kľúčovaný BLAKE2b, nie kľúč), aby server pri obnove overil, že zadaný kľúč alebo zložené časti sú správne. Kým admin zálohu nepotvrdí, nový kľúč je len v pamäti servera a nič nešifruje.
- **Obnova:** `envguard-server recover` na novom serveri načíta kľúč alebo časti zo štandardného vstupu (nikdy z argumentu – ostal by v histórii shellu), overí kontrolnú hodnotu a až potom zapíše súbor s kľúčom. Iný existujúci kľúč neprepíše. Zapíše sa do auditu.
- **Skúška obnovy:** admin raz za čas zadá kľúč alebo časti a server len overí, že sedia – bez akejkoľvek zmeny. Obrazovka Systém ukazuje dátum poslednej úspešnej skúšky. Pripomienka (napr. každých 6 mesiacov) je otvorená.
- **Pravidlo:** kľúč ani jeho časti nikdy nie sú v čitateľnej podobe v zálohe databázy, v logoch ani v exporte organizácie. Výnimkou nie je ani KMS: v DB je len kľúč obalený KMS, prístup ku KMS (údaje, token) je len v premenných prostredia servera.

**Stav implementácie zálohy C (1. 12. 2026, návrh `docs/superpowers/specs/2026-12-01-vault-kms-design.md`).** Hotové pre AWS KMS a HashiCorp Vault / OpenBao Transit. Azure Key Vault sa nepíše ako podporovaný, len „na požiadanie“ (`CHECK` na `kms_provider` ho povoľuje vopred; položka F4c ostáva otvorená).

- **Kód:** rozhranie `KeyWrapper` v jadre (`packages/server/src/vault/`; jadro neimportuje `ee/` ani `@aws-sdk/*`), poskytovatelia v `ee/server/src/kms/` (`aws.ts`, `transit.ts`, nastavenie z prostredia v `index.ts`) cez háčik `ServerExtension.keyWrapper()`. Obal je v `vault_config` (`kms_provider`, `kms_key_ref`, `wrapped_root_key`, `emergency_bundle`). Kontext obalu je `organization_id`: AWS `EncryptionContext`, Transit `associated_data` s kľúčom `aes256-gcm96`. Rozbaľuje sa vždy kľúčom `kms_key_ref` z DB, nie hodnotou `ENVGUARD_KMS_KEY`.
- **Premenné prostredia servera** (prístup ku KMS je len tu, nikdy v DB, vo webe, logu ani audite): `ENVGUARD_KMS` (`aws` | `transit`), `ENVGUARD_KMS_KEY` (AWS: radšej ARN kľúča; alias funguje a dá sa presmerovať, lebo rozbalenie aliasu `KeyId` neposiela a AWS nájde kľúč z obalu – IAM však musí povoliť `kms:Decrypt` aj na starý kľúč; `EncryptionContext` ďalej viaže organizáciu a `key_check` stráži vymenený obal. Transit: názov kľúča), `ENVGUARD_KMS_TRANSIT_ADDR` (`https://`; `http://` len pre `127.0.0.1`, `::1`, `localhost`; bez prihlasovacích údajov v adrese), `ENVGUARD_KMS_TRANSIT_MOUNT` (predvolene `transit`), `ENVGUARD_KMS_TRANSIT_TOKEN` alebo `ENVGUARD_KMS_TRANSIT_TOKEN_FILE` (súbor má prednosť a číta sa pri každom volaní, takže obnovený token platí bez reštartu), `ENVGUARD_KMS_TRANSIT_NAMESPACE` (voliteľné). AWS používa štandardný reťazec údajov SDK, región z `AWS_REGION`, inak z ARN kľúča, a jeden pokus na volanie (`maxAttempts: 1`, timeout 10 s; opakuje vault). Chyba bez názvu (napr. chýba región) sa hlási ako `Error (check AWS region and credentials)`. Región klienta sa určí pri štarte: ak je `AWS_REGION` nastavená, má prednosť a kľúč musí byť v tomto regióne (obal kľúča z iného regiónu sa nerozbalí, bezpečná chyba); inak sa región berie z ARN kľúča. Pri holom `alias/…` nastav `AWS_REGION` (EC2 ho sám nenastaví; SDK číta ešte región z profilu v zdieľanej konfigurácii, metadáta EC2 nie). Transit nenasleduje presmerovania. Chybné nastavenie server nezastaví: pri vaulte už obalenom KMS je vault `locked` a Systém → Vault ukáže dôvod; pred nastavením zálohy je vault `disabled` a dôvod je na vypnutej karte C na stránke nastavenia.
- **Overenie:** Transit je overený proti OpenBao 2.7.3 (`ee/server/test/kms-openbao.test.ts`, spúšťa sa s `OPENBAO_ADDR`); HashiCorp Vault sa pred prvým predajom ručne overí podľa `docs/RELEASE.md` (hlavne že `associated_data` naozaj viaže organizáciu). AWS je pokrytý testami s mock klientom a pred predajom sa raz ručne overí podľa `docs/RELEASE.md`.
- **Licencia:** rozbalenie nikdy nezávisí od licencie (vault s KMS sa odomkne aj s expirovanou alebo chýbajúcou licenciou, ak je v image `ee/`). Zapnutie C vo webe a `envguard-server kms-wrap` vyžadujú licenciu `valid` alebo `grace` (`enterprise_required`, `license_expired`).
- **Zamknutý vault:** rozbalenie sa skúša najviac raz za 30 s a na organizáciu beží najviac jeden pokus. Na pokus sa čaká len prvýkrát po štarte; ďalšie pokusy bežia na pozadí a požiadavky hneď dostanú poslednú chybu (423), takže výpadok KMS nedrží každú požiadavku. Po výpadku požiadavka po návrate KMS spustí nový pokus (najviac raz za 30 s) a sama ešte dostane poslednú chybu; vault je odomknutý od nasledujúcej požiadavky po úspešnom pokuse, bez reštartu. `GET /api/v1/vault` posiela strojový dôvod `lockReason` (`kms_unavailable`, `kms_key_mismatch`, `kms_provider_mismatch`, `kms_misconfigured`, `kms_not_configured`) všetkým, text `problem` len adminovi; web radí „odomkne sa, keď sa KMS vráti“ len pri `kms_unavailable`. Ak sa `kms_provider` v DB nezhoduje s nastaveným poskytovateľom, rozbalenie sa neskúša a vault je `locked` s odkazom na `recover` (nesprávne nastavený KMS ukáže svoj dôvod, nie nezhodu). Záložná cesta: ak rozbalenie nevyjde (aj pri nezhode poskytovateľa), skúsi sa súborový/`env` provider, takže po `recover` s núdzovým balíkom vault funguje, aj keď KMS kľúč zmizol. Vtedy server raz zapíše do logu, že sa vault odomkol zo súboru, nie cez KMS, a `GET /api/v1/vault` dá adminovi `unlockedFrom: 'file'` s `kmsProblem`; Systém → Vault ukáže varovanie. Kým súbor existuje, KMS nie je jediná cesta k odomknutiu (ani odobratie prístupu ku KMS + reštart vault nezamkne).
- **Odobratie prístupu ku KMS za behu** sa prejaví až po reštarte: odomknutý kľúč je v pamäti servera, rovnako ako pri zmazaní `root.key` dnes.
- **`envguard-server kms-wrap`** (Enterprise, licencia `valid`/`grace`): vezme koreňový kľúč z ktorejkoľvek odomknutej cesty (`root.key`, `ENVGUARD_ROOT_KEY`, už obalený KMS), overí `key_check`, `wrap` → `unwrap` → porovnanie a až potom `UPDATE vault_config`; audit `vault.kms_wrap`. Pokrýva A/B → C aj výmenu KMS kľúča u toho istého poskytovateľa. Server `root.key` nikdy sám nemaže; kedykoľvek súbor s kľúčom na ceste providera existuje (po A/B, ale aj po `recover` na vaulte, ktorý už KMS obaľuje), príkaz povie, že súbor už netreba a treba ho zmazať, aby KMS bol jediná cesta k odomknutiu (pri `ENVGUARD_ROOT_KEY` nič nepovie: premennú odstráň sám). Kým súbor ostane, je ďalšou cestou k odomknutiu a varovanie v Systéme sa ukáže až vtedy, keď KMS zlyhá; vypíše aj ID organizácie (podmienka IAM `kms:EncryptionContext:organization_id`), ktoré vypíše aj `serve` pri štarte. Pri A/B sa `emergency_bundle` nastaví na `true` (pôvodný balík alebo časti ďalej platia).
- **Zmena poskytovateľa (rozhodnutie 4)** ide len cez núdzový balík: `recover` (zapíše `root.key`) → zmena `ENVGUARD_KMS*` → `kms-wrap` → zmazať `root.key` (inak ostane čitateľný koreňový kľúč a KMS nie je jediná cesta). Vault bez núdzového balíka poskytovateľa zmeniť nevie. Server má naraz nastavený jeden KMS.
- **Cesta späť z KMS na súbor sa nestavia (rozhodnutie 5).** Zákazník o secrets nepríde, kým beží image s `ee/` a má prístup ku KMS. S núdzovým balíkom sa `recover` dostane k dátam aj na Community buildu; `backup_method` ostáva `kms`.
- **Web:** karta „C · Cloud KMS“ v Systém → Vault (vypnutá s dôvodom: licencia, `ENVGUARD_KMS` nenastavený, nesprávne nastavený), políčko „Uložiť aj núdzový balík“ (predvolene zapnuté). Pri C bez balíka Systém namiesto dátumu skúšky ukazuje „Zálohu rieši KMS“. Statické snímky `docs/design/screenshots/VaultSetup.png` a `System.png` sú zastarané (nemajú kartu C).
- **IAM:** AWS `kms:Encrypt` a `kms:Decrypt` na kľúč s podmienkou `kms:EncryptionContext:organization_id` na ID organizácie; Transit politika s právom `update` na `<mount>/encrypt/<kľúč>` a `<mount>/decrypt/<kľúč>`.

**Napojenie na manifest a sync**

```yaml
PAYMENT_API_KEY:
  kind: string
  pattern: ^sk_(live|test)_
  source: vault:payments/gateway        # cesta vo vaulte, hodnota podľa prostredia
```

- `sync` si s deploy tokenom (rozsah `vault:read`, viazaný presne na dané prostredie – iný token server odmietne) vyžiada hodnotu a zapíše ju do `.env`. Ak vo vaulte chýba, spýta sa operátora ako doteraz. Token bez `vault:read` sa správa ako pred zavedením vaultu (vault nie je podmienkou workflowu); token s `vault:read`, ktorý server odmietne alebo nájde vault zamknutý, deploy zastaví (exit 8 / 6), aby operátor nevpisoval produkčný kľúč ručne.
- `check` sa servera spýta len na existenciu cesty (bez hodnoty); premenná, ktorú vault doplní, nie je v `needsInput`.
- Vygenerované secrets (napr. `APP_KEY`) sa môžu voliteľne uložiť aj do vaultu ako záloha pre prípad straty servera.
- Hodnotu, ktorá už v `.env` je, `sync` prepíše, keď je vo vaulte iná (rotácia; v súhrne „updated from vault“). `--set`/`--answers` majú prednosť pred vaultom. Ak vault treba len na takúto obnovu (nič nechýba), odmietnutý alebo nedostupný vault sync len varuje a pokračuje.
- Pri zmene hodnoty vo vaulte web ukáže, ktoré prostredia majú starú verziu (porovnanie odtlačkov), a ponúkne príkaz na sync. `check` zmenu nevidí (hodnoty nečíta), takže deploy skript, ktorý spúšťa `sync` len pri kóde 3/4, rotovaný kľúč nezoberie – po zmene vo vaulte treba spustiť `sync`.

**Funkcie vaultu**

- Verzie každej hodnoty s návratom na predchádzajúcu.
- Zobrazenie hodnoty vo webe len po opätovnom overení (2FA alebo passkey), na 30 s, s auditom „kto a kedy zobrazil“. Kopírovanie bez zobrazenia. Vault sa zapína per projekt.
- Zápis novej hodnoty aj obnovenie staršej verzie (rollback) tiež vyžadujú opätovné overenie (rozhodnutie 26. 11. 2026, QA UX-03). Restore sa vo webe najprv potvrdí, hodnota sa píše do maskovaného poľa.
- Pri zápise a rollbacku server overí hodnotu proti premenným posledného manifestu so `source: vault:<cesta>` (vrátane override pre prostredie). Pri nezhode vráti 422 `vault_value_invalid` (len názvy premenných a dôvody, nikdy hodnotu); web ukáže varovanie a hodnotu uloží až po potvrdení (`force: true`). Rozhodnutie 26. 11. 2026, QA-05.
- Upozornenie na staré kľúče a pripomienka rotácie – budúca funkcia, príde spolu s rotáciami.
- **Bezpečné odovzdanie cez UI:** jednorazový odkaz s platnosťou (napr. 24 h, 1 zobrazenie). Hodnota sa zašifruje v prehliadači a kľúč je len v časti URL za `#`, takže server ho nikdy nevidí. Opačný smer – „požiadavka na secret“ – pošle externému dodávateľovi odkaz, cez ktorý kľúč vloží priamo do vaultu.

| Funkcia vaultu | Community | Enterprise |
| --- | --- | --- |
| Šifrované uloženie, verzie, `source: vault:…` v sync | áno | áno |
| Jednorazové odkazy na zdieľanie a požiadavky na secret | áno | áno |
| Koreňový kľúč v KMS (AWS KMS, HashiCorp Vault / OpenBao Transit) | – | áno |
| Schvaľovanie zmien produkčných secrets (štyri oči, zapína sa v organizácii) | – | áno |
| Automatická rotácia cez API poskytovateľa | – | áno |
| Externý vault ako zdroj (Infisical, HashiCorp Vault, 1Password Connect) | – | áno |

**Jednorazové odoslanie súboru alebo kľúča (EnvGuard Send)**

Nahráš certifikát, kľúč alebo text, pošleš odkaz a príjemca si obsah zobrazí alebo stiahne práve raz. Server po celý čas drží len zašifrované dáta, ktoré nevie prečítať.

1. Prehliadač odosielateľa (alebo `envguard send`) vygeneruje náhodný 256-bit kľúč a zašifruje súbor aj jeho názov a typ. *Implementované cez libsodium XChaCha20-Poly1305, nie WebCrypto AES-256-GCM – podľa pravidla „šifrovanie dát len cez libsodium“ v CLAUDE.md; pozri Návrhy na schválenie.*
2. Na server ide len ciphertext s nastavením: platnosť (1 h – 7 dní), počet otvorení (predvolene 1), voliteľné heslo.
3. Odkaz má tvar `https://envguard.firma.sk/s/7Qk2…#k=Zx9…`. Časť za `#` prehliadač nikdy neposiela na server, takže kľúč server nevidí.
4. Príjemca otvorí stránku a klikne na „Zobraziť“. Až toto kliknutie (POST) atomicky „spotrebuje“ odkaz v databáze (`UPDATE … WHERE views_left > 0`), vráti ciphertext a server ho hneď zmaže.
5. Prehliadač príjemcu obsah dešifruje a ponúkne stiahnutie. Druhé otvorenie ukáže „Odkaz už bol použitý“.

- **Náhľady v Slacku, Teams a Outlooku:** tieto nástroje odkaz automaticky otvoria kvôli náhľadu. Preto samotné načítanie stránky odkaz nespotrebuje – až tlačidlo. Inak by si príjemca našiel už „spotrebovaný“ odkaz.
- **Heslo navyše:** kľúč sa ešte raz zašifruje kľúčom odvodeným z hesla (Argon2id, libsodium `crypto_pwhash`) a odkaz potom nesie `#p=…` namiesto `#k=…`. Heslo sa posiela iným kanálom, napr. SMS alebo telefonicky, takže samotný odkaz na otvorenie nestačí. Prehliadač príjemcu heslo overí ešte pred otvorením, takže zlé heslo odkaz nespotrebuje. Heslo ani kľúč z neho server nikdy nevidí.
- **Notifikácia a zrušenie:** odosielateľ dostane správu, keď bol odkaz otvorený (čas a krajina) *(zatiaľ neurobené – zoznam odoslaní ukazuje stav)*. Do otvorenia ho môže kedykoľvek zrušiť.
- **Limity:** súbor do 10 MB, nespotrebované odkazy sa po expirácii zmažú automaticky. Audit ukladá len kto, komu a kedy – nikdy obsah.
- **Z CLI:** `envguard send cert.pem --expires 24h --views 1 [--password]` vypíše odkaz (osobný token; heslo sa pýta len v termináli). Opačný smer `envguard request` pošle odkaz, cez ktorý ti niekto súbor bezpečne nahrá *(zatiaľ neurobené)*.
- **Úložisko:** ciphertext je mimo databázy cez rozhranie `BlobStore` (lokálne `<ENVGUARD_DATA_DIR>/send`, súbory 0600), v databáze len nastavenia a stav.
- **Enterprise:** politiky (maximálna platnosť, povinné heslo, povolené domény príjemcov, otvorenie len po prihlásení cez SSO).
- **Hranica riešenia:** jednorazový odkaz zabráni opakovanému použitiu a úniku starého odkazu z mailu či chatu. Nezabráni tomu, aby si príjemca obsah po otvorení uložil – to žiadna technika nevie.

**Certifikáty a súkromné kľúče**

Certifikát (`.crt`, verejná časť) nie je tajomstvo. Tajomstvom je len súkromný kľúč. Send ich preto rozlišuje už v prehliadači, ešte pred šifrovaním a nahraním.

- **Detekcia:** ak obsah obsahuje `-----BEGIN PRIVATE KEY-----`, `BEGIN RSA PRIVATE KEY`, `BEGIN EC PRIVATE KEY` alebo je to `.pfx`/`.p12`, Send ho označí ako súkromný kľúč.
- **Automatické sprisnenie:** pri súkromnom kľúči sa vynúti heslo navyše, jedno otvorenie a platnosť najviac 24 h. V Enterprise to určuje politika organizácie.
- **Odporúčanie CSR:** pri súkromnom kľúči sa zobrazí tip, že bezpečnejšie je necháť príjemcu vygenerovať kľúč a žiadosť o certifikát (CSR) na jeho serveri. Späť sa potom posiela len podpísaný certifikát, ktorý tajný nie je.
- **Odporúčanie .pfx:** ak kľúč poslať treba, Send ponúkne zabaliť ho do heslom chráneného `.pfx`. Aj súbor, ktorý ostane v priečinku Stiahnuté, je tak bez hesla nepoužiteľný. *(zatiaľ neurobené)*
- **Pokyny pre príjemcu:** po stiahnutí stránka ukáže krátky postup – nahrať kľúč na server s právami 0600 a zmazať ho zo Stiahnutých.
- **Ak kľúč unikne:** jediná skutočná náprava je certifikát zrušiť a vydať nový. To Send nevie urobiť za teba, len to pripomenie.

**Dôležitá zmena oproti pôvodnému návrhu:** server sa tým stáva cieľom útočníkov, pretože drží skutočné kľúče. Treba zapínať vault per projekt (nie pre všetky naraz), držať koreňový kľúč mimo záloh databázy a server ideálne sprístupniť len cez VPN. Treba tiež zvážiť, či vlastný vault dáva zmysel oproti napojeniu na existujúci open-source riešenie – rozhranie `VaultProvider` umožní oboje.

## Riziká a otvorené otázky

Najväčšie riziko je rozsah: fáza 3 (server, tokeny, audit, web) je práce viac než fázy 1 a 2 dokopy a začína sa prekrývať s hotovými nástrojmi ako Infisical, Doppler či HashiCorp Vault. Tie však držia hodnoty centrálne. Odlišnosť EnvGuardu je, že hodnoty ostávajú na serveroch – vault preto ostáva voliteľný a nesmie sa stať podmienkou základného workflow.

| Riziko | Dopad | Opatrenie |
| --- | --- | --- |
| Diff nerozozná premenovanie | Stratí sa hodnota, operátor ju zadáva znova alebo vznikne nový secret | Migrácie `rename` v manifeste; `check` ich ukáže ako samostatný stav |
| Exotický `.env` (viacriadkové, interpolácia) | Poškodený súbor na produkcii | CST parser, roundtrip testy, neznáme riadky sa nemenia, vždy záloha |
| Dva deploye naraz | Prepísané zmeny jedného z nich | Zámok `<súbor>.lock.d` a kontrola etagu pred zápisom |
| Sync v CI čaká na vstup | Zaseknutý deploy | Detekcia TTY, `--non-interactive`, `needsInput` v `check --json` |
| Aplikácie mimo JS/TS | Nástroj sa nedá použiť na PHP/WordPress projekty | `env.schema.yaml` ako jediný zdroj schémy (vyriešené) |
| Server bez Node.js | CLI sa nedá spustiť priamo na serveri | Jeden spustiteľný súbor (Bun `--compile` alebo Node SEA) |
| Rozpad scope vo fáze 3 | Projekt sa nedokončí | MVP = fáza 1 + 2 + lokálne `envguard ui`; server až po nasadení na prvý reálny projekt |

**Prijaté rozhodnutia**

| Dátum | Rozhodnutie | Dôsledok pre návrh |
| --- | --- | --- |
| 1. 12. 2026 | Záloha C (KMS): zmena KMS poskytovateľa len cez núdzový balík, cesta späť z KMS na súbor sa nestavia | `recover` s balíkom → zmena `ENVGUARD_KMS*` → `kms-wrap`; vault bez balíka poskytovateľa zmeniť nevie. Rozbalenie funguje aj bez licencie, takže zákazník o secrets nepríde, kým beží image s `ee/` a má prístup ku KMS; s balíkom sa dá `recover` aj na Community builde. |
| 1. 12. 2026 | Záloha C (KMS): AWS KMS a HashiCorp Vault / OpenBao Transit pred predajom, Azure Key Vault povinne neskôr; obalený koreňový kľúč v DB | Spresňuje pravidlo „koreňový kľúč nikdy v DB“ na „nikdy v čitateľnej podobe“. Na obnovu stačí záloha DB a prístup ku KMS. Prístup ku KMS len v premenných prostredia, nikdy v DB ani vo webe. |
| 26. 11. 2026 | Záloha koreňového kľúča: A obnovovací balík, voliteľne B delenie na časti, v Enterprise aj C KMS | Vault sa zapne až po potvrdenej zálohe. Kontrolná hodnota kľúča v DB, príkaz envguard-server recover a pravidelná skúška obnovy sú súčasťou fázy F3v. |
| 26. 11. 2026 | Zápis predvolených hodnôt si vyberá používateľ | defaults = write \| skip v .envguardrc pre každý profil, predvolene write. Značka # envguard:default umožní neskôr aktualizovať nezmenené predvolené hodnoty. |
| 26. 11. 2026 | Základ dátového modelu: UUIDv7, organization\_id v každej tabuľke, audit log rozdelený po mesiacoch | Platí od prvej migrácie. Migrácie len dopredu, expand/contract, bez PG enumov; postup v sekcii Migrácie databázy. |
| 26. 11. 2026 | Databáza len PostgreSQL | SQLite sa nepodporuje. Self-hosted inštalácia cez docker compose s pripraveným PostgreSQL; relácie, rate limiting aj fronty úloh v PostgreSQL, bez Redisu. Súbory zo Sendu cez BlobStore, nie v databáze. CLI a envguard ui databázu nepotrebujú. Zálohy databázy oddelene od koreňového kľúča vaultu. |
| 26. 11. 2026 | Drivery file aj ssh v fáze 2 | Najprv file, hneď potom ssh s rovnakou logikou zápisu ako shell skript na serveri. Na serveri sa nič neinštaluje; kde chýba flock (macOS), zámok cez mkdir. *Spresnené 29. 11. 2026: zámok vždy a len cez mkdir (oba drivery).* |
| 26. 11. 2026 | Vlastný vault | Vault je súčasťou produktu, nie integrácia. Kryptografia cez libsodium (XChaCha20-Poly1305), žiadna vlastná. Rotácie zatiaľ neriešime – čaká nás to neskôr (pozri otázky nižšie). Pred predajom treba externý penetračný test a postup obnovy koreňového kľúča. |
| 26. 11. 2026 | Zatiaľ self-hosted, neskôr aj cloud | Súbory (Send, zálohy) a kľúče idú cez rozhrania `BlobStore` a `KeyProvider`, aby cloud nevyžadoval prepis. |
| 26. 11. 2026 | Schéma len v YAML | `env.schema.yaml` je jediný zdroj schémy pre všetky jazyky. Pre TypeScript generuje typy a validátor príkaz envguard codegen; Zod DSL sa nerobí. |
| 26. 11. 2026 | Formát manifestu: čo najflexibilnejší a zároveň jednoduchý | Povinné sú len `key` a `kind`, zvyšok voliteľný s rozumnými predvolenými hodnotami. Rozdiely podľa prostredia a pole `source` (vault) sú v1. Neznáme polia sa ignorujú. |
| 26. 11. 2026 | EnvGuard bude produkt, neskôr aj na predaj | Dátový model má od začiatku entitu `organization` (aj keď zatiaľ jedna). Enterprise kód žije v `ee/` od prvého commitu. Licencia jadra: AGPL-3.0-only (rozhodnutie nižšie). Pred verejným vydaním overiť názov a ochrannú známku. |
| 26. 11. 2026 | Exit kód 9 = čaká na schválenie | Nový kód pre štyri oči (Enterprise). Existujúce kódy 0–8 sa nemenia. |
| 26. 11. 2026 | Obsah Enterprise | SSO len v Enterprise. F4: licencia, OIDC, SCIM, roly per prostredie, štyri oči (zapína sa v organizácii), audit do SIEM, device flow. F4b: politiky, JIT, reporty, drift, viac organizácií, hygiena. SAML, KMS a HA neskôr (F4c), ale v pláne. Detail v sekcii Enterprise funkcie. |
| 26. 11. 2026 | Licencia jadra AGPL-3.0-only | Cloud poskytovateľ ani konkurencia nemôžu jadro ponúkať ako službu bez zverejnenia zmien. `-only`, nie `-or-later`, aby budúce verzie AGPL nezmenili podmienky. `ee/` má vlastnú licenciu, preto CLA pre prispievateľov. Závislosti len s kompatibilnou licenciou (dnes MIT, ISC, BSD, Apache-2.0, OFL pre fonty). Web musí ponúkať odkaz na zdrojový kód (§13). Spresnené 30. 11. 2026: odkazy na zdrojový kód a licencie tretích strán sú na prihlasovacej stránke a na spodku stránky „Môj účet“ (vidí ju každý prihlásený), nie v menu; lokálne `envguard ui` (len 127.0.0.1, bez vzdialených používateľov) odkaz nemá, `/THIRD_PARTY_LICENSES.txt` ďalej servíruje. |
| 26. 11. 2026 | Server na Hono, testy nad PGlite | Hono pracuje s `Request`/`Response` z Fetch API ako rozhranie `AuthProvider`. Testy servera bežia nad PGlite (PostgreSQL vo WASM, bez Dockera); ovládač `pg`, súbežné migrácie a celý web sa overujú na skutočnom PostgreSQL 17 (`docker compose`, `pnpm team:e2e`). |
| 26. 11. 2026 | UUIDv7 generuje aplikácia | Server nevyžaduje PostgreSQL 18+ (`uuidv7()`). Primárne kľúče `(organization_id, id)` a zložené cudzie kľúče – odkaz na dáta inej organizácie nedovolí ani databáza. |
| 26. 11. 2026 | Vlastný runner migrácií nad SQL z drizzle-kit | Odmietne upravenú, neznámu (DB novšia ako server) aj neskôr vloženú staršiu migráciu; test kontroluje, že schéma v kóde = migrácie. Partície auditu bez DEFAULT partície. |
| 26. 11. 2026 | Prihlásenie v Community | Heslo (argon2id) + povinná TOTP alebo passkey; prvý admin aj nový používateľ dostanú dočasné heslo zobrazené raz a pri prvom prihlásení si nastavia vlastné heslo a 2FA. `seed-demo` len na prázdnu databázu. |
| 26. 11. 2026 | Manifest pre `check`/`sync`: lokálny súbor, inak register | Lokálny `env.manifest.json` vyhrá, ak má požadovanú verziu (alebo verzia nie je zadaná); inak sa verzia stiahne z registra. `diff --from/--to` prijme aj čísla verzií z registra. |
| 26. 11. 2026 | Snapshot a audit po `sync` | Po úspešnom zápise CLI pošle snapshot (kľúč + stav + HMAC odtlačok cez kľúč svojho prostredia, ktorý CLI dostane s rozsahom `env:report` – od SEC-06 nie kľúč projektu) a súhrn zmien (len názvy) → audit `sync`, `generate`, `rename`, `remove`. Chyba odoslania len varuje, deploy nezastaví. |
| 26. 11. 2026 | Vault je voliteľný aj v CLI | Token bez `vault:read` = správanie pred vaultom. Hodnoty pre `sync` dostane len token s `vault:read` viazaný presne na dané prostredie; API odmietne vytvoriť `vault:read` token bez prostredia. |
| 26. 11. 2026 | Send: heslo navyše a súkromné kľúče | Heslo obalí kľúč v odkaze (`#p=`, Argon2id); pri súkromnom kľúči je heslo, 1 otvorenie a ≤ 24 h povinné aj na serveri. |
| 26. 11. 2026 | Jeden token na register v `~/.envguardrc` | Tvar ako npm: `//host/:_authToken`; `ENVGUARD_TOKEN` má prednosť. |
| 29. 11. 2026 | Šifrovanie dát len cez libsodium; ostatné primitíva len z knižníc menovaných v analýze (spresňuje „kryptografia len cez libsodium“) | Vault, Send a tajomstvá TOTP šifruje libsodium XChaCha20-Poly1305. Mimo libsodium, lebo ich nemá: heslá argon2id (`@node-rs/argon2`), TOTP (`otpauth`), passkeys (`@simplewebauthn/server`), ID tokeny OIDC (`openid-client`), Shamir (`shamir-secret-sharing`), HMAC-SHA256 odtlačkov a webhookov a SHA-256 hash tokenov (WebCrypto / `node:crypto`). Žiadna vlastná kryptografia. |
| 29. 11. 2026 | Schema Inspector a voliteľné pole schémy `description` | `description` je voliteľný reťazec premennej, súčasť manifestu a jeho `sha256` (zmena samotného popisu je nová verzia; publikuj novším CLI, ktoré pole pozná – staršie ho zahodí a vyrobí iný hash, druhý publish dostane 409). Schema Inspector beží v lokálnom `envguard ui` aj v tímovom webe (`manifest:read`), premenné sú abecedne, predvolené hodnoty citlivých premenných (`secret`, `source`) sa nezobrazia nikdy. |
| 30. 11. 2026 | Zákazníci ako skupiny projektov (nie viac organizácií) | Agentúra s projektmi viacerých zákazníkov dostane entitu *zákazník* v jednej organizácii, globálnu rolu `none`, grant na zákazníka a mapovanie SSO skupiny na zákazníka; granty zo SSO sa pri každom prihlásení synchronizujú. Mení pravidlo „grant len pridáva, globálnu rolu obmedziť nevie“ (obmedzuje rola `none`) a uzatvára SSO otázky (3) a (4). „Viac organizácií“ ostáva v F4b. Zmena formátu manifestu ani schémy nie je. Detail: `docs/superpowers/specs/2026-11-30-customers-design.md`. |
| 1. 12. 2026 | Mená projektov `zákazník/projekt` (menný priestor zákazníka); viac organizácií a hostia odložené | Slug projektu je unikátny v rámci zákazníka, plné meno `acme/project-one` (oddeľovač `/`, bez predpony) používa CLI, API, manifest aj web; zákazník je voliteľný. Staré holé meno funguje s varovaním, kým je jednoznačné; projekt bez zákazníka sa nedá založiť pod menom, ktoré nesie projekt zákazníka (nikdy tichá zámena cieľa). V URL je plné meno jeden segment (`%2F`), reverzná proxy ho musí prepustiť nezmenené. Je v jadre (Community). Zmena formátu manifestu ani schémy nie je. Návrh „viac organizácií a hostia“ (`docs/superpowers/specs/2026-12-01-organizations-design.md`) ostáva odložený – pre agentúru stačí zákazník. Detail: `docs/superpowers/specs/2026-12-01-customer-namespaces-design.md`. |

**Návrhy na schválenie** (implementované, ale menia alebo spresňujú predošlé rozhodnutia; do schválenia nie sú v tabuľke vyššie)

| Návrh | Prečo | Čo platí v kóde teraz |
| --- | --- | --- |
| Výnimky z pravidla „`organization_id` prvý stĺpec každého indexu“ pre globálne vyhľadávacie kľúče: hash tokenu, hash relácie, e-mail pri prihlásení, id odkazu Send; a systémová tabuľka migrácií | Server podľa nich zisťuje, ku ktorej organizácii požiadavka patrí – organizáciu ešte nepozná | Tieto indexy sú globálne; test ich má vymenované |
| Send šifruje libsodium (nie WebCrypto AES-256-GCM, ako písala táto analýza) | Pravidlo libsodium; jeden formát pre web aj CLI | libsodium; web preto potrebuje CSP `'wasm-unsafe-eval'` (povoľuje kompiláciu WebAssembly, nie `eval` JavaScriptu) |
| Správu tokenov (vytvoriť, odvolať) smie aj Maintainer, nielen Admin | Maintainer publikuje a nasadzuje – deploy tokeny potrebuje; každé vytvorenie chce čerstvé 2FA a token nedostane viac, než má rola | Maintainer aj Admin |
| Rate limiting verejných stránok Sendu v pamäti procesu (nie v PostgreSQL) | Jednoduché pre jednu inštanciu; za reverznou proxy treba dôverovať `X-Forwarded-For` | V pamäti, 30 požiadaviek/min na adresu (od SEC-04 aj prihlásenie a passkey prihlásenie); zámok účtu po chybných prihláseniach je v PostgreSQL. Send: najviac 20 aktívnych odkazov na používateľa |
| Snapshoty bez hodnôt aj pri ne-secret premenných | Prísnejšie, než analýza dovoľuje; menej dát na serveri | Len stav a odtlačok |

**Stav implementácie (26. 11. 2026):** F1, F2, F2b, F3 (okrem produkčného docker compose a testu upgradu DB) a F3v sú hotové, vrátane zálohy A aj B a passkeys. Otvorené: Brána MVP (reálny deploy), rotácie kľúčov, „požiadavka na secret“ / `envguard request`, notifikácia a `.pfx` pri Sende, pripomienka skúšky obnovy, PDF obnovovacieho kľúča, F4 Enterprise. Ako to vyskúšať: `docs/LOCAL.md`.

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
| Distribúcia CLI | npm balík + samostatný spustiteľný súbor (Bun `--compile`) | Funguje aj na serveri bez Node.js. *27. 11. 2026: vydávajú sa zatiaľ len binárky (GitHub Release) a image (GHCR) – npm scope `@envguard` je obsadený, npm až po kontrole názvu (`docs/RELEASE.md`).* |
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
| F4 · Enterprise | 4–6 týždňov | licencia, SSO (OIDC), SCIM, roly podľa prostredia, schvaľovanie (štyri oči), audit do SIEM, device flow |
| **Brána Pred predajom** | | externý pentest · licencia `ee/` a CLA · kontrola názvu · hranica `ee/` (pozri nižšie) |
| F4b · Enterprise 2 | 5–7 týždňov | politiky, JIT a break-glass, prehľad prístupov a reporty, audit s hash reťazou, drift a upozornenia, viac organizácií, report hygieny, politiky Sendu |
| F4c · Enterprise 3 | podľa záujmu zákazníkov | SAML, Azure Key Vault (na požiadanie; AWS a Transit hotové), HA, offline balík |
| Neskôr | | rotácie kľúčov, automatická rotácia cez API, externý vault, cloud, import z iných nástrojov |

Oproti pôvodnému plánu pribudla fáza 2b: lokálne `envguard ui` dodá Release Diff aj Inspector bez servera. Server (F3) príde hneď po MVP, keďže EnvGuard bude produkt.

Lokálne účty s 2FA a roly (Community) sú súčasťou fázy 3. SSO, SCIM, roly per prostredie, schvaľovanie a licenčný kľúč tvoria fázu F4 · Enterprise, odhadom 4–6 týždňov; F4b a zvyšok F4c (SAML, Azure Key Vault, HA, offline balík) prídu po prvom predaji; KMS (AWS, Transit) z F4c je hotový pred predajom. Medzi serverom a Enterprise je nová fáza F3v · Vault a Send (5–7 týždňov) – pred ňou musí byť navrhnutý postup zálohy a obnovy koreňového kľúča. Spolu 20–28 týždňov do predajnej verzie; pred predajom ešte externý penetračný test.
