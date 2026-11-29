# Enterprise (`ee/`)

Kód Enterprise edície: SSO (OIDC), SCIM, roly podľa prostredia, schvaľovanie štyrmi očami, prihlásenie CLI cez device flow, licenčný kľúč (Ed25519, overenie offline), export auditu do SIEM. Na roadmape (zatiaľ nie je implementované): SAML 2.0, koreňový kľúč v KMS/HSM, politiky Sendu – pozri `docs/ANALYSIS.md` → Enterprise funkcie.

Tento priečinok má vlastnú proprietárnu licenciu ([LICENSE](LICENSE), podľa GitLab EE): vývoj a testovanie zadarmo, produkcia len s platným predplatným, zákaz obchádzať licenčný kľúč a ponúkať kód ako službu. Jadro je pod AGPL-3.0-only (`LICENSE` v koreni).

## Štruktúra

- `ee/server` – vstupný bod Enterprise servera (`src/index.ts`): jadro + rozšírenie podľa licencie. Bundle: `pnpm --filter @envguardhq/ee-server bundle` (používa ho Dockerfile).
- `src/license.ts` – formát a overenie licencie, `src/extension.ts` – licencia → edícia, `src/trusted-keys.ts` – dôveryhodné verejné kľúče.
- `src/license-tool.ts` – vystavenie licencií (offline): `pnpm --filter @envguardhq/ee-server license keygen --out <súbor>` a `license sign --key <súbor> --customer "…" --expires 2027-12-31 [--users 50]`.
- Jadro (`packages/`) nikdy neimportuje `ee/`. Detail: `docs/ANALYSIS.md` → Licencia.
