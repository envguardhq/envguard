# Začíname s EnvGuard

Dva spôsoby, ako začať: **A** – nový projekt od prvej premennej, **B** – existujúci projekt, ktorý už má `.env` s množstvom premenných.
Detaily formátov a príkazov sú v [ANALYSIS.md](ANALYSIS.md) (Schéma a manifest, CLI príkazy).

Základné pravidlo pre oba scenáre: **`.env` sa ručne needituje.** Zmena začína v `env.schema.yaml`, pokračuje `envguard export` a končí `envguard sync`.

## Čo patrí do gitu

| Súbor | Git | Poznámka |
| --- | --- | --- |
| `env.schema.yaml` | áno | jediný zdroj pravdy |
| `.envguardrc` | áno | projekt, profily, register – nikdy tokeny (tie sú v `~/.envguardrc` alebo `.envguardrc.local`) |
| `.envguardrc.local` | **nie** | osobné prepisy a tokeny (práva 0600); `init` ho pridá do `.gitignore` |
| `env.manifest.json` | podľa potreby | build artefakt; použije sa, ak je to požadovaná verzia (alebo bez `--to`), inak sa verzia stiahne z registra (bez registra kód 7) |
| `.env`, `.env.bak.*` | **nie** | hodnoty a zálohy so secrets |

`envguard init` pridá do `.gitignore` len `.envguardrc.local` (osobné prepisy, môže obsahovať tokeny). Ostatné pridaj ručne:

```gitignore
.env
.env.*
!.env.example
```

## A – Nový projekt

```bash
envguard init
```

Bez `.env` vznikne prázdny `env.schema.yaml` a `.envguardrc` s profilom `local` (`driver = file`, `path = ./.env`).

**Prvá premenná** sa píše do schémy. Povinný je len názov a `kind`:

```yaml
APP_KEY:
  kind: secret
  generate: base64:32
```

**Vydanie verzie a vytvorenie `.env`:**

```bash
envguard schema lint                 # pasce YAML (08, yes, 1e3 …)
envguard export --version 0.1.0      # → env.manifest.json (bez --version sa vezme z package.json)
envguard sync --profile local        # vytvorí .env, vygeneruje APP_KEY, zapíše hlavičku s verziou
```

Výsledný `.env`:

```dotenv
# envguard: version=0.1.0 synced=…
# --- added by envguard 0.1.0 (…) ---
APP_KEY=…
```

**TypeScript (voliteľné):** `envguard codegen --lang ts --out src/env.ts` vygeneruje typovaný loader. Aplikácia pri štarte zlyhá so zrozumiteľnou chybou. S codegenom sa hodí `defaults = skip` v profile, aby `.env` obsahoval len to, čo sa líši od predvolených hodnôt.
PHP / WordPress: pri štarte alebo v deploy skripte volaj `envguard check --profile local`.

**Každá ďalšia premenná** prechádza rovnakým cyklom:

```yaml
MAILER:
  kind: select
  options: [smtp, ses, log]
  default: smtp
  since: 0.2.0
```

```bash
envguard export --version 0.2.0
envguard sync --profile local        # spýta sa na MAILER, predvybraté smtp
```

**Premenovanie a odstránenie** sa robí cez `$migrations`, nie v `.env`. Sync hodnotu prenesie pod nový názov, prípadne starú premennú zakomentuje:

```yaml
$migrations:
  - { since: 0.3.0, rename: MAIL_HOST, to: SMTP_HOST }
  - { since: 0.4.0, remove: LEGACY_CACHE, reason: Nahradené Redisom }
```

## B – Existujúci projekt

**1. Import z aktuálneho `.env`**

```bash
envguard init                        # alebo --env .env.production
```

Do schémy sa prenesú **len názvy a odhadnuté typy**, hodnoty nikdy. Odhad:

| Podľa | Výsledok |
| --- | --- |
| názov obsahuje `PASSWORD`, `PASSWD`, `SECRET`, `TOKEN`, `SALT`, `PRIVATE`, `CREDENTIAL`, končí `_PASS` alebo `_KEY`, alebo je to `KEY` | `secret` |
| dlhý náhodný reťazec (≥ 24 znakov, písmená aj číslice) | `secret` |
| `true` / `false` | `boolean` |
| `*PORT` s číslom 1–65535 | `port` |
| číslo | `number` |
| `scheme://…` s heslom (`user:heslo@`) alebo s parametrom ako `password`, `token`, `key`, `sig` v query | `secret` |
| `scheme://…` | `url` |
| e-mail | `email` |
| prázdna hodnota | `string` + `required: false` |
| inak | `string` |

Názvy s inými znakmi ako písmená, číslice a `_` sa preskočia s varovaním.

**2. Revízia schémy (najdôležitejší krok)**

- Oprav typy, ktoré odhad nevystihol. Napríklad `APP_ENV=production` vyjde ako `string`; vhodnejší je `select` s `options: [local, staging, production]`.
- Doplň `default`, `label`, `hint`. Ukážu sa pri syncu a vo webe.
- Pri secretoch doplň `generate`. Existujúce hodnoty sa nemenia, generuje sa len chýbajúca hodnota (napr. pri novom prostredí).
- Rozdiely medzi prostrediami: `env: { prod: { required: true } }`.

**3. Prvá verzia = aktuálny stav aplikácie**

```bash
envguard schema lint
envguard export --version 2.4.0      # aktuálna verzia aplikácie
envguard check --profile local       # cieľ: exit 0
envguard sync --profile local        # prvý sync len doplní hlavičku s verziou (+ záloha .env.bak.<ts>)
```

Ak `check` hlási `invalid`, buď je zlý odhad typu (oprav schému), alebo zlá hodnota (oprav ju cez `sync`).
Komentáre, poradie a riadky, ktoré EnvGuard nepozná, zostanú v `.env` nezmenené.

**4. Ostatné prostredia**

`init` vidí len jeden súbor. Profily `staging`/`prod` doplň do `.envguardrc`:

```ini
[profile.prod]
driver  = ssh
host    = deploy@app1.firma.sk
path    = /srv/shop/.env
confirm = true
```

Potom porovnaj:

```bash
envguard check --profile prod
envguard diff local prod             # secrets len SET / MISSING a zhoda, nikdy hodnoty
```

| Stav | Čo s tým |
| --- | --- |
| `extra` – premenná je na serveri, ale nie v schéme | doplň ju do schémy, alebo `$migrations: remove` |
| `missing` – chýba na serveri | `required: false`, `default`, alebo ju doplní `sync` |
| `invalid` | oprav typ v schéme alebo hodnotu cez `sync` |

Opakuj, kým `check` neprejde na všetkých profiloch bez zápisu. Potom sa projekt riadi rovnako ako v scenári A.

## Deploy a tím

Do deploy skriptu pridaj `check`, pri kóde 3 alebo 4 spusti `sync` (celý blok a tabuľka exit kódov: [ANALYSIS.md → CLI príkazy](ANALYSIS.md#cli-príkazy)):

```bash
set +e; envguard check --profile prod --to "$VERSION" --quiet; rc=$?; set -e
case $rc in
  0)   ;;
  3|4) envguard sync --profile prod --to "$VERSION" ;;
  9)   echo "release waits for approval – approve it in the web (Approvals), then deploy again" >&2; exit 1 ;;   # Enterprise
  *)   echo "envguard failed (exit $rc)" >&2; exit 1 ;;   # 6 nedostupný cieľ, 7 manifest… – nesyncovať
esac
```

V CI bez terminálu: `--set KEY=VALUE`, `--answers answers.json` alebo `--accept-defaults`. Bez odpovedí sync skončí kódom 3 a vypíše, čo chýba. Profil s `confirm = true` (tu `prod`) potrebuje navyše `--confirm prod`, inak sync bez terminálu skončí kódom 2:

```bash
  3|4) envguard sync --profile prod --to "$VERSION" --confirm prod --non-interactive --answers /secure/prod.json ;;
```

Tím so serverom: `envguard login` (token sa uloží do `~/.envguardrc`, zvlášť pre každý register) a `envguard export --publish` nahrá manifest do registra.

Ak server drží projekty viacerých zákazníkov (Zákazníci, aj v Community), projekt sa volá `<zákazník>/<projekt>`: v `.envguardrc` `project = acme/project-one`, v príkaze `envguard export --project acme/project-one`. Holé meno (`project = shop`) funguje ďalej, kým je jednoznačné, pre volajúceho s oprávnením cesty globálne – osobný token vždy, granty preň neplatia (deploy token ním nájde svoj projekt vždy); pri viacerých zákazníkoch s projektom `shop` server odpovie `project_ambiguous` (exit 2) a treba plné meno. Keď holé meno funguje, CLI raz vypíše na stderr `warning: project shop is now acme/shop – set project = acme/shop in .envguardrc`. Reverzná proxy pred serverom musí prepustiť `%2F` nezmenené (Apache `AllowEncodedSlashes NoDecode`, nginx `proxy_pass` bez časti URI), inak CLI hlási projekt ako nenájdený (s radou skontrolovať proxy).
