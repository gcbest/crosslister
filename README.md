<img src="assets/icon.svg" width="64" height="64" alt="">

# slack-crosslister

Post photos in a Slack channel, approve the draft, and it gets listed on eBay and Mercari. When it sells on one, it is taken down from the other.

Runs on your Mac with Node 26 and **zero runtime dependencies**. No hosting, database or marketplace API: [OpenCode Browse](https://opencode.ai/product/browse) works in the Chrome you are already signed in to.

## Setup

**1. OpenCode Browse.** Needs [opencode](https://opencode.ai) 2.x.

1. Add the [browse extension](https://chromewebstore.google.com/detail/mfnicocicmmlkpjnaffgihfjhdgjkdjg) to Chrome.
2. Install the CLI and pair it: `curl -fsSL https://opencode.ai/browse/install | bash`, choosing OpenCode.
3. Run `opencode service restart`, so opencode's background server picks it up.
4. Check with `browse status`, and sign in to eBay and Mercari in that Chrome profile.

**2. Slack.**

1. Create a private channel for this.
2. At [api.slack.com/apps](https://api.slack.com/apps), choose *Create New App > From a manifest* and paste [slack-manifest.yaml](slack-manifest.yaml).
3. Under *Basic Information > App-Level Tokens*, create a token with `connections:write` (`xapp-...`).
4. Under *OAuth & Permissions*, install the app and copy the bot token (`xoxb-...`).
5. In the channel, run `/invite @crosslister`.

**3. Configure and run.**

```sh
cp .env.example .env    # fill in the two tokens and the channel ID
node src/index.ts
```

Set `OPENCODE_DRAFT_MODEL` to a model that accepts images (see `opencode models`). opencode's default model may not.

For a first run, keep `PUBLISH_MODE=draft` and set `AUTO_DELIST_DRY_RUN=true`. The Mac has to be awake: messages sent while it sleeps are not picked up.

## Using it

Post photos of one item, with a note if you like: `$45, slight scuff on back, heavy`. Then reply in the thread:

| Reply | What happens |
| --- | --- |
| `go`, `yes`, `y` | Lists it using `PUBLISH_MODE` |
| `go live`, `go draft` | Lists it that way. `go live` also publishes drafts saved earlier |
| `price 40`, `$40`, `title ...`, `description ...`, `condition good`, `brand ...`, `category ...`, `shipping small`, `flaws ...` | Edits the draft (even after listing). Chain them: `price 40, shipping heavy, go` or `price 35, update` |
| attach extra photo(s) | Appends them in order (before listing, included on `go`; after listing, pushed on `update`—or attach with `update` to push immediately) |
| `update`, `update ebay`, `update mercari` | Pushes draft edits and newly attached photos to the live or draft listing(s) on eBay/Mercari |
| `update <note>` | AI-edits the draft of an already-listed item and shows it before pushing |
| anything else | Before listing: applied to the draft by AI, then shown again. After listing: ignored unless you attach photos or start with `update` |
| `retry` | Tries again whatever failed (drafting, publishing, updating, or delisting) |
| `live <link>` | You published a draft yourself: watch that listing for a sale |
| `sold ebay`, `sold mercari` | Takes it off the other site |
| `sold`, `delist` | Takes it off both |
| `cancel` | Drops a draft |

In the channel itself: `status` (or `list`), `check sales`, `help`.

## Sales and delisting

Every `SALE_CHECK_INTERVAL_MINUTES`, sites with live listings are checked for sales. Drafts are not checked, so publish with `go live` or reply `live <link>`.

- A sale matching by item ID or link, or with the same title words and no rival, is acted on. Anything less certain is asked about once.
- Login pages, 2FA and CAPTCHAs are never worked around. The tab stays open and you get a ping; reply `retry` when done.
- Nothing is marked published or delisted unless the browser was really used.

Between the sale and the next check, someone could still buy the item on the other site. If both sell, you are told.

## How it works

- `src/app.ts` handles Slack messages, `publisher.ts` lists, `sales.ts` checks and delists, `matching.ts` decides what sold.
- `src/browser.ts` and `draft.ts` are the only parts that know about opencode. Swap them behind the interfaces in `types.ts`.
- All browser work goes through one queue, so jobs never collide in Chrome.
- `.opencode/agent/` limits opencode: the drafting agent has no shell, file or web tools, and the browser agent has only Browse tools. Pages it reads cannot make it run commands.
- Records are in `data/listings.json`, photos in `data/photos/`. Both stay on this Mac, but photos and item details do go to the model provider you use with opencode.
- Browse only reads uploads from temp folders, so photos are copied to one for each job.

## Development

```sh
npm ci               # typescript and @types/node, for type checking only
npm run typecheck
npm test
```
