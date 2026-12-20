<img src="assets/icon.svg" width="64" height="64" alt="">

# slack-crosslister

Post photos in a Slack channel, approve the draft, and it gets listed across your enabled marketplaces (eBay, Mercari, Etsy, and extensible to more). Or post a link to something you already have listed on one of them, and it is copied to the others. When it sells on one, it is taken down from the rest.

Runs on your Mac with Node 26 and **zero runtime dependencies**. No hosting, database or marketplace API: [OpenCode Browse](https://opencode.ai/product/browse) works in the Chrome you are already signed in to.

## Setup

**1. OpenCode Browse.** Needs [opencode](https://opencode.ai) 2.x.

1. Add the [browse extension](https://chromewebstore.google.com/detail/mfnicocicmmlkpjnaffgihfjhdgjkdjg) to Chrome.
2. Install the CLI and pair it: `curl -fsSL https://opencode.ai/browse/install | bash`, choosing OpenCode.
3. Run `opencode service restart`, so opencode's background server picks it up.
4. Check with `browse status`, and sign in to the marketplaces you enable (e.g. eBay, Mercari, Etsy) in that Chrome profile.

**2. Slack (optional if using the Web UI).**

1. Create a private channel for this.
2. At [api.slack.com/apps](https://api.slack.com/apps), choose *Create New App > From a manifest* and paste [slack-manifest.yaml](slack-manifest.yaml).
3. Under *Basic Information > App-Level Tokens*, create a token with `connections:write` (`xapp-...`).
4. Under *OAuth & Permissions*, install the app and copy the bot token (`xoxb-...`).
5. In the channel, run `/invite @crosslister`.

You can run **Slack only**, **Web UI only** (no Slack app required), or **both together** sharing the same listings, browser queue, and sale checks.

**3. Mobile Web UI (optional).**

Enable the built-in mobile-first Web UI in `.env`:

```sh
WEB_ENABLED=true
WEB_PORT=3000
WEB_HOST=0.0.0.0
WEB_PASSWORD=choose-a-strong-password
```

- On startup, the app prints clickable local (`http://localhost:3000`) and home Wi-Fi LAN (`http://192.168.x.x:3000`) URLs.
- Open the LAN URL in Safari or Chrome on your phone (and tap **Add to Home Screen** for an app-like experience—zero apps to install).
- **Remote access from anywhere via `cloudflared`**:
  1. Set a strong `WEB_PASSWORD` in `.env` (protects all API, SSE, and photo routes with an HMAC-signed `HttpOnly` cookie and failed-login throttling). Optionally set `WEB_HOST=127.0.0.1` if you only want traffic to enter via the tunnel.
  2. Install Cloudflare Tunnel on your Mac (`brew install cloudflared`) and run a quick tunnel:
     ```sh
     cloudflared tunnel --url http://127.0.0.1:3000
     ```
     Or configure a named Cloudflare Tunnel (`cloudflared tunnel create ...`) on your own domain for a permanent URL.

**4. Configure and run.**

```sh
cp .env.example .env    # fill in the two tokens and the channel ID
node src/index.ts
```

Set `PLATFORMS` in `.env` to choose which marketplaces to list on and in what order (default: `ebay,mercari`; built-in options include `ebay`, `mercari`, `etsy`). Set `OPENCODE_DRAFT_MODEL` to a model that accepts images (see `opencode models`). opencode's default model may not.

Run `npm run check` to verify the setup: configuration, opencode and its agents, OpenCode Browse, and Slack access. It changes nothing, and exits with 1 if something has to be fixed. The same checks, minus Slack, run at every start and log what they find.

For a first run, keep `PUBLISH_MODE=draft` and set `AUTO_DELIST_DRY_RUN=true`: sales that are detected are only reported, while `sold`, `delist` and `retry` in a thread still work for real.

**5. Keep it running (optional).**

```sh
scripts/launchd.sh install      # start now, at login, and again after a crash
scripts/launchd.sh status
scripts/launchd.sh uninstall
```

Stop any copy running in a terminal first. The log is `data/app.log`. Run `install` again after moving this folder or changing Node, and to restart with a new `.env`.

Work only happens while the Mac is awake. Messages sent while it sleeps or the app is off are picked up afterwards: new posts, and replies to open listings. On the very first run, what is already in the channel is left alone.

## Using it

Post photos of one item, with a note if you like: `$45, slight scuff on back, heavy`. Then reply in the thread:

| Reply | What happens |
| --- | --- |
| `go`, `yes`, `y` | Lists it using `PUBLISH_MODE` |
| `go live`, `go draft`, `go etsy`, `go live etsy` | Lists it that way, or on one specific site (also works to add a newly enabled site to an older listing). `go live` also publishes drafts saved earlier |
| `price 40`, `$40`, `title ...`, `description ...`, `condition good`, `brand ...`, `category ...`, `shipping small`, `flaws ...` | Edits the draft (even after listing). Chain them: `price 40, shipping heavy, go` or `price 35, update` |
| `price ebay 48`, `mercari $42`, `etsy $50` | Sets the price on one site. `price 40` sets it everywhere again |
| `drop 5`, `drop 10%`, `drop ebay $3` | Lowers the price, on every site or one. Chain it: `drop 10%, update` |
| attach extra photo(s) | Appends them in order (before listing, included on `go`; after listing, pushed on `update`—or attach with `update` to push immediately) |
| `cover 3` | Makes photo 3 the first one |
| `remove photo 2` | Removes a photo. Several changes in one message (`cover 3, remove photo 1, update`) all count from the order before it |
| `update`, `update ebay`, `update mercari`, `update etsy` | Pushes draft edits and photo changes to the live or draft listing(s). New photos are added; after `cover` or `remove photo`, the site's photos are replaced by the full list |
| `update <note>` | AI-edits the draft of an already-listed item and shows it before pushing |
| anything else | Before listing: applied to the draft by AI, then shown again. After listing: ignored unless you attach photos or start with `update` |
| `retry` | Tries again whatever failed (drafting, importing a link, publishing, updating, or delisting) |
| `live <link>` | You published a draft yourself: watch that listing for a sale |
| `sold ebay`, `sold mercari`, `sold etsy` | Takes it off the other site(s) |
| `sold`, `delist`, `delist etsy` | Takes it off all sites, or off one specific site |
| `cancel` | Drops a draft |

In the channel itself: `status` (or `list`), `check sales`, `help`.

### Cross-listing something already listed

Post a link to one of your live eBay, Mercari, or Etsy listings in the channel, and it is cross-listed to your other enabled site(s):

| Post | What happens |
| --- | --- |
| `https://www.ebay.com/itm/123456789012` | Reads the listing, then lists it on your other enabled site(s) using `PUBLISH_MODE` |
| `crosslist <link> to etsy` | Cross-lists only to the named site(s) |
| `crosslist <link> live`, `<link> go draft` | The same, live or as a draft whatever `PUBLISH_MODE` says |
| `<link> price 40, shipping heavy` | Edits the copy first. The source keeps its own price (shown as `eBay: $45`); `update ebay` pushes edits there too |
| `<link> review` | Reads it and shows the details; nothing is listed until you reply `go` |
| `<link> mention the box is included` | Free text is applied by AI and shown first, like any AI edit |
| `crosslist <link>` with photos attached | Adds your photos after the listing's own |

eBay links from any eBay site (`/itm/...`), Mercari links (`/item/m...`), and Etsy links (`/listing/...`) work, with or without tracking parameters. The browser only reads the listing (title, description, price, condition, brand, category, shipping, flaws and the gallery photos); it changes nothing there. Then:

- The photos are downloaded from supported marketplace image servers only (`i.ebayimg.com`, `*.mercdn.net`, `i.etsystatic.com`, ...), over https, without any Slack token or cookie, size-capped and checked to really be images. Redirects to anywhere else are refused. Each target site uses up to its own photo limit (e.g. 24 on eBay, 12 on Mercari, 10 on Etsy).
- If the listing has sold or is gone, nothing is cross-listed. If Chrome needs you (login, CAPTCHA) or reading fails, you are told; reply `retry` to read it again and carry on, or `cancel`.
- Posting a link to an item that is already tracked (by item number or link) replies in the thread instead of adding it twice.
- After that it is an ordinary listing with both sites: sales on either are detected and the other is delisted, and every thread command works.

A photo post whose note merely mentions a listing link (`$40, same as <link> but blue`) is still a normal photo post; start it with `crosslist` to import instead.

## Sales and delisting

Every `SALE_CHECK_INTERVAL_MINUTES`, sites with live listings are checked for sales. Drafts are not checked, so publish with `go live` or reply `live <link>`.

- A sale matching by item ID or link, or with the same title words and no rival, is acted on. Anything less certain is asked about once.
- Login pages, 2FA and CAPTCHAs are never worked around. The tab stays open and you get a ping; reply `retry` when done.
- With `AUTO_DELIST_DRY_RUN=true` a detected sale is only reported. Commands in a thread are always carried out.
- Nothing is marked published or delisted unless the browser was really used.

Between the sale and the next check, someone could still buy the item on the other site. If both sell, you are told.

### Instant sale checks via Gmail IMAP (optional)

Rather than polling Chrome every 20 minutes, you can watch Gmail over IMAP `IDLE` so eBay and Mercari sold emails trigger an immediate single-site sale check (verified on the real site before delisting), and poll only rarely as a fallback:

1. Turn on 2-Step Verification on your Google account and create a 16-character App Password at [myaccount.google.com/apppasswords](https://myaccount.google.com/apppasswords).
2. *(Recommended)* Create a Gmail filter that applies a dedicated label (for example `crosslister-sold`) to eBay and Mercari sold emails so the app only ever watches that label.
3. Set `GMAIL_USER`, `GMAIL_APP_PASSWORD`, and optionally `GMAIL_MAILBOX=crosslister-sold` (defaults to `INBOX`) in `.env`.
4. Keep a slow fallback poll, for example `SALE_CHECK_INTERVAL_MINUTES=60`, as a safety net for an email that never arrives, gets filtered elsewhere, or triggers a check that fails. (`0` still turns polling off entirely.)
5. Run `npm run check` to verify the IMAP login and mailbox.

The watcher opens the mailbox read-only (`EXAMINE` + `BODY.PEEK`), never marks messages as read, starts from the newest UID on first run so old emails are never replayed, and catches up on emails that arrived while disconnected. Several sale emails at once trigger one check per site.

In a dedicated label, any email from eBay or Mercari triggers a check, whatever its subject (listing titles can contain words like "draft" or "watching"); the check confirms the sale on the site before anything is delisted. In `INBOX`, the subject must also read like a sale.

Gmail starts after Slack, in the background, so a slow mailbox or a network outage never holds up Slack. If the login is rejected (wrong or revoked app password) or the mailbox is missing, the watcher stops, the app posts one warning in the channel, and Slack and any polling carry on. Fix `.env` and restart.

Failed delists are retried every 5 minutes (up to 3 attempts), and a delist cut short by a restart is resumed on start-up, whether or not polling is on.

## How it works

- `src/platforms.ts` is the single registry of marketplaces (eBay, Mercari, Etsy). Adding another platform (such as Poshmark, Depop, or Grailed) is one declarative entry in `PLATFORM_REGISTRY`—commands, URL parsing, image host allowlists, photo limits, browser prompts, Gmail sale-email matching, publishing, updating, and delisting all read from it automatically.
- `src/app.ts` handles Slack messages, `publisher.ts` lists, `sales.ts` checks and delists, `matching.ts` decides what sold.
- `src/remote-images.ts` downloads the photos of a listing posted as a link, from marketplace image hosts only.
- `src/browser.ts` and `draft.ts` are the only parts that know about opencode. Swap them behind the interfaces in `types.ts`.
- `slack-socket.ts` receives messages live; after a reconnect or restart the app reads what it missed from the channel history.
- All browser work goes through one queue, so jobs never collide in Chrome.
- `.opencode/agent/` limits opencode: the drafting agent has no shell, file or web tools, and the browser agent has only Browse tools. Pages it reads cannot make it run commands.
- Records are in `data/listings.json`, photos in `data/photos/`. Both stay on this Mac, but photos and item details do go to the model provider you use with opencode.
- Browse only reads uploads from temp folders, so photos are copied to one for each job.

## Development

```sh
npm ci               # typescript and @types/node, for type checking only
npm run check        # is everything set up?
npm run typecheck
npm test
```
