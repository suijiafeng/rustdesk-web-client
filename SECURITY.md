# Security Policy

## Project Status

This repository is an **unofficial alpha** client and gateway for RustDesk. It has not undergone an independent security audit and is **not recommended for unguarded public exposure**. Review the deployment prerequisites and release gate in [README.md](README.md) and [CHANGELOG.md](CHANGELOG.md) before running it outside a controlled environment.

## Supported Versions

Only the latest commit on `main` receives security fixes while the project remains in alpha. No long-term support branches or published releases exist yet.

## Reporting a Vulnerability

**Do not open a public GitHub issue, pull request, or discussion for an unfixed security vulnerability.**

Please report vulnerabilities privately using GitHub **Private Vulnerability Reporting** on this repository (`Security` → `Advisories` → `Report a vulnerability`).

When reporting, include:

- A concise description of the issue and its impact.
- Minimal reproduction steps or a proof of concept using local/simulated targets.
- The commit SHA (`git rev-parse --short HEAD`), browser/OS versions, and relevant deployment settings (with all secrets redacted).

Do **not** include real gateway tokens, device passwords, server private keys, session cookies, or screenshots of real remote desktops.

## Security Scope

Issues in the following areas are in scope:

- Gateway authentication, `RUSTDESK_GATEWAY_TOKEN` handling, cookie sessions, and persistent session storage (`server/gatewaySession.ts`, `server/config.ts`).
- WebSocket/HTTP origin validation, CSRF protection, rate limiting, and reverse-proxy client IP resolution.
- SSRF filtering and target address/port restrictions.
- WebRTC signaling validation and direct WSS transport safeguards.
- File transfer path validation, download staging, and remote input/permission enforcement.
- Browser credential vault encryption (`PBKDF2-SHA256` + `AES-256-GCM`) and cross-tab isolation.
- Service worker caching boundaries and dev-server file access rules.

## Out of Scope

- Vulnerabilities inside the upstream RustDesk desktop client, ID server, or relay server (report those to the upstream RustDesk project).
- Deployments exposing the gateway in production without TLS, without a strong `RUSTDESK_GATEWAY_TOKEN`, or with intentionally relaxed origin/private-target settings.
- Missing rate limits or crashes tested solely against local development mode (`NODE_ENV=development`).
