# Development and troubleshooting

[Project overview](../README.md) · [中文](development.zh-CN.md)

[Requirements](#requirements) · [Project structure](#project-structure) · [Validation](#validation) · [Logs](#troubleshooting-logs)

## Status

- The project can be installed, typechecked, built, and tested with Node.js 24 and Yarn 1.22.22.
- Automated tests cover protocol, gateway, WebRTC signaling, cursor, and browser-side logic.
- Real-device, Windows, macOS, Linux, Android, iOS, and public-TLS testing is not complete.
- Every compatibility-matrix entry remains `untested` until evidence is recorded.
- Browser-to-host WebRTC requires a compatible ID server and host. Gateway signaling requires `RUSTDESK_ENABLE_WEBRTC=true`. [Gateway media](networking.md#gateway-media) can be enabled independently.
- A local Docker Compose deployment is supported, but the project should not be published as a release yet.

See [CHANGELOG.md](../CHANGELOG.md) for the release gate and known limits.

## Requirements

- Node.js 24 (`.nvmrc` and `.node-version`)
- Yarn Classic 1.22.22
- A browser with WebCodecs support for remote desktops. Standalone file transfers do not require video decoding.
- HTTPS for remote browser access; `http://localhost` is acceptable for local development
- A RustDesk host that grants the required mouse, keyboard, audio, privacy, and clipboard permissions

Follow [Quick start](../README.md#quick-start) to run the client and gateway together.

## Project structure

| Path | Responsibility |
| --- | --- |
| `src/` | React UI, input, gestures, WebCodecs, WebRTC browser client, and local settings |
| `server.ts` | HTTP, health, static frontend, WebSocket upgrade, and server startup |
| `server/` | RustDesk protocol, sessions, media, input, and signaling forwarding |
| `shared/` | Protocol and WebRTC message definitions shared across layers |
| `docs/` | Guides and screenshots |
| `Dockerfile` | Node.js build and runtime image |
| `docker-compose.yml` | Local container deployment |
| `deploy.sh` | One-click Docker deployment |

## Validation

`yarn lint` runs `yarn typecheck` followed by ESLint, including the React Hooks rules.
Use `yarn typecheck` for a TypeScript-only check.

Run `npm run browser` to choose a suite and case from the Chinese menu. The menu
prints a command you can reuse. You can also skip the menu by passing names directly.

```sh
npm run browser -- file-transfer screen-lock --delay 500
```

This opens Chrome and runs just the screen lock case with a 500 ms pause before
key actions (default 300 ms). Omit `screen-lock` for the whole suite or use `all`
for every suite. Replace `--delay 500` with `--headless` to run without a window.

Run the smallest relevant checks during development:

```sh
yarn lint
yarn test
yarn build
```

Run `yarn test:ci` to check generated protocol types, run TypeScript and ESLint, run unit tests, build,
smoke-test the production gateway on loopback and run the headless Chrome regressions.
Set `CHROME_BIN` if Chrome is not on the default path. The browser tests use simulated
sessions and never connect to a real device. GitHub Actions runs the same command on
pushes and pull requests and retains the two mobile UI screenshots as `mobile-ux-screens`.
Set `RUSTDESK_UX_SCREENSHOT_DIR` to save those screenshots locally.

For Docker validation:

```sh
docker compose config
docker compose up -d --build
curl http://127.0.0.1:21120/api/health
```

No real-device remote session should be claimed unless it was performed and recorded with the relevant host platform.

## Troubleshooting logs

Open **Settings → About → Diagnostics and logs** to view the latest 300 browser warnings and errors or export them as JSON. Entries include the time, build, operation and available error codes, stages and HTTP status. IndexedDB retains entries across reloads. If storage is unavailable, the current page keeps a temporary history. Exports contain diagnostic fields only.

The gateway writes HTTP, WebSocket, signaling and session errors to stderr. With Compose, use `docker compose logs --since 1h rustdesk-web` and match timestamps and error codes against the browser log. The default Compose configuration rotates three 10 MB log files.

Each gateway process writes a `gateway.metrics` JSON summary to stdout every minute and once more on graceful shutdown. It includes no IP addresses, device IDs, credentials or message contents.

- `active` counts connecting, desktop, file and signaling sessions at the time of the report. Other connection counts reset each interval. `closedBeforeLive` includes failed and canceled attempts.
- `avgConnectMs` and `avgFirstFrameMs` measure time from starting the host connection until the session goes live and until the gateway hands the first video frame to the transport, respectively. They exclude browser decoding and display time and are `null` without samples.
- `droppedFrames`, `peakVideoQueueBytes` and `mediaFallbacks` track gateway frame drops, the largest sampled video queue and switches from WebRTC media to WebSocket. `rejected` counts HTTP and WebSocket admission refusals by reason.
- `cpuMs` measures process CPU time during `intervalMs`. `rssBytes` and `heapUsedBytes` measure current memory usage. `eventLoopDelayP99Ms` is the 99th percentile of event loop delay sampled at 20 ms resolution.
