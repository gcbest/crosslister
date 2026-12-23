# Project Guidelines

## Restarting the Server
- **Always check that the Crosslister server is idle before restarting or stopping it** (e.g., before running `scripts/launchd.sh install`, `scripts/launchd.sh uninstall`, `launchctl`, or killing the `node src/index.ts` process).
- Verify all three before restarting:
  1. **Live state (`/api/state`)**: `queueSize === 0` and no listing has `status` in `drafting` / `publishing`, or any platform with `status` in `queued` / `publishing`, `update.status` in `queued` / `updating`, or `delist.status === "pending"`.
  2. **On-disk state (`data/listings.json`)**: zero listings match those same busy states.
  3. **Active processes**: no `opencode` / browser job for Crosslister is currently running.
- If anything is in progress, **do not restart the server**. Leave edits on disk, run syntax/typecheck/test checks safely, and let the user know to restart once the in-progress work finishes.
