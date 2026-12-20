import { chmod, copyFile, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { findJsonObjects, optionalString } from './json.ts';
import type { JsonObject } from './json.ts';
import { OpencodeError, OpencodeShutdownError, OpencodeTimeoutError } from './opencode.ts';
import type { OpencodeResult, OpencodeRunner } from './opencode.ts';
import { cleanTitle, parseCondition, parsePrice, parseShipping } from './draft.ts';
import { getPlatform, MAX_IMPORTED_PHOTOS, upgradePlatformImageUrl } from './platforms.ts';
import { delistPrompt, importPrompt, publishPrompt, salesPrompt, updatePrompt } from './prompts.ts';
import { isAllowedImageUrl } from './remote-images.ts';
import { PLATFORM_NAMES } from './types.ts';
import type {
  BrowserAgent,
  DelistResult,
  Draft,
  ImportResult,
  Listing,
  PhotoSync,
  Platform,
  PublishMode,
  PublishResult,
  SalesResult,
  SoldItem,
  UpdateResult,
} from './types.ts';
import { itemIdFromUrl, listingLink, normalizeItemId, platformUrl } from './urls.ts';

export const BROWSER_AGENT = 'crosslister-browser';
const HALF_DONE = 'It may be half done, so check the site before retrying.';
const NO_BROWSER =
  'opencode never used the browser. Check that OpenCode Browse is installed and connected (`browse status`).';

type Failure = { status: 'needs_human' | 'error'; detail: string };

export class OpencodeBrowser implements BrowserAgent {
  readonly #runner: OpencodeRunner;
  readonly #options: { model?: string; timeoutMs: number };

  constructor(runner: OpencodeRunner, options: { model?: string; timeoutMs: number }) {
    this.#runner = runner;
    this.#options = options;
  }

  async publish(listing: Listing, platform: Platform, mode: PublishMode): Promise<PublishResult> {
    const allowedPhotos = listing.photos.slice(0, getPlatform(platform).maxPhotos);
    return this.#withStagedPhotos(allowedPhotos, async (photos) => {
      const prompt = publishPrompt(listing, platform, mode, photos);
      const reply = await this.#ask(prompt, `crosslister: publish ${platform}`, true);
      if ('status' in reply) return reply;
      return parsePublish(reply.json, platform, mode);
    });
  }

  async update(listing: Listing, platform: Platform, photos: string[], sync: PhotoSync = 'append'): Promise<UpdateResult> {
    const allowedPhotos = sync === 'replace' ? photos.slice(0, getPlatform(platform).maxPhotos) : photos;
    return this.#withStagedPhotos(allowedPhotos, async (staged) => {
      const prompt = updatePrompt(listing, platform, staged, sync);
      const reply = await this.#ask(prompt, `crosslister: update ${platform}`, true);
      if ('status' in reply) return reply;
      return parseUpdate(reply.json, platform);
    });
  }

  async #withStagedPhotos<T>(sourcePhotos: string[], work: (staged: string[]) => Promise<T>): Promise<T> {
    if (sourcePhotos.length === 0) return work([]);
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
      return await work(photos);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  async checkSales(platform: Platform): Promise<SalesResult> {
    const reply = await this.#ask(salesPrompt(platform), `crosslister: check ${platform} sales`, false);
    if ('status' in reply) return { ...reply, items: [] };
    return parseSales(reply.json, platform);
  }

  async delist(listing: Listing, platform: Platform): Promise<DelistResult> {
    const reply = await this.#ask(delistPrompt(listing, platform), `crosslister: delist ${platform}`, true);
    return 'status' in reply ? reply : parseDelist(reply.json);
  }

  async importListing(url: string, platform: Platform): Promise<ImportResult> {
    const reply = await this.#ask(importPrompt(url, platform), `crosslister: import ${platform}`, false);
    return 'status' in reply ? reply : parseImport(reply.json, platform, url);
  }

  async #ask(prompt: string, title: string, changesSomething: boolean): Promise<Failure | { json: JsonObject }> {
    let result: OpencodeResult;
    try {
      result = await this.#runner.run({
        prompt,
        title,
        agent: BROWSER_AGENT,
        model: this.#options.model,
        timeoutMs: this.#options.timeoutMs,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      // Failing before the browser did anything is safe to retry automatically; failing after may not be.
      return changesSomething && mayHaveActed(error)
        ? { status: 'needs_human', detail: `${detail}. ${HALF_DONE}` }
        : { status: 'error', detail };
    }
    const json = findJsonObjects(result.text).findLast((value) => typeof value['status'] === 'string');
    if (!json) {
      if (/NEEDS_HUMAN/i.test(result.text)) return { status: 'needs_human', detail: result.text.slice(0, 300) };
      const detail = `Unreadable reply from opencode: ${result.text.slice(0, 200)}`;
      return changesSomething && usedBrowser(result.completedTools)
        ? { status: 'needs_human', detail: `${detail}. ${HALF_DONE}` }
        : { status: 'error', detail };
    }
    const status = statusOf(json);
    if (status === 'needs_human' || status === 'error') return { status, detail: detailOf(json) ?? 'No reason given' };
    // Any claim of success must be backed by a real browser call; models can make one up.
    if (!usedBrowser(result.completedTools)) return { status: 'error', detail: NO_BROWSER };
    return { json };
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
  const draft: Draft = {
    title,
    description: (optionalString(json['description']) ?? title).slice(0, MAX_DESCRIPTION),
    price,
    condition,
    categoryHint: optionalString(json['categoryHint'])?.slice(0, 200) ?? 'Other',
    shippingTier: parseShipping(json['shippingTier']) ?? 'medium',
  };
  const brand = optionalString(json['brand']);
  const flaws = optionalString(json['flaws']);
  if (brand && !/^(unbranded|no brand|generic)$/i.test(brand)) draft.brand = brand.slice(0, 100);
  if (flaws && !/^(no|none|no flaws)$/i.test(flaws)) draft.flaws = flaws.slice(0, 1000);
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
