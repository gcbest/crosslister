import { escapeSlack, platformLines } from './messages.ts';
import type { JobQueue } from './queue.ts';
import type { ListingStore } from './store.ts';
import { PLATFORM_NAMES, PLATFORMS } from './types.ts';
import type { BrowserAgent, Listing, Logger, Platform, PlatformState, Poster, PublishMode, PublishResult } from './types.ts';

export interface PublisherDeps {
  store: ListingStore;
  queue: JobQueue;
  browser: BrowserAgent;
  post: Poster;
  log: Logger;
  /** Called when an item turned out to be sold or delisted while it was being published. */
  delistOwed: (listingId: string) => Promise<void>;
}

export class Publisher {
  readonly #deps: PublisherDeps;

  constructor(deps: PublisherDeps) {
    this.#deps = deps;
  }

  /**
   * Claims the platforms still to do, in one atomic step, and returns them.
   * Empty means nothing is left or a publish is already under way.
   */
  async claim(listingId: string, mode: PublishMode, retry = false): Promise<Platform[]> {
    const claimed: Platform[] = [];
    await this.#deps.store.update(listingId, (listing) => {
      if (listing.status !== 'review' && listing.status !== 'listed') return;
      for (const platform of PLATFORMS) {
        const state = listing.platforms[platform];
        const unfinished = ['pending', 'needs_human', 'error'].includes(state.status);
        const promote = !retry && mode === 'live' && state.status === 'draft';
        if (!unfinished && !promote) continue;
        state.status = 'queued';
        claimed.push(platform);
      }
      if (claimed.length === 0) return;
      listing.status = 'publishing';
      listing.mode = mode;
      listing.cancelRequested = false;
    });
    return claimed;
  }

  /** Publishes claimed platforms one after the other and reports once at the end. */
  async publish(listingId: string, platforms: Platform[]): Promise<void> {
    const { store, queue, post, log, browser } = this.#deps;
    for (const platform of platforms) {
      await queue
        .run(async () => {
          let start = false;
          const listing = await store.update(listingId, (current) => {
            const state = current.platforms[platform];
            if (state.status !== 'queued') return;
            start = current.status === 'publishing' && !current.cancelRequested;
            set(state, start ? 'publishing' : 'pending');
            if (start) state.attempts += 1;
          });
          if (!start) return;
          let result: PublishResult;
          try {
            result = await browser.publish(listing, platform, listing.mode);
          } catch (error) {
            result = { status: 'error', detail: error instanceof Error ? error.message : String(error) };
          }
          log(`publish ${platform} ${listingId}: ${result.status}${result.detail ? ` (${result.detail})` : ''}`);
          await store.update(listingId, (current) => applyResult(current, platform, result));
        })
        .catch(async (error: unknown) => {
          log(`publish ${platform} ${listingId} did not run: ${String(error)}`);
          await store.update(listingId, (current) => {
            const state = current.platforms[platform];
            if (state.status === 'queued') set(state, 'pending');
          });
        });
    }

    const listing = await store.update(listingId, (current) => {
      if (current.status !== 'publishing') return; // sold or delisted meanwhile
      const listed = PLATFORMS.some((platform) => ['published', 'draft'].includes(current.platforms[platform].status));
      current.status = listed ? 'listed' : current.cancelRequested ? 'cancelled' : 'review';
    });
    await post(summary(listing, platforms), listing.threadTs).catch((error: unknown) => {
      log(`Slack post failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    if (PLATFORMS.some((platform) => listing.platforms[platform].delist)) await this.#deps.delistOwed(listingId);
  }
}

function set(state: PlatformState, status: PlatformState['status']): void {
  state.status = status;
  state.updatedAt = new Date().toISOString();
}

function applyResult(listing: Listing, platform: Platform, result: PublishResult): void {
  const state = listing.platforms[platform];
  set(state, result.status);
  state.detail = result.detail;
  // Keep what an earlier attempt learned: it is how a retry finds the existing draft.
  if (result.url) state.url = result.url;
  if (result.platformItemId) state.platformItemId = result.platformItemId;
  const onSite = result.status === 'published' || result.status === 'draft';
  if (result.status === 'published') state.publishedAt = new Date().toISOString();
  if (onSite && (listing.status === 'sold' || listing.status === 'delisted')) {
    state.delist = { status: 'pending', attempts: 0 };
  }
}

function summary(listing: Listing, platforms: Platform[]): string {
  const states = platforms.map((platform) => listing.platforms[platform].status);
  const lines = [platformLines(listing)];
  if (listing.status === 'sold' || listing.status === 'delisted') {
    if (states.some((status) => status === 'needs_human' || status === 'error')) {
      lines.push(`This item is ${listing.status}. If a listing or draft got created just now, please remove it.`);
    }
    return lines.join('\n');
  }
  const human = platforms.filter((platform) => listing.platforms[platform].status === 'needs_human');
  if (human.length > 0) {
    const names = human.map((platform) => PLATFORM_NAMES[platform]).join(' and ');
    lines.push(
      `<@${escapeSlack(listing.userId)}> ${names} needs you in Chrome (the tab is still open). Finish there, then reply "retry", or "live <link>" if you published it yourself.`,
    );
  } else if (states.includes('error')) {
    lines.push('Reply "retry" to try the failed platform again.');
  }
  if (states.includes('draft')) {
    lines.push('Reply "go live" to publish the drafts. If you publish one yourself, reply "live <link>" so its sale is tracked.');
  }
  if (listing.status === 'cancelled') lines.push('Cancelled before anything was listed.');
  return lines.join('\n');
}
