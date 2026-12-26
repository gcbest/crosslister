import { formatPrice } from '../messages.ts';
import { PLATFORM_NAMES } from '../platforms.ts';
import { formatDimensions, formatWeight } from '../shipping.ts';
import type { PlatformStatus } from '../types.ts';
import type { WebListing } from './server.ts';

const STAGE_LABELS: Record<string, string> = {
  drafting: 'Drafting',
  importing: 'Importing',
  review: 'Review',
  publishing: 'Publishing',
  'draft completed': 'Draft Completed',
  'drafts completed': 'Drafts Completed',
  listed: 'Listed',
  sold: 'Sold',
  delisted: 'Delisted',
  cancelled: 'Cancelled',
  error: 'Error',
};

const PLATFORM_STATUS_LABELS: Record<PlatformStatus, string> = {
  pending: 'Not listed',
  queued: 'Queued',
  publishing: 'Publishing',
  draft: 'Draft',
  published: 'Live',
  needs_human: 'Needs You',
  error: 'Failed',
  sold: 'Sold',
  delisted: 'Delisted',
};

/** Splits a search query into normalized lowercase keyword tokens. */
export function tokenizeSearchQuery(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

/** Builds a combined lowercase searchable string for a serialized listing. */
export function listingSearchText(listing: WebListing): string {
  const parts: string[] = [
    listing.id,
    listing.note,
    listing.status,
    listing.stage,
    STAGE_LABELS[listing.stage] ?? '',
  ];

  if (listing.importFrom) {
    parts.push(
      listing.importFrom.url,
      listing.importFrom.platform,
      PLATFORM_NAMES[listing.importFrom.platform] ?? '',
    );
  }

  if (listing.comp) {
    parts.push(
      listing.comp.title,
      listing.comp.brand ?? '',
      listing.comp.categoryHint ?? '',
    );
  }

  if (listing.storage?.description) {
    parts.push(listing.storage.description);
  }

  if (listing.draft) {
    const { draft } = listing;
    parts.push(
      draft.title,
      draft.description,
      draft.brand ?? '',
      draft.categoryHint,
      draft.condition,
      draft.shippingTier,
      draft.weight ? formatWeight(draft.weight) : '',
      draft.dimensions ? formatDimensions(draft.dimensions) : '',
      draft.flaws ?? '',
      String(draft.price),
      formatPrice(draft.price),
    );
    if (draft.platformPrices) {
      for (const price of Object.values(draft.platformPrices)) {
        if (typeof price === 'number' && Number.isFinite(price)) {
          parts.push(String(price), formatPrice(price));
        }
      }
    }
  }

  for (const platform of listing.trackedPlatforms) {
    const pState = listing.platforms[platform];
    const status = pState?.status ?? 'pending';
    parts.push(
      platform,
      PLATFORM_NAMES[platform] ?? '',
      status,
      PLATFORM_STATUS_LABELS[status] ?? '',
      pState?.url ?? '',
      pState?.platformItemId ?? '',
      pState?.detail ?? '',
    );
  }

  return parts.filter(Boolean).join(' ').toLowerCase();
}

/** Returns true when every whitespace-separated keyword appears in the listing. */
export function matchesListingSearch(listing: WebListing, query: string): boolean {
  const tokens = tokenizeSearchQuery(query);
  if (tokens.length === 0) return true;
  const haystack = listingSearchText(listing);
  return tokens.every((token) => haystack.includes(token));
}

/** Filters listings by keyword query (returns the input list untouched when query is blank). */
export function filterListingsByQuery(listings: readonly WebListing[], query: string): WebListing[] {
  const tokens = tokenizeSearchQuery(query);
  if (tokens.length === 0) return [...listings];
  return listings.filter((listing) => {
    const haystack = listingSearchText(listing);
    return tokens.every((token) => haystack.includes(token));
  });
}
