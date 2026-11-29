# @envguardhq/cli

The `envguard` command: keep your `.env` in sync with every release. Schema in code, an immutable manifest per version,
and a safe `check` / `sync` at deploy time (drivers `file` and `ssh`). Includes the local web UI (`envguard ui`).

```bash
npm install -g @envguardhq/cli
envguard init          # schema from an existing .env
envguard check --profile prod --to 1.30.0
```

Standalone binaries (no Node.js needed) and the server image: [GitHub Releases](https://github.com/envguardhq/envguard/releases).
Documentation, schema format and exit codes: [github.com/envguardhq/envguard](https://github.com/envguardhq/envguard).

Licence: [AGPL-3.0-only](https://github.com/envguardhq/envguard/blob/main/LICENSE). Third-party licences: `dist/web/THIRD_PARTY_LICENSES.txt`.
