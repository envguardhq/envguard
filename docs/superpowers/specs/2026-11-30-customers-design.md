# Zákazníci – skupiny projektov a prístup podľa zákazníka – návrh

Dátum: 30. 11. 2026 · Stav: na schválenie (po kontrole stavbárom)

## Zámer
Prevádzkovateľ Enterprise inštalácie (agentúra) drží na jednom serveri projekty pre viacerých svojich zákazníkov. Prihlasuje sa len on a jeho ľudia cez SSO (firemný Keycloak); zákazníci sa neprihlasujú. Chce (1) mať projekty roztriedené podľa zákazníka a (2) dať niektorým ľuďom prístup len k niektorým zákazníkom (napr. externista len na ACME) – ideálne riadené skupinou v Keycloaku.

Zvážené „viac organizácií v jednej inštalácii“ (F4b) by to riešilo tiež, ale pre tento prípad je zbytočne veľké (vlastné SSO, vault a audit pre každého zákazníka, prepínač organizácií, členstvá). Ostáva v roadmape; pozri Prístupy a „Neskôr: prechod na organizácie“.

## Ciele
- Entita **zákazník** v organizácii; projekt patrí najviac jednému zákazníkovi.
- Web: výber zákazníka v menu, ktorý filtruje stránky viazané na projekt; zákazník pri zakladaní projektu a pri jeho úprave.
- Nová globálna rola **`none`** („len pridelené“, Enterprise): bez globálnych práv, vidí len to, čo mu dávajú granty.
- **Grant na zákazníka** (Enterprise): rola Maintainer/Operator/Viewer pre všetky (aj budúce) projekty zákazníka, voliteľne len pre jedno prostredie.
- **SSO skupina → zákazník** (Enterprise): pravidlo mapovania rolí môže mať zákazníka; pri každom SSO prihlásení sa granty zo SSO zosynchronizujú (pridajú aj odoberú).
- Používateľ s rolou `none` sa nedozvie o existencii projektov a zákazníkov, ku ktorým nemá grant.

## Non-goals
- Samostatné organizácie, vlastné SSO / vault / audit / licencia pre zákazníka.
- Prihlasovanie ľudí zákazníka, admin zákazníka.
- Zmena formátu manifestu ani `env.schema.yaml` (CLI o zákazníkoch nevie; `schema/envguard-schema-v1.json` sa nemení).
- Zákazník v CLI servera (`envguard-server create-project --customer`) – doplniť, keď bude treba.
- Hierarchia zákazníkov, štítky, viac zákazníkov na projekt.

## Anti-goals (zlyhanie, aj keby to fungovalo)
- Používateľ s rolou `none` uvidí názov cudzieho projektu alebo zákazníka – v zozname projektov, schválení, tokenov, auditu, vo výberoch webu, v chybovej hláške (pri cudzom aj neexistujúcom projekte rovnaká 403, ako dnes).
- Odchod zo skupiny v Keycloaku nechá prístup k zákazníkovi platný až do ručného zásahu.
- Ručne nastavený grant zmizne pri SSO prihlásení.
- Community inštalácia (alebo Enterprise po strate licencie) dá používateľovi s `none` viac, než mal (musí zlyhať zatvorene: bez grantov nevidí nič).

## Obmedzenia
- Záväzné rozhodnutia z `CLAUDE.md`: DB – `organization_id` prvý stĺpec indexov, `text` + `CHECK` namiesto enumov, migrácie len dopredu (expand/contract), UUIDv7.
- Mení sa prijaté pravidlo v `docs/ANALYSIS.md` (Enterprise funkcie → Roly per projekt a prostredie): „grant len pridáva ku globálnej role; obmedziť globálnu rolu nevie“. Nové znenie: globálna rola `none` nemá žiadne práva, takže prístup určujú len granty. Grant naďalej len pridáva. Zároveň sa uzatvárajú otvorené SSO otázky (3) a (4) z tej istej sekcie: skupiny sa mapujú aj na granty (na zákazníka) a granty zo SSO sa pri odchode zo skupiny odoberajú.
- Kontrola prístupu ostáva na jednom mieste: `ctx.project(c, perm, env)` + `loadGrants` (`packages/server/src/access.ts`).
- Hranica `ee/`: zákazník ako skupina projektov je v jadre (Community aj Enterprise). Granty na zákazníka, rola `none` a SSO mapovanie sú Enterprise (rovnako ako dnešné granty – vyhodnotenie v `access.ts`, API v `ee/server`).

## Prístupy
| | Popis | Za | Proti |
| --- | --- | --- | --- |
| **A · Zákazník ako skupina projektov (zvolené)** | Zákazník v jednej organizácii, rola `none`, grant na zákazníka, SSO skupina → zákazník | Malé (≈ 1–2 týždne), využije existujúce granty, jedno SSO / vault / audit / licencia | Zákazníci nie sú oddelení kryptograficky ani v audite – stačí, kým sa neprihlasujú |
| B · Viac organizácií (F4b) | Každý zákazník = organizácia, členstvá, prepínač, SSO s organizáciou v URL | Plné oddelenie, pripravené na prihlasovanie zákazníkov a managed cloud | ≈ 4–6 týždňov, rovnaký človek sa spravuje v každej organizácii zvlášť |
| C · Inštalácia na zákazníka | Samostatný server + DB | Nič netreba programovať | N serverov, N konfigurácií SSO, žiadny prehľad |

Vývojár vybral **A**. A neblokuje B (pozri nižšie).

## Návrh

### Dáta (migrácia 0018, expand)
- Nová tabuľka `customers`: `organization_id`, `id` (UUIDv7), `slug` (rovnaké pravidlo ako slug projektu), `name`, `created_at`; PK (`organization_id`, `id`), unikátny (`organization_id`, `slug`).
- `projects.customer_id uuid null`, FK (`organization_id`, `customer_id`) → `customers`. Index (`organization_id`, `customer_id`).
- `role_grants`:
  - `project_id` sa stane nullable, pribudne `customer_id uuid null` s FK na `customers`; `CHECK` presne jedno z nich.
  - pribudne `source text not null default 'manual'`, `CHECK source in ('manual','sso')`, a `provider_id uuid null` (SSO poskytovateľ, z ktorého grant prišiel); `CHECK (source = 'sso') = (provider_id is not null)`.
  - Unikátnosť: (`organization_id`, `user_id`, `source`, `coalesce(provider_id, …)`, `coalesce(project_id, customer_id)`, `coalesce(env,'')`). Ručný a SSO grant na ten istý rozsah môžu existovať súčasne, platí vyšší.
- `audit_events`: nový stĺpec `customer_id uuid null` (o ktorého zákazníka išlo – grant na zákazníka, `customer.*`, zmena zákazníka projektu) a nové akcie `customer.create|update|delete`, `project.update` v `AUDIT_ACTIONS` (CHECK na partíciovanej tabuľke – rovnaký postup ako QA-18). Do exportu SIEM ide ako `customer`. *Rozhodnutie návrhu.*
- `users.role`: `CHECK` rozšíriť o `none`; `ROLES` dostane `none`, `ROLE_PERMISSIONS.none = []`. `GRANT_ROLES` sa nemení.

### Vyhodnotenie prístupu (`access.ts`)
- `loadGrants` vráti aj granty na zákazníka, rozvinuté na projekty zákazníka (join `projects.customer_id`) – zvyšok (`grantAllows`, `effectivePermissions`, `ctx.project`) sa nemení. Grant na zákazníka tak automaticky platí pre projekty pridané k zákazníkovi neskôr a prestane platiť pre projekt, ktorý sa od zákazníka odpojí.
- Po odpojení projektu od zákazníka alebo jeho presune k inému zákazníkovi treba spustiť `revokeBeyond` (SEC-42) pre používateľov, ktorým tým klesol prístup. Zmena zákazníka je v jadre, `revokeBeyond` v `ee/` – cez nový háčik rozšírenia (návrh háčika nechávam na stavbára).
- Community / bez licencie: granty sa ignorujú (ako dnes) → `none` nevidí nič.

### Viditeľnosť (anti-goal: neprezradiť cudzie mená)
- `GET /api/v1/projects`: s globálnym `manifest:read` všetky; inak (Enterprise používateľ) len projekty, kde má akýkoľvek grant (`ANY_ENV`). Každý projekt vracia `customer: { slug, name } | null`.
- `GET /api/v1/customers`: s globálnym `manifest:read` všetci; inak len zákazníci, ktorých projekt alebo grant používateľ vidí.
- `GET /api/v1/approvals`: už dnes filtruje na vlastné žiadosti, tie, o ktorých môže rozhodnúť, a `system:manage` (`approvals.ts`) – overiť testom, že `none` s grantom nevidí žiadosti cudzích projektov.
- `GET /api/v1/vault`: zoznam projektov dnes vracia všetky projekty organizácie každému s akýmkoľvek grantom `vault:read` (`routes/vault.ts`) – obmedziť na projekty, ktoré používateľ vidí. *Nájdené pri kontrole návrhu.*
- Audit projektu: `project.update` pri zmene zákazníka ukladá staré a nové `customer_id`, nie slug – ľudia nového zákazníka v audite projektu neuvidia meno starého zákazníka (web zobrazí meno, len ak zákazníka vidí).
- Celoorganizačný audit, Send, správa používateľov a systém sú pre `none` zakázané už dnes (globálne práva).
- `GET /api/v1/auth/me`: granty vrátane grantov na zákazníka (`{ customer, env, role, source }`), aby web vedel postaviť menu.

### Zákazníci – API (jadro)
- `GET /api/v1/customers`, `POST` (slug, name), `PATCH /:slug` (name), `DELETE /:slug` (len bez projektov, inak 409 `customer_not_empty`; granty a SSO pravidlá na neho sa zmažú / zneplatnia).
- Zakladanie, premenovanie a mazanie zákazníka: globálne `project:create` (Maintainer, Admin).
- Projekt: `POST /api/v1/projects` prijme `customer` (slug); nový `PATCH /api/v1/projects/:p` s `customer` (slug alebo `null`) – globálne `project:create`.
- Audit: `customer.create`, `customer.update`, `customer.delete`, `project.update` (`key = customer`, from/to slug).

### Granty – API (`ee/server/src/grants.ts`)
- `PUT /api/v1/users/:id/grants` prijme buď `project`, alebo `customer` (+ voliteľne `env`, `role`). Vždy `source = 'manual'`.
- `DELETE` zmaže ručný aj SSO grant (SSO grant v UI s označením „zo SSO“) a ako dnes zruší deploy tokeny nad rámec (`revokeBeyond`). SSO grant sa pri ďalšom SSO prihlásení vráti, len ak je človek stále v skupine. Tak admin odoberie prístup okamžite, bez čakania na IdP.
- Rola `none` sa dá nastaviť len v Enterprise (inak 400 `role_requires_enterprise`). Admin nemôže dať `none` sám sebe a nesmie ostať bez admina (rovnaké pravidlá ako pri inej zmene roly).

### SSO (`ee/server/src/sso.ts`)
- Pravidlo mapovania: `{ group, role, customer? }`. Bez `customer` = globálna rola (ako dnes), s `customer` = grant na zákazníka.
- Pri každom SSO prihlásení (nie pri admine):
  1. Globálna rola existujúceho účtu: zhoda s globálnym pravidlom → najvyššia z nich (ako dnes). Zhoda len so zákazníckymi pravidlami → `none` (prepíše aj ručne nastavenú rolu – „skupiny rozhodujú pri každom prihlásení, keď sa nejaká zhoduje“, ako dnes). Žiadna zhoda → rola ostáva (ako dnes; `defaultRole` platí len pri založení účtu – nikdy nepovýši obmedzeného človeka).
  2. SSO granty používateľa z **tohto** poskytovateľa (`source = 'sso'`, `provider_id`) sa nahradia tými, ktoré vyplývajú z aktuálnych skupín (v jednej transakcii, audit `grant.set`/`grant.remove` s `key = sso:<provider>` a `customer_id`), potom `revokeBeyond` pre dotknuté projekty. Granty z iného poskytovateľa a ručné granty ostanú.
  3. Po expirácii licencie (Enterprise len na čítanie) synchronizácia granty len odoberá, nikdy nepridáva – zlyhá zatvorene. *Rozhodnutie návrhu.*
- **Kto má aspoň jeden SSO grant, prihlási sa len cez SSO** – heslo aj passkey sa odmietnu (rovnaká chyba ako pri vynútenom SSO), aby sa granty pri každom prihlásení zosynchronizovali. Platí aj bez celoorganizačného vynútenia SSO. Admin SSO granty nemá (admin grant nedostane), jeho break-glass sa nemení.
- Odchod zo skupiny sa prejaví pri ďalšom SSO prihlásení; otvorená relácia dovtedy dobehne (max. 12 h) – vývojár to prijal (30. 11. 2026). Okamžite – zmazaním grantu vo webe (vyššie). SCIM skupiny (501) sa nerobia – Keycloak SCIM bez pluginu neposiela.
- Pravidlo so zmazaným zákazníkom sa ignoruje; UI ho označí. *(Doplnené pri záverečnej revízii 30. 11. 2026: zmazanie zákazníka pravidlá pre neho zo všetkých poskytovateľov odstráni, aby ich znovu založený zákazník s rovnakým slugom nezdedil.)*
- JIT založenie účtu: ak zhoda len so zákazníckymi pravidlami → účet s rolou `none` a SSO grantmi (dnes by dostal `sso_no_access`).
- SCIM v Enterprise zakladá účty s rolou `none` (dnes `viewer`); rolu a granty dostanú pri prvom SSO prihlásení zo skupín. Inak by externista s chybne nastaveným claimom skupín ostal Viewer nad všetkými zákazníkmi. *Rozhodnutie návrhu – mení správanie pre existujúce SCIM nasadenia: človek bez zhody so skupinou neuvidí nič namiesto všetkého na čítanie.*

### Web
- **Výber zákazníka v menu** (rozhodnuté 30. 11. 2026), v UI „Zákazník“ / EN „Client“ (nie „Organizácia“ – to je celá inštalácia a raz F4b): `Select` hore v bočnom menu, voľby *Všetci* · zákazníci (abecedne) · *Bez zákazníka*. Pamätá sa v `localStorage` a je v URL (`?customer=<slug>`), rovnako ako výber projektu (`useProject.ts`).
  - Ovplyvní Prehľad, Schému, Release diff, Inspector, Vault, Schvaľovanie, Audit a Tokeny: zoznam a výber projektu ponúknu len projekty vybraného zákazníka; Audit a Schvaľovanie sa predvolene filtrujú na jeho projekty.
  - Neovplyvní Používateľov, Send a Systém (patria celej inštalácii).
  - *Všetci*: ako dnes, na Prehľade projekty zoskupené pod nadpisom zákazníka, *Bez zákazníka* na konci.
  - Používateľ s rolou `none` vidí len zákazníkov, ku ktorým má prístup; pri jedinom sa výber neukáže. Výber je len filter zobrazenia – prístup určujú roly a granty na serveri.
  - Výber sa ukáže, až keď existuje aspoň jeden zákazník.
  - Ak vybraný projekt nepatrí vybranému zákazníkovi (starý odkaz), má prednosť projekt z URL a výber zákazníka sa prepne na jeho zákazníka.
- Nový projekt: pole „Zákazník“ – `Select` s `creatable` (nový zákazník sa založí pri uložení).
- Zmena zákazníka projektu: v hlavičke projektu (kde je dnes jeho názov) – `Select`, len s `project:create`.
- Používatelia: rola „Len pridelené“ (`none`) v Enterprise; panel grantov – rozsah je projekt alebo zákazník (`Select` so skupinami „Zákazníci“ / „Projekty“), SSO granty s odznakom.
- SSO: v mapovaní rolí stĺpec „Zákazník“ (`Select`, prázdne = globálna rola).
- Správa zákazníkov (premenovanie, zmazanie prázdneho): malá sekcia na Prehľade pre `project:create` – nie samostatná obrazovka.
- SK + EN texty v `sk.json` / `en.json`. Statické návrhy v `internal/design/static/` sa doplnia o zákazníka na Prehľade a v paneli grantov.

### Dokumentácia
- `docs/ANALYSIS.md`: Enterprise funkcie → roly (rola `none`, grant na zákazníka), SSO (pravidlo so zákazníkom, synchronizácia, uzavreté otázky 3 a 4), tabuľka Community/Enterprise.
- `site/` docs: Enterprise → roly, SSO, návod pre Keycloak (skupina `customer-acme`); `README.md` + `site/src/data/editions.ts` riadok rolí: „per customer, project & environment“ (test `editions.test.ts` kontroluje zhodu).
- „Multiple organisations per installation“ ostáva v roadmape.

### Testy (najprv test)
- `access`: `none` + grant na zákazníka → prístup k jeho projektu, 403 k cudziemu (rovnaká ako pri neexistujúcom); projekt pridaný k zákazníkovi neskôr je hneď prístupný; po odpojení nie.
- Zoznamy: projekty, zákazníci, schválenia – `none` vidí len svoje; test, že cudzí slug ani názov zákazníka sa neobjaví v odpovedi.
- SSO: zhoda len so zákazníckou skupinou → `none` + SSO grant; odchod zo skupiny → grant zmizne, deploy tokeny nad rámec sa zrušia; ručný grant prežije; admin sa nemení.
- Community: `none` nevidí nič, granty na zákazníka sa ignorujú; nastavenie `none` → 400.
- Migrácia: existujúce granty ostanú `manual` a platné.
- Zmazanie zákazníka s projektmi → 409.
- Používateľ so SSO grantom: prihlásenie heslom aj passkey odmietnuté; admin zmaže SSO grant → deploy tokeny nad rámec zrušené.
- `GET /api/v1/vault` a `GET /api/v1/projects/:p/audit` (zmena zákazníka) neprezradia cudzí projekt ani zákazníka.
- Granty z dvoch SSO poskytovateľov: prihlásenie cez jedného nezmaže granty druhého. Po expirácii licencie synchronizácia len odoberá.

### CLI pre používateľov s rolou `none`
Rozhodnuté (30. 11. 2026): **stačí web.** Osobné tokeny (`egp_`, aj z `envguard login --device`) sa ďalej riadia len globálnou rolou (SEC-01), takže používateľ s `none` má v CLI prázdne práva. Web to pri zakladaní osobného tokenu a na `/device` povie zrozumiteľne (žiadne rozsahy = token sa nevytvorí, hláška „vaša rola nedáva prístup cez CLI“). Deploy tokeny projektu z grantu fungujú ako dnes. Zmena SEC-01 je mimo rozsahu.

## Neskôr: prechod na organizácie (B)
A prechod neblokuje. Rola `none`, mapovanie skupín a rozdelenie projektov podľa zákazníka sa využijú. Migrácia „zákazník → organizácia“ bude potrebovať: prebalenie kľúčov projektu pod koreňový kľúč novej organizácie a nové zašifrovanie hodnôt vaultu (AAD obsahuje `organization_id` – `packages/server/src/vault/vault.ts`), presun manifestov, snapshotov, tokenov, grantov a čakajúcich schválení; starý audit ostane v pôvodnej organizácii. Zapísané v `internal/ROADMAP.md` pri F4b.
