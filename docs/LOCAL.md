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

Začať odznova (zmaže lokálnu databázu, kľúč vaultu aj `tmp/local`): `pnpm local:reset`, potom znova `local:up` a `local:seed`.

## Čo si vyskúšať vo webe (http://localhost:8080)
1. **Prihlásenie** `admin@envguard.local` + heslo zo seedu → nové heslo → naskenuj QR kód → kód z aplikácie.
2. **Prehľad** – projekt, posledná aktivita, expirujúce tokeny.
3. **Release Diff** – 1.2.0 → 1.30.0: pridané, zmenené, premenované (MAIL_HOST → SMTP_HOST), odstránené.
4. **Tokeny** – nový deploy token (vyžiada kód 2FA); token sa ukáže len raz.
5. **Systém → Nastaviť zálohu kľúča** – vygeneruje sa obnovovací kľúč `EGRK1-…`; ulož si ho, prepíš 2 skupiny → vault je zapnutý. V Systéme potom vyskúšaj **Skúšku obnovy** (vlož kľúč).
6. **Vault** – zapni vault pre `shop-backend`, klikni na navrhnutú cestu `payments/gateway`, ulož hodnotu (napr. `sk_live_test_123`). **Zobraziť** vyžiada 2FA a po 30 s hodnotu skryje. Verzie a návrat na starú verziu.
7. **Používatelia** – pridaj používateľa (dostane dočasné heslo), zmeň rolu, zablokuj.
8. **Audit log** – všetko vyššie, bez hodnôt.
9. **Send** – jednorazový odkaz na súbor alebo text (otvor ho v anonymnom okne).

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

Osobný token pre seba: web → Tokeny → Osobný → potom `$CLI login --registry http://localhost:8080` (token vloží do `~/.envguardrc`). Zverejnenie novej verzie: `$CLI export --version 1.31.0 --publish` (token s `manifest:publish`, napr. „ci token“ zo seedu).

Obnova vaultu na „novom serveri“: zastav server, zmaž `tmp/local/data/root.key` → vault je zamknutý (ostatné funguje) → `echo 'EGRK1-…' | DATABASE_URL=postgres://envguard:envguard-local-only@127.0.0.1:5433/envguard ENVGUARD_DATA_DIR=tmp/local/data node packages/server/dist/index.js recover`.

## Automatický prechod (overenie)
`pnpm team:e2e` – vlastná databáza `envguard_e2e` a port 8090 (tvoje lokálne dáta nemení): prihlásenie s 2FA, diff, token, záloha a vault, skutočné CLI `sync` prod (kľúč z vaultu) + staging, Inspector, používatelia, audit, systém, EN. Snímky v `tmp/shots/team-*.png`.

## Čo zatiaľ nie je
Passkeys, záloha kľúča B (Shamir), heslo navyše pri Send, rotácie kľúčov, Enterprise (SSO, SCIM, KMS, licencia) – v ROADMAP ako `[ ]`.
