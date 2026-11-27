# EnvGuard

**Konfigurácia `.env` pod kontrolou naprieč verziami aplikácie.** Schéma premenných žije v kóde, každý release z nej dostane nemenný manifest a deploy skript pred nasadením overí, či `.env` na serveri zodpovedá novej verzii. Ak nie, chýbajúce hodnoty bezpečne doplní.

CLI pre bash deploye · webové rozhranie pre tím · šifrovaný vault · jednorazové odovzdanie secrets · audit.

![Release Diff – čo prinesie prechod na novú verziu](docs/design/screenshots/Main.png)

## Prečo

Nová verzia aplikácie pridá premennú, inú premenuje a ďalšiu zruší. Deploy prejde, aplikácia spadne na chýbajúcom `PAYMENT_API_KEY`, a niekto ručne edituje `.env` na produkcii. EnvGuard túto zmenu zachytí ešte pred nasadením:

- **vie, čo sa zmenilo** medzi dvoma verziami (pridané, zmenené, premenované, odstránené),
- **vie, čo chýba** v konkrétnom `.env` a čo je neplatné,
- **doplní to** – vygeneruje secrets, prenesie hodnotu pri premenovaní, na zvyšok sa opýta (alebo ich vezme z `--answers` vo CI),
- **nezmení nič iné** – komentáre, poradie aj neznáme riadky v `.env` ostanú bajt po bajte.

`.env` zostáva na serveri, kde bol. EnvGuard nemení váš deploy model, len doň pridá kontrolu.

## Ako to funguje

```mermaid
flowchart LR
  S[env.schema.yaml<br/>v repozitári] -->|envguard export| M[manifest verzie<br/>env.manifest.json]
  M -->|--publish| R[(Register<br/>envguard-server)]
  R --> C[envguard check / sync<br/>v deploy skripte]
  C -->|zámok · záloha · atomický zápis| E[.env na serveri<br/>file / ssh]
  R --> W[Web UI<br/>Release Diff · Inspector · Vault]
```

1. **Schéma** – `env.schema.yaml` je jediný zdroj pravdy. Povinný je len názov a `kind`, zvyšok je voliteľný.
2. **Manifest** – pri release builde `envguard export` skompiluje schému do nemenného manifestu pre danú verziu (aj s migráciami ako premenovanie).
3. **Kontrola** – `envguard check` porovná cieľový `.env` s manifestom a vráti exit kód, na ktorý reaguje bash.
4. **Synchronizácia** – `envguard sync` urobí zálohu a doplní, čo chýba. Hodnoty secrets nikdy nevypíše.

```yaml
# env.schema.yaml
APP_KEY:
  kind: secret
  generate: base64:32          # sync vygeneruje sám

MAILER:
  kind: select
  options: [smtp, ses, log]
  default: smtp
  since: 1.30.0

PAYMENT_API_KEY:
  kind: string
  pattern: ^sk_(live|test)_
  source: vault:payments/gateway   # hodnota z vaultu, nie od operátora

SENTRY_DSN:
  kind: url
  required: false
  env:
    prod: { required: true }   # povinné len v prostredí prod

$migrations:
  - { since: 1.18.0, rename: MAIL_HOST, to: SMTP_HOST }      # hodnota sa prenesie
  - { since: 1.30.0, remove: LEGACY_CACHE, reason: Replaced by Redis }
```

```bash
# deploy.sh
envguard check --profile prod --to "$VERSION"
case $? in
  0) ;;                                                   # všetko sedí
  3) envguard sync --profile prod --to "$VERSION" \
       --non-interactive --answers /secure/prod.json ;;   # treba doplniť
  9) echo "čaká na schválenie (Enterprise)" >&2; exit 1 ;; # druhá osoba schváli vo webe, potom znova
  *) exit 1 ;;                                            # neplatné hodnoty, nedostupný cieľ…
esac
```

![CLI – check povie, čo chýba, sync to doplní](docs/design/screenshots/Cli.png)

## Čo obsahuje

| | |
| --- | --- |
| **CLI** `envguard` | `init` (schéma z existujúceho `.env`), `export`, `codegen` (TypeScript typy), `schema lint`, `check`, `sync`, `diff`, `config`, `send`, `login`, `ui`. Drivery `file` a `ssh` – na server sa nič neinštaluje, stačí `sh`, `cat`, `mv`. |
| **Lokálne UI** `envguard ui` | Release Diff a Environment Inspector v prehliadači, bez servera, len na `127.0.0.1`. |
| **Server a web** | Register manifestov, používatelia a roly, deploy a osobné tokeny, 2FA (TOTP aj passkeys), audit log, snapshoty prostredí (len HMAC odtlačky, nikdy hodnoty). SK a EN. |
| **Vault** | Šifrované secrets s verziami a návratom späť; `sync` si ich vezme sám cez `source: vault:…`. Zobrazenie aj zápis len po opätovnom overení 2FA. Zapne sa až po potvrdenej zálohe koreňového kľúča. |
| **Send** | Jednorazový odkaz na súbor alebo text. Šifruje sa v prehliadači, kľúč je len za `#` v URL, server ho nikdy nevidí. |

Exit kódy CLI sú stabilné a určené pre skripty:

| Kód | Význam | Kód | Význam |
| --- | --- | --- | --- |
| `0` | OK | `5` | len varovania (pri `--strict`) |
| `1` | neočakávaná chyba | `6` | cieľ nedostupný |
| `2` | chybné použitie | `7` | manifest nenájdený |
| `3` | treba `sync` | `8` | autentifikácia |
| `4` | neplatné hodnoty | | |

## Bezpečnosť

- Hodnota secretu nejde na stdout, do `--json`, logov, auditu ani chybových hlášok. Na server ide len do vaultu.
- Porovnávanie secrets len cez HMAC-SHA256 odtlačky, nikdy holý SHA-256.
- Kryptografia výhradne cez libsodium (XChaCha20-Poly1305), žiadna vlastná.
- Zápis `.env`: zámok → kontrola etagu → záloha `.env.bak.<ts>` → dočasný súbor + `fsync` + `rename`. Posledných 5 záloh ostáva.
- Tokeny s prefixom `egp_` / `egd_`, na serveri len hash. SSH nikdy so `StrictHostKeyChecking=no`.

## Vyskúšaj si to

Potrebuješ Node.js 22+, pnpm (`corepack enable`) a Docker.

```bash
pnpm install
pnpm docker:up     # PostgreSQL + server s webom na http://localhost:8080
pnpm docker:seed   # demo: admin, projekt shop-backend, verzie 1.2.0 a 1.30.0, tokeny
```

`docker:seed` vypíše heslo admina a tokeny **len raz**. Prihlásenie je vždy heslo + kód z aplikácie na overovanie. Prehliadka webu krok za krokom a CLI proti lokálnemu serveru sú v [docs/LOCAL.md](docs/LOCAL.md).

Do vlastného projektu: [docs/GETTING_STARTED.md](docs/GETTING_STARTED.md) – nový projekt od prvej premennej aj nasadenie do projektu, ktorý už má `.env` s desiatkami premenných.

## Vývoj

```bash
pnpm test          # Vitest, všetky balíky
pnpm typecheck     # tsc --noEmit
pnpm build
pnpm team:e2e      # web + CLI end-to-end proti PostgreSQL a Chrome
pnpm send:e2e      # Send end-to-end
```

```
packages/core     schéma, manifest, CST parser .env, diff, migrácie, secrets – bez I/O, beží aj v prehliadači
packages/cli      príkaz envguard, drivery file a ssh, lokálne UI
packages/web      React aplikácia pre lokálny aj tímový režim
packages/server   REST API, PostgreSQL (Drizzle), vault, Send; servíruje aj web
ee/               Enterprise kód s vlastnou licenciou
schema/           JSON Schema pre env.schema.yaml (dopĺňanie vo VS Code)
examples/         ukážkový projekt shop-backend
```

TypeScript (strict), pnpm workspaces, Hono, Drizzle, PostgreSQL. Pravidlá pre prispievanie (aj pre AI asistentov) sú v [CLAUDE.md](CLAUDE.md).

## Dokumentácia

| Dokument | Obsah |
| --- | --- |
| [docs/GETTING_STARTED.md](docs/GETTING_STARTED.md) | Začíname: nový projekt a nasadenie do existujúceho |
| [docs/LOCAL.md](docs/LOCAL.md) | Lokálne spustenie servera, webu a CLI |
| [docs/ANALYSIS.md](docs/ANALYSIS.md) | Kompletná technická analýza a prijaté rozhodnutia |
| [docs/ROADMAP.md](docs/ROADMAP.md) | Fázy a úlohy |
| [docs/DESIGN.md](docs/DESIGN.md) | Návrh UI a vizuálny štýl |
| [docs/QA.md](docs/QA.md) | Nálezy z testovania a stav opráv |
| [docs/RELEASE.md](docs/RELEASE.md) | Vydanie: image, binárky CLI (zatiaľ ručne) |
| [CLAUDE.md](CLAUDE.md) | Záväzné rozhodnutia, bezpečnostné pravidlá a príkazy |

## Stav

Hotové sú fázy F1 (core), F2 (CLI), F2b (lokálne UI), F3 (server a web) a F3v (vault a Send). Pred produkčným nasadením ostáva prvý reálny deploy s `check` + `sync` a self-hosted produkčné nastavenie (TLS, zálohy DB). Enterprise (SSO, SCIM, KMS) je ďalšia fáza – detail v [docs/ROADMAP.md](docs/ROADMAP.md).

Licencia: jadro je pod [AGPL-3.0-only](LICENSE). Priečinok `ee/` má proprietárnu [EnvGuard EE licenciu](ee/LICENSE) – produkčné použitie len s predplatným.

Prispievanie: pred prvým pull requestom treba podpísať [CLA](CLA.md) – bot CLA Assistant o to požiada komentárom v PR.
