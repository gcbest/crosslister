<img src="assets/icon.svg" width="64" height="64" alt="">

# crosslister

Upload photos in the mobile-first Web UI, review and approve the AI-written draft, and list it across your enabled marketplaces (eBay, Mercari, Etsy, and extensible to more). Or paste a link to something you already have listed on one of them, and copy it to the others. When it sells on one, it is automatically taken down from the rest.

Runs locally on your Mac with Node 26 and **zero runtime dependencies**. No hosting, database, or marketplace API: [OpenCode Browse](https://opencode.ai/product/browse) works in the Chrome you are already signed in to.

## Setup

**1. OpenCode Browse.** Needs [opencode](https://opencode.ai) 2.x.

1. Add the [browse extension](https://chromewebstore.google.com/detail/mfnicocicmmlkpjnaffgihfjhdgjkdjg) to Chrome.
2. Install the CLI and pair it: `curl -fsSL https://opencode.ai/browse/install | bash`, choosing OpenCode.
3. Run `opencode service restart`, so opencode's background server picks it up.
4. Check with `browse status`, and sign in to the marketplaces you enable (e.g. eBay, Mercari, Etsy) in that Chrome profile.

**2. Configure and run.**

```sh
cp .env.example .env
node src/index.ts
```

- On startup, the app prints clickable local (`http://localhost:3000`) and LAN (`http://192.168.x.x:3000`) URLs.
- Open the LAN URL in Safari or Chrome on your phone (and tap **Add to Home Screen** for an app-like experience).
- Set `PLATFORMS` in `.env` to choose which marketplaces to list on and in what order (default: `ebay,mercari`; built-in options include `ebay`, `mercari`, `etsy`).
- Set `OPENCODE_DRAFT_MODEL` to a model that accepts images (see `opencode models`), or a comma-separated escalation list (e.g. free model first, falling back to paid on error). opencode's default model may not accept images.
- **Remote access via Tailscale or `cloudflared`**:
  1. Set a strong `WEB_PASSWORD` in `.env` (protects all API, SSE, and photo routes with an HMAC-signed `HttpOnly` cookie and failed-login throttling). Optionally set `WEB_HOST=127.0.0.1` if you only want traffic to enter via a local tunnel.
  2. Access over Tailscale or run a Cloudflare Tunnel (`brew install cloudflared`):
     ```sh
     cloudflared tunnel --url http://127.0.0.1:3000
     ```

Run `pnpm run check` to verify the setup: configuration, opencode and its agents, OpenCode Browse, Web UI posture, and optional Gmail IMAP. It changes nothing, and exits with 1 if something has to be fixed. Local checks also run at every start and log what they find.

For a first run, keep `PUBLISH_MODE=draft` and set `AUTO_DELIST_DRY_RUN=true`: detected sales are only reported, while manual `sold`, `delist`, and `retry` actions still work for real.

**3. Keep it running (optional).**

```sh
scripts/launchd.sh install      # start now, at login, and again after a crash
scripts/launchd.sh status
scripts/launchd.sh reload-ui    # hot-reload Web UI files without restarting
scripts/launchd.sh uninstall
```

Stop any copy running in a terminal first. The log is `data/app.log`. Run `install` again after moving this folder or changing Node, and to restart with a new `.env`. Pure Web UI edits (`src/web/public/*` and `assets/icon.svg`) can be pushed with `reload-ui` (or `pnpm run reload-ui`) without interrupting active jobs.

## Using it

From the Web UI, upload photos of one item (with an optional note like `$45, slight scuff on back, heavy`), edit the draft directly in the form or with quick commands, pick which marketplaces to target, and publish as drafts or live. When creating a draft from photos, Crosslister searches eBay's recently sold listings in Chrome for the closest comparable item, uses it to guide the draft (adapting similar values for other sites), and displays the eBay comp link alongside the draft.

The listing command box also accepts quick text commands and free-text AI edits:

| Command | What happens |
| --- | --- |
| `go`, `yes`, `y` | Lists it using `PUBLISH_MODE` |
| `go live`, `go draft`, `go etsy`, `go live etsy` | Lists it that way, or on one or more specific sites. `go live` also publishes drafts saved earlier |
| `price 40`, `$40`, `title ...`, `description ...`, `condition good`, `brand ...`, `category ...`, `shipping small`, `flaws ...` | Edits the draft (even after listing). Chain them: `price 40, shipping heavy, go` or `price 35, update` |
| `price ebay 48`, `mercari $42`, `etsy $50` | Sets the price on one site. `price 40` sets it everywhere again |
| `drop 5`, `drop 10%`, `drop ebay $3` | Lowers the price, on every site or one. Chain it: `drop 10%, update` |
| `cover 3` | Makes photo 3 the first one |
| `remove photo 2` | Removes a photo. Several changes in one message (`cover 3, remove photo 1, update`) all count from the order before it |
| `update`, `update ebay`, `update mercari`, `update etsy` | Pushes draft edits and photo changes to the live or draft listing(s). New photos are added; after `cover` or `remove photo`, the site's photos are replaced by the full list |
| `update <note>` or free text | AI-edits the draft and shows it before pushing |
| `retry` | Tries again whatever failed (drafting, importing a link, publishing, updating, or delisting) |
| `live <link>` | You published a draft yourself: watch that listing for a sale |
| `sold ebay`, `sold mercari`, `sold etsy` | Takes it off the other site(s) |
| `sold`, `delist`, `delist etsy` | Takes it off all sites, or off one specific site |
| `cancel` | Drops a draft |

### Cross-listing something already listed

In the **+ New → Import Link** tab, paste a link to one of your live eBay (`/itm/...`), Mercari (`/item/m...`), or Etsy (`/listing/...`) listings, choose target site(s), optional mode (`draft` / `live`), optional review hold, and any extra photos or inline edits.

- The browser only reads the listing (title, description, price, condition, brand, category, shipping, flaws, and gallery photos); it changes nothing on the source site.
- Photos are downloaded from supported marketplace image servers only (`i.ebayimg.com`, `*.mercdn.net`, `i.etsystatic.com`, ...), over https, without cookies or tokens, size-capped and verified by magic bytes. Redirects elsewhere are refused. Each target site uses up to its own photo limit (e.g. 24 on eBay, 12 on Mercari, 10 on Etsy).
- If the listing has sold or is gone, nothing is cross-listed. If Chrome needs you (login, CAPTCHA) or reading fails, it is shown in the UI; click **Retry** when done, or **Cancel**.

## Sales and delisting

Every `SALE_CHECK_INTERVAL_MINUTES`, sites with live listings are checked for sales (or click **Check Sales** anytime). Drafts are not checked, so publish with `go live` or `live <link>`.

- A sale matching by item ID or link, or with the same title words and no rival, is acted on. Anything less certain is flagged once in the activity feed.
- Login pages, 2FA, and CAPTCHAs are never worked around. The tab stays open and the listing shows `needs_human`; run `retry` when done.
- With `AUTO_DELIST_DRY_RUN=true`, a detected sale is only reported. Manual commands are always carried out.
- Nothing is marked published or delisted unless the browser was really used.

### Instant sale checks via Gmail IMAP (optional)

Rather than polling Chrome every 20 minutes, you can watch Gmail over IMAP `IDLE` so marketplace sold emails trigger an immediate single-site sale check (verified on the real site before delisting), and poll only rarely as a fallback:

1. Turn on 2-Step Verification on your Google account and create a 16-character App Password at [myaccount.google.com/apppasswords](https://myaccount.google.com/apppasswords).
2. *(Recommended)* Create a Gmail filter that applies a dedicated label (for example `crosslister-sold`) to marketplace sold emails so the app only ever watches that label.
3. Set `GMAIL_USER`, `GMAIL_APP_PASSWORD`, and optionally `GMAIL_MAILBOX=crosslister-sold` (defaults to `INBOX`) in `.env`.
4. Keep a slow fallback poll, for example `SALE_CHECK_INTERVAL_MINUTES=60` or fixed daily times like `SALE_CHECK_TIMES=00:00,08:00,16:00`, as a safety net (`SALE_CHECK_INTERVAL_MINUTES=0` with `SALE_CHECK_TIMES` empty turns polling off entirely).
5. Run `pnpm run check` to verify the IMAP login and mailbox.

The watcher opens the mailbox read-only (`EXAMINE` + `BODY.PEEK`), never marks messages as read, starts from the newest UID on first run so old emails are never replayed, and catches up on emails that arrived while disconnected.

Failed delists are retried every 5 minutes (up to 3 attempts), and a delist cut short by a restart is resumed on start-up, whether or not polling is on.

## How it works

- `src/platforms.ts` is the single registry of marketplaces (eBay, Mercari, Etsy). Adding another platform (such as Poshmark, Depop, or Grailed) is one declarative entry in `PLATFORM_REGISTRY`—commands, URL parsing, image host allowlists, photo limits, browser prompts, Gmail sale-email matching, publishing, updating, and delisting all read from it automatically.
- `src/app.ts` orchestrates listings and commands, `src/web/server.ts` serves the mobile PWA and SSE stream, `src/publisher.ts` lists and updates, `src/sales.ts` checks and delists, and `src/matching.ts` decides what sold.
- `src/remote-images.ts` downloads the photos of a listing imported from a link, from marketplace image hosts only.
- `src/browser.ts` and `src/draft.ts` are the only parts that know about opencode. Swap them behind the interfaces in `src/types.ts`.
- All browser work goes through one queue (`src/queue.ts`), so jobs never collide in Chrome.
- `.opencode/agent/` limits opencode: the drafting agent has no shell, file, or web tools, and the browser agent has only Browse tools. Pages it reads cannot make it run commands.
- Records are in `data/listings.json`, activity in `data/activity.json`, and photos in `data/photos/`. Everything stays on this Mac, though photos and item details are sent to the model provider configured in opencode.
- Browse only reads uploads from temp folders, so photos are staged in `/tmp` for each job.

## Development

```sh
pnpm ci                  # pnpm install --frozen-lockfile (devDependencies only)
pnpm run check           # is everything set up?
pnpm run typecheck
pnpm test
pnpm run audit           # check devDependencies for known vulnerabilities
pnpm run build:ui:isolated # build UI in a temp dir so node_modules stays out of the repo
```
