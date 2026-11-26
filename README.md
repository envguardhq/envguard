# EnvGuard

Správa, porovnávanie a migrácia `.env` konfigurácie medzi verziami aplikácie – CLI pre bash deploye, webové rozhranie, vault a jednorazové odosielanie secrets.

| Dokument | Obsah |
| --- | --- |
| [CLAUDE.md](CLAUDE.md) | Záväzné rozhodnutia, bezpečnostné pravidlá a príkazy (čítajú ho Claude aj Cursor) |
| [docs/GETTING_STARTED.md](docs/GETTING_STARTED.md) | Začíname: nový projekt a nasadenie do existujúceho |
| [docs/ANALYSIS.md](docs/ANALYSIS.md) | Kompletná technická analýza |
| [docs/ROADMAP.md](docs/ROADMAP.md) | Fázy a úlohy, aktuálne F1 · Core |
| [docs/DESIGN.md](docs/DESIGN.md) | Návrh UI a vizuálny štýl |
| [examples/shop-backend](examples/shop-backend) | Príklad `env.schema.yaml` a `.envguardrc` |

## Štart

Potrebuješ Node.js 22+ a pnpm (`corepack enable`).

```bash
pnpm install
pnpm test
pnpm typecheck
```

## Štruktúra

```
packages/core     YAML schéma, manifest, CST parser .env, diff, migrácie, secrets (bez I/O)
packages/cli      príkaz envguard, drivery file a ssh
packages/web      webové rozhranie (F2b / F3)
packages/server   server, PostgreSQL (F3)
ee/               Enterprise kód s vlastnou licenciou
schema/           JSON Schema pre env.schema.yaml (dopĺňanie v editore)
examples/         ukážkový projekt
```

Licencia: zatiaľ nerozhodnutá (pozri `docs/ROADMAP.md`).
