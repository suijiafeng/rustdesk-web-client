# Changelog

## 1.2.0 (unreleased)

This version is not a tagged GitHub Release, published package, or registry container image. The build remains an alpha for controlled development and is not recommended for public exposure.

The local Docker image `rustdesk-web-client:local` can be built from the root `Dockerfile`. That name is not a registry release.

### Highlights since 1.1.2

- Video decoder Worker stability and performance: transfer owned `RDV1` buffers without copying while preserving bitrate accounting; bound Worker port queues using piggybacked receipts and generation checks; retain the latest keyframe when the queue fills; bound pending frames/bytes across resets; and recover unresponsive Workers with an idle-safe, visibility-aware watchdog.
- Keyframe recovery and rendering resilience: share keyframe retry limits and exponential backoff across browser and gateway, defer refreshes during congestion, detect AV1 keyframes, downgrade silently stalled hardware decoders, recover from lost WebGL2 surfaces, and restore recovery budgets after stable playback or reconnect.
- Input safety across display and reconnect transitions: reject late frames from monitor 0 (proto3 default) after switching displays, keep pointer coordinates synchronized with painted resolution changes, flush the last queued pointer position before scrolling, suspend new remote input during stalls/reconnects until a fresh frame paints (while still allowing held keys/buttons to release), and simplify the stage reconnect card so unexpected drops stay in-stage even before the first frame paints.
- Sessions, deployment, and tab isolation: add opt-in persistent gateway sessions with configurable lifetimes and safe file handling (refusing source/static paths and refusing to overwrite unrecognized or externally modified files); keep Vite default `fs.deny` rules and block `.data`; retain the previous build's fingerprinted `/assets/*` files across deploys; give duplicated tabs their own gateway client IDs via Web Locks; isolate lazy panel load failures; and scope service worker cache cleanup/lookups to this app's cache prefix.
- Settings and session menu explanations: show the privacy mode, clipboard sync, and custom quality hints behind help tips instead of inline text, and keep help tips visible inside blurred or transformed session menus and dialogs.
- Repository and test hygiene: add `SECURITY.md`, `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, and a PR template; fix `package.json` metadata (`license`, `repository`) and the `SECURITY.md` link in issue template config; sync `THIRD_PARTY_NOTICES.md` with `yarn.lock`; improve the browser test runner and fixtures; and update `session-toolbar` assertions to match the in-stage reconnect card.

## 1.1.2 (2026-12-17)

- Add automatic, TURN-only, and off modes for WebRTC sessions, direct-only sessions with ICE route tracking, relay head start, and quality-based routing across desktop and file sessions.
- Adapt bitrate and frame rate to sustained jitter and missed probes, respect selected FPS on gateway and WSS relays, and retry transient ICE configuration failures.
- Recover stale entry scripts using the gateway build hash, bypass browser/CDN caches for mutable files, tighten origin normalization and input/path validation, and align layouts with phone safe areas.

## 1.1.0 (2026-12-16)

- Authenticate WebSocket and WebRTC connections with revocable gateway cookie sessions and reuse them across desktop and file transfers.
- Encrypt connection profiles, server settings, and saved device passwords with a master password vault (`PBKDF2-SHA256` + `AES-256-GCM`), with separate classic and Windows lock screens and safe legacy migration.
- Harden clipboard, keyboard, file-transfer, HTTP, and WebRTC signaling validation, refine touch gestures and virtual mouse behavior, and add production login/cookie/logout smoke coverage.

### Release gate

Formal recommendation to users requires every item below. Unchecked items are not done.

- [x] The project installs and builds with Yarn on Node.js 24.
- [x] A Docker image builds locally (`rustdesk-web-client:local`, Node.js 24.22.3).
- [x] Docker Compose serves `/api/health` and the web shell on the published port, and a WebSocket upgrade on `/ws` returned `101`.
- [ ] The optional nginx TLS proxy was not proven. In this environment it resolved the app and then timed out across the Docker bridge (`504`).
- [x] `yarn test` passes for protocol, gateway, and web.
- [ ] Real-device tests for the declared platforms are not done. Every row in the compatibility matrix is `untested`.
- [ ] Gateway authentication and access control have automated checks, not an independent security review.
- [ ] Remote authorization has not been verified against a live host. View-only blocking is implemented in the client.
- [ ] A full review for unresolved high-risk issues has not been done.
- [ ] Unbounded memory growth has not been measured in a long session. Frame size and video backlog have caps.
- [ ] Historical high-priority review comments have not each been re-checked on a live host.
- [x] `LICENSE` and `THIRD_PARTY_NOTICES.md` are present.
- [ ] Install and deploy instructions were exercised for local Compose. The TLS path and a fresh remote server were not.
- [x] Known limits are stated in this file and in the README.
- [x] The project states that it is not affiliated with the RustDesk authors.

### Not in this alpha

- No tagged GitHub Release.
- No registry push and no npm publish.
- `docs/screenshots/connect-form.png` is the empty local connect form. There is no remote-session recording.
