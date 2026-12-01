# Viac organizácií v jednej inštalácii a hostia – návrh

Dátum: 1. 12. 2026 · Stav: **odložené** (1. 12. 2026) – pre dnešný prípad (pár ľudí spravuje projekty viacerých klientov) stačia zákazníci s menným priestorom (`2026-12-01-customer-namespaces-design.md`). Tento návrh sa vráti, keď sa budú prihlasovať ľudia klientov alebo pri managed cloude. Otvorené: výnimka z vynúteného SSO pre Admina prevádzkovateľa, voľba V0 pre vault.

## Zámer
Prevádzkovateľ Enterprise inštalácie (agentúra) chce mať na jednom serveri **samostatnú organizáciu pre každého klienta**: klient má vlastné SSO, vlastných používateľov a vlastného admina, ľudia klienta sa prihlasujú sami a o ostatných klientoch nevedia. Ľudia agentúry potrebujú prístup k viacerým klientom **bez toho, aby sa prihlasovali cez SSO klienta** – prihlásia sa raz cez SSO agentúry a medzi organizáciami len prepínajú.

Je to položka F4b „Viac organizácií v jednej inštalácii“ (`internal/ROADMAP.md`). Zákazníci ako skupiny projektov (`2026-11-30-customers-design.md`) ostávajú – riešia delenie *vnútri* jednej organizácie a tento návrh ich nemení.

## Rozhodnuté (1. 12. 2026)
- Každá organizácia môže mať vlastné SSO (poskytovatelia sú per organizácia už dnes – `sso_providers.organization_id`).
- Človek sa prihlasuje len v **domovskej** organizácii. Do ďalších organizácií vstupuje ako **hosť** z tej istej relácie.
- **Hosťa schvaľuje admin klientskej organizácie.** Bez jeho súhlasu hosť do organizácie nevstúpi a nevie o nej.
- **Admin organizácie prevádzkovateľa je automaticky Adminom vo všetkých organizáciách** (aj v novo založených). Klient ho nemôže odobrať ani znížiť; vidí ho v Používateľoch s odznakom „prevádzkovateľ“ a jeho kroky v audite. Zodpovedá to realite – prevádzkovateľ drží server aj koreňový kľúč. Dôsledok (prijatý): Admin prevádzkovateľa je v organizácii klienta aj jej adminom, takže hostí z agentúry si vie schváliť sám; pravidlo „schvaľuje admin klienta“ chráni pred ostatnými ľuďmi agentúry, nie pred adminom prevádzkovateľa.
- Hosť smie mať aj rolu **Admin** (schválenú adminom klienta).

## Ciele
- Viac organizácií v jednej inštalácii; prvá (dnešná `Default`) je **organizácia prevádzkovateľa**.
- Prevádzkovateľ zakladá organizácie a pre každú pozve prvého admina.
- **Hosťovské členstvo:** používateľ domovskej organizácie dostane v inej organizácii rolu (a granty) – po schválení adminom tej organizácie.
- Prepínač organizácie vo webe; jedna relácia, jedno prihlásenie.
- Strata prístupu doma (vypnutý účet, odchod zo skupín IdP) ukončí aj všetky hosťovské prístupy.
- Osobné tokeny CLI patria jednej organizácii; deploy tokeny sa nemenia (sú viazané na projekt, teda aj na organizáciu).

## Non-goals
- Hostia medzi klientskymi organizáciami navzájom (hostí posiela len organizácia prevádzkovateľa). Rozšíriť, keď bude treba.
- Automatické hosťovské členstvo zo skupín IdP agentúry (porušilo by „schvaľuje admin klienta“) – IdP smie hosťa len **odobrať**.
- Zdieľanie projektov alebo hodnôt vaultu medzi organizáciami.
- Migrácia zákazník → organizácia (samostatná fáza, pozri „Neskôr“).
- Zmena formátu manifestu ani `env.schema.yaml` (`schema/envguard-schema-v1.json` sa nemení).
- Ochrana klienta pred prevádzkovateľom inštalácie – kto prevádzkuje server a drží koreňový kľúč, vie dáta prečítať. Plné oddelenie od prevádzkovateľa = samostatná inštalácia.

## Anti-goals (zlyhanie, aj keby to fungovalo)
- SSO klienta vytvorí reláciu pre účet, ktorého domovská organizácia je iná (prepojenie podľa e-mailu, JIT, SCIM) – musí sa odmietnuť rovnakou chybou ako neznámy účet.
- Používateľ bez schváleného členstva sa dozvie o existencii organizácie alebo jej mene (prepínač, chybové hlášky, `whoami`, audit, zoznamy) – cudzia aj neexistujúca organizácia vracia rovnakú odpoveď.
- Človek agentúry, ktorý nie je Admin prevádzkovateľa, sa dostane ku klientovi bez schválenia adminom tej organizácie.
- Admin prevádzkovateľa je v organizácii klienta neviditeľný (bez odznaku v Používateľoch alebo bez stopy v audite).
- Po vypnutí účtu doma alebo odchode zo skupín IdP ostane platná hosťovská relácia, osobný token alebo deploy token, ktorý hosť u klienta vytvoril.
- Community alebo inštalácia bez platnej licencie pustí hosťa do inej organizácie (musí zlyhať zatvorene).
- Hosť obíde vynútené SSO klienta heslom z domovskej organizácie (pozri Uzavreté otázky 1).
- Pozvánka od admina klienta prezradí, či e-mail v organizácii prevádzkovateľa existuje.

## Obmedzenia
- Záväzné rozhodnutia z `CLAUDE.md`: `organization_id` prvý stĺpec indexov, `text` + `CHECK`, migrácie len dopredu (expand/contract), UUIDv7.
- Všetky odkazy na používateľa sú kompozitné `(organization_id, user_id)` – `role_grants`, `identities`, `sessions`, `passkeys`, `sends` (`schema.ts`). Riadok v organizácii klienta preto nemôže ukazovať na používateľa inej organizácie. Návrh to rieši **hosťovským riadkom** v `users` klienta (nižšie), nie zmenou desiatok FK.
- `users_email` je dnes unikátny v celej inštalácii – ostáva (jeden človek = jeden domovský účet; prihlásenie heslom nájde organizáciu podľa e-mailu).
- Vault má dnes **jeden koreňový kľúč na inštaláciu** (`vault/keys.ts`, `Vault.root`); `startSetup` odmietne, keď kľúč už existuje, takže druhá organizácia by si vault nezapla. Pozri „Vault“.
- Kontrola prístupu ostáva na jednom mieste: `ctx.project` + `loadGrants` (`packages/server/src/access.ts`).
- Hranica `ee/`: jadro vie o hosťovskom riadku a aktívnej organizácii (vyhodnotenie, zlyhanie zatvorene). Zakladanie organizácií, hostia a ich schvaľovanie sú Enterprise (API v `ee/server`).

## Prístupy
| | Popis | Za | Proti |
| --- | --- | --- | --- |
| **A · Hosťovský riadok v `users` klienta (navrhnuté)** | Hosť má v organizácii klienta vlastný riadok `users` s odkazom na domovský účet, bez hesla, passkey a SSO identít | Role, granty, tokeny, schvaľovanie (štyri oči), audit a SEC-42 fungujú v organizácii klienta bez zmeny; FK ostávajú | Riadok navyše na každú organizáciu; e-mail unikátny len medzi nehosťovskými riadkami |
| B · Tabuľka `memberships`, používateľ bez organizácie | Globálni používatelia, členstvá s rolou | Čistý model | Zmena všetkých kompozitných FK a `users.role` v celej aplikácii, veľké riziko regresií |
| C · Inštalácia na klienta | Samostatný server + DB | Nič netreba programovať, plné oddelenie aj od prevádzkovateľa | N serverov, ľudia agentúry majú účet v každom |

Navrhujem **A**.

## Návrh

### Dáta (expand)
- `organizations`: `slug` (unikátny v inštalácii, rovnaké pravidlo ako slug projektu), `operator boolean` (práve jedna – čiastočný unikátny index), `created_at`. Existujúca `Default` dostane `operator = true`.
- `users`:
  - `home_organization_id uuid null`, `home_user_id uuid null` – vyplnené len pri hosťovi; FK (`home_organization_id`, `home_user_id`) → `users`; `CHECK` obe alebo žiadne.
  - `guest_status text null` – `pending | active`, `CHECK` (`guest_status is null`) = (`home_user_id is null`).
  - `guest_source text null` – `approved` (schválil admin klienta) | `operator` (Admin prevádzkovateľa, automaticky); `CHECK` rovnako ako `guest_status`.
  - `users_email` sa zmení na čiastočný unikátny index `where home_user_id is null`; nový unikátny (`organization_id`, `home_user_id`) – jeden hosťovský riadok na človeka a organizáciu.
  - Hosťovský riadok nemá heslo, TOTP, passkey ani `identities`; prihlásiť sa ním nedá.
- `sessions`: `active_organization_id uuid null` – organizácia, do ktorej relácia práve prepla (null = domovská).
- `audit_events`: nové akcie `org.create|update`, `guest.request|approve|reject|remove`.

### Relácia a principal (jadro, `auth.ts`)
- `Principal` dostane rozdelenie: `organizationId` = **aktívna** organizácia (filter všetkých dotazov, ako dnes) a `home: { organizationId, userId }` (kto sa prihlásil).
- `sessionPrincipal`: relácia sa vždy nájde v domovskej organizácii. Ak má `active_organization_id`, načíta sa hosťovský riadok v nej (`home_user_id` = používateľ relácie, `guest_status = 'active'`, nie `disabled_at`); principal potom nesie jeho `id` a `role`. Inak sa `active_organization_id` ignoruje a relácia ostane doma (zlyhá zatvorene, žiadna chyba neprezradí prečo).
- Hosťovský principal sa vytvorí len v Enterprise s platnou alebo vypršanou (len na čítanie) licenciou; Community ho nikdy nevytvorí.
- `POST /api/v1/auth/switch { organization: <slug> | null }` – overí hosťovský riadok, nastaví `active_organization_id`. Neznáma aj neschválená organizácia → rovnaká 404. Audit v cieľovej organizácii (`auth.switch`).
- Opätovné overenie (2FA, `reauthAt`) a CSRF sa berú z domovskej relácie.
- Call sites, ktoré potrebujú domovskú organizáciu namiesto aktívnej: vlastný profil, heslo, TOTP, passkeys, SSO prepojenia, odhlásenie a zoznam relácií. Všetko ostatné pracuje s aktívnou.

### Hostia (Enterprise, `ee/server/src/guests.ts`)
- **Žiadosť:** admin organizácie prevádzkovateľa (`users:manage` + nové `orgs:manage`) navrhne hosťa: človek z vlastnej organizácie, cieľová organizácia, rola, voliteľne granty. Vznikne hosťovský riadok s `guest_status = 'pending'` (opätovné overenie, audit `guest.request` v oboch organizáciách).
- **Pozvánka od klienta (obrátený smer):** admin klientskej organizácie zadá e-mail a rolu („Pozvať hosťa z <prevádzkovateľ>“). Odpoveď je vždy rovnaká („Žiadosť odoslaná“) – existencia účtu sa nezisťuje. Ak e-mail patrí účtu v organizácii prevádzkovateľa, vznikne `pending` riadok, ktorý schvaľuje admin prevádzkovateľa (audit `guest.request` v oboch organizáciách); inak sa nestane nič (audit len u klienta). Pozvať sa dá len človeka z organizácie prevádzkovateľa (hostia medzi klientmi sú non-goal).
- **Schválenie:** admin klientskej organizácie v Používateľoch vidí žiadosť (meno, e-mail, domovská organizácia, rola) a schváli alebo zamietne – opätovné overenie, audit `guest.approve|reject`. Zamietnutie riadok zmaže.
- **Zvýšenie roly alebo nové granty** hosťa = nová žiadosť, ktorú schvaľuje admin klienta. **Zníženie a odobratie** smie admin klienta aj admin prevádzkovateľa kedykoľvek (bez schválenia).
- **Odobratie** (ktorákoľvek strana, alebo domovský účet vypnutý / zmazaný): zruší sa hosťovský riadok → aktívne prepnuté relácie spadnú domov, osobné tokeny hosťa v organizácii sa odvolajú, deploy tokeny, ktoré vytvoril, sa odvolajú (ako SEC-42), čakajúce žiadosti o schválenie od neho sa zrušia.
- **Domovský účet** sa kontroluje pri každej požiadavke (join na `home_user_id`): vypnutý účet doma = hosť nikde. Odchod zo skupín IdP agentúry, ktorý zníži rolu doma na `none` alebo účet vypne, sa prejaví pri ďalšom SSO prihlásení (ako dnes, max. 12 h relácie) – okamžite cez vypnutie účtu vo webe.
- Hosť v Používateľoch klienta má odznak „hosť z: <organizácia>“; meno domovskej organizácie vidí admin klienta (potrebuje vedieť, koho schvaľuje).
- **Admini prevádzkovateľa** (`guest_source = 'operator'`): hosťovský riadok s rolou Admin a `guest_status = 'active'` vznikne bez žiadosti v každej organizácii – pri jej založení a pri každom povýšení na Admin v organizácii prevádzkovateľa (v jednej transakcii, audit `guest.operator.add` v cieľovej organizácii). Zníženie roly doma alebo vypnutie účtu tieto riadky zruší (s odvolaním tokenov ako pri odobratí hosťa). Admin klienta ich nemôže zmeniť ani odobrať (403 `guest_operator_locked`). Odznak „prevádzkovateľ“.

### Organizácie (Enterprise)
- Zakladanie: `envguard-server create-org --slug acme --name "Acme" --admin-email admin@acme.com` a vo webe v Systéme organizácie prevádzkovateľa (`orgs:manage`). Prvý admin klienta dostane pozvánku (heslo + 2FA, alebo neskôr SSO klienta).
- Zoznam organizácií (slug, meno, počet používateľov a hostí) vidí len admin prevádzkovateľa. K dátam klienta sa dostane cez svoj automatický hosťovský riadok Admin (prepínač), teda vždy s auditom v organizácii klienta.
- `orgs:manage` je len v organizácii prevádzkovateľa a len pre Admin; nikdy z grantu ani hosťovi.
- Mazanie organizácie: zatiaľ nie (deaktivácia: všetky relácie a tokeny organizácie neplatia). *Na rozhodnutie neskôr.*
- Inštalačné nastavenia (licencia, SMTP, server) ostávajú v Systéme organizácie prevádzkovateľa; klientsky admin má `system:manage` len pre svoju organizáciu (SSO, export auditu, schvaľovanie štyroch očí, vault).

### SSO (`ee/server/src/sso.ts`)
- Poskytovatelia sú per organizácia (bez zmeny). Slug poskytovateľa ostáva unikátny v celej inštalácii – `ponytail` v `sso.ts:96` sa zmení na unikátny index, organizácia v URL netreba.
- Prihlásenie cez SSO klienta nájde len účty **domovské v tej organizácii**. Prepojenie podľa e-mailu, JIT aj SCIM na e-mail účtu z inej organizácie → odmietnuté rovnako ako neznámy účet (`sso_no_access`, SCIM `409 uniqueness` – pozri Na rozhodnutie 4).
- Hosťovský riadok sa nikdy neprepojí s identitou IdP.

### Vault
Dnes jeden koreňový kľúč na inštaláciu. Možnosti:

Kľúč projektu je zabalený koreňovým kľúčom s AAD `(organization_id, project_id, key_version)` a hodnota kľúčom projektu s AAD, ktoré tiež obsahuje `organization_id` (`vault/vault.ts`, `aad.projectKey`, `aad.value`). Organizácie sú teda v šifrách oddelené už dnes, aj pri spoločnom koreňovom kľúči.

| | Popis | Za | Proti |
| --- | --- | --- | --- |
| **V0 · Spoločný koreňový kľúč (navrhnuté)** | Všetky organizácie používajú koreňový kľúč inštalácie. Zapnutie vaultu v organizácii = riadok `vault_config` s rovnakou kontrolnou hodnotou (záloha je už potvrdená prevádzkovateľom); `startSetup` pre ďalšiu organizáciu nekladie nový kľúč. | Najmenšia zmena, jedna záloha, **rozhodnutie 10 sa nemení** | Klient nemá vlastný kľúč – nechráni pred prevádzkovateľom (non-goal) |
| V1 · Kľúč organizácie | Medzi koreňový a projektový kľúč pribudne kľúč organizácie | Neskorší vlastný kľúč klienta = prebaliť jeden kľúč | Nová úroveň hierarchie (mení rozhodnutie 10) pre prínos, ktorý V0 dosiahne prebalením kľúčov projektov organizácie (desiatky riadkov, nie hodnôt) |
| V2 · Koreňový kľúč na organizáciu | Každá organizácia vlastný súbor/KMS a vlastnú zálohu | Klient môže držať zálohu sám | N zálohových procesov, `KeyProvider` pre viac kľúčov, obnova per organizácia |

Navrhujem **V0**. Keď klient bude chcieť vlastný kľúč (KMS, záloha C), z V0 sa prejde na V2 prebalením kľúčov projektov tej organizácie – hodnoty sa znova nešifrujú. Predpoklad v `docs/ANALYSIS.md:507` („koreňový kľúč novej organizácie“) sa upraví: pri migrácii zákazník → organizácia sa kľúče projektov prebalia, lebo sa mení `organization_id` v AAD.

### CLI
- `/api/v1/whoami` vracia aj `organization` (slug, meno). `envguard login` ho vypíše: `Logged in to … as personal token ci (acme)`.
- Osobný token sa vytvára vo webe v **aktívnej** organizácii a platí len v nej (`tokens.organization_id`, bez zmeny). `envguard login --device`: stránka `/device` ukáže, pre ktorú organizáciu token vzniká (prepínač). Hosťovský osobný token sa riadi rolou hosťovského riadku (SEC-01 bez zmeny) a domovským účtom.
- `sync`, `check`, `export` sa nemenia – organizácia vyplýva z tokenu, projekt z `.envguardrc`/manifestu.
- CLI servera: `create-org`, `create-admin --org <slug>` (bez `--org` = organizácia prevádzkovateľa, ako dnes).

### Web
- Prepínač organizácie v hlavičke (len keď má používateľ aspoň jedno aktívne hosťovské členstvo). Pamätá sa v relácii, nie v URL.
- Používatelia: odznak hosťa, sekcia „Čakajúce žiadosti o prístup“ (schváliť / zamietnuť), v organizácii prevádzkovateľa „Pozvať do organizácie…“ pri používateľovi.
- Systém (prevádzkovateľ): Organizácie – zoznam, nová organizácia, deaktivácia.
- Výber zákazníka ostáva a filtruje v rámci aktívnej organizácie.

## Uzavreté otázky (1. 12. 2026)
1. **Vynútené SSO klienta a hosť:** ak má klient zapnuté „len SSO“, hosť vstúpi len z domovskej relácie prihlásenej cez SSO (`session.method = 'sso'`); heslo + 2FA doma nestačí. Prepnutie sa odmietne so zrozumiteľným dôvodom (403 `guest_sso_required`, web: „Organizácia <meno> vyžaduje prihlásenie cez SSO. Odhláste sa a prihláste sa cez SSO <domovský poskytovateľ>, potom prepnite znova.“) – hosť je schválený, takže dôvod mu prezradiť smie. V prepínači je taká organizácia označená („vyžaduje SSO“). Pre Admina prevádzkovateľa pozri Na rozhodnutie.
2. **Najvyššia rola hosťa:** aj Admin (`users:manage`, `system:manage` v organizácii klienta); `orgs:manage` nikdy – je len v organizácii prevádzkovateľa.
3. **Štyri oči:** hosť smie schvaľovať ako druhá osoba, ak má `vault:write`. Žiadateľ a schvaľovateľ sa porovnávajú podľa riadku v organizácii – hosť je v nej jeden riadok, takže sám seba neschváli.
4. **SCIM klienta na e-mail existujúceho účtu inde:** `409 uniqueness` sa prijíma (prezradí len IdP klienta a jeho adminovi, že e-mail v inštalácii existuje). `users_email` ostáva unikátny v inštalácii.
5. **Licencia:** jedna na inštaláciu; limit používateľov počíta ľudí (domovské účty), hostia sa nezapočítavajú druhýkrát; počet organizácií neobmedzený.
6. **Kto žiada o hosťa – oba smery:** admin prevádzkovateľa navrhne človeka z agentúry (schvaľuje admin klienta), **alebo** admin klienta pozve človeka z organizácie prevádzkovateľa podľa e-mailu (schvaľuje admin prevádzkovateľa). Pozri Hostia.

## Na rozhodnutie
- **Admin prevádzkovateľa a vynútené SSO klienta.** Doma sú admini z vynúteného SSO vyňatí (break-glass, lokálny účet s passkey). Návrh: rovnaká výnimka aj u klienta – Admin prevádzkovateľa vstúpi aj z relácie heslom/passkey (inak by výpadok IdP agentúry zamkol správu všetkých klientov); každý taký vstup ide do auditu klienta ako `auth.switch` s `method`. Alternatíva: aj on musí cez SSO.

## Dokumentácia (po schválení)
- `docs/ANALYSIS.md`: nová sekcia „Organizácie a hostia“; Vault (spoločný koreňový kľúč pre všetky organizácie, V0); riadok 507 (migrácia zákazník → organizácia prebalí kľúče projektov); tabuľka edícií (Enterprise: viac organizácií, hostia); Prijaté rozhodnutia.
- `internal/ROADMAP.md` F4b: rozsah podľa tohto návrhu, odkaz sem.
- README, web stránka a `docs/` Enterprise: položka „samostatné organizácie v jednej inštalácii“ z roadmapy → funkcia (až pri vydaní).

## Testy (najprv test)
- Hosť bez schválenia: prepnutie → 404 rovnaká ako neexistujúca organizácia; `GET /projects` v cudzej organizácii → nič.
- Schválenie → prepnutie → `ctx.project` podľa roly a grantov hosťovského riadku; audit nesie hosťovský riadok a domovskú organizáciu.
- Vypnutie domovského účtu → hosťovská relácia, osobný token aj deploy token hosťa u klienta neplatia.
- Odobratie hosťa → odvolanie jeho tokenov (SEC-42 analóg), zrušenie jeho čakajúcich žiadostí.
- SSO klienta s e-mailom účtu z inej organizácie: prepojenie podľa e-mailu, JIT, SCIM → odmietnuté, bez prezradenia.
- Community / bez licencie: `active_organization_id` sa ignoruje, hosť nevidí nič.
- Admin prevádzkovateľa: založenie organizácie a povýšenie na Admin doma vytvorí riadok `operator` vo všetkých organizáciách; zníženie roly ho zruší a odvolá jeho tokeny u klientov; admin klienta ho nezmení (403).
- Maintainer prevádzkovateľa bez schváleného hosťovského riadku nevidí dáta klienta (projekty, vault, audit).
- Vynútené SSO klienta + domovská relácia heslom → 403 `guest_sso_required` s dôvodom; relácia cez SSO → vstup povolený.
- Pozvánka od klienta: existujúci aj neexistujúci e-mail → rovnaká odpoveď; existujúci → `pending`, schvaľuje admin prevádzkovateľa.
- Štyri oči: hosť s `vault:write` schváli žiadosť iného; vlastnú nie.
- Vault: druhá organizácia zapne vault bez nového kľúča (rovnaká kontrolná hodnota); kľúč projektu ani hodnota jednej organizácie sa nedajú otvoriť s AAD druhej.
- Secrets: žiadna nová cesta nevypíše hodnotu (CLI výstup `login`, `whoami`, audit žiadostí).

## Neskôr
- **Migrácia zákazník → organizácia:** prebalia sa kľúče projektov a hodnoty vaultu sa znova zašifrujú (AAD obsahuje `organization_id`); presun manifestov, snapshotov, tokenov, grantov a čakajúcich schválení; granty na zákazníka sa zmenia na hosťovské členstvá (každé schvaľuje admin novej organizácie); starý audit ostane v pôvodnej organizácii.
- Hostia medzi klientskymi organizáciami, V2 (vlastný kľúč klienta cez KMS), mazanie organizácie.
