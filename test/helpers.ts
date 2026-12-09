import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { App } from '../src/app.ts';
import type { AppOptions } from '../src/app.ts';
import { JobQueue } from '../src/queue.ts';
import type { DownloadedImage } from '../src/slack-api.ts';
import { itemIdFromUrl } from '../src/urls.ts';
import { ListingStore } from '../src/store.ts';
import type {
  BrowserAgent,
  DelistResult,
  Draft,
  DraftWriter,
  ImportResult,
  Listing,
  PhotoSync,
  Platform,
  PlatformState,
  PublishMode,
  PublishResult,
  SalesResult,
  UpdateResult,
} from '../src/types.ts';

export const CHANNEL = 'C0123456789';
export const USER = 'U_SELLER';
export const BOT = 'U_BOT';

export const DRAFT: Draft = {
  title: 'Patagonia Better Sweater Fleece Jacket Mens Navy',
  description: 'Warm navy fleece jacket.',
  price: 45,
  condition: 'Good',
  brand: 'Patagonia',
  categoryHint: 'Men > Coats & Jackets',
  shippingTier: 'medium',
  flaws: 'Slight scuff on back',
};

export function tempDir(t: TestContext): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'crosslister-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

export function platform(status: PlatformState['status'], extra: Partial<PlatformState> = {}): PlatformState {
  return { status, attempts: status === 'pending' ? 0 : 1, updatedAt: '2026-11-01T00:00:00.000Z', ...extra };
}

export function makeListing(extra: Partial<Listing> = {}): Listing {
  return {
    id: 'one',
    channel: CHANNEL,
    threadTs: '100.1',
    userId: USER,
    note: '',
    files: [],
    photos: [],
    draft: { ...DRAFT },
    status: 'listed',
    mode: 'live',
    platforms: {
      ebay: platform('published', { url: 'https://www.ebay.com/itm/111111111111', platformItemId: '111111111111' }),
      mercari: platform('published', { url: 'https://www.mercari.com/us/item/m22222222222/', platformItemId: 'm22222222222' }),
    },
    delistedFrom: [],
    saleKeys: [],
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    ...extra,
  };
}

export class FakeSlack {
  posts: { text: string; threadTs?: string }[] = [];
  downloads: string[] = [];
  failDownloads = new Set<string>();
  failPosts = false;
  /** Top-level messages in the channel, and replies by thread. */
  history: Record<string, unknown>[] = [];
  replies: Record<string, Record<string, unknown>[]> = {};
  fetches: string[] = [];
  onFetch: () => void | Promise<void> = () => {};

  async conversationsHistory(_channel: string, oldest?: string, limit?: number): Promise<Record<string, unknown>[]> {
    this.fetches.push(`history ${oldest ?? '-'} ${limit ?? '-'}`);
    await this.onFetch();
    return limit === undefined ? [...this.history] : this.history.slice(-limit);
  }
  async conversationsReplies(_channel: string, threadTs: string, oldest?: string): Promise<Record<string, unknown>[]> {
    this.fetches.push(`replies ${threadTs} ${oldest ?? '-'}`);
    await this.onFetch();
    return [...(this.replies[threadTs] ?? [])];
  }
  async postMessage(_channel: string, text: string, threadTs?: string): Promise<void> {
    if (this.failPosts) throw new Error('slack down');
    this.posts.push({ text, threadTs });
  }
  async downloadImage(url: string): Promise<DownloadedImage> {
    this.downloads.push(url);
    if (this.failDownloads.has(url)) throw new Error('download failed');
    return { data: Buffer.from('img'), contentType: 'image/jpeg' };
  }
  said(pattern: RegExp): number {
    return this.posts.filter((post) => pattern.test(post.text)).length;
  }
}

export class FakeDrafts implements DraftWriter {
  created: { photos: string[]; note: string }[] = [];
  revised: string[] = [];
  revisedPhotos: string[][] = [];
  onCreate: () => Promise<Draft> = async () => ({ ...DRAFT });
  onRevise: (draft: Draft, instruction: string, photos?: string[]) => Promise<Draft> = async (draft) => ({ ...draft, title: 'Revised by AI' });

  create(photos: string[], note: string): Promise<Draft> {
    this.created.push({ photos, note });
    return this.onCreate();
  }
  revise(draft: Draft, instruction: string, photos: string[] = []): Promise<Draft> {
    this.revised.push(instruction);
    this.revisedPhotos.push(photos);
    return this.onRevise(draft, instruction, photos);
  }
}

export class FakeBrowser implements BrowserAgent {
  calls: string[] = [];
  updatedPhotos: { platform: Platform; photos: string[]; sync: PhotoSync | undefined }[] = [];
  concurrent = 0;
  maxConcurrent = 0;
  onPublish: (listing: Listing, on: Platform, mode: PublishMode) => PublishResult | Promise<PublishResult> = (_l, on, mode) => ({
    status: mode === 'live' ? 'published' : 'draft',
    url:
      on === 'ebay'
        ? 'https://www.ebay.com/itm/111111111111'
        : on === 'mercari'
          ? 'https://www.mercari.com/us/item/m22222222222/'
          : 'https://www.etsy.com/listing/7777777777/patagonia-jacket',
  });
  onUpdate: (listing: Listing, on: Platform, newPhotos: string[]) => UpdateResult | Promise<UpdateResult> = () => ({ status: 'updated' });
  onSales: (on: Platform) => SalesResult | Promise<SalesResult> = () => ({ status: 'ok', items: [] });
  onDelist: (listing: Listing, on: Platform) => DelistResult | Promise<DelistResult> = () => ({ status: 'delisted' });
  /** By default the listing is live, with the details of DRAFT and two photos. */
  onImport: (url: string, on: Platform) => ImportResult | Promise<ImportResult> = (url, on) => importedListing(url, on);

  publish(listing: Listing, on: Platform, mode: PublishMode): Promise<PublishResult> {
    return this.#record(`publish ${on} ${mode}`, () => this.onPublish(listing, on, mode));
  }
  update(listing: Listing, on: Platform, newPhotos: string[], sync?: PhotoSync): Promise<UpdateResult> {
    this.updatedPhotos.push({ platform: on, photos: newPhotos, sync });
    return this.#record(`update ${on} ${listing.id}`, () => this.onUpdate(listing, on, newPhotos));
  }
  checkSales(on: Platform): Promise<SalesResult> {
    return this.#record(`sales ${on}`, () => this.onSales(on));
  }
  delist(listing: Listing, on: Platform): Promise<DelistResult> {
    return this.#record(`delist ${on} ${listing.id}`, () => this.onDelist(listing, on));
  }
  importListing(url: string, on: Platform): Promise<ImportResult> {
    return this.#record(`import ${on} ${url}`, () => this.onImport(url, on));
  }
  async #record<T>(call: string, work: () => T | Promise<T>): Promise<T> {
    this.calls.push(call);
    this.concurrent += 1;
    this.maxConcurrent = Math.max(this.maxConcurrent, this.concurrent);
    try {
      await new Promise((resolve) => setImmediate(resolve));
      return await work();
    } finally {
      this.concurrent -= 1;
    }
  }
}

export const EBAY_LINK = 'https://www.ebay.com/itm/333333333333';
export const MERCARI_LINK = 'https://www.mercari.com/us/item/m44444444444/';
export const ETSY_LINK = 'https://www.etsy.com/listing/5555555555/patagonia-fleece-jacket';

/** What the browser reads off a live listing. */
export function importedListing(url: string, on: Platform, extra: Partial<ImportResult> = {}): ImportResult {
  const { flaws, ...draft } = DRAFT;
  const host =
    on === 'ebay'
      ? 'https://i.ebayimg.com/images/g/abc'
      : on === 'mercari'
        ? 'https://u-mercari-images.mercdn.net/photos'
        : 'https://i.etsystatic.com/12345678/r/il/abc';
  return {
    status: 'published',
    draft: { ...draft, flaws },
    url,
    platformItemId: itemIdFromUrl(on, url),
    photoUrls: [`${host}/1.jpg`, `${host}/2.jpg`],
    ...extra,
  };
}

/** Remote photo downloads for imported listings; never touches the network. */
export class FakeImages {
  downloads: string[] = [];
  fail = new Set<string>();
  async download(url: string): Promise<DownloadedImage> {
    this.downloads.push(url);
    if (this.fail.has(url)) throw new Error('download failed');
    return { data: Buffer.from([0xff, 0xd8, 0xff, 0xe0]), contentType: 'image/jpeg' };
  }
}

export interface Harness {
  app: App;
  slack: FakeSlack;
  drafts: FakeDrafts;
  browser: FakeBrowser;
  images: FakeImages;
  store: ListingStore;
  dataDir: string;
  /** Sends a thread reply (optionally with files) and waits for everything it causes. */
  reply(text: string, threadTs?: string, files?: Record<string, unknown>[]): Promise<void>;
  send(event: Record<string, unknown>, eventId?: string): void;
  channel(text: string): Promise<void>;
  listing(id?: string): Listing;
}

let counter = 0;

export async function harness(t: TestContext, options: Partial<AppOptions> = {}, listings: Listing[] = []): Promise<Harness> {
  const dataDir = tempDir(t);
  const store = new ListingStore(path.join(dataDir, 'listings.json'));
  for (const listing of listings) await store.insert(listing);
  const slack = new FakeSlack();
  const drafts = new FakeDrafts();
  const browser = new FakeBrowser();
  const images = new FakeImages();
  const app = new App(
    { channelId: CHANNEL, botUserId: BOT, allowedUserIds: [], publishMode: 'draft', saleCheckIntervalMinutes: 0, dryRun: false, dataDir, ...options },
    { slack, store, queue: new JobQueue(), drafts, browser, log: () => {}, images: (url) => images.download(url) },
  );
  t.after(() => app.stop());
  const send = (event: Record<string, unknown>, eventId?: string) => {
    counter += 1;
    app.handleEvent({ event_id: eventId ?? `Ev${counter}`, event: { type: 'message', channel: CHANNEL, user: USER, ts: `9000.${counter}`, ...event } });
  };
  return {
    app, slack, drafts, browser, images, store, dataDir, send,
    async reply(text, threadTs = '100.1', files) {
      send({ text, thread_ts: threadTs, ...(files ? { subtype: 'file_share', files } : {}) });
      await app.idle();
    },
    async channel(text) {
      send({ text });
      await app.idle();
    },
    listing(id) {
      const found = id ? store.get(id) : store.all()[0];
      if (!found) throw new Error('no listing');
      return found;
    },
  };
}

export function photo(name: string): Record<string, unknown> {
  return { name, mimetype: 'image/jpeg', url_private_download: `https://files.slack.com/${name}` };
}
