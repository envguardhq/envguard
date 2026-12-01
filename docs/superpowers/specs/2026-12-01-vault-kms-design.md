# Vault cez KMS (záloha C) – návrh

Dátum: 1. 12. 2026 · Edícia: Enterprise · Fáza: F4c (vyťahuje sa pred predaj)

## Prečo

Žiadny zákazník to zatiaľ nežiada. Má to byť hotové **pred predajom**, aby na otázku „podporujete náš KMS?“ bola odpoveď áno. Firmy s KMS nechcú, aby koreňový kľúč vaultu ležal v súbore na disku servera ani v balíku na papieri. Chcú, aby zálohu a dostupnosť kľúča riešil ich KMS a aby prístup k nemu riadili ich IAM politiky a audit.

## Ciele

- Pri zapnutí vaultu (Systém → Vault) sa dá zvoliť **C · KMS**. Koreňový kľúč obalí externý KMS a server ho pri štarte sám rozbalí, bez súboru `root.key`.
- Poskytovatelia v prvej vlne: **AWS KMS** a **HashiCorp Vault / OpenBao Transit**.
- Pri C sa voliteľne vydá aj **núdzový balík** `EGRK1-…`, predvolene zapnutý.
- Existujúci vault s A alebo B sa dá preklopiť na KMS bez nového šifrovania hodnôt. Typický prípad: Community inštalácia, ktorá kúpi Enterprise.
- Rozhranie poskytovateľa je navrhnuté tak, aby **Azure Key Vault** bol len ďalší súbor. Azure je povinná ďalšia položka (ROADMAP F4c), nie súčasť tejto práce.

## Mimo rozsahu

- Azure Key Vault (samostatná položka v ROADMAP), Google Cloud KMS, PKCS#11/HSM priamo.
- Rotácia koreňového kľúča a kľúčov projektov (rotácie vo vaulte sú „neskôr“). Rotácia **KMS kľúča** u poskytovateľa (AWS automatic rotation, `transit/keys/<n>/rotate`) funguje sama: AWS aj Transit rozbalia starú verziu obalu.
- Prihlásenie do Transitu inak ako tokenom (AppRole, Kubernetes auth). Pridá sa na žiadosť.
- Nastavenie KMS cez web. Prístup ku KMS je výlučne vec prevádzky servera.
- Dve súčasné nastavenia KMS (starý a nový) na prechod medzi poskytovateľmi bez balíka. Rozhodnutie 4.
- Cesta späť z KMS na súbor (`kms-unwrap`). Rozhodnutie 5.

## Čo by bolo zlyhanie, aj keby to technicky fungovalo

- Prístupové údaje ku KMS (token, kľúče AWS) v DB, vo webe, v logu, v audite alebo v chybovej hláške.
- Vault sa zamkne pre expirovanú licenciu. Platí pravidlo „deploye nikdy nezastaví“.
- Kód KMS v `packages/`, ktorý si pod AGPL ktokoľvek zapne bez licencie.
- Koreňový kľúč v DB v čitateľnej podobe.
- Pri chybe zápisu ostane polovičný stav: obalený kľúč bez riadku `vault_config` alebo naopak.

## Prijaté rozhodnutia (s používateľom, 1. 12. 2026)

1. **Poskytovatelia:** AWS KMS a HashiCorp Vault / OpenBao Transit pred predajom. Azure Key Vault povinne neskôr. Na webe a v dokumentácii sa Azure nepíše ako podporovaný, len „na požiadanie“.
2. **Obalený kľúč je v DB** (`vault_config`), ako pri auto-unseal v HashiCorp Vault. Pravidlo z analýzy je spresnené na „nikdy v DB v čitateľnej podobe“ (`docs/ANALYSIS.md`, hierarchia kľúčov, záloha a tabuľka rozhodnutí). Na obnovu stačí záloha DB a prístup ku KMS.
3. **Núdzový balík** `EGRK1-…` pri C: zaškrtávacie políčko „uložiť aj núdzový balík“, **predvolene zapnuté**. Chráni pred zmazaním KMS kľúča. Kto ho vypne (compliance), nemá mimo KMS žiadnu kópiu.
4. **Zmena KMS kľúča alebo poskytovateľa len cez núdzový balík:**
   - Server má naraz nastavený jeden KMS. Postup na zmenu je `recover` s balíkom (zapíše `root.key`) → zmena `ENVGUARD_KMS*` → `kms-wrap` → zmazať `root.key`.
   - Výmena kľúča u toho istého poskytovateľa ide aj bez balíka, kým aktuálne prístupové údaje vedia rozbaliť starý obal. Príklad: nový ARN v tom istom AWS účte, IAM povoľuje oba kľúče. Rozbaľuje sa vždy kľúčom `kms_key_ref` z DB.
   - Vault bez balíka poskytovateľa zmeniť nevie. Dokumentácia to povie pri voľbe políčka.
5. **Cesta späť z KMS na súbor sa nestavia.** Rozbalenie funguje aj bez licencie, takže zákazník o secrets nepríde, kým beží Enterprise image a má prístup ku KMS. S núdzovým balíkom sa `recover` dostane k dátam aj na Community buildu. Dokumentácia to povie. `backup_method` ostáva `kms`.

## Prístupy, ktoré sme zvážili

| Prístup | Hodnotenie |
| --- | --- |
| **Poskytovatelia v `ee/server`, jadro dostane obaľovač cez háčik `ServerExtension`** | **Zvolené.** Rešpektuje hranicu `ee/`, jadro ostáva bez závislostí na KMS. |
| KMS kód v `packages/server`, licencia ako jediná brána | Zamietnuté: pod AGPL by si KMS ktokoľvek zapol bez licencie a rozbil by sa test hranice. |
| Samostatný „unseal“ proces vedľa servera | Zamietnuté: ďalšia súčiastka na nasadenie a monitorovanie, pri jednej inštancii nič nezíska. |
| AWS cez ručný SigV4 nad `fetch` namiesto SDK | Zamietnuté: vlastná kryptografia (CLAUDE.md). `@aws-sdk/client-kms` má licenciu Apache-2.0. |

## Návrh

### Rozhranie (jadro, `packages/server`)

Nový typ v jadre. Názov je na implementátorovi, napr. `KeyWrapper`:

```ts
interface KeyWrapper {
  readonly provider: 'aws' | 'transit';  // neskôr 'azure'
  readonly keyRef: string;               // ARN / alias / názov Transit kľúča – nie je tajný, admin ho vidí
  wrap(key: Uint8Array, context: { organizationId: string }): Promise<string>;   // obal ako text pre DB
  unwrap(wrapped: string, keyRef: string, context: { organizationId: string }): Promise<Uint8Array>;
  describe(): string;                    // napr. "AWS KMS arn:aws:kms:…:key/…" – nikdy token ani údaje
}
```

- `ServerExtension` dostane voliteľný háčik, ktorý wrapper vráti, napr. `keyWrapper?(): KeyWrapper | null`. Rovnaký háčik použijú `createApp` aj príkazy `envguard-server` v `main.ts`, ktoré dnes vytvárajú `Vault` (`recover`, nový `kms-wrap`). Jadro nikdy neimportuje `ee/`.
- **Kontext** (organization_id) sa pri obale viaže ako pridružené dáta: v AWS ako `EncryptionContext`, v Transite ako `associated_data` (kľúč typu `aes256-gcm96`) alebo `context` pri odvodených kľúčoch. Ktorú z dvoch Transit možností zvoliť, rozhodne implementátor podľa toho, čo podporujú Vault aj OpenBao. Obal presunutý do inej organizácie sa nerozbalí.
- `wrap`/`unwrap` dostávajú a vracajú len kľúč. Výnimky nesmú obsahovať kľúč, obal ani token. Chyby poskytovateľa sa skrátia na kód a stručný dôvod.
- **Jadro prepúšťa adminovi len text `KmsError`.** Wrapper ho skladá výhradne z bezpečných údajov (HTTP status, názov chyby SDK). Akákoľvek iná výnimka z wrappera sa v jadre nahradí všeobecným „KMS (<provider>) failed“. Neočakávaná chyba knižnice tak nikdy nevynesie detaily do API ani do logu.

### Nastavenie (premenné prostredia servera, len Enterprise build)

| Premenná | Význam |
| --- | --- |
| `ENVGUARD_KMS` | `aws` alebo `transit`; bez nej nie je KMS nastavený |
| `ENVGUARD_KMS_KEY` | AWS: ARN alebo alias kľúča · Transit: názov kľúča |
| AWS | štandardný reťazec údajov AWS SDK (IAM rola, IRSA, `AWS_*`), región z `AWS_REGION` alebo z ARN |
| `ENVGUARD_KMS_TRANSIT_ADDR` | napr. `https://vault.firma.sk:8200`; len `https://`, `http://` iba na loopback (vývoj, testy) |
| `ENVGUARD_KMS_TRANSIT_MOUNT` | predvolene `transit` |
| `ENVGUARD_KMS_TRANSIT_TOKEN` / `_FILE` | token; obnovovanie tokenu je vec prevádzky (periodický token), dokumentácia to povie |
| `ENVGUARD_KMS_TRANSIT_NAMESPACE` | voliteľné (Vault Enterprise namespaces) |

Presné mená premenných môže implementátor upraviť, ak narazí na dôvod. Musí ich však zapísať do dokumentácie.

### Dátový model (ďalšia voľná migrácia, expand)

`vault_config` dostane:

- `kms_provider text null` – `CHECK (kms_provider in ('aws','transit','azure'))`. `azure` je povolený vopred, aby Azure nepotreboval migráciu.
- `kms_key_ref text null` – kľúč, ktorým bol obal vytvorený. Rozbaľuje sa ním, nie hodnotou z prostredia, takže zmena `ENVGUARD_KMS_KEY` existujúci vault nerozbije.
- `wrapped_root_key text null` – obal od poskytovateľa.
- `emergency_bundle boolean not null default false` – či bol pri C vydaný núdzový balík. Riadi, či web ponúka skúšku obnovy.
- CHECK: `backup_method = 'kms'` ⇔ všetky tri KMS stĺpce sú vyplnené.

`backup_method` už `'kms'` povoľuje. Kontrolná hodnota `key_check` ostáva rovnaká pre všetky metódy.

### Stavy vaultu a odomknutie

`Vault.state()` pri `backup_method = 'kms'`:

1. kľúč v pamäti a sedí s `key_check` → `ready`;
2. inak, ak je k dispozícii wrapper → `unwrap(wrapped_root_key, kms_key_ref, {organizationId})` → overiť `key_check` → `ready`;
   - Ak sa `wrapper.provider` nezhoduje s `kms_provider` v DB, napr. server prepnutý na AWS pri vaulte obalenom Transitom, rozbalenie sa vôbec neskúša. Vault je `locked` s dôvodom „vault je obalený <kms_provider>, server má nastavený <provider> – envguard-server recover s núdzovým balíkom“.
   - Súbežné požiadavky pri štarte zdieľajú jeden prebiehajúci pokus o rozbalenie, nie jeden pokus na požiadavku.
3. inak **záložná cesta**: súborový/`env` provider ako dnes. Takto `envguard-server recover` s núdzovým balíkom odomkne vault, aj keď KMS kľúč zmizol.
4. Nič z toho nevyšlo → `locked` s dôvodom pre admina, napr. „KMS (aws) nedostupný: AccessDenied“ alebo „Tento vault je obalený KMS – potrebuje Enterprise server s `ENVGUARD_KMS` alebo `envguard-server recover` s núdzovým balíkom“.

- **Zamknutý vault nesmie zahltiť KMS:** pokus o rozbalenie najviac raz za ~30 s. Interval určí implementátor a zapíše ho ako `ponytail:`.
- **Licencia:** wrapper sa vracia **bez ohľadu na stav licencie** (aj `none`, `invalid`, `expired`). Licencia sa kontroluje len pri *zapnutí* C a pri `kms-wrap`, kde je potrebná `valid` alebo `grace`. Rozbalenie nikdy nezastaví vault ani deploy.
- Community build (bez `ee/`) s KMS vaultom je zamknutý s jasným dôvodom. Všetko ostatné funguje (423 len pre vault).

### Zapnutie vaultu s C (web, Systém → Vault)

- Karta „C · KMS“ je aktívna, keď platí licencia `valid`/`grace` a server má nastavený KMS. Inak je vypnutá s dôvodom: „Enterprise“ alebo „Server nemá nastavený KMS (ENVGUARD_KMS)“. Karta ukazuje `describe()` poskytovateľa.
- Text karty: „Kľúč obalí AWS KMS alebo HashiCorp Vault / OpenBao Transit; zálohu a dostupnosť rieši poskytovateľ.“ (SK/EN v `sk.json`/`en.json`, statické HTML v `internal/design/static/{sk,en}/VaultSetup.html` a `internal/DESIGN.md`). Azure sa nespomína.
- Zaškrtávacie políčko „Uložiť aj núdzový balík“, predvolene zaškrtnuté, s krátkym vysvetlením prečo: „ak niekto zmaže kľúč v KMS, bez balíka sú secrets nenávratne preč; bez balíka sa nedá ani prejsť na iného poskytovateľa KMS“.
- **S balíkom:** rovnaký tok ako A. Server ukáže balík a admin prepíše 2 skupiny. Pri potvrdení server zavolá `wrap`, hneď `unwrap` a porovná výsledok, až potom zapíše `vault_config`.
- **Bez balíka:** žiadne prepisovanie. Potvrdenie zálohy nahrádza úspešný pár `wrap` → `unwrap` počas potvrdenia. Či ostane dvojkrokový tok (start/confirm), alebo bude jeden krok, rozhodne implementátor. Platí ale: `vault_config` vznikne len po úspešnom `unwrap`.
- Opätovné overenie (2FA/passkey) ako pri A/B, ak ho dnes setup vyžaduje. Implementátor zachová rovnakú úroveň.
- Audit: `vault.setup` s metódou `kms` (bez kľúča a obalu, len poskytovateľ a `kms_key_ref`).
- **Atomickosť:** nič sa nezapisuje do súboru. `vault_config` sa zapíše jedným INSERT-om až po úspešnom `unwrap`. Pri KMS teda nie je potrebný „remove“ ako pri súbore.

### Preklopenie A/B → KMS a výmena KMS kľúča: `envguard-server kms-wrap`

Jeden príkaz s jedným nastavením KMS (rozhodnutie 4) pokryje tri prípady:

- **A/B → C:** vault odomknutý súborom alebo `env`.
- **Iný kľúč u toho istého poskytovateľa:** súčasné prístupové údaje rozbalia starý obal cez `kms_key_ref` z DB a nový obal sa vytvorí kľúčom `ENVGUARD_KMS_KEY`.
- **Iný poskytovateľ alebo strata KMS kľúča:** najprv `recover` s núdzovým balíkom zapíše `root.key`, potom `kms-wrap` obalí kľúčom nového KMS. Bez balíka to nejde a `kms-wrap` to povie zrozumiteľnou chybou.

Háčik v `ServerExtension` vracia jeden wrapper. Druhé súčasné nastavenie KMS (`*_FROM_*`) sa nestavia.

Postup:

1. Vyžaduje licenciu `valid`/`grace` a nastavený KMS.
2. Získa koreňový kľúč cez `state()` (ktoroukoľvek cestou), overí `key_check`.
3. `wrap` → `unwrap` → porovnanie → UPDATE `vault_config` (`backup_method = 'kms'`, KMS stĺpce). Pri A/B sa `emergency_bundle` nastaví na `true`, lebo pôvodný balík alebo časti stále existujú a stále platia. Pri B však pôjde o časti `EGRS1-…`, nie balík, a skúška obnovy ich prijme ako dnes.
4. Audit `vault.kms_wrap` (poskytovateľ, `kms_key_ref`).
5. Výstup povie, čo ďalej: pri preklopení z A/B, že súbor `root.key` už nie je potrebný a je na prevádzke, či ho zmaže. Server ho **sám nikdy nemaže**.

Či má mať `kms-wrap` aj tlačidlo vo webe, je mimo rozsahu. Prístup ku KMS je aj tak vec prevádzky servera.

### Obnova a skúška obnovy

- `envguard-server recover` funguje ako dnes (balík alebo časti zo stdin → `key_check` → súbor `root.key`). Pri KMS vaulte doplní hlášku, že vault sa teraz odomkne zo súboru a odporúča `kms-wrap`.
- Skúška obnovy vo webe sa pri C ukazuje len pri `emergency_bundle = true`. Pri C bez balíka obrazovka Systém ukazuje namiesto dátumu skúšky „Zálohu rieši KMS: \<describe\>“.
- Obrazovka Systém ukazuje metódu zálohy a poskytovateľa (`describe()`). Statický návrh už má riadok „Koreňový kľúč: AWS KMS · obalený“.

### Bezpečnosť – testy, ktoré musia existovať

- Koreňový kľúč, obal ani token Transitu sa neobjaví v odpovedi API, v logu, v audite ani v chybovej hláške. Platí aj pre chybu poskytovateľa, napr. Transit vráti 403 s telom.
- Obal z inej organizácie (iný kontext) sa nerozbalí.
- Upravený obal alebo iný `kms_key_ref` → `locked`, nikdy `ready` s iným kľúčom (`key_check`).
- Expirovaná alebo chýbajúca licencia → KMS vault sa stále odomkne. Zapnutie C a `kms-wrap` sú odmietnuté.
- Bez licencie API pre zapnutie odmietne `method: 'kms'`, aj keď web kartu ukáže vypnutú.
- Zlyhanie `wrap` aj `unwrap` počas zapnutia → žiadny riadok `vault_config`, žiadny súbor.
- Test hranice: nič v `packages/` neimportuje `ee/` ani `@aws-sdk/*`.
- Transit: `http://` mimo loopbacku odmietnutý, presmerovania sa nenasledujú (ako SIEM webhook).

### Testovanie

- Jednotkové testy jadra s falošným wrapperom (stavy, záložná cesta, throttling, licencia, atomickosť).
- **Transit:** integračný test proti skutočnému OpenBao v kontajneri (MPL-2.0, len testovací nástroj, nie závislosť). Spúšťa sa ako `pnpm team:e2e` mimo bežného `pnpm test`, ak Docker nie je k dispozícii.
- **AWS:** jednotkové testy cez mock klienta SDK (napr. `aws-sdk-client-mock`, MIT). Pred predajom raz ručne proti skutočnému AWS KMS; postup patrí do `docs/RELEASE.md` alebo dokumentácie Enterprise.

### Závislosti

- `@aws-sdk/client-kms` (Apache-2.0) len v `ee/server`.
- Transit bez novej závislosti (`fetch`).
- Bundle servera: overiť, že AWS SDK neprejde do Community buildu a že `THIRD_PARTY_LICENSES` Enterprise image ho obsahuje.

### Dokumentácia

- `docs/ANALYSIS.md`: záloha C (už spresnené pravidlo), stav implementácie, premenné prostredia.
- Stránka webu `site/…/enterprise/index.mdx`: KMS presunúť z „Not available yet“ medzi hotové. Uviesť AWS KMS a HashiCorp Vault / OpenBao Transit, Azure „on request“.
- `internal/ROADMAP.md`: odškrtnúť prvú vlnu. Položka Azure ostáva otvorená.
- `internal/DESIGN.md` a statické HTML: karta C, políčko núdzového balíka, riadok v Systéme.

## Čo ostáva na implementátorovi

- Presné meno rozhrania a háčika, tvar API pri zapnutí (jeden alebo dva kroky bez balíka).
- `associated_data` vs. odvodený kľúč v Transite (podľa podpory vo Vault aj OpenBao).
- Interval opakovania rozbalenia pri zamknutom vaulte.
- Úprava mien premenných prostredia, ak na to bude dôvod (zapísať do dokumentácie).
