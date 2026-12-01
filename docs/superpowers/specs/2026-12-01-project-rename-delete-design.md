# Premenovanie a zmazanie projektu – návrh

Dátum: 1. 12. 2026 · Stav: implementované (doplnené: `project_changed`, ochrana pred dvojklikom)

## Zámer
Projekt sa dnes dá len založiť a presunúť k inému zákazníkovi. Admin (globálne `project:create`) potrebuje vo webe aj **premenovať** projekt (zmeniť jeho meno, teda slug) a **zmazať** projekt, ktorý sa už nepoužíva. Pred oboma akciami musí jasne vidieť, čo sa stane, a zmazanie musí potvrdiť napísaním mena projektu.

## Ciele
- **Premenovanie = zmena slugu** (`acme/shop` → `acme/eshop`), rovnaký postup ako presun k zákazníkovi: upozornenie, že staré meno prestane fungovať a treba upraviť `project` v `.envguardrc` a v CI; 2FA. Zákazník sa pri premenovaní nemení (pevná predpona).
- **Zmazanie natrvalo** v jednej transakcii: projekt a všetko, čo naň odkazuje cudzím kľúčom. Pred zmazaním web ukáže počty toho, čo zanikne; tlačidlo sa zapne až po presnom napísaní mena projektu; potom 2FA. Server meno overí znova (potvrdenie nie je len vo webe).
- **Audit log zostane** a zmazanie v ňom bude zapísané s menom projektu.
- **Upozornenie na alias holého mena:** ak sa premenúva alebo maže projekt bez zákazníka `shop` a existuje práve jeden projekt zákazníka so slugom `shop` (`x/shop`), staré holé meno `shop` potom povedie cez alias na `x/shop` (`resolveProject`). Panel to výrazne povie a akciu nechá povolenú (*rozhodnutie vývojára: upozorniť, nie odmietnuť*).
- Akcie sú v karte projektu na Prehľade v rozbaľovacom menu **Spravovať ▾** (Presunúť… / Premenovať… / Zmazať…).

## Non-goals
- Zmena zobrazovaného názvu (`name`) – web ho nikde neukazuje; `PATCH` ho naďalej prijíma ako doteraz.
- Kôš / obnovenie zmazaného projektu, oneskorené mazanie (zvážené a zamietnuté – pozri Prístupy).
- Schvaľovanie štyrmi očami (Enterprise) pre premenovanie a zmazanie – *rozhodnutie návrhu*, dá sa doplniť neskôr cez `ctx.intercept`.
- Príkaz v CLI (`envguard`) ani v CLI servera (`envguard-server`).
- Alias starého mena na premenovaný projekt (po presune projektu bez zákazníka alias vzniká len preto, že holý slug zostal rovnaký; pri premenovaní sa slug mení, alias na tento projekt nebude). Odlišný prípad – staré holé meno začne viesť na *iný* projekt – rieši upozornenie vyššie.
- Zmena pravidiel aliasu holého mena alebo zakladania projektov (`x/shop` vedľa holého `shop` ostáva povolené).
- Zmena nemenných manifestov – ich pole `project` si ponechá staré meno (ako po presune; `sync`/`check` berú `project` z `.envguardrc`).

## Anti-goals (zlyhanie, aj keby to fungovalo)
- Projekt sa zmaže bez 2FA alebo bez správne zadaného mena (napr. priamym volaním API).
- Zmazanie zanechá polovičný stav (niečo zmazané, projekt nie) – musí to byť jedna transakcia.
- Po zmazaní ostane funkčný deploy alebo osobný token viazaný na projekt.
- Hodnota secretu sa objaví v náhľade, odpovedi, audite alebo chybe (počty len ako čísla).
- Premenovanie na meno, ktoré už existuje, alebo porušenie pravidla holého mena (`project_name_taken_by_alias`).
- Používateľ bez globálneho `project:create` (aj s grantom) vidí menu Spravovať alebo vie akciu vykonať.

## Obmedzenia
- Kontrola prístupu: globálne `project:create`, len prihlásená relácia (`ctx.user`), nie tokeny – ako presun.
- 2FA cez `ctx.requireReauth` (5 min), web to rieši rovnako ako pri presune (`s.run`).
- Mená projektov sa zapisujú pod `lockProjectNames` (rovnako ako založenie a presun).
- `AUDIT_ACTIONS` je CHECK na partíciovanej tabuľke `audit_events` – nová akcia potrebuje migráciu rovnakým postupom ako QA-18 / `customer.*` (migrácie len dopredu).
- Texty SK + EN (`sk.json`, `en.json`); žiadne natívne `<select>`; statické HTML v `internal/design/static/` (`Projects.html` SK/EN) a `internal/DESIGN.md` sa aktualizujú spolu s webom.
- `docs/ANALYSIS.md`: veta „Mazanie projektu zatiaľ neexistuje.“ (sekcia Opätovné overenie) a popis `PATCH /api/v1/projects/:p` (sekcia Zákazníci) sa aktualizujú.

## Prístupy
1. **Rozšíriť existujúci postup presunu (zvolené).** `PATCH /api/v1/projects/:p` prijme aj `slug`; náhľad a kontrola obsadeného mena sa zdieľajú s presunom. Nový `GET …/delete-preview` a `DELETE /api/v1/projects/:p`. Web: panely priamo v karte ako dnes presun. Najmenej nového kódu, zachová vzhor z DESIGN.md.
2. **Samostatná stránka „Nastavenia projektu“** s nebezpečnou zónou. Prehľadnejšie pri ďalších akciách, ale nová obrazovka a presun existujúceho tlačidla. Zamietnuté – zbytočne veľké pre tri akcie.
3. **Zmazanie do koša s lehotou (napr. 30 dní).** Bezpečnejšie, ale každý dotaz musí vynechávať zmazané projekty, treba plánovanú úlohu a obnovenie s obsadeným menom. Zamietnuté vývojárom – mazanie natrvalo.

Menu Spravovať ▾ namiesto troch tlačidiel: tri tlačidlá sa do úzkej karty nezmestia (rozhodnutie vývojára).

## Server

### Premenovanie
- `PATCH /api/v1/projects/:p` s `{ slug }` (voliteľne spolu s `customer`, ale web posiela len jedno). Slug musí spĺňať `PROJECT_SLUG` (inak 400 ako pri založení).
- Nové meno = `formatProjectRef(cieľový zákazník, nový slug)`. Kontrola obsadenosti je tá istá ako pri presune (`assertMoveFree` zovšeobecnená na nový slug): obsadené plné meno → 409 `project_exists`; projekt bez zákazníka nesmie dostať slug, ktorý používajú projekty zákazníkov → 409 `project_name_taken_by_alias`. Rovnaké pravidlá ako pri založení projektu.
- Zmena slugu vyžaduje 2FA (`reauth_required`) – *rozhodnutie návrhu*: rozbije CI rovnako ako presun. Rovnaký slug = nič sa nemení, bez 2FA.
- Deploy tokeny, granty, vault, snapshoty sa nemenia (sú viazané na `project_id`); `projectAccessChanged` sa pri samotnom premenovaní nevolá.
- Audit `project.update`, `key = 'slug'`, `fromVersion`/`toVersion` = starý/nový slug.
- Odpoveď ako dnes (`slug, ref, name, customer`) a hlavička `EnvGuard-Project` s novým menom.
- Náhľad: `GET /api/v1/projects/:p/move-preview?slug=<nový>` (aj s `customer`) vráti `newRef` a pri obsadenom mene 409 – web ho volá pri písaní (s oneskorením), aby chybu ukázal hneď. Počty `gain/lose/tokens` pri samotnom premenovaní sú nuly.
- Náhľad vráti aj `oldNameGoesTo: string | null` – plné meno projektu, na ktorý povedie staré holé meno po zmene: len ak projekt nemá zákazníka, slug sa mení (premenovanie; pri samotnom presune k zákazníkovi to nenastane – presunutý projekt sám zostane jedným z projektov zákazníkov s tým slugom, takže holé meno vedie naň alebo je nejednoznačné) a existuje **práve jeden iný** projekt zákazníka s pôvodným slugom; inak `null` (pri viacerých dostane staré meno 409 `project_ambiguous`, nič sa nepresmeruje). Volajúci má globálne `project:create`, vidí všetky projekty – meno môže byť v odpovedi.

### Zmazanie
- `GET /api/v1/projects/:p/delete-preview` (globálne `project:create`, len relácia, nič nezapisuje) → `{ ref, manifests, snapshots, vaultValues, deployTokens, personalTokens, grants, approvals, oldNameGoesTo }` – počty a `oldNameGoesTo` podľa rovnakého pravidla ako pri premenovaní. `vaultValues` = počet rôznych (prostredie, cesta), nie verzií; tokeny len nezrušené a neexpirované; schválenia len čakajúce a neexpirované. Zvyšok (zrušené tokeny, staré verzie, vybavené schválenia) sa zmaže tiež, len sa nepočíta.
- `DELETE /api/v1/projects/:p` s telom `{ confirm: "<plné meno>" }`:
  - Poradie (ako postavené): `ctx.user(c, 'project:create')`, projekt podľa `:p` (404 `project_not_found`, 409 `project_ambiguous`), potom kontrola `confirm`, až potom `ctx.requireReauth(c)` – preklep v mene nikdy nežiada kód z 2FA. Nakoniec transakcia: `lockProjectNames` a projekt znova `FOR UPDATE` (404, ak ho medzitým niekto zmazal, 409 `project_changed`, ak ho premenoval alebo presunul).
  - `confirm` sa musí presne rovnať `p.ref` (nie alias, nie holý slug projektu zákazníka) – inak 400 `confirm_mismatch`. Projekt nájdený cez alias holého mena sa nezmaže, kým `confirm` nie je plné meno.
  - V jednej transakcii zmaže riadky s `project_id` projektu: `vault_values`, `vault_keys`, `snapshots`, `manifests`, `approval_requests`, `role_grants`, `tokens` (všetky typy viazané na projekt, aj zrušené), potom `projects`. `audit_events` sa nemaže (nemá cudzí kľúč).
  - Audit `project.delete` (nová akcia), `projectId` = id zmazaného projektu, `key` = plné meno, `customerId` = jeho zákazník (ak bol). Zapíše sa v tej istej transakcii.
  - Odpoveď 204.
- `ee/` nemá vlastné tabuľky s `project_id` (overené pri kontrole) – háčik rozšírenia pre zmazanie netreba. Slug nie je súčasťou žiadnych uložených dát (AAD vaultu aj kľúče odtlačkov sú viazané na id), takže premenovanie nič neprešifrováva.
- Staré udalosti auditu zmazaného projektu stratia meno projektu (ako pri zmazanom zákazníkovi, ANALYSIS → Zákazníci); meno nesie len udalosť `project.delete` v `key`.

## Web (karta projektu na Prehľade)
- Pre `project:create`: v riadku so zákazníkom (riadok sa teraz ukazuje vždy, aj bez zákazníkov) namiesto tlačidla Presunúť… menu **Spravovať ▾** (EN *Manage*). Položky: *Presunúť…* (len ak existuje cieľ, ako dnes), *Premenovať…*, *Zmazať…* (červený text). Menu sa správa ako *+ Vytvoriť ▾* (fokus na prvú položku, šípky, Esc vráti fokus na spúšťač, klik mimo zavrie) – obe sú jeden všeobecný komponent `Menu` (pôvodný `CreateMenu` zovšeobecnený, nie skopírovaný).
- Na celom Prehľade je naraz otvorený najviac jeden panel (presun, premenovanie alebo zmazanie); menu Spravovať jeho karty je počas neho skryté.

```
Premenovať projekt acme/shop                      (žltý pás ako presun)
Nové meno:  acme/ [eshop_______]                  pevná predpona zákazníka
Projekt sa bude volať acme/eshop. Upravte project v .envguardrc a v CI –
staré meno acme/shop prestane fungovať.
Deploy tokeny, prístupy a vault zostanú.
⚠ Pozor: staré meno shop potom povedie na projekt x/shop. Ak ho niekde ešte   len ak oldNameGoesTo
  používate, sync tam načíta hodnoty iného projektu.
                                   [Zrušiť]  [Premenovať]   fokus na Zrušiť; zakázané, kým meno nie je platné, iné a voľné
```

```
Zmazať projekt acme/shop natrvalo?                (červený pás)
Zanikne: 5 verzií · 8 snímok · 12 hodnôt vo vaulte · 2 deploy tokeny ·
1 osobný token · 1 prístup · 0 čakajúcich schválení
⚠ Hodnoty vo vaulte sa nedajú obnoviť – ak ich nemáte inde, stratíte ich.   len ak vaultValues > 0
Deploy tokeny prestanú fungovať hneď, CI s týmto projektom zlyhá. Audit log zostane.
⚠ Pozor: staré meno shop potom povedie na projekt x/shop. …   len ak oldNameGoesTo (rovnaký text ako pri premenovaní)
Pre potvrdenie napíšte acme/shop: [________________]
                              [Zrušiť]  [Zmazať natrvalo]   zapne sa až pri presnej zhode (a po načítaní náhľadu)
```
- Pole potvrdenia: bez automatického dopĺňania, rozlišuje veľkosť písmen, medzery na okrajoch sa neorezávajú (presná zhoda).
- Po premenovaní aj zmazaní sa zoznam obnoví. Po premenovaní zapamätaný projekt (`envguard.project` v prehliadači) prejde na nové meno, po zmazaní sa zabudne; výber projektu a `?project=` na ďalších stránkach z neho vychádzajú.
- Počty s pluralizáciou SK/EN ako zvyšok webu; položky s nulou sa zobrazia (aby bolo jasné, že nič).

## Testy (najprv test)
- Server: premenovanie (OK, 2FA, obsadené meno, alias pravidlo, rovnaký slug bez 2FA, neplatný slug, audit, tokeny ďalej fungujú pod novým menom, staré meno 404/403 – a s existujúcim `x/shop` vedie na `x/shop` a náhľad vráti `oldNameGoesTo`, pri dvoch projektoch zákazníkov `null`); zmazanie (bez 2FA, zlé/holé `confirm`, len globálne `project:create` – grant nestačí, tokeny projektu po zmazaní neplatia, všetky tabuľky prázdne pre projekt, audit ostal + `project.delete`, náhľad počíta správne a nič nezapíše).
- Bezpečnostné pravidlo: náhľad ani odpoveď neobsahujú hodnotu secretu (test s hodnotou vo vaulte).
- Hranica `packages/` ↛ `ee/` ostáva.
- Web: pomocné funkcie (`renameRef`, `deleteConfirmed`, `rememberedAfterRename`, `deleteImpactLine`) a riadky auditu majú testy; správanie panelov overené ručne v prehliadači (Playwright, screenshoty).

## Doplnené po kontrole (1. 12. 2026)
- `PATCH` (pri presune a premenovaní po `lockProjectNames`) aj `DELETE` načítajú projekt v transakcii znova (`FOR UPDATE`): ak ho medzitým niekto zmazal, 404 `project_not_found`, ak ho premenoval alebo presunul, 409 `project_changed` – zápis zo staršieho načítania by tú zmenu potichu vrátil. Súbežný druhý `DELETE` (dvojklik) tak dostane 404 a v audite je jedno `project.delete`.
- `PATCH` bez `name` ponechá súčasný názov z čerstvo načítaného riadku (nie zo staršieho načítania).
- Web: *Premenovať* a *Zmazať natrvalo* pošlú pri dvojkliku jednu požiadavku (kým beží, tlačidlo je zakázané).
- Web: menu Spravovať je na karte skryté, kým je otvorený jej panel.

## Ponechané na stavbára
- Presné názvy i18n kľúčov a rozdelenie komponentov v `Overview.tsx`.
- Či náhľad premenovania pôjde cez rozšírený `move-preview`, alebo samostatný endpoint – správanie musí byť ako vyššie.
- Poradie mazania tabuliek podľa cudzích kľúčov.
