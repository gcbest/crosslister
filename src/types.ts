export type Platform = 'ebay' | 'mercari';
export type PublishMode = 'draft' | 'live';
export type Condition = 'New' | 'Like New' | 'Good' | 'Fair' | 'Poor';
export type ShippingTier = 'small' | 'medium' | 'heavy';

export const PLATFORMS: readonly Platform[] = ['ebay', 'mercari'];
export const CONDITIONS: readonly Condition[] = ['New', 'Like New', 'Good', 'Fair', 'Poor'];
export const SHIPPING_TIERS: readonly ShippingTier[] = ['small', 'medium', 'heavy'];
export const PLATFORM_NAMES: Record<Platform, string> = { ebay: 'eBay', mercari: 'Mercari' };

export function otherPlatform(platform: Platform): Platform {
  return platform === 'ebay' ? 'mercari' : 'ebay';
}

export interface Draft {
  title: string;
  description: string;
  price: number;
  /** Prices that differ from `price` on one site. */
  platformPrices?: Partial<Record<Platform, number>>;
  condition: Condition;
  brand?: string;
  categoryHint: string;
  shippingTier: ShippingTier;
  flaws?: string;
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

export interface SlackFileRef {
  name: string;
  url: string;
}

export interface Listing {
  id: string;
  channel: string;
  /** Root message of the listing's Slack thread; also the dedupe key for intake. */
  threadTs: string;
  userId: string;
  note: string;
  files: SlackFileRef[];
  photos: string[];
  draft: Draft | null;
  status: ListingStatus;
  mode: PublishMode;
  cancelRequested?: boolean;
  platforms: Record<Platform, PlatformState>;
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
}

export interface SalesResult {
  status: 'ok' | 'needs_human' | 'error';
  items: SoldItem[];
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

/** Everything the app asks of a browser. Swap the implementation to leave OpenCode Browse. */
export interface BrowserAgent {
  publish(listing: Listing, platform: Platform, mode: PublishMode): Promise<PublishResult>;
  /** `photos` is only the new ones for `append` (the default), and the full ordered list for `replace`. */
  update(listing: Listing, platform: Platform, photos: string[], sync?: PhotoSync): Promise<UpdateResult>;
  checkSales(platform: Platform): Promise<SalesResult>;
  delist(listing: Listing, platform: Platform): Promise<DelistResult>;
}

/** Everything the app asks of a vision/text model. */
export interface DraftWriter {
  create(photos: string[], note: string): Promise<Draft>;
  revise(draft: Draft, instruction: string, photos?: string[]): Promise<Draft>;
}

/** Posts to the configured channel, or in a thread of it. */
export type Poster = (text: string, threadTs?: string) => Promise<void>;
export type Logger = (message: string) => void;
