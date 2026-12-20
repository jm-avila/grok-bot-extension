# Changelog

## Unreleased

Firefox support: the same extension, CLI and native host now work in Firefox 140+.

- New `tools/build-firefox.mjs` builds the Firefox add-on from `extension/` (same `background.js` and icons) with a manifest derived from `extension/manifest.json`: MV3 with `background.scripts`, add-on ID `grok-bot-extension@grok-chrome.local`, no `debugger` permission. `npm run build:firefox` also writes an `.xpi`.
- `install.sh --firefox` (or `--firefox-extension-dir DIR`, `--firefox-nm-dir DIR`) builds the add-on folder and registers the native host with Firefox (`allowed_extensions`). Once enabled it stays enabled on re-runs. `uninstall.sh` removes both.
- background.js picks its engine at startup: `cdp` (chrome.debugger) where the debugger API exists, `dom` otherwise: synthetic click and key events with the usual default actions, `execCommand('insertText')`, eval in the page's MAIN world, `tabs.captureTab`. Chrome behaviour is unchanged.
- `status` shows the engine, and warns when the browser withholds access to websites; the toolbar button then asks for it.
- The host logs the Firefox add-on ID as the caller. Overlay animations that can't run no longer leave elements behind.

## 0.4.1

- New icon and on-page cursor: **Stealth Dart**, a white-and-slate pointer with a cyan core, on the same dark rounded tile. The extension icons (16, 32, 48, 128 px) and the README image use it, and so do the on-page cursor and the badge in the "Grok Bot" status pill. The dart's nose tip sits exactly on the click point.

## 0.4.0

See at a glance which tabs the agent is driving, and what it's doing in them.

- **"Grok Bot" tab group.** Every tab the agent opens goes into a cyan "Grok Bot" tab group in its window (created on first use, found again by title after a restart). Agent tabs you drag out are put back when the agent next acts on them; tabs you move into your own group or pin stay as they are, and your own tabs are never grouped. Each window gets its own group. Browsers without tab groups skip this, and grouping never fails or holds up a command. New permission: `tabGroups`.
- **On-page overlay.** A white lightning-bolt cursor glides to each target before `click` and `type` (the click waits until it arrives, then measures the target again in case the page moved), with a click ripple and a short highlight around the element. A new target mid-glide is picked up from where the cursor is. Background tabs skip the glide and the wait. A thin glowing frame and a "Grok Bot" badge with the current action mark the driven tab. It sits in a closed shadow root outside `<body>` with `pointer-events: none`, so it never takes clicks and never appears in `text`, `snapshot` or `screenshot`. It fades out after 45 s idle or when you pause, removes itself if the extension is stopped or reloaded, honors reduced motion, and `GROK_CHROME_NO_OVERLAY=1` turns it off.
- New request argument `overlay: false` (protocol unchanged).

## 0.3.1

- New extension icon (black rounded square with a white lightning-bolt cursor) in extension/icons/, used for the extension and the toolbar button, and shown at the top of the README.

## 0.3.0

One name everywhere: the CLI is `grok-chrome`, the default folder `~/.grok-chrome`, the variables `GROK_CHROME_HOME` / `GROK_CHROME_JSON` / `GROK_CHROME_FORCE`, and the native host `com.grok.chrome_bridge`. After updating, re-run `install.sh` and follow what it prints (reload the extension, or load it again if its folder moved).

- Renamed from the pre-release name (Ed Bridge / ed-chrome); install.sh migrates old installs automatically.
- install.sh moves a previous install folder to the new one (same `key.pem`, so the same extension ID), removes the old host registration from every browser, replaces old command links, and refuses to merge when both folders exist. It checks that the extension ID is unchanged and aborts before changing anything if it would change.
- Fixed: install.sh refused an earlier hand-built install folder without an install marker ("not empty and not an install").
- A previously installed extension folder (with or without its marker) is updated in place when it carries your key.
- uninstall.sh also removes registrations and links left by earlier versions.
- New `install.sh --migrate-from DIR` for a previous install in a non-default folder.

## 0.2.0

### Safety

- The agent can only read or act on tabs it opened with `open`. Other tabs need `--force`.
- Cancel on the debugging bar now pauses the bridge until you click the toolbar button. Previously the next command silently re-attached. The toolbar button also pauses and resumes. Badge: `ON`, `OFF`, `!`, `IDLE`.
- install.sh refuses `/`, `$HOME`, shallow paths, the repo itself and non-empty foreign directories; it only chmods directories it created, never writes the key into the repo's `extension/manifest.json`, and won't overwrite an unrelated file in `--link`.
- uninstall.sh requires an install marker and deletes only files the installer created (`--purge` can no longer `rm -rf` an arbitrary directory). It stops hosts from that install.
- `snapshot` no longer exposes card numbers, one-time codes or typed input values.
- Screenshots are written with mode 600; the host enforces a 700 home directory.
- The host refuses commands (except `status`) from an extension older than protocol 2, so a 0.1 extension left loaded from a custom folder can't bypass the new checks. Reload it after updating.

### Reliability

- The CLI fails fast when the host closes the connection without replying (was a 120 s hang).
- Requests over 1 MB are refused instead of making Chrome kill the host. Oversized client lines and corrupt frames are handled.
- The host validates commands against an allowlist and can't be used to forge log lines; it exits on unexpected errors so Chrome starts a clean one.
- A second browser or profile no longer steals the socket; it stands by (`IDLE`) and takes over when the first one goes away. A host that loses the socket path to another host stands by and never deletes the other host's socket on exit.
- Concurrent commands on one tab no longer race the debugger attach. Orphaned debugger sessions are detached after a service-worker restart.
- `open`/`goto` no longer wait 30 s for loads that already finished, ignore the previous page's events, report `timedOut`, and fail if the tab is closed.
- One time budget per command, page-script timeouts, and the host cancels a command the extension is still running after a timeout.
- Exponential reconnect backoff (3 s → 60 s) when the native host is missing.
- The host log rotates at 1 MB.

### CLI

- `open --id` prints only the tab id. `type --clear`. `eval -` and `type ... -` read stdin. `press` chords (`Control+a`, `Shift+Tab`) and correct key codes for punctuation.
- `status` shows the browser, the protocol versions (and warns when the extension wasn't reloaded), and exits 3 when paused. `tabs` marks agent tabs with `A`.
- The JSON output switch is off for `0`, `false`, `no` and `off`.

### Project

- Tests (`node --test test/`, no dependencies), CI on Linux and macOS with Node 18/20/22, shellcheck and a private-key check.
- Minimum Chrome version is now 120.

## 0.1.0

First release.
