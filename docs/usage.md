# Using the web client

[Project overview](../README.md) · [中文](usage.zh-CN.md)

[Sessions](#features) · [File transfer](#file-transfer) · [Mobile](#mobile) · [Clipboard and local data](#clipboard-and-local-data) · [Screen lock](#screen-lock-password) · [Import](#importing-data-from-a-previous-version)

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
- After 15 minutes away, the desktop disconnects and stops retrying. A frozen page checks the deadline when execution resumes. Select **Reconnect** to sign in again. Unsaved passwords are requested again. Independent file transfers continue. If privacy mode is on, the host may lock when the idle session disconnects.
- Configurable screen wake lock during sessions (auto-releases after 15 minutes of inactivity)
- Installable PWA with refresh-based updates and Brotli/gzip precompressed static serving
- The installed phone PWA starts in fixed portrait on every launch, reload, and update. On supported devices, switch manually between **Landscape** and **Portrait** under **Settings → Display → This device** or in the remote toolbar’s **Screen** menu. Some Android browsers require fullscreen to lock orientation. If an older installation still rotates into landscape shortly after an update, a tap outside a form may trigger one fullscreen attempt to restore portrait. Regular browser tabs follow the system.
- Gateway token authentication, rate limiting, SSRF filtering, and WebSocket origin checks
- WebRTC transport (direct P2P and TURN relay) with fallback to the configured WSS relay or gateway

Two-factor authentication (2FA), in-session chat, and simultaneous multi-session tabs are still pending.

### Session controls and shortcuts

Open **Session** for connection details and privacy settings. The buttons at the bottom ask for confirmation before locking the host or disconnecting. Use **Screen** to refresh the picture, switch monitors or resolutions, and adjust quality and frame rate. In narrow desktop windows, keyboard, audio and clipboard controls move to the top of **Session**.

1. Open the keyboard and select **Toolbar keys** at the left of the function row, then **Custom shortcut**.
2. Choose modifiers and a key, such as `Ctrl+Shift+Esc` or `F12`. With the virtual keyboard open, you can also press a combination on a physical keyboard. Choose `Tab` and `Esc` on screen because they navigate the editor. You can also select keys the browser or operating system intercepts.
3. Check the preview and choose **Add**. This browser saves the shortcut. Close the settings and press the shortcut in the function row to send it. On Windows, `Ctrl+Alt+Del` requires confirmation.

Presets such as copy and paste use `Ctrl` or `Command` to match the host. Custom shortcuts keep the modifiers you chose. To remove a shortcut, select it again on desktop or tap its `×` on mobile. On mobile, hold and drag a selected key to reorder it.

## File transfer

Choose **File transfer** from a device’s menu (⋯) in **Recent** or **Favorites**. On the Windows and macOS home screens, you can also use the folder button next to a recent device. During a remote session, use the folder button on the desktop toolbar, the desktop session menu, or **Transfer** on a phone. The client requests a separate file session from the remote host.

Open the destination folder and choose **Upload file**. If you select several files, the client uploads them in order. If a name already exists, choose **Skip and continue** to upload the remaining files. To download a file, use the download button next to it, then choose **Save to device** once it is ready.

During a desktop session, use **−** to minimize the panel and control the desktop while the transfer continues. Use the same file transfer shortcut to check progress or reopen the panel. Closing the panel with **×** ends the file session.

If the host requires someone to accept the request, the panel shows when it is waiting for them. Transfers can continue through a remote desktop disconnect while the file connection is available. If a download is ready, the panel asks before closing or starting another transfer so you can save the file first.

With RustDesk 1.4.2 or later and valid file metadata, you can **Pause** and **Resume download** once data arrives. If the file connection drops, the client keeps your progress and tries to reconnect up to five times when online. You can still resume manually after the last attempt. If asked to authenticate again, choose **Resume download** to enter a device password for this file session or a token to sign back into the gateway. Cancelling the download, closing the panel or refreshing the page discards the checkpoint.

On resume, the client checks the remote device, account, path, file size and modification time, then compares up to 64 KiB immediately before the checkpoint. This partial check can miss changes that preserve the size and modification time. Choose **Download again** if verification fails, the host cannot resume or the requested byte offset exceeds the protocol’s 32-bit limit.

Browsers with writable origin-private storage and Web Locks stage downloads of 64 MiB or more on disk in batches. Choose **Save to device** after completion. Allow space for both the temporary file and the saved copy. Cancelling or discarding an unsaved download releases temporary files. After a tab exits unexpectedly, the next large download on the same origin attempts to remove abandoned files. Other browsers retain the Blob-based path and may hit storage limits on large files.

When a save picker is available, a copy in progress keeps its source until the copy finishes. With a browser download link, a requested file stays protected until the page exits and is cleaned up on a subsequent large download on the same origin. If storage access is denied during initialization, files up to 128 MiB can fall back to Blob storage. If the quota is exhausted, free up storage first.

Uploads require a RustDesk host with existing-file detection (1.1.10 or later). If the name already exists, choose another folder or rename the local file.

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
- The virtual mouse starts hidden in mouse mode. Toggle **Virtual mouse** under **Session** in the toolbar. Expanding the toolbar hides the panel and releases held buttons. Collapsing it restores the panel.
- Swipe on the desktop to move the pointer. Drag the U-shaped handle or an empty part of the palm rest to reposition only the panel. Its position is saved on release. A black-and-white ring marks the click point when the remote cursor is transparent or mostly offscreen.
- Tap **Left** or **Right** to click at the pointer. Press **Left** and start sliding right away to drag files or select text. You can slide beyond the button. Lift to finish. You can also hold **Left** and swipe on the desktop with another finger.
- For longer drags, hold **Left** still for half a second until **Locked** appears, then lift and swipe across the desktop as many times as needed. You can also tap the lock icon to lock immediately. Tap the left button or the lock icon to release.
- Swipe vertically on the wheel to scroll or tap it to middle-click.
- Tap the gear at the bottom right to hide the panel or adjust opacity and button size. Tap **OK** to save changes. **Reset** affects only the mouse panel.
- In General settings, adjust mouse mode sensitivity (25%–300%), enable pointer acceleration, or disable touch click feedback. A brief colored ring indicates a locally detected click.
- Pinch to zoom and slide two fingers together to pan a zoomed view. A three-finger vertical swipe scrolls remote content in either mode, including while zoomed in.
- Choose **Screen** → **Fit to screen** to recenter the entire desktop. Tapping outside the **Screen** or **Session** menu only dismisses the menu.
- **View only** disables remote restart. If clipboard sync is enabled, the phone still receives remote clipboard updates and pauses uploads until you resume control.
- Swipe left on the collapsed toolbar’s left arrow to expand it. Swipe right on the expanded toolbar’s right arrow to collapse it. Both arrows also respond to a tap.

Your phone’s operating system may capture multi-finger gestures before the browser receives them.

## Clipboard and local data

- This browser remembers the clipboard sync setting you choose in Settings or the remote toolbar. It also applies to future connections, including other devices. Each host must allow clipboard sync. Only plain UTF-8 text up to 256 KiB per message is supported.
- Remote text can only be written locally when the browser grants clipboard permission.
- Clipboard synchronization does not run as a system-wide background service.
- The gateway checks your token at `POST /api/auth/login` and issues an `HttpOnly; SameSite=Strict` session cookie (`Secure` over HTTPS). The client does not save newly entered tokens. Checking **Stay signed in** sets `Max-Age` to keep the session across browser restarts; when `RUSTDESK_SESSION_STORE_PATH` is configured (enforced outside source/static/build directories, and outside the repo root except `.data/` in dev; always mounted at `/app/data/sessions.json` in Compose via the `rustdesk-web-data` volume), hashed sessions survive gateway restarts and are automatically invalidated if `RUSTDESK_GATEWAY_TOKEN` changes. Sign out in **Settings → Network** to revoke the session.

### Screen lock password

All three home styles use the same screen lock password and encrypted data. If you already encrypted your data in an earlier version, keep using your existing password.

Choose a home screen style under **Settings → General → Home screen style**. Windows and MAC share the same desktop wallpaper. Classic hides the wallpaper and keeps your selection for the next time you switch back.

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
