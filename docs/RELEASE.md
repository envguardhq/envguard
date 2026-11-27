# Vydanie (release)

Zatiaľ **len ručne**. Automatizácia je úloha v `docs/ROADMAP.md` → Release.

## Čo sa vydáva

| Artefakt | Kam | Poznámka |
| --- | --- | --- |
| Docker image `envguard-server` (Enterprise build, bez licencie beží ako Community) | `ghcr.io/franky238/envguard-server:X.Y.Z` (+ `:latest`, ak to nie je pre-release) | `linux/amd64` + `linux/arm64` |
| CLI ako samostatný spustiteľný súbor (Bun `--compile`) | GitHub Release `vX.Y.Z` (koncept) | `linux-x64`, `linux-arm64` (glibc), `linux-*-musl` (Alpine, potrebuje `apk add libstdc++`), `darwin-x64`, `darwin-arm64` + `SHA256SUMS` + `LICENSE` |

Npm balík CLI zatiaľ **nie** – scope `@envguard` na npm patrí inému projektu (pozri ROADMAP).

## Postup

1. `node scripts/bump-version.mjs X.Y.Z` – jedna verzia pre celé repo (všetky `package.json` + `version.ts` v CLI a serveri).
2. `pnpm test && pnpm typecheck`, commit `release: vX.Y.Z`, push na `main`.
3. Spusti workflow: GitHub → Actions → **Release** → Run workflow (verzia `X.Y.Z`), alebo
   `gh workflow run release.yml -f version=X.Y.Z`.
   Workflow overí, že verzia sedí s repom a tag ešte neexistuje, spustí testy, potom zostaví a nahrá image a binárky.
4. Skontroluj koncept vydania (GitHub → Releases), doplň poznámky a klikni **Publish** – až vtedy vznikne tag `vX.Y.Z`.

Image sa nahrá hneď v kroku 3 (nie je koncept). Nový balík v GHCR je predvolene súkromný – verejný ho urobí
GitHub → Packages → envguard-server → Package settings → Change visibility.

## Pred prvým verejným vydaním

- Produkčný podpisový kľúč licencií v `ee/server/src/trusted-keys.ts` (dnes prázdny – žiadna licencia sa neoverí).
- Licencie tretích strán: bundle servera má `--legal-comments=none` a image, web ani binárky nenesú `THIRD_PARTY_LICENSES`.
- Názov a ochranná známka (EnvGuard je na npm/GitHub obsadený), potom npm balík.
- Repo verejné (inak je koncept vydania aj image dostupný len tebe).
- macOS binárky nie sú podpísané ani notarizované – stiahnuté prehliadačom ich Gatekeeper zablokuje (`curl` nie).
