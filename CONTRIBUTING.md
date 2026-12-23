# Contributing

Thank you for helping improve `rustdesk-web-client`.

This repository is an **unofficial** RustDesk browser client licensed under **GNU AGPL-3.0-only**. It is not affiliated with, endorsed by, or maintained by the upstream RustDesk authors. **Do not copy, cherry-pick, or replay commit history from `rustdesk/rustdesk`.**

By submitting a pull request, you agree that your contribution is licensed under the repository's GNU AGPL-3.0-only license.

## Development Environment

- **Node.js**: 24 (see `.nvmrc` and `.node-version`)
- **Yarn Classic**: 1.22.22

```sh
yarn install --frozen-lockfile
cp .env.example .env
yarn dev
```

Open `http://127.0.0.1:3000`. Do not commit `.env`, secrets, tokens, `node_modules`, or build output (`dist/`).

## Code Guidelines

- Keep changes focused and split unrelated work into separate commits or pull requests.
- Follow the React guidelines in [AGENTS.md](AGENTS.md):
  - Do not use `useEffect` for derived state or user-event handlers. Reserve `useEffect` for synchronizing with external systems (DOM listeners, WebSockets, third-party instances) and always include cleanup.
  - Avoid speculative `useCallback` / `useMemo` wrappers unless they are required for stability or measured performance.
- Do not weaken gateway authentication, origin checks, SSRF guards, permission enforcement, or input validation without explicit discussion and tests.
- Never claim real-device compatibility unless it was actually tested and recorded with platform details.

## Verification

Run the checks relevant to your change before opening a PR:

```sh
yarn proto:check
yarn lint
yarn test
yarn build
yarn test:smoke
```

To run headless browser regression tests (requires Chrome/Chromium; set `CHROME_BIN` if needed):

```sh
yarn browser --headless
```

You can run a single suite or case during development:

```sh
npm run browser -- session-toolbar --headless
npm run browser -- file-transfer screen-lock --delay 500
```

`yarn lint` runs `yarn typecheck` and ESLint. The existing React Hooks findings are tracked by file and rule in `eslint-suppressions.json`. Fix new findings before submitting. After removing an existing finding, run `yarn eslint . --prune-suppressions` and include the reduced counts in your change.

`yarn test:ci` runs the full CI sequence (`proto:check`, `lint`, `test`, `build`, `test:smoke`, and `browser --headless`).

## Commit Style

Use single-line English [Conventional Commits](https://www.conventionalcommits.org/) describing what the change adds or fixes:

```text
feat(gateway): serve a tested /api/health endpoint
fix(web): show the gateway status after a failed health request
```

## Security Issues

If you discover a security vulnerability, follow [SECURITY.md](SECURITY.md) instead of opening a public issue or pull request.

## Code of Conduct

All contributors are expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md).
