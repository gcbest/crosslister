import {
  ALL_PLATFORMS,
  DEFAULT_PLATFORMS,
  listingPlatforms,
  managedPlatforms,
  otherPlatforms,
  PLATFORM_NAMES,
} from './platforms.ts';
import type { Platform } from './platforms.ts';

export { ALL_PLATFORMS, DEFAULT_PLATFORMS, listingPlatforms, managedPlatforms, otherPlatforms, PLATFORM_NAMES };
export type { Platform };
export type PublishMode = 'draft' | 'live';
export type Condition = 'New' | 'Like New' | 'Good' | 'Fair' | 'Poor';
export type ShippingTier = 'small' | 'medium' | 'heavy';

/** All registered platforms. Use `listingPlatforms(listing)` or configured `platforms` for per-listing/per-install sets. */
export const PLATFORMS: readonly Platform[] = ALL_PLATFORMS;
export const CONDITIONS: readonly Condition[] = ['New', 'Like New', 'Good', 'Fair', 'Poor'];
export const SHIPPING_TIERS: readonly ShippingTier[] = ['small', 'medium', 'heavy'];

/** Package shipping weight in US imperial units (non-negative integer lbs, 0 <= oz < 16, total > 0). */
export interface PackageWeight {
  lbs: number;
  oz: number;
}

/** Package shipping dimensions in inches (all > 0). */
export interface PackageDimensions {
  length: number;
  width: number;
  height: number;
}

export interface Draft {
  title: string;
  description: string;
  price: number;
  /** Prices that differ from `price` on one site. */
  platformPrices?: Partial<Record<Platform, number>>;
  /** Available quantity (eBay only; omitted or 1 means single item). */
  quantity?: number;
  condition: Condition;
  brand?: string;
  categoryHint: string;
  shippingTier: ShippingTier;
  weight?: PackageWeight;
  dimensions?: PackageDimensions;
  flaws?: string;
}

/** A recently sold comparable item found on eBay to guide drafting. */
export interface SoldComp {
  platform: 'ebay';
  /** Canonical https eBay listing URL used as the comparable item. */
  url: string;
  platformItemId?: string;
  title: string;
  price: number;
  soldAt?: string;
  condition?: Condition;
  conditionText?: string;
  brand?: string;
  categoryHint?: string;
  shippingTier?: ShippingTier;
  shippingNote?: string;
  /** Short factual details or item specifics read from the comp page. */
  details?: string;
}

/** Result of searching eBay for the closest matching recently sold comparable item. */
export interface CompLookupResult {
  status: 'found' | 'not_found' | 'needs_human' | 'error';
  comp?: SoldComp;
  /** Top verified recently sold eBay candidates (closest first) for vision-model confirmation. */
  candidates?: SoldComp[];
  query?: string;
  detail?: string;
}

/** What the item costs on this site. */
export function priceForPlatform(draft: Draft, platform: Platform): number {
  return draft.platformPrices?.[platform] ?? draft.price;
}

export type PlatformStatus =
  | 'pending'
  | 'queued'
  | 'publishing'
  | 'draft'
  | 'published'
  | 'needs_human'
  | 'error'
  | 'sold'
  | 'delisted';

/** A delist that is owed but not done yet. Cleared once the platform is delisted or sold. */
export interface DelistState {
  status: 'pending' | 'needs_human' | 'error';
  attempts: number;
  detail?: string;
  /** Asked for by the user, so AUTO_DELIST_DRY_RUN does not hold it back. */
  manual?: boolean;
}

/** `append` adds photos to what the site has; `replace` makes the site match the full ordered list. */
export type PhotoSync = 'append' | 'replace';

/** An update to an existing listing on this site that is queued, running, or needs retry. */
export interface UpdateState {
  status: 'queued' | 'updating' | 'needs_human' | 'error';
  attempts: number;
  detail?: string;
}

export interface PlatformState {
  status: PlatformStatus;
  attempts: number;
  url?: string;
  platformItemId?: string;
  detail?: string;
  /** True when the last attempt stopped at a login/verification gate before touching the listing form. */
  preFormGate?: boolean;
  publishedAt?: string;
  delistedAt?: string;
  uploadedPhotoCount?: number;
  /** Photos were reordered or removed since this site last got them, so it needs the full list again. */
  photosDirty?: boolean;
  delist?: DelistState;
  update?: UpdateState;
  updatedAt: string;
}

export type ListingStatus =
  | 'drafting'
  | 'review'
  | 'publishing'
  | 'listed'
  | 'sold'
  | 'delisted'
  | 'cancelled'
  | 'error';

/** Where an item imported from an existing listing link came from, and how the import went. */
export interface ImportState {
  platform: Platform;
  /** The listing link as posted, cleaned of tracking parameters. */
  url: string;
  platformItemId?: string;
  status: 'queued' | 'importing' | 'done' | 'needs_human' | 'error' | 'sold' | 'already_gone';
  attempts: number;
  detail?: string;
  /** Show the imported draft and wait for "go" instead of cross-listing at once. */
  review?: boolean;
}

/** Private record of where the physical item is stored, so it is easy to find after selling. */
export interface StorageLocation {
  /** Freeform description of where the item is stored (e.g., "Garage shelf B, clear bin #3"). */
  description?: string;
  /** Local photo file path showing where the item is stored (never uploaded to marketplaces). */
  photo?: string;
  updatedAt: string;
}

export interface Listing {
  id: string;
  note: string;
  photos: string[];
  /** Local video file paths attached to this listing (auto-pruned after the listing has been live). */
  videos?: string[];
  draft: Draft | null;
  /** Recently sold eBay comparable item used when generating the draft, if one was found. */
  comp?: SoldComp;
  /** Private storage location (description and/or photo) for finding the item after it sells. */
  storage?: StorageLocation;
  status: ListingStatus;
  mode: PublishMode;
  /** User-supplied weight preserved across drafting/importing until applied to `draft`. */
  initialWeight?: PackageWeight;
  /** User-supplied package dimensions preserved across drafting/importing until applied to `draft`. */
  initialDimensions?: PackageDimensions;
  /** User-supplied eBay quantity (> 1) preserved across drafting/importing until applied to `draft`. */
  initialQuantity?: number;
  cancelRequested?: boolean;
  /** Set when the listing was started from a link to an existing listing rather than photos. */
  importFrom?: ImportState;
  /** ID of the existing listing used as a template to create this listing, if any. */
  templateFrom?: string;
  /** Per-platform state for the marketplaces this listing tracks. Missing keys simply mean not tracked on that site. */
  platforms: Partial<Record<Platform, PlatformState>>;
  soldOn?: Platform;
  soldAt?: string;
  delistedFrom: Platform[];
  /** Keys of marketplace sales already attributed to this listing. */
  saleKeys: string[];
  createdAt: string;
  updatedAt: string;
}

export interface SoldItem {
  title: string;
  url?: string;
  platformItemId?: string;
  soldAt?: string;
}

export interface PublishResult {
  status: 'published' | 'draft' | 'needs_human' | 'error';
  url?: string;
  platformItemId?: string;
  detail?: string;
  /** True when the attempt stopped at a login/verification gate before touching the listing form. */
  preFormGate?: boolean;
}

export interface SellerSessionResult {
  status: 'signed_in' | 'needs_human' | 'error';
  detail?: string;
}

export interface SalesResult {
  status: 'ok' | 'needs_human' | 'error';
  items: SoldItem[];
  detail?: string;
}

export interface ActiveListingItem {
  title: string;
  url?: string;
  platformItemId?: string;
  sku?: string;
  price?: number;
  quantity?: number;
}

export interface ActiveListingsResult {
  status: 'ok' | 'needs_human' | 'error';
  items: ActiveListingItem[];
  detail?: string;
}

export interface DelistResult {
  status: 'delisted' | 'already_gone' | 'sold' | 'needs_human' | 'error';
  detail?: string;
}

export interface UpdateResult {
  status: 'updated' | 'already_gone' | 'sold' | 'needs_human' | 'error';
  url?: string;
  platformItemId?: string;
  detail?: string;
}

/** A listing read off a marketplace page, already checked and normalized. */
export interface ImportResult {
  /** `published` and `draft` describe the source listing; `sold` and `already_gone` mean nothing to cross-list. */
  status: 'published' | 'draft' | 'sold' | 'already_gone' | 'needs_human' | 'error';
  draft?: Draft;
  url?: string;
  platformItemId?: string;
  /** Full-size gallery photos, in order, https only. */
  photoUrls?: string[];
  detail?: string;
}

/** Everything the app asks of a browser. Swap the implementation to leave OpenCode Browse. */
export interface BrowserAgent {
  publish(listing: Listing, platform: Platform, mode: PublishMode): Promise<PublishResult>;
  /** `photos` is only the new ones for `append` (the default), and the full ordered list for `replace`. */
  update(listing: Listing, platform: Platform, photos: string[], sync?: PhotoSync): Promise<UpdateResult>;
  checkSales(platform: Platform): Promise<SalesResult>;
  /** Lists currently active/for-sale listings on a marketplace. Read-only. */
  listActiveListings(platform: Platform): Promise<ActiveListingsResult>;
  /** Checks whether the browser is signed in to a marketplace's seller flow (read-only). */
  checkSellerSession?(platform: Platform): Promise<SellerSessionResult>;
  delist(listing: Listing, platform: Platform): Promise<DelistResult>;
  /** Reads one existing listing. Read-only: changes nothing on the site. */
  importListing(url: string, platform: Platform): Promise<ImportResult>;
  /** Searches eBay recently sold listings for the closest matching comparable item. Read-only. */
  findSoldComp(item: Draft, note?: string): Promise<CompLookupResult>;
}

/** Everything the app asks of a vision/text model. */
export interface DraftWriter {
  create(photos: string[], note: string, comp?: SoldComp, platforms?: readonly Platform[]): Promise<Draft>;
  /** Picks the closest matching eBay sold comp from verified candidates and drafts the item in one pass. */
  createFromCandidates?(
    photos: string[],
    note: string,
    candidates: readonly SoldComp[],
    platforms?: readonly Platform[],
  ): Promise<{ draft: Draft; comp?: SoldComp }>;
  revise(draft: Draft, instruction: string, photos?: string[]): Promise<Draft>;
}

/** Records a global or per-listing status message in the activity log. */
export type Poster = (text: string, listingId?: string) => Promise<void>;
export type Logger = (message: string) => void;
