#!/usr/bin/env bash
# Ed Bridge uninstaller. Removes the native host registration and the runtime.
#
#   ./uninstall.sh                 # keep key.pem (same extension ID on reinstall) and shots/
#   ./uninstall.sh --purge         # delete the whole prefix, key and screenshots included
#   ./uninstall.sh --prefix DIR    # non-default install location (same as ED_CHROME_HOME=DIR)
#   ./uninstall.sh --nm-dir DIR    # also look for the host manifest in DIR (repeatable)
#   ./uninstall.sh --link DIR      # remove the ed-chrome symlink from DIR
# Remove the extension itself in chrome://extensions (a script can't).
set -euo pipefail

PREFIX="${ED_CHROME_HOME:-$HOME/.ed-chrome}"
PURGE=0
NM_LIST=""
LINK_DIR=""
need_val() { [ $# -ge 2 ] && [ -n "$2" ] || { echo "error: $1 needs a value" >&2; exit 1; }; }
while [ $# -gt 0 ]; do
  case "$1" in
    --prefix) need_val "$@"; PREFIX="$2"; shift 2 ;;
    --purge) PURGE=1; shift ;;
    --nm-dir) need_val "$@"; NM_LIST="$NM_LIST$2"$'\n'; shift 2 ;;
    --link) need_val "$@"; LINK_DIR="$2"; shift 2 ;;
    -h|--help) sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "error: unknown option $1" >&2; exit 1 ;;
  esac
done
if [ -d "$PREFIX" ]; then PREFIX="$(cd "$PREFIX" && pwd)"; fi

case "$(uname -s)" in
  Darwin) B="$HOME/Library/Application Support"
          for d in "Google/Chrome" "Chromium" "BraveSoftware/Brave-Browser" "Microsoft Edge"; do NM_LIST="$NM_LIST$B/$d/NativeMessagingHosts"$'\n'; done ;;
  Linux)  B="${XDG_CONFIG_HOME:-$HOME/.config}"
          for d in "google-chrome" "chromium" "BraveSoftware/Brave-Browser" "microsoft-edge"; do NM_LIST="$NM_LIST$B/$d/NativeMessagingHosts"$'\n'; done ;;
esac

# Only remove host manifests that point at THIS install.
while IFS= read -r d; do
  [ -n "$d" ] || continue
  f="$d/com.ed.chrome_bridge.json"
  if [ -f "$f" ] && grep -qF "\"$PREFIX/host/host.sh\"" "$f"; then rm -f "$f"; echo "removed $f"; fi
done <<EOF
$NM_LIST
EOF

if [ -n "$LINK_DIR" ] && [ -L "$LINK_DIR/ed-chrome" ]; then rm -f "$LINK_DIR/ed-chrome"; echo "removed $LINK_DIR/ed-chrome"; fi

if [ -d "$PREFIX" ]; then
  if [ "$PURGE" = 1 ]; then
    rm -rf "$PREFIX"; echo "removed $PREFIX"
  else
    rm -rf "$PREFIX/host" "$PREFIX/bin" "$PREFIX/extension"
    rm -f "$PREFIX/cli.mjs" "$PREFIX/setup.mjs" "$PREFIX/extension-id.txt" "$PREFIX/bridge.sock" "$PREFIX/host.log"
    echo "removed runtime from $PREFIX (kept key.pem and shots/; --purge deletes everything)"
  fi
fi
echo "Now remove (or disable) Ed Bridge in chrome://extensions."
