import { isSignInGateDetail } from './decision-publisher.ts';
import { platformLines } from './messages.ts';
import type { AlertNotification, AlertNotifier } from './notifications.ts';
import {
  DEFAULT_PLATFORMS,
  formatPlatformList,
  getPlatform,
  listingPlatforms,
  managedPlatforms,
  otherPlatforms,
  PLATFORM_NAMES,
} from './platforms.ts';
import type { JobQueue } from './queue.ts';
import type { ListingStore } from './store.ts';
import type {
  BrowserAgent,
  Listing,
  Logger,
  Platform,
  PlatformState,
  Poster,
  PublishMode,
  PublishResult,
  UpdateResult,
} from './types.ts';

export interface PublisherDeps {
  store: ListingStore;
  queue: JobQueue;
  browser: BrowserAgent;
  post: Poster;
  log: Logger;
  /** Preferred platform order for publishing and reporting. */
  platforms?: readonly Platform[];
  /** Optional out-of-band notifier (desktop/email/webhook) for sign-in gates during publish/update. */
  notify?: AlertNotifier;
  /** Called when an item turned out to be sold or delisted while it was being published. */
  delistOwed: (listingId: string) => Promise<void>;
}

export class Publisher {
  readonly #deps: PublisherDeps;
  readonly #platforms: readonly Platform[];

  constructor(deps: PublisherDeps) {
    this.#deps = deps;
    this.#platforms = deps.platforms ?? DEFAULT_PLATFORMS;
  }

  /**
   * Claims the platforms still to do, in one atomic step, and returns them.
   * Empty means nothing is left or a publish is already under way. `only` limits it to those
   * platforms (and lazily adds an explicitly requested platform to an older listing).
   */
  async claim(listingId: string, mode: PublishMode, retry = false, only?: readonly Platform[]): Promise<Platform[]> {
    const claimed: Platform[] = [];
    const now = new Date().toISOString();
    await this.#deps.store.update(listingId, (listing) => {
      if (listing.status !== 'review' && listing.status !== 'listed') return;
      const candidates = only ? [...only] : listingPlatforms(listing, this.#platforms);
      for (const platform of candidates) {
        let state = listing.platforms[platform];
        if (!state) {
          if (!only || retry) continue;
          state = { status: 'pending', attempts: 0, updatedAt: now };
          listing.platforms[platform] = state;
        }
        const unfinished = ['pending', 'needs_human', 'error'].includes(state.status);
        const promote = !retry && mode === 'live' && state.status === 'draft';
        if (!unfinished && !promote) continue;
        if (state.status === 'needs_human' && !state.url && !state.platformItemId && isSignInGateDetail(state.detail)) {
          state.preFormGate = true;
        }
        delete state.detail;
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
            if (!state || state.status !== 'queued') return;
            start = current.status === 'publishing' && !current.cancelRequested;
            set(state, start ? 'publishing' : 'pending');
            if (start) {
              delete state.detail;
              state.attempts += 1;
            }
          });
          if (!start) return;
          let result: PublishResult;
          const photoCount = listing.photos.length;
          try {
            result = await browser.publish(listing, platform, listing.mode);
          } catch (error) {
            result = { status: 'error', detail: error instanceof Error ? error.message : String(error) };
          }
          log(`publish ${platform} ${listingId}: ${result.status}${result.detail ? ` (${result.detail})` : ''}`);
          const updated = await store.update(listingId, (current) => applyResult(current, platform, result, photoCount));
          if (result.status === 'needs_human' && (result.preFormGate || isSignInGateDetail(result.detail))) {
            const name = PLATFORM_NAMES[platform];
            const itemTitle = updated.draft?.title || updated.note || updated.id;
            const detail = result.detail ? `: ${result.detail}` : '';
            await this.#notify({
              key: `publish:${updated.id}:${platform}`,
              severity: 'urgent',
              title: `${name} publish needs sign-in`,
              body: `"${itemTitle}"\n${name} needs you to sign in in Chrome${detail}`,
              platform,
              listingId: updated.id,
            });
          }
        })
        .catch(async (error: unknown) => {
          log(`publish ${platform} ${listingId} did not run: ${String(error)}`);
          await store.update(listingId, (current) => {
            const state = current.platforms[platform];
            if (state?.status === 'queued') set(state, 'pending');
          });
        });
    }

    const listing = await store.update(listingId, (current) => {
      if (current.status !== 'publishing') return; // sold or delisted meanwhile
      const tracked = listingPlatforms(current, this.#platforms);
      const managed = managedPlatforms(current, this.#platforms);
      const listed = tracked.some((platform) => ['published', 'draft'].includes(current.platforms[platform]!.status));
      const managedListed = managed.some((platform) => ['published', 'draft'].includes(current.platforms[platform]!.status));
      current.status = current.cancelRequested && !managedListed ? 'cancelled' : listed ? 'listed' : current.cancelRequested ? 'cancelled' : 'review';
    });
    await post(summary(listing, platforms, this.#platforms), listing.id).catch((error: unknown) => {
      log(`Activity post failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    if (listingPlatforms(listing, this.#platforms).some((platform) => listing.platforms[platform]?.delist)) {
      await this.#deps.delistOwed(listingId);
    }
  }

  /**
   * Atomically claims on-site platforms to update with the current draft and any new photos.
   * Empty means nothing is eligible or an update is already running.
   */
  async claimUpdate(listingId: string, target?: Platform, retryOnly = false): Promise<Platform[]> {
    const claimed: Platform[] = [];
    await this.#deps.store.update(listingId, (listing) => {
      if (listing.status !== 'listed' || !listing.draft) return;
      const tracked = listingPlatforms(listing, this.#platforms);
      if (tracked.some((p) => listing.platforms[p]?.update?.status === 'queued' || listing.platforms[p]?.update?.status === 'updating')) {
        return;
      }
      const candidates = target ? [target] : tracked;
      for (const platform of candidates) {
        const state = listing.platforms[platform];
        if (!state || (state.status !== 'published' && state.status !== 'draft')) continue;
        if (retryOnly && state.update?.status !== 'needs_human' && state.update?.status !== 'error') continue;
        state.update = { status: 'queued', attempts: state.update?.attempts ?? 0 };
        claimed.push(platform);
      }
    });
    return claimed;
  }

  /** Updates claimed platforms one after the other and reports once at the end. */
  async update(listingId: string, platforms: Platform[]): Promise<void> {
    const { store, queue, post, log, browser } = this.#deps;
    const outcomes = new Map<Platform, UpdateResult['status']>();
    for (const platform of platforms) {
      await queue
        .run(async () => {
          let start = false;
          const listing = await store.update(listingId, (current) => {
            const state = current.platforms[platform];
            if (!state || state.update?.status !== 'queued') return;
            const onSite = state.status === 'published' || state.status === 'draft';
            if (current.status !== 'listed' || !current.draft || !onSite) {
              delete state.update;
              return;
            }
            start = true;
            state.update = { status: 'updating', attempts: state.update.attempts + 1 };
          });
          if (!start) return;
          const state = listing.platforms[platform]!;
          const maxPhotos = getPlatform(platform).maxPhotos;
          const { uploadedPhotoCount: uploaded, photosDirty } = state;
          const sync = photosDirty ? 'replace' : 'append';
          const photos = photosDirty
            ? listing.photos.slice(0, maxPhotos)
            : uploaded !== undefined
              ? listing.photos.slice(uploaded, maxPhotos)
              : [];
          const photoCount = listing.photos.length;
          let result: UpdateResult;
          try {
            result = await browser.update(listing, platform, photos, sync);
          } catch (error) {
            result = { status: 'error', detail: error instanceof Error ? error.message : String(error) };
          }
          outcomes.set(platform, result.status);
          log(`update ${platform} ${listingId}: ${result.status}${result.detail ? ` (${result.detail})` : ''}`);
          const updated = await store.update(listingId, (current) => applyUpdateResult(current, platform, result, photoCount));
          if (result.status === 'needs_human' && isSignInGateDetail(result.detail)) {
            const name = PLATFORM_NAMES[platform];
            const itemTitle = updated.draft?.title || updated.note || updated.id;
            const detail = result.detail ? `: ${result.detail}` : '';
            await this.#notify({
              key: `update:${updated.id}:${platform}`,
              severity: 'urgent',
              title: `${name} update needs sign-in`,
              body: `"${itemTitle}"\n${name} needs you to sign in in Chrome${detail}`,
              platform,
              listingId: updated.id,
            });
          }
        })
        .catch(async (error: unknown) => {
          log(`update ${platform} ${listingId} did not run: ${String(error)}`);
          await store.update(listingId, (current) => {
            const state = current.platforms[platform];
            if (state?.update?.status === 'queued') delete state.update;
          });
        });
    }

    const listing = store.get(listingId);
    if (!listing) return;
    await post(updateSummary(listing, platforms, outcomes, this.#platforms), listing.id).catch((error: unknown) => {
      log(`Activity post failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    if (listingPlatforms(listing, this.#platforms).some((platform) => listing.platforms[platform]?.delist)) {
      await this.#deps.delistOwed(listingId);
    }
  }

  async #notify(alert: AlertNotification): Promise<void> {
    if (!this.#deps.notify) return;
    try {
      await this.#deps.notify(alert);
    } catch (error) {
      this.#deps.log(`Alert notify failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

function set(state: PlatformState, status: PlatformState['status']): void {
  state.status = status;
  state.updatedAt = new Date().toISOString();
}

function applyResult(listing: Listing, platform: Platform, result: PublishResult, photoCount: number): void {
  const state = listing.platforms[platform];
  if (!state) return;
  set(state, result.status);
  state.detail = result.detail;
  if (result.preFormGate) state.preFormGate = true;
  else delete state.preFormGate;
  // Keep what an earlier attempt learned: it is how a retry finds the existing draft.
  if (result.url) state.url = result.url;
  if (result.platformItemId) state.platformItemId = result.platformItemId;
  const onSite = result.status === 'published' || result.status === 'draft';
  if (onSite) {
    state.uploadedPhotoCount = Math.min(photoCount, getPlatform(platform).maxPhotos);
    delete state.photosDirty;
  }
  if (result.status === 'published') state.publishedAt = new Date().toISOString();
  if (onSite && (listing.status === 'sold' || listing.status === 'delisted')) {
    state.delist = { status: 'pending', attempts: 0 };
  }
}

function applyUpdateResult(listing: Listing, platform: Platform, result: UpdateResult, photoCount: number): void {
  const state = listing.platforms[platform];
  if (!state) return;
  if (result.url) state.url = result.url;
  if (result.platformItemId) state.platformItemId = result.platformItemId;
  if (result.status === 'updated') {
    delete state.update;
    state.detail = undefined;
    state.uploadedPhotoCount = Math.min(photoCount, getPlatform(platform).maxPhotos);
    delete state.photosDirty;
    state.updatedAt = new Date().toISOString();
  } else if (result.status === 'sold') {
    delete state.update;
    delete state.delist;
    set(state, 'sold');
    listing.status = 'sold';
    listing.soldOn ??= platform;
    listing.soldAt ??= new Date().toISOString();
    for (const other of otherPlatforms(platform, listingPlatforms(listing))) {
      const otherState = listing.platforms[other];
      if (!otherState) continue;
      delete otherState.update;
      if (otherState.status === 'published' || otherState.status === 'draft') {
        otherState.delist ??= { status: 'pending', attempts: 0 };
      }
    }
  } else if (result.status === 'already_gone') {
    delete state.update;
    set(state, 'delisted');
    state.delistedAt = state.updatedAt;
    if (!listing.delistedFrom.includes(platform)) listing.delistedFrom.push(platform);
    const stillActive = listingPlatforms(listing).some((p) => ['published', 'draft', 'sold'].includes(listing.platforms[p]!.status));
    if (!stillActive && listing.status === 'listed') listing.status = 'delisted';
  } else {
    state.update = { status: result.status, attempts: state.update?.attempts ?? 1, detail: result.detail };
    state.updatedAt = new Date().toISOString();
  }
}

function updateSummary(
  listing: Listing,
  platforms: Platform[],
  outcomes: Map<Platform, UpdateResult['status']>,
  preferredOrder: readonly Platform[],
): string {
  const lines: string[] = [];
  const updated = platforms.filter((p) => outcomes.get(p) === 'updated');
  const gone = platforms.filter((p) => outcomes.get(p) === 'already_gone');
  const sold = platforms.filter((p) => outcomes.get(p) === 'sold');
  if (updated.length > 0) lines.push(`Updated on ${formatPlatformList(updated)}.`);
  if (gone.length > 0) lines.push(`Already gone on ${formatPlatformList(gone)}.`);
  if (sold.length > 0) lines.push(`${formatPlatformList(sold)} says this item already sold!`);
  lines.push(platformLines(listing, preferredOrder));
  const human = platforms.filter((p) => listing.platforms[p]?.update?.status === 'needs_human');
  const failed = platforms.filter((p) => listing.platforms[p]?.update?.status === 'error');
  if (human.length > 0) {
    lines.push(
      `${formatPlatformList(human)} update needs you in Chrome (the tab is still open). Finish there, then reply "retry".`,
    );
  } else if (failed.length > 0) {
    lines.push('Reply "retry" to try the failed update again.');
  }
  return lines.join('\n');
}

function summary(listing: Listing, platforms: Platform[], preferredOrder: readonly Platform[]): string {
  const states = platforms.map((platform) => listing.platforms[platform]?.status).filter(Boolean);
  const lines = [platformLines(listing, preferredOrder)];
  if (listing.status === 'sold' || listing.status === 'delisted') {
    if (states.some((status) => status === 'needs_human' || status === 'error')) {
      lines.push(`This item is ${listing.status}. If a listing or draft got created just now, please remove it.`);
    }
    return lines.join('\n');
  }
  const human = platforms.filter((platform) => listing.platforms[platform]?.status === 'needs_human');
  if (human.length > 0) {
    lines.push(
      `${formatPlatformList(human)} needs you in Chrome (the tab is still open). Finish there, then reply "retry", or "live <link>" if you published it yourself.`,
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
