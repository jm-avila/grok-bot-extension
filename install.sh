#!/usr/bin/env bash
# Grok Bot Extension installer for macOS and Linux. Idempotent: safe to re-run (keeps your key, so the extension ID stays the same).
#
#   ./install.sh                       # install to ~/.grok-chrome, register with Chrome (+ Brave/Edge/Chromium/Vivaldi/Beta/Canary if present)
#   ./install.sh --prefix DIR          # install somewhere else (same as GROK_CHROME_HOME=DIR)
#   ./install.sh --extension-dir DIR   # put the loadable extension in DIR (new or empty) instead of PREFIX/extension
#   ./install.sh --nm-dir DIR          # write the native host manifest only to DIR (repeatable; testing/custom browsers)
#   ./install.sh --link DIR            # also symlink grok-chrome into DIR (e.g. ~/.local/bin)
#   ./install.sh --node /path/to/node  # use this node binary (absolute path, 18+)
#   ./install.sh --migrate-from DIR    # move a previous install from DIR into PREFIX (found automatically by default)
#   ./install.sh --firefox             # also set up Firefox: add-on folder (PREFIX/firefox-extension) + Firefox host manifest
#   ./install.sh --firefox-extension-dir DIR   # put the Firefox add-on in DIR (new or empty); implies --firefox
#   ./install.sh --firefox-nm-dir DIR  # write the Firefox host manifest only to DIR (repeatable); implies --firefox
# Firefox stays set up on re-runs once enabled. A previous install is moved into PREFIX automatically, with the same key and extension ID.
# Safety: refuses /, $HOME, shallow paths, the source checkout, and non-empty directories that are not an install.
set -euo pipefail

VERSION=0.4.1
HOST_NAME=com.grok.chrome_bridge
CLI_NAME=grok-chrome
MARKER=.grok-chrome-install
EXT_MARKER=.grok-chrome-extension
# Legacy (pre-0.3) names: used only to find, recognise and migrate an older install.
LEGACY_HOME="${ED_CHROME_HOME:-$HOME/.ed-chrome}"
LEGACY_MARKER=.ed-bridge-install
LEGACY_EXT_MARKER=.ed-bridge-extension
LEGACY_HOST_NAME=com.ed.chrome_bridge
LEGACY_CLI_NAMES="ed-chrome grok-bridge"
LEGACY_EXT_NAMES='"name": "(Ed Bridge|Grok Bot Extension)"'
# Everything an earlier layout could have at the top of its install dir (hand-built 0.1, 0.1, 0.2, uninstall leftovers).
LEGACY_TOP="key.pem pub.der extension-id.txt host.log host.log.1 bridge.sock shots host cli tools bin extension cli.mjs setup.mjs gen-manifests.mjs ed-chrome README.md test.png $LEGACY_MARKER"

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
PREFIX="${GROK_CHROME_HOME:-$HOME/.grok-chrome}"
EXT_DIR=""
NM_LIST=""
LINK_DIR=""
MIGRATE_FROM=""
NODE_BIN="${NODE:-}"
FIREFOX=0
FX_DIR=""
FX_NM_LIST=""

usage() { sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; }
die() { echo "error: $*" >&2; exit 1; }
need_val() { [ $# -ge 2 ] && [ -n "$2" ] || die "$1 needs a value"; }
while [ $# -gt 0 ]; do
  case "$1" in
    --prefix) need_val "$@"; PREFIX="$2"; shift 2 ;;
    --extension-dir) need_val "$@"; EXT_DIR="$2"; shift 2 ;;
    --nm-dir) need_val "$@"; NM_LIST="$NM_LIST$2"$'\n'; shift 2 ;;
    --link) need_val "$@"; LINK_DIR="$2"; shift 2 ;;
    --node) need_val "$@"; NODE_BIN="$2"; shift 2 ;;
    --migrate-from) need_val "$@"; MIGRATE_FROM="$2"; shift 2 ;;
    --firefox) FIREFOX=1; shift ;;
    --firefox-extension-dir) need_val "$@"; FIREFOX=1; FX_DIR="$2"; shift 2 ;;
    --firefox-nm-dir) need_val "$@"; FIREFOX=1; FX_NM_LIST="$FX_NM_LIST$2"$'\n'; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "error: unknown option $1" >&2; usage >&2; exit 1 ;;
  esac
done

# ---------- path safety ----------
# Absolute physical path, also for paths that don't exist yet.
canon() {
  local p="$1" parent
  case "$p" in /*) ;; *) p="$PWD/$p" ;; esac
  if [ -d "$p" ]; then (cd "$p" && pwd -P); return; fi
  parent="$(canon "$(dirname "$p")")"
  printf '%s/%s\n' "${parent%/}" "$(basename "$p")"
}
HOME_C="$(canon "$HOME")"
# Refuse /, shallow paths, $HOME and its ancestors, and anything overlapping the source checkout.
check_safe() {
  local label="$1" d="$2" n
  n="$(printf '%s' "$d" | tr -cd '/' | wc -c | tr -d ' ')"
  if [ "$d" = "/" ] || [ "$n" -lt 2 ]; then die "$label $d is too shallow; use a dedicated directory such as \$HOME/.grok-chrome"; fi
  [ "$d" != "$HOME_C" ] || die "$label must not be your home directory; use a dedicated directory such as $HOME/.grok-chrome"
  case "$HOME_C/" in "$d"/*) die "$label $d contains your home directory" ;; esac
  case "$d/" in "$SRC"/*) die "$label $d is inside the source checkout ($SRC); install outside it so git pull keeps working" ;; esac
  case "$SRC/" in "$d"/*) die "$label $d contains the source checkout ($SRC)" ;; esac
}
is_empty_dir() { [ -z "$(ls -A "$1" 2>/dev/null)" ]; }
# An earlier layout without a marker: key.pem, and nothing an earlier version would not have put there.
is_legacy_layout() {
  local f
  [ -f "$1/key.pem" ] || return 1
  for f in "$1"/* "$1"/.[!.]*; do
    [ -e "$f" ] || [ -L "$f" ] || continue
    case " $LEGACY_TOP " in *" ${f##*/} "*) ;; *) return 1 ;; esac
  done
}
# An install from this version or an earlier one (marker, generated host.sh, or a marker-less earlier layout).
is_ours_prefix() {
  [ -f "$1/$MARKER" ] || [ -f "$1/$LEGACY_MARKER" ] || is_legacy_layout "$1" ||
    { [ -f "$1/host/host.sh" ] && grep -q '^# Generated by .*install\.sh' "$1/host/host.sh"; }
}
# Installed copies carry an injected "key" (ours, when key.pem exists); the repo's own extension/ never does,
# so an old clone is not mistaken for one.
OUR_KEY=""
is_ours_ext() {
  if [ -f "$1/$EXT_MARKER" ] || [ -f "$1/$LEGACY_EXT_MARKER" ]; then return 0; fi
  [ -f "$1/background.js" ] && [ -f "$1/manifest.json" ] || return 1
  if [ -n "$OUR_KEY" ]; then grep -qF "\"key\": \"$OUR_KEY\"" "$1/manifest.json"; return; fi
  grep -q '"key":' "$1/manifest.json" && grep -qE "$LEGACY_EXT_NAMES" "$1/manifest.json"
}
# Absolute physical target of symlink $1 (relative targets resolve against the link's directory).
link_target() {
  local t
  t="$(readlink "$1")" || return 1
  case "$t" in /*) ;; *) t="$(dirname "$1")/$t" ;; esac
  printf '%s/%s\n' "$(canon "$(dirname "$t")")" "$(basename "$t")"
}
# True if $1/$2 is absent or already our symlink.
link_ok() {
  local l="$1/$2"
  [ -e "$l" ] || [ -L "$l" ] || return 0
  [ -L "$l" ] || return 1
  [ "$(link_target "$l")" = "$PREFIX/bin/$2" ]
}
# Sets STATE to created | ours | empty. Dies on anything else.
check_target() {
  local label="$1" d="$2" kind="$3"
  check_safe "$label" "$d"
  if [ ! -e "$d" ]; then STATE=created; return; fi
  [ -d "$d" ] || die "$label $d exists and is not a directory"
  [ -O "$d" ] || die "$label $d is not owned by you"
  if "is_ours_$kind" "$d"; then STATE=ours; return; fi
  is_empty_dir "$d" || die "$label $d is not empty and is not a Grok Bot Extension install; use a new or empty directory (e.g. $d/grok-bot-extension)"
  STATE=empty
}
marker_get() { sed -n "s/^$2=//p" "$1" | head -1; }

# ---------- node (absolute path; Chrome launches native hosts with a minimal PATH) ----------
# Try candidates in order and keep the first that runs and is 18+. Version-manager shims
# (mise, asdf, volta) only work with the manager configured, so they're resolved to the real binary.
node_candidates() {
  local nvm_dir="${NVM_DIR:-$HOME/.nvm}"
  if [ -n "$NODE_BIN" ]; then echo "$NODE_BIN"; return 0; fi
  command -v node 2>/dev/null || true
  if command -v mise >/dev/null 2>&1; then mise which node 2>/dev/null || true; fi
  if [ -s "$nvm_dir/nvm.sh" ]; then
    # shellcheck disable=SC1091
    ( . "$nvm_dir/nvm.sh" >/dev/null 2>&1; nvm which default 2>/dev/null; nvm which current 2>/dev/null ) | grep '^/' || true
  fi
  # shellcheck disable=SC2012
  ls -d "$HOME"/.local/share/mise/installs/node/*/bin/node "$nvm_dir"/versions/node/*/bin/node \
        "$HOME"/.asdf/installs/nodejs/*/bin/node "$HOME"/.volta/tools/image/node/*/bin/node 2>/dev/null | sort -rV || true
  echo /opt/homebrew/bin/node; echo /usr/local/bin/node; echo /usr/bin/node
}
is_shim() { case "$1" in */shims/*|*/.volta/bin/*) return 0 ;; *) return 1 ;; esac; }
find_node() {
  local c
  while IFS= read -r c; do
    [ -n "$c" ] && [ -x "$c" ] || continue
    if is_shim "$c"; then c="$("$c" -p 'process.execPath' 2>/dev/null)" || continue; fi
    case "$c" in /*) ;; *) continue ;; esac
    if "$c" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 18 ? 0 : 1)' 2>/dev/null; then
      echo "$c"; return 0
    fi
  done < <(node_candidates)
  return 1
}

NODE_BIN="$(find_node || true)"
[ -n "$NODE_BIN" ] || die "no working node 18+ found. Install Node.js (Homebrew, nvm, mise...) or pass --node /absolute/path/to/node"

# ---------- previous install: move it to PREFIX? ----------
PREFIX="$(canon "$PREFIX")"
check_safe "--prefix" "$PREFIX"
if [ -n "$MIGRATE_FROM" ]; then LEGACY_HOME="$MIGRATE_FROM"; fi
LEGACY_HOME="$(canon "$LEGACY_HOME")"
MIGRATE=0
if [ "$LEGACY_HOME" != "$PREFIX" ] && [ -d "$LEGACY_HOME" ] && { [ -f "$LEGACY_HOME/key.pem" ] || [ -n "$MIGRATE_FROM" ]; }; then
  check_safe "previous install" "$LEGACY_HOME"
  [ -O "$LEGACY_HOME" ] || die "previous install $LEGACY_HOME is not owned by you"
  [ -f "$LEGACY_HOME/key.pem" ] || die "$LEGACY_HOME has no key.pem; nothing to migrate"
  is_ours_prefix "$LEGACY_HOME" || die "$LEGACY_HOME has a key.pem but does not look like a previous install; not moving it"
  if [ -e "$PREFIX" ] && ! { [ -d "$PREFIX" ] && is_empty_dir "$PREFIX"; }; then
    die "both $LEGACY_HOME (previous install) and $PREFIX exist; refusing to merge them. Keep the one whose key.pem matches the extension ID in chrome://extensions, move the other aside, and re-run"
  fi
  [ ! -e "$PREFIX" ] || [ -O "$PREFIX" ] || die "--prefix $PREFIX is not owned by you"
  MIGRATE=1
elif [ -n "$MIGRATE_FROM" ] && [ "$LEGACY_HOME" != "$PREFIX" ]; then
  die "--migrate-from $LEGACY_HOME is not a directory"
fi

# The directory the previous state lives in right now (before any move).
if [ "$MIGRATE" = 1 ]; then OLD="$LEGACY_HOME"; PREFIX_STATE=ours; else OLD="$PREFIX"; check_target "--prefix" "$PREFIX" prefix; PREFIX_STATE="$STATE"; fi
OLD_MARKER=""
for m in "$OLD/$MARKER" "$OLD/$LEGACY_MARKER"; do if [ -f "$m" ]; then OLD_MARKER="$m"; break; fi; done
WAS_LEGACY=0
if [ "$MIGRATE" = 1 ] || { [ "$PREFIX_STATE" = ours ] && [ ! -f "$PREFIX/$MARKER" ]; }; then WAS_LEGACY=1; fi
# Paths remembered in the old marker move with the install.
remap() { case "$1" in "$LEGACY_HOME"|"$LEGACY_HOME"/*) printf '%s\n' "$PREFIX${1#"$LEGACY_HOME"}" ;; *) printf '%s\n' "$1" ;; esac; }
MARKER_LINK_DIR=""
if [ -n "$OLD_MARKER" ]; then
  MARKER_LINK_DIR="$(marker_get "$OLD_MARKER" link_dir)"
  if [ -z "$EXT_DIR" ]; then EXT_DIR="$(marker_get "$OLD_MARKER" extension_dir)"; [ -z "$EXT_DIR" ] || EXT_DIR="$(remap "$EXT_DIR")"; fi
  # Firefox, once set up, stays set up.
  MARKER_FX_DIR="$(marker_get "$OLD_MARKER" firefox_extension_dir)"
  if [ -n "$MARKER_FX_DIR" ]; then
    FIREFOX=1
    if [ -z "$FX_DIR" ]; then FX_DIR="$(remap "$MARKER_FX_DIR")"; fi
  fi
fi
# The ID Chrome already knows must survive the upgrade.
EXPECT_ID=""
if [ -f "$OLD/key.pem" ]; then
  OUR_KEY="$("$NODE_BIN" "$SRC/tools/setup.mjs" --public-key --home "$OLD")" || die "cannot read $OLD/key.pem"
  if [ -f "$OLD/extension-id.txt" ]; then
    EXPECT_ID="$(head -1 "$OLD/extension-id.txt" | tr -d '[:space:]')"
    KEY_ID="$("$NODE_BIN" "$SRC/tools/setup.mjs" --print-id --home "$OLD")"
    [ "$KEY_ID" = "$EXPECT_ID" ] || die "$OLD/key.pem gives extension ID $KEY_ID, but extension-id.txt says $EXPECT_ID; refusing to continue (the extension ID would change). Nothing was changed"
  fi
fi

[ -n "$EXT_DIR" ] || EXT_DIR="$PREFIX/extension"
EXT_DIR="$(canon "$EXT_DIR")"
[ "$EXT_DIR" != "$SRC/extension" ] || die "--extension-dir must not be the repo's own extension/ folder (the key would be written into a tracked file)"
[ "$EXT_DIR" != "$PREFIX" ] || die "--extension-dir must differ from --prefix"
# Before a move, the default extension folder is still inside the previous install.
EXT_CHECK="$EXT_DIR"
case "$EXT_DIR" in "$PREFIX"/*) if [ "$MIGRATE" = 1 ]; then EXT_CHECK="$LEGACY_HOME${EXT_DIR#"$PREFIX"}"; fi ;; esac
check_target "--extension-dir" "$EXT_CHECK" ext

# The Firefox add-on gets its own folder: Firefox needs a different manifest.json next to the same background.js.
FX_CHECK=""
if [ "$FIREFOX" = 1 ]; then
  [ -n "$FX_DIR" ] || FX_DIR="$PREFIX/firefox-extension"
  FX_DIR="$(canon "$FX_DIR")"
  [ "$FX_DIR" != "$SRC/extension" ] || die "--firefox-extension-dir must not be the repo's own extension/ folder"
  [ "$FX_DIR" != "$PREFIX" ] || die "--firefox-extension-dir must differ from --prefix"
  [ "$FX_DIR" != "$EXT_DIR" ] || die "--firefox-extension-dir must differ from the Chrome extension folder ($EXT_DIR)"
  FX_CHECK="$FX_DIR"
  case "$FX_DIR" in "$PREFIX"/*) if [ "$MIGRATE" = 1 ]; then FX_CHECK="$LEGACY_HOME${FX_DIR#"$PREFIX"}"; fi ;; esac
  check_target "--firefox-extension-dir" "$FX_CHECK" ext
fi

if [ -n "$LINK_DIR" ]; then
  LINK_DIR="$(canon "$LINK_DIR")"
  link_ok "$LINK_DIR" "$CLI_NAME" || die "$LINK_DIR/$CLI_NAME already exists and is not a link to this install; remove it or choose another --link dir"
fi

# ---------- native messaging dirs ----------
# All known browser config dirs; Chrome first.
browser_dirs() {
  local b d
  case "$(uname -s)" in
    Darwin) b="$HOME/Library/Application Support"
            for d in "Google/Chrome" "Google/Chrome Beta" "Google/Chrome Dev" "Google/Chrome Canary" "Chromium" "BraveSoftware/Brave-Browser" "Microsoft Edge" "Vivaldi"; do echo "$b/$d"; done ;;
    Linux)  b="${XDG_CONFIG_HOME:-$HOME/.config}"
            for d in "google-chrome" "google-chrome-beta" "google-chrome-unstable" "chromium" "BraveSoftware/Brave-Browser" "microsoft-edge" "vivaldi"; do echo "$b/$d"; done ;;
    *) die "unsupported OS $(uname -s) (macOS and Linux only)" ;;
  esac
}
if [ -z "$NM_LIST" ]; then
  ALL_BROWSERS="$(browser_dirs)"
  CLEAN_LIST=""
  first=1
  while IFS= read -r d; do
    CLEAN_LIST="$CLEAN_LIST$d/NativeMessagingHosts"$'\n'
    # Chrome always; the others only when installed.
    if [ "$first" = 1 ] || [ -d "$d" ]; then NM_LIST="$NM_LIST$d/NativeMessagingHosts"$'\n'; fi
    first=0
  done <<EOF
$ALL_BROWSERS
EOF
else
  CLEAN_LIST="$NM_LIST"
fi
# Firefox reads native host manifests from its own directory, in its own format (allowed_extensions).
if [ "$FIREFOX" = 1 ] && [ -z "$FX_NM_LIST" ]; then
  case "$(uname -s)" in
    Darwin) FX_NM_LIST="$HOME/Library/Application Support/Mozilla/NativeMessagingHosts"$'\n' ;;
    Linux)  FX_NM_LIST="$HOME/.mozilla/native-messaging-hosts"$'\n' ;;
  esac
fi

# ---------- move the previous install (everything above only checked) ----------
stop_hosts() {
  local pid cmdline
  for pid in $(pgrep -f 'host\.mjs' 2>/dev/null || true); do
    cmdline="$(ps -o command= -p "$pid" 2>/dev/null || true)"
    case "$cmdline" in *"$1/"*host.mjs*) if kill "$pid" 2>/dev/null; then echo "stopped host pid $pid"; fi ;; esac
  done
}
rm_file() { if [ -f "$1" ] || [ -L "$1" ] || [ -S "$1" ]; then rm -f "$1"; fi; }
if [ "$MIGRATE" = 1 ]; then
  stop_hosts "$LEGACY_HOME"
  if [ -d "$PREFIX" ]; then rmdir "$PREFIX"; fi
  mkdir -p "$(dirname "$PREFIX")"
  mv "$LEGACY_HOME" "$PREFIX"
  rm_file "$PREFIX/bridge.sock" # its host was just stopped
  echo "Migrated $LEGACY_HOME -> $PREFIX"
fi

# ---------- copy runtime (same layout as the repo: host/, cli/, tools/) ----------
umask 077
mkdir -p "$PREFIX"
# Only tighten a directory this installer created or already owns.
if [ "$PREFIX_STATE" != empty ]; then chmod 700 "$PREFIX"; fi
mkdir -p "$PREFIX/host" "$PREFIX/cli" "$PREFIX/tools" "$PREFIX/bin" "$PREFIX/shots"
cp "$SRC/host/host.mjs" "$SRC/host/protocol.mjs" "$PREFIX/host/"
cp "$SRC/cli/cli.mjs" "$PREFIX/cli/cli.mjs"
cp "$SRC/tools/setup.mjs" "$PREFIX/tools/setup.mjs"
# Files of earlier layouts that this version replaces. Keeps key.pem, pub.der, host.log and shots/.
for f in cli.mjs setup.mjs gen-manifests.mjs "$LEGACY_MARKER"; do rm_file "$PREFIX/$f"; done
for n in $LEGACY_CLI_NAMES; do rm_file "$PREFIX/$n"; rm_file "$PREFIX/bin/$n"; done
if [ "$WAS_LEGACY" = 1 ]; then
  rm_file "$PREFIX/test.png"
  if [ -f "$PREFIX/README.md" ] && grep -qiE 'ed[- ]bridge|ed-chrome' "$PREFIX/README.md"; then rm -f "$PREFIX/README.md"; fi
fi

umask 022
mkdir -p "$EXT_DIR" # created dirs get 755 from the umask; existing dirs keep their mode
cp -R "$SRC/extension/." "$EXT_DIR/"
{
  echo "# Grok Bot Extension folder. Files installed here (uninstall.sh removes only these):"
  (cd "$SRC/extension" && find . -type f | sed 's|^\./||' | sort)
} > "$EXT_DIR/$EXT_MARKER"
rm_file "$EXT_DIR/$LEGACY_EXT_MARKER"
FX_ID=""
if [ "$FIREFOX" = 1 ]; then
  mkdir -p "$FX_DIR"
  FX_JSON="$("$NODE_BIN" "$SRC/tools/build-firefox.mjs" --out "$FX_DIR")" || die "building the Firefox add-on failed"
  json_field() { printf '%s' "$FX_JSON" | "$NODE_BIN" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=JSON.parse(s)[process.argv[1]];console.log(Array.isArray(v)?v.join("\n"):v)})' "$1"; }
  FX_ID="$(json_field id)"
  {
    echo "# Grok Bot Extension folder (Firefox). Files installed here (uninstall.sh removes only these):"
    json_field files
  } > "$FX_DIR/$EXT_MARKER"
fi
umask 077

q() { printf '%q' "$1"; }
cat > "$PREFIX/host/host.sh" <<EOF
#!/bin/bash
# Generated by Grok Bot Extension install.sh. Chrome starts native hosts with a minimal PATH, so node is absolute.
export GROK_CHROME_HOME=$(q "$PREFIX")
exec $(q "$NODE_BIN") $(q "$PREFIX/host/host.mjs") "\$@"
EOF
cat > "$PREFIX/bin/$CLI_NAME" <<EOF
#!/bin/bash
# Generated by Grok Bot Extension install.sh.
export GROK_CHROME_HOME=$(q "$PREFIX")
exec $(q "$NODE_BIN") $(q "$PREFIX/cli/cli.mjs") "\$@"
EOF
chmod 700 "$PREFIX/host/host.sh" "$PREFIX/bin/$CLI_NAME"

# Remember where things went, so uninstall.sh deletes only what this installer created.
if [ -z "$LINK_DIR" ]; then LINK_DIR="$MARKER_LINK_DIR"; fi
cat > "$PREFIX/$MARKER" <<EOF
# Grok Bot Extension install marker. uninstall.sh refuses directories without it.
product=grok-bot-extension
version=$VERSION
extension_dir=$EXT_DIR
link_dir=$LINK_DIR
firefox_extension_dir=$FX_DIR
EOF

# ---------- key, extension ID, native host manifests ----------
set --
while IFS= read -r d; do
  if [ -n "$d" ]; then set -- "$@" --nm-dir "$d"; fi
done <<EOF
$NM_LIST
EOF
if [ -n "$EXPECT_ID" ]; then set -- "$@" --expect-id "$EXPECT_ID"; fi
if [ "$FIREFOX" = 1 ]; then
  set -- "$@" --firefox-id "$FX_ID"
  while IFS= read -r d; do
    if [ -n "$d" ]; then set -- "$@" --firefox-nm-dir "$d"; fi
  done <<EOF
$FX_NM_LIST
EOF
fi
umask 022
RESULT="$("$NODE_BIN" "$PREFIX/tools/setup.mjs" --home "$PREFIX" --ext-dir "$EXT_DIR" --host-path "$PREFIX/host/host.sh" "$@")" ||
  die "setup failed; the extension ID was not changed"
ID="$(printf '%s' "$RESULT" | "$NODE_BIN" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).id))')"
if [ -n "$EXPECT_ID" ] && [ "$ID" != "$EXPECT_ID" ]; then die "extension ID changed ($EXPECT_ID -> $ID); this is a bug, please report it"; fi

# Earlier versions registered the host under another name; that registration now points nowhere.
while IFS= read -r d; do
  if [ -n "$d" ] && [ -f "$d/$LEGACY_HOST_NAME.json" ]; then rm -f "$d/$LEGACY_HOST_NAME.json"; echo "removed old $d/$LEGACY_HOST_NAME.json"; fi
done <<EOF
$CLEAN_LIST
EOF

if [ -n "$LINK_DIR" ]; then
  mkdir -p "$LINK_DIR"
  # Old command names that point into this install (or the one it was moved from).
  for n in $LEGACY_CLI_NAMES; do
    l="$LINK_DIR/$n"
    if [ -L "$l" ]; then
      case "$(link_target "$l")" in "$PREFIX"/*|"$LEGACY_HOME"/*) rm -f "$l"; echo "removed old link $l" ;; esac
    fi
  done
  # Re-checked here: LINK_DIR may come from the marker, and the user may have put their own file there since.
  if link_ok "$LINK_DIR" "$CLI_NAME"; then ln -sfn "$PREFIX/bin/$CLI_NAME" "$LINK_DIR/$CLI_NAME"
  else echo "warning: left $LINK_DIR/$CLI_NAME alone (not a link to this install)" >&2; fi
fi

echo
echo "Grok Bot Extension $VERSION installed."
echo "  node:         $NODE_BIN ($("$NODE_BIN" -v))"
echo "  runtime:      $PREFIX"
echo "  CLI:          $PREFIX/bin/$CLI_NAME${LINK_DIR:+ (linked in $LINK_DIR)}"
while IFS= read -r d; do
  if [ -n "$d" ]; then echo "  native host:  $d/$HOST_NAME.json"; fi
done <<EOF
$NM_LIST
EOF
if [ "$FIREFOX" = 1 ]; then
  while IFS= read -r d; do
    if [ -n "$d" ]; then echo "  Firefox host: $d/$HOST_NAME.json"; fi
  done <<EOF
$FX_NM_LIST
EOF
fi
if [ "$MIGRATE" = 1 ] && [ "$EXT_CHECK" != "$EXT_DIR" ]; then
  RELOAD_HINT="The extension folder moved: remove the old card in chrome://extensions, then Load unpacked from the folder above (same ID)."
else
  RELOAD_HINT="Already loaded from this folder? Click its reload icon instead: that also restarts the host with the new code."
fi
cat <<EOF

Last step (manual, in Chrome):
  1. Open chrome://extensions and turn on Developer mode (top right).
  2. Click "Load unpacked" and choose:  $EXT_DIR
  3. Check the extension ID is:         $ID
     $RELOAD_HINT
Then run:  $PREFIX/bin/$CLI_NAME status

EOF
if [ "$FIREFOX" = 1 ]; then
  cat <<EOF
Firefox (manual):
  1. Open about:debugging#/runtime/this-firefox
  2. Click "Load Temporary Add-on..." and choose:  $FX_DIR/manifest.json
     (Firefox removes temporary add-ons when it quits; README "Firefox" shows how to keep it installed.)
  3. Check the add-on ID is:                       $FX_ID
     Already loaded? Click its Reload button instead.
  Then run:  $PREFIX/bin/$CLI_NAME status

FIREFOX_EXTENSION_DIR=$FX_DIR
FIREFOX_EXTENSION_ID=$FX_ID
EOF
fi
cat <<EOF
EXTENSION_DIR=$EXT_DIR
EXTENSION_ID=$ID
EOF
