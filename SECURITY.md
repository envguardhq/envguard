# Security policy

EnvGuard manages secrets, so we take reports seriously and handle them privately.

## Reporting a vulnerability

**Do not open a public issue, discussion or pull request for a security problem.**

Report it privately through [GitHub Security Advisories](https://github.com/envguardhq/envguard/security/advisories/new)
(repository → Security → Report a vulnerability). Please include:

- the affected component (CLI, server, web UI, Send, vault, Enterprise feature) and version (`envguard --version`, or
  the server version under System),
- steps to reproduce or a proof of concept, and what an attacker gains,
- any suggested fix or mitigation.

Never include real secrets, licence keys or customer data in a report. Use placeholders.

## What to expect

- We acknowledge a report within **5 working days** and keep you updated as we investigate.
- We fix confirmed issues in the latest release and publish a GitHub Security Advisory once a fix is available.
- We credit reporters in the advisory unless you prefer to stay anonymous.
- Please give us reasonable time to release a fix before any public disclosure.

## Supported versions

Security fixes go into the **latest release**. Every push to `main` produces a new release, so upgrade to the newest
version to receive fixes. Enterprise subscriptions include an LTS line with backported security fixes.

## Scope

In scope: this repository: the `envguard` CLI and its drivers, `envguard-server` and the web UI (Community and
Enterprise), the vault, Send, licence verification, and the release artefacts (binaries, `ghcr.io/envguardhq/envguard-server`,
npm packages `@envguardhq/*`).

Out of scope: vulnerabilities in third-party dependencies without an exploitable path in EnvGuard (report them upstream),
findings that need an already compromised host or administrator account, and denial of service through volume alone.

The security rules EnvGuard is built on (no secret values in output or logs, HMAC fingerprints, libsodium only,
atomic `.env` writes) are listed in the [README](README.md#security).
