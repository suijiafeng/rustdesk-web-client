# RustDesk Web Client

[中文](README.zh-CN.md) · [Changelog](CHANGELOG.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Code of Conduct](CODE_OF_CONDUCT.md)

An unofficial RustDesk client for the browser, built with React and a Node.js gateway.

> **Alpha status:** this project is under controlled development and is not ready for public exposure. It is not affiliated with, endorsed by, or maintained by the RustDesk authors.

The browser renders and decodes the remote session. By default, it connects through the Node.js gateway. Device ID connections can also use direct WSS.

```text
Browser
  | HTTPS or localhost
  | /api/health  /ws  /ws/webrtc
  v
Node.js gateway
  | RustDesk TCP and optional WebRTC signaling
  v
RustDesk host / ID and relay servers
```

## Screenshots

[Quick start](#quick-start) · [Docker](#docker) · [File transfer](#file-transfer) · [Mobile controls](#mobile)

**Classic home (default)** — Enter a remote ID or pick a device from Recent or Favorites.

[![Classic home screen with an empty remote ID field and six recent device cards](docs/screenshots/home-classic-en.webp)](docs/screenshots/home-classic-en.webp)

Choose a layout under **Settings → General → Home screen style**. The Windows and MAC layouts also let you choose a wallpaper.

| Windows · Alpine sunrise | MAC · Sunlit dunes |
| --- | --- |
| [![Windows-style sign-in form over a mountain lake](docs/screenshots/home-windows-en.webp)](docs/screenshots/home-windows-en.webp) | [![Rounded MAC-style sign-in fields over sunlit dunes](docs/screenshots/home-macos-en.webp)](docs/screenshots/home-macos-en.webp) |

| Mobile devices | Displays | Shortcuts |
| --- | --- | --- |
| [![Mobile device menu with file transfer, copy ID and edit remark actions](docs/screenshots/mobile-devices-en.webp)](docs/screenshots/mobile-devices-en.webp) | [![Mobile controls for switching monitors, image quality and target frame rate](docs/screenshots/mobile-display-en.webp)](docs/screenshots/mobile-display-en.webp) | [![Shortcut picker and reorder controls above the dark virtual keyboard](docs/screenshots/mobile-shortcuts-en.webp)](docs/screenshots/mobile-shortcuts-en.webp) |
| Tap ⋯ to transfer files or edit a device remark. | Switch monitors or adjust quality and frame rate. | Add shortcuts, then hold and drag to reorder them. |

*Captured in Chrome with sample devices and a simulated remote desktop. Select an image to view it at full size.*

## Status

- The project can be installed, typechecked, built, and tested with Node.js 24 and Yarn 1.22.22.
- Automated tests cover protocol, gateway, WebRTC signaling, cursor, and browser-side logic.
- Real-device, Windows, macOS, Linux, Android, iOS, and public-TLS testing is not complete.
- Every compatibility-matrix entry remains `untested` until evidence is recorded.
- Browser-to-host WebRTC requires a compatible ID server and host. Gateway signaling requires `RUSTDESK_ENABLE_WEBRTC=true`. [Gateway media](#gateway-media) can be enabled independently.
- A local Docker Compose deployment is supported, but the project should not be published as a release yet.

See [CHANGELOG.md](CHANGELOG.md) for the release gate and known limits.

## Features

- Browser remote session with WebCodecs video decoding (VP8, VP9, H.264, H.265, AV1)
- Keyboard, pointer, touch, pinch, pan, and remote wheel input
- Mobile toolbar, gestures, and on-screen keyboard. The keyboard can open automatically when the client detects a blinking caret after you tap a remote field.
- Audio playback (Opus via WebCodecs + AudioWorklet) and privacy-mode controls when reported by the host. Enabling privacy requests the host to lock after disconnect, without changing remote speaker output. Ordinary sessions do not request automatic locking; the old standalone lock preference is no longer used. The lock depends on host permissions, version and OS state.
- Multiple monitors and remote resolution selection when supported
- Session diagnostics, RTT information, quality and frame rate controls. Advanced options stay hidden and retain saved preferences.
- Bidirectional plain-text clipboard synchronization
- Remote folder browsing, queued uploads and individual downloads on desktop and mobile browsers, with progress and cancellation
- Automatic reconnect with up to five attempts. Unexpected drops stay on the in-stage reconnect card (even before the first frame paints) with **Retry now** and **Cancel**. The countdown pauses while offline, hidden or, on desktop, unfocused. Two minutes of continuous connectivity reset the retry budget.
- During video stalls, reconnects, display switches, or resolution changes, new remote input is paused until a matching fresh frame paints while held keys and buttons can still release.
- If video stalls while the connection is still live, the client stays connected and requests a fresh picture. After 5 seconds, you can keep waiting or select **Retry now** in the banner at the top to reconnect.
- After 30 seconds out of focus, desktop sessions request 5 FPS. After 3 minutes they pause video and audio while maintaining the connection. Compatible hosts unsubscribe this session from screen capture. Returning to the window restores playback.
- After 15 minutes away, the desktop disconnects and stops retrying. A frozen page checks the deadline when execution resumes. Select **Reconnect** to sign in again. Unsaved passwords are requested again. Independent file transfers continue. An idle disconnect can trigger **Lock remote device after disconnecting** if enabled.
- Configurable screen wake lock during sessions (auto-releases after 15 minutes of inactivity)
- Installable PWA with refresh-based updates and Brotli/gzip precompressed static serving
- The installed phone PWA starts in fixed portrait on every launch, reload, and update. On supported devices, switch manually between **Landscape** and **Portrait** under **Settings → Display → This device** or in the remote toolbar’s **Screen** menu. Some Android browsers require fullscreen to lock orientation. If an older installation still rotates into landscape shortly after an update, a tap outside a form may trigger one fullscreen attempt to restore portrait. Regular browser tabs follow the system.
- Gateway token authentication, rate limiting, SSRF filtering, and WebSocket origin checks
- WebRTC transport (direct P2P and TURN relay) with fallback to the configured WSS relay or gateway

Two-factor authentication (2FA), in-session chat, and simultaneous multi-session tabs are still pending.

### File transfer

Choose **File transfer** from a device’s menu (⋯) in **Recent** or **Favorites**. On the Windows and macOS home screens, you can also use the folder button next to a recent device. During a remote session, use the folder button on the desktop toolbar, the desktop session menu, or **Actions** on a phone. The client requests a separate file session from the remote host.

Open the destination folder and choose **Upload file**. If you select several files, the client uploads them in order. If a name already exists, choose **Skip and continue** to upload the remaining files. To download a file, use the download button next to it, then choose **Save to device** once it is ready.

During a desktop session, use **−** to minimize the panel and control the desktop while the transfer continues. Use the same file transfer shortcut to check progress or reopen the panel. Closing the panel with **×** ends the file session.

If the host requires someone to accept the request, the panel shows when it is waiting for them. Transfers can continue through a remote desktop disconnect while the file connection is available. If a download is ready, the panel asks before closing or starting another transfer so you can save the file first.

With RustDesk 1.4.2 or later and valid file metadata, you can **Pause** and **Resume download** once data arrives. If the file connection drops, the client keeps your progress and tries to reconnect up to five times when online. You can still resume manually after the last attempt. If asked to authenticate again, choose **Resume download** to enter a device password for this file session or a token to sign back into the gateway. Cancelling the download, closing the panel or refreshing the page discards the checkpoint.

On resume, the client checks the remote device, account, path, file size and modification time, then compares up to 64 KiB immediately before the checkpoint. This partial check can miss changes that preserve the size and modification time. Choose **Download again** if verification fails, the host cannot resume or the requested byte offset exceeds the protocol’s 32-bit limit.

Browsers with writable origin-private storage and Web Locks stage downloads of 64 MiB or more on disk in batches. Choose **Save to device** after completion. Allow space for both the temporary file and the saved copy. Cancelling or discarding an unsaved download releases temporary files. After a tab exits unexpectedly, the next large download on the same origin attempts to remove abandoned files. Other browsers retain the Blob-based path and may hit storage limits on large files.

When a save picker is available, a copy in progress keeps its source until the copy finishes. With a browser download link, a requested file stays protected until the page exits and is cleaned up on a subsequent large download on the same origin. If storage access is denied during initialization, files up to 128 MiB can fall back to Blob storage. If the quota is exhausted, free up storage first.

Uploads require a RustDesk host with existing-file detection (1.1.10 or later). If the name already exists, choose another folder or rename the local file.

## Requirements

- Node.js 24 (`.nvmrc` and `.node-version`)
- Yarn Classic 1.22.22
- A browser with WebCodecs support for remote desktops. Standalone file transfers do not require video decoding.
- HTTPS for remote browser access; `http://localhost` is acceptable for local development
- A RustDesk host that grants the required mouse, keyboard, audio, privacy, and clipboard permissions

## Quick start

From the repository root:

```sh
yarn install --frozen-lockfile
yarn dev
```

Open `http://127.0.0.1:3000`. The development server provides the React page and gateway WebSockets.

Development works without a `.env` file or gateway token. The `.env.example` template enables production mode, which requires a real gateway token.

```sh
export RUSTDESK_GATEWAY_TOKEN="$(openssl rand -hex 32)"
yarn lint
yarn test
yarn build
NODE_ENV=production yarn start
```

`yarn lint` runs `yarn typecheck` followed by ESLint, including the React Hooks rules.
Use `yarn typecheck` for a TypeScript-only check.

For each release, update the version in `package.json`, run `yarn build` and deploy the entire `dist/client` directory from that build, including the generated `version.json` and `sw.js`. Run `yarn test:smoke` before publishing to check that the version, entry script and offline shell match.

The web client and installed PWA load the online page first when opened or refreshed. Offline assets download in the background without interrupting open sessions. **Settings → About** shows the current version and build time.

If the network or page fails, the client automatically tries the most recent usable offline copy. Offline startup requires a complete copy saved by the browser. Remote control and file transfers still require a network connection. The browser keeps up to two builds, preserving assets used by older windows. A new version can open online even when both caches are in use.

## Deploying dist on its own

After `yarn build`, copy the entire `dist/` directory to the target machine, including the hidden `.env.example` file. You can rename the directory. The build generates a production-only `package.json` and copies `yarn.lock`. Install the dependencies on the target with Node.js 24 and Yarn 1.22.22 so Yarn selects the native WebRTC module for that platform.

```sh
cd dist
yarn install --frozen-lockfile
cp .env.example .env  # First deployment only
```

Set `RUSTDESK_GATEWAY_TOKEN` in `.env`. You can generate a token with `openssl rand -hex 32`. Run `yarn start` in the same directory and open `http://127.0.0.1:3000` on the host. For upgrades, keep the server's `.env`, replace the build files, reinstall dependencies and restart. Leave the development machine's `node_modules` behind.

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `NODE_ENV` | `development` from source, `production` in the bundle | Production mode serves the built frontend |
| `HOST` | `127.0.0.1` | Gateway bind address; Render forces `0.0.0.0` |
| `PORT` | `3000` | HTTP and WebSocket listener port |
| `RUSTDESK_GATEWAY_TOKEN` | empty | Private token required for public gateways |
| `RUSTDESK_WS_CONCURRENCY` | `128` | Concurrent WebSocket connections per gateway instance |
| `RUSTDESK_WS_CONCURRENCY_PER_IP` | `4` | Concurrent WebSocket connections per source IP |
| `RUSTDESK_WS_PER_MINUTE_PER_IP` | `24` | WebSocket upgrades per minute per source IP |
| `RUSTDESK_HTTP_CONCURRENCY` | `32` | Concurrent login and ICE requests per gateway instance |
| `RUSTDESK_HTTP_CONCURRENCY_PER_IP` | `4` | Concurrent login and ICE requests per source IP |
| `RUSTDESK_HTTP_PER_MINUTE_PER_IP` | `24` | Combined login and ICE requests per minute per source IP |
| `RUSTDESK_SESSION_TTL_DAYS` | `30` | Maximum lifetime in days for "Stay signed in" sessions (`0–365`; `0` disables persistent sessions) |
| `RUSTDESK_SESSION_IDLE_DAYS` | `min(14, TTL)` | Idle expiration in days for persistent sessions (defaults to `min(14, TTL)`) |
| `RUSTDESK_SESSION_STORE_PATH` | empty | Optional path to persist hashed gateway sessions across restarts (`0600` permissions; refuses source/static/build trees and non-`.data/` repo paths in dev; Compose always uses `/app/data/sessions.json`) |
| `RUSTDESK_ASSET_HISTORY_DIR` | empty | Optional directory to retain one previous build's fingerprinted `/assets/*` files so unrefreshed tabs keep loading lazy chunks across deploys (Compose always uses `/app/data/assets-history`) |
| `RUSTDESK_ALLOWED_ORIGINS` | empty | Comma-separated origins for login, logout, WebRTC ICE and WebSocket upgrades |
| `RUSTDESK_REQUIRE_ORIGIN` | `false` | Require an Origin header for these POST requests and WebSocket upgrades |
| `RUSTDESK_TRUSTED_PROXIES` | empty | Comma-separated proxy IP addresses or CIDR ranges; empty trusts no forwarding headers |
| `RUSTDESK_CLIENT_IP_HEADER` | `x-forwarded-for` | Client address header: `x-forwarded-for` or explicitly trusted `cf-connecting-ip` |
| `RUSTDESK_ALLOW_PRIVATE_TARGETS` | `false` in production, `true` in development | Allow TCP connections to LAN and loopback targets |
| `RUSTDESK_ALLOWED_TARGET_PORTS` | empty | Comma-separated extra TCP ports for ID and relay servers in production |
| `RUSTDESK_DEFAULT_FORCE_RELAY` | `false` | Skip direct TCP and UDP attempts for gateway ID connections. Browser WebRTC and direct-IP connections remain independent. |
| `RUSTDESK_ENABLE_UDP_PUNCH` | `false` | Enable [native UDP punching](#native-udp-punching) for gateway desktop sessions by ID |
| `RUSTDESK_UDP_KCP_CONCURRENCY` | `8` | Maximum simultaneous UDP helpers per gateway process, 1–128 |
| `RUSTDESK_UDP_KCP_STARTS_PER_MINUTE` | `60` | Maximum launches per gateway process over a rolling 60 seconds, 1–4096 |
| `RUSTDESK_UDP_KCP_BIN` | Beside the gateway executable | Optional path to a platform-specific `rustdesk-udp-kcp` binary |
| `RUSTDESK_ENABLE_WEBRTC` | `false` | Set to `true` to enable the WebRTC signaling path |
| `RUSTDESK_GATEWAY_MEDIA_WEBRTC` | `false` | Allow WebRTC video and audio between the browser and the Node.js gateway |
| `RUSTDESK_GATEWAY_UDP_PORT_MIN` | empty | First UDP port for gateway media. Leave both ports empty for automatic allocation |
| `RUSTDESK_GATEWAY_UDP_PORT_MAX` | same as minimum | Last UDP port, inclusive. Equal values enable single-port UDP multiplexing |
| `RUSTDESK_GATEWAY_PUBLIC_IP` | empty | Additional public IPv4 or IPv6 address to advertise for matching host ICE candidates behind NAT |

In production, `RUSTDESK_GATEWAY_TOKEN` must be a real value rather than an empty or placeholder token. The gateway token and the RustDesk host password are separate credentials.

Configuration is parsed and validated once before the server starts listening. Boolean settings accept `true` or `false`, ports must be integers from 1 to 65535, and malformed origins or proxy ranges prevent startup with the setting name in the error. Changes require a restart; active connection policy does not change when environment values change in-process.

Give each gateway instance its own session file. If the existing file is unreadable, has an unsupported format or is a symbolic link at startup, the gateway leaves it untouched, logs a `session.store` error and keeps sessions in memory only. Correct the path or restore a valid file and restart the gateway to resume persistence. The gateway also refuses to overwrite external changes it detects while running.

Production permits TCP ports `21114–21119` for ID and relay servers. Peer connections accept the port entered by the user or the dynamic NAT port supplied by the ID server. Every connection uses the same target IP checks. For a LAN deployment, set `RUSTDESK_ALLOW_PRIVATE_TARGETS=true`. Link-local and known cloud metadata addresses are always blocked.

`/ws` and `/ws/webrtc` share the WebSocket quota. Login and ICE share a separate HTTP quota. Concurrency limits accept 1–4096 and per-IP limits accept 1–60000 admissions per 60-second window. Each group counts independently and returns 429 when its quota is exhausted. Repeated token failures trigger a temporary backoff across both groups for that source IP. IPv4-mapped IPv6 and equivalent IPv6 spellings share the same quota key.

When a session file is configured, the gateway loads it before listening, serializes asynchronous writes and combines pending updates. Login and reauthentication issue a new cookie only after a successful write. A failed login write returns 503 and preserves existing sessions and their connections. Logout immediately revokes the in-memory session and closes associated sockets. A failed revocation write returns 503 and keeps the cookie for a retry. Graceful shutdown waits for pending writes within the existing three-second deadline.

By default, the source is the TCP peer address. Behind a reverse proxy, configure only its actual IP addresses or CIDR ranges in `RUSTDESK_TRUSTED_PROXIES` (for example, `127.0.0.1,::1` for a proxy connecting over loopback). The gateway reads `X-Forwarded-For` only from a trusted peer, scans from right to left, skips trusted proxies, and selects the first untrusted address. Invalid inspected addresses or chains with no untrusted address fall back to the TCP peer. The proxy must append the observed client address or overwrite the header; never trust arbitrary client-supplied values. Invalid trust configuration prevents startup.

By default, the gateway checks the browser's `Origin` against the request scheme, hostname and port, normalizing hostname case and default ports. Development also permits loopback origins across ports on the same scheme. For HTTPS termination, the trusted ingress must preserve the public `Host` (including a non-default port) and overwrite `X-Forwarded-Proto` with a single `https` or `http` value. Untrusted peers cannot override the scheme, and ambiguous forwarded protocol chains are rejected. If the hosting platform does not provide a stable proxy trust boundary, explicitly set `RUSTDESK_ALLOWED_ORIGINS=https://your-public-host`.

An explicit allowlist replaces the default origin check. For SSH forwarding, keep your public origin in the list and add a localhost port rule once. You can then change the local port without reconfiguring the gateway.

```dotenv
RUSTDESK_ALLOWED_ORIGINS=https://desk.example,http://localhost:*
```

`http://localhost:*` trusts every HTTP page served on `localhost` on the browser's machine, including the default port. Use an exact port if other local services are untrusted. HTTPS needs a separate `https://localhost:*` entry. The rule excludes `127.0.0.1`, `[::1]` and subdomains. Only the literal hostname `localhost` supports `:*`.

On Render, when `RENDER=true` and no origin allowlist is configured, the gateway uses the platform's HTTPS `RENDER_EXTERNAL_URL` as the allowed origin. This value comes from [Render's documented deployment environment](https://render.com/docs/environment-variables), not request headers. Custom domains or additional browser origins require `RUSTDESK_ALLOWED_ORIGINS`; an explicit allowlist replaces this default.

For Cloudflare, the default `X-Forwarded-For` mode can follow the same trusted chain. To use `CF-Connecting-IP` instead, set `RUSTDESK_CLIENT_IP_HEADER=cf-connecting-ip` and trust only Cloudflare ingress or your own ingress that validates the Cloudflare source and overwrites/removes this header on every request. A generic proxy that merely passes the header through is insufficient. Missing or invalid `CF-Connecting-IP` falls back to the TCP peer, and untrusted peers cannot override their identity with either header.

For ID connections, the gateway normally gives direct TCP a 350 ms head start. A gateway advertising `supportsRelayPreference` can give the relay the head start instead when direct TCP consistently performs poorly. If the first attempt fails early, the other starts immediately. The first peer handshake to finish wins. The gateway closes the other connection and submits the password only once. Set `RUSTDESK_DEFAULT_FORCE_RELAY=true` to force relay for gateway ID connections. This setting leaves browser WebRTC available.

Deploy the browser client and gateway together. Allow POST requests with empty bodies to `/api/health` and `/api/auth/status` through the reverse proxy. The browser uses these requests to check gateway capabilities and login status without reading cached GET responses. Failed checks do not fall back to GET.

In production, preserve the `X-RustDesk-Client`, `X-RustDesk-Client-Version` and `X-RustDesk-Client-Time` health response headers. The service worker reads the build time from the online HTML to prevent stale CDN responses from replacing a newer cached build. Keep build-machine clocks accurate. For an intentional rollback, rebuild the previous source revision with a new timestamp.

If both the online page and the offline copy fail to load, select **Reload** to try again.

On static hosts and CDNs, bypass caches for entry HTML, `/version.json`, `/sw.js`, `/theme-bootstrap.js` and `*.webmanifest`. Preserve the `_rd_check`, `_rd_build` and `_rd_retry` query parameters. Purge stale copies of those paths on the first upgrade or when changing cache rules. Content-hashed files in `/assets/` can remain cached long term.

Docker and monitoring tools can still use `GET /api/health`, which returns the following response.

```json
{
  "ok": true,
  "service": "rustdesk-web-gateway",
  "authRequired": true,
  "webRtcEnabled": false,
  "supportsRelayPreference": true
}
```

## Docker

The compose deployment binds to `127.0.0.1:21120` by default.

```sh
export RUSTDESK_GATEWAY_TOKEN="$(openssl rand -hex 32)"
docker compose up -d --build
curl http://127.0.0.1:21120/api/health
```

The one-click script also binds to `127.0.0.1:21120` by default on first deployment.

```sh
RUSTDESK_GATEWAY_TOKEN="$(openssl rand -hex 32)" ./deploy.sh
./deploy.sh                         # Redeploy with the saved settings
./deploy.sh --bind 127.0.0.1 --port 28080
```

The script resolves `HOST_BIND`, `HOST_PORT`, `CONTAINER_NAME`, and `RUSTDESK_GATEWAY_TOKEN` individually, in order of precedence from command-line options, exported variables, `.env.docker`, `.env`, then defaults. The token has no default. If the port is busy, the script looks for an available one. It saves the four effective settings to `.env.docker` with mode `600` only after the health check passes. Git ignores both files. Keep them private.

Put other Compose settings such as WebRTC and trusted proxies in `.env`. The script reads them on every deployment and preserves additional settings in `.env.docker`, which take precedence over matching entries in `.env`.

**Check the bind address when upgrading.** A saved `0.0.0.0` still publishes HTTP on all interfaces. For local access or a reverse proxy on the host, run `./deploy.sh --bind 127.0.0.1` once to update the saved address. For LAN access, use `--bind` with the host's LAN IP.

### HTTPS on a public domain with Caddy or Nginx

**Restrict access during the alpha.** Use these examples for controlled testing. Both proxies passed local checks for HTTPS, login and WebSocket upgrades with a test certificate and a native Node gateway. Public certificate issuance, Docker bridge routing and real remote sessions still need verification in your environment.

**1. Configure the gateway.** The examples serve the root of a dedicated domain, `desk.example.com`, through a proxy on the gateway host. Substitute your domain and point its DNS records at the proxy. Route TCP ports 80 and 443 to the proxy and bind the gateway HTTP port to loopback only. Use a production build, a strong private gateway token and `RUSTDESK_ALLOW_PRIVATE_TARGETS=false`.

```dotenv
RUSTDESK_ALLOWED_ORIGINS=https://desk.example.com
RUSTDESK_REQUIRE_ORIGIN=true
# Only for a proxy connecting directly to native Node over 127.0.0.1
RUSTDESK_TRUSTED_PROXIES=127.0.0.1
```

With Compose the TCP peer may be the Docker bridge gateway. Run `docker inspect --format '{{range .NetworkSettings.Networks}}{{println .Gateway}}{{end}}' rustdesk-web-client` with your container name to list candidates. Verify which address the proxy actually uses and trust only that address. Avoid trusting an entire private network. Redeploy using the same method after editing `.env`. Include any nonstandard HTTPS port in the allowed origin.

**2. Choose one proxy.** Change the example upstream `127.0.0.1:21120` to your published port. Native Node defaults to `127.0.0.1:3000`.

- **Caddy** — Add the site block from [Caddyfile.public.example](Caddyfile.public.example) to your Caddyfile. Run `caddy validate --config /etc/caddy/Caddyfile` before reloading the service. Check the [automatic HTTPS requirements](https://caddyserver.com/docs/automatic-https) for DNS and ports.
- **Nginx** — Provision a valid certificate and renewal first. Edit the domain, certificate paths and upstream in [nginx.public.conf.example](nginx.public.conf.example). Include the entire file inside `http {}`, for example as `/etc/nginx/conf.d/rustdesk.conf`. Run `nginx -t && nginx -s reload`. Keep the [WebSocket upgrade headers](https://nginx.org/en/docs/http/websocket.html).

Preserve the public `Host`, browser `Origin`, cookies and response headers. Overwrite `X-Forwarded-Proto` with a single `https` value. Avoid caching `/api/*` or adding a second CSP. When the gateway recognizes HTTPS it sets `Secure` on session cookies and omits plain `ws:` from CSP `connect-src`. Use `wss://` for direct connections. After verifying HTTPS and certificate renewal, optionally uncomment the HSTS line on the HTTPS site for an initial 300-second trial.

**3. Verify from an authorized client.**

```sh
site=https://desk.example.com
curl -fsS -D - -o /dev/null "$site/"
curl -fsS -i -X POST -H "Origin: $site" "$site/api/health"
curl -fsS -i -X POST -H "Origin: $site" "$site/api/auth/status"
```

- Expect `200` for all three requests. Check for a CSP on the page and `X-RustDesk-Client` plus `authRequired: true` on the health response. If only GET works, check the origin, port and handling of empty POST requests. A missing `Secure` cookie flag points to proxy trust or protocol forwarding. An origin allowlist alone cannot establish HTTPS.
- In the browser network panel, check the login cookie for `Secure`, `HttpOnly` and `SameSite=Strict`. Look for `101` on `/ws` during a gateway connection and on `/ws/webrtc` when using gateway signaling for WebRTC. For `502/504`, request the upstream's `/api/health` from the proxy's environment and check the port and network.
- [Gateway media](#gateway-media) uses separate UDP mappings outside the HTTP proxy. For [direct WSS](#direct-wss), route `/ws/id` and `/ws/relay` separately to hbbs and hbbr.

### LAN HTTPS (Caddy)

Browsers hide WebCodecs (`VideoDecoder`) and clipboard APIs on plain `http://192.168.x.x` LAN addresses. To let other devices on the same LAN access a local gateway over HTTPS without modifying code, use the provided [Caddyfile.lan.example](Caddyfile.lan.example):

1. Configure `.env` so the gateway trusts the local reverse proxy and allows private LAN targets (keep `HOST=127.0.0.1`):

```env
RUSTDESK_TRUSTED_PROXIES=127.0.0.1,::1
RUSTDESK_ALLOW_PRIVATE_TARGETS=true
```

2. Start Caddy on the gateway host (replace `192.168.1.10` with the host's LAN IP; for Docker Compose on port `21120`, also pass `GATEWAY_UPSTREAM=127.0.0.1:21120`):

```sh
LAN_HOST=192.168.1.10 caddy run --config Caddyfile.lan.example
```

3. Open `https://192.168.1.10:3443` from another LAN device (accept the self-signed certificate warning once, or trust Caddy's local `root.crt`), turn on **Settings → Network → Direct IP**, and ensure the target RustDesk host allows Direct IP access on TCP `21118`.

## Connection and session input limits

- Device IDs contain 1–64 ASCII letters, digits, underscores or hyphens and start with a letter or digit. Spaces can separate groups of digits in numeric IDs. To connect by device name or alias, select a matching search result.
- Direct, ID and relay server addresses accept hostnames, IPv4 and IPv6 up to 512 characters. Ports use 1–5 decimal digits in the range 1–65535. Use brackets for IPv6 with a port, as in `[::1]:21118`. Pasted URLs contribute only the host and port. WSS proxy addresses allow paths and up to 2048 characters, excluding credentials, queries and fragments.
- Device passwords, gateway tokens and new screen lock passwords accept up to 1024 characters. Device passwords preserve surrounding spaces and can be left empty for remote approval. Gateway tokens must contain a non-space character and no control characters. New screen lock passwords must be at least 8 characters and include a non-space character. Existing screen lock passwords still work.
- Device aliases accept up to 64 characters, including Unicode and emoji. Leave the field blank to remove an alias. Lengths are measured in UTF-16 code units, so some emoji count more than once. Home screen searches and pending connection edits stay in memory. The client saves the desktop target after a successful login.

The gateway independently validates HTTP requests, WebSocket messages and WebRTC signaling. The login and ICE configuration endpoints accept a JSON object with only an optional `token`. The browser removes grouping spaces from numeric device IDs and sends the direct IP host and port separately.

Addresses support LAN aliases such as `office_pc` and spaces around the port separator, as in `office_pc : 21118`. Older browser tabs can submit ID and relay server addresses as full URLs or `host:port/path`. After validation, the gateway uses only the host and port for the connection. WSS proxy addresses retain their paths.

- Initial frame rates range from 10 to 60 FPS. Adaptive pacing and idle mode can lower the rate to 5 FPS. Custom quality accepts even percentages from 20% to 200%.
- Each paste and clipboard message is limited to 256 KiB of UTF-8 text. The browser splits long keyboard input into messages of at most 64 Unicode code points. When the host disables keyboard and mouse control, the client and gateway stop forwarding keyboard, mouse and text input and discard pending pointer moves.
- File commands require a separate file transfer session. Paths must follow the remote platform's naming rules and cannot contain `.` or `..` components. File searches run locally and accept up to 512 characters. Uploads keep at most four 128 KiB blocks in flight. Progress tracks acknowledged bytes. Completion still requires confirmation from the host.

For each TCP dial, the gateway tries up to 16 permitted addresses, alternating IPv4 and IPv6 when available, with up to four simultaneous attempts. When a server public key is configured, the gateway remembers the ID server's handshake behavior by host and port for up to 10 minutes. After a successful key exchange, subsequent connections during this period and relay requests for that session also require a successful exchange. If a domain points to several hbbs instances, configure them consistently. Servers that omit key exchange remain supported.

## Native UDP punching

The gateway can establish an IPv4 RustDesk UDP/KCP stream to the host, avoiding hbbr on a successful punch. The browser still uses WebSocket or WebRTC to the gateway. Browser-to-host WebRTC, direct WSS, forced relay, IP connections and file transfers retain their existing transports.

**Configure a trusted server public key first.** Verify the contents of `id_ed25519.pub` through a trusted channel and enter the public key in the web client's server settings. Keep the private key `id_ed25519` on hbbs. Without a public key the gateway skips UDP. Before logging in over UDP the gateway checks the server signature, device ID, host signature and negotiated encryption. Other transports retain their existing authentication policies.

1. Build [hbbs-webrtc](https://github.com/suijiafeng/hbbs-webrtc) with `patches/udp-punch.patch` and set `ENABLE_UDP_PUNCH=Y` on hbbs. Keep your existing WebRTC settings. Route TCP and UDP on the ID server port (default 21116) to the same process.
2. For this repository's Compose deployment, set `RUSTDESK_ENABLE_UDP_PUNCH=true` and rebuild and recreate the gateway. Compose uses the flag at build time and at runtime. For standalone Docker, build with `--build-arg WITH_UDP_KCP=true` and enable the runtime flag too.
3. For standalone dist deployments, run `yarn build` first. Build the helper for the target OS and CPU using Rust, a C compiler and libclang. Install it as shown below or set `RUSTDESK_UDP_KCP_BIN` to its path. Restart the gateway with `RUSTDESK_ENABLE_UDP_PUNCH=true`.

```sh
cargo build --locked --release --manifest-path native/udp-kcp/Cargo.toml --bin rustdesk-udp-kcp
install -m 755 native/udp-kcp/target/release/rustdesk-udp-kcp dist/
```

Start a desktop session by ID against a compatible host (tested against the RustDesk 1.5.5 transport). Check the gateway-to-host hop for IPv4 UDP/KCP in connection details. Each attempt uses a separate helper process and the existing RustDesk authentication and encryption handshake. The preferred path gets a 350 ms head start. An early failure starts the backup immediately. Only the winning handshake submits a login. A rejected login is final. A dropped live session uses the existing reconnect logic.

The gateway and host need bidirectional UDP. The gateway's TCP and UDP connections to hbbs must use the same source IPv4, and the host must be able to reach that mapping. When hbbs shares a Docker network with the gateway it may see only a container address. The gateway WebRTC public IP and port settings apply only to WebRTC. TCP and relay remain available if the helper is absent, hbbs is incompatible or UDP fails. Disable the runtime flag and restart to stop new UDP attempts.

Probes, active sessions and helpers still shutting down count toward the UDP limit. When either quota is full, new sessions use the original routes and current sessions continue. A helper that has not exited after one second is terminated forcibly. Unix helpers are limited to 64 file descriptors with core files disabled. Linux helpers also have a 256 MiB virtual address space limit. Lower inherited limits remain in effect. These limits apply only to UDP helpers.

To run local integration tests with a simulated host, substitute your patched hbbs executable below.

```sh
cargo test --locked --all-targets --manifest-path native/udp-kcp/Cargo.toml
cargo build --locked --manifest-path native/udp-kcp/Cargo.toml --bins --example fixture-peer
RUSTDESK_TEST_HBBS=/path/to/hbbs RUSTDESK_TEST_UDP_KCP_BIN="$PWD/native/udp-kcp/target/debug/rustdesk-udp-kcp" \
  node --import tsx --test server/udpPunch.test.ts server/routing-race.test.ts tests/udp-hbbs.integration.mjs
```

## WebRTC

**Settings → Network → WebRTC mode** applies to remote desktop and file transfer sessions started with a device ID.

- **Automatic** (default) tries WebRTC first for numeric IDs with 6 to 16 digits. The browser can connect directly or use a TURN relay provided by the gateway. Other IDs skip WebRTC.
- **WebRTC direct only** requires a numeric ID with 6 to 16 digits. The browser excludes TURN candidates and checks the selected ICE pair before login. If it cannot confirm a direct path, it stops without trying another route. Signaling still uses the gateway or direct WSS.
- **TURN only** requires a numeric ID with 6 to 16 digits. The browser requests TURN settings and credentials from the same-origin gateway via `POST /api/webrtc/ice`, even with direct WSS signaling. Sign in if the gateway requires authentication. Missing settings or failed negotiation stop the connection without switching routes. Once connected, select the latency in the toolbar to check for **TURN relay · WebRTC** in the connection details.
- **Off** skips WebRTC and uses the gateway or WSS relay as shown below.

**Force relay** temporarily sets WebRTC mode to **Off**. Turning off **Force relay** restores the previous mode. Direct IP connections always use the gateway.

| Device ID configuration | WebRTC signaling | WebRTC skipped or recoverable transport failure in Automatic mode |
|---|---|---|
| Direct WSS unconfigured | Gateway `/ws/webrtc` when enabled | Gateway `/ws`. Forced relay skips direct TCP. |
| Direct WSS configured | Reverse proxy `/ws/id` | The browser requests a relay via `/ws/id`, then connects to `/ws/relay`. |

After ICE configuration, all WebRTC modes allow 12 seconds total for the peer to answer, ICE to negotiate and the data channel to open. Automatic mode falls back if this deadline expires or a recoverable transport failure occurs. The device then has a separate 5 seconds to provide its signed identity once the data channel opens. WebRTC verifies server and device signatures and the DTLS fingerprint. If identity verification or login fails, the client stops without retrying on another route.

Connection details show the selected WebRTC ICE path, for example `IPv6 · UDP · P2P`. Browsers that hide candidate addresses may omit the IP family. “Likely LAN” indicates host candidates with matching private address prefixes. Gateway sessions show separate browser and outbound gateway hops. No IP addresses appear in this view.

In Automatic mode, four consecutive probe intervals with substantial WebRTC video transit backlog and low WebSocket RTT can trigger a return to the gateway WebSocket. The control session stays open while video waits for a fresh keyframe. This fallback happens at most once per session.

An active foreground desktop sends one probe per second. Automatic mode evaluates latency, jitter and timeouts over the last eight settled probes. If the connection consistently performs poorly, a later connection to the same device, automatic reconnect or new file transfer can favor TURN, the gateway or the configured WSS relay. Gateway probes cover only the first hop, so the client also considers delay reported by the host. Probe timeouts are an estimate of interruptions at the application level.

A sustained pre-decode video backlog of at least 120 ms in five of the last eight probe intervals also lowers the route score. After a poor direct session, Automatic mode can give the other IP family a 160 ms head start on the next dial if recent measurements favor it or it passed ICE checks and has no recent quality record. If the preferred route connects, deferred candidates remain in reserve until a disconnect. The browser still selects the ICE pair.

Measurements expire after 60 seconds in the current tab and clear on a change of desktop target or network. The client does not open extra desktop sessions to collect measurements or disconnect a live session to change routes.

If WebRTC fails and the gateway or WSS relay login succeeds, Automatic mode remembers the fallback in the current tab for that device and server configuration. Manual connections, automatic reconnects and file transfers skip WebRTC for the next 60 seconds, even if you switch devices and come back. Reconnecting does not extend this period. The next connection after it expires tries WebRTC again. Each session still authenticates independently.

WebRTC direct only and TURN only ignore the cache. A successful WebRTC login clears the matching fallback entry. Reloading the page, changing networks, locking the page or resetting the screen lock password clears all entries.

Gateway and browser WSS relays request the selected frame rate at login. When frames arrive on time and the queue is stable, missed probes, RTT jitter and window drags leave quality unchanged. The client reduces bitrate first when RTT rises with a growing queue or frames consistently arrive late. Persistent severe backlog triggers a faster cut. The client estimates the send rate from frame sizes and timestamps and uses it to corroborate congestion only when video delay also grows.

On mobile, the client compares consecutive video timestamps with arrival intervals. If frames keep falling further behind while the transport queue and decoder are healthy, the client temporarily requests fewer frames based on the observed arrival rate. This works even at minimum quality and leaves the remote display resolution unchanged.

When only the decoder falls behind, the client also reduces frame rate and preserves quality. It gradually restores the selected limits once delivery and decoding stabilize.

Tap the latency value in the toolbar to open **Connection details**. The panel shows the route, video resolution and codec. The charts show bitrate, frame rates, decoding and network conditions over the last 24 seconds.

### Direct WSS

In **Settings → Network → Server settings**, enter the ID server and its public key (if any). Enter a reverse proxy URL such as `https://rd.example.com` in **Direct WSS server** and save. Forward `/ws/id` to the hbbs WebSocket port (21118 by default) and `/ws/relay` to the hbbr WebSocket port (21119 by default). For long-running large file transfers over `/ws/relay`, raise the reverse proxy's WebSocket read/send timeouts (for example, `proxy_read_timeout` and `proxy_send_timeout` in Nginx).

You can leave **Relay server** blank. If you set it manually, use the hostname or IP address configured with `hbbs -r` and make sure `/ws/relay` forwards to the same hbbr instance. Mixing a hostname and its IP address triggers a relay mismatch even if they point to the same server. When comparing relay addresses, the client defaults an omitted port to the ID server port plus one. For example, with `id.example.com:21126`, the client treats `relay.example.com` and `relay.example.com:21127` as equivalent.

Each ID server and public key pair has its own WSS address. Servers without WSS use the gateway policy. Direct WSS never falls back to the gateway. To use the gateway, clear the server’s direct WSS address and save.

During import, the client associates the old global WSS address with the ID server and public key saved alongside it. If the old settings have no ID server, the address stays unassigned. Older passwords for that server did not identify the route, so you need to enter them again. A new WSS address also requires fresh credentials. In Automatic mode, if the gateway requires a token and none is available, direct WSS uses the default STUN server without prompting for a gateway token.

Direct WSS can operate without a Node.js gateway. WSS protects traffic between the browser and reverse proxy. RustDesk end-to-end encryption depends on the host handshake and may be unavailable without a matching public key. The session menu shows the negotiated encryption state.

### Gateway media

In Automatic mode a desktop session over `/ws` can move video and audio to WebRTC after login. Keyboard, mouse, heartbeats and signaling stay on WebSocket. The gateway keeps its existing connection to the host. This works independently of browser-to-host signaling and requires no changes to hbbs or the host. File transfers, forced relay and sessions that skip WebRTC do not attempt this upgrade.

For a single UDP port, add these settings to the gateway environment.

```dotenv
RUSTDESK_GATEWAY_MEDIA_WEBRTC=true
RUSTDESK_GATEWAY_UDP_PORT_MIN=34780
RUSTDESK_GATEWAY_UDP_PORT_MAX=34780
```

In Docker Compose, uncomment `- "34780:34780/udp"` under `ports`. Allow the same UDP port through the firewall. Behind NAT, forward it without changing the port number and set `RUSTDESK_GATEWAY_PUBLIC_IP` to the public address. For a range, publish and forward the full range. Keep the usual WebSocket proxy for `/ws`. Both endpoints reuse `RUSTDESK_WEBRTC_ICE_SERVERS` and the TURN settings.

Restart the gateway (`docker compose up -d --build` for Compose), reconnect and open connection details. The header shows the gateway’s route to the host and the video protocol between the browser and gateway. For example, **Gateway relay · WebRTC** means the gateway reaches the host through a relay and sends video to the browser over WebRTC. If negotiation fails or a video channel closes, media uses WebSocket without another login. Check the client logs for negotiation, ICE and channel warnings and the gateway logs for `gateway_webrtc.*` errors.

### Gateway signaling

If WebRTC is disabled on the gateway or the check fails, select **Check again** below **WebRTC mode** in **Connection options**.

1. Set `RUSTDESK_ENABLE_WEBRTC=true` on the Node.js gateway.
2. Restart the gateway and refresh the page.
3. Configure a compatible RustDesk ID server and hbbs patch where required.
4. Enable the corresponding WebRTC setting on supported hosts.
5. Set the same ID server and public key in **Settings → Network → Server settings**.
6. Ensure UDP connectivity and host firewall rules allow WebRTC (or configure STUN/TURN via `RUSTDESK_WEBRTC_ICE_SERVERS` and `RUSTDESK_WEBRTC_TURN_SECRET`).

Official open-source hbbs/hbbr builds do not by themselves imply support for this signaling protocol. The hbbs patches, image build, and deployment instructions are maintained in the separate [suijiafeng/hbbs-webrtc](https://github.com/suijiafeng/hbbs-webrtc) repository. This web client does not build or patch hbbs.

## Clipboard and local data

- This browser remembers the clipboard sync setting you choose in Settings or the remote toolbar. It also applies to future connections, including other devices. Each host must allow clipboard sync. Only plain UTF-8 text up to 256 KiB per message is supported.
- Remote text can only be written locally when the browser grants clipboard permission.
- Clipboard synchronization does not run as a system-wide background service.
- The gateway checks your token at `POST /api/auth/login` and issues an `HttpOnly; SameSite=Strict` session cookie (`Secure` over HTTPS). The client does not save newly entered tokens. Checking **Stay signed in** sets `Max-Age` to keep the session across browser restarts; when `RUSTDESK_SESSION_STORE_PATH` is configured (enforced outside source/static/build directories, and outside the repo root except `.data/` in dev; always mounted at `/app/data/sessions.json` in Compose via the `rustdesk-web-data` volume), hashed sessions survive gateway restarts and are automatically invalidated if `RUSTDESK_GATEWAY_TOKEN` changes. Sign out in **Settings → Network** to revoke the session.

### Screen lock password

All three home styles use the same screen lock password and encrypted data. If you already encrypted your data in an earlier version, keep using your existing password.

Choose a home screen style under **Settings → General → System style**. Windows and MAC share the same desktop wallpaper. Classic hides the wallpaper and keeps your selection for the next time you switch back.

- **Classic** opens the home screen directly. If you set a screen lock password, the password field appears first.
- **Windows** and **macOS** start with a clock screen saver. Click the screen, swipe up or press `Enter`, `Space` or `Shift + Alt + Delete` to dismiss it. If you set a screen lock password, you still need to enter it to unlock the page.

#### Managing your password and data

- Go to **Settings → General → Screen lock password** to set or change your password, choose **Lock now** or set an idle timeout. The timer runs while browsing folders and pauses during active transfers. When another tab updates encrypted data, this tab locks. Existing desktops and transfers stay connected in the background until you unlock the page.
- Select **Remember password** to save a device password after a successful connection. The client prompts you to set a screen lock password if needed. You can cancel and still connect without saving the password.
- Without a screen lock password, connection details and device history stay on the current page. Once you set a password, the client encrypts server addresses, public keys, WSS profiles, peer IDs, IPs, ports, history, favorites, aliases and saved device passwords in `rd_web_vault_v1`. It derives an AES-256-GCM key using PBKDF2-SHA256 with 600,000 iterations and keeps it in memory. Connecting to a device only decrypts its own password. Theme, language and display preferences are stored separately.
- You cannot recover a forgotten screen lock password. To reset it, select **Forgot password?** on the lock screen and confirm. **Resetting disconnects remote sessions and file transfers across tabs for this site, cancels reconnects and permanently deletes encrypted server settings, device history, favorites, aliases and device passwords saved in this browser.**

### Importing data from a previous version

1. Open the same site in the original browser profile. Choose **Later** on the home screen to keep the previous records in place, including any plaintext fields. Use the original tab for passwords stored only in that tab’s session.
2. In **Settings → General**, choose **Set screen lock password and import**. If you already have a screen lock password, choose **Import previous data**. Current settings, aliases and passwords take priority for duplicates. Favorites are combined. Passwords without a known server or route are never automatically used for a new connection.
3. The client reads back and verifies the encrypted data before removing the imported copies. If the old encryption key is unavailable, the client can import settings and devices while keeping all old passwords for a retry. If saved preferences are damaged, new interface preferences are saved separately. If decryption fails or storage is full, the originals remain available. Keep the browser’s site data until you finish importing.
4. Choose **Settings → Network → Sign in with saved token**. For saved tokens, **Stay signed in** starts unchecked. If available, select it before signing in to keep the session across browser restarts. The client automatically removes the old token after confirming the new session.
5. To permanently remove old records you no longer need, choose **Settings → General → Delete previous data** and confirm. This keeps your current encrypted data and interface preferences. To remove only the old token, choose **Settings → Network → Delete saved token** and confirm. Active sessions stay connected.

Each original tab holds its own session passwords. The client keeps the shared encryption key in IndexedDB so you can import those passwords from each tab separately.

Same-origin scripts can access browser storage. Client-side encryption is not a substitute for securing the web origin, browser profile, and hosting environment.

## Mobile

The mobile toolbar can switch between touch and mouse modes, show an on-screen keyboard, and adjust screen settings.

- In touch mode, tap a target to click it, drag with one finger to move an item, and long-press with one finger to right-click. In mouse mode, slide one finger to move the pointer, tap to click at the pointer, and tap with two fingers to right-click.
- Tap twice to double-click. In mouse mode, hold the second tap and move to drag an item.
- When the remote desktop is not zoomed in, slide two fingers vertically to scroll. Touch mode targets the initial midpoint between your fingers (or your last touch point / desktop center if started in the letterbox margin). Mouse mode targets the pointer.
- With **Automatically open keyboard** enabled, tap a remote field once. The client looks for a blinking caret near the tap or along the same line for up to two seconds. If the caret does not blink or goes undetected, tap **Keyboard**.
- If the browser does not bring up the system keyboard automatically, the virtual keyboard appears temporarily. Tap **Switch to system keyboard** to try again.
- Tap **Keyboard** and choose **System** or **Virtual**. The session remembers your manual choice. Finish or cancel any word in progress in the system input method before tapping another field, switching keyboards, or hiding the keyboard.
- Tap the button at the left of the function row to add arrow keys and common shortcuts. Hold Backspace or an arrow key to repeat. Double-tap Shift on the virtual keyboard to lock uppercase letters. Tap Shift again to turn it off.
- Opening the keyboard hides the virtual mouse and releases held mouse buttons. Closing the keyboard restores the mouse if it was visible.
- The virtual mouse starts hidden in mouse mode. Toggle **Virtual mouse** under **Actions** in the toolbar. Expanding the toolbar hides the panel and releases held buttons. Collapsing it restores the panel.
- Swipe on the desktop to move the pointer. Drag the U-shaped handle or an empty part of the palm rest to reposition only the panel. Its position is saved on release. A black-and-white ring marks the click point when the remote cursor is transparent or mostly offscreen.
- Tap **Left** or **Right** to click at the pointer. Press **Left** and start sliding right away to drag files or select text. You can slide beyond the button. Lift to finish. You can also hold **Left** and swipe on the desktop with another finger.
- For longer drags, hold **Left** still for half a second until **Locked** appears, then lift and swipe across the desktop as many times as needed. You can also tap the lock icon to lock immediately. Tap the left button or the lock icon to release.
- Swipe vertically on the wheel to scroll or tap it to middle-click.
- Tap the gear at the bottom right to hide the panel or adjust opacity and button size. Tap **OK** to save changes. **Reset** affects only the mouse panel.
- In General settings, adjust mouse mode sensitivity (25%–300%), enable pointer acceleration, or disable touch click feedback. A brief colored ring indicates a locally detected click.
- Pinch to zoom and slide two fingers together to pan a zoomed view. A three-finger vertical swipe scrolls remote content in either mode, including while zoomed in.
- Choose **Screen** → **Fit to screen** to recenter the entire desktop. Tapping outside the **Screen** or **Actions** menu only dismisses the menu.
- **View only** disables remote restart. If clipboard sync is enabled, the phone still receives remote clipboard updates and pauses uploads until you resume control.
- Swipe left on the collapsed toolbar’s left arrow to expand it. Swipe right on the expanded toolbar’s right arrow to collapse it. Both arrows also respond to a tap.

Your phone’s operating system may capture multi-finger gestures before the browser receives them.

## Project structure

| Path | Responsibility |
| --- | --- |
| `src/` | React UI, input, gestures, WebCodecs, WebRTC browser client, and local settings |
| `server.ts` | HTTP, health, static frontend, WebSocket upgrade, and server startup |
| `server/` | RustDesk protocol, sessions, media, input, and signaling forwarding |
| `shared/` | Protocol and WebRTC message definitions shared across layers |
| `docs/` | Screenshots |
| `Dockerfile` | Node.js build and runtime image |
| `docker-compose.yml` | Local container deployment |
| `deploy.sh` | One-click Docker deployment |

## Validation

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

Open **Settings → Logs** to view the latest 300 browser warnings and errors or export them as JSON. Entries include the time, build, operation and available error codes, stages and HTTP status. IndexedDB retains entries across reloads. If storage is unavailable, the current page keeps a temporary history. Exports contain diagnostic fields only.

The gateway writes HTTP, WebSocket, signaling and session errors to stderr. With Compose, use `docker compose logs --since 1h rustdesk-web` and match timestamps and error codes against the browser log. The default Compose configuration rotates three 10 MB log files.

Each gateway process writes a `gateway.metrics` JSON summary to stdout every minute and once more on graceful shutdown. It includes no IP addresses, device IDs, credentials or message contents.

- `active` counts connecting, desktop, file and signaling sessions at the time of the report. Other connection counts reset each interval. `closedBeforeLive` includes failed and canceled attempts.
- `avgConnectMs` and `avgFirstFrameMs` measure time from starting the host connection until the session goes live and until the gateway hands the first video frame to the transport, respectively. They exclude browser decoding and display time and are `null` without samples.
- `droppedFrames`, `peakVideoQueueBytes` and `mediaFallbacks` track gateway frame drops, the largest sampled video queue and switches from WebRTC media to WebSocket. `rejected` counts HTTP and WebSocket admission refusals by reason.
- `cpuMs` measures process CPU time during `intervalMs`. `rssBytes` and `heapUsedBytes` measure current memory usage. `eventLoopDelayP99Ms` is the 99th percentile of event loop delay sampled at 20 ms resolution.

## License

Copyright 2026 suijiafeng. Licensed under GNU AGPL-3.0-only. See [LICENSE](LICENSE), [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md), [SECURITY.md](SECURITY.md), [CONTRIBUTING.md](CONTRIBUTING.md), and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
