import { escapeSlack, formatPrice, listingTitle } from './messages.ts';
import { matchSoldItem, saleKey } from './matching.ts';
import {
  ALL_PLATFORMS,
  DEFAULT_PLATFORMS,
  formatPlatformList,
  listingPlatforms,
  otherPlatforms,
  PLATFORM_NAMES,
} from './platforms.ts';
import type { JobQueue } from './queue.ts';
import type { ListingStore } from './store.ts';
import { priceForPlatform } from './types.ts';
import type { BrowserAgent, DelistResult, Listing, Logger, Platform, Poster, SalesResult, SoldItem } from './types.ts';

export interface SalesDeps {
  store: ListingStore;
  queue: JobQueue;
  browser: BrowserAgent;
  post: Poster;
  log: Logger;
  /** Preferred platform order for checking and reporting. */
  platforms?: readonly Platform[];
  /** Holds back automatic delisting. What the user asks for in a thread is always done. */
  dryRun: boolean;
}

/** Automatic retries of a delist that failed. Anything needing a human waits for the human. */
const MAX_DELIST_ATTEMPTS = 3;

export class SalesMonitor {
  readonly #deps: SalesDeps;
  readonly #platforms: readonly Platform[];
  readonly #delisting = new Set<string>();
  readonly #pendingPlatforms = new Set<Platform>();
  #checking = false;
  #retrying = false;

  constructor(deps: SalesDeps) {
    this.#deps = deps;
    this.#platforms = deps.platforms ?? DEFAULT_PLATFORMS;
  }

  /** Background tick: skips if a check is still queued or running, or nothing is live. */
  async tick(): Promise<void> {
    if (this.#checking) return;
    await this.#runCheck(false);
    await this.retryFailedDelists();
  }

  /**
   * Checks one platform right away (for an instant sale email trigger).
   * If a check is already running, queues this platform so the trigger is never dropped.
   */
  async checkPlatform(platform: Platform): Promise<void> {
    if (!this.#livePlatforms().includes(platform)) return;
    if (this.#checking) {
      this.#pendingPlatforms.add(platform);
      return;
    }
    await this.#runCheck(false, [platform]);
    await this.retryFailedDelists();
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
      await this.#drainPending();
    } finally {
      this.#checking = false;
    }
  }

  async #runCheck(manual: boolean, only?: readonly Platform[]): Promise<void> {
    this.#checking = true;
    try {
      await this.#check(manual, only);
      await this.#drainPending();
    } finally {
      this.#checking = false;
    }
  }

  async #drainPending(): Promise<void> {
    while (this.#pendingPlatforms.size > 0) {
      const batch = [...this.#pendingPlatforms];
      this.#pendingPlatforms.clear();
      await this.#check(false, batch);
    }
  }

  #orderedPlatforms(): Platform[] {
    return [...this.#platforms, ...ALL_PLATFORMS.filter((platform) => !this.#platforms.includes(platform))];
  }

  #livePlatforms(only?: readonly Platform[]): Platform[] {
    const listings = this.#deps.store.all();
    const ordered = this.#orderedPlatforms();
    const candidates = only ? ordered.filter((platform) => only.includes(platform)) : ordered;
    return candidates.filter((platform) => listings.some((listing) => listing.platforms[platform]?.status === 'published'));
  }

  async #check(manual = false, only?: readonly Platform[]): Promise<{ lines: string[] }> {
    const { store, queue, browser, log } = this.#deps;
    const lines: string[] = [];
    for (const platform of this.#livePlatforms(only)) {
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
      if (via !== 'title' && listing.soldOn && listing.soldOn !== platform && listing.platforms[platform]?.status === 'delisted') {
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
      const updated = await store.update(listing.id, (current) => markPlatformSold(current, platform));
      await this.#doubleSale(updated, platform);
      return true;
    }
    if (dryRun) {
      // Counted as new only the first time, like a real sale would be.
      const targets = otherPlatforms(platform, listingPlatforms(listing, this.#platforms));
      return this.#alert(
        `dryrun:${key}`,
        `Dry run: "${listingTitle(listing)}" sold on ${name} (matched by ${via}). ${this.#wouldDelist(listing, targets)}`,
        listing.threadTs,
      );
    }
    await this.#markSold(listing.id, platform, item, key);
    await this.#say(`"${listingTitle(listing)}" sold on ${name}!`, listing.threadTs);
    await this.#afterSale(listing.id, platform);
    return true;
  }

  // ---- Manual commands -------------------------------------------------------------------------

  /** `sold ebay` / `sold mercari` / `sold etsy` / `sold` (platform unknown: remove from every site). */
  async soldCommand(listing: Listing, platform?: Platform): Promise<void> {
    const { post } = this.#deps;
    if (listing.soldOn && platform && listing.soldOn !== platform) {
      return post(`Already recorded as sold on ${PLATFORM_NAMES[listing.soldOn]}.`, listing.threadTs);
    }
    if (platform) {
      await this.#markSold(listing.id, platform);
      await this.#resetDelists(listing.id);
      return this.#afterSale(listing.id, platform);
    }
    await this.#close(listing.id, 'sold');
  }

  /** `delist` (every site) or `delist <platform>` (only that site). */
  async delistCommand(listing: Listing, platform?: Platform): Promise<void> {
    if (!platform) return this.#close(listing.id, 'delisted');
    if (!listing.platforms[platform]) {
      return this.#say(`${PLATFORM_NAMES[platform]} is not on this listing.`, listing.threadTs);
    }
    const updated = await this.#deps.store.update(listing.id, (current) => {
      oweDelist(current, platform);
      const state = current.platforms[platform];
      if (state?.delist) state.delist = { status: 'pending', attempts: 0, manual: true };
    });
    if (mayBeOnSite(updated, platform)) await this.#warnUnsure(updated, [platform]);
    else if (!updated.platforms[platform]?.delist) {
      await this.#say(`Nothing to delist on ${PLATFORM_NAMES[platform]}.`, updated.threadTs);
    }
    await this.delistOwed(listing.id);
  }

  /** `retry` on a listing that still has to come down somewhere. */
  async retryDelists(listingId: string): Promise<void> {
    await this.#resetDelists(listingId);
    await this.delistOwed(listingId);
  }

  // ---- State changes ---------------------------------------------------------------------------

  /** The user wants these done now. */
  async #resetDelists(listingId: string): Promise<void> {
    await this.#deps.store.update(listingId, (current) => {
      for (const platform of listingPlatforms(current, this.#platforms)) {
        const state = current.platforms[platform];
        if (state?.delist) state.delist = { status: 'pending', attempts: 0, manual: true };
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
      const state = current.platforms[platform]!;
      if (item?.url) state.url ??= item.url;
      if (item?.platformItemId) state.platformItemId ??= item.platformItemId;
      for (const other of otherPlatforms(platform, listingPlatforms(current, this.#platforms))) {
        oweDelist(current, other);
      }
    });
  }

  async #close(listingId: string, status: 'sold' | 'delisted'): Promise<void> {
    const listing = await this.#deps.store.update(listingId, (current) => {
      if (current.status !== 'sold') current.status = status;
      if (current.status === 'sold') current.soldAt ??= new Date().toISOString();
      for (const platform of listingPlatforms(current, this.#platforms)) oweDelist(current, platform);
    });
    const tracked = listingPlatforms(listing, this.#platforms);
    const unsure = tracked.filter((platform) => mayBeOnSite(listing, platform));
    if (!tracked.some((platform) => listing.platforms[platform]?.delist)) {
      await this.#say(`Marked ${listing.status}. Nothing left to delist.`, listing.threadTs);
    }
    await this.#warnUnsure(listing, unsure);
    await this.retryDelists(listingId);
  }

  async #afterSale(listingId: string, platform: Platform): Promise<void> {
    const listing = this.#deps.store.get(listingId);
    if (!listing) return;
    const others = otherPlatforms(platform, listingPlatforms(listing, this.#platforms));
    const unsure = others.filter((other) => mayBeOnSite(listing, other));
    await this.#warnUnsure(listing, unsure);
    const hasWork = others.some((other) => Boolean(listing.platforms[other]?.delist) || listing.platforms[other]?.status === 'publishing');
    if (!hasWork && unsure.length === 0) {
      const where = others.length > 0 ? ` on ${formatPlatformList(others, 'or')}` : '';
      await this.#say(`Marked sold on ${PLATFORM_NAMES[platform]}. Nothing to delist${where}.`, listing.threadTs);
    }
    await this.delistOwed(listingId);
  }

  /** A platform that failed or needed a human may still hold a listing nobody recorded. */
  async #warnUnsure(listing: Listing, platforms: Platform[]): Promise<void> {
    if (platforms.length === 0) return;
    await this.#say(
      `<@${escapeSlack(listing.userId)}> I never confirmed the ${formatPlatformList(platforms)} listing, so please check there and take it down yourself if it exists.`,
      listing.threadTs,
    );
  }

  /** Runs every delist this listing still owes, through the shared browser queue. */
  async delistOwed(listingId: string): Promise<void> {
    const current = this.#deps.store.get(listingId);
    if (!current) return;
    for (const platform of listingPlatforms(current, this.#platforms)) {
      if (this.#deps.store.get(listingId)?.platforms[platform]?.delist?.status === 'pending') {
        await this.#delist(listingId, platform);
      }
    }
  }

  async #delist(listingId: string, platform: Platform): Promise<void> {
    const { store, queue, browser, log, dryRun } = this.#deps;
    const lock = `${listingId}:${platform}`;
    if (this.#delisting.has(lock)) return;
    if (dryRun && !store.get(listingId)?.platforms[platform]?.delist?.manual) {
      const listing = store.get(listingId);
      // Said once: the same owed delist can come up again later.
      if (listing) {
        await this.#alert(`dryrun-delist:${listingId}:${platform}`, `Dry run: ${this.#wouldDelist(listing, [platform])}`, listing.threadTs);
      }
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

  /**
   * Runs every delist still owed: ones that failed (up to a limit) and ones a crash or restart left
   * pending. Anything needing a human waits for the human. A dry run only finishes what the user
   * asked for and that was never tried; it never retries a failure by itself.
   */
  async retryFailedDelists(): Promise<void> {
    if (this.#retrying) return;
    this.#retrying = true;
    try {
      const { store, dryRun } = this.#deps;
      for (const listing of store.all()) {
        for (const platform of listingPlatforms(listing, this.#platforms)) {
          const delist = store.get(listing.id)?.platforms[platform]?.delist; // fresh: an earlier delist may have changed it
          if (!delist || delist.status === 'needs_human' || delist.attempts >= MAX_DELIST_ATTEMPTS) continue;
          if (dryRun && !(delist.manual && delist.status === 'pending')) continue;
          await this.#delist(listing.id, platform);
        }
      }
    } finally {
      this.#retrying = false;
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
          .map((listing) => `- ${listingTitle(listing)}${listing.draft ? ` ${formatPrice(priceForPlatform(listing.draft, platform))}` : ''}`)
          .join('\n')}\nReply "sold ${platform}" in the right listing's thread.`;
    await this.#alert(`ambiguous:${key}`, text, only?.threadTs);
  }

  async #doubleSale(listing: Listing, platform: Platform): Promise<void> {
    const tracked = listingPlatforms(listing, this.#platforms);
    const soldSites = tracked.filter((p) => p === platform || p === listing.soldOn || listing.platforms[p]?.status === 'sold');
    const message =
      tracked.length <= 2
        ? `<@${escapeSlack(listing.userId)}> "${listingTitle(listing)}" looks sold on BOTH sites (also on ${PLATFORM_NAMES[platform]}). Please cancel one order.`
        : `<@${escapeSlack(listing.userId)}> "${listingTitle(listing)}" looks sold on MULTIPLE sites (${formatPlatformList(soldSites)}). Please cancel the extra order(s).`;
    await this.#alert(`double:${listing.id}:${platform}`, message, listing.threadTs);
  }

  /**
   * Posts an alert once per key; true if it was posted now. If the post fails, it is tried again
   * next time, and the failure is only logged: one lost alert must not stop the rest of a check.
   */
  async #alert(key: string, text: string, threadTs?: string): Promise<boolean> {
    if (!(await this.#deps.store.addAlert(key))) return false;
    try {
      await this.#deps.post(text, threadTs);
      return true;
    } catch (error) {
      await this.#deps.store.clearAlert(key);
      this.#deps.log(`Slack alert failed (will try again): ${error instanceof Error ? error.message : String(error)}`);
      return false;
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
    const active = targets.filter((platform) => isOnSite(listing, platform));
    const text = active.length > 0 ? `Would delist it on ${formatPlatformList(active)}.` : 'Nothing to delist.';
    this.#deps.log(`dry run ${listing.id}: ${text}`);
    return text;
  }
}

function isOnSite(listing: Listing, platform: Platform): boolean {
  const status = listing.platforms[platform]?.status;
  return status === 'published' || status === 'draft';
}

function mayBeOnSite(listing: Listing, platform: Platform): boolean {
  const state = listing.platforms[platform];
  if (!state) return false;
  return !state.delist && state.attempts > 0 && (state.status === 'needs_human' || state.status === 'error');
}

/** A failed "go live" keeps its saved draft's URL, so it can still be taken down. */
function oweDelist(listing: Listing, platform: Platform): void {
  const state = listing.platforms[platform];
  if (!state) return;
  const hasUrl = Boolean(state.url) && (state.status === 'needs_human' || state.status === 'error');
  if (isOnSite(listing, platform) || hasUrl) state.delist ??= { status: 'pending', attempts: 0 };
}

function markPlatformSold(listing: Listing, platform: Platform): void {
  const now = new Date().toISOString();
  const state = listing.platforms[platform] ?? (listing.platforms[platform] = { status: 'pending', attempts: 0, updatedAt: now });
  state.status = 'sold';
  state.updatedAt = now;
  delete state.delist;
  delete state.update;
}

function applyDelist(listing: Listing, platform: Platform, result: DelistResult): void {
  const state = listing.platforms[platform];
  if (!state) return;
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
    const stillActive = listingPlatforms(listing).some((p) => ['published', 'draft', 'sold'].includes(listing.platforms[p]!.status));
    if (!stillActive && listing.status === 'listed') listing.status = 'delisted';
  } else {
    state.delist = { ...state.delist, status: result.status, attempts: (state.delist?.attempts ?? 0) + 1, detail: result.detail };
  }
}
