#!/bin/bash
# Builds the Svelte 5 Web UI inside a temporary directory so node_modules never
# needs to exist in the runtime repository directory.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUILD_DIR="$(mktemp -d "${TMPDIR:-/tmp}/slack-crosslister-ui-build.XXXXXX")"

cleanup() {
  rm -rf "$BUILD_DIR"
}
trap cleanup EXIT

for file in \
  package.json \
  pnpm-lock.yaml \
  pnpm-workspace.yaml \
  .npmrc \
  vite.config.ts \
  svelte.config.js \
  tsconfig.json \
  tsconfig.ui.json
do
  [ -f "$REPO/$file" ] && cp "$REPO/$file" "$BUILD_DIR/$file"
done

mkdir -p "$BUILD_DIR/src/web"
cp -R "$REPO/src/web/ui" "$BUILD_DIR/src/web/ui"
cp "$REPO/src/web/types.ts" "$BUILD_DIR/src/web/types.ts"
mkdir -p "$BUILD_DIR/src/web/public"

(
  cd "$BUILD_DIR"
  pnpm install --frozen-lockfile
  pnpm run build:ui
)

[ -f "$BUILD_DIR/src/web/public/app.js" ] || { echo "Missing built app.js" >&2; exit 1; }
[ -f "$BUILD_DIR/src/web/public/styles.css" ] || { echo "Missing built styles.css" >&2; exit 1; }

cp "$BUILD_DIR/src/web/public/app.js" "$REPO/src/web/public/app.js"
cp "$BUILD_DIR/src/web/public/styles.css" "$REPO/src/web/public/styles.css"
node --check "$REPO/src/web/public/app.js"

echo "Isolated UI build complete. Outputs updated in src/web/public/ (no node_modules added to repo)."
