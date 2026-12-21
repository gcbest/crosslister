import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import {
  applyDraftEdits,
  applyPhotoChanges,
  applyPriceChanges,
  parseChannelCommand,
  parseLinkMessage,
  parseThreadCommand,
  plainText,
} from './commands.ts';
import type { LinkRequest, PriceChange, ThreadCommand } from './commands.ts';
import { cleanTitle, parseCondition, parsePrice, parseShipping } from './draft.ts';
import { channelHelp, draftMessage, escapeSlack, isOpen, listingStage, photoList, platformLines, statusMessage } from './messages.ts';
import { nextPhotoIndex, savePhotoBuffers, savePhotos } from './photos.ts';
import type { UploadedPhoto } from './photos.ts';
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
import { fetchRemoteImage } from './remote-images.ts';
import type { JobQueue } from './queue.ts';
import { SalesMonitor } from './sales.ts';
import { SlackApiError } from './slack-api.ts';
import type { DownloadedImage, SlackMessage } from './slack-api.ts';
import type { EventsApiPayload } from './slack-socket.ts';
import { compareTs } from './store.ts';
import type { ListingStore } from './store.ts';
import { priceForPlatform } from './types.ts';
import type {
  BrowserAgent,
  Draft,
  DraftWriter,
  ImportResult,
  ImportState,
  Listing,
  Logger,
  Platform,
  PlatformState,
  PublishMode,
  SlackFileRef,
} from './types.ts';
import { itemIdFromUrl, normalizeItemId, normalizeUrl, platformUrl } from './urls.ts';

export interface SlackClient {
  postMessage(channel: string, text: string, threadTs?: string): Promise<void>;
  downloadImage(url: string): Promise<DownloadedImage>;
  /** Without these two, messages sent while offline are not caught up on. */
  conversationsHistory?(channel: string, oldest?: string, limit?: number): Promise<SlackMessage[]>;
  conversationsReplies?(channel: string, threadTs: string, oldest?: string, limit?: number): Promise<SlackMessage[]>;
}

export interface AppOptions {
  channelId: string;
  botUserId: string;
  allowedUserIds: string[];
  /** Enabled marketplaces, in the order new listings are published to them. Defaults to eBay and Mercari. */
  platforms?: readonly Platform[];
  publishMode: PublishMode;
  saleCheckIntervalMinutes: number;
  dryRun: boolean;
  dataDir: string;
  /** How often owed delists are retried, whatever the sale-check interval. Default 5 minutes. */
  delistRetryMs?: number;
}

export interface UserMessageEvent {
  text: string;
  threadTs?: string;
  listingId?: string;
}

export interface DraftPatch {
  title?: unknown;
  description?: unknown;
  price?: unknown;
  platformPrices?: Record<string, unknown>;
  condition?: unknown;
  brand?: unknown;
  categoryHint?: unknown;
  shippingTier?: unknown;
  flaws?: unknown;
}

export interface AppDeps {
  slack: SlackClient;
  store: ListingStore;
  queue: JobQueue;
  drafts: DraftWriter;
  browser: BrowserAgent;
  log: Logger;
  /**
   * Downloads a photo of an imported listing. Defaults to `fetchRemoteImage`, which only reaches
   * marketplace image hosts and never sends the Slack token. Tests pass a fake.
   */
  images?: (url: string) => Promise<DownloadedImage>;
  /** Optional hook notified when a user sends a command or upload (from Slack or Web UI). */
  onUserMessage?: (event: UserMessageEvent) => void;
}

const MAX_REMEMBERED_EVENTS = 1000;
const CATCH_UP_RETRY_MS = 60_000;
const MAX_CATCH_UP_RETRY_MS = 30 * 60_000;
const DELIST_RETRY_MS = 5 * 60_000;
const GMAIL_ALERT = 'gmail:fatal';

export class App {
  readonly #options: AppOptions;
  readonly #platforms: readonly Platform[];
  readonly #deps: AppDeps;
  readonly #publisher: Publisher;
  readonly #sales: SalesMonitor;
  readonly #images: (url: string) => Promise<DownloadedImage>;
  readonly #seen = new Set<string>();
  readonly #threads = new Map<string, Promise<void>>();
  readonly #background = new Set<Promise<void>>();
  #timer: NodeJS.Timeout | undefined;
  #delistTimer: NodeJS.Timeout | undefined;
  #stopped = false;
  /** Where the gap being caught up on begins. Live messages move the stored watermark past it. */
  #catchUpFrom: string | undefined;
  #catchingUp: Promise<void> | undefined;
  #catchUpAgain = false;
  #catchUpFailures = 0;
  #catchUpTimer: NodeJS.Timeout | undefined;

  constructor(options: AppOptions, deps: AppDeps) {
    this.#options = options;
    this.#platforms = options.platforms && options.platforms.length > 0 ? [...options.platforms] : [...DEFAULT_PLATFORMS];
    this.#deps = deps;
    this.#images = deps.images ?? ((url) => fetchRemoteImage(url));
    const post = (text: string, threadTs?: string) => deps.slack.postMessage(options.channelId, text, threadTs);
    const shared = { store: deps.store, queue: deps.queue, browser: deps.browser, post, log: deps.log, platforms: this.#platforms };
    this.#sales = new SalesMonitor({ ...shared, dryRun: options.dryRun });
    this.#publisher = new Publisher({ ...shared, delistOwed: (id) => this.#sales.delistOwed(id) });
  }

  /** Call after `recover()`. Starts the timers and finishes any delist a restart cut short. */
  start(): void {
    const minutes = this.#options.saleCheckIntervalMinutes;
    if (minutes > 0) this.#timer = setInterval(() => this.#run('sale check', () => this.#sales.tick()), minutes * 60_000);
    // Its own timer, so failed delists are retried even with sale checks turned off.
    const retry = () => this.#run('delist retry', () => this.#sales.retryFailedDelists());
    this.#delistTimer = setInterval(retry, this.#options.delistRetryMs ?? DELIST_RETRY_MS);
    retry();
  }

  stop(): void {
    this.#stopped = true;
    clearInterval(this.#timer);
    clearInterval(this.#delistTimer);
    clearTimeout(this.#catchUpTimer);
  }

  /** One background sale check, as the timer does it. */
  tick(): Promise<void> {
    return this.#sales.tick();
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

  /** Triggers an immediate sale check across live listings, as "check sales" does. */
  checkSalesNow(): void {
    this.#recordUserMessage('check sales');
    this.#run('sale check', () => this.#sales.checkNow());
  }

  /** Creates a listing directly from uploaded photos (Web UI) and starts drafting in the background. */
  async createListingFromPhotos(
    files: UploadedPhoto[],
    note = '',
    userId = 'web',
    platforms?: readonly Platform[],
  ): Promise<Listing> {
    if (files.length === 0) throw new Error('At least one photo is required.');
    const chosen = platforms && platforms.length > 0 ? [...new Set(platforms)] : [...this.#platforms];
    const now = new Date().toISOString();
    const id = `${now.slice(0, 10)}-${randomBytes(4).toString('hex')}`;
    const threadTs = `web-${id}`;
    const directory = path.join(this.#options.dataDir, 'photos', id);
    const saved = await savePhotoBuffers(files, directory, this.#deps.log);
    if (saved.photos.length === 0) {
      throw new Error(`No photo could be saved. ${saved.failures[0] ?? ''}`.trim());
    }
    const cleanNote = note.trim();
    const listing: Listing = {
      id,
      channel: 'web',
      threadTs,
      userId,
      note: cleanNote,
      files: [],
      photos: saved.photos,
      draft: null,
      status: 'drafting',
      mode: this.#options.publishMode,
      platforms: initPlatforms(chosen, now),
      delistedFrom: [],
      saleKeys: [],
      createdAt: now,
      updatedAt: now,
    };
    await this.#deps.store.insert(listing);
    this.#recordUserMessage(
      `Uploaded ${saved.photos.length} photo${saved.photos.length === 1 ? '' : 's'}${cleanNote ? `: ${cleanNote}` : ''}`,
      threadTs,
      id,
    );
    if (saved.failures.length > 0) {
      await this.#say(`Skipped ${saved.failures.length} photo(s):\n${escapeSlack(saved.failures.join('\n'))}`, threadTs);
    }
    await this.#say(`Got ${saved.photos.length} photo${saved.photos.length === 1 ? '' : 's'}. Drafting...`, threadTs);
    this.#run('draft', () => this.#draft(listing));
    return listing;
  }

  /** Creates a cross-listing from a marketplace link (Web UI) and queues the browser import. */
  async createListingFromLink(
    text: string,
    extraPhotos: UploadedPhoto[] = [],
    userId = 'web',
    options?: { targets?: readonly Platform[]; mode?: PublishMode; review?: boolean },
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
    const threadTs = `web-${id}`;
    const importFrom: ImportState = { platform: source, url, platformItemId, status: 'queued', attempts: 0 };
    if (review) importFrom.review = true;
    const listing: Listing = {
      id,
      channel: 'web',
      threadTs,
      userId,
      note: trimmed,
      files: [],
      photos: [],
      draft: null,
      status: 'drafting',
      mode,
      importFrom,
      platforms: initPlatforms([source, ...targets], now),
      delistedFrom: [],
      saleKeys: [],
      createdAt: now,
      updatedAt: now,
    };
    const outcome = await this.#deps.store.insertUnless(
      listing,
      threadTs,
      (known) => isOpen(known) && tracksItem(known, source, url, platformItemId),
    );
    if (!outcome.inserted) {
      return { listing: outcome.existing, duplicate: true };
    }
    this.#recordUserMessage(
      `${trimmed}${extraPhotos.length > 0 ? ` (+${extraPhotos.length} photo${extraPhotos.length === 1 ? '' : 's'})` : ''}`,
      threadTs,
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
    await this.#say(`Reading your ${PLATFORM_NAMES[source]} listing, ${how}.${extra}`, threadTs);
    this.#run('link import', () => this.#import(listing.id, extraPhotos));
    return { listing };
  }

  /** Appends uploaded photos to an existing listing (and optionally runs a thread command such as "update"). */
  async addListingPhotos(
    listingId: string,
    photos: UploadedPhoto[],
    text = '',
  ): Promise<{ listing?: Listing; error?: string; statusCode?: number }> {
    const initial = this.#deps.store.get(listingId);
    if (!initial) return { error: 'Listing not found.', statusCode: 404 };
    if (photos.length === 0) return { error: 'At least one photo is required.', statusCode: 400 };
    let result: { listing?: Listing; error?: string; statusCode?: number } = {};
    await this.#inThread(initial.threadTs, async () => {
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
      const directory = path.join(this.#options.dataDir, 'photos', current.id);
      const saved = await savePhotoBuffers(photos, directory, this.#deps.log, nextPhotoIndex(current.photos));
      if (saved.failures.length > 0) {
        await this.#say(`Skipped ${saved.failures.length} photo(s):\n${escapeSlack(saved.failures.join('\n'))}`, current.threadTs);
      }
      if (saved.photos.length === 0) {
        result = { error: `No photo could be saved. ${saved.failures[0] ?? ''}`.trim(), statusCode: 400 };
        return;
      }
      const updated = await this.#deps.store.update(current.id, (entry) => {
        entry.photos.push(...saved.photos);
      });
      const note = text.trim();
      this.#recordUserMessage(
        `Added ${saved.photos.length} photo${saved.photos.length === 1 ? '' : 's'}${note ? `: ${note}` : ''}`,
        updated.threadTs,
        updated.id,
      );
      if (!updated.draft || updated.status === 'error') {
        await this.#say(
          `Added ${saved.photos.length} photo${saved.photos.length === 1 ? '' : 's'} (total ${updated.photos.length}). Reply "retry" to ${updated.importFrom ? 'import' : 'draft'}.`,
          updated.threadTs,
        );
        result = { listing: this.#deps.store.get(listingId) };
        return;
      }
      const parsed = parseThreadCommand(note);
      if (parsed.kind === 'edit') {
        await this.#edit(updated, parsed, [], saved.photos);
      } else {
        await this.#say(`Added ${saved.photos.length} photo${saved.photos.length === 1 ? '' : 's'} (total ${updated.photos.length}).`, updated.threadTs);
        await this.#handleThread(updated.threadTs, note);
      }
      result = { listing: this.#deps.store.get(listingId) };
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
    await this.#inThread(initial.threadTs, async () => {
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

      const next: Draft = structuredClone(current.draft);
      const errors: string[] = [];

      if (patch.title !== undefined) {
        const title = cleanTitle(String(patch.title ?? ''));
        if (!title) errors.push('Title cannot be empty');
        else next.title = title;
      }
      if (patch.description !== undefined) {
        const description = String(patch.description ?? '').trim();
        if (!description) errors.push('Description cannot be empty');
        else next.description = description;
      }
      if (patch.price !== undefined) {
        const price = parsePrice(patch.price);
        if (price === null) errors.push('Price must be a number above $0');
        else next.price = price;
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

      if (errors.length > 0) {
        result = { error: errors.join('; '), statusCode: 400 };
        return;
      }

      const updated = await this.#deps.store.update(current.id, (entry) => {
        if (entry.status === 'review' || entry.status === 'listed') entry.draft = next;
      });
      this.#recordUserMessage('Saved draft edits', updated.threadTs, updated.id);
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
      await this.#say(draftMessage(next, this.#options.publishMode, 'Updated draft', footer, this.#platforms), updated.threadTs);
      result = { listing: updated };
    });
    return result;
  }

  /** Publishes a listing to one or more chosen platforms (Web UI multi-site selection). */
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
    await this.#inThread(initial.threadTs, async () => {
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
      this.#recordUserMessage(
        `${actionLabel} on ${formatPlatformList(labelPlatforms)}`,
        current.threadTs,
        current.id,
      );
      await this.#publish(current, mode, false, only);
      result = { listing: this.#deps.store.get(listingId) };
    });
    return result;
  }

  /** Feeds a Web UI action or free-text command through the exact same thread command handler as Slack. */
  async runListingCommand(
    listingId: string,
    text: string,
  ): Promise<{ listing?: Listing; error?: string; statusCode?: number }> {
    const listing = this.#deps.store.get(listingId);
    if (!listing) return { error: 'Listing not found.', statusCode: 404 };
    const trimmed = text.trim();
    if (!trimmed) return { error: 'Command cannot be empty.', statusCode: 400 };
    this.#recordUserMessage(trimmed, listing.threadTs, listing.id);
    await this.#inThread(listing.threadTs, () => this.#handleThread(listing.threadTs, trimmed, [], true));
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
    this.#run('gmail sale check', () => this.#sales.checkPlatform(email.platform));
  }

  /** The Gmail watcher stopped for good (bad password, missing label). Said once until it works again. */
  async gmailFailed(detail: string): Promise<void> {
    const { store, log } = this.#deps;
    log(`Gmail watch stopped: ${detail}`);
    if (this.#stopped || !(await store.addAlert(GMAIL_ALERT))) return;
    const minutes = this.#options.saleCheckIntervalMinutes;
    const fallback =
      minutes > 0 ? `Sales are still checked every ${minutes} min.` : 'Sale checks are off, so reply "check sales" to look for sales.';
    try {
      await this.#deps.slack.postMessage(
        this.#options.channelId,
        `Gmail sale-email watch stopped: ${escapeSlack(detail)}\n` +
          `Fix GMAIL_USER, GMAIL_APP_PASSWORD or GMAIL_MAILBOX in .env and restart. ${fallback}`,
      );
    } catch (error) {
      await store.clearAlert(GMAIL_ALERT);
      log(`Slack post failed: ${error instanceof Error ? error.message : String(error)}`);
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
    this.#catchUpFrom = this.#deps.store.lastSeenTs;
    for (const entry of this.#deps.store.all()) {
      const { id, threadTs, status, platforms, importFrom, cancelRequested } = entry;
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
        await this.#say('Cancelled. Nothing was cross-listed.', threadTs);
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
      await this.#say(`${what}\nReply "retry" to continue.`, threadTs);
    }
  }

  /**
   * Handles messages sent while the app was not connected. The first ever run only notes where the
   * channel is now. Overlapping calls run one after the other; a failed one is tried again later.
   */
  catchUp(): Promise<void> {
    if (this.#stopped || !this.#deps.slack.conversationsHistory) return Promise.resolve();
    this.#catchUpFrom ??= this.#deps.store.lastSeenTs;
    if (this.#catchingUp) {
      this.#catchUpAgain = true;
      return this.#catchingUp;
    }
    clearTimeout(this.#catchUpTimer);
    this.#catchingUp = this.#catchUpUntilDone();
    this.#run('catch-up', () => this.#catchingUp ?? Promise.resolve());
    return this.#catchingUp;
  }

  async #catchUpUntilDone(): Promise<void> {
    let complete = false;
    do {
      this.#catchUpAgain = false;
      try {
        complete = await this.#catchUpOnce();
      } catch (error) {
        complete = false;
        this.#deps.log(`Catching up on Slack failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    } while (this.#catchUpAgain && !this.#stopped);
    this.#catchingUp = undefined;
    if (complete) {
      this.#catchUpFrom = undefined;
      this.#catchUpFailures = 0;
    } else if (!this.#stopped) {
      const delay = Math.min(CATCH_UP_RETRY_MS * 2 ** this.#catchUpFailures, MAX_CATCH_UP_RETRY_MS);
      this.#catchUpFailures += 1;
      this.#catchUpTimer = setTimeout(() => void this.catchUp(), delay).unref();
    }
  }

  /** False if something could not be fetched. */
  async #catchUpOnce(): Promise<boolean> {
    const { slack, store, log } = this.#deps;
    const channel = this.#options.channelId;
    const from = this.#catchUpFrom ?? store.lastSeenTs;
    const threads = new Set(store.all().filter((listing) => listing.channel === channel && isOpen(listing)).map((listing) => listing.threadTs));
    const newest = async (): Promise<SlackMessage[]> => (await slack.conversationsHistory?.(channel, from, from === undefined ? 1 : undefined)) ?? [];
    const missed = (messages: SlackMessage[]) => messages.filter(({ ts }) => isTs(ts) && (from === undefined || compareTs(ts, from) > 0));

    const messages = missed(await newest());
    // Someone may have replied to a post we have not seen yet either.
    for (const message of messages) {
      const startsListing = imageFiles(message['files']).length > 0 || parseLinkMessage(String(message['text'] ?? '')) !== null;
      if (Number(message['reply_count']) > 0 && startsListing) threads.add(String(message['ts']));
    }
    let complete = true;
    for (const threadTs of threads) {
      if (this.#stopped) return false;
      try {
        const replies = missed((await slack.conversationsReplies?.(channel, threadTs, from)) ?? []);
        for (const reply of replies) if (reply['ts'] !== threadTs) messages.push({ thread_ts: threadTs, ...reply });
      } catch (error) {
        if (error instanceof SlackApiError && error.code === 'thread_not_found') continue; // deleted
        // Do not let one thread hold up the rest.
        complete = false;
        log(`Catching up on thread ${threadTs} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (this.#stopped) return false;
    messages.sort((a, b) => compareTs(String(a['ts']), String(b['ts'])));
    const last = messages.at(-1)?.['ts'];
    if (from === undefined) {
      // First run: everything so far, replies included, is history. Never act on it.
      if (complete) await store.advanceLastSeenTs(isTs(last) ? last : `${Math.floor(Date.now() / 1000)}.000000`);
      return complete;
    }
    const waiting = messages.filter(({ ts }) => !this.#seen.has(`ts:${String(ts)}`)).length;
    if (waiting > 0) log(`Catching up on ${waiting} Slack message(s) since ${from}`);
    for (const message of messages) this.handleEvent({ event: { type: 'message', ...message, channel } });
    if (complete && isTs(last)) await store.advanceLastSeenTs(last);
    return complete;
  }

  /** Entry point for Slack `events_api` payloads. Returns quickly; work continues in the background. */
  handleEvent(payload: EventsApiPayload): void {
    const event = payload.event;
    if (!event || event['type'] !== 'message' || event['channel'] !== this.#options.channelId) return;
    const subtype = event['subtype'];
    if (subtype !== undefined && subtype !== 'file_share' && subtype !== 'thread_broadcast') return;
    const user = event['user'];
    const ts = event['ts'];
    if (typeof user !== 'string' || typeof ts !== 'string') return;
    if (event['bot_id'] !== undefined || user === this.#options.botUserId) return;
    if (this.#options.allowedUserIds.length > 0 && !this.#options.allowedUserIds.includes(user)) return;
    // Slack redelivers events, and the same message can arrive under two event IDs.
    const fresh = this.#firstTime(`ts:${ts}`);
    if ((payload.event_id !== undefined && !this.#firstTime(`event:${payload.event_id}`)) || !fresh) return;

    const text = typeof event['text'] === 'string' ? event['text'] : '';
    const files = imageFiles(event['files']);
    const threadTs = event['thread_ts'];
    if (typeof threadTs === 'string' && threadTs !== ts) {
      this.#sawMessage(ts);
      const existing = this.#deps.store.findByThread(threadTs);
      const note = plainText(text);
      if (existing && (note || files.length > 0)) {
        this.#recordUserMessage(
          note || `Attached ${files.length} photo${files.length === 1 ? '' : 's'}`,
          threadTs,
          existing.id,
        );
      }
      this.#run('thread command', () => this.#inThread(threadTs, () => this.#handleThread(threadTs, text, files)));
      return;
    }
    const link = parseLinkMessage(text);
    // Photos with a note that happens to mention a listing link are still a photo post.
    if (link && (files.length === 0 || link.explicit || link.bare)) {
      this.#run('link intake', () => this.#intakeLink(ts, user, text, files, link));
    } else if (files.length > 0) this.#run('intake', () => this.#intake(ts, user, text, files));
    else {
      this.#sawMessage(ts);
      this.#run('channel command', () => this.#handleChannel(text));
    }
  }

  /** Recorded before a command runs: after a crash, a lost "go" is better than a second one. */
  #sawMessage(ts: string): void {
    this.#run('recording progress', () => this.#deps.store.advanceLastSeenTs(ts));
  }

  // ---- Intake and drafting ---------------------------------------------------------------------

  async #intake(ts: string, userId: string, text: string, files: SlackFileRef[]): Promise<void> {
    const now = new Date().toISOString();
    const listing: Listing = {
      id: `${now.slice(0, 10)}-${randomBytes(4).toString('hex')}`,
      channel: this.#options.channelId,
      threadTs: ts,
      userId,
      note: plainText(text),
      files,
      photos: [],
      draft: null,
      status: 'drafting',
      mode: this.#options.publishMode,
      platforms: initPlatforms(this.#platforms, now),
      delistedFrom: [],
      saleKeys: [],
      createdAt: now,
      updatedAt: now,
    };
    const inserted = this.#deps.store.insert(listing, ts);
    // Replies wait for the record, then take their turn.
    await this.#inThread(ts, async () => void (await inserted));
    if (!(await inserted)) return; // already tracked before a restart
    await this.#say(`Got ${files.length} photo${files.length === 1 ? '' : 's'}. Drafting...`, ts);
    await this.#draft(listing);
  }

  async #draft(listing: Listing): Promise<void> {
    const { store, slack, drafts, log } = this.#deps;
    try {
      let photos = listing.photos;
      if (photos.length === 0) {
        const directory = path.join(this.#options.dataDir, 'photos', listing.id);
        const saved = await savePhotos(listing.files, directory, (url) => slack.downloadImage(url), log);
        photos = saved.photos;
        if (photos.length === 0) throw new Error(`No photo could be downloaded. ${saved.failures[0] ?? ''}`.trim());
        if (saved.failures.length > 0) {
          await this.#say(`Skipped ${saved.failures.length} photo(s):\n${escapeSlack(saved.failures.join('\n'))}`, listing.threadTs);
        }
        await store.update(listing.id, (current) => {
          current.photos = photos;
        });
      }
      const draft = await drafts.create(photos, listing.note);
      const updated = await store.update(listing.id, (current) => {
        if (current.status !== 'drafting') return; // closed meanwhile
        current.draft = draft;
        current.status = 'review';
      });
      if (updated.status !== 'review') return;
      await this.#say(
        draftMessage(draft, this.#options.publishMode, 'Draft', undefined, listingPlatforms(updated, this.#platforms)),
        listing.threadTs,
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      log(`draft ${listing.id}: ${reason}`);
      const updated = await store.update(listing.id, (current) => {
        if (current.status === 'drafting') current.status = 'error';
      });
      if (updated.status !== 'error') return;
      await this.#say(`Could not draft this: ${escapeSlack(reason)}\nReply "retry" to try again.`, listing.threadTs);
    }
  }

  // ---- Cross-listing from a link ---------------------------------------------------------------

  /** A link to a listing on one site: read it, then list it on the other enabled (or named) site(s). */
  async #intakeLink(ts: string, userId: string, text: string, files: SlackFileRef[], request: LinkRequest): Promise<void> {
    const { store } = this.#deps;
    const { platform: source, url, platformItemId } = request.link;
    if (request.otherLinks > 0) {
      await store.advanceLastSeenTs(ts);
      return this.#say('That message has more than one listing link. Post one link per message, and I will cross-list each.', ts);
    }
    const targets = request.targets?.length
      ? request.targets.filter((platform) => platform !== source)
      : otherPlatforms(source, this.#platforms);
    if (targets.length === 0) {
      await store.advanceLastSeenTs(ts);
      return this.#say(
        `No other platform is enabled to cross-list from ${PLATFORM_NAMES[source]} (enabled: ${formatPlatformList(this.#platforms)}).`,
        ts,
      );
    }
    const now = new Date().toISOString();
    const importFrom: ImportState = { platform: source, url, platformItemId, status: 'queued', attempts: 0 };
    if (request.review) importFrom.review = true;
    const listing: Listing = {
      id: `${now.slice(0, 10)}-${randomBytes(4).toString('hex')}`,
      channel: this.#options.channelId,
      threadTs: ts,
      userId,
      note: plainText(text.replace(/(<https?:\/\/[^>]+>)([,;])/gi, '$1 $2')),
      files,
      photos: [],
      draft: null,
      status: 'drafting',
      mode: request.mode ?? this.#options.publishMode,
      importFrom,
      platforms: initPlatforms([source, ...targets], now),
      delistedFrom: [],
      saleKeys: [],
      createdAt: now,
      updatedAt: now,
    };
    const inserted = store.insertUnless(listing, ts, (known) => isOpen(known) && tracksItem(known, source, url, platformItemId));
    await this.#inThread(ts, async () => void (await inserted));
    const outcome = await inserted;
    if (!outcome.inserted) {
      if (!outcome.existing) return; // this message is already tracked (redelivered after a restart)
      const title = outcome.existing.draft ? ` (*${escapeSlack(outcome.existing.draft.title)}*)` : '';
      return this.#say(
        `Already tracking this ${PLATFORM_NAMES[source]} item${title}, so I did not add it again. Reply in its thread instead.\n${platformLines(outcome.existing, this.#platforms)}`,
        ts,
      );
    }
    const targetNames = formatPlatformList(targets);
    const how = request.review ? `then show it to you before cross-listing to ${targetNames}` : `then ${modePhrase(listing.mode)} on ${targetNames}`;
    const extra = files.length > 0 ? ` Your ${files.length} attached photo${files.length === 1 ? '' : 's'} will be added after its photos.` : '';
    await this.#say(`Reading your ${PLATFORM_NAMES[source]} listing, ${how}.${extra}`, ts);
    await this.#import(listing.id);
  }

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
    if (cancelled) return this.#say('Cancelled. Nothing was cross-listed.', listing.threadTs);
    if (!result) return;
    log(`import ${listing.importFrom?.platform} ${listingId}: ${result.status}${result.detail ? ` (${result.detail})` : ''}`);
    try {
      await this.#finishImport(listingId, result, extraPhotos);
    } catch (error) {
      await this.#importFailed(listingId, { status: 'error', detail: error instanceof Error ? error.message : String(error) });
    }
  }

  async #finishImport(listingId: string, result: ImportResult, extraPhotos: UploadedPhoto[] = []): Promise<void> {
    const { store, slack, log } = this.#deps;
    const listing = store.get(listingId);
    if (!listing?.importFrom) return;
    const say = (message: string) => this.#say(message, listing.threadTs);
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

    // Photos: the listing's own, then any attached to the Slack message, up to the largest target photo limit.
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
    if (listing.files.length > 0) {
      const files = listing.files.slice(0, Math.max(0, room));
      if (files.length < listing.files.length) {
        notes.push(
          singleTarget
            ? `Left out ${listing.files.length - files.length} attached photo(s): ${PLATFORM_NAMES[singleTarget]} takes at most ${max}.`
            : `Left out ${listing.files.length - files.length} attached photo(s): target sites take at most ${max}.`,
        );
      }
      const attached = await savePhotos(files, directory, (url) => slack.downloadImage(url), log, nextPhotoIndex(photos));
      failures.push(...attached.failures);
      photos = [...photos, ...attached.photos];
    } else if (extraPhotos.length > 0) {
      const files = extraPhotos.slice(0, Math.max(0, room));
      if (files.length < extraPhotos.length) {
        notes.push(
          singleTarget
            ? `Left out ${extraPhotos.length - files.length} attached photo(s): ${PLATFORM_NAMES[singleTarget]} takes at most ${max}.`
            : `Left out ${extraPhotos.length - files.length} attached photo(s): target sites take at most ${max}.`,
        );
      }
      const attached = await savePhotoBuffers(files, directory, log, nextPhotoIndex(photos));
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

    // Edits in the original message apply to the copy.
    const request = parseLinkMessage(listing.note);
    let draft: Draft = result.draft;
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
          for (const photo of photos.filter((file) => !arranged.photos.includes(file))) await rm(photo, { force: true });
          photosReordered = true;
          photos = arranged.photos;
        }
      }
      if (request.edits.freeform) {
        try {
          const { platformPrices, price: before } = draft;
          draft = { ...(await this.#deps.drafts.revise(draft, request.edits.freeform)) };
          if (platformPrices && draft.price === before) draft.platformPrices = platformPrices;
          else delete draft.platformPrices;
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
    const sourceLine = `${sourceName}: ${sourceStatus === 'published' ? 'live' : 'draft'} ${updated.platforms[source]?.url ?? ''}`; // draftMessage escapes it
    const footer = auto
      ? `${sourceLine}\n${capitalize(modePhrase(updated.mode))} on ${targetNames} now.`
      : `${sourceLine}\nReply "go" to ${modePhrase(updated.mode)} on ${targetNames}, or "go live" / "go draft". Edit first if you like (e.g. "price 40"). Edits apply to the ${targetNames} ${targets.length === 1 ? 'copy' : 'copies'}; "update ${source}" pushes them to ${sourceName} too.`;
    const head = [
      `Imported ${photos.length} photo${photos.length === 1 ? '' : 's'}.`,
      ...notes.map(escapeSlack),
      ...(problems.length > 0 ? [escapeSlack(problems.join('\n'))] : []),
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
    const detail = escapeSlack(result.detail ?? 'no reason given');
    await this.#say(
      result.status === 'needs_human'
        ? `<@${escapeSlack(updated.userId)}> Reading the ${name} listing needs you in Chrome (the tab is still open): ${detail}\nFinish there, then reply "retry". Nothing was cross-listed.`
        : `Could not read the ${name} listing: ${detail}\nReply "retry" to try again, or "cancel". Nothing was cross-listed.`,
      updated.threadTs,
    );
  }

  // ---- Commands --------------------------------------------------------------------------------

  async #handleChannel(text: string): Promise<void> {
    switch (parseChannelCommand(text)) {
      case 'check_sales':
        return this.#sales.checkNow();
      case 'status':
        return this.#say(statusMessage(this.#deps.store.all(), this.#deps.queue.size, undefined, this.#platforms));
      case 'help':
        return this.#say(channelHelp(this.#platforms));
    }
  }

  async #handleThread(threadTs: string, text: string, files: SlackFileRef[] = [], forceAiEdit = false): Promise<void> {
    const listing = this.#deps.store.findByThread(threadTs);
    if (!listing) return;
    const say = (message: string) => this.#say(message, threadTs);
    const command = parseThreadCommand(text);

    switch (command.kind) {
      case 'help':
        return say(channelHelp(this.#platforms));
      case 'check_sales':
        this.#run('sale check', () => this.#sales.checkNow());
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
        return this.#edit(listing, command, files, [], forceAiEdit);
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
    await this.#say(reply, listing.threadTs);
  }

  async #retry(listing: Listing): Promise<void> {
    if (listing.status === 'drafting') return this.#say(listing.importFrom ? 'Still importing. One moment.' : 'Still drafting. One moment.', listing.threadTs);
    if (listing.status === 'publishing') return this.#say('Already publishing.', listing.threadTs);
    if (isUpdating(listing)) return this.#say('Already updating.', listing.threadTs);
    const tracked = listingPlatforms(listing, this.#platforms);
    if (tracked.some((platform) => listing.platforms[platform]?.delist)) {
      await this.#say('Trying to delist again.', listing.threadTs);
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
      await this.#say(`Reading the ${PLATFORM_NAMES[listing.importFrom.platform]} listing again...`, listing.threadTs);
      this.#run('retry import', () => this.#import(listing.id));
      return;
    }
    if (listing.status === 'error') {
      const updated = await this.#deps.store.update(listing.id, (current) => {
        current.status = 'drafting';
      });
      await this.#say('Drafting again...', listing.threadTs);
      this.#run('retry draft', () => this.#draft(updated));
      return;
    }
    if (tracked.every((platform) => listing.platforms[platform]!.attempts === 0 && !listing.platforms[platform]!.detail)) {
      return this.#say('Nothing has been tried yet. Reply "go" to list it.', listing.threadTs);
    }
    const only = listing.importFrom ? managedPlatforms(listing, this.#platforms) : undefined;
    await this.#publish(listing, listing.mode, true, only);
  }

  /** The user published a draft by hand: start watching it for sales. */
  async #markLive(listing: Listing, command: Extract<ThreadCommand, { kind: 'live' }>): Promise<void> {
    const url = command.platform ? platformUrl(command.platform, command.url) : undefined;
    if (command.url && !url) return this.#say('That link is not a supported marketplace listing.', listing.threadTs);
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
    if (changed.length === 0) return this.#say('Nothing to mark live here.', listing.threadTs);
    await this.#say(`Watching ${formatPlatformList(changed)} for a sale.\n${platformLines(updated, this.#platforms)}`, listing.threadTs);
  }

  async #edit(
    listing: Listing,
    command: Extract<ThreadCommand, { kind: 'edit' }>,
    files: SlackFileRef[] = [],
    preAddedPhotos: string[] = [],
    forceAiEdit = false,
  ): Promise<void> {
    const say = (message: string) => this.#say(message, listing.threadTs);
    const hasEdits =
      Object.keys(command.edits).length > 0 || command.clear.length > 0 || command.errors.length > 0 || Boolean(command.prices);
    const explicit =
      hasEdits || Boolean(command.photos) || Boolean(command.go) || Boolean(command.update) || files.length > 0 || preAddedPhotos.length > 0;

    if (listing.status === 'drafting') return say(listing.importFrom ? 'Still importing. One moment.' : 'Still drafting. One moment.');
    if (listing.status === 'publishing') return explicit ? say('Already publishing.') : undefined;
    if (isUpdating(listing)) return explicit ? say('Already updating.') : undefined;
    if (['sold', 'delisted', 'cancelled'].includes(listing.status)) {
      return explicit ? say(`This listing is ${listing.status}.`) : undefined;
    }

    let currentListing = listing;
    let addedPhotos: string[] = [...preAddedPhotos];
    if (files.length > 0) {
      const directory = path.join(this.#options.dataDir, 'photos', listing.id);
      const saved = await savePhotos(
        files,
        directory,
        (url) => this.#deps.slack.downloadImage(url),
        this.#deps.log,
        nextPhotoIndex(listing.photos),
      );
      if (saved.failures.length > 0) {
        await say(`Skipped ${saved.failures.length} photo(s):\n${escapeSlack(saved.failures.join('\n'))}`);
      }
      if (saved.photos.length === 0) {
        return say(`No photo could be downloaded. ${escapeSlack(saved.failures[0] ?? '')}`.trim());
      }
      addedPhotos = saved.photos;
      currentListing = await this.#deps.store.update(listing.id, (current) => {
        current.files.push(...files);
        current.photos.push(...saved.photos);
      });
      if (!currentListing.draft || currentListing.status === 'error') {
        return say(`Added ${addedPhotos.length} photo${addedPhotos.length === 1 ? '' : 's'} (total ${currentListing.photos.length}). Reply "retry" to ${currentListing.importFrom ? 'import' : 'draft'}.`);
      }
    }

    if (!currentListing.draft || currentListing.status === 'error') {
      return say('There is no draft yet. Reply "retry" to try again.');
    }

    const tracked = listingPlatforms(currentListing, this.#platforms);
    const onSite = tracked.filter((platform) => ['published', 'draft'].includes(currentListing.platforms[platform]!.status));
    const unfinished = tracked.some((platform) =>
      ['pending', 'needs_human', 'error'].includes(currentListing.platforms[platform]!.status),
    );
    // Plain chat under a finished Slack listing is ignored; AI edits there need photos or "update ...".
    // Direct commands submitted from the Web UI explicitly opt in via `forceAiEdit`.
    const wantsAiEdit = command.freeform !== '' && (unfinished || addedPhotos.length > 0 || Boolean(command.update) || forceAiEdit);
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
        const arrange = <T>(items: T[]): T[] => result.photos.map((index) => items[index]!);
        const after = arrange(before);
        let saved = false;
        currentListing = await this.#deps.store.update(listing.id, (current) => {
          saved = current.status === 'review' || current.status === 'listed';
          const same = after.length === before.length && after.every((photo, index) => photo === before[index]);
          if (!saved || same) return;
          if (current.files.length === before.length) current.files = arrange(current.files);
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
        }
      }
    }
    if (editing) {
      const { price, ...edits } = command.edits;
      const changes: PriceChange[] = command.prices ?? (price === undefined ? [] : [{ kind: 'set', price }]);
      const priced = applyPriceChanges({ ...draft, ...edits }, changes);
      draft = priced.draft;
      problems.push(...priced.errors);
      for (const field of command.clear) delete draft[field];
      if (wantsAiEdit) {
        try {
          const { platformPrices, price: before } = draft;
          draft = { ...(await this.#deps.drafts.revise(draft, command.freeform, addedPhotos)) };
          // The AI only knows the shared price. If it changed that, it is the price everywhere.
          if (platformPrices && draft.price === before) draft.platformPrices = platformPrices;
          else delete draft.platformPrices;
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
      return say(`${head}${escapeSlack(problems.join('\n'))}\n\n${draftMessage(draft, this.#options.publishMode, 'Draft', footer, this.#platforms)}`);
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
      return say(`${prefix}${draftMessage(draft, this.#options.publishMode, 'Updated draft', footer, this.#platforms)}`);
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
    if (platforms.length === 0) return this.#say(`Nothing left to publish.\n${platformLines(listing, this.#platforms)}`, listing.threadTs);
    const names = platforms.map((platform) => PLATFORM_NAMES[platform]).join(', then ');
    const verb = mode === 'live' ? 'Publishing live on' : 'Saving drafts on';
    await this.#say(`${verb} ${names}. This takes a few minutes.`, listing.threadTs);
    this.#run('publish', () => this.#publisher.publish(listing.id, platforms));
  }

  async #update(listing: Listing, target?: Platform, retryOnly = false): Promise<void> {
    const platforms = await this.#publisher.claimUpdate(listing.id, target, retryOnly);
    if (platforms.length === 0) {
      const where = target ? ` on ${PLATFORM_NAMES[target]}` : '';
      return this.#say(`Nothing to update${where}.\n${platformLines(listing, this.#platforms)}`, listing.threadTs);
    }
    const names = platforms.map((platform) => PLATFORM_NAMES[platform]).join(', then ');
    await this.#say(`Updating on ${names}. This takes a few minutes.`, listing.threadTs);
    this.#run('update', () => this.#publisher.update(listing.id, platforms));
  }

  // ---- Plumbing --------------------------------------------------------------------------------

  #recordUserMessage(text: string, threadTs?: string, listingId?: string): void {
    try {
      this.#deps.onUserMessage?.({ text, ...(threadTs ? { threadTs } : {}), ...(listingId ? { listingId } : {}) });
    } catch {
      // Never let activity observers interfere with commands.
    }
  }

  async #say(text: string, threadTs?: string): Promise<void> {
    try {
      await this.#deps.slack.postMessage(this.#options.channelId, text, threadTs);
    } catch (error) {
      this.#deps.log(`Slack post failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  #run(what: string, work: () => Promise<void>): void {
    const promise = work()
      .catch((error: unknown) => this.#deps.log(`${what} failed: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => this.#background.delete(promise));
    this.#background.add(promise);
  }

  /** Handles one message at a time per thread, in order. */
  #inThread(threadTs: string, work: () => Promise<void>): Promise<void> {
    const previous = this.#threads.get(threadTs) ?? Promise.resolve();
    const current = previous.then(work, work);
    this.#threads.set(threadTs, current);
    const forget = () => {
      if (this.#threads.get(threadTs) === current) this.#threads.delete(threadTs);
    };
    current.then(forget, forget);
    return current;
  }

  #firstTime(key: string): boolean {
    if (this.#seen.has(key)) return false;
    this.#seen.add(key);
    if (this.#seen.size > MAX_REMEMBERED_EVENTS) this.#seen.delete(this.#seen.values().next().value!);
    return true;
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

function isTs(value: unknown): value is string {
  return typeof value === 'string' && /^\d+\.\d+$/.test(value);
}

function imageFiles(value: unknown): SlackFileRef[] {
  if (!Array.isArray(value)) return [];
  const files: SlackFileRef[] = [];
  for (const file of value as Record<string, unknown>[]) {
    const url = file?.['url_private_download'] ?? file?.['url_private'];
    const mimetype = String(file?.['mimetype'] ?? '');
    if (!mimetype.startsWith('image/') || typeof url !== 'string') continue;
    files.push({ name: String(file['name'] ?? 'photo'), url });
  }
  return files;
}
