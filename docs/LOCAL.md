# Lokálne vyskúšanie EnvGuardu

Celý EnvGuard na jednom počítači: server s webom, PostgreSQL v Dockeri a CLI nad ukážkovým projektom. Nič sa nepripája na vzdialené servery.

## Čo treba
- Node.js 22+, pnpm, Docker (Docker Desktop alebo kompatibilný).
- Aplikácia na overovanie (Google Authenticator, 1Password, Aegis…) – prihlásenie je vždy heslo + kód.

## Spustenie
```bash
pnpm install
pnpm local:up      # PostgreSQL (docker compose, len 127.0.0.1:5433) + build + migrácie
pnpm local:seed    # raz: admin, projekt shop-backend, manifesty 1.2.0 a 1.30.0, dva tokeny
pnpm local:serve   # server + web na http://localhost:8080 (Ctrl-C ukončí)
```
`local:seed` vypíše **heslo admina a tokeny len raz** – skopíruj si ich. Seed odmietne bežať nad neprázdnou databázou.

Dáta: databáza v Docker volume `envguard-local_pgdata`, koreňový kľúč vaultu a súbory Sendu v `tmp/local/data/` (mimo databázy, ako v produkcii). Ukážkový projekt pre CLI je v `tmp/local/shop-backend/`.

Začať odznova (zmaže lokálnu databázu, kľúč vaultu – aj zväzok kontajnera – a `tmp/local`): `pnpm local:reset`, potom znova `local:up` a `local:seed` (alebo `docker:up` a `docker:seed`).

## Alternatíva: všetko v Dockeri
Server s webom beží aj ako kontajner (`envguard-server:local`, ~113 MB: Alpine + Node 24 + jeden zbalený súbor servera).
```bash
pnpm docker:up     # postaví obraz a spustí PostgreSQL + server na http://localhost:8080
pnpm docker:seed   # raz: demo dáta cez kontajner (heslo a tokeny len raz)
docker compose --profile app logs -f server
docker compose --profile app down        # zastaví; dáta ostanú
```
- Server v kontajneri má súborový systém len na čítanie, žiadne capabilities a beží ako používateľ `node` (uid 1000).
- Koreňový kľúč vaultu a súbory Sendu sú vo zväzku `envguard-data`, oddelene od databázy (`pgdata`). Záloha databázy tak kľúč neobsahuje.
- Server na hoste (`pnpm local:serve`) aj v kontajneri používajú tú istú databázu, ale **iný priečinok s kľúčom vaultu** – vault zapnutý v jednom bude v druhom zamknutý. Používaj jeden spôsob, prípadne `pnpm local:reset` a začni odznova.
- Obnova vaultu v kontajneri: `echo 'EGRK1-…' | docker compose --profile app run --rm -T server recover`.
- `pnpm team:e2e:docker` a `pnpm send:e2e:docker` prejdú celé overenie proti obrazu.

## Čo si vyskúšať vo webe (http://localhost:8080)
1. **Prihlásenie** `admin@envguard.local` + heslo zo seedu → nové heslo → naskenuj QR kód → kód z aplikácie.
2. **Prehľad** – projekt, posledná aktivita, expirujúce tokeny.
3. **Release Diff** – 1.2.0 → 1.30.0: pridané, zmenené, premenované (MAIL_HOST → SMTP_HOST), odstránené.
4. **Schéma** (Schema Inspector) – všetky premenné jednej verzie abecedne, prepínač verzie, filtre (secrets, vault, generované, nové, zastarané), v detaile popis (`description`), pravidlá slovami, prepisy podľa prostredia a YAML. Predvolené hodnoty secretov sa neukážu.
5. **Tokeny** – nový deploy token (vyžiada kód 2FA); token sa ukáže len raz.
6. **Systém → Nastaviť zálohu kľúča** – A: obnovovací kľúč `EGRK1-…` (ulož si ho, prepíš 2 skupiny), alebo B: 5 častí `EGRS1-…`, z ktorých ľubovoľné 3 obnovia kľúč (na overenie vlož 3). Potom vyskúšaj v Systéme **Skúšku obnovy**.
7. **Vault** – zapni vault pre `shop-backend`, klikni na navrhnutú cestu `payments/gateway`, ulož hodnotu (napr. `sk_live_test_123`). **Zobraziť** vyžiada 2FA a po 30 s hodnotu skryje. Verzie a návrat na starú verziu.
8. **Používatelia** – pridaj používateľa (dostane dočasné heslo), zmeň rolu, zablokuj.
9. **Audit log** – všetko vyššie, bez hodnôt.
10. **Send** – jednorazový odkaz na súbor alebo text; šifruje sa v prehliadači, kľúč je len za `#`. Otvor ho v anonymnom okne – načítanie stránky odkaz nespotrebuje, až tlačidlo Zobraziť; druhé otvorenie hlási „Odkaz už bol použitý“. Voliteľne **heslo navyše** (príjemca ho zadá na stránke; zlé heslo odkaz nespotrebuje). Súkromný kľúč (`BEGIN … PRIVATE KEY`) má vynútené 1 otvorenie, ≤ 24 h a heslo.
11. **Môj účet** (klik na meno vľavo dole) – pridaj **passkey** (Touch ID, Windows Hello, bezpečnostný kľúč), odhlás sa a prihlás sa cez „Prihlásiť sa cez passkey“. Passkey funguje aj namiesto kódu v dialógu 2FA.

## CLI proti lokálnemu serveru
```bash
cd tmp/local/shop-backend
CLI="node ../../../packages/cli/dist/index.js"
export ENVGUARD_REGISTRY=http://localhost:8080
export ENVGUARD_TOKEN=egd_…           # „deploy token“ zo seedu (prod: manifest:read env:report vault:read)

$CLI check --profile prod --to 1.30.0   # exit 3 = treba sync; PAYMENT_API_KEY nie je v needsInput, ak je vo vaulte
$CLI sync --profile prod --to 1.30.0    # interaktívne; PAYMENT_API_KEY sa doplní z vaultu
$CLI diff --from 1.2.0 --to 1.30.0      # verzie z registra
```
Po `sync` pošle CLI snapshot (len odtlačky) – v **Environment Inspector** uvidíš prod. Druhé prostredie: vytvor vo webe token pre `staging` a pridaj si do `tmp/local/shop-backend/.envguardrc` profil `[profile.staging]` s `path = ./staging.env` a `env = staging`.

Lokálne UI bez servera: `$CLI ui` (v priečinku projektu) ponúka Release Diff, Environment Inspector aj **Schému** – popri exportovaných verziách aj rozpracovaný `env.schema.yaml` (s chybami schémy, ak ich má).

Send z CLI (osobný token): `$CLI send cert.pem --expires 24h --views 1` vypíše odkaz; `--password` sa na heslo spýta v termináli (pri súkromnom kľúči sa pýta vždy).

Osobný token pre seba: web → Tokeny → Osobný → potom `$CLI login --registry http://localhost:8080` (token vloží do `~/.envguardrc`). Zverejnenie novej verzie: `$CLI export --version 1.31.0 --publish` (token s `manifest:publish`, napr. „ci token“ zo seedu).

Obnova vaultu na „novom serveri“: zastav server, zmaž `tmp/local/data/root.key` → vault je zamknutý (ostatné funguje) → `echo 'EGRK1-…' | DATABASE_URL=postgres://envguard:envguard-local-only@127.0.0.1:5433/envguard ENVGUARD_DATA_DIR=tmp/local/data node packages/server/dist/index.js recover`.

## Automatický prechod (overenie)
- `pnpm team:e2e` – vlastná databáza `envguard_e2e` a port 8090 (tvoje lokálne dáta nemení): prihlásenie s 2FA, diff, token, záloha a vault, skutočné CLI `sync` prod (kľúč z vaultu) + staging, Inspector, používatelia, audit, systém, passkey (virtuálny autentifikátor Chrome), EN. Snímky v `tmp/shots/team-*.png`.
- `pnpm send:e2e` – databáza `envguard_send_e2e`, port 8091: Send textu aj súboru so súkromným kľúčom, otvorenie bez prihlásenia, druhé otvorenie, audit, rate limit, kontrola, že kľúč ani obsah neodišli na server.

## Čo zatiaľ nie je
Rotácie kľúčov, PDF obnovovacieho kľúča (je len tlač z prehliadača), koreňový kľúč v Azure Key Vault (AWS KMS a Transit sú v Enterprise hotové, pozri `docs/ANALYSIS.md`).
