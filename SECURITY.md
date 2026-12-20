# Security

Grok Bot Extension gives a local program control of a signed-in browser. This page says what it protects against and what it doesn't.

## Threat model

**Protected:**

- **Other users on the machine.** The socket is mode 600 inside a mode 700 directory owned by you. The host refuses a home directory that is a symlink or owned by someone else.
- **The network.** Nothing listens on a TCP port.
- **Other extensions and web pages.** Chrome launches the native host only for your extension ID (`allowed_origins`). The ID comes from your own `key.pem`. Firefox launches it only for the add-on ID `grok-bot-extension@grok-chrome.local` (`allowed_extensions`); Firefox add-on IDs are not tied to a key, so on Firefox this relies on which add-ons you install (the ID is reserved only once someone signs it on addons.mozilla.org).
- **Accidental use of your own tabs.** By default the extension only reads or acts on tabs the agent opened with `open`. Other tabs need an explicit `force` flag on each request. The extension enforces this, not the CLI.
- **A runaway agent.** Cancel on Chrome's debugging bar, or the toolbar button (Firefox: the toolbar button), pauses the bridge until you resume it. The pause is stored in `chrome.storage.session`, so it survives service-worker restarts.
- **Installer mistakes.** install.sh and uninstall.sh refuse `/`, `$HOME`, shallow paths and directories without their marker. They only delete files they created.

**Not protected:**

- **Processes running as your user.** Any program running as you can connect to the socket, open tabs and use `--force`. That includes other agents, compromised dev tools and malicious package install scripts. The tab-ownership rule and the pause limit the damage and make it visible (yellow bar, badge), but they are not an authentication boundary. Only install this on a machine you trust, and disable the extension when you don't need it.
- **Page content.** `eval` runs arbitrary JavaScript in agent tabs, and pages can contain prompt-injection text aimed at the agent. Agents must treat page content as data.
- **Screenshots and logs.** Screenshots (mode 600) can contain anything on the page. `host.log` records command names and tab ids only, never page content.

## Key handling

`key.pem` (mode 600) only signs the unpacked extension so its ID stays stable. The repo never contains a private key: CI fails if one is committed, and `extension/manifest.json` must not contain a `key` (the installer writes it into the copied extension only). Test fixtures contain only a public key.

## Reporting a vulnerability

Please report it privately through [GitHub security advisories](https://github.com/jm-avila/grok-bot-extension/security/advisories/new) for this repository, not in a public issue. Include the version (`grok-chrome status`), OS, browser and steps to reproduce. You'll get an answer as soon as possible.
