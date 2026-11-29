# Vydanie (release)

**Automaticky** pri každom pushi na `main` (`.github/workflows/release.yml`). Pushe, ktoré menia len dokumentáciu
(`*.md`, `docs/`), release nespúšťajú.

## Čo sa vydáva

| Artefakt | Kam | Poznámka |
| --- | --- | --- |
| Docker image `envguard-server` (Enterprise build, bez licencie beží ako Community) | `ghcr.io/envguardhq/envguard-server:X.Y.Z` (+ `:latest`, ak to nie je pre-release) | `linux/amd64` + `linux/arm64` |
| CLI ako samostatný spustiteľný súbor (Bun `--compile`) | GitHub Release `vX.Y.Z` | `linux-x64`, `linux-arm64` (glibc), `linux-*-musl` (Alpine, potrebuje `apk add libstdc++`), `darwin-x64`, `darwin-arm64` + `SHA256SUMS` + `LICENSE` |

Npm balík CLI zatiaľ **nie** – pôjde pod scope `@envguardhq` (scope `@envguard` na npm patrí inému projektu).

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
   poznámky z commitov).

Commit, ktorý pushne workflow (`GITHUB_TOKEN`), ďalší beh nespustí – nevznikne slučka. Ručné spustenie (napr. po
zlyhaní buildu): GitHub → Actions → **Release** → Run workflow, alebo opakovanie zlyhaných jobov.

Ak bude `main` chránený pravidlami (len cez PR), treba workflow povoliť pushovať: v rulesete pridaj
**GitHub Actions** do bypass listu.

Nový balík v GHCR je predvolene súkromný – verejný ho urobí GitHub → Packages → envguard-server → Package settings →
Change visibility.

## Pred prvým verejným vydaním

- Licencie tretích strán: bundle servera má `--legal-comments=none` a image, web ani binárky nenesú `THIRD_PARTY_LICENSES`.
- Názov a ochranná známka (EnvGuard je na npm/GitHub obsadený), potom npm balík.
- Repo verejné (inak sú vydania aj image dostupné len členom organizácie).
- macOS binárky nie sú podpísané ani notarizované – stiahnuté prehliadačom ich Gatekeeper zablokuje (`curl` nie).
