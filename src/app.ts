import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  applyDraftEdits,
  applyPhotoChanges,
  applyPriceChanges,
  parseLinkMessage,
  parseThreadCommand,
} from './commands.ts';
import type { PriceChange, ThreadCommand } from './commands.ts';
import { cleanTitle, normalizeDescriptionText, parseCondition, parsePrice, parseQuantity, parseShipping } from './draft.ts';
import { isSignInGateDetail } from './decision-publisher.ts';
import { channelHelp, draftMessage, isOpen, listingStage, photoList, platformLines } from './messages.ts';
import type { AlertNotifier } from './notifications.ts';
import { OpencodeShutdownError } from './opencode.ts';
import { croppedPhotoFilename, nextPhotoIndex, optimizePhoto, photoFilename, removePhotoThumbnail, savePhotoBuffers, savePhotos } from './photos.ts';
import type { PhotoOptimizeOptions, UploadedPhoto } from './photos.ts';
import { MAX_VIDEOS_PER_LISTING, nextVideoIndex, saveVideoBuffers } from './videos.ts';
import type { UploadedVideo } from './videos.ts';
import {
  DEFAULT_PLATFORMS,
  formatPlatformList,
  getPlatform,
  isPlatform,
  listingPlatforms,
  managedPlatforms,
  otherPlatforms,
  PLATFORM_NAMES,
} from './platforms.ts';
import { Publisher } from './publisher.ts';
import type { JobQueue } from './queue.ts';
import { fetchRemoteImage } from './remote-images.ts';
import type { DownloadedImage } from './remote-images.ts';
import { SalesMonitor } from './sales.ts';
import { parseDimensions, parseWeight, shippingTierFromWeight } from './shipping.ts';
import type { ListingStore } from './store.ts';
import { priceForPlatform } from './types.ts';
import type {
  BrowserAgent,
  CompLookupResult,
  Draft,
  DraftWriter,
  ImportResult,
  ImportState,
  Listing,
  Logger,
  PackageDimensions,
  PackageWeight,
  Platform,
  PlatformState,
  Poster,
  PublishMode,
  SoldComp,
} from './types.ts';
import { itemIdFromUrl, normalizeItemId, normalizeUrl, platformUrl } from './urls.ts';

export interface AppOptions {
  /** Enabled marketplaces, in the order new listings are published to them. Defaults to eBay and Mercari. */
  platforms?: readonly Platform[];
  publishMode: PublishMode;
  saleCheckIntervalMinutes: number;
  /** Optional local daily wall-clock HH:MM times (overrides saleCheckIntervalMinutes when non-empty). */
  saleCheckTimes?: readonly string[];
  /** Minutes between automatic status & price syncs (0 disables; runs before daily sale checks when saleCheckTimes is set). */
  statusSyncIntervalMinutes?: number;
  dryRun: boolean;
  /** Also check configured marketplaces for sales of items created outside Crosslister. */
  watchUntrackedSales?: boolean;
  dataDir: string;
  /** Max pixel length of the long edge on ingested photos (0 disables resize/compression). */
  photoMaxDimension?: number;
  /** macOS `sips` JPEG quality (1-100) for ingested photos. */
  photoJpegQuality?: number;
  /** Days after a listing is sold/delisted/cancelled before pruning non-cover photos (0 disables). */
  pruneClosedPhotosDays?: number;
  /** Days after a listing has been made live before removing local video files (0 disables). */
  pruneLiveVideosDays?: number;
  /** How often closed-listing photos and live-listing videos are checked for pruning. Default 1 hour. */
  photoPruneIntervalMs?: number;
  /** How often owed delists are retried, whatever the sale-check interval. Default 5 minutes. */
  delistRetryMs?: number;
  /** Clock override for testing scheduled sale-check times. */
  now?: () => Date;
}

export interface UserMessageEvent {
  text: string;
  listingId?: string;
}

export interface DraftPatch {
  title?: unknown;
  description?: unknown;
  price?: unknown;
  platformPrices?: Record<string, unknown>;
  quantity?: unknown;
  condition?: unknown;
  brand?: unknown;
  categoryHint?: unknown;
  shippingTier?: unknown;
  weight?: unknown;
  dimensions?: unknown;
  flaws?: unknown;
}

export interface StoragePatch {
  /** Freeform description of where the item is stored. Pass empty string to clear. */
  description?: string;
  /** Uploaded photo to set/replace, `null` to remove the existing photo, or `undefined` to keep it. */
  photo?: UploadedPhoto | null;
}

export interface CreateFromTemplateOptions {
  /**
   * Source photo filenames to copy into the new listing, in order.
   * Omit to copy all existing photos from the template; pass `[]` to copy none.
   */
  keepPhotos?: readonly string[];
  /** New photos to upload and append after any copied template photos. */
  photos?: UploadedPhoto[];
  /** Optional new videos to attach to the new listing. */
  videos?: UploadedVideo[];
  /** Optional note for the new listing. */
  note?: string;
  /** Target marketplaces for the new listing (defaults to the template's tracked platforms). */
  platforms?: readonly Platform[];
  /** Optional overrides for any draft field inherited from the template. */
  draft?: DraftPatch;
}

export interface AppDeps {
  post: Poster;
  store: ListingStore;
  queue: JobQueue;
  drafts: DraftWriter;
  browser: BrowserAgent;
  log: Logger;
  /**
   * Downloads a photo of an imported listing. Defaults to `fetchRemoteImage`, which only reaches
   * marketplace image hosts. Tests pass a fake.
   */
  images?: (url: string) => Promise<DownloadedImage>;
  /** Optional hook notified when a user sends a command or upload. */
  onUserMessage?: (event: UserMessageEvent) => void;
  /** Optional out-of-band notifier (email/webhook) for urgent and blocked-sale alerts. */
  notify?: AlertNotifier;
}

export const DEFAULT_PRUNE_CLOSED_PHOTOS_DAYS = 3;
export const DEFAULT_PRUNE_LIVE_VIDEOS_DAYS = 3;
export const PHOTO_PRUNE_INTERVAL_MS = 60 * 60_000;
const DAY_MS = 86_400_000;
const DELIST_RETRY_MS = 5 * 60_000;
const SCHEDULE_POLL_CAP_MS = 60_000;
const GMAIL_ALERT = 'gmail:fatal';

/** Returns when a closed listing became closed (ms since epoch), or undefined if it is not eligible for pruning. */
export function closedAtMs(listing: Listing): number | undefined {
  if (!['sold', 'delisted', 'cancelled'].includes(listing.status) || isOpen(listing)) return undefined;
  let ts = NaN;
  if (listing.status === 'sold') {
    const sold = Date.parse(listing.soldAt ?? '');
    ts = Number.isFinite(sold) ? sold : Date.parse(listing.updatedAt);
  } else if (listing.status === 'delisted') {
    let latest = -Infinity;
    for (const platform of listingPlatforms(listing)) {
      const parsed = Date.parse(listing.platforms[platform]?.delistedAt ?? '');
      if (Number.isFinite(parsed) && parsed > latest) latest = parsed;
    }
    ts = Number.isFinite(latest) ? latest : Date.parse(listing.updatedAt);
  } else {
    ts = Date.parse(listing.updatedAt);
  }
  return Number.isFinite(ts) ? ts : undefined;
}

/**
 * Returns when a listing was made live (ms since epoch), or undefined if it has not gone live yet.
 * When multiple platforms are published, returns the latest `publishedAt` so the retention window
 * runs from the most recent site going live.
 */
export function liveAtMs(listing: Listing): number | undefined {
  if (listing.status === 'drafting' || listing.status === 'publishing') return undefined;
  let latest = -Infinity;
  for (const platform of listingPlatforms(listing)) {
    const state = listing.platforms[platform];
    if (!state) continue;
    if (state.status === 'published') {
      const parsed = Date.parse(state.publishedAt ?? state.updatedAt);
      if (Number.isFinite(parsed) && parsed > latest) latest = parsed;
    } else if (state.publishedAt && (state.status === 'sold' || state.status === 'delisted')) {
      const parsed = Date.parse(state.publishedAt);
      if (Number.isFinite(parsed) && parsed > latest) latest = parsed;
    }
  }
  return Number.isFinite(latest) ? latest : undefined;
}

/** Returns the earliest local Date strictly after `now` matching one of the `HH:MM` times. */
export function nextScheduledRun(times: readonly string[], now: Date): Date {
  let earliest: Date | null = null;
  for (const time of times) {
    const [hourStr, minuteStr] = time.split(':');
    const hour = Number(hourStr);
    const minute = Number(minuteStr);
    if (!Number.isInteger(hour) || !Number.isInteger(minute)) continue;
    for (const dayOffset of [0, 1]) {
      const candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + dayOffset, hour, minute, 0, 0);
      if (candidate.getTime() > now.getTime() && (!earliest || candidate.getTime() < earliest.getTime())) {
        earliest = candidate;
      }
    }
  }
  if (!earliest) throw new Error('No valid scheduled sale-check times');
  return earliest;
}

export class App {
  readonly #options: AppOptions;
  readonly #platforms: readonly Platform[];
  readonly #saleCheckTimes: readonly string[];
  readonly #now: () => Date;
  readonly #deps: AppDeps;
  readonly #publisher: Publisher;
  readonly #sales: SalesMonitor;
  readonly #images: (url: string) => Promise<DownloadedImage>;
  readonly #locks = new Map<string, Promise<void>>();
  readonly #background = new Set<Promise<void>>();
  #timer: NodeJS.Timeout | undefined;
  #syncTimer: NodeJS.Timeout | undefined;
  #scheduleTimer: NodeJS.Timeout | undefined;
  #delistTimer: NodeJS.Timeout | undefined;
  #pruneTimer: NodeJS.Timeout | undefined;
  #pruning = false;
  #pruningVideos = false;
  #stopped = false;

  constructor(options: AppOptions, deps: AppDeps) {
    this.#options = options;
    this.#platforms = options.platforms && options.platforms.length > 0 ? [...options.platforms] : [...DEFAULT_PLATFORMS];
    this.#saleCheckTimes = [...(options.saleCheckTimes ?? [])];
    this.#now = options.now ?? (() => new Date());
    this.#deps = deps;
    this.#images = deps.images ?? ((url) => fetchRemoteImage(url));
    const shared = { store: deps.store, queue: deps.queue, browser: deps.browser, post: deps.post, log: deps.log, platforms: this.#platforms };
    this.#sales = new SalesMonitor({
      ...shared,
      dryRun: options.dryRun,
      watchUntrackedSales: options.watchUntrackedSales,
      notify: deps.notify,
    });
    this.#publisher = new Publisher({ ...shared, notify: deps.notify, delistOwed: (id) => this.#sales.delistOwed(id) });
  }

  /** Call after `recover()`. Starts the timers and finishes any delist a restart cut short. */
  start(): void {
    const syncMinutes = this.#options.statusSyncIntervalMinutes ?? 0;
    if (this.#saleCheckTimes.length > 0) {
      this.#armSchedule(nextScheduledRun(this.#saleCheckTimes, this.#now()));
    } else {
      const minutes = this.#options.saleCheckIntervalMinutes;
      if (minutes > 0) this.#timer = setInterval(() => this.#run('sale check', () => this.#sales.tick()), minutes * 60_000);
      if (syncMinutes > 0) {
        this.#syncTimer = setInterval(() => this.#run('status sync', () => this.#sales.syncStatus()), syncMinutes * 60_000);
      }
    }
    // Its own timer, so failed delists are retried even with sale checks turned off.
    const retry = () => this.#run('delist retry', () => this.#sales.retryFailedDelists());
    this.#delistTimer = setInterval(retry, this.#options.delistRetryMs ?? DELIST_RETRY_MS);
    retry();

    const pruneDays = this.#options.pruneClosedPhotosDays ?? DEFAULT_PRUNE_CLOSED_PHOTOS_DAYS;
    const pruneVideoDays = this.#options.pruneLiveVideosDays ?? DEFAULT_PRUNE_LIVE_VIDEOS_DAYS;
    if (pruneDays > 0 || pruneVideoDays > 0) {
      const prune = () =>
        this.#run('media prune', async () => {
          if (pruneDays > 0) await this.pruneClosedPhotos();
          if (pruneVideoDays > 0) await this.pruneLiveVideos();
        });
      this.#pruneTimer = setInterval(prune, this.#options.photoPruneIntervalMs ?? PHOTO_PRUNE_INTERVAL_MS);
      prune();
    }
  }

  #armSchedule(target: Date): void {
    if (this.#stopped) return;
    const waitMs = Math.max(0, target.getTime() - this.#now().getTime());
    const delay = Math.min(waitMs, SCHEDULE_POLL_CAP_MS);
    this.#scheduleTimer = setTimeout(() => {
      if (this.#stopped) return;
      const now = this.#now();
      if (now.getTime() >= target.getTime()) {
        const runSync = (this.#options.statusSyncIntervalMinutes ?? 0) > 0;
        this.#run('sale check', async () => {
          if (runSync) await this.#sales.syncStatus();
          await this.#sales.tick();
        });
        this.#armSchedule(nextScheduledRun(this.#saleCheckTimes, now));
      } else {
        this.#armSchedule(target);
      }
    }, delay);
  }

  stop(): void {
    this.#stopped = true;
    clearInterval(this.#timer);
    clearInterval(this.#syncTimer);
    clearTimeout(this.#scheduleTimer);
    clearInterval(this.#delistTimer);
    clearInterval(this.#pruneTimer);
  }

  /** Deletes non-cover photos for closed listings older than `pruneClosedPhotosDays`, preserving `updatedAt`. */
  async pruneClosedPhotos(): Promise<{ listings: number; photosRemoved: number; bytesFreed: number }> {
    const pruneDays = this.#options.pruneClosedPhotosDays ?? DEFAULT_PRUNE_CLOSED_PHOTOS_DAYS;
    if (pruneDays <= 0 || this.#pruning) return { listings: 0, photosRemoved: 0, bytesFreed: 0 };
    this.#pruning = true;
    let listingsPruned = 0;
    let photosRemoved = 0;
    let bytesFreed = 0;
    try {
      const cutoffMs = this.#now().getTime() - pruneDays * DAY_MS;
      const candidates = this.#deps.store.all().filter((listing) => {
        if (listing.photos.length <= 1) return false;
        const closed = closedAtMs(listing);
        return closed !== undefined && closed <= cutoffMs;
      });
      for (const candidate of candidates) {
        await this.#inListing(candidate.id, async () => {
          let removed: string[] = [];
          try {
            await this.#deps.store.update(
              candidate.id,
              (entry) => {
                if (entry.photos.length <= 1) return;
                const closed = closedAtMs(entry);
                if (closed === undefined || closed > cutoffMs) return;
                const cover = entry.photos[0]!;
                removed = entry.photos.slice(1).filter((file) => file !== cover);
                entry.photos = [cover];
              },
              { touch: false },
            );
          } catch {
            return;
          }
          if (removed.length === 0) return;
          listingsPruned += 1;
          photosRemoved += removed.length;
          for (const file of removed) {
            try {
              bytesFreed += (await stat(file)).size;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                this.#deps.log(`Could not stat pruned photo ${file}: ${error instanceof Error ? error.message : String(error)}`);
              }
            }
            await rm(file, { force: true }).catch((error: unknown) => {
              this.#deps.log(`Could not delete pruned photo ${file}: ${error instanceof Error ? error.message : String(error)}`);
            });
            await removePhotoThumbnail(file);
          }
        });
      }
      if (photosRemoved > 0) {
        this.#deps.log(
          `Pruned ${photosRemoved} non-cover photo(s) from ${listingsPruned} closed listing(s) (freed ${(bytesFreed / (1024 * 1024)).toFixed(2)} MB).`,
        );
      }
      return { listings: listingsPruned, photosRemoved, bytesFreed };
    } finally {
      this.#pruning = false;
    }
  }

  /**
   * Deletes local video files for listings that have been live (or closed) for at least
   * `pruneLiveVideosDays` days, preserving `updatedAt`. Videos added after a listing went live
   * also get a full `pruneLiveVideosDays` window based on their file mtime.
   */
  async pruneLiveVideos(): Promise<{ listings: number; videosRemoved: number; bytesFreed: number }> {
    const pruneDays = this.#options.pruneLiveVideosDays ?? DEFAULT_PRUNE_LIVE_VIDEOS_DAYS;
    if (pruneDays <= 0 || this.#pruningVideos) return { listings: 0, videosRemoved: 0, bytesFreed: 0 };
    this.#pruningVideos = true;
    let listingsPruned = 0;
    let videosRemoved = 0;
    let bytesFreed = 0;
    try {
      const cutoffMs = this.#now().getTime() - pruneDays * DAY_MS;
      const candidates = this.#deps.store.all().filter((listing) => {
        if (!listing.videos || listing.videos.length === 0) return false;
        if (listing.status === 'drafting' || listing.status === 'publishing' || isUpdating(listing)) return false;
        const eligibleAt = liveAtMs(listing) ?? closedAtMs(listing);
        return eligibleAt !== undefined && eligibleAt <= cutoffMs;
      });
      for (const candidate of candidates) {
        await this.#inListing(candidate.id, async () => {
          const latest = this.#deps.store.get(candidate.id);
          if (!latest || !latest.videos || latest.videos.length === 0) return;
          if (latest.status === 'drafting' || latest.status === 'publishing' || isUpdating(latest)) return;
          const eligibleAt = liveAtMs(latest) ?? closedAtMs(latest);
          if (eligibleAt === undefined || eligibleAt > cutoffMs) return;

          const toRemove = new Set<string>();
          const sizes = new Map<string, number>();
          for (const file of latest.videos) {
            try {
              const fileStat = await stat(file);
              if (fileStat.mtimeMs > cutoffMs) continue;
              toRemove.add(file);
              sizes.set(file, fileStat.size);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
                toRemove.add(file);
              } else {
                this.#deps.log(`Could not stat pruned video ${file}: ${error instanceof Error ? error.message : String(error)}`);
              }
            }
          }
          if (toRemove.size === 0) return;

          let removed: string[] = [];
          try {
            await this.#deps.store.update(
              candidate.id,
              (entry) => {
                if (!entry.videos || entry.videos.length === 0) return;
                if (entry.status === 'drafting' || entry.status === 'publishing' || isUpdating(entry)) return;
                const currentEligibleAt = liveAtMs(entry) ?? closedAtMs(entry);
                if (currentEligibleAt === undefined || currentEligibleAt > cutoffMs) return;
                const kept: string[] = [];
                for (const file of entry.videos) {
                  if (toRemove.has(file)) removed.push(file);
                  else kept.push(file);
                }
                if (kept.length > 0) entry.videos = kept;
                else delete entry.videos;
              },
              { touch: false },
            );
          } catch {
            return;
          }
          if (removed.length === 0) return;
          listingsPruned += 1;
          videosRemoved += removed.length;
          for (const file of removed) {
            bytesFreed += sizes.get(file) ?? 0;
            await rm(file, { force: true }).catch((error: unknown) => {
              this.#deps.log(`Could not delete pruned video ${file}: ${error instanceof Error ? error.message : String(error)}`);
            });
          }
          const videosDir = path.join(this.#options.dataDir, 'photos', candidate.id, 'videos');
          await rmdir(videosDir).catch(() => {});
        });
      }
      if (videosRemoved > 0) {
        this.#deps.log(
          `Pruned ${videosRemoved} video(s) from ${listingsPruned} live listing(s) (freed ${(bytesFreed / (1024 * 1024)).toFixed(2)} MB).`,
        );
      }
      return { listings: listingsPruned, videosRemoved, bytesFreed };
    } finally {
      this.#pruningVideos = false;
    }
  }

  /** One background sale check, as the timer does it. */
  tick(): Promise<void> {
    return this.#sales.tick();
  }

  /** One background status & price sync across all active/draft platforms. */
  syncStatus(): Promise<void> {
    return this.#sales.syncStatus();
  }

  get platforms(): readonly Platform[] {
    return this.#platforms;
  }

  get publishMode(): PublishMode {
    return this.#options.publishMode;
  }

  get dryRun(): boolean {
    return this.#options.dryRun;
  }

  get saleCheckIntervalMinutes(): number {
    return this.#options.saleCheckIntervalMinutes;
  }

  get saleCheckTimes(): readonly string[] {
    return this.#saleCheckTimes;
  }

  get statusSyncIntervalMinutes(): number {
    return this.#options.statusSyncIntervalMinutes ?? 0;
  }

  get pruneLiveVideosDays(): number {
    return this.#options.pruneLiveVideosDays ?? DEFAULT_PRUNE_LIVE_VIDEOS_DAYS;
  }

  /** Triggers an immediate sale check across live listings. */
  checkSalesNow(): void {
    this.#recordUserMessage('check sales');
    this.#run('sale check', () => this.#sales.checkNow());
  }

  /** Triggers an immediate status & price sync across all draft/live listings. */
  syncStatusNow(): void {
    this.#recordUserMessage('sync');
    this.#run('status sync', () => this.#sales.syncStatusNow());
  }

  /** Creates a listing directly from uploaded photos (and optional videos) and starts drafting in the background. */
  async createListingFromPhotos(
    files: UploadedPhoto[],
    note = '',
    platforms?: readonly Platform[],
    options?: { weight?: PackageWeight; dimensions?: PackageDimensions; quantity?: number; videos?: UploadedVideo[] },
  ): Promise<Listing> {
    if (files.length === 0) throw new Error('At least one photo is required.');
    const chosen = platforms && platforms.length > 0 ? [...new Set(platforms)] : [...this.#platforms];
    const now = new Date().toISOString();
    const id = `${now.slice(0, 10)}-${randomBytes(4).toString('hex')}`;
    const directory = path.join(this.#options.dataDir, 'photos', id);
    const saved = await savePhotoBuffers(files, directory, this.#deps.log, 0, this.#photoOptimizeOptions());
    if (saved.photos.length === 0) {
      throw new Error(`No photo could be saved. ${saved.failures[0] ?? ''}`.trim());
    }
    const videoFiles = options?.videos?.slice(0, MAX_VIDEOS_PER_LISTING) ?? [];
    let savedVideos: { videos: string[]; failures: string[] } = { videos: [], failures: [] };
    if (videoFiles.length > 0) {
      const videosDir = path.join(directory, 'videos');
      savedVideos = await saveVideoBuffers(videoFiles, videosDir, this.#deps.log, 0);
    }
    const cleanNote = note.trim();
    const initialQuantity = options?.quantity && options.quantity > 1 && chosen.includes('ebay') ? options.quantity : undefined;
    const listing: Listing = {
      id,
      note: cleanNote,
      photos: saved.photos,
      ...(savedVideos.videos.length > 0 ? { videos: savedVideos.videos } : {}),
      draft: null,
      status: 'drafting',
      mode: this.#options.publishMode,
      ...(options?.weight ? { initialWeight: { ...options.weight } } : {}),
      ...(options?.dimensions ? { initialDimensions: { ...options.dimensions } } : {}),
      ...(initialQuantity ? { initialQuantity } : {}),
      platforms: initPlatforms(chosen, now),
      delistedFrom: [],
      saleKeys: [],
      createdAt: now,
      updatedAt: now,
    };
    await this.#deps.store.insert(listing);
    const videoSummary =
      savedVideos.videos.length > 0
        ? ` and ${savedVideos.videos.length} video${savedVideos.videos.length === 1 ? '' : 's'}`
        : '';
    this.#recordUserMessage(
      `Uploaded ${saved.photos.length} photo${saved.photos.length === 1 ? '' : 's'}${videoSummary}${cleanNote ? `: ${cleanNote}` : ''}`,
      id,
    );
    if (saved.failures.length > 0) {
      await this.#say(`Skipped ${saved.failures.length} photo(s):\n${saved.failures.join('\n')}`, id);
    }
    if (savedVideos.failures.length > 0) {
      await this.#say(`Skipped ${savedVideos.failures.length} video(s):\n${savedVideos.failures.join('\n')}`, id);
    }
    await this.#say(
      `Got ${saved.photos.length} photo${saved.photos.length === 1 ? '' : 's'}${videoSummary}. Looking up a recently sold eBay comp and drafting...`,
      id,
    );
    this.#run('draft', () => this.#draft(listing));
    return listing;
  }

  /** Creates a cross-listing from a marketplace link and queues the browser import. */
  async createListingFromLink(
    text: string,
    extraPhotos: UploadedPhoto[] = [],
    options?: {
      targets?: readonly Platform[];
      mode?: PublishMode;
      review?: boolean;
      weight?: PackageWeight;
      dimensions?: PackageDimensions;
      quantity?: number;
    },
  ): Promise<{ listing?: Listing; duplicate?: boolean; error?: string }> {
    const trimmed = text.trim();
    const request = parseLinkMessage(trimmed);
    if (!request) return { error: 'Paste a supported eBay, Mercari, or Etsy listing link.' };
    if (request.otherLinks > 0) {
      return { error: 'That message has more than one listing link. Paste one link at a time.' };
    }
    const { platform: source, url, platformItemId } = request.link;
    const rawTargets = options?.targets?.length
      ? [...new Set(options.targets)]
      : request.targets?.length
        ? request.targets
        : otherPlatforms(source, this.#platforms);
    const targets = rawTargets.filter((platform) => platform !== source);
    if (targets.length === 0) {
      return {
        error: options?.targets?.length
          ? `Select at least one site other than ${PLATFORM_NAMES[source]}.`
          : `No other platform is enabled to cross-list from ${PLATFORM_NAMES[source]} (enabled: ${formatPlatformList(this.#platforms)}).`,
      };
    }
    const review = options?.review ?? request.review;
    const mode = options?.mode ?? request.mode ?? this.#options.publishMode;
    const now = new Date().toISOString();
    const id = `${now.slice(0, 10)}-${randomBytes(4).toString('hex')}`;
    const importFrom: ImportState = { platform: source, url, platformItemId, status: 'queued', attempts: 0 };
    if (review) importFrom.review = true;
    const initialQuantity = options?.quantity && options.quantity > 1 && targets.includes('ebay') ? options.quantity : undefined;
    const listing: Listing = {
      id,
      note: trimmed,
      photos: [],
      draft: null,
      status: 'drafting',
      mode,
      ...(options?.weight ? { initialWeight: { ...options.weight } } : {}),
      ...(options?.dimensions ? { initialDimensions: { ...options.dimensions } } : {}),
      ...(initialQuantity ? { initialQuantity } : {}),
      importFrom,
      platforms: initPlatforms([source, ...targets], now),
      delistedFrom: [],
      saleKeys: [],
      createdAt: now,
      updatedAt: now,
    };
    const outcome = await this.#deps.store.insertUnless(
      listing,
      (known) => isOpen(known) && tracksItem(known, source, url, platformItemId),
    );
    if (!outcome.inserted) {
      return { listing: outcome.existing, duplicate: true };
    }
    this.#recordUserMessage(
      `${trimmed}${extraPhotos.length > 0 ? ` (+${extraPhotos.length} photo${extraPhotos.length === 1 ? '' : 's'})` : ''}`,
      id,
    );
    const targetNames = formatPlatformList(targets);
    const how = review
      ? `then show it to you before cross-listing to ${targetNames}`
      : `then ${modePhrase(listing.mode)} on ${targetNames}`;
    const extra =
      extraPhotos.length > 0
        ? ` Your ${extraPhotos.length} attached photo${extraPhotos.length === 1 ? '' : 's'} will be added after its photos.`
        : '';
    await this.#say(`Reading your ${PLATFORM_NAMES[source]} listing, ${how}.${extra}`, id);
    this.#run('link import', () => this.#import(listing.id, extraPhotos));
    return { listing };
  }

  /**
   * Creates a new listing in `review` status using an existing listing (open or sold/closed) as a template.
   * Copies selected template photos into an isolated directory, appends any newly uploaded photos/videos,
   * and applies optional draft overrides without running AI drafting.
   */
  async createListingFromTemplate(
    sourceListingId: string,
    options: CreateFromTemplateOptions = {},
  ): Promise<{ listing?: Listing; error?: string; statusCode?: number }> {
    const source = this.#deps.store.get(sourceListingId);
    if (!source) return { error: 'Template listing not found.', statusCode: 404 };
    if (!source.draft) {
      return { error: 'This listing does not have a draft yet and cannot be used as a template.', statusCode: 400 };
    }

    const patched = applyDraftPatch(source.draft, options.draft ?? {});
    if (patched.errors.length > 0 || !patched.draft) {
      return { error: patched.errors.join('; ') || 'Invalid draft fields.', statusCode: 400 };
    }
    const nextDraft = patched.draft;

    const sourceByName = new Map<string, string>(source.photos.map((file) => [path.basename(file), file]));
    const requestedKeep =
      options.keepPhotos === undefined ? source.photos.map((file) => path.basename(file)) : [...options.keepPhotos];
    const seenKeep = new Set<string>();
    const filesToCopy: string[] = [];
    for (const filename of requestedKeep) {
      if (seenKeep.has(filename)) continue;
      const matched = sourceByName.get(filename);
      if (!matched) {
        return { error: `Unknown template photo "${filename}".`, statusCode: 400 };
      }
      seenKeep.add(filename);
      filesToCopy.push(matched);
    }

    const newPhotos = options.photos ?? [];
    if (filesToCopy.length === 0 && newPhotos.length === 0) {
      return { error: 'Keep at least one template photo or add a new photo.', statusCode: 400 };
    }

    const fallbackPlatforms = listingPlatforms(source, this.#platforms);
    const chosen =
      options.platforms && options.platforms.length > 0
        ? [...new Set(options.platforms)]
        : fallbackPlatforms.length > 0
          ? fallbackPlatforms
          : [...this.#platforms];

    if (!chosen.includes('ebay') && nextDraft.quantity !== undefined) {
      delete nextDraft.quantity;
    }

    const now = new Date().toISOString();
    const id = `${now.slice(0, 10)}-${randomBytes(4).toString('hex')}`;
    const directory = path.join(this.#options.dataDir, 'photos', id);
    await mkdir(directory, { recursive: true });

    const copiedPhotos: string[] = [];
    const copyFailures: string[] = [];
    try {
      for (const sourceFile of filesToCopy) {
        const base = path.basename(sourceFile);
        const strippedBase = base.replace(/^\d+-/, '') || base;
        const ext = path.extname(base).toLowerCase().replace(/^\./, '') || 'jpg';
        const mime = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : 'image/jpeg';
        const targetName = photoFilename(copiedPhotos.length, strippedBase, mime);
        const targetPath = path.join(directory, targetName);
        try {
          await copyFile(sourceFile, targetPath);
          copiedPhotos.push(targetPath);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          this.#deps.log(`Template photo ${base}: ${reason}`);
          copyFailures.push(`${base}: ${reason}`);
        }
      }

      let savedNew: { photos: string[]; failures: string[] } = { photos: [], failures: [] };
      if (newPhotos.length > 0) {
        savedNew = await savePhotoBuffers(
          newPhotos,
          directory,
          this.#deps.log,
          copiedPhotos.length,
          this.#photoOptimizeOptions(),
        );
      }

      const allPhotos = [...copiedPhotos, ...savedNew.photos];
      if (allPhotos.length === 0) {
        await rm(directory, { recursive: true, force: true }).catch(() => {});
        const detail = copyFailures[0] ?? savedNew.failures[0] ?? '';
        return { error: `No photo could be saved. ${detail}`.trim(), statusCode: 400 };
      }

      const videoFiles = options.videos?.slice(0, MAX_VIDEOS_PER_LISTING) ?? [];
      let savedVideos: { videos: string[]; failures: string[] } = { videos: [], failures: [] };
      if (videoFiles.length > 0) {
        const videosDir = path.join(directory, 'videos');
        savedVideos = await saveVideoBuffers(videoFiles, videosDir, this.#deps.log, 0);
      }

      const cleanNote = (options.note ?? '').trim();
      const listing: Listing = {
        id,
        note: cleanNote,
        photos: allPhotos,
        ...(savedVideos.videos.length > 0 ? { videos: savedVideos.videos } : {}),
        draft: nextDraft,
        status: 'review',
        mode: this.#options.publishMode,
        templateFrom: source.id,
        platforms: initPlatforms(chosen, now),
        delistedFrom: [],
        saleKeys: [],
        createdAt: now,
        updatedAt: now,
      };
      await this.#deps.store.insert(listing);

      const videoSummary =
        savedVideos.videos.length > 0
          ? ` and ${savedVideos.videos.length} video${savedVideos.videos.length === 1 ? '' : 's'}`
          : '';
      this.#recordUserMessage(
        `Created from template "${source.draft.title}" (${source.id}) with ${allPhotos.length} photo${allPhotos.length === 1 ? '' : 's'}${videoSummary}`,
        id,
      );
      const photoFailures = [...copyFailures, ...savedNew.failures];
      if (photoFailures.length > 0) {
        await this.#say(`Skipped ${photoFailures.length} photo(s):\n${photoFailures.join('\n')}`, id);
      }
      if (savedVideos.failures.length > 0) {
        await this.#say(`Skipped ${savedVideos.failures.length} video(s):\n${savedVideos.failures.join('\n')}`, id);
      }
      await this.#say(
        `Created from template "${source.draft.title}" (${source.id}). Ready to review and publish.`,
        id,
      );
      return { listing };
    } catch (error) {
      await rm(directory, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  /** Appends uploaded photos to an existing listing (and optionally runs a command such as "update"). */
  async addListingPhotos(
    listingId: string,
    photos: UploadedPhoto[],
    text = '',
  ): Promise<{ listing?: Listing; error?: string; statusCode?: number }> {
    const initial = this.#deps.store.get(listingId);
    if (!initial) return { error: 'Listing not found.', statusCode: 404 };
    if (photos.length === 0) return { error: 'At least one photo is required.', statusCode: 400 };
    let result: { listing?: Listing; error?: string; statusCode?: number } = {};
    await this.#inListing(listingId, async () => {
      const current = this.#deps.store.get(listingId);
      if (!current) {
        result = { error: 'Listing not found.', statusCode: 404 };
        return;
      }
      if (current.status === 'drafting' && current.importFrom) {
        result = { error: 'Still importing. One moment.', statusCode: 409 };
        return;
      }
      if (current.status === 'publishing') {
        result = { error: 'Already publishing.', statusCode: 409 };
        return;
      }
      if (isUpdating(current)) {
        result = { error: 'Already updating.', statusCode: 409 };
        return;
      }
      if (['sold', 'delisted', 'cancelled'].includes(current.status)) {
        result = { error: `This listing is ${current.status}.`, statusCode: 409 };
        return;
      }
      const directory = path.join(this.#options.dataDir, 'photos', current.id);
      const saved = await savePhotoBuffers(photos, directory, this.#deps.log, nextPhotoIndex(current.photos), this.#photoOptimizeOptions());
      if (saved.failures.length > 0) {
        await this.#say(`Skipped ${saved.failures.length} photo(s):\n${saved.failures.join('\n')}`, current.id);
      }
      if (saved.photos.length === 0) {
        result = { error: `No photo could be saved. ${saved.failures[0] ?? ''}`.trim(), statusCode: 400 };
        return;
      }
      let appended = false;
      let rejectedReason = '';
      let updated: Listing;
      try {
        updated = await this.#deps.store.update(current.id, (entry) => {
          if (entry.status === 'publishing') {
            rejectedReason = 'Already publishing.';
            return;
          }
          if (isUpdating(entry)) {
            rejectedReason = 'Already updating.';
            return;
          }
          if (['sold', 'delisted', 'cancelled'].includes(entry.status)) {
            rejectedReason = `This listing is ${entry.status}.`;
            return;
          }
          if (entry.status === 'drafting' && entry.importFrom) {
            rejectedReason = 'Still importing. One moment.';
            return;
          }
          entry.photos.push(...saved.photos);
          appended = true;
        });
      } catch {
        for (const file of saved.photos) {
          await rm(file, { force: true }).catch(() => {});
          await removePhotoThumbnail(file);
        }
        result = { error: 'Listing not found.', statusCode: 404 };
        return;
      }
      if (!appended) {
        for (const file of saved.photos) {
          await rm(file, { force: true }).catch(() => {});
          await removePhotoThumbnail(file);
        }
        result = { error: rejectedReason || 'Could not add photos right now.', statusCode: 409 };
        return;
      }
      const note = text.trim();
      this.#recordUserMessage(
        `Added ${saved.photos.length} photo${saved.photos.length === 1 ? '' : 's'}${note ? `: ${note}` : ''}`,
        updated.id,
      );
      if (updated.status === 'drafting') {
        await this.#say(
          `Added ${saved.photos.length} photo${saved.photos.length === 1 ? '' : 's'} (total ${updated.photos.length}). They will be included with this listing once the draft finishes.`,
          updated.id,
        );
        result = { listing: this.#deps.store.get(listingId) };
        return;
      }
      if (!updated.draft || updated.status === 'error') {
        await this.#say(
          `Added ${saved.photos.length} photo${saved.photos.length === 1 ? '' : 's'} (total ${updated.photos.length}). Reply "retry" to ${updated.importFrom ? 'import' : 'draft'}.`,
          updated.id,
        );
        result = { listing: this.#deps.store.get(listingId) };
        return;
      }
      const parsed = parseThreadCommand(note);
      if (parsed.kind === 'edit') {
        await this.#edit(updated, parsed, saved.photos);
      } else {
        await this.#say(`Added ${saved.photos.length} photo${saved.photos.length === 1 ? '' : 's'} (total ${updated.photos.length}).`, updated.id);
        await this.#handleCommand(updated.id, note);
      }
      result = { listing: this.#deps.store.get(listingId) };
    });
    return result;
  }

  /** Appends uploaded videos to an existing listing. */
  async addListingVideos(
    listingId: string,
    videos: UploadedVideo[],
  ): Promise<{ listing?: Listing; error?: string; statusCode?: number }> {
    const initial = this.#deps.store.get(listingId);
    if (!initial) return { error: 'Listing not found.', statusCode: 404 };
    if (videos.length === 0) return { error: 'At least one video is required.', statusCode: 400 };
    let result: { listing?: Listing; error?: string; statusCode?: number } = {};
    await this.#inListing(listingId, async () => {
      const current = this.#deps.store.get(listingId);
      if (!current) {
        result = { error: 'Listing not found.', statusCode: 404 };
        return;
      }
      if (current.status === 'drafting' && current.importFrom) {
        result = { error: 'Still importing. One moment.', statusCode: 409 };
        return;
      }
      if (current.status === 'publishing') {
        result = { error: 'Already publishing.', statusCode: 409 };
        return;
      }
      if (isUpdating(current)) {
        result = { error: 'Already updating.', statusCode: 409 };
        return;
      }
      if (['sold', 'delisted', 'cancelled'].includes(current.status)) {
        result = { error: `This listing is ${current.status}.`, statusCode: 409 };
        return;
      }
      const existingVideos = current.videos ?? [];
      if (existingVideos.length + videos.length > MAX_VIDEOS_PER_LISTING) {
        result = { error: `A listing can have at most ${MAX_VIDEOS_PER_LISTING} videos.`, statusCode: 400 };
        return;
      }
      const videosDir = path.join(this.#options.dataDir, 'photos', current.id, 'videos');
      const saved = await saveVideoBuffers(videos, videosDir, this.#deps.log, nextVideoIndex(existingVideos));
      if (saved.failures.length > 0) {
        await this.#say(`Skipped ${saved.failures.length} video(s):\n${saved.failures.join('\n')}`, current.id);
      }
      if (saved.videos.length === 0) {
        result = { error: `No video could be saved. ${saved.failures[0] ?? ''}`.trim(), statusCode: 400 };
        return;
      }
      let appended = false;
      let rejectedReason = '';
      let updated: Listing;
      try {
        updated = await this.#deps.store.update(current.id, (entry) => {
          if (entry.status === 'publishing') {
            rejectedReason = 'Already publishing.';
            return;
          }
          if (isUpdating(entry)) {
            rejectedReason = 'Already updating.';
            return;
          }
          if (['sold', 'delisted', 'cancelled'].includes(entry.status)) {
            rejectedReason = `This listing is ${entry.status}.`;
            return;
          }
          if (entry.status === 'drafting' && entry.importFrom) {
            rejectedReason = 'Still importing. One moment.';
            return;
          }
          const list = entry.videos ?? [];
          if (list.length + saved.videos.length > MAX_VIDEOS_PER_LISTING) {
            rejectedReason = `A listing can have at most ${MAX_VIDEOS_PER_LISTING} videos.`;
            return;
          }
          entry.videos = [...list, ...saved.videos];
          appended = true;
        });
      } catch {
        for (const file of saved.videos) await rm(file, { force: true }).catch(() => {});
        result = { error: 'Listing not found.', statusCode: 404 };
        return;
      }
      if (!appended) {
        for (const file of saved.videos) await rm(file, { force: true }).catch(() => {});
        result = { error: rejectedReason || 'Could not add videos right now.', statusCode: 409 };
        return;
      }
      this.#recordUserMessage(`Added ${saved.videos.length} video${saved.videos.length === 1 ? '' : 's'}`, updated.id);
      await this.#say(
        `Added ${saved.videos.length} video${saved.videos.length === 1 ? '' : 's'} (total ${updated.videos?.length ?? 0}).`,
        updated.id,
      );
      result = { listing: updated };
    });
    return result;
  }

  /** Removes a saved local video from a listing and deletes it from disk. */
  async removeListingVideo(
    listingId: string,
    filename: string,
  ): Promise<{ listing?: Listing; error?: string; statusCode?: number }> {
    const initial = this.#deps.store.get(listingId);
    if (!initial) return { error: 'Listing not found.', statusCode: 404 };
    let result: { listing?: Listing; error?: string; statusCode?: number } = {};
    await this.#inListing(listingId, async () => {
      const current = this.#deps.store.get(listingId);
      if (!current) {
        result = { error: 'Listing not found.', statusCode: 404 };
        return;
      }
      if (current.status === 'publishing') {
        result = { error: 'Already publishing.', statusCode: 409 };
        return;
      }
      if (isUpdating(current)) {
        result = { error: 'Already updating.', statusCode: 409 };
        return;
      }
      const existing = current.videos ?? [];
      const target = existing.find((file) => path.basename(file) === filename);
      if (!target) {
        result = { error: 'Video not found.', statusCode: 404 };
        return;
      }
      let removedFile: string | undefined;
      let updated: Listing;
      try {
        updated = await this.#deps.store.update(current.id, (entry) => {
          const list = entry.videos ?? [];
          const idx = list.findIndex((file) => path.basename(file) === filename);
          if (idx === -1) return;
          removedFile = list[idx];
          const next = list.filter((_, i) => i !== idx);
          if (next.length > 0) entry.videos = next;
          else delete entry.videos;
        });
      } catch {
        result = { error: 'Listing not found.', statusCode: 404 };
        return;
      }
      if (!removedFile) {
        result = { error: 'Video not found.', statusCode: 404 };
        return;
      }
      await rm(removedFile, { force: true }).catch((error: unknown) => {
        this.#deps.log(`Could not delete video ${removedFile}: ${error instanceof Error ? error.message : String(error)}`);
      });
      const videosDir = path.join(this.#options.dataDir, 'photos', current.id, 'videos');
      await rmdir(videosDir).catch(() => {});
      this.#recordUserMessage(`Removed video ${filename}`, updated.id);
      result = { listing: updated };
    });
    return result;
  }

  /** Reorders a listing's existing photos to match the given exact list of photo filenames. */
  async reorderListingPhotos(
    listingId: string,
    filenames: readonly string[],
  ): Promise<{ listing?: Listing; error?: string; statusCode?: number }> {
    const initial = this.#deps.store.get(listingId);
    if (!initial) return { error: 'Listing not found.', statusCode: 404 };
    let result: { listing?: Listing; error?: string; statusCode?: number } = {};
    await this.#inListing(listingId, async () => {
      const current = this.#deps.store.get(listingId);
      if (!current) {
        result = { error: 'Listing not found.', statusCode: 404 };
        return;
      }
      if (current.status === 'drafting') {
        result = {
          error: current.importFrom ? 'Still importing. One moment.' : 'Still drafting. One moment.',
          statusCode: 409,
        };
        return;
      }
      if (current.status === 'publishing') {
        result = { error: 'Already publishing.', statusCode: 409 };
        return;
      }
      if (isUpdating(current)) {
        result = { error: 'Already updating.', statusCode: 409 };
        return;
      }
      if (['sold', 'delisted', 'cancelled'].includes(current.status)) {
        result = { error: `This listing is ${current.status}.`, statusCode: 409 };
        return;
      }
      const byName = new Map<string, string>(current.photos.map((file) => [path.basename(file), file]));
      if (filenames.length !== current.photos.length || byName.size !== current.photos.length) {
        result = { error: 'Photo order must include every existing photo exactly once.', statusCode: 400 };
        return;
      }
      const seen = new Set<string>();
      const reordered: string[] = [];
      for (const name of filenames) {
        if (typeof name !== 'string' || !name) {
          result = { error: 'Photo order must contain valid photo filenames.', statusCode: 400 };
          return;
        }
        if (seen.has(name)) {
          result = { error: `Duplicate photo "${name}" in order.`, statusCode: 400 };
          return;
        }
        const resolved = byName.get(name);
        if (!resolved) {
          result = { error: `Unknown photo "${name}".`, statusCode: 400 };
          return;
        }
        seen.add(name);
        reordered.push(resolved);
      }
      const same = reordered.length === current.photos.length && reordered.every((photo, index) => photo === current.photos[index]);
      if (same) {
        result = { listing: current };
        return;
      }
      let saved = false;
      let rejectedReason = '';
      let onSite: Platform[] = [];
      let updated: Listing;
      try {
        updated = await this.#deps.store.update(current.id, (entry) => {
          if (entry.status === 'drafting') {
            rejectedReason = entry.importFrom ? 'Still importing. One moment.' : 'Still drafting. One moment.';
            return;
          }
          if (entry.status === 'publishing') {
            rejectedReason = 'Already publishing.';
            return;
          }
          if (isUpdating(entry)) {
            rejectedReason = 'Already updating.';
            return;
          }
          if (['sold', 'delisted', 'cancelled'].includes(entry.status)) {
            rejectedReason = `This listing is ${entry.status}.`;
            return;
          }
          const latestByName = new Map<string, string>(entry.photos.map((file) => [path.basename(file), file]));
          if (filenames.length !== entry.photos.length || latestByName.size !== entry.photos.length) {
            rejectedReason = 'Photos changed while reordering. Please try again.';
            return;
          }
          const nextPhotos: string[] = [];
          for (const name of filenames) {
            const resolved = latestByName.get(name);
            if (!resolved) {
              rejectedReason = 'Photos changed while reordering. Please try again.';
              return;
            }
            nextPhotos.push(resolved);
          }
          entry.photos = nextPhotos;
          const tracked = listingPlatforms(entry, this.#platforms);
          onSite = tracked.filter((platform) => ['published', 'draft'].includes(entry.platforms[platform]!.status));
          for (const platform of onSite) {
            const state = entry.platforms[platform];
            if (state) state.photosDirty = true;
          }
          saved = true;
        });
      } catch {
        result = { error: 'Listing not found.', statusCode: 404 };
        return;
      }
      if (!saved) {
        result = { error: rejectedReason || 'Could not reorder photos right now.', statusCode: 409 };
        return;
      }
      this.#recordUserMessage('Reordered photos', updated.id);
      const next =
        onSite.length > 0
          ? `Reply "update" to sync the photos on ${formatPlatformList(onSite)}.`
          : 'These will be used when you reply "go".';
      await this.#say(`${photoList(updated.photos)}\n${next}`, updated.id);
      result = { listing: updated };
    });
    return result;
  }

  /** Replaces an existing listing photo (e.g. with a cropped version) under a fresh filename so caches update immediately. */
  async replaceListingPhoto(
    listingId: string,
    filename: string,
    photo: UploadedPhoto,
  ): Promise<{ listing?: Listing; error?: string; statusCode?: number }> {
    if (!filename || filename.includes('/') || filename.includes('\\') || filename.includes('..') || filename.includes('\0')) {
      return { error: 'Invalid photo filename.', statusCode: 400 };
    }
    const initial = this.#deps.store.get(listingId);
    if (!initial) return { error: 'Listing not found.', statusCode: 404 };
    let result: { listing?: Listing; error?: string; statusCode?: number } = {};
    await this.#inListing(listingId, async () => {
      const current = this.#deps.store.get(listingId);
      if (!current) {
        result = { error: 'Listing not found.', statusCode: 404 };
        return;
      }
      if (current.status === 'drafting') {
        result = {
          error: current.importFrom ? 'Still importing. One moment.' : 'Still drafting. One moment.',
          statusCode: 409,
        };
        return;
      }
      if (current.status === 'publishing') {
        result = { error: 'Already publishing.', statusCode: 409 };
        return;
      }
      if (isUpdating(current)) {
        result = { error: 'Already updating.', statusCode: 409 };
        return;
      }
      if (['sold', 'delisted', 'cancelled'].includes(current.status)) {
        result = { error: `This listing is ${current.status}.`, statusCode: 409 };
        return;
      }
      const existingIndex = current.photos.findIndex((file) => path.basename(file) === filename);
      if (existingIndex === -1) {
        result = { error: 'Photo not found.', statusCode: 404 };
        return;
      }
      const directory = path.join(this.#options.dataDir, 'photos', current.id);
      await mkdir(directory, { recursive: true });
      const targetPath = path.join(directory, croppedPhotoFilename(filename, photo.contentType));
      let savedFile = targetPath;
      try {
        await writeFile(targetPath, photo.data);
        savedFile = (await optimizePhoto(targetPath, this.#photoOptimizeOptions(), this.#deps.log)).file;
      } catch (error) {
        await rm(targetPath, { force: true }).catch(() => {});
        const reason = error instanceof Error ? error.message : String(error);
        result = { error: `Could not save cropped photo: ${reason}`, statusCode: 500 };
        return;
      }
      let replaced = false;
      let rejectedReason = '';
      let rejectedStatus = 409;
      let oldFile = '';
      let replacedIndex = existingIndex;
      let onSite: Platform[] = [];
      let updated: Listing;
      try {
        updated = await this.#deps.store.update(current.id, (entry) => {
          if (entry.status === 'drafting') {
            rejectedReason = entry.importFrom ? 'Still importing. One moment.' : 'Still drafting. One moment.';
            return;
          }
          if (entry.status === 'publishing') {
            rejectedReason = 'Already publishing.';
            return;
          }
          if (isUpdating(entry)) {
            rejectedReason = 'Already updating.';
            return;
          }
          if (['sold', 'delisted', 'cancelled'].includes(entry.status)) {
            rejectedReason = `This listing is ${entry.status}.`;
            return;
          }
          const idx = entry.photos.findIndex((file) => path.basename(file) === filename);
          if (idx === -1) {
            rejectedReason = 'Photo not found.';
            rejectedStatus = 404;
            return;
          }
          oldFile = entry.photos[idx]!;
          replacedIndex = idx;
          entry.photos[idx] = savedFile;
          const tracked = listingPlatforms(entry, this.#platforms);
          onSite = tracked.filter((platform) => ['published', 'draft'].includes(entry.platforms[platform]!.status));
          for (const platform of onSite) {
            const state = entry.platforms[platform];
            if (state) state.photosDirty = true;
          }
          replaced = true;
        });
      } catch {
        await rm(savedFile, { force: true }).catch(() => {});
        await removePhotoThumbnail(savedFile);
        result = { error: 'Listing not found.', statusCode: 404 };
        return;
      }
      if (!replaced) {
        await rm(savedFile, { force: true }).catch(() => {});
        await removePhotoThumbnail(savedFile);
        result = { error: rejectedReason || 'Could not replace photo right now.', statusCode: rejectedStatus };
        return;
      }
      if (oldFile && oldFile !== savedFile && !updated.photos.includes(oldFile)) {
        await rm(oldFile, { force: true }).catch(() => {});
        await removePhotoThumbnail(oldFile);
      }
      this.#recordUserMessage(`Cropped photo ${replacedIndex + 1}`, updated.id);
      const next =
        onSite.length > 0
          ? `Reply "update" to sync the photos on ${formatPlatformList(onSite)}.`
          : 'These will be used when you reply "go".';
      await this.#say(`Cropped photo ${replacedIndex + 1}.\n${next}`, updated.id);
      result = { listing: updated };
    });
    return result;
  }

  /** Permanently removes a listing and its saved local photos from the app. Does not delist on marketplaces. */
  async deleteListing(listingId: string): Promise<{ deleted?: true; listing?: Listing; error?: string; statusCode?: number }> {
    const initial = this.#deps.store.get(listingId);
    if (!initial) return { error: 'Listing not found.', statusCode: 404 };
    let result: { deleted?: true; listing?: Listing; error?: string; statusCode?: number } = {};
    await this.#inListing(listingId, async () => {
      const current = this.#deps.store.get(listingId);
      if (!current) {
        result = { error: 'Listing not found.', statusCode: 404 };
        return;
      }
      if (current.status === 'drafting') {
        result = {
          error: current.importFrom
            ? 'Still importing. Wait for it to finish or cancel first.'
            : 'Still drafting. Wait for it to finish before deleting.',
          statusCode: 409,
        };
        return;
      }
      if (current.status === 'publishing') {
        result = { error: 'Still publishing. Wait for it to finish before deleting.', statusCode: 409 };
        return;
      }
      if (isUpdating(current)) {
        result = { error: 'Still updating. Wait for it to finish before deleting.', statusCode: 409 };
        return;
      }
      const removed = await this.#deps.store.delete(listingId);
      if (!removed) {
        result = { error: 'Listing not found.', statusCode: 404 };
        return;
      }
      const directory = path.join(this.#options.dataDir, 'photos', listingId);
      await rm(directory, { recursive: true, force: true }).catch((error: unknown) => {
        this.#deps.log(`Could not delete photo folder ${directory}: ${error instanceof Error ? error.message : String(error)}`);
      });
      result = { deleted: true, listing: removed };
    });
    return result;
  }

  /** Applies structured draft edits directly from the Web UI form. */
  async updateDraft(
    listingId: string,
    patch: DraftPatch,
  ): Promise<{ listing?: Listing; error?: string; statusCode?: number }> {
    const initial = this.#deps.store.get(listingId);
    if (!initial) return { error: 'Listing not found.', statusCode: 404 };
    let result: { listing?: Listing; error?: string; statusCode?: number } = {};
    await this.#inListing(listingId, async () => {
      const current = this.#deps.store.get(listingId);
      if (!current) {
        result = { error: 'Listing not found.', statusCode: 404 };
        return;
      }
      if (current.status === 'drafting') {
        result = { error: current.importFrom ? 'Still importing. One moment.' : 'Still drafting. One moment.', statusCode: 409 };
        return;
      }
      if (current.status === 'publishing') {
        result = { error: 'Already publishing.', statusCode: 409 };
        return;
      }
      if (isUpdating(current)) {
        result = { error: 'Already updating.', statusCode: 409 };
        return;
      }
      if (['sold', 'delisted', 'cancelled'].includes(current.status)) {
        result = { error: `This listing is ${current.status}.`, statusCode: 409 };
        return;
      }
      if (!current.draft || current.status === 'error') {
        result = { error: 'There is no draft yet.', statusCode: 409 };
        return;
      }

      const patched = applyDraftPatch(current.draft, patch);
      if (patched.errors.length > 0 || !patched.draft) {
        result = { error: patched.errors.join('; ') || 'Invalid draft fields.', statusCode: 400 };
        return;
      }
      const next = patched.draft;

      const updated = await this.#deps.store.update(current.id, (entry) => {
        if (entry.status === 'review' || entry.status === 'listed') entry.draft = next;
      });
      this.#recordUserMessage('Saved draft edits', updated.id);
      const tracked = listingPlatforms(updated, this.#platforms);
      const onSite = tracked.filter((platform) => ['published', 'draft'].includes(updated.platforms[platform]!.status));
      const unfinished = tracked.some((platform) => ['pending', 'needs_human', 'error'].includes(updated.platforms[platform]!.status));
      const onSiteNames = formatPlatformList(onSite);
      const footer =
        onSite.length === 0
          ? undefined
          : unfinished
            ? `Reply "update" to push changes to ${onSiteNames}, or "go" / "retry" for the rest.`
            : `Reply "update" to push these changes to ${onSiteNames}.`;
      await this.#say(draftMessage(next, this.#options.publishMode, 'Updated draft', footer, this.#platforms, updated.comp), updated.id);
      result = { listing: updated };
    });
    return result;
  }

  /**
   * Saves, updates, or clears the private storage location (description and/or photo) for a listing.
   * Storage info is strictly local (never published to marketplaces) and is preserved after selling.
   */
  async updateStorageLocation(
    listingId: string,
    patch: StoragePatch,
  ): Promise<{ listing?: Listing; error?: string; statusCode?: number }> {
    const initial = this.#deps.store.get(listingId);
    if (!initial) return { error: 'Listing not found.', statusCode: 404 };
    const MAX_STORAGE_DESCRIPTION = 500;
    if (patch.description !== undefined && patch.description.trim().length > MAX_STORAGE_DESCRIPTION) {
      return {
        error: `Storage description must be ${MAX_STORAGE_DESCRIPTION} characters or fewer.`,
        statusCode: 400,
      };
    }

    let result: { listing?: Listing; error?: string; statusCode?: number } = {};
    await this.#inListing(listingId, async () => {
      const current = this.#deps.store.get(listingId);
      if (!current) {
        result = { error: 'Listing not found.', statusCode: 404 };
        return;
      }

      let newPhotoPath: string | undefined;
      if (patch.photo) {
        const storageDir = path.join(this.#options.dataDir, 'photos', current.id, 'storage');
        const uniquePhoto: UploadedPhoto = {
          ...patch.photo,
          name: `storage-${randomBytes(4).toString('hex')}-${patch.photo.name}`,
        };
        const saved = await savePhotoBuffers([uniquePhoto], storageDir, this.#deps.log, 0, this.#photoOptimizeOptions());
        if (saved.photos.length === 0) {
          result = { error: `Could not save storage photo. ${saved.failures[0] ?? ''}`.trim(), statusCode: 400 };
          return;
        }
        newPhotoPath = saved.photos[0]!;
      }

      let previousPhotoToDelete: string | undefined;
      let updated: Listing;
      try {
        updated = await this.#deps.store.update(current.id, (entry) => {
          const prev = entry.storage;
          const nextDescription =
            patch.description !== undefined ? patch.description.trim() : (prev?.description ?? '');
          let nextPhoto = prev?.photo;
          if (newPhotoPath) {
            if (prev?.photo && prev.photo !== newPhotoPath) previousPhotoToDelete = prev.photo;
            nextPhoto = newPhotoPath;
          } else if (patch.photo === null) {
            if (prev?.photo) previousPhotoToDelete = prev.photo;
            nextPhoto = undefined;
          }
          if (!nextDescription && !nextPhoto) {
            delete entry.storage;
          } else {
            entry.storage = {
              ...(nextDescription ? { description: nextDescription } : {}),
              ...(nextPhoto ? { photo: nextPhoto } : {}),
              updatedAt: new Date().toISOString(),
            };
          }
        });
      } catch {
        if (newPhotoPath) {
          await rm(newPhotoPath, { force: true }).catch(() => {});
          await removePhotoThumbnail(newPhotoPath);
        }
        result = { error: 'Listing not found.', statusCode: 404 };
        return;
      }

      if (previousPhotoToDelete) {
        await rm(previousPhotoToDelete, { force: true }).catch((error: unknown) => {
          this.#deps.log(
            `Could not delete old storage photo ${previousPhotoToDelete}: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
        await removePhotoThumbnail(previousPhotoToDelete);
      }

      const summary = updated.storage
        ? [
            updated.storage.description ? `Updated storage location: ${updated.storage.description}` : 'Updated storage photo',
            updated.storage.description && newPhotoPath ? '(+ photo)' : '',
          ]
            .filter(Boolean)
            .join(' ')
        : 'Cleared storage location';
      this.#recordUserMessage(summary, updated.id);
      result = { listing: updated };
    });
    return result;
  }

  /** Publishes a listing to one or more chosen platforms. */
  async publishListing(
    listingId: string,
    options: { platforms?: readonly Platform[]; mode?: PublishMode } = {},
  ): Promise<{ listing?: Listing; error?: string; statusCode?: number }> {
    const initial = this.#deps.store.get(listingId);
    if (!initial) return { error: 'Listing not found.', statusCode: 404 };
    if (options.platforms !== undefined && options.platforms.length === 0) {
      return { error: 'Select at least one site to list on.', statusCode: 400 };
    }
    let result: { listing?: Listing; error?: string; statusCode?: number } = {};
    await this.#inListing(listingId, async () => {
      const current = this.#deps.store.get(listingId);
      if (!current) {
        result = { error: 'Listing not found.', statusCode: 404 };
        return;
      }
      if (current.status === 'drafting') {
        result = { error: current.importFrom ? 'Still importing. One moment.' : 'Still drafting. One moment.', statusCode: 409 };
        return;
      }
      if (current.status === 'publishing') {
        result = { error: 'Already publishing.', statusCode: 409 };
        return;
      }
      if (isUpdating(current)) {
        result = { error: 'Already updating.', statusCode: 409 };
        return;
      }
      if (['sold', 'delisted', 'cancelled'].includes(current.status)) {
        result = { error: `This listing is ${current.status}.`, statusCode: 409 };
        return;
      }
      if (!current.draft || current.status === 'error') {
        result = { error: 'There is no draft yet.', statusCode: 409 };
        return;
      }
      const mode = options.mode ?? (current.importFrom ? current.mode : this.#options.publishMode);
      const only = options.platforms
        ? [...new Set(options.platforms)]
        : current.importFrom
          ? managedPlatforms(current, this.#platforms)
          : undefined;
      const labelPlatforms = only ?? listingPlatforms(current, this.#platforms);
      const actionLabel = mode === 'live' ? 'Publish live' : 'Save drafts';
      this.#recordUserMessage(`${actionLabel} on ${formatPlatformList(labelPlatforms)}`, current.id);
      await this.#publish(current, mode, false, only);
      result = { listing: this.#deps.store.get(listingId) };
    });
    return result;
  }

  /** Runs a listing command (structured edit, action, or free-text AI edit). */
  async runListingCommand(
    listingId: string,
    text: string,
  ): Promise<{ listing?: Listing; error?: string; statusCode?: number }> {
    const listing = this.#deps.store.get(listingId);
    if (!listing) return { error: 'Listing not found.', statusCode: 404 };
    const trimmed = text.trim();
    if (!trimmed) return { error: 'Command cannot be empty.', statusCode: 400 };
    this.#recordUserMessage(trimmed, listing.id);
    await this.#inListing(listing.id, () => this.#handleCommand(listing.id, trimmed));
    return { listing: this.#deps.store.get(listingId) };
  }

  /**
   * Triggered by an incoming sale email (e.g. Gmail IMAP IDLE); checks only that platform.
   * Returns at once: the check runs in the background, and `idle()` waits for it.
   */
  handleSaleEmail(email: { platform: Platform; subject?: string }): void {
    if (this.#stopped) return;
    const name = PLATFORM_NAMES[email.platform];
    const subject = email.subject ? ` ("${email.subject.slice(0, 120)}")` : '';
    this.#deps.log(`gmail: ${name} sold email${subject}; checking ${name} sales`);
    const trigger = { source: 'email' as const, ...(email.subject ? { subject: email.subject } : {}) };
    this.#run('gmail sale check', () => this.#sales.checkPlatform(email.platform, trigger));
  }

  /** The Gmail watcher stopped for good (bad password, missing label). Said once until it works again. */
  async gmailFailed(detail: string): Promise<void> {
    const { store, log } = this.#deps;
    log(`Gmail watch stopped: ${detail}`);
    if (this.#stopped || !(await store.addAlert(GMAIL_ALERT, detail))) return;
    const minutes = this.#options.saleCheckIntervalMinutes;
    const fallback =
      this.#saleCheckTimes.length > 0
        ? `Sales are still checked daily at ${this.#saleCheckTimes.join(', ')}.`
        : minutes > 0
          ? `Sales are still checked every ${minutes} min.`
          : 'Sale checks are off, so click "Check Sales" to look for sales.';
    const text =
      `Gmail sale-email watch stopped: ${detail}\n` +
      `Fix GMAIL_USER, GMAIL_APP_PASSWORD or GMAIL_MAILBOX in .env and restart. ${fallback}`;
    try {
      await this.#deps.post(text);
    } catch (error) {
      await store.clearAlert(GMAIL_ALERT);
      log(`Activity post failed: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    if (this.#deps.notify) {
      try {
        await this.#deps.notify({
          key: GMAIL_ALERT,
          severity: 'warning',
          title: 'Gmail sale-email watch stopped',
          body: text,
        });
      } catch (error) {
        log(`Alert notify failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** The Gmail watcher is running: a later failure is worth saying again. */
  async gmailReady(): Promise<void> {
    await this.#deps.store.clearAlert(GMAIL_ALERT);
  }

  /** Resolves once all work started so far, and anything it started, has finished. */
  async idle(): Promise<void> {
    while (this.#background.size > 0) await Promise.allSettled([...this.#background]);
  }

  /** Cleans up after a crash or restart in the middle of something. */
  async recover(): Promise<void> {
    for (const entry of this.#deps.store.all()) {
      const { id, status, platforms, importFrom, cancelRequested } = entry;
      const tracked = listingPlatforms(entry, this.#platforms);
      const interrupted = tracked.filter((platform) => ['queued', 'publishing'].includes(platforms[platform]!.status));
      const interruptedUpdates = tracked.filter((platform) =>
        ['queued', 'updating'].includes(platforms[platform]!.update?.status ?? ''),
      );
      if (status !== 'drafting' && status !== 'publishing' && interrupted.length === 0 && interruptedUpdates.length === 0) continue;
      const listing = await this.#deps.store.update(id, (current) => {
        for (const platform of interrupted) {
          const state = current.platforms[platform];
          if (!state) continue;
          if (state.status === 'publishing') {
            state.status = 'needs_human';
            state.detail = 'interrupted by a restart; check the site for a half-finished listing';
          } else {
            state.status = 'pending';
            state.detail = 'interrupted by a restart';
          }
        }
        for (const platform of interruptedUpdates) {
          const state = current.platforms[platform];
          if (!state) continue;
          if (state.update?.status === 'updating') {
            state.update = {
              status: 'needs_human',
              attempts: state.update.attempts,
              detail: 'interrupted by a restart; check the site for partial changes',
            };
          } else if (state.update?.status === 'queued') {
            state.update = { status: 'error', attempts: state.update.attempts, detail: 'interrupted by a restart' };
          }
        }
        if (current.status === 'drafting' && current.importFrom) {
          // Reading a listing changes nothing, but it is never re-run without being asked.
          const { importFrom: state } = current;
          if (current.cancelRequested) {
            current.status = 'cancelled';
          } else {
            current.status = 'error';
            if (state.status !== 'done') {
              state.status = 'error';
              state.detail = 'interrupted by a restart';
            }
          }
        } else if (current.status === 'drafting') current.status = 'error';
        if (current.status === 'publishing') {
          const listed = listingPlatforms(current, this.#platforms).some((platform) =>
            ['published', 'draft'].includes(current.platforms[platform]!.status),
          );
          current.status = listed ? 'listed' : 'review';
        }
      });
      if (status === 'drafting' && importFrom && cancelRequested) {
        await this.#say('Cancelled. Nothing was cross-listed.', id);
        continue;
      }
      const what =
        status === 'drafting' && importFrom
          ? `Importing the ${PLATFORM_NAMES[importFrom.platform]} listing was interrupted. Nothing was cross-listed.`
          : status === 'drafting'
            ? 'Drafting was interrupted.'
            : interruptedUpdates.length > 0 && status !== 'publishing' && interrupted.length === 0
              ? `Updating was interrupted.\n${platformLines(listing, this.#platforms)}`
              : `Publishing was interrupted.\n${platformLines(listing, this.#platforms)}`;
      await this.#say(`${what}\nReply "retry" to continue.`, id);
    }
  }

  // ---- Drafting --------------------------------------------------------------------------------

  async #draft(listing: Listing): Promise<void> {
    const { store, drafts, log } = this.#deps;
    try {
      const photos = listing.photos;
      if (photos.length === 0) throw new Error('No photos available to draft.');
      const targets = listingPlatforms(listing, this.#platforms);
      // Pass 1 only needs title/brand to query eBay sold comps; send at most 2 cover photos to save tokens/latency.
      const initialPhotos = photos.slice(0, 2);
      const initialDraft = await drafts.create(initialPhotos, listing.note, undefined, targets);
      if (store.get(listing.id)?.status !== 'drafting') return; // closed meanwhile

      const compResult = await this.#findSoldComp(listing.id, initialDraft, listing.note);
      if (store.get(listing.id)?.status !== 'drafting') return;

      let draft = initialDraft;
      let comp: SoldComp | undefined;
      let compNote: string | undefined;
      let sawAllPhotos = initialPhotos.length >= (store.get(listing.id)?.photos.length ?? photos.length);

      if (compResult.status === 'found' && (compResult.comp || (compResult.candidates && compResult.candidates.length > 0))) {
        try {
          const latestPhotos = store.get(listing.id)?.photos ?? photos;
          if (compResult.candidates && compResult.candidates.length > 0 && drafts.createFromCandidates) {
            const picked = await drafts.createFromCandidates(latestPhotos, listing.note, compResult.candidates, targets);
            draft = picked.draft;
            comp = picked.comp;
            sawAllPhotos = true;
            if (!comp) {
              compNote = 'No close recently sold eBay comp matched the photos; drafted from your photos and note.';
            }
          } else if (compResult.comp) {
            draft = await drafts.create(latestPhotos, listing.note, compResult.comp, targets);
            comp = compResult.comp;
            sawAllPhotos = true;
          }
        } catch (error) {
          if (error instanceof OpencodeShutdownError) throw error;
          const reason = error instanceof Error ? error.message : String(error);
          log(`draft ${listing.id}: comp refinement failed (${reason}); keeping initial draft`);
          const urlHint = compResult.comp ? ` (${compResult.comp.url})` : '';
          compNote = `Found eBay comp${urlHint}, but could not apply it (${reason}); drafted from your photos and note instead.`;
        }
      } else if (compResult.status === 'needs_human') {
        const detail = compResult.detail ?? 'verification required';
        compNote = `eBay comp lookup needs you in Chrome (the tab is still open): ${detail}. Drafted from your photos and note instead.`;
        if (this.#deps.notify && isSignInGateDetail(detail)) {
          await this.#deps
            .notify({
              key: `comp:${listing.id}:ebay`,
              severity: 'warning',
              title: 'eBay comp lookup needs sign-in',
              body: `eBay needs you to sign in in Chrome: ${detail}`,
              platform: 'ebay',
              listingId: listing.id,
            })
            .catch((error: unknown) => {
              log(`Alert notify failed: ${error instanceof Error ? error.message : String(error)}`);
            });
        }
      } else if (compResult.status === 'not_found') {
        compNote = 'No close recently sold eBay comp was found; drafted from your photos and note.';
      } else if (compResult.status === 'error') {
        const detail = compResult.detail ?? 'lookup failed';
        log(`comp ${listing.id}: ${detail}`);
        compNote = `Could not look up an eBay sold comp (${detail}); drafted from your photos and note.`;
      }

      // If Pass 2 didn't run and Pass 1 only saw a subset of photos, inspect all photos so flaws aren't missed.
      if (!sawAllPhotos && store.get(listing.id)?.status === 'drafting') {
        const latestPhotos = store.get(listing.id)?.photos ?? photos;
        if (latestPhotos.length > initialPhotos.length) {
          try {
            draft = await drafts.create(latestPhotos, listing.note, undefined, targets);
          } catch (error) {
            if (error instanceof OpencodeShutdownError) throw error;
            log(`draft ${listing.id}: full-photo fallback failed (${error instanceof Error ? error.message : String(error)}); keeping initial draft`);
          }
        }
      }

      if (!store.get(listing.id)) return;
      const latest = store.get(listing.id);
      if (latest?.initialWeight) {
        draft = {
          ...draft,
          weight: { ...latest.initialWeight },
          shippingTier: shippingTierFromWeight(latest.initialWeight),
        };
      }
      if (latest?.initialDimensions) {
        draft = {
          ...draft,
          dimensions: { ...latest.initialDimensions },
        };
      }
      if (latest?.initialQuantity && latest.initialQuantity > 1) {
        draft = {
          ...draft,
          quantity: latest.initialQuantity,
        };
      }
      const updated = await store.update(listing.id, (current) => {
        if (current.status !== 'drafting') return; // closed meanwhile
        current.draft = draft;
        if (comp) current.comp = comp;
        else delete current.comp;
        current.status = 'review';
      });
      if (updated.status !== 'review') return;
      const body = draftMessage(
        draft,
        this.#options.publishMode,
        'Draft',
        undefined,
        listingPlatforms(updated, this.#platforms),
        comp,
      );
      await this.#say(compNote ? `${compNote}\n\n${body}` : body, listing.id);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      log(`draft ${listing.id}: ${reason}`);
      if (!store.get(listing.id)) return;
      const updated = await store.update(listing.id, (current) => {
        if (current.status === 'drafting') current.status = 'error';
      });
      if (updated.status !== 'error') return;
      await this.#say(`Could not draft this: ${reason}\nReply "retry" to try again.`, listing.id);
    }
  }

  /** Searches eBay sold listings in the single browser queue; never blocks drafting on failure. */
  async #findSoldComp(listingId: string, item: Draft, note: string): Promise<CompLookupResult> {
    const { store, queue, browser, log } = this.#deps;
    try {
      const result = await queue.run(async () => {
        if (store.get(listingId)?.status !== 'drafting') return undefined;
        try {
          return await browser.findSoldComp(item, note);
        } catch (error) {
          return {
            status: 'error',
            detail: error instanceof Error ? error.message : String(error),
          } satisfies CompLookupResult;
        }
      });
      if (!result) return { status: 'not_found' };
      log(
        `comp ebay ${listingId}: ${result.status}${result.comp ? ` (${result.comp.url})` : result.detail ? ` (${result.detail})` : ''}`,
      );
      return result;
    } catch (error) {
      return {
        status: 'error',
        detail: `did not run: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  // ---- Cross-listing from a link ---------------------------------------------------------------

  /** Reads the source listing in the browser queue, then saves it and cross-lists it. */
  async #import(listingId: string, extraPhotos: UploadedPhoto[] = []): Promise<void> {
    const { store, queue, browser, log } = this.#deps;
    let result: ImportResult | undefined;
    let cancelled = false;
    try {
      result = await queue.run(async () => {
        let start = false;
        const current = await store.update(listingId, (listing) => {
          const state = listing.importFrom;
          if (!state || listing.status !== 'drafting' || state.status !== 'queued') return;
          if (listing.cancelRequested) {
            listing.status = 'cancelled';
            cancelled = true;
            return;
          }
          start = true;
          state.status = 'importing';
          state.attempts += 1;
        });
        if (!start || !current.importFrom) return undefined;
        try {
          return await browser.importListing(current.importFrom.url, current.importFrom.platform);
        } catch (error) {
          return { status: 'error', detail: error instanceof Error ? error.message : String(error) } satisfies ImportResult;
        }
      });
    } catch (error) {
      result = { status: 'error', detail: `did not run: ${error instanceof Error ? error.message : String(error)}` };
    }
    const listing = store.get(listingId);
    if (!listing) return;
    if (cancelled) return this.#say('Cancelled. Nothing was cross-listed.', listing.id);
    if (!result) return;
    log(`import ${listing.importFrom?.platform} ${listingId}: ${result.status}${result.detail ? ` (${result.detail})` : ''}`);
    try {
      await this.#finishImport(listingId, result, extraPhotos);
    } catch (error) {
      await this.#importFailed(listingId, { status: 'error', detail: error instanceof Error ? error.message : String(error) });
    }
  }

  async #finishImport(listingId: string, result: ImportResult, extraPhotos: UploadedPhoto[] = []): Promise<void> {
    const { store, log } = this.#deps;
    const listing = store.get(listingId);
    if (!listing?.importFrom) return;
    const say = (message: string) => this.#say(message, listing.id);
    const source = listing.importFrom.platform;
    const targets = managedPlatforms(listing, this.#platforms);
    const sourceName = PLATFORM_NAMES[source];

    if (listing.cancelRequested) {
      await store.update(listingId, (current) => {
        if (current.status !== 'drafting' || !current.importFrom) return;
        current.status = 'cancelled';
        current.importFrom.status = 'done';
      });
      return say('Cancelled. Nothing was cross-listed.');
    }
    if (result.status === 'needs_human' || result.status === 'error') {
      return this.#importFailed(listingId, { status: result.status, detail: result.detail });
    }
    if (result.status === 'sold' || result.status === 'already_gone') {
      await store.update(listingId, (current) => {
        if (current.status !== 'drafting' || !current.importFrom) return;
        current.status = 'cancelled';
        current.importFrom.status = result.status as 'sold' | 'already_gone';
        current.importFrom.detail = result.detail;
      });
      const why = result.status === 'sold' ? 'has already sold' : 'is no longer for sale (ended, removed, or not found)';
      return say(`That ${sourceName} listing ${why}, so nothing was cross-listed.`);
    }
    if (!result.draft) return this.#importFailed(listingId, { status: 'error', detail: 'The listing could not be read' });
    if (targets.length === 0) {
      return this.#importFailed(listingId, { status: 'error', detail: 'No target platforms to cross-list to' });
    }

    // Photos: the listing's own, then any extra uploaded photos, up to the largest target photo limit.
    const directory = path.join(this.#options.dataDir, 'photos', listing.id);
    await rm(directory, { recursive: true, force: true });
    const max = Math.max(...targets.map((platform) => getPlatform(platform).maxPhotos));
    const singleTarget = targets.length === 1 ? targets[0] : undefined;
    const notes: string[] = [];
    const sourceUrls = result.photoUrls ?? [];
    if (sourceUrls.length > max) {
      notes.push(
        singleTarget
          ? `${PLATFORM_NAMES[singleTarget]} takes at most ${max} photos, so I used the first ${max}.`
          : `I used the first ${max} photos (the most any target site takes).`,
      );
    }
    const imported = await savePhotos(
      sourceUrls.slice(0, max).map((url, index) => ({ name: `${source}-${index + 1}`, url })),
      directory,
      this.#images,
      log,
      0,
      this.#photoOptimizeOptions(),
    );
    if (imported.photos.length === 0) {
      return this.#importFailed(listingId, {
        status: 'error',
        detail: `No photo could be downloaded from the listing. ${imported.failures[0] ?? ''}`.trim(),
      });
    }
    const failures = [...imported.failures];
    let photos = imported.photos;
    const room = max - photos.length;
    if (extraPhotos.length > 0) {
      const files = extraPhotos.slice(0, Math.max(0, room));
      if (files.length < extraPhotos.length) {
        notes.push(
          singleTarget
            ? `Left out ${extraPhotos.length - files.length} attached photo(s): ${PLATFORM_NAMES[singleTarget]} takes at most ${max}.`
            : `Left out ${extraPhotos.length - files.length} attached photo(s): target sites take at most ${max}.`,
        );
      }
      const attached = await savePhotoBuffers(files, directory, log, nextPhotoIndex(photos), this.#photoOptimizeOptions());
      failures.push(...attached.failures);
      photos = [...photos, ...attached.photos];
    }
    if (targets.length > 1) {
      for (const target of targets) {
        const limit = getPlatform(target).maxPhotos;
        if (photos.length > limit) {
          notes.push(`${PLATFORM_NAMES[target]} takes at most ${limit} photos, so it will use the first ${limit}.`);
        }
      }
    }
    if (failures.length > 0) notes.push(`Skipped ${failures.length} photo(s):\n${failures.join('\n')}`);

    // Edits in the original import note apply to the copy.
    const request = parseLinkMessage(listing.note);
    let draft: Draft = result.draft;
    if (listing.initialWeight) {
      draft = {
        ...draft,
        weight: { ...listing.initialWeight },
        shippingTier: shippingTierFromWeight(listing.initialWeight),
      };
    }
    if (listing.initialDimensions) {
      draft = { ...draft, dimensions: { ...listing.initialDimensions } };
    }
    if (listing.initialQuantity && listing.initialQuantity > 1) {
      draft = { ...draft, quantity: listing.initialQuantity };
    }
    const problems: string[] = [];
    let photosReordered = false;
    if (request) {
      const edited = applyDraftEdits(draft, request.edits);
      draft = edited.draft;
      problems.push(...edited.errors);
      if (request.edits.photos) {
        const arranged = applyPhotoChanges(photos, request.edits.photos);
        problems.push(...arranged.errors);
        if (arranged.errors.length === 0) {
          for (const photo of photos.filter((file) => !arranged.photos.includes(file))) {
            await rm(photo, { force: true });
            await removePhotoThumbnail(photo);
          }
          photosReordered = true;
          photos = arranged.photos;
        }
      }
      if (request.edits.freeform) {
        try {
          const { platformPrices, price: before, weight: prevWeight, dimensions: prevDimensions, quantity: prevQuantity } = draft;
          draft = { ...(await this.#deps.drafts.revise(draft, request.edits.freeform)) };
          if (platformPrices && draft.price === before) draft.platformPrices = platformPrices;
          else delete draft.platformPrices;
          if (prevWeight && !draft.weight) draft.weight = prevWeight;
          if (prevDimensions && !draft.dimensions) draft.dimensions = prevDimensions;
          if (prevQuantity && !draft.quantity) draft.quantity = prevQuantity;
        } catch (error) {
          problems.push(`I could not apply "${request.edits.freeform}" (${error instanceof Error ? error.message : String(error)})`);
        }
      }
    }
    // The source keeps the price it really has; a new price is for the copy.
    const sourcePrice = result.draft.price;
    if (priceForPlatform(draft, source) !== sourcePrice) draft = { ...draft, platformPrices: { ...draft.platformPrices, [source]: sourcePrice } };
    if (draft.platformPrices && Object.values(draft.platformPrices).every((price) => price === draft.price)) delete draft.platformPrices;

    const now = new Date().toISOString();
    const sourceStatus = result.status as 'published' | 'draft';
    const auto = !listing.importFrom.review && problems.length === 0 && !request?.edits.freeform;
    let saved = false;
    const updated = await store.update(listingId, (current) => {
      if (current.status !== 'drafting' || !current.importFrom || current.cancelRequested) return;
      saved = true;
      current.draft = draft;
      current.photos = photos;
      current.importFrom.status = 'done';
      delete current.importFrom.detail;
      const state: PlatformState = {
        status: sourceStatus,
        attempts: 0,
        url: result.url ?? current.importFrom.url,
        platformItemId: result.platformItemId ?? current.importFrom.platformItemId,
        uploadedPhotoCount: imported.photos.length,
        updatedAt: now,
      };
      if (sourceStatus === 'published') state.publishedAt = now;
      if (photosReordered) state.photosDirty = true;
      current.platforms[source] = state;
      current.status = 'listed';
    });
    if (!saved) {
      await rm(directory, { recursive: true, force: true });
      if (updated.cancelRequested && updated.status === 'drafting') {
        await store.update(listingId, (current) => {
          if (current.status === 'drafting') current.status = 'cancelled';
        });
        return say('Cancelled. Nothing was cross-listed.');
      }
      return;
    }

    const targetNames = formatPlatformList(targets);
    const sourceLine = `${sourceName}: ${sourceStatus === 'published' ? 'live' : 'draft'} ${updated.platforms[source]?.url ?? ''}`;
    const footer = auto
      ? `${sourceLine}\n${capitalize(modePhrase(updated.mode))} on ${targetNames} now.`
      : `${sourceLine}\nReply "go" to ${modePhrase(updated.mode)} on ${targetNames}, or "go live" / "go draft". Edit first if you like (e.g. "price 40"). Edits apply to the ${targetNames} ${targets.length === 1 ? 'copy' : 'copies'}; "update ${source}" pushes them to ${sourceName} too.`;
    const head = [
      `Imported ${photos.length} photo${photos.length === 1 ? '' : 's'}.`,
      ...notes,
      ...(problems.length > 0 ? [problems.join('\n')] : []),
    ].join('\n');
    await say(`${head}\n\n${draftMessage(draft, updated.mode, `Imported from ${sourceName}`, footer, this.#platforms)}`);
    if (auto) await this.#publish(updated, updated.mode, false, targets);
  }

  /** Keeps the listing so "retry" can read it again. Nothing was changed on any site. */
  async #importFailed(listingId: string, result: { status: 'needs_human' | 'error'; detail?: string }): Promise<void> {
    const updated = await this.#deps.store.update(listingId, (current) => {
      if (current.status !== 'drafting' || !current.importFrom) return;
      current.status = 'error';
      current.importFrom.status = result.status;
      current.importFrom.detail = result.detail;
    });
    if (updated.status !== 'error' || !updated.importFrom) return;
    const name = PLATFORM_NAMES[updated.importFrom.platform];
    const detail = result.detail ?? 'no reason given';
    await this.#say(
      result.status === 'needs_human'
        ? `Reading the ${name} listing needs you in Chrome (the tab is still open): ${detail}\nFinish there, then reply "retry". Nothing was cross-listed.`
        : `Could not read the ${name} listing: ${detail}\nReply "retry" to try again, or "cancel". Nothing was cross-listed.`,
      updated.id,
    );
    if (result.status === 'needs_human' && isSignInGateDetail(detail) && this.#deps.notify) {
      await this.#deps
        .notify({
          key: `import:${updated.id}:${updated.importFrom.platform}`,
          severity: 'urgent',
          title: `${name} import needs sign-in`,
          body: `${name} needs you to sign in in Chrome: ${detail}`,
          platform: updated.importFrom.platform,
          listingId: updated.id,
        })
        .catch((error: unknown) => {
          this.#deps.log(`Alert notify failed: ${error instanceof Error ? error.message : String(error)}`);
        });
    }
  }

  // ---- Commands --------------------------------------------------------------------------------

  async #handleCommand(listingId: string, text: string): Promise<void> {
    const listing = this.#deps.store.get(listingId);
    if (!listing) return;
    const say = (message: string) => this.#say(message, listingId);
    const command = parseThreadCommand(text);

    switch (command.kind) {
      case 'help':
        return say(channelHelp(this.#platforms));
      case 'check_sales':
        this.#run('sale check', () => this.#sales.checkNow());
        return;
      case 'sync_status':
        this.#run('status sync', () => this.#sales.syncStatusNow());
        return;
      case 'status':
        return say(`${listingStage(listing)}\n${platformLines(listing, this.#platforms)}`);
      case 'cancel':
        return this.#cancel(listing);
      case 'retry':
        return this.#retry(listing);
      case 'live':
        return this.#markLive(listing, command);
      case 'sold':
      case 'delist':
        if (listing.status === 'drafting') {
          return say(listing.importFrom ? 'Still importing. Try again when that has finished.' : 'Still drafting. Try again when the draft is here.');
        }
        if (command.kind === 'delist' && listing.status === 'cancelled') return say('This listing is cancelled. Nothing to delist.');
        if (listing.status === 'publishing') return say('Still publishing. Try again when that has finished.');
        if (isUpdating(listing)) return say('Still updating. Try again when that has finished.');
        this.#run(command.kind, () =>
          command.kind === 'sold' ? this.#sales.soldCommand(listing, command.platform) : this.#sales.delistCommand(listing, command.platform),
        );
        return;
      case 'edit':
        return this.#edit(listing, command);
    }
  }

  async #cancel(listing: Listing): Promise<void> {
    let reply = 'Cancelled.';
    await this.#deps.store.update(listing.id, (current) => {
      const managed = managedPlatforms(current, this.#platforms);
      const states = managed.map((platform) => current.platforms[platform]!.status);
      if (states.some((status) => ['published', 'draft'].includes(status))) {
        reply = 'Already on a site. Reply "delist" to take it down.';
      } else if (current.status === 'sold' || current.status === 'delisted' || current.status === 'cancelled') {
        reply = `Already ${current.status}.`;
      } else if (current.status === 'drafting' && current.importFrom) {
        // Reading a listing changes nothing, so it can be dropped at any point.
        current.cancelRequested = true;
        reply = 'Cancelling. Nothing will be cross-listed.';
        return;
      } else if (current.status === 'drafting') {
        reply = 'Still drafting. Cancel once the draft is here.';
      } else if (current.status === 'publishing') {
        reply = 'Cancelling what has not started. The one in the browser now will finish first.';
      } else {
        current.status = 'cancelled';
        if (current.importFrom?.status === 'done') {
          const source = PLATFORM_NAMES[current.importFrom.platform];
          const target = formatPlatformList(managed, 'or');
          reply = `Cancelled. Your ${source} listing was left alone, and nothing was listed on ${target}.`;
        }
      }
      if (current.status === 'publishing') current.cancelRequested = true;
    });
    await this.#say(reply, listing.id);
  }

  async #retry(listing: Listing): Promise<void> {
    if (listing.status === 'drafting') return this.#say(listing.importFrom ? 'Still importing. One moment.' : 'Still drafting. One moment.', listing.id);
    if (listing.status === 'publishing') return this.#say('Already publishing.', listing.id);
    if (isUpdating(listing)) return this.#say('Already updating.', listing.id);
    const tracked = listingPlatforms(listing, this.#platforms);
    if (tracked.some((platform) => listing.platforms[platform]?.delist)) {
      await this.#say('Trying to delist again.', listing.id);
      this.#run('retry delist', () => this.#sales.retryDelists(listing.id));
      return;
    }
    if (tracked.some((platform) => listing.platforms[platform]?.update)) {
      await this.#update(listing, undefined, true);
      return;
    }
    if (listing.status === 'error' && listing.importFrom && listing.importFrom.status !== 'done') {
      let restarted = false;
      await this.#deps.store.update(listing.id, (current) => {
        if (current.status !== 'error' || !current.importFrom) return;
        restarted = true;
        current.status = 'drafting';
        current.cancelRequested = false;
        current.importFrom.status = 'queued';
        delete current.importFrom.detail;
      });
      if (!restarted) return;
      await this.#say(`Reading the ${PLATFORM_NAMES[listing.importFrom.platform]} listing again...`, listing.id);
      this.#run('retry import', () => this.#import(listing.id));
      return;
    }
    if (listing.status === 'error') {
      const updated = await this.#deps.store.update(listing.id, (current) => {
        current.status = 'drafting';
      });
      await this.#say('Looking up an eBay comp and drafting again...', listing.id);
      this.#run('retry draft', () => this.#draft(updated));
      return;
    }
    if (tracked.every((platform) => listing.platforms[platform]!.attempts === 0 && !listing.platforms[platform]!.detail)) {
      return this.#say('Nothing has been tried yet. Reply "go" to list it.', listing.id);
    }
    const only = listing.importFrom ? managedPlatforms(listing, this.#platforms) : undefined;
    await this.#publish(listing, listing.mode, true, only);
  }

  /** The user published a draft by hand: start watching it for sales. */
  async #markLive(listing: Listing, command: Extract<ThreadCommand, { kind: 'live' }>): Promise<void> {
    const url = command.platform ? platformUrl(command.platform, command.url) : undefined;
    if (command.url && !url) return this.#say('That link is not a supported marketplace listing.', listing.id);
    let changed: Platform[] = [];
    const now = new Date().toISOString();
    const updated = await this.#deps.store.update(listing.id, (current) => {
      changed = [];
      if (current.status !== 'listed' && current.status !== 'review') return;
      const candidates = command.platform ? [command.platform] : listingPlatforms(current, this.#platforms);
      for (const platform of candidates) {
        let state = current.platforms[platform];
        if (!state) {
          if (!command.platform) continue;
          state = { status: 'pending', attempts: 0, updatedAt: now };
          current.platforms[platform] = state;
        }
        // Naming a platform also covers one that failed and was finished by hand.
        const allowed = command.platform ? !['sold', 'delisted'].includes(state.status) : state.status === 'draft';
        if (!allowed) continue;
        state.status = 'published';
        state.detail = undefined;
        state.publishedAt ??= now;
        state.uploadedPhotoCount ??= Math.min(current.photos.length, getPlatform(platform).maxPhotos);
        if (url) {
          state.url = url;
          state.platformItemId = itemIdFromUrl(platform, url);
        } else if (!itemIdFromUrl(platform, state.url)) {
          state.platformItemId = undefined; // a draft's ID is not the listing's ID
        }
        changed.push(platform);
      }
      if (changed.length > 0) current.status = 'listed';
    });
    if (changed.length === 0) return this.#say('Nothing to mark live here.', listing.id);
    await this.#say(`Watching ${formatPlatformList(changed)} for a sale.\n${platformLines(updated, this.#platforms)}`, listing.id);
  }

  async #edit(
    listing: Listing,
    command: Extract<ThreadCommand, { kind: 'edit' }>,
    preAddedPhotos: string[] = [],
  ): Promise<void> {
    const say = (message: string) => this.#say(message, listing.id);
    const hasEdits =
      Object.keys(command.edits).length > 0 || command.clear.length > 0 || command.errors.length > 0 || Boolean(command.prices);
    const explicit =
      hasEdits || Boolean(command.photos) || Boolean(command.go) || Boolean(command.update) || preAddedPhotos.length > 0 || command.freeform !== '';

    if (listing.status === 'drafting') return say(listing.importFrom ? 'Still importing. One moment.' : 'Still drafting. One moment.');
    if (listing.status === 'publishing') return explicit ? say('Already publishing.') : undefined;
    if (isUpdating(listing)) return explicit ? say('Already updating.') : undefined;
    if (['sold', 'delisted', 'cancelled'].includes(listing.status)) {
      return explicit ? say(`This listing is ${listing.status}.`) : undefined;
    }

    let currentListing = listing;
    let addedPhotos: string[] = [...preAddedPhotos];

    if (!currentListing.draft || currentListing.status === 'error') {
      return say('There is no draft yet. Reply "retry" to try again.');
    }

    const tracked = listingPlatforms(currentListing, this.#platforms);
    const onSite = tracked.filter((platform) => ['published', 'draft'].includes(currentListing.platforms[platform]!.status));
    const unfinished = tracked.some((platform) =>
      ['pending', 'needs_human', 'error'].includes(currentListing.platforms[platform]!.status),
    );
    const wantsAiEdit = command.freeform !== '';
    const editing = hasEdits || wantsAiEdit;
    if (!editing && addedPhotos.length === 0 && !command.photos && !command.go && !command.update) return;

    let draft = currentListing.draft;
    const problems = [...command.errors];
    let photosChanged = false;
    if (command.photos) {
      const before = currentListing.photos;
      const result = applyPhotoChanges([...before.keys()], command.photos);
      problems.push(...result.errors);
      if (result.errors.length === 0) {
        photosChanged = true;
        const after = result.photos.map((index) => before[index]!);
        let saved = false;
        currentListing = await this.#deps.store.update(listing.id, (current) => {
          saved = current.status === 'review' || current.status === 'listed';
          const same = after.length === before.length && after.every((photo, index) => photo === before[index]);
          if (!saved || same) return;
          current.photos = after;
          for (const platform of onSite) {
            const state = current.platforms[platform];
            if (state) state.photosDirty = true;
          }
        });
        if (!saved) return;
        addedPhotos = addedPhotos.filter((photo) => after.includes(photo));
        for (const photo of before.filter((file) => !after.includes(file))) {
          await rm(photo, { force: true }).catch((error: unknown) => this.#deps.log(`Could not delete ${photo}: ${String(error)}`));
          await removePhotoThumbnail(photo);
        }
      }
    }
    if (editing) {
      const { price, ...edits } = command.edits;
      const changes: PriceChange[] = command.prices ?? (price === undefined ? [] : [{ kind: 'set', price }]);
      const nextEdits: Partial<Draft> = { ...edits };
      if (nextEdits.weight && nextEdits.shippingTier === undefined) {
        nextEdits.shippingTier = shippingTierFromWeight(nextEdits.weight);
      }
      const priced = applyPriceChanges({ ...draft, ...nextEdits }, changes);
      draft = priced.draft;
      problems.push(...priced.errors);
      for (const field of command.clear) delete draft[field];
      if (wantsAiEdit) {
        try {
          const { platformPrices, price: before, weight: prevWeight, dimensions: prevDimensions, quantity: prevQuantity } = draft;
          draft = { ...(await this.#deps.drafts.revise(draft, command.freeform, addedPhotos)) };
          // The AI only knows the shared price. If it changed that, it is the price everywhere.
          if (platformPrices && draft.price === before) draft.platformPrices = platformPrices;
          else delete draft.platformPrices;
          if (prevWeight && !draft.weight) draft.weight = prevWeight;
          if (prevDimensions && !draft.dimensions) draft.dimensions = prevDimensions;
          if (prevQuantity && !draft.quantity) draft.quantity = prevQuantity;
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          problems.push(`I could not apply "${command.freeform}" (${reason})`);
        }
      }
      let saved = false;
      currentListing = await this.#deps.store.update(listing.id, (current) => {
        // The AI edit takes a while; the listing may have been sold or delisted meanwhile.
        saved = current.status === 'review' || current.status === 'listed';
        if (saved) current.draft = draft;
      });
      if (!saved) return;
    }

    const onSiteNames = formatPlatformList(onSite);
    const updateExamples = onSite.map((platform) => `"update ${platform}"`).join(' / ');
    const footer =
      onSite.length === 0
        ? undefined
        : unfinished
          ? `Reply "update" to push changes to ${onSiteNames}, or "go" / "retry" for the rest.`
          : `Reply "update" to push these changes to ${onSiteNames}${onSite.length > 1 ? ` (or ${updateExamples})` : ''}.`;
    const photoPrefix = [
      addedPhotos.length > 0
        ? `Added ${addedPhotos.length} photo${addedPhotos.length === 1 ? '' : 's'} (total ${currentListing.photos.length}).`
        : '',
      photosChanged ? photoList(currentListing.photos) : '',
    ]
      .filter(Boolean)
      .join('\n');

    if (problems.length > 0) {
      const head = photoPrefix ? `${photoPrefix}\n` : '';
      return say(`${head}${problems.join('\n')}\n\n${draftMessage(draft, this.#options.publishMode, 'Draft', footer, this.#platforms, currentListing.comp)}`);
    }
    if (command.update && !wantsAiEdit) {
      if (photoPrefix) await say(photoPrefix);
      if (onSite.length === 0) return say(`Nothing is on ${formatPlatformList(this.#platforms, 'or')} yet. Reply "go" to list it.`);
      return this.#update(currentListing, command.update.platform);
    }
    if (command.go && !wantsAiEdit) {
      if (photoPrefix) await say(photoPrefix);
      const mode = command.go.mode ?? (currentListing.importFrom ? currentListing.mode : this.#options.publishMode);
      const only = command.go.platforms
        ? command.go.platforms
        : command.go.platform
          ? [command.go.platform]
          : currentListing.importFrom
            ? managedPlatforms(currentListing, this.#platforms)
            : undefined;
      return this.#publish(currentListing, mode, false, only);
    }
    // An AI-made change is always shown before anything is published or pushed.
    if (editing) {
      const prefix = photoPrefix ? `${photoPrefix}\n\n` : '';
      return say(`${prefix}${draftMessage(draft, this.#options.publishMode, 'Updated draft', footer, this.#platforms, currentListing.comp)}`);
    }
    if (photosChanged) {
      const next = onSite.length > 0 ? `Reply "update" to sync the photos on ${onSiteNames}.` : 'These will be used when you reply "go".';
      await say(`${photoPrefix}\n${next}`);
    } else if (photoPrefix) {
      const next =
        onSite.length > 0
          ? `Reply "update" to add them to ${onSiteNames}.`
          : 'They will be included when you reply "go".';
      await say(`${photoPrefix} ${next}`);
    }
  }

  async #publish(listing: Listing, mode: PublishMode, retry = false, only?: Platform[]): Promise<void> {
    const platforms = await this.#publisher.claim(listing.id, mode, retry, only);
    if (platforms.length === 0) return this.#say(`Nothing left to publish.\n${platformLines(listing, this.#platforms)}`, listing.id);
    const names = platforms.map((platform) => PLATFORM_NAMES[platform]).join(', then ');
    const verb = mode === 'live' ? 'Publishing live on' : 'Saving drafts on';
    await this.#say(`${verb} ${names}. This takes a few minutes.`, listing.id);
    this.#run('publish', () => this.#publisher.publish(listing.id, platforms));
  }

  async #update(listing: Listing, target?: Platform, retryOnly = false): Promise<void> {
    const platforms = await this.#publisher.claimUpdate(listing.id, target, retryOnly);
    if (platforms.length === 0) {
      const where = target ? ` on ${PLATFORM_NAMES[target]}` : '';
      return this.#say(`Nothing to update${where}.\n${platformLines(listing, this.#platforms)}`, listing.id);
    }
    const names = platforms.map((platform) => PLATFORM_NAMES[platform]).join(', then ');
    await this.#say(`Updating on ${names}. This takes a few minutes.`, listing.id);
    this.#run('update', () => this.#publisher.update(listing.id, platforms));
  }

  // ---- Plumbing --------------------------------------------------------------------------------

  #photoOptimizeOptions(): PhotoOptimizeOptions {
    return {
      ...(this.#options.photoMaxDimension !== undefined ? { maxDimension: this.#options.photoMaxDimension } : {}),
      ...(this.#options.photoJpegQuality !== undefined ? { jpegQuality: this.#options.photoJpegQuality } : {}),
    };
  }

  #recordUserMessage(text: string, listingId?: string): void {
    try {
      this.#deps.onUserMessage?.({ text, ...(listingId ? { listingId } : {}) });
    } catch {
      // Never let activity observers interfere with commands.
    }
  }

  async #say(text: string, listingId?: string): Promise<void> {
    try {
      await this.#deps.post(text, listingId);
    } catch (error) {
      this.#deps.log(`Activity post failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  #run(what: string, work: () => Promise<void>): void {
    const promise = work()
      .catch((error: unknown) => this.#deps.log(`${what} failed: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => this.#background.delete(promise));
    this.#background.add(promise);
  }

  /** Handles one command at a time per listing, in order. */
  #inListing(listingId: string, work: () => Promise<void>): Promise<void> {
    const previous = this.#locks.get(listingId) ?? Promise.resolve();
    const current = previous.then(work, work);
    this.#locks.set(listingId, current);
    const forget = () => {
      if (this.#locks.get(listingId) === current) this.#locks.delete(listingId);
    };
    current.then(forget, forget);
    return current;
  }
}

function initPlatforms(platforms: readonly Platform[], now: string): Partial<Record<Platform, PlatformState>> {
  const map: Partial<Record<Platform, PlatformState>> = {};
  for (const platform of platforms) map[platform] = { status: 'pending', attempts: 0, updatedAt: now };
  return map;
}

/** True if the listing already has (or is importing) this item on this site. */
function tracksItem(listing: Listing, platform: Platform, url: string, platformItemId: string): boolean {
  const key = normalizeUrl(platform, url);
  const same = (state: { url?: string; platformItemId?: string } | undefined) => {
    if (!state) return false;
    const knownId = itemIdFromUrl(platform, state.url) ?? normalizeItemId(platform, state.platformItemId);
    return knownId === platformItemId || (key !== undefined && normalizeUrl(platform, state.url) === key);
  };
  return same(listing.platforms[platform]) || (listing.importFrom?.platform === platform && same(listing.importFrom));
}

function modePhrase(mode: PublishMode): string {
  return mode === 'live' ? 'publish it live' : 'save it as a draft';
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function isUpdating(listing: Listing): boolean {
  return listingPlatforms(listing).some(
    (platform) => listing.platforms[platform]?.update?.status === 'queued' || listing.platforms[platform]?.update?.status === 'updating',
  );
}

function applyDraftPatch(base: Draft, patch: DraftPatch): { draft?: Draft; errors: string[] } {
  const next: Draft = structuredClone(base);
  const errors: string[] = [];

  if (patch.title !== undefined) {
    const title = cleanTitle(String(patch.title ?? ''));
    if (!title) errors.push('Title cannot be empty');
    else next.title = title;
  }
  if (patch.description !== undefined) {
    next.description = normalizeDescriptionText(String(patch.description ?? ''));
  }
  if (patch.price !== undefined) {
    const price = parsePrice(patch.price);
    if (price === null) errors.push('Price must be a number above $0');
    else next.price = price;
  }
  if (patch.quantity !== undefined) {
    if (patch.quantity === null || (typeof patch.quantity === 'string' && patch.quantity.trim() === '')) {
      delete next.quantity;
    } else {
      const quantity = parseQuantity(patch.quantity);
      if (quantity === null) errors.push('Quantity must be a whole number of at least 1');
      else if (quantity === 1) delete next.quantity;
      else next.quantity = quantity;
    }
  }
  if (patch.condition !== undefined) {
    const condition = parseCondition(patch.condition);
    if (!condition) errors.push('Condition must be New, Like New, Good, Fair, or Poor');
    else next.condition = condition;
  }
  if (patch.shippingTier !== undefined) {
    const tier = parseShipping(patch.shippingTier);
    if (!tier) errors.push('Shipping tier must be small, medium, or heavy');
    else next.shippingTier = tier;
  }
  if (patch.weight !== undefined) {
    if (isEmptyShippingObject(patch.weight, ['lbs', 'oz'])) {
      delete next.weight;
    } else {
      const weight = parseWeight(patch.weight);
      if (!weight) errors.push('Weight must be greater than 0 (up to 150 lb)');
      else next.weight = weight;
    }
  }
  if (patch.dimensions !== undefined) {
    if (isEmptyShippingObject(patch.dimensions, ['length', 'width', 'height'])) {
      delete next.dimensions;
    } else {
      const dimensions = parseDimensions(patch.dimensions);
      if (!dimensions) errors.push('Dimensions must include length, width, and height above 0 (in inches)');
      else next.dimensions = dimensions;
    }
  }
  if (
    patch.weight !== undefined &&
    next.weight &&
    (patch.shippingTier === undefined || parseShipping(patch.shippingTier) === base.shippingTier)
  ) {
    next.shippingTier = shippingTierFromWeight(next.weight);
  }
  if (patch.categoryHint !== undefined) {
    const category = String(patch.categoryHint ?? '').trim();
    if (!category) errors.push('Category cannot be empty');
    else next.categoryHint = category;
  }
  if (patch.brand !== undefined) {
    const brand = String(patch.brand ?? '').trim();
    if (!brand) delete next.brand;
    else next.brand = brand;
  }
  if (patch.flaws !== undefined) {
    const flaws = String(patch.flaws ?? '').trim();
    if (!flaws) delete next.flaws;
    else next.flaws = flaws;
  }
  if (patch.platformPrices !== undefined) {
    const prices: Partial<Record<Platform, number>> = { ...next.platformPrices };
    for (const [site, raw] of Object.entries(patch.platformPrices)) {
      if (!isPlatform(site)) {
        errors.push(`Unknown platform "${site}"`);
        continue;
      }
      if (raw === null || raw === '' || raw === undefined) {
        delete prices[site];
        continue;
      }
      const parsed = parsePrice(raw);
      if (parsed === null) errors.push(`Price for ${PLATFORM_NAMES[site]} must be above $0`);
      else if (parsed === next.price) delete prices[site];
      else prices[site] = parsed;
    }
    if (Object.keys(prices).length > 0) next.platformPrices = prices;
    else delete next.platformPrices;
  } else if (next.platformPrices) {
    for (const site of Object.keys(next.platformPrices) as Platform[]) {
      if (next.platformPrices[site] === next.price) delete next.platformPrices[site];
    }
    if (Object.keys(next.platformPrices).length === 0) delete next.platformPrices;
  }

  if (errors.length > 0) return { errors };
  return { draft: next, errors: [] };
}

function isEmptyShippingObject(value: unknown, keys: readonly string[]): boolean {
  if (value === null || value === '') return true;
  if (typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return keys.every((key) => {
    const field = record[key];
    return field === undefined || field === null || (typeof field === 'string' && field.trim() === '');
  });
}
