import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { findJsonObjects, optionalString } from './json.ts';
import type { JsonObject } from './json.ts';
import { OpencodeError, OpencodeShutdownError, OpencodeTimeoutError } from './opencode.ts';
import type { OpencodeResult, OpencodeRunner } from './opencode.ts';
import { BrowseCliError, selectRunTabsToClose } from './browse-client.ts';
import type { BrowserTabManager } from './browse-client.ts';
import { cleanTitle, parseCondition, parsePrice, parseShipping } from './draft.ts';
import { makeBrowseTabGroup } from './ebay-comp.ts';
import type { DirectPublisherFn } from './decision-publisher.ts';
import type { SelectorCheckKind, SelectorHealerLike } from './selector-healer.ts';
import { getPlatform, MAX_IMPORTED_PHOTOS, PLATFORM_HOSTS, upgradePlatformImageUrl } from './platforms.ts';
import {
  activeListingsPrompt,
  buildCompSearchQuery,
  compSearchPrompt,
  delistPrompt,
  importPrompt,
  publishPrompt,
  salesPrompt,
  updatePrompt,
} from './prompts.ts';
import { isAllowedImageUrl } from './remote-images.ts';
import { parseDimensions, parseWeight, shippingTierFromWeight } from './shipping.ts';
import { PLATFORM_NAMES } from './types.ts';
import type {
  ActiveListingItem,
  ActiveListingsResult,
  BrowserAgent,
  CompLookupResult,
  DelistResult,
  Draft,
  ImportResult,
  Listing,
  Logger,
  PhotoSync,
  Platform,
  PublishMode,
  PublishResult,
  SalesResult,
  SellerSessionResult,
  SoldComp,
  SoldItem,
  UpdateResult,
} from './types.ts';
import { itemIdFromUrl, listingLink, normalizeItemId, platformUrl } from './urls.ts';

export const BROWSER_AGENT = 'crosslister-browser';
const HALF_DONE = 'It may be half done, so check the site before retrying.';
const NO_BROWSER =
  'opencode never used the browser. Check that OpenCode Browse is installed and connected (`browse status`).';

type Failure = { status: 'needs_human' | 'error'; detail: string };

const DEFAULT_COMP_TIMEOUT_MS = 60_000;
const SITE_GAP_JITTER_MS = 1500;

export type DirectDelistOutcome =
  | { outcome: 'done'; result: DelistResult }
  | { outcome: 'fallback'; reason: string };
export type DirectDelisterFn = (listing: Listing) => Promise<DirectDelistOutcome>;

export interface OpencodeBrowserOptions {
  model?: string;
  /** Ordered escalation list of browser models; escalates only when safe (before any site mutation). */
  models?: readonly string[];
  timeoutMs: number;
  /** Shorter timeout for eBay comp lookups (defaults to min(timeoutMs, 60s)). */
  compTimeoutMs?: number;
  /** Minimum polite pause between consecutive browser runs on the same site (ms; 0 disables). */
  minSiteGapMs?: number;
  /** Optional direct comp finder (e.g. via `browse` CLI) that avoids browser-LLM calls. */
  compFinder?: (item: Draft, note: string) => Promise<CompLookupResult>;
  /** Optional official API sale checkers; bypass browser pacing, Chrome checkers, and LLM fallback. */
  apiSalesCheckers?: Partial<Record<Platform, () => Promise<SalesResult>>>;
  /** Optional direct sale checkers (e.g. via `browse` CLI) that avoid browser-LLM calls; falls back to LLM on DOM errors. */
  salesCheckers?: Partial<Record<Platform, () => Promise<SalesResult>>>;
  /** Optional official API active-listings readers; bypass browser pacing, Chrome checkers, and LLM fallback. */
  apiActiveListingCheckers?: Partial<Record<Platform, () => Promise<ActiveListingsResult>>>;
  /** Optional direct active-listings readers (e.g. via `browse` CLI) that avoid browser-LLM calls; falls back to LLM on DOM errors. */
  activeListingCheckers?: Partial<Record<Platform, () => Promise<ActiveListingsResult>>>;
  /** Optional direct seller-session checkers (e.g. via `browse` CLI) used to verify whether Chrome is signed back in. */
  sessionCheckers?: Partial<Record<Platform, () => Promise<SellerSessionResult>>>;
  /** Optional official API delisters; falls back to browser agent only when returning `{ outcome: 'fallback' }`. */
  directDelisters?: Partial<Record<Platform, DirectDelisterFn>>;
  /** Optional direct publishers (e.g. `browse` CLI + Gemini Decision 2); falls back cleanly to browser agent on unhandled layouts/quota. */
  directPublishers?: Partial<Record<Platform, DirectPublisherFn>>;
  /** Optional Tier 1 self-healer triggered when a direct DOM checker fails and the LLM fallback succeeds. */
  selectorHealer?: SelectorHealerLike;
  /** Optional browse tab manager used to close tabs left open after OpenCode browser runs. */
  browse?: BrowserTabManager;
  log?: Logger;
}

export class OpencodeBrowser implements BrowserAgent {
  readonly #runner: OpencodeRunner;
  readonly #options: OpencodeBrowserOptions;
  readonly #lastSiteRun = new Map<Platform, number>();

  constructor(runner: OpencodeRunner, options: OpencodeBrowserOptions) {
    this.#runner = runner;
    this.#options = options;
  }

  async publish(listing: Listing, platform: Platform, mode: PublishMode): Promise<PublishResult> {
    const spec = getPlatform(platform);
    const allowedPhotos = listing.photos.slice(0, spec.maxPhotos);
    const allowedVideos = (listing.videos ?? []).filter((file) => existsSync(file)).slice(0, spec.maxVideos);
    return this.#withStagedMedia(allowedPhotos, allowedVideos, async (photos, videos) => {
      let targetListing = listing;
      const direct = this.#options.directPublishers?.[platform];
      if (direct) {
        await this.#pace(platform);
        try {
          const outcome = await direct(listing, mode, photos, videos);
          if (outcome.outcome === 'done') return outcome.result;
          this.#options.log?.(
            `publish ${platform}: direct decision publisher deferred (${outcome.reason}); falling back to browser agent`,
          );
          if (outcome.draftUrl || outcome.platformItemId) {
            const existing = listing.platforms[platform];
            targetListing = {
              ...listing,
              platforms: {
                ...listing.platforms,
                [platform]: {
                  ...(existing ?? { status: 'publishing', attempts: 1, updatedAt: new Date().toISOString() }),
                  ...(outcome.draftUrl ? { url: outcome.draftUrl } : {}),
                  ...(outcome.platformItemId ? { platformItemId: outcome.platformItemId } : {}),
                },
              },
            };
          }
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          this.#options.log?.(
            `publish ${platform}: direct decision publisher threw (${detail}); falling back to browser agent`,
          );
        } finally {
          this.#lastSiteRun.set(platform, Date.now());
        }
      }
      const reply = await this.#ask(
        (tabGroup) => publishPrompt(targetListing, platform, mode, photos, tabGroup, videos),
        `crosslister: publish ${platform}`,
        true,
        platform,
      );
      if ('status' in reply) return reply;
      return parsePublish(reply.json, platform, mode);
    });
  }

  async update(listing: Listing, platform: Platform, photos: string[], sync: PhotoSync = 'append'): Promise<UpdateResult> {
    const allowedPhotos = sync === 'replace' ? photos.slice(0, getPlatform(platform).maxPhotos) : photos;
    return this.#withStagedMedia(allowedPhotos, [], async (staged) => {
      const reply = await this.#ask(
        (tabGroup) => updatePrompt(listing, platform, staged, sync, tabGroup),
        `crosslister: update ${platform}`,
        true,
        platform,
      );
      if ('status' in reply) return reply;
      return parseUpdate(reply.json, platform);
    });
  }

  async #withStagedMedia<T>(
    sourcePhotos: string[],
    sourceVideos: string[],
    work: (stagedPhotos: string[], stagedVideos: string[]) => Promise<T>,
  ): Promise<T> {
    if (sourcePhotos.length === 0 && sourceVideos.length === 0) return work([], []);
    // Browse only reads uploads from its relay's temp dir or canonical /tmp, so stage in /tmp
    // (which works even when this app and the browse relay have different TMPDIR values).
    const staging = await createStagingDir();
    try {
      const photos: string[] = [];
      for (const photo of sourcePhotos) {
        const copy = path.join(staging, path.basename(photo));
        await copyFile(photo, copy);
        if (process.platform !== 'win32') await chmod(copy, 0o600);
        photos.push(copy);
      }
      const videos: string[] = [];
      for (const video of sourceVideos) {
        const base = path.basename(video);
        const targetName = photos.some((p) => path.basename(p) === base) ? `video-${base}` : base;
        const copy = path.join(staging, targetName);
        await copyFile(video, copy);
        if (process.platform !== 'win32') await chmod(copy, 0o600);
        videos.push(copy);
      }
      return await work(photos, videos);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  async checkSales(platform: Platform): Promise<SalesResult> {
    const apiChecker = this.#options.apiSalesCheckers?.[platform];
    if (apiChecker) {
      try {
        return await apiChecker();
      } catch (error) {
        return { status: 'error', items: [], detail: error instanceof Error ? error.message : String(error) };
      }
    }
    let directDomFailed = false;
    const direct = this.#options.salesCheckers?.[platform];
    if (direct) {
      await this.#pace(platform);
      let directResult: SalesResult;
      try {
        directResult = await direct();
      } catch (error) {
        directResult = { status: 'error', items: [], detail: error instanceof Error ? error.message : String(error) };
      } finally {
        this.#lastSiteRun.set(platform, Date.now());
      }
      if (directResult.status === 'ok' || directResult.status === 'needs_human') return directResult;
      const detail = directResult.detail ?? 'direct sale check failed';
      if (/not connected|not installed|not paired|no browser/i.test(detail)) return directResult;
      directDomFailed = true;
      this.#options.log?.(`sale check ${platform}: direct browse check failed (${detail}); falling back to browser agent`);
    }
    const reply = await this.#ask(
      (tabGroup) => salesPrompt(platform, tabGroup),
      `crosslister: check ${platform} sales`,
      false,
      platform,
    );
    if ('status' in reply) return { ...reply, items: [] };
    const parsed = parseSales(reply.json, platform);
    if (directDomFailed && parsed.status === 'ok' && parsed.items.length > 0 && this.#options.selectorHealer) {
      await this.#tryHealSelectors(platform, 'sales', parsed.items);
    }
    return parsed;
  }

  async listActiveListings(platform: Platform): Promise<ActiveListingsResult> {
    const apiChecker = this.#options.apiActiveListingCheckers?.[platform];
    if (apiChecker) {
      try {
        return await apiChecker();
      } catch (error) {
        return { status: 'error', items: [], detail: error instanceof Error ? error.message : String(error) };
      }
    }
    let directDomFailed = false;
    const direct = this.#options.activeListingCheckers?.[platform];
    if (direct) {
      await this.#pace(platform);
      let directResult: ActiveListingsResult;
      try {
        directResult = await direct();
      } catch (error) {
        directResult = { status: 'error', items: [], detail: error instanceof Error ? error.message : String(error) };
      } finally {
        this.#lastSiteRun.set(platform, Date.now());
      }
      if (directResult.status === 'ok' || directResult.status === 'needs_human') return directResult;
      const detail = directResult.detail ?? 'direct active listings check failed';
      if (/not connected|not installed|not paired|no browser/i.test(detail)) return directResult;
      directDomFailed = true;
      this.#options.log?.(`active listings ${platform}: direct browse check failed (${detail}); falling back to browser agent`);
    }
    const reply = await this.#ask(
      (tabGroup) => activeListingsPrompt(platform, tabGroup),
      `crosslister: list ${platform} active`,
      false,
      platform,
    );
    if ('status' in reply) return { ...reply, items: [] };
    const parsed = parseActiveListings(reply.json, platform);
    if (directDomFailed && parsed.status === 'ok' && parsed.items.length > 0 && this.#options.selectorHealer) {
      await this.#tryHealSelectors(platform, 'active', parsed.items);
    }
    return parsed;
  }

  async checkSellerSession(platform: Platform): Promise<SellerSessionResult> {
    const checker = this.#options.sessionCheckers?.[platform];
    if (!checker) return { status: 'error', detail: `No seller session checker configured for ${PLATFORM_NAMES[platform]}` };
    await this.#pace(platform);
    try {
      return await checker();
    } catch (error) {
      return { status: 'error', detail: error instanceof Error ? error.message : String(error) };
    } finally {
      this.#lastSiteRun.set(platform, Date.now());
    }
  }

  async delist(listing: Listing, platform: Platform): Promise<DelistResult> {
    const direct = this.#options.directDelisters?.[platform];
    if (direct) {
      let outcome: DirectDelistOutcome;
      try {
        outcome = await direct(listing);
      } catch (error) {
        return { status: 'error', detail: error instanceof Error ? error.message : String(error) };
      }
      if (outcome.outcome === 'done') return outcome.result;
      this.#options.log?.(`delist ${platform}: direct delister deferred (${outcome.reason}); falling back to browser agent`);
    }
    const reply = await this.#ask(
      (tabGroup) => delistPrompt(listing, platform, tabGroup),
      `crosslister: delist ${platform}`,
      true,
      platform,
    );
    return 'status' in reply ? reply : parseDelist(reply.json);
  }

  async importListing(url: string, platform: Platform): Promise<ImportResult> {
    const reply = await this.#ask(
      (tabGroup) => importPrompt(url, platform, tabGroup),
      `crosslister: import ${platform}`,
      false,
      platform,
    );
    return 'status' in reply ? reply : parseImport(reply.json, platform, url);
  }

  async findSoldComp(item: Draft, note = ''): Promise<CompLookupResult> {
    if (this.#options.compFinder) {
      await this.#pace('ebay');
      try {
        return await this.#options.compFinder(item, note);
      } finally {
        this.#lastSiteRun.set('ebay', Date.now());
      }
    }
    const query = buildCompSearchQuery(item, note);
    if (!query) return { status: 'not_found', detail: 'No search terms available for eBay comp lookup' };
    const timeoutMs = this.#options.compTimeoutMs ?? Math.min(this.#options.timeoutMs, DEFAULT_COMP_TIMEOUT_MS);
    const reply = await this.#ask(
      (tabGroup) => compSearchPrompt(item, note, tabGroup),
      'crosslister: find ebay comp',
      false,
      'ebay',
      timeoutMs,
    );
    return 'status' in reply ? { ...reply, query } : parseSoldComp(reply.json, query);
  }

  async #tryHealSelectors(
    platform: Platform,
    kind: SelectorCheckKind,
    verifiedItems: readonly (SoldItem | ActiveListingItem)[],
  ): Promise<void> {
    const healer = this.#options.selectorHealer;
    if (!healer) return;
    try {
      const outcome = await healer.heal({ platform, kind, verifiedItems });
      this.#options.log?.(
        `selector-heal ${platform}:${kind}: ${outcome.status}${outcome.reason ? ` (${outcome.reason})` : ''}`,
      );
    } catch (error) {
      this.#options.log?.(
        `selector-heal ${platform}:${kind}: failed (${error instanceof Error ? error.message : String(error)})`,
      );
    }
  }

  #models(): (string | undefined)[] {
    const list = (this.#options.models ?? []).map((model) => model.trim()).filter(Boolean);
    if (list.length > 0) return list;
    const single = this.#options.model?.trim();
    return single ? [single] : [undefined];
  }

  async #pace(platform: Platform): Promise<void> {
    const minGap = this.#options.minSiteGapMs ?? 0;
    if (minGap <= 0) return;
    const last = this.#lastSiteRun.get(platform);
    if (!last) return;
    const targetGap = minGap + Math.floor(Math.random() * SITE_GAP_JITTER_MS);
    const waitMs = last + targetGap - Date.now();
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
  }

  async #snapshotTabIds(): Promise<Set<string> | undefined> {
    const browse = this.#options.browse;
    if (!browse) return undefined;
    try {
      const tabs = await browse.listTabs();
      return new Set(tabs.map((t) => String(t.tab)));
    } catch (error) {
      if (!(error instanceof BrowseCliError && error.disconnected)) {
        this.#options.log?.(
          `browser: failed to snapshot tabs before run (${error instanceof Error ? error.message : String(error)})`,
        );
      }
      return undefined;
    }
  }

  async #cleanupRunTabs(
    tabGroup: string,
    platform: Platform,
    beforeTabIds: ReadonlySet<string> | undefined,
  ): Promise<void> {
    const browse = this.#options.browse;
    if (!browse) return;
    try {
      const afterTabs = await browse.listTabs();
      const toClose = selectRunTabsToClose(afterTabs, beforeTabIds, {
        group: tabGroup,
        hostPattern: PLATFORM_HOSTS[platform],
      });
      if (toClose.length > 0) await browse.closeTabs(toClose);
    } catch (error) {
      if (error instanceof BrowseCliError && error.disconnected) return;
      this.#options.log?.(
        `browser: failed to list tabs after run (${error instanceof Error ? error.message : String(error)}); closing group ${tabGroup}`,
      );
      await browse.closeGroup(tabGroup);
    }
  }

  async #ask(
    buildPrompt: (tabGroup: string) => string,
    title: string,
    changesSomething: boolean,
    platform: Platform,
    timeoutMs = this.#options.timeoutMs,
  ): Promise<Failure | { json: JsonObject }> {
    const models = this.#models();
    const failures: string[] = [];

    for (let index = 0; index < models.length; index += 1) {
      const model = models[index];
      const next = models[index + 1];
      await this.#pace(platform);
      const tabGroup = makeBrowseTabGroup(platform);
      const prompt = buildPrompt(tabGroup);
      const beforeTabIds = await this.#snapshotTabIds();
      let keepTabsOpen = false;
      try {
        let result: OpencodeResult;
        try {
          result = await this.#runner.run({
            prompt,
            title,
            agent: BROWSER_AGENT,
            model,
            timeoutMs,
          });
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          if (error instanceof OpencodeShutdownError) {
            if (changesSomething) {
              keepTabsOpen = true;
              return { status: 'needs_human', detail: `${detail}. ${HALF_DONE}` };
            }
            return { status: 'error', detail };
          }
          // Failing after a browser step on a mutating job may have changed the site: never auto-escalate.
          if (changesSomething && mayHaveActed(error)) {
            this.#lastSiteRun.set(platform, Date.now());
            keepTabsOpen = true;
            return { status: 'needs_human', detail: `${detail}. ${HALF_DONE}` };
          }
          if (error instanceof OpencodeError && usedBrowser(error.completedTools)) {
            this.#lastSiteRun.set(platform, Date.now());
          }
          failures.push(model ? `${model}: ${detail}` : detail);
          if (next) {
            this.#options.log?.(`browser: ${model ?? 'default'} failed (${detail}); escalating to ${next}`);
            continue;
          }
          return {
            status: 'error',
            detail: models.length > 1 ? `All browser models failed (${failures.join(' -> ')})` : detail,
          };
        }

        const acted = usedBrowser(result.completedTools);
        if (acted) this.#lastSiteRun.set(platform, Date.now());

        const json = findJsonObjects(result.text).findLast((value) => typeof value['status'] === 'string');
        if (!json) {
          if (/NEEDS_HUMAN/i.test(result.text)) {
            keepTabsOpen = true;
            return { status: 'needs_human', detail: result.text.slice(0, 300) };
          }
          const detail = `Unreadable reply from opencode: ${result.text.slice(0, 200)}`;
          if (changesSomething && acted) {
            keepTabsOpen = true;
            return { status: 'needs_human', detail: `${detail}. ${HALF_DONE}` };
          }
          failures.push(model ? `${model}: ${detail}` : detail);
          if (next) {
            this.#options.log?.(`browser: ${model ?? 'default'} failed (${detail}); escalating to ${next}`);
            continue;
          }
          return {
            status: 'error',
            detail: models.length > 1 ? `All browser models failed (${failures.join(' -> ')})` : detail,
          };
        }

        const status = statusOf(json);
        if (status === 'needs_human') {
          keepTabsOpen = true;
          return { status, detail: detailOf(json) ?? 'No reason given' };
        }
        if (status === 'error') {
          const detail = detailOf(json) ?? 'No reason given';
          // If the browser actually ran and reported a site/form error, report it rather than re-running.
          if (acted) return { status: 'error', detail };
          failures.push(model ? `${model}: ${detail}` : detail);
          if (next) {
            this.#options.log?.(`browser: ${model ?? 'default'} failed (${detail}); escalating to ${next}`);
            continue;
          }
          return {
            status: 'error',
            detail: models.length > 1 ? `All browser models failed (${failures.join(' -> ')})` : detail,
          };
        }

        // Any claim of success must be backed by a real browser call; models can make one up.
        if (!acted) {
          failures.push(model ? `${model}: ${NO_BROWSER}` : NO_BROWSER);
          if (next) {
            this.#options.log?.(`browser: ${model ?? 'default'} did not use the browser; escalating to ${next}`);
            continue;
          }
          return {
            status: 'error',
            detail: models.length > 1 ? `All browser models failed (${failures.join(' -> ')})` : NO_BROWSER,
          };
        }
        return { json };
      } finally {
        if (!keepTabsOpen) {
          await this.#cleanupRunTabs(tabGroup, platform, beforeTabIds);
        }
      }
    }

    return { status: 'error', detail: 'No browser models configured' };
  }
}

async function createStagingDir(): Promise<string> {
  if (process.platform !== 'win32') {
    try {
      return await realpath(await mkdtemp(path.join('/tmp', 'slack-crosslister-')));
    } catch {
      // Fall back to os.tmpdir() if /tmp is unavailable.
    }
  }
  return await realpath(await mkdtemp(path.join(tmpdir(), 'slack-crosslister-')));
}

function usedBrowser(tools: readonly string[]): boolean {
  return tools.some((tool) => tool.startsWith('browse_'));
}

/** A run cut short by a timeout or shutdown, or failing after a browser step, may have changed the site. */
function mayHaveActed(error: unknown): boolean {
  if (error instanceof OpencodeTimeoutError || error instanceof OpencodeShutdownError) return true;
  return error instanceof OpencodeError && usedBrowser(error.completedTools);
}

function statusOf(json: JsonObject): string {
  return String(json['status']).trim().toLowerCase().replace(/[\s-]+/g, '_');
}

function detailOf(json: JsonObject): string | undefined {
  return (optionalString(json['error']) ?? optionalString(json['notes']))?.slice(0, 500);
}

function parsePublish(json: JsonObject, platform: Platform, mode: PublishMode): PublishResult {
  const url = platformUrl(platform, optionalString(json['url']));
  const platformItemId = itemIdFromUrl(platform, url) ?? normalizeItemId(platform, optionalString(json['platformItemId']));
  const detail = detailOf(json);
  const status = statusOf(json);
  // Record what really happened, even if it is not what was asked for.
  if (status === 'published') {
    const unexpected = mode === 'draft' ? `Asked for a draft, but ${PLATFORM_NAMES[platform]} shows it live.` : undefined;
    return { status, url, platformItemId, detail: unexpected ?? detail };
  }
  if (status === 'draft') return { status, url, platformItemId, detail };
  return { status: 'error', url, platformItemId, detail: `Unexpected status "${status}" from opencode` };
}

function parseSales(json: JsonObject, platform: Platform): SalesResult {
  if (statusOf(json) !== 'ok' || !Array.isArray(json['items'])) {
    return { status: 'error', items: [], detail: 'Unexpected sale-check reply from opencode' };
  }
  const items: SoldItem[] = [];
  for (const raw of json['items'] as unknown[]) {
    if (raw === null || typeof raw !== 'object') continue;
    const value = raw as JsonObject;
    const title = optionalString(value['title']);
    if (!title) continue;
    items.push({
      title,
      url: platformUrl(platform, optionalString(value['url'])),
      platformItemId: normalizeItemId(platform, optionalString(value['platformItemId'])),
      soldAt: optionalString(value['soldAt']),
    });
  }
  return { status: 'ok', items, detail: detailOf(json) };
}

function parseActiveListings(json: JsonObject, platform: Platform): ActiveListingsResult {
  if (statusOf(json) !== 'ok' || !Array.isArray(json['items'])) {
    return { status: 'error', items: [], detail: 'Unexpected active-listings reply from opencode' };
  }
  const items: ActiveListingItem[] = [];
  for (const raw of json['items'] as unknown[]) {
    if (raw === null || typeof raw !== 'object') continue;
    const value = raw as JsonObject;
    const title = optionalString(value['title']);
    if (!title) continue;
    const url = platformUrl(platform, optionalString(value['url']));
    const platformItemId = itemIdFromUrl(platform, url) ?? normalizeItemId(platform, optionalString(value['platformItemId']));
    const rawPrice = value['price'];
    const parsedPrice = typeof rawPrice === 'number' ? rawPrice : typeof rawPrice === 'string' ? parsePrice(rawPrice) : null;
    const price = parsedPrice !== null && Number.isFinite(parsedPrice) && parsedPrice > 0 ? parsedPrice : undefined;
    const rawSku = optionalString(value['sku'])?.trim();
    const sku = rawSku && !/^(-+|—|n\/a|none)$/i.test(rawSku) ? rawSku : undefined;
    items.push({
      title,
      ...(url ? { url } : {}),
      ...(platformItemId ? { platformItemId } : {}),
      ...(sku ? { sku } : {}),
      ...(price !== undefined ? { price } : {}),
    });
  }
  return { status: 'ok', items, detail: detailOf(json) };
}

function parseDelist(json: JsonObject): DelistResult {
  const status = statusOf(json);
  if (status === 'delisted' || status === 'already_gone' || status === 'sold') return { status, detail: detailOf(json) };
  return { status: 'error', detail: `Unexpected status "${status}" from opencode` };
}

function parseUpdate(json: JsonObject, platform: Platform): UpdateResult {
  const url = platformUrl(platform, optionalString(json['url']));
  const platformItemId = itemIdFromUrl(platform, url) ?? normalizeItemId(platform, optionalString(json['platformItemId']));
  const status = statusOf(json);
  if (status === 'updated' || status === 'already_gone' || status === 'sold') {
    return { status, url, platformItemId, detail: detailOf(json) };
  }
  return { status: 'error', url, platformItemId, detail: `Unexpected status "${status}" from opencode` };
}

/** Highest per-listing photo limit across supported marketplaces; each target uses what it allows. */
export { MAX_IMPORTED_PHOTOS };
const MAX_DESCRIPTION = 5000;

const IMPORT_STATUSES: Record<string, ImportResult['status']> = {
  published: 'published',
  active: 'published',
  live: 'published',
  listed: 'published',
  for_sale: 'published',
  draft: 'draft',
  sold: 'sold',
  already_gone: 'already_gone',
  gone: 'already_gone',
  ended: 'already_gone',
  deleted: 'already_gone',
  not_found: 'already_gone',
};

export function parseImport(json: JsonObject, platform: Platform, requestedUrl: string): ImportResult {
  const status = IMPORT_STATUSES[statusOf(json)];
  if (!status) return { status: 'error', detail: `Unexpected status "${statusOf(json)}" from opencode` };
  const detail = detailOf(json);
  const requestedId = itemIdFromUrl(platform, requestedUrl);
  const shownUrl = platformUrl(platform, optionalString(json['url']));
  const shownId = itemIdFromUrl(platform, shownUrl) ?? normalizeItemId(platform, optionalString(json['platformItemId']));
  if (requestedId && shownId && shownId !== requestedId) {
    return { status: 'error', detail: `The page showed a different item (${shownId}, not ${requestedId}), so nothing was imported.` };
  }
  const cleanShown = shownUrl ? listingLink(shownUrl)?.url : undefined;
  const url = cleanShown && itemIdFromUrl(platform, cleanShown) === requestedId ? cleanShown : platformUrl(platform, requestedUrl);
  const platformItemId = requestedId ?? shownId;
  if (status === 'sold' || status === 'already_gone' || status === 'needs_human' || status === 'error') {
    return { status, url, platformItemId, detail };
  }

  const problems: string[] = [];
  const title = cleanTitle(optionalString(json['title']) ?? '');
  if (!title) problems.push('no title');
  const price = parsePrice(json['price']);
  if (price === null) problems.push('no price');
  const conditionText = optionalString(json['conditionText']) ?? '';
  const condition =
    parseCondition(json['condition']) ??
    parseCondition(conditionText) ??
    (/\b(used|pre-?owned|good)\b/i.test(`${conditionText} ${String(json['condition'] ?? '')}`) ? 'Good' : null);
  if (!condition) problems.push(`unknown condition "${conditionText || String(json['condition'] ?? '')}"`);
  const photoUrls = importedPhotoUrls(json['photoUrls']);
  if (photoUrls.length === 0) problems.push('no usable photos (only supported marketplace image links are accepted)');
  if (problems.length > 0 || price === null || !condition) {
    return { status: 'error', url, platformItemId, detail: `Could not read the listing: ${problems.join('; ')}` };
  }
  const rawDescription = (optionalString(json['description']) ?? title).slice(0, MAX_DESCRIPTION);
  const rawFlaws = optionalString(json['flaws']);
  const validFlaws = rawFlaws && !/^(no|none|no flaws)$/i.test(rawFlaws) ? rawFlaws.slice(0, 1000) : '';
  const description =
    rawDescription && validFlaws && !rawDescription.toLowerCase().includes(validFlaws.toLowerCase())
      ? `${rawDescription}\n\n${validFlaws}`.slice(0, MAX_DESCRIPTION)
      : (rawDescription || validFlaws).slice(0, MAX_DESCRIPTION);
  const weight = parseWeight(json['weight']);
  const dimensions = parseDimensions(json['dimensions']);
  const parsedTier = parseShipping(json['shippingTier']);
  const draft: Draft = {
    title,
    description,
    price,
    condition,
    categoryHint: optionalString(json['categoryHint'])?.slice(0, 200) ?? 'Other',
    shippingTier: parsedTier ?? (weight ? shippingTierFromWeight(weight) : 'medium'),
  };
  if (weight) draft.weight = weight;
  if (dimensions) draft.dimensions = dimensions;
  const brand = optionalString(json['brand']);
  if (brand && !/^(unbranded|no brand|generic)$/i.test(brand)) draft.brand = brand.slice(0, 100);
  return { status, draft, url, platformItemId, photoUrls, detail };
}

/** Marketplace image links only, largest size, each once, in order. */
function importedPhotoUrls(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const urls: string[] = [];
  for (const raw of value) {
    const text = optionalString(raw);
    if (!text) continue;
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      continue;
    }
    upgradePlatformImageUrl(url);
    if (!isAllowedImageUrl(url) || urls.includes(url.href)) continue;
    urls.push(url.href);
    if (urls.length === MAX_IMPORTED_PHOTOS) break;
  }
  return urls;
}

const COMP_STATUSES: Record<string, 'found' | 'not_found'> = {
  found: 'found',
  ok: 'found',
  not_found: 'not_found',
  none: 'not_found',
  no_match: 'not_found',
  no_matches: 'not_found',
};

export function parseSoldComp(json: JsonObject, query?: string): CompLookupResult {
  const status = COMP_STATUSES[statusOf(json)];
  const detail = detailOf(json);
  const meta = { ...(query ? { query } : {}), ...(detail ? { detail } : {}) };
  if (!status) return { status: 'error', ...meta, detail: `Unexpected status "${statusOf(json)}" from opencode` };
  if (status === 'not_found') return { status: 'not_found', ...meta };

  const rawUrl = optionalString(json['url']);
  const link = rawUrl ? listingLink(rawUrl) : undefined;
  if (!link || link.platform !== 'ebay') {
    return { status: 'error', ...(query ? { query } : {}), detail: 'Comp link was not a valid eBay item URL' };
  }

  const problems: string[] = [];
  const title = cleanTitle(optionalString(json['title']) ?? '');
  if (!title) problems.push('no title');
  const price = parsePrice(json['price']);
  if (price === null) problems.push('no price');
  if (problems.length > 0 || price === null) {
    return { status: 'error', ...(query ? { query } : {}), detail: `Could not read the eBay comp: ${problems.join('; ')}` };
  }

  const comp: SoldComp = {
    platform: 'ebay',
    url: link.url,
    platformItemId: link.platformItemId,
    title,
    price,
  };
  const soldAt = optionalString(json['soldAt']);
  if (soldAt) comp.soldAt = soldAt.slice(0, 40);
  const conditionText = optionalString(json['conditionText']);
  if (conditionText) comp.conditionText = conditionText.slice(0, 100);
  const condition =
    parseCondition(json['condition']) ??
    parseCondition(conditionText) ??
    (/\b(used|pre-?owned|good)\b/i.test(`${conditionText ?? ''} ${String(json['condition'] ?? '')}`) ? 'Good' : null);
  if (condition) comp.condition = condition;
  const brand = optionalString(json['brand']);
  if (brand && !/^(unbranded|no brand|generic|does not apply|n\/a)$/i.test(brand)) comp.brand = brand.slice(0, 100);
  const categoryHint = optionalString(json['categoryHint']);
  if (categoryHint) comp.categoryHint = categoryHint.slice(0, 200);
  const shippingTier = parseShipping(json['shippingTier']);
  if (shippingTier) comp.shippingTier = shippingTier;
  const shippingNote = optionalString(json['shippingNote']);
  if (shippingNote) comp.shippingNote = shippingNote.slice(0, 120);
  const details = optionalString(json['details']);
  if (details) comp.details = details.slice(0, 600);

  return { status: 'found', comp, ...meta };
}
