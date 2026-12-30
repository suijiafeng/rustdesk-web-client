# Deploying the web client and gateway

[Project overview](../README.md) · [中文](deployment.zh-CN.md)

[Docker](#docker) · [Build from source](#build-from-source) · [Standalone dist](#deploying-dist-on-its-own) · [Environment variables](#environment-variables) · [Reverse proxies](#reverse-proxies) · [Health checks](#health-checks-and-caching)

> **Alpha** — Keep deployments in a controlled environment. Production requires a private `RUSTDESK_GATEWAY_TOKEN`. Use HTTPS for remote browser access.

Run commands from the repository root unless indicated otherwise. Docker builds the app inside the container. Node.js and Yarn on the host are only needed for a native installation.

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

- **Caddy** — Add the site block from [Caddyfile.public.example](../Caddyfile.public.example) to your Caddyfile. Run `caddy validate --config /etc/caddy/Caddyfile` before reloading the service. Check the [automatic HTTPS requirements](https://caddyserver.com/docs/automatic-https) for DNS and ports.
- **Nginx** — Provision a valid certificate and renewal first. Edit the domain, certificate paths and upstream in [nginx.public.conf.example](../nginx.public.conf.example). Include the entire file inside `http {}`, for example as `/etc/nginx/conf.d/rustdesk.conf`. Run `nginx -t && nginx -s reload`. Keep the [WebSocket upgrade headers](https://nginx.org/en/docs/http/websocket.html).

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
- [Gateway media](networking.md#gateway-media) uses separate UDP mappings outside the HTTP proxy. For [direct WSS](networking.md#direct-wss), route `/ws/id` and `/ws/relay` separately to hbbs and hbbr.

### LAN HTTPS (Caddy)

Browsers hide WebCodecs (`VideoDecoder`) and clipboard APIs on plain `http://192.168.x.x` LAN addresses. To let other devices on the same LAN access a local gateway over HTTPS without modifying code, use the provided [Caddyfile.lan.example](../Caddyfile.lan.example):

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

## Build from source

Install the [development dependencies](../README.md#quick-start) first.

Development works without a `.env` file or gateway token. The `.env.example` template enables production mode, which requires a real gateway token.

```sh
export RUSTDESK_GATEWAY_TOKEN="$(openssl rand -hex 32)"
yarn lint
yarn test
yarn build
NODE_ENV=production yarn start
```

## Updates and offline startup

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
| `RUSTDESK_ENABLE_UDP_PUNCH` | `false` | Enable [native UDP punching](networking.md#native-udp-punching) for gateway desktop sessions by ID |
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

## Reverse proxies

By default, the source is the TCP peer address. Behind a reverse proxy, configure only its actual IP addresses or CIDR ranges in `RUSTDESK_TRUSTED_PROXIES` (for example, `127.0.0.1,::1` for a proxy connecting over loopback). The gateway reads `X-Forwarded-For` only from a trusted peer, scans from right to left, skips trusted proxies, and selects the first untrusted address. Invalid inspected addresses or chains with no untrusted address fall back to the TCP peer. The proxy must append the observed client address or overwrite the header; never trust arbitrary client-supplied values. Invalid trust configuration prevents startup.

By default, the gateway checks the browser's `Origin` against the request scheme, hostname and port, normalizing hostname case and default ports. Development also permits loopback origins across ports on the same scheme. For HTTPS termination, the trusted ingress must preserve the public `Host` (including a non-default port) and overwrite `X-Forwarded-Proto` with a single `https` or `http` value. Untrusted peers cannot override the scheme, and ambiguous forwarded protocol chains are rejected. If the hosting platform does not provide a stable proxy trust boundary, explicitly set `RUSTDESK_ALLOWED_ORIGINS=https://your-public-host`.

An explicit allowlist replaces the default origin check. For SSH forwarding, keep your public origin in the list and add a localhost port rule once. You can then change the local port without reconfiguring the gateway.

```dotenv
RUSTDESK_ALLOWED_ORIGINS=https://desk.example,http://localhost:*
```

`http://localhost:*` trusts every HTTP page served on `localhost` on the browser's machine, including the default port. Use an exact port if other local services are untrusted. HTTPS needs a separate `https://localhost:*` entry. The rule excludes `127.0.0.1`, `[::1]` and subdomains. Only the literal hostname `localhost` supports `:*`.

On Render, when `RENDER=true` and no origin allowlist is configured, the gateway uses the platform's HTTPS `RENDER_EXTERNAL_URL` as the allowed origin. This value comes from [Render's documented deployment environment](https://render.com/docs/environment-variables), not request headers. Custom domains or additional browser origins require `RUSTDESK_ALLOWED_ORIGINS`; an explicit allowlist replaces this default.

For Cloudflare, the default `X-Forwarded-For` mode can follow the same trusted chain. To use `CF-Connecting-IP` instead, set `RUSTDESK_CLIENT_IP_HEADER=cf-connecting-ip` and trust only Cloudflare ingress or your own ingress that validates the Cloudflare source and overwrites/removes this header on every request. A generic proxy that merely passes the header through is insufficient. Missing or invalid `CF-Connecting-IP` falls back to the TCP peer, and untrusted peers cannot override their identity with either header.

## Health checks and caching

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
