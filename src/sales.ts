import { escapeSlack, formatPrice, listingTitle } from './messages.ts';
import { matchSoldItem, saleKey } from './matching.ts';
import type { JobQueue } from './queue.ts';
import type { ListingStore } from './store.ts';
import { otherPlatform, PLATFORM_NAMES, PLATFORMS } from './types.ts';
import type { BrowserAgent, DelistResult, Listing, Logger, Platform, Poster, SalesResult, SoldItem } from './types.ts';

export interface SalesDeps {
  store: ListingStore;
  queue: JobQueue;
  browser: BrowserAgent;
  post: Poster;
  log: Logger;
  dryRun: boolean;
}

/** Automatic retries of a delist that failed. Anything needing a human waits for the human. */
const MAX_DELIST_ATTEMPTS = 3;

export class SalesMonitor {
  readonly #deps: SalesDeps;
  readonly #delisting = new Set<string>();
  #checking = false;

  constructor(deps: SalesDeps) {
    this.#deps = deps;
  }

  /** Background tick: skips if a check is still queued or running, or nothing is live. */
  async tick(): Promise<void> {
    if (this.#checking) return;
    this.#checking = true;
    try {
      await this.#check();
    } finally {
      this.#checking = false;
    }
    await this.#retryFailedDelists();
  }

  async checkNow(): Promise<void> {
    const { post } = this.#deps;
    if (this.#checking) return post('A sale check is already queued or running.');
    if (this.#livePlatforms().length === 0) return post('No live listings to check.');
    this.#checking = true;
    try {
      await post('Checking sales...');
      const { lines } = await this.#check(true);
      await post(lines.length > 0 ? `Sale check done.\n${lines.join('\n')}` : 'Sale check done. No live listings to check.');
    } finally {
      this.#checking = false;
    }
  }

  #livePlatforms(): Platform[] {
    const listings = this.#deps.store.all();
    return PLATFORMS.filter((platform) => listings.some((listing) => listing.platforms[platform].status === 'published'));
  }

  async #check(manual = false): Promise<{ lines: string[] }> {
    const { store, queue, browser, log } = this.#deps;
    const lines: string[] = [];
    for (const platform of this.#livePlatforms()) {
      const name = PLATFORM_NAMES[platform];
      let result: SalesResult;
      try {
        result = await queue.run(() => browser.checkSales(platform));
      } catch (error) {
        result = { status: 'error', items: [], detail: error instanceof Error ? error.message : String(error) };
      }
      log(`sale check ${platform}: ${result.status}, ${result.items.length} item(s)`);
      const alertKey = `check:${platform}`;
      if (result.status !== 'ok') {
        const advice = result.status === 'needs_human' ? 'needs you in Chrome (the tab is still open)' : 'failed';
        const text = `${name} sale check ${advice}: ${escapeSlack(result.detail ?? 'no reason given')}`;
        lines.push(text);
        // Say it once until the check works again. A manual check reports it anyway.
        if (manual) await store.addAlert(alertKey);
        else await this.#alert(alertKey, `${text}\nSales on ${name} are not being watched until this works again.`);
        continue;
      }
      await store.clearAlert(alertKey);
      let matched = 0;
      for (const item of result.items) {
        if (await this.#processSoldItem(platform, item)) matched += 1;
      }
      lines.push(`${name}: ${result.items.length} recent sale(s), ${matched} new for tracked listings.`);
    }
    return { lines };
  }

  async #processSoldItem(platform: Platform, item: SoldItem): Promise<boolean> {
    const { store, dryRun } = this.#deps;
    const match = matchSoldItem(store.all(), platform, item);
    const key = saleKey(platform, item);
    const name = PLATFORM_NAMES[platform];

    if (match.kind === 'none') return false;
    if (match.kind === 'known') {
      // An exact match on a platform we delisted after selling elsewhere would be a double sale.
      const { listing, via } = match;
      if (via !== 'title' && listing.soldOn === otherPlatform(platform) && listing.platforms[platform].status === 'delisted') {
        await this.#doubleSale(listing, platform);
      }
      return false;
    }
    if (match.kind === 'ambiguous') {
      await this.#askAboutSale(platform, item, key, match.candidates, match.reason);
      return false;
    }
    const { listing, via } = match;
    if (listing.soldOn && listing.soldOn !== platform) {
      if (via === 'title') {
        await this.#askAboutSale(platform, item, key, [listing], `it was already sold on ${PLATFORM_NAMES[listing.soldOn]}`);
        return false;
      }
      await store.update(listing.id, (current) => markPlatformSold(current, platform));
      await this.#doubleSale(listing, platform);
      return true;
    }
    if (dryRun) {
      await this.#alert(
        `dryrun:${key}`,
        `Dry run: "${listingTitle(listing)}" sold on ${name} (matched by ${via}). ${this.#wouldDelist(listing, [otherPlatform(platform)])}`,
        listing.threadTs,
      );
      return true;
    }
    await this.#markSold(listing.id, platform, item, key);
    await this.#say(`"${listingTitle(listing)}" sold on ${name}!`, listing.threadTs);
    await this.#afterSale(listing.id, platform);
    return true;
  }

  // ---- Manual commands -------------------------------------------------------------------------

  /** `sold ebay` / `sold mercari` / `sold` (platform unknown: remove from both). */
  async soldCommand(listing: Listing, platform?: Platform): Promise<void> {
    const { post, dryRun } = this.#deps;
    if (listing.soldOn && platform && listing.soldOn !== platform) {
      return post(`Already recorded as sold on ${PLATFORM_NAMES[listing.soldOn]}.`, listing.threadTs);
    }
    const targets = platform ? [otherPlatform(platform)] : [...PLATFORMS];
    if (dryRun) return post(`Dry run: ${this.#wouldDelist(listing, targets)}`, listing.threadTs);
    if (platform) {
      await this.#markSold(listing.id, platform);
      await this.#resetDelists(listing.id);
      return this.#afterSale(listing.id, platform);
    }
    await this.#close(listing.id, 'sold');
  }

  async delistCommand(listing: Listing): Promise<void> {
    const { post, dryRun } = this.#deps;
    if (dryRun) return post(`Dry run: ${this.#wouldDelist(listing, [...PLATFORMS])}`, listing.threadTs);
    await this.#close(listing.id, 'delisted');
  }

  /** `retry` on a listing that still has to come down somewhere. */
  async retryDelists(listingId: string): Promise<void> {
    await this.#resetDelists(listingId);
    await this.delistOwed(listingId);
  }

  // ---- State changes ---------------------------------------------------------------------------

  async #resetDelists(listingId: string): Promise<void> {
    await this.#deps.store.update(listingId, (current) => {
      for (const platform of PLATFORMS) {
        const state = current.platforms[platform];
        if (state.delist) state.delist = { status: 'pending', attempts: 0 };
      }
    });
  }

  #markSold(listingId: string, platform: Platform, item?: SoldItem, key?: string): Promise<Listing> {
    return this.#deps.store.update(listingId, (current) => {
      markPlatformSold(current, platform);
      const sold = Date.parse(item?.soldAt ?? '');
      current.status = 'sold';
      current.soldOn = platform;
      current.soldAt ??= new Date(Number.isFinite(sold) ? sold : Date.now()).toISOString();
      if (key && !current.saleKeys.includes(key)) current.saleKeys.push(key);
      const state = current.platforms[platform];
      if (item?.url) state.url ??= item.url;
      if (item?.platformItemId) state.platformItemId ??= item.platformItemId;
      oweDelist(current, otherPlatform(platform));
    });
  }

  async #close(listingId: string, status: 'sold' | 'delisted'): Promise<void> {
    const listing = await this.#deps.store.update(listingId, (current) => {
      if (current.status !== 'sold') current.status = status;
      if (current.status === 'sold') current.soldAt ??= new Date().toISOString();
      for (const platform of PLATFORMS) oweDelist(current, platform);
    });
    const unsure = PLATFORMS.filter((platform) => mayBeOnSite(listing, platform));
    if (!PLATFORMS.some((platform) => listing.platforms[platform].delist)) {
      await this.#say(`Marked ${listing.status}. Nothing left to delist.`, listing.threadTs);
    }
    await this.#warnUnsure(listing, unsure);
    await this.retryDelists(listingId);
  }

  async #afterSale(listingId: string, platform: Platform): Promise<void> {
    const listing = this.#deps.store.get(listingId);
    if (!listing) return;
    const target = otherPlatform(platform);
    const name = PLATFORM_NAMES[target];
    const state = listing.platforms[target];
    if (mayBeOnSite(listing, target)) await this.#warnUnsure(listing, [target]);
    else if (!state.delist && state.status !== 'publishing') {
      await this.#say(`Marked sold on ${PLATFORM_NAMES[platform]}. Nothing to delist on ${name}.`, listing.threadTs);
    }
    await this.delistOwed(listingId);
  }

  /** A platform that failed or needed a human may still hold a listing nobody recorded. */
  async #warnUnsure(listing: Listing, platforms: Platform[]): Promise<void> {
    if (platforms.length === 0) return;
    const names = platforms.map((platform) => PLATFORM_NAMES[platform]).join(' and ');
    await this.#say(
      `<@${escapeSlack(listing.userId)}> I never confirmed the ${names} listing, so please check there and take it down yourself if it exists.`,
      listing.threadTs,
    );
  }

  /** Runs every delist this listing still owes, through the shared browser queue. */
  async delistOwed(listingId: string): Promise<void> {
    for (const platform of PLATFORMS) {
      if (this.#deps.store.get(listingId)?.platforms[platform].delist?.status === 'pending') {
        await this.#delist(listingId, platform);
      }
    }
  }

  async #delist(listingId: string, platform: Platform): Promise<void> {
    const { store, queue, browser, log, dryRun } = this.#deps;
    const lock = `${listingId}:${platform}`;
    if (this.#delisting.has(lock)) return;
    if (dryRun) {
      const listing = store.get(listingId);
      if (listing) await this.#say(`Dry run: ${this.#wouldDelist(listing, [platform])}`, listing.threadTs);
      return;
    }
    this.#delisting.add(lock);
    try {
      const result = await queue.run(async (): Promise<DelistResult | null> => {
        const listing = store.get(listingId);
        const state = listing?.platforms[platform];
        if (!listing || !state?.delist || state.status === 'sold' || state.status === 'delisted') return null;
        try {
          return await browser.delist(listing, platform);
        } catch (error) {
          return { status: 'error', detail: error instanceof Error ? error.message : String(error) };
        }
      });
      if (!result) return;
      log(`delist ${platform} ${listingId}: ${result.status}${result.detail ? ` (${result.detail})` : ''}`);
      const listing = await store.update(listingId, (current) => applyDelist(current, platform, result));
      const name = PLATFORM_NAMES[platform];
      const detail = result.detail ? `: ${escapeSlack(result.detail)}` : '';
      if (result.status === 'sold') {
        if (listing.soldOn && listing.soldOn !== platform) await this.#doubleSale(listing, platform);
        else await this.#say(`Not delisted: ${name} says it already has a buyer. Marked sold on ${name}.`, listing.threadTs);
      } else if (result.status === 'needs_human') {
        await this.#say(
          `<@${escapeSlack(listing.userId)}> ${name} is NOT delisted yet and needs you in Chrome${detail}\nReply "retry" once that is sorted.`,
          listing.threadTs,
        );
      } else if (result.status === 'error') {
        await this.#say(`${name} is NOT delisted yet${detail}\nReply "retry" to try again now.`, listing.threadTs);
      } else {
        const verb = result.status === 'already_gone' ? 'was already gone' : 'is delisted';
        await this.#say(`"${listingTitle(listing)}" ${verb} on ${name}.`, listing.threadTs);
      }
    } catch (error) {
      log(`delist ${platform} ${listingId} did not run: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.#delisting.delete(lock);
    }
  }

  async #retryFailedDelists(): Promise<void> {
    const { store, dryRun } = this.#deps;
    if (dryRun) return;
    for (const listing of store.all()) {
      for (const platform of PLATFORMS) {
        const { delist } = listing.platforms[platform];
        if (!delist || delist.status === 'needs_human' || delist.attempts >= MAX_DELIST_ATTEMPTS) continue;
        await this.#delist(listing.id, platform);
      }
    }
  }

  // ---- Alerts ----------------------------------------------------------------------------------

  async #askAboutSale(platform: Platform, item: SoldItem, key: string, candidates: Listing[], reason: string): Promise<void> {
    const name = PLATFORM_NAMES[platform];
    const sale = `"${escapeSlack(item.title)}" sold on ${name}${item.url ? ` (${escapeSlack(item.url)})` : ''}`;
    const only = candidates.length === 1 ? candidates[0] : undefined;
    const text = only
      ? `${sale}. Is it this listing? I did not delist anything because ${reason}. Reply "sold ${platform}" here if it is.`
      : `${sale}, but I can't tell which listing it is (${reason}), so nothing was delisted:\n${candidates
          .map((listing) => `- ${listingTitle(listing)}${listing.draft ? ` ${formatPrice(listing.draft.price)}` : ''}`)
          .join('\n')}\nReply "sold ${platform}" in the right listing's thread.`;
    await this.#alert(`ambiguous:${key}`, text, only?.threadTs);
  }

  #doubleSale(listing: Listing, platform: Platform): Promise<void> {
    return this.#alert(
      `double:${listing.id}`,
      `<@${escapeSlack(listing.userId)}> "${listingTitle(listing)}" looks sold on BOTH sites (also on ${PLATFORM_NAMES[platform]}). Please cancel one order.`,
      listing.threadTs,
    );
  }

  /** Posts an alert once per key. If the post fails, it is tried again next time. */
  async #alert(key: string, text: string, threadTs?: string): Promise<void> {
    if (!(await this.#deps.store.addAlert(key))) return;
    try {
      await this.#deps.post(text, threadTs);
    } catch (error) {
      await this.#deps.store.clearAlert(key);
      throw error;
    }
  }

  /** A notification that must not get in the way of the work: losing it is better than not delisting. */
  async #say(text: string, threadTs?: string): Promise<void> {
    try {
      await this.#deps.post(text, threadTs);
    } catch (error) {
      this.#deps.log(`Slack post failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  #wouldDelist(listing: Listing, targets: Platform[]): string {
    const names = targets.filter((platform) => isOnSite(listing, platform)).map((platform) => PLATFORM_NAMES[platform]);
    const text = names.length > 0 ? `Would delist it on ${names.join(' and ')}.` : 'Nothing to delist.';
    this.#deps.log(`dry run ${listing.id}: ${text}`);
    return text;
  }
}

function isOnSite(listing: Listing, platform: Platform): boolean {
  const { status } = listing.platforms[platform];
  return status === 'published' || status === 'draft';
}

function mayBeOnSite(listing: Listing, platform: Platform): boolean {
  const { status, attempts, delist } = listing.platforms[platform];
  return !delist && attempts > 0 && (status === 'needs_human' || status === 'error');
}

/** A failed "go live" keeps its saved draft's URL, so it can still be taken down. */
function oweDelist(listing: Listing, platform: Platform): void {
  const state = listing.platforms[platform];
  const hasUrl = Boolean(state.url) && (state.status === 'needs_human' || state.status === 'error');
  if (isOnSite(listing, platform) || hasUrl) state.delist ??= { status: 'pending', attempts: 0 };
}

function markPlatformSold(listing: Listing, platform: Platform): void {
  const state = listing.platforms[platform];
  state.status = 'sold';
  state.updatedAt = new Date().toISOString();
  delete state.delist;
  delete state.update;
}

function applyDelist(listing: Listing, platform: Platform, result: DelistResult): void {
  const state = listing.platforms[platform];
  if (result.status === 'sold') {
    markPlatformSold(listing, platform);
    listing.soldOn ??= platform;
    listing.soldAt ??= new Date().toISOString();
    listing.status = 'sold';
  } else if (result.status === 'delisted' || result.status === 'already_gone') {
    state.status = 'delisted';
    state.delistedAt = state.updatedAt = new Date().toISOString();
    delete state.delist;
    delete state.update;
    if (!listing.delistedFrom.includes(platform)) listing.delistedFrom.push(platform);
  } else {
    state.delist = { status: result.status, attempts: (state.delist?.attempts ?? 0) + 1, detail: result.detail };
  }
}
