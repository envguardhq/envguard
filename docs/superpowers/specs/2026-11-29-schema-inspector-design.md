# Schema Inspector – návrh

Dátum: 29. 11. 2026 · Stav: na schválenie (po kontrole builderom)

## Zámer
Vývojár chce vidieť celú schému projektu (`env.schema.yaml` / manifest) zrozumiteľne popísanú a vedieť si prepnúť verziu – bez prepínania do gitu a čítania YAML/JSON. Nová obrazovka **Schema Inspector** v lokálnom `envguard ui` aj v tímovom webe. Hlavný používateľ je vývojár (pri písaní a čítaní schémy); v tímovom webe ju vidí každý, kto smie čítať manifesty.

## Ciele
- Zoznam všetkých premenných jednej verzie + detail vybranej premennej, pravidlá popísané slovami.
- Prepínanie verzie (lokálne: manifesty z projektu a `history/` + rozpracovaný `env.schema.yaml`; tím: všetky publikované verzie z registra).
- Nové voliteľné pole schémy `description` (viacriadkový text) – zobrazí sa v inšpektore a v JSDoc z `codegen`.
- Dokumentácia v `docs/` (SK) aj na webstránke `site/` (EN), vrátane snímky obrazovky.

## Non-goals
- Úprava schémy v UI (obrazovka je len na čítanie).
- Markdown v `description` (len obyčajný text, zalomenia riadkov zachované).
- Uchovávanie YAML komentárov v manifeste.
- Porovnanie verzií na tejto obrazovke – na to je Release Diff (len odkaz naň).
- Nové API na serveri ani zmena DB (ani kvôli poradiu premenných).
- Oprava maskovania defaultov secretov v Release Diff (samostatná oprava, mimo tohto návrhu).

## Anti-goals (zlyhanie, aj keby to fungovalo)
- Obrazovka ukáže hodnotu z `.env`, vaultu alebo snapshotu. Schéma hodnoty nemá a inšpektor ich nesmie načítať.
- Popis pravidiel tvrdí niečo iné, než čo robí `check`/`sync` (napr. „povinná“, hoci `required: false`, alebo ignoruje override pre prostredie).
- Obrazovka vyzerá inak ako ostatné (Inspector, Vault) – musí niesť dizajn z `internal/DESIGN.md`.
- Staršie CLI prestane fungovať nad schémou s `description` (smie len varovať).

## Obmedzenia
- `packages/core` bez I/O; verejné API len cez `packages/core/src/index.ts`.
- Jeden bundle `packages/web` pre oba režimy (ako `ReleaseDiff.tsx` + `team/TeamDiff.tsx`).
- Žiadne natívne `<select>`/`<datalist>` – výber projektu a verzie cez `Select` z `packages/web/src/Select.tsx`.
- Texty UI v `packages/web/src/i18n/sk.json` a `en.json`.
- Zmena formátu schémy ⇒ aktualizovať `schema/envguard-schema-v1.json` a `docs/ANALYSIS.md` (CLAUDE.md).
- Manifest je nemenný; `description` je len nové voliteľné pole (neznáme polia sa ignorujú, `manifestVersion` sa nemení).
- Testy najprv (core: schéma, manifest, codegen; web: popis pravidiel).

## Prístupy (zvažované)
- **A – len lokálne `envguard ui`.** Vidí rozpracovanú schému, nepotrebuje server; staré verzie len tie v `history/`.
- **B – len tímový web.** Všetky publikované verzie, zdieľateľný odkaz; treba server a prihlásenie, bez rozpracovanej verzie.
- **C – jedna komponenta v oboch režimoch.** ✅ **Zvolené.** Komponenta `SchemaInspector` raz, tenký obal pre každý režim (vzor Release Diff). O málo drahšie ako A, vývojár má obe výhody.

Rozloženie obrazovky (zvažované): A tabuľka + detail vpravo ✅ **zvolené** (ako Inspector/Vault, prehľadné aj pri 30+ premenných) · B dokumentačné karty pod sebou · C tabuľka s rozbaľovacími riadkami.

Popis premenných (zvažované): 1 len z existujúcich polí · 2 navyše pole `description` ✅ **zvolené** (voliteľné).

## Rozhodnuté

### Schéma: pole `description`
- Voliteľné, reťazec (v YAML typicky `|` blok), na úrovni premennej. Nie je v override `env.<name>` (popis nezávisí od prostredia).
- `packages/core/src/schema/load.ts`: pridať do `KNOWN_FIELDS`, validovať ako neprázdny reťazec (iný typ = chyba schémy s číslom riadku, ako pri `label`). `VarSpec` dostane `description?: string`.
- `compileManifest` ho prenesie do manifestu (rovnako ako `label`/`hint`). `runtimeSpec` v codegen ho **nepreberá** (runtime ho nepotrebuje).
- `codegen` (`packages/core/src/codegen/ts.ts`, funkcia `doc`): JSDoc = `label – hint`, potom prázdny riadok a `description` (viacriadkový JSDoc), `@deprecated` ostáva. `*/` v texte sa neutralizuje ako dnes.
- `schema/envguard-schema-v1.json`: pole `description` (string, voliteľné); test `packages/core/test/json-schema.test.ts` musí prejsť.
- Staršie CLI: nové pole → varovanie „Unknown field "description" is ignored“ (dnešné správanie, `load.ts:137`), nie chyba.
- *(Rozhodnutie návrhu.)* `description` je súčasťou manifestu, a teda aj `sha256` (rovnako ako `label`/`hint`). Zmena len popisu = nová verzia (manifest je nemenný). Staršie a novšie CLI vyrobia pre tú istú verziu iný hash (staršie pole zahodí) → druhý publish dostane 409, rovnako ako pri každom novom poli. Zapísať do `docs/ANALYSIS.md` a `schema.mdx` („publikuj novším CLI“).

### Predvolené hodnoty citlivých premenných
*(Rozhodnutie návrhu – bezpečnosť.)* Pri premennej, pre ktorú `isSensitive` (core) vráti `true` (`kind: secret` alebo `source`), sa `default` **nikdy nezobrazí**: stĺpec *Hodnota* = „predvolená (skrytá)“, v detaile *Predvolená* = „nastavená, skrytá“, v YAML úryvku `default: "•••"` s komentárom `# skryté`. *(Pozn. 30. 11. 2026: komentár v kóde je vždy anglické `# hidden`, neprekladá sa.)* Rovnako ako plán sync v `packages/cli/src/ui/api.ts` (`default: isSensitive(a.spec) ? null : …`). Lokálne `GET /api/schema` takéto defaulty z odpovede vynechá už na serveri UI. *(Pozn. 30. 11. 2026: nevynechá – nahradí hodnotu maskou `•••` (`HIDDEN`), kľúč `default` ostáva; defaulty typu `url` posiela API nezmenené a maskuje ich `snippetYaml`/`maskUrlPassword` vo webe.)* Tímové API vracia manifest celý (dnešné správanie pre `manifest:read`), maskuje komponenta. Defaulty typu `url` idú cez `maskUrlPassword`. Test: sentinel v `default` secretu sa neobjaví v odpovedi `/api/schema` ani vo vykreslenej obrazovke (CLAUDE.md – test pre funkcie so secrets).

### Spoločná komponenta `packages/web/src/SchemaInspector.tsx`
Vstup: zoznam verzií, vybraná verzia, `Manifest` vybranej verzie (príp. chyba načítania), voliteľne zoznam ďalších manifestov na „Od verzie“, callbacky na zmenu verzie/premennej, `t`. Komponenta nič nenačítava sama.

**Horná lišta:** (tím) výber projektu · výber verzie (`Select`, vyhľadávanie pri dlhom zozname) · hľadanie (názov, `label`, `description`, bez rozlišovania veľkosti písmen) · filtre (prepínače, kombinujú sa AND): *secrets* (`isSensitive` z core – `kind: secret` alebo `source`), *vault* (`source` začína `vault:`), *generované* (`generate`), *nové v tejto verzii* (premenná nie je v predchádzajúcej dostupnej verzii, ani ako cieľ premenovania), *zastarané* (`deprecated`). Vpravo hore súhrn: počet premenných, počet migrácií, `createdAt`, skrátený `sha256` (pri rozpracovanej verzii „neexportovaná“).

**Tabuľka (ľavý stĺpec):** riadok = premenná, **abecedne v oboch režimoch** (rozhodnutie vývojára: server ukladá manifest ako `jsonb`, ktorý poradie kľúčov nezachová – v tímovom režime by bolo podľa dĺžky názvu; zachovanie poradia by vyžadovalo migráciu DB, zamietnuté). Rovnako abecedne override prostredí a migrácie podľa `since`. Stĺpce: *Premenná* (názov mono, pod ním `label`), *Typ* (odznak `kind`; secret fialový), *Povinná* („áno“ / „nie“ / „len prod“ – z `required` a overrideov `env`), *Hodnota* (odkiaľ príde: „default `x`“ · „generuje sa“ · odznak „vault“ · „zadá operátor“), odznak „nové“ pri premenných nových v tejto verzii. Klik vyberie riadok (zvýraznenie), klávesnica: šípky hore/dole, Enter. Prázdny výsledok filtra = hláška s tlačidlom „Zrušiť filtre“.

**Migrácie:** sekcia pod tabuľkou – všetky `$migrations` manifestu (kumulatívne), riadok: `since`, odznak *premenovaná*/*odstránená*, `MAIL_HOST → SMTP_HOST` alebo `LEGACY_CACHE · reason`.

**Detail (pravý stĺpec):** názov + „Kopírovať odkaz“ · `label` · `description` (zvýraznený blok; bez popisu: „Bez popisu – doplň `description` v env.schema.yaml.“) · zoznam pravidiel slovami: *Typ* (pri `source` dodatok „vo výstupe sa maskuje ako secret“), *Povinná*, *Predvolená*, *Možnosti* (`options`), *Formát* (`pattern`), *Rozsah* (`min`/`max` – pri `number` hodnota, pri `string`/`secret` dĺžka; podľa toho, ako to dnes vykladá `validateValue`), *Generuje sa* (napr. „base64, 32 bajtov“, „UUID“), *Hodnota z vaultu* (cesta; „inak ju zadá operátor“), *Placeholder*, *Hint*, *Od verzie*, *Zastaraná* (text `deprecated`). Riadok sa zobrazí len pri vyplnenom poli. · **Podľa prostredia:** tabuľka override `env.<name>` (prostredie → zmenené pravidlá slovami), sekcia len ak override existuje. · **YAML:** úryvok premennej v tvare `env.schema.yaml` (serializácia knižnicou `yaml`, poradie polí ako v load.ts *(pozn. 30. 11. 2026: v kóde je to poradie `ORDER` v `packages/core/src/schema/view.ts`, nie z load.ts; nové pole `VarSpec` treba doplniť aj tam, inak ho úryvok vynechá)*) s tlačidlom Kopírovať. · Odkaz „Porovnať s <predchádzajúca verzia> v Release Diff →“ (ak existuje predchádzajúca verzia).

**„Od verzie“:** ak má premenná `since`, použije sa ono; inak najstaršia dostupná verzia, ktorá premennú obsahuje (pri premenovaní sa sleduje cez `$migrations` späť na pôvodný názov, napr. SMTP_HOST ← MAIL_HOST). Ak je dostupná len jedna verzia, riadok sa nezobrazí.

**Popis pravidiel slovami** je čistá funkcia (napr. `packages/web/src/schemaText.ts` alebo v `model.ts`), testovaná samostatne v SK aj EN – to je jadro anti-goal „popis tvrdí niečo iné než check“. Povinnosť a override musí počítať cez `resolveSpec` z core (nie vlastnou logikou).

**URL:** stav v query – `version`, `var` (tím navyše `project`). Načítanie URL s neznámou premennou = vybraná prvá, bez chyby. Tlačidlo „Kopírovať odkaz“ skopíruje celú URL.

### Lokálny režim (`envguard ui`)
- Navigácia: nová položka „Schéma“ (`/schema`) vedľa Release Diff a Inspectora (`packages/web/src/App.tsx`, `pageOf`, `Layout` + ikona v `ICONS`).
- `packages/cli/src/ui/api.ts`: `GET /api/schema?version=<v>` → `{ manifest }` z `listManifests` (rovnaké zdroje ako Release Diff, vrátane `--manifests <dir>`); `version=working` → `compileManifest` nad aktuálnym `env.schema.yaml` projektu. *(Rozhodnutie návrhu.)* Verzia pre kompiláciu = posledná exportovaná, ak nie je žiadna `0.0.0`; projekt z `.envguardrc`, inak `local`. V UI sa nikdy neukáže číslo, len „Rozpracovaná“, bez `sha256` a `createdAt`. Porovnávacím základom pre „nové“ a „Od verzie“ je posledná exportovaná verzia; premenná, ktorá nie je v žiadnom exporte, má „Od verzie: zatiaľ neexportovaná“. Odkaz do Release Diff sa pri rozpracovanej verzii nezobrazí (`/api/release-diff` pozná len exportované manifesty, nerozširujeme ho). Chyba schémy → 200 s `workingErrors` (riadok, stĺpec, cesta, správa) – UI ich zobrazí namiesto tabuľky. `/api/info` dostane `schemaWorking: boolean` (či `env.schema.yaml` existuje).
  - Implementované (plán): jeden `GET /api/schema` → `{ manifests, working, workingErrors }` (200; chyby schémy vo `workingErrors`).
- Výber verzie: „Rozpracovaná (env.schema.yaml)“ ako prvá možnosť, ak existuje; predvolene vybraná posledná exportovaná verzia, alebo rozpracovaná, keď exportovaná nie je žiadna.
- Na „Od verzie“ a „nové“ pošle API aj ostatné manifesty (alebo UI vyžiada `/api/schema` pre všetky verzie – rozhodne builder; manifesty sú malé).

### Tímový režim
- `packages/web/src/team/TeamSchema.tsx`: obal ako `TeamDiff.tsx` – `useProject`, zoznam verzií `GET /api/v1/projects/:p/manifests`, detail `GET …/manifests/:version` (s cache ako v TeamDiff), `replaceQuery` pre URL.
- `TeamApp.tsx` `ROUTES`: `{ id: 'schema', href: '/schema', label: 'navSchema', permission: 'manifest:read' }` hneď za Release Diff. Žiadna zmena servera.

### Dokumentácia a web
- `docs/ANALYSIS.md`: pole `description` v tabuľke polí schémy (okolo r. 102), Schema Inspector v sekcii webu/lokálneho UI a v tabuľke balíkov (r. 47), riadok v *Prijaté rozhodnutia* (29. 11. 2026: voliteľné `description`, Schema Inspector v oboch režimoch).
- `docs/LOCAL.md`: bod „Schéma“ v „Čo si vyskúšať vo webe“.
- `README.md`: zmienka v zozname obrazoviek.
- `site/src/content/docs/docs/reference/schema.mdx`: pole `description` v tabuľke a v príklade.
- `site/src/content/docs/docs/guides/local-ui.mdx`: odrážka **Schema Inspector** + snímka.
- `site/src/content/docs/docs/guides/typescript.mdx`: `description` v JSDoc (ak sekcia o JSDoc existuje).
- `site/src/pages/index.astro`: snímka v sekcii obrazoviek (ak sa zmestí do mriežky, inak len docs).
- `site/scripts/shots.mjs`: nová snímka `Schema.webp` (lokálny režim, shop-backend 1.30.0, vybraná `PAYMENT_API_KEY`); demo `tmp/local/shop-backend` / playground schéma dostane `description` aspoň pri dvoch premenných.
- `docs/design/screenshots/Schema.png`.

## Na builderovi
- Presné rozmiestnenie a texty (v duchu mockupu nižšie), ikona v navigácii, responzívne správanie (pod ~900 px detail pod tabuľkou).
- Či `/api/schema` vracia všetky manifesty naraz alebo po jednom.
- Statická predloha `internal/design/static/{sk,en}/Schema.html` – doplniť, ak je `internal/` dostupné (súkromné repo; u externých chýba).

## Mockup (zvolené rozloženie A)
```
Schéma                                   11 premenných · 2 migrácie · 29. 11. 2026 · sha256 3f9c…
[shop-backend ▾] [1.30.0 ▾] [Hľadať názov, label alebo popis…] (secrets)(vault)(generované)(nové)(zastarané)
┌──────────────────────────────────────────────┐ ┌───────────────────────────────────────┐
│ PREMENNÁ         TYP     POVINNÁ  HODNOTA    │ │ PAYMENT_API_KEY        Kopírovať odkaz│
│ APP_KEY          secret  áno      generuje sa│ │ Payment gateway key                   │
│ DATABASE_URL     url     áno      zadá oper. │ │ ▌Kľúč k platobnej bráne Stripe. …     │
│ MAILER  [nové]   select  áno      default smtp││ Typ       string · maskuje sa         │
│▶PAYMENT_API_KEY  string  áno      [vault]    │ │ Povinná   áno, všade                  │
│ SENTRY_DSN       url     len prod zadá oper. │ │ Hodnota   z vaultu payments/gateway   │
└──────────────────────────────────────────────┘ │ Formát    ^sk_(live|test)_            │
 Migrácie: 1.18.0 premenovaná MAIL_HOST→SMTP_HOST│ Od verzie 1.2.0                       │
           1.30.0 odstránená LEGACY_CACHE        │ YAML  [kopírovať]                     │
                                                 │ Porovnať s 1.2.0 v Release Diff →     │
                                                 └───────────────────────────────────────┘
```

## Overenie
- core: testy `description` (load, chyba typu, manifest, codegen JSDoc, JSON Schema).
- web: testy funkcie popisu pravidiel (vrátane override `env.prod.required`, `source`, `generate`, `min/max`), filter „nové“ s premenovaním.
- cli: test `/api/schema` (verzia, `working`, chyba schémy → 200 s `workingErrors` a riadkom).
- e2e: `pnpm team:e2e` doplniť o návštevu `/schema` (snímka `tmp/shots/team-schema.png`).
- Bezpečnosť: test, že `/api/schema` ani obrazovka nikdy nenačíta `.env`/vault (endpoint pracuje len s manifestmi a schémou).
- `pnpm test && pnpm typecheck && pnpm build`, `pnpm --dir site build && pnpm --dir site test`.
