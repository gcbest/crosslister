#!/bin/bash
# Automatically renews the local Let's Encrypt certificate via lego DNS-01 and reloads Crosslister.
set -euo pipefail

LABEL="com.slack-crosslister.tls-renew"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
TLS_DIR="$REPO/data/tls"
LOG="$TLS_DIR/renew.log"
LOCK="$REPO/data/app.lock"
DOMAIN_SCOPE="gui/$(id -u)"

fail() {
  echo "$*" >&2
  exit 1
}

xml() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'
}

loaded() {
  launchctl print "$DOMAIN_SCOPE/$LABEL" >/dev/null 2>&1
}

unload() {
  loaded || return 0
  launchctl bootout "$DOMAIN_SCOPE/$LABEL" 2>/dev/null || true
  for _ in $(seq 1 15); do
    loaded || return 0
    sleep 1
  done
  fail "launchd did not unload $LABEL."
}

reload_app() {
  if [ -f "$LOCK" ]; then
    local pid
    pid="$(tr -d '\r\n ' < "$LOCK")"
    if [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null; then
      kill -HUP "$pid"
      echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) Sent SIGHUP to Crosslister (pid $pid)."
      return 0
    fi
  fi
  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) Crosslister is not running; new cert will be used on next start."
}

run_renew() {
  [ -f "$TLS_DIR/config.env" ] || fail "Missing $TLS_DIR/config.env"
  [ -f "$TLS_DIR/netlify.token" ] || fail "Missing $TLS_DIR/netlify.token"
  [ -f "$TLS_DIR/email.txt" ] || fail "Missing $TLS_DIR/email.txt"

  # shellcheck disable=SC1091
  source "$TLS_DIR/config.env"
  : "${TLS_DOMAIN:?TLS_DOMAIN must be set in $TLS_DIR/config.env}"
  : "${TLS_CERT_NAME:?TLS_CERT_NAME must be set in $TLS_DIR/config.env}"

  local lego_bin
  lego_bin="$(command -v lego 2>/dev/null || echo /opt/homebrew/bin/lego)"
  [ -x "$lego_bin" ] || fail "lego binary not found. Install with: brew install lego"

  export NETLIFY_TOKEN
  NETLIFY_TOKEN="$(tr -d '\r\n' < "$TLS_DIR/netlify.token")"
  local email
  email="$(tr -d '\r\n ' < "$TLS_DIR/email.txt")"

  "$lego_bin" run \
    --accept-tos \
    --email "$email" \
    --dns netlify \
    --dns.resolvers 1.1.1.1:53 \
    --domains "$TLS_DOMAIN" \
    --cert.name "$TLS_CERT_NAME" \
    --path "$TLS_DIR/lego" \
    --renew-days 30 \
    --deploy-hook "$REPO/scripts/renew-tls.sh reload"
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
    <string>/bin/bash</string>
    <string>$(xml "$REPO/scripts/renew-tls.sh")</string>
    <string>run</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$(xml "$REPO")</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key>
    <integer>4</integer>
    <key>Minute</key>
    <integer>17</integer>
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
  mkdir -p "$(dirname "$PLIST")" "$TLS_DIR"
  write_plist >"$PLIST.tmp"
  plutil -lint -s "$PLIST.tmp" || { rm -f "$PLIST.tmp"; fail "Could not write a valid $PLIST."; }
  unload
  mv "$PLIST.tmp" "$PLIST"
  launchctl bootstrap "$DOMAIN_SCOPE" "$PLIST"
  echo "Installed daily TLS renewal job $LABEL (runs daily at 04:17)."
  echo "Log: $LOG"
}

uninstall() {
  unload
  rm -f "$PLIST"
  echo "Removed $LABEL."
}

status() {
  [ -f "$PLIST" ] || { echo "$LABEL is not installed."; return 1; }
  loaded || { echo "$LABEL is installed but not loaded."; return 1; }
  echo "$LABEL is loaded."
  launchctl print "$DOMAIN_SCOPE/$LABEL" | grep -E '^[[:space:]](state|last exit code) =' || true
  echo "Log: $LOG"
}

case "${1:-}" in
  run) run_renew ;;
  reload) reload_app ;;
  install | uninstall | status) "$1" ;;
  *)
    echo "Usage: scripts/renew-tls.sh run | reload | install | uninstall | status" >&2
    exit 2
    ;;
esac
