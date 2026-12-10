# Ed Bridge

Let an AI agent drive **your everyday Chrome**, the profile where you're already signed in, from the command line.

Ed Bridge is a small Manifest V3 extension, a Node.js native messaging host and a CLI (`ed-chrome`). It works like "Claude in Chrome" and OpenClaw's browser relay: the extension uses `chrome.debugger` (the Chrome DevTools Protocol) plus `chrome.tabs` and `chrome.scripting`. Any agent that can run shell commands on your computer can then list tabs, open pages, read them, click, type and take screenshots.

No build step, no npm dependencies, nothing listens on the network.

## Architecture

~~~
ed-chrome CLI ──► Unix socket ──► native host ──► Chrome native ──► extension ──► chrome.debugger
 (cli.mjs)     ~/.ed-chrome/      (host.mjs,       messaging         service        (CDP 1.3),
               bridge.sock        launched by      (stdio, 4-byte    worker         tabs, scripting
               (mode 600)         Chrome)          length + JSON)    (background.js)  ──► your tabs
~~~

1. When the extension starts, it calls `chrome.runtime.connectNative("com.ed.chrome_bridge")`. Chrome launches the native host, which is allowed only for this extension's ID.
2. The host opens a Unix socket at `~/.ed-chrome/bridge.sock` (directory mode 700, socket mode 600).
3. The CLI sends one JSON line per command over the socket. The host forwards it to the extension and relays the reply back.
4. The extension runs the command. It attaches the debugger only while it's needed and detaches after 60 s idle.

## Install (macOS or Linux)

Requirements: Chrome 116+ (Brave, Edge and Chromium also work) and Node.js 18+.

~~~bash
git clone https://github.com/jm-avila/ed-bridge.git
cd ed-bridge
./install.sh            # add --link ~/.local/bin to put ed-chrome on your PATH
~~~

The installer is idempotent. It:

- finds an absolute path to node. It handles Homebrew, nvm, mise, asdf and volta, because Chrome starts native hosts with a minimal PATH.
- copies the runtime to `~/.ed-chrome`. Change this with `--prefix DIR` or `ED_CHROME_HOME`.
- generates a per-user extension key, `~/.ed-chrome/key.pem` (mode 600), if one doesn't exist yet. It writes the public key into the extension's `manifest.json`, so the extension ID is stable and unique to you.
- writes the native messaging host manifest for Chrome, and for Brave, Edge and Chromium if they are installed. Its `allowed_origins` contains only your extension ID.
- prints the folder to load and the expected extension ID.

Then load the extension once:

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and choose `~/.ed-chrome/extension`, or the folder you passed with `--extension-dir`.
3. Check that the ID matches the one install.sh printed (it's also in `~/.ed-chrome/extension-id.txt`).
4. Run `~/.ed-chrome/bin/ed-chrome status`.

Installer options: `--prefix DIR`, `--extension-dir DIR`, `--nm-dir DIR` (repeatable; writes the host manifest only there), `--link DIR`, `--node /abs/path/to/node`.

Uninstall: `./uninstall.sh` (add `--purge` to delete the key and screenshots too), then remove the extension in `chrome://extensions`.

## Commands

~~~
ed-chrome status                         socket up? extension connected?
ed-chrome tabs                           list tabs: id, window, active(*), title, url
ed-chrome open <url>                     open url in a new background tab (prints its id)
ed-chrome goto <tabId> <url>             navigate a tab and wait for load
ed-chrome activate <tabId>               bring a tab to the front
ed-chrome close <tabId>                  close a tab
ed-chrome text <tabId>                   page innerText (max ~15k chars)
ed-chrome snapshot <tabId>               interactive elements: [i] role "name" selector -> href
ed-chrome click <tabId> <selector>       real mouse click via CDP (falls back to el.click())
ed-chrome type <tabId> <selector> <text> focus + insert text
ed-chrome press <tabId> <key>            Enter Tab Escape Backspace Delete Space Arrow* Home End PageUp PageDown, or one char
ed-chrome eval <tabId> <js>              Runtime.evaluate in the page (awaits promises)
ed-chrome screenshot <tabId> [path.png]  PNG, works on background tabs (default dir ~/.ed-chrome/shots)
~~~

Set `ED_JSON=1` to print raw JSON results.

## Security

Read this before you install it.

- **Anything running as your user can drive your logged-in browser.** The socket is `chmod 600` inside a `700` directory, so other users on the machine can't use it, but any process running as you can. That includes your banking, email and admin sessions. Only install it on a machine you trust.
- The extension has `debugger` and `<all_urls>` permissions, and `eval` runs arbitrary JavaScript in pages. That is the whole point, and it is also the risk.
- Only your extension ID can launch the host (`allowed_origins`), and nothing listens on a TCP port.
- While the debugger is attached, Chrome shows a yellow bar saying **"Ed Bridge started debugging this browser"**. It disappears about 60 s after the last command. Clicking *Cancel* detaches it.
- Chrome doesn't let extensions debug `chrome://` pages, the Web Store or other extensions' pages.
- **To turn it off**, toggle Ed Bridge off in `chrome://extensions`. The socket goes away with it. To remove it completely, run `./uninstall.sh` and remove the extension.
- `key.pem` is only the extension signing key, used to keep the ID stable. Keep it private and never commit it (`.gitignore` covers `*.pem`).
- Each command is logged as one line (command name and tab id, no page content) in `~/.ed-chrome/host.log`.

## For AI agents

See [AGENTS.md](AGENTS.md) for setup steps written for an agent, and [skills/chrome-bridge/SKILL.md](skills/chrome-bridge/SKILL.md) for a reusable skill on how to use the bridge once it's installed.

## Layout

~~~
extension/        MV3 extension (manifest without "key"; install.sh injects yours)
host/host.mjs     native messaging host <-> Unix socket
cli/cli.mjs       ed-chrome CLI
tools/setup.mjs   key generation, extension ID, native host manifests (used by install.sh)
install.sh, uninstall.sh
AGENTS.md, skills/chrome-bridge/SKILL.md
~~~

## License

MIT
