import { randomBytes } from 'node:crypto';
import { isSignInGateDetail } from './decision-publisher.ts';
import { formatPrice, listingTitle } from './messages.ts';
import { externalSaleKey, isSyncEligiblePlatform, matchActiveListings, matchExternalListing, matchSoldItem, saleKey } from './matching.ts';
import type { AlertNotification, AlertNotifier, AlertSeverity } from './notifications.ts';
import {
  ALL_PLATFORMS,
  DEFAULT_PLATFORMS,
  formatPlatformList,
  getPlatform,
  listingPlatforms,
  otherPlatforms,
  PLATFORM_NAMES,
} from './platforms.ts';
import type { JobQueue } from './queue.ts';
import type { ListingStore } from './store.ts';
import { priceForPlatform } from './types.ts';
import type {
  ActiveListingItem,
  ActiveListingsResult,
  BrowserAgent,
  DelistResult,
  Draft,
  Listing,
  Logger,
  Platform,
  Poster,
  SalesResult,
  SellerSessionResult,
  SoldItem,
} from './types.ts';
import { itemIdFromUrl, normalizeItemId, platformUrl } from './urls.ts';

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
  /** Also check configured marketplaces for sales of items created outside Crosslister. */
  watchUntrackedSales?: boolean;
  /** Optional out-of-band notifier (email/webhook) for urgent and blocked-sale alerts. */
  notify?: AlertNotifier;
}

export interface SaleEmailTrigger {
  source: 'email';
  subject?: string;
}

interface AlertMeta {
  severity: AlertSeverity;
  title: string;
  platform?: Platform;
  detail?: string;
}

/** Automatic retries of a delist that failed. Anything needing a human waits for the human. */
const MAX_DELIST_ATTEMPTS = 3;

/**
 * Updates `draft` with a marketplace's live price without clobbering other sites.
 * Collapses `platformPrices` when every tracked site ends up at the same price.
 */
export function syncPlatformPrice(
  draft: Draft,
  platform: Platform,
  livePrice: number,
  trackedPlatforms: readonly Platform[],
): { draft: Draft; oldPrice: number; changed: boolean } {
  const rounded = Math.round(livePrice * 100) / 100;
  const oldPrice = priceForPlatform(draft, platform);
  if (!Number.isFinite(rounded) || !(rounded > 0) || rounded === oldPrice) {
    return { draft, oldPrice, changed: false };
  }
  if (trackedPlatforms.length <= 1) {
    const next: Draft = { ...draft, price: rounded };
    delete next.platformPrices;
    return { draft: next, oldPrice, changed: true };
  }
  const allEqual = trackedPlatforms.every((p) => (p === platform ? rounded : priceForPlatform(draft, p)) === rounded);
  if (allEqual) {
    const next: Draft = { ...draft, price: rounded };
    delete next.platformPrices;
    return { draft: next, oldPrice, changed: true };
  }
  const nextOwn: Partial<Record<Platform, number>> = { ...draft.platformPrices };
  if (rounded === draft.price) delete nextOwn[platform];
  else nextOwn[platform] = rounded;
  const next: Draft = { ...draft };
  if (Object.keys(nextOwn).length > 0) next.platformPrices = nextOwn;
  else delete next.platformPrices;
  return { draft: next, oldPrice, changed: true };
}

export class SalesMonitor {
  readonly #deps: SalesDeps;
  readonly #platforms: readonly Platform[];
  readonly #delisting = new Set<string>();
  readonly #pendingPlatforms = new Map<Platform, SaleEmailTrigger | undefined>();
  #checking = false;
  #syncing = false;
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
  async checkPlatform(platform: Platform, trigger?: SaleEmailTrigger): Promise<void> {
    if (!this.#livePlatforms().includes(platform)) return;
    if (this.#checking) {
      const existing = this.#pendingPlatforms.get(platform);
      this.#pendingPlatforms.set(platform, trigger ?? existing);
      return;
    }
    await this.#runCheck(false, [platform], trigger);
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

  /** Background status & price sync across all platforms that have draft or live listings. */
  async syncStatus(only?: readonly Platform[]): Promise<void> {
    if (this.#syncing) return;
    this.#syncing = true;
    try {
      await this.#sync(false, only);
    } finally {
      this.#syncing = false;
    }
  }

  /** Manual status & price sync triggered by the user from the Web UI or a command. */
  async syncStatusNow(only?: readonly Platform[]): Promise<void> {
    const { post } = this.#deps;
    if (this.#syncing) return post('A status sync is already queued or running.');
    if (this.#syncablePlatforms(only).length === 0) return post('No draft or live listings to sync.');
    this.#syncing = true;
    try {
      await post('Syncing listing statuses...');
      const { lines } = await this.#sync(true, only);
      await post(lines.length > 0 ? `Status sync done.\n${lines.join('\n')}` : 'Status sync done. No draft or live listings to sync.');
    } finally {
      this.#syncing = false;
    }
  }

  #syncablePlatforms(only?: readonly Platform[]): Platform[] {
    const listings = this.#deps.store.all();
    const ordered = this.#orderedPlatforms();
    const candidates = only ? ordered.filter((platform) => only.includes(platform)) : ordered;
    return candidates.filter((platform) => listings.some((listing) => isSyncEligiblePlatform(listing, platform)));
  }

  async #sync(manual = false, only?: readonly Platform[]): Promise<{ lines: string[] }> {
    const { store, queue, browser, log } = this.#deps;
    const lines: string[] = [];
    for (const platform of this.#syncablePlatforms(only)) {
      const name = PLATFORM_NAMES[platform];
      let result: ActiveListingsResult;
      try {
        result = await queue.run(() => browser.listActiveListings(platform));
      } catch (error) {
        result = { status: 'error', items: [], detail: error instanceof Error ? error.message : String(error) };
      }
      log(`status sync ${platform}: ${result.status}, ${result.items.length} active item(s)`);
      const alertKey = `sync-check:${platform}`;
      if (result.status !== 'ok') {
        const advice = result.status === 'needs_human' ? 'needs you in Chrome (the tab is still open)' : 'failed';
        const detail = result.detail ?? 'no reason given';
        const text = `${name} status sync ${advice}: ${detail}`;
        lines.push(text);
        if (manual) await store.addAlert(alertKey, detail);
        else {
          await this.#alert(
            alertKey,
            `${text}\nDraft-to-live and price sync on ${name} are paused until this works again.`,
            undefined,
            {
              severity: 'warning',
              title: `${name} status sync ${result.status === 'needs_human' ? 'needs sign-in' : 'failed'}`,
              platform,
              detail,
            },
          );
        }
        continue;
      }
      await this.#clearPlatformAlerts(platform);

      const plan = matchActiveListings(store.all(), platform, result.items);
      let promotedCount = 0;
      let priceCount = 0;
      let backfilledCount = 0;
      const now = new Date().toISOString();

      for (const match of plan.matches) {
        const active = match.active;
        const activeId = itemIdFromUrl(platform, active.url) ?? normalizeItemId(platform, active.platformItemId);
        const liveUrl = platformUrl(platform, active.url);
        const livePrice =
          active.price !== undefined && Number.isFinite(active.price) && active.price > 0
            ? Math.round(active.price * 100) / 100
            : undefined;

        const change: { promoted: boolean; backfilled: boolean; price: { from: number; to: number } | null } = {
          promoted: false,
          backfilled: false,
          price: null,
        };
        let updatedListing: Listing | undefined;

        try {
          updatedListing = await store.update(match.listing.id, (current) => {
            if (['sold', 'delisted', 'cancelled', 'drafting', 'publishing'].includes(current.status) || !current.draft) return;
            const state = current.platforms[platform];
            if (!state || state.delist || state.update?.status === 'queued' || state.update?.status === 'updating') return;
            if (match.via !== 'sku' && !isSyncEligiblePlatform(current, platform)) return;
            const knownId = itemIdFromUrl(platform, state.url) ?? normalizeItemId(platform, state.platformItemId);
            if (state.status === 'published' && knownId && activeId && knownId !== activeId) return;

            if (state.status !== 'published') {
              change.promoted = true;
              state.status = 'published';
              state.detail = undefined;
              delete state.preFormGate;
              state.publishedAt ??= now;
              state.uploadedPhotoCount ??= Math.min(current.photos.length, getPlatform(platform).maxPhotos);
              if (liveUrl) state.url = liveUrl;
              if (activeId) state.platformItemId = activeId;
              else if (!itemIdFromUrl(platform, state.url)) state.platformItemId = undefined;
              current.status = 'listed';
            } else {
              if (!state.url && liveUrl) {
                state.url = liveUrl;
                change.backfilled = true;
              }
              if (!state.platformItemId && activeId) {
                state.platformItemId = activeId;
                change.backfilled = true;
              }
            }

            if (livePrice !== undefined) {
              const tracked = listingPlatforms(current, this.#platforms);
              const priced = syncPlatformPrice(current.draft, platform, livePrice, tracked);
              if (priced.changed) {
                current.draft = priced.draft;
                change.price = { from: priced.oldPrice, to: livePrice };
              }
            }

            if (change.promoted || change.backfilled || change.price) state.updatedAt = now;
          });
        } catch (error) {
          log(`status sync ${platform} ${match.listing.id} failed: ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }

        if (!updatedListing || (!change.promoted && !change.backfilled && !change.price)) continue;
        const title = listingTitle(updatedListing);
        if (change.promoted) {
          promotedCount += 1;
          if (change.price) priceCount += 1;
          const priceNote = change.price ? ` (${formatPrice(change.price.from)} → ${formatPrice(change.price.to)})` : '';
          await this.#say(
            `"${title}" is now live on ${name}${priceNote} (matched by ${match.via})${liveUrl ? ` ${liveUrl}` : ''}.`,
            updatedListing.id,
          );
        } else if (change.price) {
          priceCount += 1;
          const linkNote = change.backfilled && liveUrl ? ` ${liveUrl}` : '';
          await this.#say(
            `"${title}" price synced on ${name}: ${formatPrice(change.price.from)} → ${formatPrice(change.price.to)}.${linkNote}`,
            updatedListing.id,
          );
        } else if (change.backfilled) {
          backfilledCount += 1;
          await this.#say(`"${title}" link updated on ${name}${liveUrl ? `: ${liveUrl}` : ''}.`, updatedListing.id);
        }
      }

      for (const entry of plan.ambiguous) {
        const candidateKeys = entry.candidates
          .map((c) => itemIdFromUrl(platform, c.url) ?? normalizeItemId(platform, c.platformItemId) ?? c.title.trim().toLowerCase())
          .sort()
          .join(',');
        const list = entry.candidates
          .map((c) => `- "${c.title}"${c.price !== undefined ? ` (${formatPrice(c.price)})` : ''}${c.url ? ` ${c.url}` : ''}`)
          .join('\n');
        await this.#alert(
          `sync-ambiguous:${entry.listing.id}:${platform}:${candidateKeys}`,
          `"${listingTitle(entry.listing)}" may be live on ${name}, but I did not auto-sync it because ${entry.reason}:\n${list}\nUse "Mark Already Live…" or reply "live ${platform} <url>" if one matches.`,
          entry.listing.id,
        );
      }

      const signInBlocked = store.all().filter((listing) => isSignInBlockedPlatform(listing, platform));
      let clearedSignInCount = 0;
      let stillNeedsSignIn = false;
      if (signInBlocked.length > 0 && browser.checkSellerSession) {
        let session: SellerSessionResult;
        try {
          session = await queue.run(() => browser.checkSellerSession!(platform));
        } catch (error) {
          session = { status: 'error', detail: error instanceof Error ? error.message : String(error) };
        }
        log(`status sync ${platform} session: ${session.status}${session.detail ? ` (${session.detail})` : ''}`);
        if (session.status === 'signed_in') {
          for (const blocked of signInBlocked) {
            let cleared = false;
            let updatedBlocked: Listing | undefined;
            try {
              updatedBlocked = await store.update(blocked.id, (current) => {
                if (!isSignInBlockedPlatform(current, platform)) return;
                const state = current.platforms[platform];
                if (!state) return;
                state.status = 'pending';
                state.attempts = 0;
                delete state.detail;
                delete state.preFormGate;
                state.updatedAt = now;
                cleared = true;
              });
            } catch (error) {
              log(`status sync ${platform} ${blocked.id} sign-in clear failed: ${error instanceof Error ? error.message : String(error)}`);
              continue;
            }
            if (cleared && updatedBlocked) {
              clearedSignInCount += 1;
              await this.#say(
                `Signed back in to ${name} — cleared "Needs You" status for "${listingTitle(updatedBlocked)}". Ready to Save Drafts or Publish Live.`,
                updatedBlocked.id,
              );
            }
          }
        } else if (session.status === 'needs_human') {
          stillNeedsSignIn = true;
        }
      }

      const extras = [
        backfilledCount > 0 ? `${backfilledCount} link(s) updated` : '',
        clearedSignInCount > 0 ? `${clearedSignInCount} sign-in block(s) cleared` : '',
        stillNeedsSignIn ? 'still needs sign-in in Chrome' : '',
        plan.ambiguous.length > 0 ? `${plan.ambiguous.length} need review` : '',
      ]
        .filter(Boolean)
        .join(', ');
      lines.push(
        `${name}: ${result.items.length} active, ${promotedCount} now live, ${priceCount} price update(s)${extras ? `, ${extras}` : ''}.`,
      );
    }
    return { lines };
  }

  async #runCheck(manual: boolean, only?: readonly Platform[], trigger?: SaleEmailTrigger): Promise<void> {
    this.#checking = true;
    try {
      await this.#check(manual, only, trigger);
      await this.#drainPending();
    } finally {
      this.#checking = false;
    }
  }

  async #drainPending(): Promise<void> {
    while (this.#pendingPlatforms.size > 0) {
      const batch = [...this.#pendingPlatforms.entries()];
      this.#pendingPlatforms.clear();
      const emailTriggers = batch.filter(([, trigger]) => trigger?.source === 'email');
      const otherBatch = batch.filter(([, trigger]) => trigger?.source !== 'email').map(([platform]) => platform);
      if (otherBatch.length > 0) {
        await this.#check(false, otherBatch);
      }
      for (const [platform, trigger] of emailTriggers) {
        await this.#check(false, [platform], trigger);
      }
    }
  }

  #orderedPlatforms(): Platform[] {
    return [...this.#platforms, ...ALL_PLATFORMS.filter((platform) => !this.#platforms.includes(platform))];
  }

  #livePlatforms(only?: readonly Platform[]): Platform[] {
    const listings = this.#deps.store.all();
    const ordered = this.#orderedPlatforms();
    const candidates = only ? ordered.filter((platform) => only.includes(platform)) : ordered;
    return candidates.filter((platform) => {
      if (listings.some((listing) => listing.platforms[platform]?.status === 'published')) return true;
      return Boolean(this.#deps.watchUntrackedSales) && this.#platforms.includes(platform) && otherPlatforms(platform, this.#platforms).length > 0;
    });
  }

  async #check(manual = false, only?: readonly Platform[], trigger?: SaleEmailTrigger): Promise<{ lines: string[] }> {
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
        const detail = result.detail ?? 'no reason given';
        const text = `${name} sale check ${advice}: ${detail}`;
        lines.push(text);
        if (manual) {
          await store.addAlert(alertKey, detail);
        } else if (trigger?.source === 'email') {
          await store.addAlert(alertKey, detail);
          const targets = otherPlatforms(platform, this.#platforms);
          const targetNote = targets.length > 0 ? ` Please check/delist on ${formatPlatformList(targets)}.` : '';
          const emailLine = trigger.subject ? `Sold email received: "${trigger.subject}"\n` : 'A sold email was received.\n';
          const urgentBody = `${emailLine}${text}\nSales on ${name} are not being watched until this works again.${targetNote}`;
          const urgentTitle =
            result.status === 'needs_human'
              ? `${name} sale blocked — sign in required`
              : `${name} sale blocked — check failed`;
          await this.#say(urgentBody);
          await this.#notify({ key: alertKey, severity: 'urgent', title: urgentTitle, body: urgentBody, platform });
        } else {
          // Say it once until the check works again. A manual check reports it anyway.
          const severity: AlertSeverity = result.status === 'needs_human' ? 'urgent' : 'warning';
          const title =
            result.status === 'needs_human'
              ? `${name} needs sign-in — sales watch paused`
              : `${name} sale check failed`;
          await this.#alert(alertKey, `${text}\nSales on ${name} are not being watched until this works again.`, undefined, {
            severity,
            title,
            platform,
            detail,
          });
        }
        continue;
      }
      await this.#clearPlatformAlerts(platform);
      let matched = 0;
      const unmatched: SoldItem[] = [];
      for (const item of result.items) {
        const outcome = await this.#processSoldItem(platform, item);
        if (outcome === 'matched') matched += 1;
        else if (outcome === 'none') unmatched.push(item);
      }
      let externalNote = '';
      if (this.#deps.watchUntrackedSales) {
        const seededBefore = Boolean(store.externalSalesState(platform));
        const externalMatched = await this.#processUntrackedSales(platform, result.items, unmatched, trigger);
        matched += externalMatched;
        if (!seededBefore) externalNote = ` (baselined ${result.items.length} existing sale(s))`;
      }
      lines.push(`${name}: ${result.items.length} recent sale(s), ${matched} new for tracked listings.${externalNote}`);
    }
    return { lines };
  }

  async #processSoldItem(platform: Platform, item: SoldItem): Promise<'matched' | 'handled' | 'none'> {
    const { store, dryRun } = this.#deps;
    const match = matchSoldItem(store.all(), platform, item);
    const key = saleKey(platform, item);
    const name = PLATFORM_NAMES[platform];

    if (match.kind === 'none') return 'none';
    if (match.kind === 'known') {
      // An exact match on a platform we delisted after selling elsewhere would be a double sale.
      const { listing, via } = match;
      if (via !== 'title' && listing.soldOn && listing.soldOn !== platform && listing.platforms[platform]?.status === 'delisted') {
        await this.#doubleSale(listing, platform);
      }
      return 'handled';
    }
    if (match.kind === 'ambiguous') {
      await this.#askAboutSale(platform, item, key, match.candidates, match.reason);
      return 'handled';
    }
    const { listing, via } = match;
    if (listing.soldOn && listing.soldOn !== platform) {
      if (via === 'title') {
        await this.#askAboutSale(platform, item, key, [listing], `it was already sold on ${PLATFORM_NAMES[listing.soldOn]}`);
        return 'handled';
      }
      const updated = await store.update(listing.id, (current) => markPlatformSold(current, platform));
      await this.#doubleSale(updated, platform);
      return 'matched';
    }
    if (dryRun) {
      // Counted as new only the first time, like a real sale would be.
      const targets = otherPlatforms(platform, listingPlatforms(listing, this.#platforms));
      const posted = await this.#alert(
        `dryrun:${key}`,
        `Dry run: "${listingTitle(listing)}" sold on ${name} (matched by ${via}). ${this.#wouldDelist(listing, targets)}`,
        listing.id,
      );
      return posted ? 'matched' : 'handled';
    }
    await this.#markSold(listing.id, platform, item, key);
    await this.#say(`"${listingTitle(listing)}" sold on ${name}!`, listing.id);
    await this.#afterSale(listing.id, platform);
    return 'matched';
  }

  async #processUntrackedSales(
    platform: Platform,
    allSoldItems: readonly SoldItem[],
    unmatchedItems: readonly SoldItem[],
    trigger?: SaleEmailTrigger,
  ): Promise<number> {
    const { store, queue, browser, log, dryRun } = this.#deps;
    const otherTargets = otherPlatforms(platform, this.#platforms);
    if (otherTargets.length === 0) return 0;

    const extState = store.externalSalesState(platform);
    if (!extState) {
      const baselineKeys = allSoldItems.map((item) => externalSaleKey(platform, item));
      await store.seedExternalSales(platform, baselineKeys);
      log(`untracked sales baseline seeded for ${platform}: ${baselineKeys.length} existing sale(s)`);
      return 0;
    }

    const seen = new Set(extState.seenKeys);
    const fresh = unmatchedItems.filter((item) => !seen.has(externalSaleKey(platform, item)));
    if (fresh.length === 0) return 0;

    const targetResults = new Map<Platform, ActiveListingsResult>();
    for (const target of otherTargets) {
      let activeRes: ActiveListingsResult;
      try {
        activeRes = await queue.run(() => browser.listActiveListings(target));
      } catch (error) {
        activeRes = { status: 'error', items: [], detail: error instanceof Error ? error.message : String(error) };
      }
      log(`active listings ${target}: ${activeRes.status}, ${activeRes.items.length} item(s)`);
      targetResults.set(target, activeRes);
      const alertKey = `active-check:${target}`;
      if (activeRes.status !== 'ok') {
        const targetName = PLATFORM_NAMES[target];
        const advice = activeRes.status === 'needs_human' ? 'needs you in Chrome (the tab is still open)' : 'failed';
        const detail = activeRes.detail ?? 'no reason given';
        const body = `${targetName} active listings check ${advice}: ${detail}\nUntracked sales cannot be checked against ${targetName} until this works again.`;
        const posted = await this.#alert(alertKey, body, undefined, {
          severity: 'urgent',
          title: `${targetName} needs sign-in — untracked delist blocked`,
          platform: target,
          detail,
        });
        if (!posted && trigger?.source === 'email') {
          const soldSummary =
            fresh.length > 0
              ? fresh.map((item) => `"${item.title}"`).join(', ')
              : trigger.subject
                ? `"${trigger.subject}"`
                : `new ${PLATFORM_NAMES[platform]} sale`;
          const repeatBody = `New ${PLATFORM_NAMES[platform]} sale could not be checked against ${targetName}: ${soldSummary}\n${body}`;
          await this.#say(repeatBody);
          await this.#notify({
            key: alertKey,
            severity: 'urgent',
            title: `${targetName} delist blocked — new ${PLATFORM_NAMES[platform]} sale`,
            body: repeatBody,
            platform: target,
          });
        }
      } else {
        await this.#clearPlatformAlerts(target);
      }
    }

    let sourceActiveResult: ActiveListingsResult | undefined;
    const newlySeenKeys: string[] = [];
    let matchedCount = 0;

    for (const item of fresh) {
      const key = externalSaleKey(platform, item);
      let complete = otherTargets.every((target) => targetResults.get(target)?.status === 'ok');
      let heldByDryRun = false;
      const autoMatches: { target: Platform; candidate: ActiveListingItem }[] = [];

      for (const target of otherTargets) {
        const activeRes = targetResults.get(target);
        if (!activeRes || activeRes.status !== 'ok') continue;

        const extMatch = matchExternalListing(item, activeRes.items, target);
        if (extMatch.kind === 'none') continue;
        if (extMatch.kind === 'ambiguous') {
          const list = extMatch.candidates
            .map((candidate) => `- "${candidate.title}"${candidate.url ? ` (${candidate.url})` : ''}`)
            .join('\n');
          const text = `Untracked sale "${item.title}" sold on ${PLATFORM_NAMES[platform]}. I did not auto-delist on ${PLATFORM_NAMES[target]} because ${extMatch.reason}:\n${list}`;
          await this.#alert(`ext-ambiguous:${key}:${target}`, text, undefined, {
            severity: 'warning',
            title: `Manual check needed on ${PLATFORM_NAMES[target]}`,
            platform: target,
          });
          continue;
        }

        if (platform === 'ebay') {
          const soldId = normalizeItemId('ebay', item.platformItemId);
          if (soldId) {
            if (!sourceActiveResult) {
              try {
                sourceActiveResult = await queue.run(() => browser.listActiveListings('ebay'));
              } catch (error) {
                sourceActiveResult = { status: 'error', items: [], detail: error instanceof Error ? error.message : String(error) };
              }
              log(`active listings ebay: ${sourceActiveResult.status}, ${sourceActiveResult.items.length} item(s)`);
            }
            if (sourceActiveResult.status !== 'ok') {
              const advice = sourceActiveResult.status === 'needs_human' ? 'needs you in Chrome (the tab is still open)' : 'failed';
              const detail = sourceActiveResult.detail ?? 'no reason given';
              const body = `eBay active listings check ${advice}: ${detail}\nUntracked eBay sales are paused until eBay active stock can be verified.`;
              const posted = await this.#alert('active-check:ebay', body, undefined, {
                severity: 'urgent',
                title: 'eBay needs sign-in — untracked delist blocked',
                platform: 'ebay',
                detail,
              });
              if (!posted && trigger?.source === 'email') {
                const soldSummary = trigger.subject ? `"${trigger.subject}"` : `"${item.title}"`;
                const repeatBody = `New eBay sale could not be verified for multi-quantity stock: ${soldSummary}\n${body}`;
                await this.#say(repeatBody);
                await this.#notify({
                  key: 'active-check:ebay',
                  severity: 'urgent',
                  title: 'eBay delist blocked — new eBay sale',
                  body: repeatBody,
                  platform: 'ebay',
                });
              }
              complete = false;
              continue;
            }
            await this.#clearPlatformAlerts('ebay');
            if (sourceActiveResult.items.some((active) => normalizeItemId('ebay', active.platformItemId) === soldId)) {
              await this.#alert(
                `ext-ambiguous:${key}:${target}`,
                `"${item.title}" sold on eBay, but item ${soldId} still appears active on eBay (possible multi-quantity stock), so "${extMatch.candidate.title}" on ${PLATFORM_NAMES[target]} was NOT delisted.`,
              );
              continue;
            }
          }
        }

        if (dryRun) {
          heldByDryRun = true;
          const posted = await this.#alert(
            `ext-dryrun:${key}:${target}`,
            `Dry run: untracked sale "${item.title}" sold on ${PLATFORM_NAMES[platform]}. Would delist "${extMatch.candidate.title}" on ${PLATFORM_NAMES[target]}${extMatch.candidate.url ? ` (${extMatch.candidate.url})` : ''}.`,
          );
          if (posted) matchedCount += 1;
          continue;
        }

        autoMatches.push({ target, candidate: extMatch.candidate });
      }

      if (autoMatches.length > 0) {
        const now = new Date().toISOString();
        const id = `${now.slice(0, 10)}-${randomBytes(4).toString('hex')}`;
        const soldParsed = Date.parse(item.soldAt ?? '');
        const soldAt = new Date(Number.isFinite(soldParsed) ? soldParsed : Date.now()).toISOString();
        const primary = autoMatches[0]!.candidate;
        const price = primary.price && primary.price > 0 ? primary.price : 1;
        const platformPrices: Partial<Record<Platform, number>> = {};
        for (const match of autoMatches) {
          if (match.candidate.price && match.candidate.price > 0 && match.candidate.price !== price) {
            platformPrices[match.target] = match.candidate.price;
          }
        }
        const platforms: Partial<Record<Platform, Listing['platforms'][Platform]>> = {
          [platform]: {
            status: 'sold',
            attempts: 1,
            ...(item.url ? { url: item.url } : {}),
            ...(item.platformItemId ? { platformItemId: item.platformItemId } : {}),
            updatedAt: now,
          },
        };
        for (const { target, candidate } of autoMatches) {
          platforms[target] = {
            status: 'published',
            attempts: 1,
            ...(candidate.url ? { url: candidate.url } : {}),
            ...(candidate.platformItemId ? { platformItemId: candidate.platformItemId } : {}),
            delist: { status: 'pending', attempts: 0 },
            updatedAt: now,
          };
        }
        const record: Listing = {
          id,
          note: `Auto-delisted from untracked ${PLATFORM_NAMES[platform]} sale`,
          photos: [],
          draft: {
            title: primary.title,
            description: '',
            price,
            ...(Object.keys(platformPrices).length > 0 ? { platformPrices } : {}),
            condition: 'Good',
            categoryHint: 'External listing',
            shippingTier: 'medium',
          },
          status: 'sold',
          mode: 'live',
          platforms,
          soldOn: platform,
          soldAt,
          delistedFrom: [],
          saleKeys: [key],
          createdAt: now,
          updatedAt: now,
        };
        const inserted = await store.insertUnless(record, (known) => known.saleKeys.includes(key));
        if (inserted.inserted) {
          matchedCount += 1;
          const targetList = formatPlatformList(autoMatches.map((m) => m.target));
          await this.#say(`"${item.title}" sold on ${PLATFORM_NAMES[platform]} (untracked listing) — delisting on ${targetList}!`, record.id);
          await this.delistOwed(record.id);
        }
      }

      if (complete && !heldByDryRun) newlySeenKeys.push(key);
    }

    if (newlySeenKeys.length > 0) {
      await store.recordExternalSalesSeen(platform, newlySeenKeys);
    }
    return matchedCount;
  }

  // ---- Manual commands -------------------------------------------------------------------------

  /** `sold ebay` / `sold mercari` / `sold etsy` / `sold` (platform unknown: remove from every site). */
  async soldCommand(listing: Listing, platform?: Platform): Promise<void> {
    const { post } = this.#deps;
    if (listing.soldOn && platform && listing.soldOn !== platform) {
      return post(`Already recorded as sold on ${PLATFORM_NAMES[listing.soldOn]}.`, listing.id);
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
      return this.#say(`${PLATFORM_NAMES[platform]} is not on this listing.`, listing.id);
    }
    const updated = await this.#deps.store.update(listing.id, (current) => {
      oweDelist(current, platform);
      const state = current.platforms[platform];
      if (state?.delist) state.delist = { status: 'pending', attempts: 0, manual: true };
    });
    if (mayBeOnSite(updated, platform)) await this.#warnUnsure(updated, [platform]);
    else if (!updated.platforms[platform]?.delist) {
      await this.#say(`Nothing to delist on ${PLATFORM_NAMES[platform]}.`, updated.id);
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
      await this.#say(`Marked ${listing.status}. Nothing left to delist.`, listing.id);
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
      await this.#say(`Marked sold on ${PLATFORM_NAMES[platform]}. Nothing to delist${where}.`, listing.id);
    }
    await this.delistOwed(listingId);
  }

  /** A platform that failed or needed a human may still hold a listing nobody recorded. */
  async #warnUnsure(listing: Listing, platforms: Platform[]): Promise<void> {
    if (platforms.length === 0) return;
    await this.#say(
      `I never confirmed the ${formatPlatformList(platforms)} listing, so please check there and take it down yourself if it exists.`,
      listing.id,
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
        await this.#alert(`dryrun-delist:${listingId}:${platform}`, `Dry run: ${this.#wouldDelist(listing, [platform])}`, listing.id);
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
      const detail = result.detail ? `: ${result.detail}` : '';
      if (result.status === 'sold') {
        if (listing.soldOn && listing.soldOn !== platform) await this.#doubleSale(listing, platform);
        else await this.#say(`Not delisted: ${name} says it already has a buyer. Marked sold on ${name}.`, listing.id);
      } else if (result.status === 'needs_human') {
        const body = `${name} is NOT delisted yet and needs you in Chrome${detail}\nReply "retry" once that is sorted.`;
        await this.#say(body, listing.id);
        await this.#notify({
          key: `delist:${listing.id}:${platform}`,
          severity: 'urgent',
          title: `${name} delist needs sign-in`,
          body: `"${listingTitle(listing)}"\n${body}`,
          platform,
          listingId: listing.id,
        });
      } else if (result.status === 'error') {
        const body = `${name} is NOT delisted yet${detail}\nReply "retry" to try again now.`;
        await this.#say(body, listing.id);
        if ((listing.platforms[platform]?.delist?.attempts ?? 0) >= MAX_DELIST_ATTEMPTS) {
          await this.#notify({
            key: `delist:${listing.id}:${platform}`,
            severity: 'urgent',
            title: `${name} delist failed ${MAX_DELIST_ATTEMPTS} times`,
            body: `"${listingTitle(listing)}"\n${body}`,
            platform,
            listingId: listing.id,
          });
        }
      } else {
        const verb = result.status === 'already_gone' ? 'was already gone' : 'is delisted';
        await this.#say(`"${listingTitle(listing)}" ${verb} on ${name}.`, listing.id);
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
    const sale = `"${item.title}" sold on ${name}${item.url ? ` (${item.url})` : ''}`;
    const only = candidates.length === 1 ? candidates[0] : undefined;
    const text = only
      ? `${sale}. Is it this listing? I did not delist anything because ${reason}. Reply "sold ${platform}" here if it is.`
      : `${sale}, but I can't tell which listing it is (${reason}), so nothing was delisted:\n${candidates
          .map((listing) => `- ${listingTitle(listing)}${listing.draft ? ` ${formatPrice(priceForPlatform(listing.draft, platform))}` : ''}`)
          .join('\n')}\nOpen the right listing and run "sold ${platform}".`;
    await this.#alert(`ambiguous:${key}`, text, only?.id, {
      severity: 'warning',
      title: `Confirm ${name} sale match`,
      platform,
    });
  }

  async #doubleSale(listing: Listing, platform: Platform): Promise<void> {
    const tracked = listingPlatforms(listing, this.#platforms);
    const soldSites = tracked.filter((p) => p === platform || p === listing.soldOn || listing.platforms[p]?.status === 'sold');
    const message =
      tracked.length <= 2
        ? `"${listingTitle(listing)}" looks sold on BOTH sites (also on ${PLATFORM_NAMES[platform]}). Please cancel one order.`
        : `"${listingTitle(listing)}" looks sold on MULTIPLE sites (${formatPlatformList(soldSites)}). Please cancel the extra order(s).`;
    await this.#alert(`double:${listing.id}:${platform}`, message, listing.id, {
      severity: 'urgent',
      title: `Possible double sale: ${listingTitle(listing)}`,
      platform,
    });
  }

  async #clearPlatformAlerts(platform: Platform): Promise<void> {
    const { store } = this.#deps;
    await store.clearAlert(`check:${platform}`);
    await store.clearAlert(`active-check:${platform}`);
    await store.clearAlert(`sync-check:${platform}`);
  }

  /**
   * Posts an alert once per key; true if it was posted now. If the post fails, it is tried again
   * next time, and the failure is only logged: one lost alert must not stop the rest of a check.
   */
  async #alert(key: string, text: string, listingId?: string, meta?: AlertMeta): Promise<boolean> {
    if (!(await this.#deps.store.addAlert(key, meta?.detail))) return false;
    try {
      await this.#deps.post(text, listingId);
    } catch (error) {
      await this.#deps.store.clearAlert(key);
      this.#deps.log(`Alert post failed (will try again): ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
    if (meta) {
      await this.#notify({
        key,
        severity: meta.severity,
        title: meta.title,
        body: text,
        ...(meta.platform ? { platform: meta.platform } : {}),
        ...(listingId ? { listingId } : {}),
      });
    }
    return true;
  }

  async #notify(alert: AlertNotification): Promise<void> {
    if (!this.#deps.notify) return;
    try {
      await this.#deps.notify(alert);
    } catch (error) {
      this.#deps.log(`Alert notify failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** A notification that must not get in the way of the work: losing it is better than not delisting. */
  async #say(text: string, listingId?: string): Promise<void> {
    try {
      await this.#deps.post(text, listingId);
    } catch (error) {
      this.#deps.log(`Activity post failed: ${error instanceof Error ? error.message : String(error)}`);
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

function isSignInBlockedPlatform(listing: Listing, platform: Platform): boolean {
  if (['sold', 'delisted', 'cancelled', 'drafting', 'publishing'].includes(listing.status) || !listing.draft) {
    return false;
  }
  const state = listing.platforms[platform];
  if (!state || state.status !== 'needs_human' || state.delist || state.url || state.platformItemId) {
    return false;
  }
  return Boolean(state.preFormGate || isSignInGateDetail(state.detail));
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
