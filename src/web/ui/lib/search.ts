import {
  formatDimensions,
  formatPrice,
  formatWeight,
  platformStatusLabel,
  stageLabel,
} from './format.ts';
import type { Platform, WebListing } from './types.ts';

export function tokenizeSearchQuery(query: string): string[] {
  return String(query || '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

export function listingSearchText(
  listing: WebListing,
  getPlatformName: (id: Platform) => string = (id) => id,
): string {
  const parts: (string | undefined)[] = [
    listing.id,
    listing.note,
    listing.status,
    listing.stage,
    stageLabel(listing.stage),
  ];

  if (listing.importFrom) {
    parts.push(
      listing.importFrom.url,
      listing.importFrom.platform,
      getPlatformName(listing.importFrom.platform),
    );
  }

  if (listing.comp) {
    parts.push(listing.comp.title, listing.comp.brand, listing.comp.categoryHint);
  }

  if (listing.storage?.description) {
    parts.push(listing.storage.description);
  }

  if (listing.draft) {
    const { draft } = listing;
    parts.push(
      draft.title,
      draft.description,
      draft.brand,
      draft.categoryHint,
      draft.condition,
      draft.shippingTier,
      draft.weight ? formatWeight(draft.weight) : '',
      draft.dimensions ? formatDimensions(draft.dimensions) : '',
      draft.flaws,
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

  for (const platform of listing.trackedPlatforms || []) {
    const pState = listing.platforms?.[platform];
    const status = pState?.status || 'pending';
    parts.push(
      platform,
      getPlatformName(platform),
      status,
      platformStatusLabel(status),
      pState?.url,
      pState?.platformItemId,
      pState?.detail,
    );
  }

  return parts.filter(Boolean).join(' ').toLowerCase();
}

export function matchesListingSearch(
  listing: WebListing,
  query: string,
  getPlatformName: (id: Platform) => string = (id) => id,
): boolean {
  const tokens = tokenizeSearchQuery(query);
  if (tokens.length === 0) return true;
  const haystack = listingSearchText(listing, getPlatformName);
  return tokens.every((token) => haystack.includes(token));
}
