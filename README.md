# RustDesk Web Client

[中文](README.zh-CN.md) · [Screenshots](#screenshots) · [Quick start](#quick-start) · [First connection](#first-connection) · [Docker](#docker) · [Troubleshooting](#troubleshooting) · [Docs](#documentation) · [Changelog](CHANGELOG.md)

Control a computer running [RustDesk](https://github.com/rustdesk/rustdesk) and transfer files from a desktop or mobile browser. The client uses WebCodecs for video and connects through a Node.js gateway by default.

> **Unofficial alpha.** This project is independent of the RustDesk team. Real-device testing is incomplete. Keep it in a controlled environment and avoid public exposure.

## Features

- **Remote desktop** — Switch monitors and resolutions, adjust image quality and target frame rate, and check latency and connection paths.
- **Mobile controls** — Switch between touch and mouse modes, type with your phone’s keyboard or add shortcuts to the virtual keyboard.
- **File transfer** — Browse folders and queue uploads without opening a desktop session. Pause and resume downloads on compatible hosts.
- **Device management** — Find recent devices and favorites, add notes, use ID autocomplete and save device passwords in encrypted storage.
- **Personalization** — Choose the Classic, Windows or MAC home screen, change the wallpaper and theme, or install the client as a PWA.

Two-factor authentication (2FA), in-session chat and simultaneous session tabs are still pending. See [testing status](docs/development.md#status) for platform coverage.

## Screenshots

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

## Quick start

The remote computer needs to run RustDesk and grant the permissions you want to use. Once the web client is deployed, you can control that computer from a browser.

To run from source, install Node.js 24 and Yarn Classic 1.22.22, then run these commands from the repository root.

```sh
yarn install --frozen-lockfile
yarn dev
```

The development server starts the frontend and Node.js gateway together. Open [http://127.0.0.1:3000](http://127.0.0.1:3000) and use the [health endpoint](http://127.0.0.1:3000/api/health) to check the gateway.

- Local development works without a gateway token or `.env` file. The [example configuration](.env.example) enables production mode, which requires a token.
- Remote desktop requires WebCodecs. Supported codecs include VP8, VP9, H.264, H.265 and AV1, depending on the browser and host.
- Use HTTPS when connecting from a phone or another computer. Browsers may disable video decoding over HTTP on a LAN address. Standalone file transfers do not require video decoding.

## First connection

1. Open RustDesk on the remote computer, make sure it is online and note its device ID.
2. If the web client prompts you to sign in to the gateway, enter the token from your administrator.
3. Follow the setup prompt or open **Settings → Network → Server settings**. Match the remote computer’s ID server address and public key (if configured).
4. Enter the device ID on the home screen and connect. On later visits, pick a device from autocomplete, **Recent** or **Favorites**.
5. Enter the device password. If the host allows manual approval, you can leave it blank and ask someone at the remote computer to accept.
6. When the desktop appears, move the pointer or tap the screen. If you can only watch, check keyboard and mouse permissions on the host.

**Direct IP** — Allow direct IP access on the host, enable **Direct IP** in **Settings → Network**, then select it on the home screen and enter the address and port (TCP `21118` by default). The gateway must be able to reach the host. For LAN devices, check the [private address setting](#common-settings).

## Using a session

- Open **Screen** to switch monitors, adjust quality or change the target frame rate. Choose **Fit to screen** to recenter the entire desktop.
- Open **Session → Connection details** or select the latency in the toolbar to see the route and elapsed times for login, first frame and video readiness. Gateway sessions show the browser-to-gateway and gateway-to-host paths separately.
- On the keyboard, choose **Toolbar keys → Custom shortcut** to add a combination such as `Ctrl+Shift+Esc`. Press the saved shortcut in the function row to send it to the host.
- Remote audio and clipboard synchronization require host permission. The clipboard supports plain text up to 256 KiB per item.
- Privacy mode asks the host to lock its screen on disconnect. This depends on the host version, permissions and operating system state.

### Mobile

| Action | Touch mode | Mouse mode |
| --- | --- | --- |
| Click | Tap the target | Slide one finger to move the pointer, then tap |
| Right-click | Press and hold with one finger | Tap with two fingers |
| Drag | Drag the target with one finger | Tap twice, hold the second tap and drag |

Swipe vertically with two fingers to scroll when zoomed out. Pinch to zoom. Tap **Keyboard** to switch keyboards, or hold and drag a shortcut to reorder it.

The installed phone PWA starts in portrait. On supported devices, use **Screen** to switch orientation. See [mobile controls](docs/usage.md#mobile) for more gestures.

### File transfer

Choose **⋯ → File transfer** next to a recent device or favorite. During a session, use the folder button on the desktop toolbar or **Transfer** on a phone.

1. Wait for the host to authorize a separate file session, then open the destination folder.
2. Choose **Upload file** to queue multiple files. If a name already exists, skip that file to continue the queue.
3. Select the download button next to a file, then choose **Save to device** when it is ready.
4. During a desktop session, use `−` to minimize the panel and keep transferring. Closing it with `×` ends the file session.

Uploads require existing-file detection on the host (RustDesk 1.1.10 or later). You can pause and resume downloads with RustDesk 1.4.2 or later and valid file metadata.

**Download checkpoints last only for the current page.** Cancelling, closing the panel or refreshing discards progress. See [file transfer](docs/usage.md#file-transfer) for large file storage requirements.

### Disconnects and background activity

- Choose **Refresh screen** to request a new picture without disconnecting.
- If video stalls, the client first requests a fresh picture on the current connection. After five seconds you can choose **Retry now**.
- The client retries unexpected disconnects up to five times. The countdown pauses when offline, when the page is hidden or when the desktop window loses focus.
- After 30 seconds out of focus on desktop, the client requests 5 FPS. It pauses video and audio after three minutes and releases the desktop session after 15 minutes. Independent file transfers can continue.

## Passwords and local data

| Credential | Purpose | Storage and recovery |
| --- | --- | --- |
| Gateway token | Sign in to the web gateway | The browser uses a session cookie. The client does not save the token you enter. |
| Device password | Sign in to a RustDesk device | With **Remember password** and a screen lock password, the client encrypts and saves it after a successful login. |
| Screen lock password | Unlock local data in this browser | Set it in **Settings → General → Screen lock password**. It cannot be recovered. |

Without a screen lock password, device records and connection details last only for the current page. Once you set one, the browser stores encrypted server settings, devices, favorites, notes and remembered passwords.

**Resetting the screen lock password permanently deletes encrypted local data** and disconnects desktop and file sessions in all tabs for this site in the same browser. Before upgrading, see [importing older data](docs/usage.md#importing-data-from-a-previous-version).

## Connection options

```text
Browser ── /ws ──► Node.js gateway ── Direct TCP ──► Host
                          └── RustDesk relay ──► Host
```

| Scenario | Suggested setup |
| --- | --- |
| Existing RustDesk server | Connect by device ID through the default gateway. It can try both direct TCP and relay connections. |
| Network requires a relay | Enable **Force relay** to temporarily turn off WebRTC. |
| Browser can reach a self-hosted WSS proxy | Configure [direct WSS](docs/networking.md#direct-wss) to use `/ws/id` and `/ws/relay`. |
| ID server and host both support WebRTC | Use **Automatic** to allow a direct browser connection or a TURN relay. |

### WebRTC

**Settings → Network → WebRTC mode** applies to desktop and file sessions started by device ID. The default **Automatic** mode normally tries WebRTC first for numeric IDs with 6 to 16 digits.

- For gateway signaling, set `RUSTDESK_ENABLE_WEBRTC=true` and forward `/ws/webrtc` through your reverse proxy.
- In Automatic mode, recoverable transport failures before login fall back to the gateway or the configured WSS relay. Once you configure direct WSS, the client never falls back to the Node.js gateway.
- **WebRTC direct only** and **TURN only** require the selected route to work. Identity verification or login failures stop the connection.

Gateway media is an independent option that changes only the audio and video path between the browser and gateway. See [connection examples](docs/networking.md).

## Docker

The host needs Docker with Compose. For the first deployment, run `openssl rand -hex 32` and set `RUSTDESK_GATEWAY_TOKEN` to the generated value in `.env` at the repository root. Keep `.env` out of version control.

```sh
docker compose up -d --build
curl http://127.0.0.1:21120/api/health
```

Open [http://127.0.0.1:21120](http://127.0.0.1:21120) and sign in with that token. By default, Compose binds only to the host’s loopback address and forwards traffic to port `3000` in the container.

- After updating the code, run `docker compose up -d --build` again. Reuse the token to avoid invalidating existing gateway sessions.
- `docker compose down` stops the service and retains the data volume. See the [Docker guide](docs/deployment.md#docker) for scripted deployments and custom ports.

### Common settings

| Variable | Compose default | Purpose |
| --- | --- | --- |
| `RUSTDESK_GATEWAY_TOKEN` | Required | Gateway sign-in token for production |
| `HOST_BIND` / `HOST_PORT` | `127.0.0.1` / `21120` | Host address and port |
| `RUSTDESK_ALLOW_PRIVATE_TARGETS` | `false` | Allow private addresses only as needed in trusted LAN deployments |
| `RUSTDESK_ALLOWED_ORIGINS` | Empty | Comma-separated list of allowed web origins |
| `RUSTDESK_ENABLE_WEBRTC` | `false` | Allow the gateway to exchange WebRTC signaling between browser and host |
| `RUSTDESK_GATEWAY_MEDIA_WEBRTC` | `false` | Allow WebRTC media between browser and gateway |

For remote access, use an HTTPS reverse proxy that supports WebSocket upgrades. See the [LAN Caddy example](Caddyfile.lan.example) and [reverse proxy guide](docs/deployment.md#reverse-proxies).

### Build from source

[Install dependencies](#quick-start) and set the production token before building. During development, run `yarn lint` for static checks and `yarn test` for tests.

```sh
yarn build
NODE_ENV=production yarn start
```

You can also copy the complete `dist/` directory to the target machine and install production dependencies there. Keep the server’s own `.env` file. See [standalone deployment](docs/deployment.md#deploying-dist-on-its-own).

## Troubleshooting

| Symptom | What to check first |
| --- | --- |
| The page loads but video cannot decode | Check WebCodecs support and use HTTPS or a local loopback address. |
| Device not found | Confirm the host is online and both sides use the same ID server and public key. |
| Gateway sign-in fails | Check the deployment token. Sign in again after changing it. |
| Health check passes but connections fail | Verify WebSocket upgrades through the proxy and reachability from the gateway to the target. |
| WebRTC cannot connect | Switch to **Automatic** or turn WebRTC off to check the basic connection, then review signaling and TURN settings. |

Open **Settings → About → Diagnostics and logs** to view the last 300 warnings and errors or export JSON. With Docker, run `docker compose logs --since 1h rustdesk-web` to compare [gateway logs](docs/development.md#troubleshooting-logs) for the same period.

## Documentation

- [Using the client](docs/usage.md) · [File transfer](docs/usage.md#file-transfer) · [Mobile controls](docs/usage.md#mobile) · [Screen lock](docs/usage.md#screen-lock-password)
- [Deployment](docs/deployment.md) · [Environment variables](docs/deployment.md#environment-variables) · [Standalone dist](docs/deployment.md#deploying-dist-on-its-own)
- [Connections](docs/networking.md) · [WebRTC](docs/networking.md#webrtc) · [Direct WSS](docs/networking.md#direct-wss) · [UDP punching](docs/networking.md#native-udp-punching)
- [Development](docs/development.md) · [Validation](docs/development.md#validation) · [Troubleshooting](docs/development.md#troubleshooting-logs)

## License

Copyright 2026 suijiafeng. [GNU AGPL-3.0-only](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Code of conduct](CODE_OF_CONDUCT.md)
