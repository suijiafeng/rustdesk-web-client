# Connections and transport

[Project overview](../README.md) · [中文](networking.zh-CN.md)

[WebRTC](#webrtc) · [Direct WSS](#direct-wss) · [Gateway media](#gateway-media) · [Gateway signaling](#gateway-signaling) · [UDP punching](#native-udp-punching) · [Input limits](#connection-and-session-input-limits)

## Default gateway route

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

For ID connections, the gateway normally gives direct TCP a 350 ms head start. A gateway advertising `supportsRelayPreference` can give the relay the head start instead when direct TCP consistently performs poorly. If the first attempt fails early, the other starts immediately. The first peer handshake to finish wins. The gateway closes the other connection and submits the password only once. Set `RUSTDESK_DEFAULT_FORCE_RELAY=true` to force relay for gateway ID connections. This setting leaves browser WebRTC available.

See [gateway environment variables](deployment.md#environment-variables) for defaults and port settings.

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

If WebRTC fails and the gateway or WSS relay login succeeds, Automatic mode remembers the fallback in the current tab for that device and server configuration. Manual connections, automatic reconnects and file transfers normally skip WebRTC for the next 60 seconds, even if you switch devices and come back. Reconnecting does not extend this period. The next connection after it expires tries WebRTC again. Each session still authenticates independently.

If the same device drops twice in a row within 60 seconds after successful logins on the same route, the next desktop retry can favor another available route. For example, the gateway can favor a relay after repeated direct disconnects. After repeated relay disconnects, Automatic mode can try WebRTC again before the cache expires. This uses an existing retry and respects forced routes. Manual connections and file transfers ignore this one-time preference.

WebRTC direct only and TURN only ignore the cache. A successful WebRTC login clears the matching fallback entry. Reloading the page, changing networks, locking the page or resetting the screen lock password clears all entries.

Gateway and browser WSS relays request the selected frame rate at login. When frames arrive on time and the queue is stable, missed probes, RTT jitter and window drags leave quality unchanged. The client reduces bitrate first when RTT rises with a growing queue or frames consistently arrive late. Persistent severe backlog triggers a faster cut. The client estimates the send rate from frame sizes and timestamps and uses it to corroborate congestion only when video delay also grows.

On mobile, the client compares consecutive video timestamps with arrival intervals. If frames keep falling further behind while the transport queue and decoder are healthy, the client temporarily requests fewer frames based on the observed arrival rate. This works even at minimum quality and leaves the remote display resolution unchanged.

When only the decoder falls behind, the client also reduces frame rate and preserves quality. It gradually restores the selected limits once delivery and decoding stabilize.

Open **Session → Connection details** or select the latency in the toolbar to see the route, video resolution and codec. The charts show bitrate, frame rates, decoding and network conditions over the last 24 seconds.

**Login**, **First frame** and **Video ready** each show elapsed time from the start of the current connection attempt. Reconnecting resets all three. The first frame can be a preview. Video is ready when the picture is fresh and transport congestion has cleared. Control still depends on host permissions and view-only mode.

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
