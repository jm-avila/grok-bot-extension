# Contributing

- Keep it dependency-free: plain Node 18+ ESM, bash, no build step.
- Run `npm test` (`node --test test/`) and `npm run check` before sending a change. CI also runs shellcheck.
- Tests must use throwaway directories (`tmpDir()` in `test/helpers.mjs`) and pass `--prefix`/`--nm-dir` to the installers. Never touch `~/.ed-chrome` or a real browser's native-messaging folder.
- Never commit a private key. Test fixtures may contain public keys only, and `extension/manifest.json` must not contain `"key"`.
- Back-compat matters: existing installs rely on `ed-chrome`, `~/.ed-chrome`, `ED_CHROME_HOME`, `ED_JSON` and `com.ed.chrome_bridge`. Add aliases; don't rename.
- If you change a message between the host and the extension, bump `PROTOCOL` in `host/protocol.mjs` and `extension/background.js`, and add an entry to `CHANGELOG.md`.
- Every bug fix gets a regression test that fails before the fix.
