# Menný priestor zákazníka v mene projektu (`acme/project-one`) – návrh

Dátum: 1. 12. 2026 · Stav: implementované 1. 12. 2026

## Zámer
Firma (typicky pár ľudí) spravuje na jednom serveri projekty viacerých klientov. Chce ich mať štruktúrované podľa klienta tak, aby dvaja klienti mohli mať projekt s rovnakým menom: `acme/project-one`, `globex/project-one`. Žiadne samostatné prihlasovanie, práva ani šifrovanie navyše – na to slúži zákazník (`2026-11-30-customers-design.md`), ktorý už existuje. Chýba len **menný priestor**: dnes je slug projektu unikátny v celej organizácii (`projects_org_slug`), takže druhý `project-one` sa založiť nedá.

Návrh „viac organizácií a hostia“ (`2026-12-01-organizations-design.md`) je na tento prípad zbytočne veľký a je odložený.

## Rozhodnuté (1. 12. 2026)
- Zápis **`<zákazník>/<projekt>`**, oddeľovač `/`, bez predpony (`@` by v PowerShell a YAML vyžadoval úvodzovky).
- **Zákazník je voliteľný:** projekt bez zákazníka sa volá ako dnes (`project-one`).
- **Staré holé meno funguje s varovaním,** kým je jednoznačné.
- **Presun k inému zákazníkovi:** náhľad presunu upozorní na zmenu mena; staré meno zanikne. Výnimka: projekt, ktorý zákazníka nemal, je pod starým holým menom ďalej dostupný ako alias (s varovaním, kým je jednoznačné). *Zmena 1. 12. 2026 pri implementácii.*
- Názov entity ostáva **Zákazník / Client**.
- Menný priestor je v jadre (**Community**), rovnako ako zákazníci. Enterprise naďalej pridáva len prístup podľa zákazníka.

## Ciele
- Projekt má **plné meno**: `acme/project-one` (so zákazníkom) alebo `project-one` (bez zákazníka). Plné meno používa CLI (`.envguardrc`, `--project`, manifest), API aj web.
- Slug projektu je unikátny **v rámci zákazníka** (a medzi projektmi bez zákazníka).
- Existujúce `.envguardrc`, CI a manifesty s holým menom fungujú ďalej, CLI varuje.

## Non-goals
- Vnorené menné priestory (`acme/team/project`).
- Premenovanie slugu zákazníka (dnes sa nedá a ostáva tak – `PATCH /customers/:slug` mení len meno).
- Presmerovanie starého mena po presune projektu.
- Zmena formátu exportu auditu do SIEM (`project` a `customer` ostávajú samostatné slugy).

## Anti-goals (zlyhanie, aj keby to fungovalo)
- Holé meno **potichu** ukáže na iný projekt, než na ktorý ukazovalo doteraz (CI s osobným tokenom by nasadil secrets iného klienta).
- Chyba pri nejednoznačnom holom mene prezradí mená projektov alebo zákazníkov, ktoré používateľ nevidí.
- Varovanie CLI pokazí strojový výstup (`--json`, stdout).

## Obmedzenia
- Záväzné rozhodnutia z `CLAUDE.md` (migrácie len dopredu, expand/contract; `organization_id` prvý stĺpec indexov).
- Formát manifestu sa **nemení**: `project` je už dnes ľubovoľný reťazec (`packages/core/src/schema/manifest.ts`). Mení sa len jeho dokumentovaný význam. `env.schema.yaml` meno projektu neobsahuje, `schema/envguard-schema-v1.json` sa nemení.
- Slug zákazníka aj projektu: `^[a-z0-9][a-z0-9._-]{0,99}$` – `/` v ňom nie je, plné meno je preto jednoznačne rozdeliteľné.
- Vyhľadanie projektu je na jednom mieste – `resolveProject` (`packages/server/src/admin.ts`); volá ho `ctx.project` (21 ciest `/api/v1/projects/:p…`), správa projektov (náhľad presunu a `PATCH`) a CLI servera, cez `findProject` (bez väzby na token, 409 pri nejednoznačnosti) granty, tokeny a filter auditu. *Skutočnosť 1. 12. 2026.*

## Návrh

### Dáta (migrácia, expand → contract)
- Nový unikátny index (`organization_id`, `coalesce(customer_id, '00000000-0000-0000-0000-000000000000')`, `slug`).
- Starý `projects_org_slug` sa zruší (contract) až po novom indexe, v tej istej migrácii – dnešné dáta ho spĺňajú (slugy sú unikátne globálne).
- Plné meno sa neukladá – počíta sa (`customers.slug || '/' || projects.slug`), takže presun projektu ho zmení bez ďalšieho zápisu.

### Vyhľadanie projektu (`findProject`)
Vstup je plné meno z URL, `.envguardrc` alebo tela požiadavky:
1. `acme/project-one` → zákazník `acme` (v organizácii) a jeho projekt `project-one`.
2. `project-one` (bez `/`) → projekt **bez zákazníka** s týmto slugom.
3. Ak taký nie je (**alias pre staré meno**): token viazaný na projekt (deploy token) → jeho projekt, ak má tento slug. Inak práve jeden projekt so slugom `project-one` u niektorého zákazníka → ten. Viac takých → chyba (nižšie).
   Alias platí len pre volajúceho, ktorý má oprávnenie danej cesty globálne (nie len cez grant), a pre deploy token (jeho vlastný projekt). Kto má oprávnenie cesty len z grantu (rola „Len pridelené“, ale aj napr. globálny Viewer s grantom Maintainer pri zápise do vaultu), musí použiť plné meno – inak by z rozdielu odpovedí zistil, či iný zákazník má projekt s rovnakým slugom (bezpečnostný nález NS-1, *zmena 1. 12. 2026*). Nejednoznačné holé meno vráti 409 `project_ambiguous` rovnako na všetkých cestách (aj v telách požiadaviek a filtroch), volajúci s oprávnením len z grantu dostane rovnakú odpoveď ako pri neexistujúcom projekte.
- Výsledok nesie **kanonické meno** a príznak `viaAlias`.
- Neznámy, cudzí aj nejednoznačný projekt bez prístupu, a holé meno pre volajúceho s oprávnením cesty len z grantu: rovnaká 403/404 ako dnes. Nejednoznačné holé meno pre volajúceho s oprávnením cesty globálne: 409 `project_ambiguous` – „Project project-one exists for several clients; use <client>/project-one“ **bez vymenovania** zákazníkov.

**Pravidlo proti tichej zámene:** projekt bez zákazníka so slugom `x` sa nedá založiť (ani do neho presunúť projekt), ak existuje `<niekto>/x` – 409 `project_name_taken_by_alias` („x is used by client projects; pick another name or a client“). Holé meno tak nikdy nezmení cieľ potichu: buď ukazuje na projekt bez zákazníka, alebo je alias. Druhý `globex/x` vedľa `acme/x` alias len **zruší** (CI s osobným tokenom dostane chybu, nie cudzí projekt; deploy tokeny fungujú ďalej podľa bodu 3).

### API (jadro)
- `:p` v `/api/v1/projects/:p…` je plné meno, kódované ako jeden segment (`acme%2Fproject-one` – tak to posiela už dnešné CLI cez `encodeURIComponent`; Hono ho smeruje správne, overené 1. 12. 2026). Tvar s dvomi segmentmi (`/projects/acme/project-one/…`) sa **nepodporuje** – bol by nejednoznačný s dnešnými cestami (`/projects/:p/vault`). Reverzné proxy musí `%2F` prepustiť nezmenené (Apache `AllowEncodedSlashes NoDecode`, nginx `proxy_pass` bez URI) – do dokumentácie nasadenia. *Zmena 1. 12. 2026 pri plánovaní.*
- Každá odpoveď cesty projektu nesie hlavičku **`EnvGuard-Project: <kanonické meno>`**.
- Zoznamy a detail projektu: `slug` ostáva krátky, pribudne **`ref`** = plné meno (`acme/project-one`). `POST /api/v1/projects` ostáva so vstupom `slug` (krátky) + `customer` a vracia aj `ref`; granty a ostatné telá, ktoré menujú projekt, prijímajú plné meno (`project: "acme/project-one"`).
- `GET /api/v1/projects/:p/move-preview` vráti aj `newRef`; kolízia v cieľovom zákazníkovi → 409 `project_exists` už v náhľade.
- `/api/v1/whoami`: `project` = plné meno.

### CLI
- Bez novej syntaxe: `project = acme/project-one` v `.envguardrc`, `envguard export --project acme/project-one`, manifest `"project": "acme/project-one"`. `init` zapisuje ako dnes (`project = <priečinok>`).
- Ak sa hlavička `EnvGuard-Project` líši od mena, ktoré CLI poslalo, vypíše **raz na beh na stderr**: `warning: project project-one is now acme/project-one – set project = acme/project-one in .envguardrc`. Nikdy do stdout ani `--json`.
- Manifest publikovaný so starým menom ostáva platný (manifest je nemenný; server ho priraďuje podľa `:p`). Pri publikovaní server prijme `manifest.project` = plné meno alebo krátky slug projektu z `:p`, iné meno odmietne (400 `manifest_wrong_project`).
- `login` vypisuje meno projektu z odpovede servera (`/api/v1/whoami`); `sync` a `check` v hlavičke vypisujú nastavené meno (`project` z `.envguardrc`, inak `manifest.project`), lebo manifest môže niesť krátky slug. *Zmena 1. 12. 2026 pri implementácii.*
- CLI servera: `create-project acme/project-one` (zákazník musí existovať), `create-token --project acme/project-one`; `seed-demo` zakladá projekt bez zákazníka a meno `zákazník/projekt` odmietne ako chybné použitie. *Zmena 1. 12. 2026 pri implementácii.*

### Web
- Všade plné meno (výber projektu, karty, tokeny, vault, audit, granty). URL `?project=acme%2Fproject-one`.
- Výber projektu pri zákazníkovi „Všetci“ je zoskupený podľa zákazníka (`group` v `Select`), projekty bez zákazníka v skupine „Bez zákazníka“ – len keď niektorý projekt zákazníka má, inak plochý zoznam.
- Formulár nového projektu: zvolený zákazník sa ukáže ako predpona pred slugom (`acme / project-one`); kontrola unikátnosti v rámci zákazníka.
- Potvrdenie presunu: „Projekt sa bude volať **globex/project-one**. Upravte `project` v `.envguardrc` a CI – staré meno prestane fungovať.“; pri projekte bez zákazníka „… staré meno project-one bude fungovať s varovaním, kým bude jednoznačné.“ (SK/EN slovníky, `moveNewName` / `moveNewNameBare`).
- **Vault – kam sa zapisuje:** výber projektu a cesta v hlavičke ukazujú plné meno (`acme/project-one / Vault`). Formulár novej hodnoty a novej verzie má v nadpise projekt aj prostredie („Nová hodnota · acme/project-one · prod“), lebo dnes ukazuje len cestu a prostredie a projekt je vidieť len hore na stránke.
- **Bočné menu v dvoch skupinách** (náčrt `internal/design/static/sk/Namespaces.html`): rámček so zákazníkom navrchu a obrazovkami, ktoré filtruje (Prehľad, Schéma, Release Diff, Inspector, Vault, Schvaľovanie, Audit, Tokeny); pod ním skupina **„Celá organizácia“** (Používatelia, Send, Systém), ktorú zákazník nefiltruje. Výber zákazníka je viditeľný stále (dnes sa na Používateľoch, Sende a Systéme skrýva) – je to nadpis skupiny, nie prvok stránky. Rámček sa zobrazí, len keď sa výber zákazníka zobrazuje dnes (`showCustomerPicker`); inak je menu jeden zoznam ako dnes. Skupina „Celá organizácia“ sa ukáže, len keď má používateľ aspoň jednu z jej stránok.
- Bez zmeny: logika filtra (`useCustomer`, `useProject`, `?customer=`).

### Audit
- Popisky projektu v audite (`manage.ts`, štítky) ukazujú plné meno. Export do SIEM bez zmeny formátu; `customer` je zákazník udalosti, inak súčasný zákazník projektu, takže rovnaké slugy dvoch zákazníkov sa dajú rozlíšiť. *Zmena 1. 12. 2026 pri implementácii.*

## Testy (najprv test)
- `findProject`: `acme/x`, holé `x` bez zákazníka, alias (jeden zákazník), alias s deploy tokenom pri dvoch zákazníkoch, nejednoznačné → 409 bez mien, cudzí → rovnaká 403 ako neexistujúci.
- Unikátnosť: `acme/x` + `globex/x` OK; `x` bez zákazníka pri existujúcom `acme/x` → 409; presun do zákazníka s rovnakým slugom → 409 v náhľade aj pri presune.
- Hlavička `EnvGuard-Project` a varovanie CLI na stderr; `--json` výstup nezmenený.
- `acme%2Fproject-one` v jednom segmente → projekt `acme/project-one`.
- Starý manifest s holým menom sa dá stiahnuť a `sync` prebehne (s varovaním).
- Migrácia: existujúce dáta prejdú, starý index zanikne.
- Web: formulár s predponou, potvrdenie presunu s novým menom, zoznamy s plným menom.

## Dokumentácia
- `docs/ANALYSIS.md`: sekcia Zákazníci (plné meno, unikátnosť, alias, pravidlo proti tichej zámene), manifest (`project` = plné meno), Prijaté rozhodnutia.
- `README.md`, `docs/` a web stránka: príklady `.envguardrc` so zákazníkom.
- `internal/DESIGN.md` a statické obrazovky: formulár projektu s predponou, potvrdenie presunu.

## Neskôr
- Odstránenie aliasu holého mena (napr. v 2.0) – dovtedy varovanie.
