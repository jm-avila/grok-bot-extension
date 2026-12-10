# Changelog

## 0.2.0

Renamed **Ed Bridge** to **Grok Bot Extension** (repo `jm-avila/grok-bot-extension`). Existing installs keep working: the `ed-chrome` CLI, `~/.ed-chrome`, `ED_CHROME_HOME`, `ED_JSON`, the native host name `com.ed.chrome_bridge` and the extension ID (from your `key.pem`) are unchanged. After updating, re-run `install.sh` and click **reload** on the extension card.

### Safety

- The agent can only read or act on tabs it opened with `open`. Other tabs need `--force` / `ED_FORCE=1`.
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
- `host.log` rotates at 1 MB.

### CLI

- `open --id` prints only the tab id. `type --clear`. `eval -` and `type ... -` read stdin. `press` chords (`Control+a`, `Shift+Tab`) and correct key codes for punctuation.
- `status` shows the browser, the protocol versions (and warns when the extension wasn't reloaded), and exits 3 when paused. `tabs` marks agent tabs with `A`.
- `grok-bridge` alias; `GROK_BRIDGE_HOME` / `GROK_BRIDGE_JSON` / `GROK_BRIDGE_FORCE` are accepted alongside the `ED_*` names. `ED_JSON=0` no longer means JSON.

### Project

- Tests (`node --test test/`, no dependencies), CI on Linux and macOS with Node 18/20/22, shellcheck and a private-key check.
- Minimum Chrome version is now 120.

## 0.1.0

First release as Ed Bridge.
