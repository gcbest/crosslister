import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { App } from '../src/app.ts';
import type { AppOptions } from '../src/app.ts';
import type { AlertNotification } from '../src/notifications.ts';
import type { UploadedPhoto } from '../src/photos.ts';
import { JobQueue } from '../src/queue.ts';
import type { DownloadedImage } from '../src/remote-images.ts';
import { ListingStore } from '../src/store.ts';
import type {
  ActiveListingsResult,
  BrowserAgent,
  CompLookupResult,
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
  SellerSessionResult,
  SoldComp,
  UpdateResult,
} from '../src/types.ts';
import { itemIdFromUrl } from '../src/urls.ts';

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

export const SOLD_COMP: SoldComp = {
  platform: 'ebay',
  url: 'https://www.ebay.com/itm/999999999999',
  platformItemId: '999999999999',
  title: 'Patagonia Better Sweater 1/4 Zip Fleece Jacket Mens Navy L',
  price: 48,
  soldAt: '2026-12-18',
  condition: 'Good',
  conditionText: 'Pre-owned',
  brand: 'Patagonia',
  categoryHint: "Clothing, Shoes & Accessories > Men > Men's Clothing > Coats, Jackets & Vests",
  shippingTier: 'medium',
  shippingNote: '$8.95 USPS Ground Advantage',
  details: 'Size L, 100% polyester sweater-knit fleece, navy blue',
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
    note: '',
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

export class FakePosts {
  items: { text: string; listingId?: string }[] = [];
  failPosts = false;

  async post(text: string, listingId?: string): Promise<void> {
    if (this.failPosts) throw new Error('post failed');
    this.items.push({ text, ...(listingId ? { listingId } : {}) });
  }

  said(pattern: RegExp): number {
    return this.items.filter((entry) => pattern.test(entry.text)).length;
  }
}

export class FakeDrafts implements DraftWriter {
  created: { photos: string[]; note: string; comp?: SoldComp; candidates?: readonly SoldComp[]; platforms?: readonly Platform[] }[] = [];
  revised: string[] = [];
  revisedPhotos: string[][] = [];
  onCreate: (comp?: SoldComp, platforms?: readonly Platform[]) => Promise<Draft> = async () => ({ ...DRAFT });
  onCreateFromCandidates?: (
    candidates: readonly SoldComp[],
    platforms?: readonly Platform[],
  ) => Promise<{ draft: Draft; comp?: SoldComp }>;
  onRevise: (draft: Draft, instruction: string, photos?: string[]) => Promise<Draft> = async (draft) => ({ ...draft, title: 'Revised by AI' });

  create(photos: string[], note: string, comp?: SoldComp, platforms?: readonly Platform[]): Promise<Draft> {
    this.created.push({ photos, note, ...(comp ? { comp } : {}), ...(platforms ? { platforms } : {}) });
    return this.onCreate(comp, platforms);
  }
  async createFromCandidates(
    photos: string[],
    note: string,
    candidates: readonly SoldComp[],
    platforms?: readonly Platform[],
  ): Promise<{ draft: Draft; comp?: SoldComp }> {
    this.created.push({ photos, note, candidates, ...(platforms ? { platforms } : {}) });
    if (this.onCreateFromCandidates) return this.onCreateFromCandidates(candidates, platforms);
    const chosen = candidates[0];
    return { draft: await this.onCreate(chosen, platforms), ...(chosen ? { comp: chosen } : {}) };
  }
  revise(draft: Draft, instruction: string, photos: string[] = []): Promise<Draft> {
    this.revised.push(instruction);
    this.revisedPhotos.push(photos);
    return this.onRevise(draft, instruction, photos);
  }
}

export class FakeBrowser implements BrowserAgent {
  calls: string[] = [];
  compQueries: { item: Draft; note: string }[] = [];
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
  onActiveListings: (on: Platform) => ActiveListingsResult | Promise<ActiveListingsResult> = () => ({ status: 'ok', items: [] });
  onCheckSellerSession?: (on: Platform) => SellerSessionResult | Promise<SellerSessionResult>;
  onDelist: (listing: Listing, on: Platform) => DelistResult | Promise<DelistResult> = () => ({ status: 'delisted' });
  /** By default the listing is live, with the details of DRAFT and two photos. */
  onImport: (url: string, on: Platform) => ImportResult | Promise<ImportResult> = (url, on) => importedListing(url, on);
  /** By default returns not_found unless a test configures a comp. */
  onFindSoldComp: (item: Draft, note: string) => CompLookupResult | Promise<CompLookupResult> = () => ({ status: 'not_found' });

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
  listActiveListings(on: Platform): Promise<ActiveListingsResult> {
    return this.#record(`active ${on}`, () => this.onActiveListings(on));
  }
  checkSellerSession(on: Platform): Promise<SellerSessionResult> {
    const handler = this.onCheckSellerSession;
    if (!handler) return Promise.resolve({ status: 'error', detail: 'no session checker configured' });
    return this.#record(`session ${on}`, () => handler(on));
  }
  delist(listing: Listing, on: Platform): Promise<DelistResult> {
    return this.#record(`delist ${on} ${listing.id}`, () => this.onDelist(listing, on));
  }
  importListing(url: string, on: Platform): Promise<ImportResult> {
    return this.#record(`import ${on} ${url}`, () => this.onImport(url, on));
  }
  findSoldComp(item: Draft, note = ''): Promise<CompLookupResult> {
    this.compQueries.push({ item, note });
    return this.#record('comp ebay', () => this.onFindSoldComp(item, note));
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
  posts: FakePosts;
  notifications: AlertNotification[];
  drafts: FakeDrafts;
  browser: FakeBrowser;
  images: FakeImages;
  store: ListingStore;
  dataDir: string;
  /** Runs a command against a listing and waits for all background work to finish. */
  command(text: string, listingId?: string): Promise<void>;
  /** Adds photos (with optional command text) to a listing and waits for background work. */
  addPhotos(photos: UploadedPhoto[], text?: string, listingId?: string): Promise<void>;
  /** Triggers Check Sales and waits for completion. */
  checkSales(): Promise<void>;
  listing(id?: string): Listing;
}

export async function harness(t: TestContext, options: Partial<AppOptions> = {}, listings: Listing[] = []): Promise<Harness> {
  const dataDir = tempDir(t);
  const store = new ListingStore(path.join(dataDir, 'listings.json'));
  for (const listing of listings) await store.insert(listing);
  const posts = new FakePosts();
  const notifications: AlertNotification[] = [];
  const drafts = new FakeDrafts();
  const browser = new FakeBrowser();
  const images = new FakeImages();
  const app = new App(
    { publishMode: 'draft', saleCheckIntervalMinutes: 0, dryRun: false, dataDir, ...options },
    {
      post: (text, listingId) => posts.post(text, listingId),
      store,
      queue: new JobQueue(),
      drafts,
      browser,
      log: () => {},
      images: (url) => images.download(url),
      notify: async (alert) => {
        notifications.push(alert);
      },
    },
  );
  t.after(() => app.stop());
  const defaultId = (id?: string) => id ?? store.all()[0]?.id ?? 'one';
  return {
    app,
    posts,
    notifications,
    drafts,
    browser,
    images,
    store,
    dataDir,
    async command(text, listingId) {
      await app.runListingCommand(defaultId(listingId), text);
      await app.idle();
    },
    async addPhotos(photos, text = '', listingId) {
      await app.addListingPhotos(defaultId(listingId), photos, text);
      await app.idle();
    },
    async checkSales() {
      app.checkSalesNow();
      await app.idle();
    },
    listing(id) {
      const found = id ? store.get(id) : store.all()[0];
      if (!found) throw new Error('no listing');
      return found;
    },
  };
}

export function photoUpload(name: string, contentType = 'image/jpeg'): UploadedPhoto {
  return { name, data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), contentType };
}
