#!/bin/bash
# Runs slack-crosslister in the background with launchd: at login, and again after a crash.
set -euo pipefail

LABEL="com.slack-crosslister"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$REPO/data/app.log"
LOCK="$REPO/data/app.lock"
UI_RELOAD_PID="$REPO/data/.ui-reload.pid"
DOMAIN="gui/$(id -u)"

fail() {
  echo "$*" >&2
  exit 1
}

loaded() {
  launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1
}

unload() {
  loaded || return 0
  launchctl bootout "$DOMAIN/$LABEL" 2>/dev/null || true
  # bootout returns before the app has finished shutting down, and bootstrap fails until then.
  for _ in $(seq 1 30); do
    loaded || return 0
    sleep 1
  done
  fail "launchd did not unload $LABEL."
}

xml() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'
}

find_node() {
  local node
  node="$(command -v node)" || fail "node is not on the PATH."
  # fnm's path only lives as long as the shell. Otherwise keep the link, which survives upgrades.
  case "$node" in
    /*fnm_multishells*) node="$("$node" -p process.execPath)" ;;
    /*) ;;
    *) fail "Could not find an absolute path to node." ;;
  esac
  [ "$("$node" -p 'Number(process.versions.node.split(".")[0]) >= 26')" = "true" ] || fail "$node is too old. Node 26 or newer is needed."
  echo "$node"
}

write_plist() {
  cat <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml "$1")</string>
    <string>src/index.ts</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$(xml "$REPO")</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$(xml "$HOME/.opencode/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin")</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>$(xml "$LOG")</string>
  <key>StandardErrorPath</key>
  <string>$(xml "$LOG")</string>
</dict>
</plist>
PLIST
}

install() {
  local node
  node="$(find_node)"
  [ -f "$REPO/.env" ] || echo "Warning: $REPO/.env does not exist yet, so the app will keep failing to start." >&2
  mkdir -p "$(dirname "$PLIST")" "$REPO/data"
  write_plist "$node" >"$PLIST.tmp"
  plutil -lint -s "$PLIST.tmp" || { rm -f "$PLIST.tmp"; fail "Could not write a valid $PLIST."; }
  unload
  mv "$PLIST.tmp" "$PLIST"
  launchctl bootstrap "$DOMAIN" "$PLIST"
  echo "Installed and started $LABEL."
  echo "Log: $LOG"
}

uninstall() {
  unload
  rm -f "$PLIST"
  echo "Stopped and removed $LABEL."
}

status() {
  [ -f "$PLIST" ] || { echo "$LABEL is not installed."; return 1; }
  loaded || { echo "$LABEL is installed but not loaded."; return 1; }
  echo "$LABEL is loaded."
  launchctl print "$DOMAIN/$LABEL" | grep -E '^[[:space:]](state|pid|last exit code) =' || true
  echo "Log: $LOG"
}

reload_ui() {
  local node
  node="$(find_node)"
  local file
  for file in \
    "$REPO/src/web/public/index.html" \
    "$REPO/src/web/public/styles.css" \
    "$REPO/src/web/public/app.js" \
    "$REPO/src/web/public/manifest.webmanifest" \
    "$REPO/assets/icon.svg"
  do
    [ -f "$file" ] || fail "Missing Web UI file: $file"
  done
  "$node" --check "$REPO/src/web/public/app.js"
  [ -f "$LOCK" ] || fail "Crosslister is not running ($LOCK not found)."
  local pid
  pid="$(tr -d '\r\n ' < "$LOCK")"
  [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null || fail "Crosslister is not running (stale PID in $LOCK)."
  local cmd
  cmd="$(/bin/ps -p "$pid" -o command= 2>/dev/null || true)"
  case "$cmd" in
    *"src/index.ts"* | *"$REPO"*) ;;
    *) fail "PID $pid in $LOCK does not appear to be Crosslister." ;;
  esac
  local cap_pid=""
  if [ -f "$UI_RELOAD_PID" ]; then
    cap_pid="$(tr -d '\r\n ' < "$UI_RELOAD_PID")"
  fi
  [ "$cap_pid" = "$pid" ] || fail "Running Crosslister (pid $pid) does not support hot UI reload yet. Restart it once when idle (scripts/launchd.sh install) to enable reload-ui."
  kill -USR2 "$pid"
  echo "Sent SIGUSR2 to Crosslister (pid $pid) to reload Web UI assets."
  echo "Log: $LOG"
}

case "${1:-}" in
  install | uninstall | status) "$1" ;;
  reload-ui) reload_ui ;;
  *)
    echo "Usage: scripts/launchd.sh install | uninstall | status | reload-ui" >&2
    exit 2
    ;;
esac
