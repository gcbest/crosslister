# Project Guidelines

## Restarting the Server
- **Always check that the Crosslister server is idle before restarting or stopping it** (e.g., before running `scripts/launchd.sh install`, `scripts/launchd.sh uninstall`, `launchctl`, or killing the `node src/index.ts` process).
- Verify all three before restarting:
  1. **Live state (`/api/state`)**: `queueSize === 0` and no listing has `status` in `drafting` / `publishing`, or any platform with `status` in `queued` / `publishing`, `update.status` in `queued` / `updating`, or `delist.status === "pending"`.
  2. **On-disk state (`data/listings.json`)**: zero listings match those same busy states.
  3. **Active processes**: no `opencode` / browser job for Crosslister is currently running.
- If anything is in progress, **do not restart the server**. Leave edits on disk, run syntax/typecheck/test checks safely, and let the user know to restart once the in-progress work finishes.

## Pushing Web UI Changes (No Restart Required)
- Changes limited to `src/web/public/*` and `assets/icon.svg` (that do not rely on new or changed backend API routes or fields) do **not** require restarting the server and are safe to push even while drafting, publishing, updating, or delisting jobs are active.
- Run `scripts/launchd.sh reload-ui` (or `npm run reload-ui`) to syntax-check `app.js`, reload the static assets in memory, and notify connected browsers via SSE (`ui_version`) to show the refresh banner.
- Any changes to `.ts` files or `.env` still follow the idle-check rules under **Restarting the Server** above.

## Verifying Visual UI Changes
- Before declaring visual changes to `src/web/public/*` done, run `npm run verify-ui` to render the app in headless Chrome against an isolated temp server and sample listing (never touches live data).
- It checks both mobile (`390x844`) and desktop (`1280x800`) viewports for console errors, horizontal overflow, clipped/overlapping photo tile buttons, crop button bounds, and the photo cropper overlay.
- Open and visually inspect the generated screenshots in `data/verify-ui/` (e.g., with `read_file`) to confirm layout and polish before reporting the change as ready.
