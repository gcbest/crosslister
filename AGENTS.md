# Project Guidelines

## Restarting the Server
- **Always check that the Crosslister server is idle before restarting or stopping it** (e.g., before running `scripts/launchd.sh install`, `scripts/launchd.sh uninstall`, `launchctl`, or killing the `node src/index.ts` process).
- Verify all three before restarting:
  1. **Live state (`/api/state`)**: `queueSize === 0` and no listing has `status` in `drafting` / `publishing`, or any platform with `status` in `queued` / `publishing`, `update.status` in `queued` / `updating`, or `delist.status === "pending"`.
  2. **On-disk state (`data/listings.json`)**: zero listings match those same busy states.
  3. **Active processes**: no `opencode` / browser job for Crosslister is currently running.
- If anything is in progress, **do not restart the server**. Leave edits on disk, run syntax/typecheck/test checks safely, and let the user know to restart once the in-progress work finishes.

## Svelte 5 Web UI (`src/web/ui/`)
- The Web UI is written in modular **Svelte 5 (strict runes-only mode: `compilerOptions: { runes: true }`) + TypeScript** under `src/web/ui/` (components, `.svelte.ts` runes stores, pure utilities in `src/web/ui/lib/`, and shared API types in `src/web/types.ts`).
- Do **not** edit the compiled bundle files `src/web/public/app.js` or `src/web/public/styles.css` directly. Edit source files in `src/web/ui/` and run `pnpm run build:ui` (or `pnpm run build:ui:isolated` to build in a temp dir without keeping `node_modules` in the repo). Vite emits single-entry `app.js` and `styles.css` into `src/web/public/` while preserving `index.html`, `manifest.webmanifest`, `offline.html`, and `sw.js`.
- Use `pnpm run dev:ui` for watch builds while iterating, and `pnpm run check:ui` (`svelte-check --tsconfig ./tsconfig.ui.json`) to type-check Svelte components and UI TypeScript (keep 0 errors and 0 warnings).
- Model mutually exclusive top-level screens with the single `appState.screen` union (`'booting' | 'offline' | 'login' | 'app'`) rather than overlapping booleans, and populate snapshot data before switching to `'app'`.

## Pushing Web UI Changes (No Restart Required)
- Changes limited to `src/web/ui/*`, `src/web/public/*`, and `assets/icon.svg` (that do not rely on new or changed backend API routes or fields) do **not** require restarting the server and are safe to push even while drafting, publishing, updating, or delisting jobs are active.
- Run `pnpm run reload-ui` (which runs `pnpm run build:ui && scripts/launchd.sh reload-ui`) to rebuild, syntax-check `app.js`, reload the static assets in memory, and notify connected browsers via SSE (`ui_version`) to show the refresh banner.
- Any changes to backend `.ts` files or `.env` still follow the idle-check rules under **Restarting the Server** above.

## Verifying Visual UI Changes
- Before declaring visual changes to the Web UI done, run `pnpm run verify-ui` (builds the UI and renders it in headless Chrome against an isolated temp server and sample listing; never touches live data).
- It checks both mobile (`390x844`) and desktop (`1280x800`) viewports for console errors, horizontal overflow, clipped/overlapping photo tile buttons, crop button bounds, and the photo cropper overlay, as well as password-protected login and authenticated reload with delayed `/api/state` (asserting no login/offline flash or overlapping screens).
- Open and visually inspect the generated screenshots in `data/verify-ui/` (e.g., with `read_file`) to confirm layout and polish before reporting the change as ready.
