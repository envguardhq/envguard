<p align="center">
  <img src=".github/assets/logo.svg" alt="EnvGuard" width="300">
</p>

<p align="center">
  <strong>Keep your <code>.env</code> in sync with every release.</strong><br>
  Schema in code · immutable manifest per version · safe check & sync at deploy time
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: AGPL-3.0" src="https://img.shields.io/badge/core-AGPL--3.0-4F46E5"></a>
  <a href="ee/LICENSE"><img alt="Enterprise license" src="https://img.shields.io/badge/ee-commercial-6366F1"></a>
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-strict-3178C6">
  <img alt="Node.js" src="https://img.shields.io/badge/Node.js-22%2B-339933">
</p>

<p align="center">
  <a href="https://envguardhq.github.io/envguard/"><strong>Website</strong></a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="https://envguardhq.github.io/envguard/docs/">Docs</a> ·
  <a href="https://envguardhq.github.io/envguard/pricing/">Pricing</a> ·
  <a href="#editions">Community vs Enterprise</a> ·
  <a href="#contributing">Contributing</a> ·
  <a href="#security">Security</a>
</p>

---

EnvGuard is built by the **EnvGuard team** ([github.com/envguardhq](https://github.com/envguardhq)). The core is open source under AGPL-3.0, and the same server runs as Community or, with a licence key, as **Enterprise** for organisations that need SSO, SCIM, approvals and compliance.

![Release Diff: what the move to a new version brings](docs/design/screenshots/en/Main.png)

## Why EnvGuard

A new release adds a variable, renames another and drops a third. The deploy passes, the app crashes on a missing `PAYMENT_API_KEY`, and someone hand-edits `.env` in production. EnvGuard catches this **before** the deploy:

- **Knows what changed** between two versions: added, changed, renamed and removed variables.
- **Knows what is missing or invalid** in a specific `.env` on a specific server.
- **Fixes it**: generates secrets, carries values over on rename, pulls keys from the vault and asks for the rest (or reads them from `--answers` in CI).
- **Touches nothing else**: comments, ordering and unknown lines stay byte-for-byte identical.

Your `.env` stays on the server where it always was. EnvGuard doesn't change how you deploy. It adds a check before the deploy.

## How it works

```mermaid
flowchart LR
  S[env.schema.yaml<br/>in your repo] -->|envguard export| M[version manifest<br/>env.manifest.json]
  M -->|--publish| R[(Registry<br/>envguard-server)]
  R --> C[envguard check / sync<br/>in the deploy script]
  C -->|lock · backup · atomic write| E[.env on the server<br/>file / ssh]
  R --> W[Web UI<br/>Release Diff · Schema · Inspector · Vault]
```

1. **Schema**: `env.schema.yaml` is the single source of truth. Only the name and `kind` are required.
2. **Manifest**: at release time, `envguard export` compiles the schema into an immutable manifest for that version, including migrations such as renames.
3. **Check**: `envguard check` compares the target `.env` with the manifest and returns an exit code your script can act on.
4. **Sync**: `envguard sync` makes a backup and fills in what is missing. Secret values are never printed.

```yaml
# env.schema.yaml
APP_KEY:
  kind: secret
  generate: base64:32              # sync generates it

MAILER:
  kind: select
  options: [smtp, ses, log]
  default: smtp
  since: 1.30.0

PAYMENT_API_KEY:
  kind: string
  pattern: ^sk_(live|test)_
  source: vault:payments/gateway   # value comes from the vault, not the operator

SENTRY_DSN:
  kind: url
  required: false
  env:
    prod: { required: true }       # required only in prod

$migrations:
  - { since: 1.18.0, rename: MAIL_HOST, to: SMTP_HOST }    # value is carried over
  - { since: 1.30.0, remove: LEGACY_CACHE, reason: Replaced by Redis }
```

```bash
# deploy.sh
envguard check --profile prod --to "$VERSION"
case $? in
  0) ;;                                                     # all good
  3) envguard sync --profile prod --to "$VERSION" --confirm prod \
       --non-interactive --answers /secure/prod.json ;;     # needs sync (prod has confirm = true)
  9) echo "waiting for approval (Enterprise)" >&2; exit 1 ;; # a second person approves in the web UI
  *) exit 1 ;;                                              # invalid values, target unreachable…
esac
```

![CLI: check reports what is missing, sync fills it in](docs/design/screenshots/Cli.png)

## What's included

| | |
| --- | --- |
| **CLI** `envguard` | `init` (schema from an existing `.env`), `export`, `codegen` (TypeScript types), `schema lint`, `check`, `sync`, `diff`, `config`, `send`, `login`, `ui`. Drivers `file` and `ssh`. Nothing is installed on the server: it only needs POSIX tools (`sh`, `cat`, `cp`, `mv`, `rm`, `mkdir`, `rmdir`). |
| **Local UI** `envguard ui` | Release Diff, Schema Inspector and Environment Inspector in the browser, without a server, bound to `127.0.0.1`. |
| **Server & web** | Manifest registry, users and roles, deploy and personal tokens, 2FA (TOTP and passkeys), audit log, a Schema Inspector over every published version, environment snapshots (HMAC fingerprints only, never values). English and Slovak. |
| **Vault** | Encrypted secrets with versions and rollback. `sync` fetches them itself via `source: vault:…`. Reading or writing a value requires 2FA again. The vault is only enabled after you confirm a backup of the root key. |
| **Send** | One-time links for a file or text. Encrypted in the browser. The key lives only after `#` in the URL, so the server never sees it. |

CLI exit codes are stable and meant for scripts:

| Code | Meaning | Code | Meaning |
| --- | --- | --- | --- |
| `0` | OK | `5` | warnings only (with `--strict`) |
| `1` | unexpected error | `6` | target unreachable |
| `2` | invalid usage | `7` | manifest not found |
| `3` | sync required | `8` | authentication |
| `4` | invalid values | `9` | waiting for approval (Enterprise) |

## Quick start

You need Node.js 22+, pnpm (`corepack enable`) and Docker.

```bash
git clone https://github.com/envguardhq/envguard.git && cd envguard
pnpm install
pnpm docker:up     # PostgreSQL + server with the web UI on http://localhost:8080
pnpm docker:seed   # demo: admin, project shop-backend, versions 1.2.0 and 1.30.0, tokens
```

`docker:seed` prints the admin password and the tokens **only once**. Sign-in always takes a password plus a code from an authenticator app.

**Prebuilt releases** are published on [GitHub Releases](https://github.com/envguardhq/envguard/releases): standalone CLI binaries (Linux glibc/musl, macOS; x64 and arm64) with `SHA256SUMS` – every command except `envguard ui`, whose web UI files are not bundled – and the server image `ghcr.io/envguardhq/envguard-server` (`linux/amd64`, `linux/arm64`).

## Documentation

English documentation, guides and the CLI reference: **[envguardhq.github.io/envguard](https://envguardhq.github.io/envguard/)**.

The guides below are currently in Slovak. English translations are planned.

| Guide | What's inside |
| --- | --- |
| [Getting started](docs/GETTING_STARTED.md) | A new project from the first variable, and adopting EnvGuard in a project that already has an `.env` with dozens of variables |
| [Running locally](docs/LOCAL.md) | Server, web UI and CLI on your machine, with a step-by-step tour of the web UI |
| [Technical analysis](docs/ANALYSIS.md) | Architecture, data model, security model and every accepted design decision |
| [Releasing](docs/RELEASE.md) | How the server image and CLI binaries are built and published |
| [Enterprise](ee/README.md) | Layout of the `ee/` directory and licence tooling |
| [JSON Schema](schema/) | Autocomplete and validation for `env.schema.yaml` in VS Code and other editors |
| [Example project](examples/) | `shop-backend` with a schema, `.envguardrc` and a version history |

## Editions

EnvGuard follows an **open-core** model. Anything a developer needs to use the tool well is in Community. Enterprise adds what security, compliance and platform teams ask for. The official server image contains both. Without a licence key it runs as Community, and a signed key unlocks Enterprise. An expired licence **never stops deploys**.

| | Community<br><sub>free, AGPL-3.0</sub> | Enterprise<br><sub>subscription</sub> |
| --- | :---: | :---: |
| Full CLI, local UI, `check` / `sync` / `diff` | ✓ | ✓ |
| Server, web UI, manifest registry, snapshots | ✓ | ✓ |
| Vault with versions and rollback, Send | ✓ | ✓ |
| Local accounts, 2FA (TOTP, passkeys), enforceable 2FA | ✓ | ✓ |
| Clients: group projects per customer (`client/project` names) | ✓ | ✓ |
| Roles: Admin · Maintainer · Operator · Viewer | global | per client, project & environment |
| Audit log | last 90 days | unlimited + export to SIEM (signed webhook) |
| SSO via OIDC (Keycloak, Entra ID, Google, Okta, authentik), group → role mapping, enforced SSO | | ✓ |
| SCIM 2.0 user provisioning and deprovisioning | | ✓ |
| Four-eyes approvals for vault changes and releases to protected environments | | ✓ |
| `envguard login` via the IdP device flow | | ✓ |
| Vault root key wrapped by AWS KMS or HashiCorp Vault / OpenBao Transit | | ✓ |
| LTS branch with security fixes, support with SLA | | ✓ |

**On the Enterprise roadmap:** organisation-wide schema policies, just-in-time access and break-glass, access reviews and audit evidence, tamper-evident audit, fleet-wide drift alerts (Slack, Teams, PagerDuty), separate organisations per installation (own SSO, vault and audit), Send policies, audit export over syslog, SAML 2.0, HA and offline installation bundle.

Enterprise code lives in [`ee/`](ee/) under the [EnvGuard Enterprise licence](ee/LICENSE). You can use it free for development and testing. Production use requires a subscription. **Interested in Enterprise or a trial licence?** Write to [contact@ferkof.com](mailto:contact@ferkof.com?subject=EnvGuard%20Enterprise).

## Security

EnvGuard handles secrets, so these rules are enforced in code and covered by tests:

- A secret value never goes to stdout, `--json`, logs, the audit log or error messages. The only place it is sent to the server is the vault.
- Secrets are compared only by HMAC-SHA256 fingerprints, never by plain SHA-256.
- Encryption goes through libsodium (XChaCha20-Poly1305). Account passwords are hashed with Argon2id; fingerprints and token hashes use the platform's standard HMAC-SHA256 and SHA-256. There is no home-grown crypto.
- Writing `.env`: lock → etag check → backup `.env.bak.<ts>` → temp file + `fsync` + `rename`. The last 5 backups are kept.
- Tokens are prefixed (`egp_` personal, `egd_` deploy, `egc_` SCIM) and stored only as hashes. SSH never runs with `StrictHostKeyChecking=no`.

**Found a vulnerability?** Do not open a public issue. Report it privately through [GitHub Security Advisories](https://github.com/envguardhq/envguard/security/advisories/new).

## Contributing

Contributions are welcome: bug reports, documentation, tests and code.

1. **Discuss first** for anything larger than a small fix. Open an [issue](https://github.com/envguardhq/envguard/issues) so we can agree on the approach before you write code.
2. **Read the ground rules** in [CLAUDE.md](CLAUDE.md). It lists the binding design decisions, the security rules and the conventions, and it applies to human and AI contributors alike. Larger changes should follow the relevant section of [docs/ANALYSIS.md](docs/ANALYSIS.md).
3. **Work in small, tested steps.** Write the test first, especially for the parser, diff and migrations. Any feature that touches secrets needs a test proving the value never appears in output.
4. **Run the checks** before opening a pull request:

   ```bash
   pnpm test          # Vitest, all packages
   pnpm typecheck     # tsc --noEmit
   pnpm build
   pnpm team:e2e      # web + CLI end-to-end against PostgreSQL and Chrome
   pnpm send:e2e      # Send end-to-end
   ```

5. **Sign the [CLA](CLA.md).** On your first pull request, the CLA Assistant bot asks you to sign with a comment. The CLA is needed because the core is also distributed together with the Enterprise code.

Code, identifiers, commit messages and CLI output are in English. The web UI ships in English and Slovak (`en.json`, `sk.json`). New dependencies of the core must use an AGPL-compatible licence (MIT, ISC, BSD, Apache-2.0).

### Repository layout

```
packages/core     schema, manifest, CST .env parser, diff, migrations, secrets (no I/O, runs in the browser)
packages/cli      the envguard command, file and ssh drivers, local UI
packages/web      React app for local and team mode
packages/server   REST API, PostgreSQL (Drizzle), vault, Send; also serves the web UI
ee/               Enterprise code under its own licence (nothing in packages/ imports it)
schema/           JSON Schema for env.schema.yaml
examples/         sample project shop-backend
```

Stack: TypeScript (strict), Node.js LTS, pnpm workspaces, Hono, Drizzle ORM, PostgreSQL, libsodium, Vitest.

## License

- **Core** (everything outside `ee/`): [GNU AGPL-3.0-only](LICENSE).
- **Enterprise** (`ee/`): [EnvGuard Enterprise licence](ee/LICENSE). Free for development and testing. Production requires a subscription.
