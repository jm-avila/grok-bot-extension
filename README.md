# Grok Bot Extension

<p align="center"><img src="docs/icon.png" alt="Grok Bot Extension icon" width="128"></p>

[![ci](https://github.com/jm-avila/grok-bot-extension/actions/workflows/ci.yml/badge.svg)](https://github.com/jm-avila/grok-bot-extension/actions/workflows/ci.yml)

Let an AI agent drive **your everyday Chrome** (or **Firefox**), the profile where you're already signed in, from the command line.

## Quickstart

~~~bash
git clone https://github.com/jm-avila/grok-bot-extension.git ~/grok-bot-extension
~/grok-bot-extension/install.sh --link ~/.local/bin   # prints EXTENSION_DIR and EXTENSION_ID
# Chrome: chrome://extensions → Developer mode → Load unpacked → choose EXTENSION_DIR
# Firefox: add --firefox above, then see "Firefox" below
grok-chrome status
grok-chrome open https://example.com
~~~

Requirements: macOS or Linux, Chrome 120+ (Brave, Edge, Chromium, Vivaldi, Chrome Beta/Dev/Canary also work) or Firefox 140+ ([with some differences](#firefox)), Node.js 18+. No build step, no npm dependencies, nothing listens on the network.

## How it works

~~~
 agent shell                                   your Chrome
┌──────────────┐  JSON line  ┌──────────────┐  stdio, 4-byte length + JSON  ┌─────────────────────┐
│ grok-chrome  │ ──────────► │ native host  │ ────────────────────────────► │ extension (MV3 SW)  │
│ (cli.mjs)    │ ◄────────── │ (host.mjs)   │ ◄──────────────────────────── │ chrome.debugger,    │
└──────────────┘ Unix socket └──────────────┘  started by Chrome, only for  │ tabs, scripting     │──► tabs the
   ~/.grok-chrome/bridge.sock (600, dir 700)   this extension's ID           └─────────────────────┘    agent opened
~~~

1. When the extension starts, it calls `chrome.runtime.connectNative("com.grok.chrome_bridge")`. Chrome launches the native host. The host manifest allows only your extension ID.
2. The host opens a Unix socket at `~/.grok-chrome/bridge.sock`: directory mode 700, socket mode 600. If another browser or profile already serves that socket, the host stands by instead of stealing it.
3. The CLI sends one JSON line per command. The host checks it against an allowlist and forwards it to the extension.
4. The extension runs the command. It attaches the debugger only while needed and detaches after 60 s idle.

## Safety model

Read this before you install it.

- **Anything running as your user can use the socket.** Other users on the machine can't (mode 600 in a 700 directory), but any process running as you can: other agents, dev tools, a malicious `postinstall` script. Only install it on a machine you trust.
- **The agent only touches tabs it opened.** `goto`, `close`, `activate`, `text`, `snapshot`, `click`, `type`, `press`, `eval` and `screenshot` work only on tabs created with `grok-chrome open`. The extension enforces this, so a local process can't bypass it through the host. To act on one of your own tabs, the agent must pass `--force` (or `GROK_CHROME_FORCE=1`), and it should do that only when you asked. `status`, `tabs` and `open` always work.
- **You can pause it at any time.** Click **Cancel** on Chrome's yellow "Grok Bot Extension started debugging this browser" bar, or click the extension's toolbar button. Either one pauses the bridge: it detaches, and every command except `status` fails with "paused by the user" until you click the toolbar button again. The pause survives service-worker restarts.
- **The badge shows the state:** `ON` (ready), `OFF` (paused by you), `!` (native host missing; hover for the error), `IDLE` (another browser or profile is serving the socket).
- The extension has `debugger` and `<all_urls>` permissions, and `eval` runs arbitrary JavaScript in pages. That is the point, and it is also the risk.
- `snapshot` blanks password, credit-card and one-time-code fields and never uses typed input values as element names.
- Screenshots are written with mode 600. Each command is logged as one line (command, tab id, no page content) in `~/.grok-chrome/host.log`, rotated at 1 MB.
- `key.pem` only signs the extension, to keep its ID stable. Keep it private; `.gitignore` covers `*.pem`.
- **To turn it off**, pause it from the toolbar, or toggle it off in `chrome://extensions` (the socket goes away). To remove it, see [Uninstall](#uninstall).

See [SECURITY.md](SECURITY.md) for the threat model and how to report a problem.

## Install

~~~bash
./install.sh            # add --link ~/.local/bin to put grok-chrome on your PATH
~~~

The installer is idempotent. It:

- finds an absolute path to node. It handles Homebrew, nvm, mise, asdf and volta, because Chrome starts native hosts with a minimal PATH.
- copies the runtime to `~/.grok-chrome` (change it with `--prefix DIR` or `GROK_CHROME_HOME`).
- generates a per-user extension key, `~/.grok-chrome/key.pem` (mode 600), if none exists. It writes the public key into the *copied* extension's `manifest.json`, so the extension ID is stable and unique to you. The repo's `extension/` is never modified.
- writes the native messaging host manifest for each installed browser. Its `allowed_origins` contains only your extension ID.
- prints the folder to load and the expected extension ID.

It refuses `/`, your home directory, shallow paths, the repo itself, and non-empty directories that aren't an install. It only changes permissions on directories it created, and it won't overwrite an unrelated `grok-chrome` file in the `--link` directory.

Options: `--prefix DIR`, `--extension-dir DIR` (new or empty), `--nm-dir DIR` (repeatable; writes the host manifest only there), `--link DIR`, `--node /abs/path/to/node`, `--migrate-from DIR` (a previous install in a non-default folder), and for Firefox `--firefox`, `--firefox-extension-dir DIR`, `--firefox-nm-dir DIR` (see [Firefox](#firefox)).

Then load the extension once:

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and choose `~/.grok-chrome/extension`, or your `--extension-dir`.
3. Check that the ID matches the one install.sh printed (also in `~/.grok-chrome/extension-id.txt`).
4. Run `grok-chrome status`.

## Update

~~~bash
git -C ~/grok-bot-extension pull --ff-only && ~/grok-bot-extension/install.sh
~~~

Then click the **reload** icon on the extension's card in `chrome://extensions`. That loads the new extension code and restarts the host. `grok-chrome status` warns when the extension and host protocols differ, which means the reload was missed. Until then the host refuses every command except `status` with "the loaded extension is outdated", because an old extension doesn't enforce the safety model.

Upgrading: re-running `./install.sh` migrates a previous install automatically, keeps your key (same extension ID) and prints what to reload in Chrome.

## What you see while the agent works

- **A "Grok Bot" tab group.** Every tab the agent opens lands in a cyan **Grok Bot** group in the tab strip, so you always know which tabs are the agent's. Tabs you pin or move into a group of your own stay where you put them.
- **A Stealth Dart cursor.** Before each `click` or `type`, a white-and-slate dart cursor with a cyan core glides to the target, then you see a ripple where it clicks and a brief highlight around the element. Tabs in the background skip the glide, so they lose no time.
- **A frame and a badge.** A thin cyan glow around the page and a **⚡ Grok Bot · Clicking** badge in the top-right corner mark the tab being driven. They fade out after 45 s without commands, or right away when you pause.

The overlay ignores the mouse, is hidden from screen readers and stays out of `text`, `snapshot` and `screenshot`. Set `GROK_CHROME_NO_OVERLAY=1` to turn it off.

## Firefox

The Firefox add-on is the same `background.js` and icons with a Firefox manifest, and it talks to the same native host, socket and `grok-chrome` CLI. Chrome and Firefox can be set up side by side; whichever browser starts the host first serves the socket, and the other shows `IDLE`.

### Install

~~~bash
./install.sh --firefox            # Chrome setup as usual, plus Firefox (re-runs keep Firefox set up)
~~~

On top of the Chrome setup this:

- builds the add-on into `~/.grok-chrome/firefox-extension` (or `--firefox-extension-dir DIR`, new or empty). Its manifest comes from `extension/manifest.json` (MV3, `background.scripts`, add-on ID `grok-bot-extension@grok-chrome.local`, Firefox 140+, no `debugger` permission).
- writes the Firefox native host manifest `com.grok.chrome_bridge.json` with `"allowed_extensions": ["grok-bot-extension@grok-chrome.local"]` to Firefox's per-user folder: `~/Library/Application Support/Mozilla/NativeMessagingHosts/` on macOS, `~/.mozilla/native-messaging-hosts/` on Linux (or `--firefox-nm-dir DIR`, repeatable).
- prints `FIREFOX_EXTENSION_DIR` and `FIREFOX_EXTENSION_ID` (the last two lines stay `EXTENSION_DIR` and `EXTENSION_ID`).

### Load the add-on

Quickest, for a session (Firefox forgets temporary add-ons when it quits):

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on…** and choose `~/.grok-chrome/firefox-extension/manifest.json`.
3. Run `grok-chrome status`. It shows `engine: dom (no debugger API)` and a Firefox `browser:` line.

To keep it installed across restarts, Firefox needs a signed add-on, or a Firefox that accepts unsigned ones:

- **Firefox Developer Edition, Nightly or ESR:** set `xpinstall.signatures.required` to `false` in `about:config`, run `npm run build:firefox`, then open `about:addons` → gear → **Install Add-on From File…** → `dist/grok-bot-extension-firefox.xpi`.
- **Firefox release:** sign it as an unlisted (self-distributed) add-on with your own addons.mozilla.org API keys, e.g. `npx web-ext sign --channel=unlisted --source-dir ~/.grok-chrome/firefox-extension`, and install the signed `.xpi` from `about:addons`.

If `status` warns that the extension has no access to websites, click the toolbar button (it asks for the permission), or allow it in `about:addons` → Grok Bot Extension → **Permissions** → "Access your data for all websites".

### Differences from Chrome

Firefox has no `chrome.debugger` (CDP) API, so the add-on uses its `dom` engine:

| Command | Chrome (`cdp`) | Firefox (`dom`) |
|---|---|---|
| `click` | Trusted CDP mouse events | Synthetic pointer/mouse events on the element, then `el.click()` |
| `type` | CDP `Input.insertText` | `execCommand('insertText')` at the caret (falls back to the value setter) |
| `press` | Trusted CDP key events | Synthetic `keydown`/`keypress`/`keyup` plus the common default actions: insert/delete text, Enter submits or clicks, Space clicks buttons, Tab moves focus, arrows/Page/Home/End scroll, Ctrl/Cmd+A selects all |
| `eval` | `Runtime.evaluate`, ignores the page's CSP | Runs in the page's MAIN world; a page CSP without `'unsafe-eval'` blocks it (the error says so) |
| `screenshot` | `Page.captureScreenshot`, background tabs too | `tabs.captureTab`, background tabs too (Firefox-only API) |
| Pause | Cancel on the debugging bar, or the toolbar button | Toolbar button only (Firefox has no debugging bar) |

What that means in practice:

- Synthetic events have `isTrusted === false`. Pages that check it, popup blockers (`window.open` from a click) and browser or OS shortcuts ignore them, and `press` doesn't move the caret inside text fields.
- `eval` sees page globals, as in Chrome, but strict-CSP pages refuse it; use `text`, `snapshot`, `click` and `type` there.
- Firefox runs the background as an event page, not a service worker. The host's 20 s pings and a 30 s alarm keep waking it; if Firefox suspends it anyway, it reconnects (starting a fresh host) on the next wake, and the agent-tab list and the pause survive in `storage.session`, as in Chrome.
- The "Grok Bot" tab group and the on-page overlay work as in Chrome.
- Firefox can't script its own pages (`about:`, addons.mozilla.org).
- Snap and Flatpak Firefox on Linux are sandboxed, and native messaging needs extra setup there; use a Firefox from mozilla.org or your distribution's package.

## Commands

~~~
grok-chrome status                          socket up? extension connected? paused? (exit 2: not connected, 3: paused)
grok-chrome tabs                            id, window, flags (* active, A opened by the agent), title, url
grok-chrome open [--id] <url>               new background tab; --id prints only its id
grok-chrome goto <tabId> <url>              navigate and wait for load
grok-chrome activate <tabId>                bring a tab to the front
grok-chrome close <tabId>                   close a tab
grok-chrome text <tabId>                    page innerText (max ~15k chars)
grok-chrome snapshot <tabId>                interactive elements: [i] role "name" selector -> href
grok-chrome click <tabId> <selector>        real mouse click via CDP (falls back to el.click()); Firefox: DOM events
grok-chrome type [--clear] <tabId> <selector> <text|->   insert text; - reads stdin; --clear empties the field first
grok-chrome press <tabId> <key>             Enter Tab Escape Backspace Delete Space Arrow* Home End PageUp PageDown,
                                            one character, or a chord: Control+a, Shift+Tab, Meta+Enter
grok-chrome eval <tabId> <js|->             Runtime.evaluate (Firefox: page script; awaits promises); - reads stdin
grok-chrome screenshot <tabId> [path.png]   PNG, works on background tabs (default dir ~/.grok-chrome/shots)
~~~

Flags: `--force` (or `GROK_CHROME_FORCE=1`) acts on a tab the agent didn't open. `--` ends flag parsing. `GROK_CHROME_JSON=1` prints raw JSON. `GROK_CHROME_NO_OVERLAY=1` hides the on-page cursor and badge. `open` and `goto` print a warning on stderr if the page is still loading after 30 s.

## Limits

- Requests to the extension are capped at 1 MB (Chrome's limit), so keep `eval` scripts and `type` text under that.
- `text` returns at most 15,000 characters.
- `snapshot` doesn't look inside iframes or shadow DOM.
- `press` chords are sent as CDP key events. Editing shortcuts such as select-all may not run on macOS; use `type --clear` to empty a field.
- Chrome doesn't let extensions debug `chrome://` pages, the Web Store or other extensions' pages.
- Snap and Flatpak browsers on Linux are sandboxed, and native messaging usually doesn't work there. Their manifest dirs live under `~/snap/...` or `~/.var/app/...`; try `--nm-dir` at your own risk.
- One browser profile serves the socket at a time. A second browser or profile with the extension shows `IDLE` and takes over when the first one goes away.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `not connected (no socket ...)` | The extension is disabled or not loaded, or Chrome is closed. Enable it or click its **reload** icon, then run `status` again. |
| Badge `!` / `socket: up` but `extension: NOT responding` | The host is missing or the service worker is stuck. Re-run install.sh and reload the extension. |
| `paused by the user` / badge `OFF` | Someone clicked Cancel on the debugging bar or the toolbar button. Click the toolbar button to resume. |
| `tab N was not opened by the agent` | Use a tab from `open`, or pass `--force` if the user asked you to use their tab. |
| `ECONNREFUSED: stale socket?` | The host died. Reload the extension; the new host replaces the socket. |
| Extension card error **"Specified native messaging host not found"** | The host manifest is missing or in the wrong browser's dir. Re-run install.sh; for an unlisted browser pass `--nm-dir`. |
| **"Access to the specified native messaging host is forbidden"** | The extension ID doesn't match. Compare chrome://extensions with `cat ~/.grok-chrome/extension-id.txt`, remove the card and load `EXTENSION_DIR` again. |
| Firefox: `extension: NOT responding`, or the add-on's console says **"No such native application com.grok.chrome_bridge"** | The Firefox host manifest is missing. Run `install.sh --firefox` (or pass `--firefox-nm-dir` for another Firefox-based browser), then reload the add-on in `about:debugging`. |
| Firefox: `has no access to websites` warning, or "Missing host permission for the tab" | Click the toolbar button and allow access, or `about:addons` → Grok Bot Extension → Permissions. |
| Host exits immediately | The node path in `~/.grok-chrome/host/host.sh` is gone (node upgrade, nvm/mise prune). Re-run install.sh (optionally `--node`), then reload the extension. |
| Badge `IDLE` | Another browser or profile serves the socket. Disable the extension there, or close that browser. |
| `warning: extension protocol 1 != host protocol 2` or `the loaded extension is outdated` | The extension wasn't reloaded after an update, or Chrome loads an old copy from another folder. Re-run install.sh, then click its reload icon (or load `EXTENSION_DIR` again). |

Logs: `~/.grok-chrome/host.log`, and the extension's service worker console (chrome://extensions → Grok Bot Extension → "service worker"). Firefox: `about:debugging` → This Firefox → Grok Bot Extension → **Inspect**.

## Uninstall

~~~bash
~/grok-bot-extension/uninstall.sh          # keeps key.pem and shots/ (same ID if you reinstall)
~/grok-bot-extension/uninstall.sh --purge  # also deletes the key and screenshots
~~~

Then remove Grok Bot Extension in `chrome://extensions` (Firefox: `about:addons`). The uninstaller also removes the Firefox add-on folder and host manifest. It stops running hosts from that install, removes only host manifests that point at it, and deletes only files the installer created. It refuses any directory without the install marker.

## For AI agents

[AGENTS.md](AGENTS.md) has setup steps written for an agent. [skills/grok-chrome/SKILL.md](skills/grok-chrome/SKILL.md) is a reusable skill for using the bridge once it's installed.

## Development

~~~bash
npm test          # = node --test test/   (no dependencies)
npm run check     # syntax, bash -n, manifest has no key, Firefox manifest builds
npm run build:firefox   # dist/firefox/ and dist/grok-bot-extension-firefox.xpi
npx web-ext lint --source-dir dist/firefox   # optional: Mozilla's linter (CI runs it)
~~~

Layout: `extension/` (MV3 extension for both browsers; Chrome manifest without `key`), `host/` (native host and shared protocol), `cli/` (`grok-chrome`), `tools/setup.mjs` (key, extension ID, host manifests), `tools/build-firefox.mjs` (Firefox manifest, add-on folder, `.xpi`), `install.sh`, `uninstall.sh`, `test/`. See [CONTRIBUTING.md](CONTRIBUTING.md) and [CHANGELOG.md](CHANGELOG.md).

## License

MIT
