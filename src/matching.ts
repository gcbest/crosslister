import type { Listing, Platform, SoldItem } from './types.ts';
import { itemIdFromUrl, normalizeItemId, normalizeUrl } from './urls.ts';

export type Match =
  | { kind: 'match'; listing: Listing; via: 'id' | 'url' | 'title' }
  | { kind: 'ambiguous'; candidates: Listing[]; reason: string }
  | { kind: 'known'; listing: Listing; via: 'id' | 'url' | 'title' }
  | { kind: 'none' };

/** Title-only matches must be this close to act on, and this close to be worth asking about. */
export const AUTO_TITLE_SCORE = 0.92;
export const ASK_TITLE_SCORE = 0.6;
const CLEAR_LEAD = 0.1;
const MIN_TITLE_WORDS = 3;

export function titleWords(title: string): Set<string> {
  const text = title.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
  return new Set(text.match(/[\p{L}\p{N}]+/gu) ?? []);
}

/** Dice coefficient over words, 0 to 1. */
export function titleSimilarity(a: string, b: string): number {
  const left = titleWords(a);
  const right = titleWords(b);
  if (left.size === 0 || right.size === 0) return 0;
  return (2 * left.intersection(right).size) / (left.size + right.size);
}

/** True when one title only adds words. Swapped words ("12" for "13", "M" for "L") mean another item. */
function onlyAddsWords(a: string, b: string): boolean {
  const left = titleWords(a);
  const right = titleWords(b);
  if (Math.min(left.size, right.size) < MIN_TITLE_WORDS) return false;
  const extra = left.size > right.size ? left.difference(right) : right.difference(left);
  return (left.isSubsetOf(right) || right.isSubsetOf(left)) && ![...extra].some((word) => /\d/.test(word));
}

/** Stable identity of a sale, for deduping. */
export function saleKey(platform: Platform, item: SoldItem): string {
  const id = soldItemId(platform, item) ?? normalizeUrl(platform, item.url);
  return `${platform}:${id ?? `${[...titleWords(item.title)].join(' ')}@${item.soldAt ?? ''}`}`;
}

function soldItemId(platform: Platform, item: SoldItem): string | undefined {
  return itemIdFromUrl(platform, item.url) ?? normalizeItemId(platform, item.platformItemId);
}

function couldStillSell(listing: Listing, platform: Platform): boolean {
  const status = listing.platforms[platform]?.status;
  return status === 'published' || status === 'draft';
}

export function matchSoldItem(listings: Listing[], platform: Platform, item: SoldItem): Match {
  const key = saleKey(platform, item);
  const claimed = listings.find((listing) => listing.saleKeys.includes(key));
  if (claimed) return { kind: 'known', listing: claimed, via: 'id' };

  const id = soldItemId(platform, item);
  const statedId = normalizeItemId(platform, item.platformItemId);
  const url = normalizeUrl(platform, item.url);
  for (const via of ['id', 'url'] as const) {
    const exact = listings.filter((listing) => {
      const state = listing.platforms[platform];
      if (!state) return false;
      if (via === 'url') return url !== undefined && normalizeUrl(platform, state.url) === url;
      const known = itemIdFromUrl(platform, state.url) ?? normalizeItemId(platform, state.platformItemId);
      return id !== undefined && known === id;
    });
    if (exact.length > 1) return { kind: 'ambiguous', candidates: exact, reason: 'several records share this item' };
    const listing = exact[0];
    if (!listing) continue;
    const status = listing.platforms[platform]?.status;
    if (status === 'sold' || status === 'delisted') return { kind: 'known', listing, via };
    if (via === 'id' && statedId && statedId !== id) {
      return { kind: 'ambiguous', candidates: [listing], reason: 'the item ID and link disagree' };
    }
    return { kind: 'match', listing, via };
  }

  const scored = listings
    .filter((listing) => {
      const state = listing.platforms[platform];
      if (!state || !listing.draft) return false;
      // Sales already recorded by hand have no sale key yet; they may explain this item.
      const soldByHand = state.status === 'sold' && listing.saleKeys.length === 0;
      if (!couldStillSell(listing, platform) && !soldByHand) return false;
      const known = itemIdFromUrl(platform, state.url) ?? normalizeItemId(platform, state.platformItemId);
      if (id && known && state.status !== 'draft') return false; // both IDs known and different
      return !soldBefore(item, state.publishedAt ?? listing.createdAt);
    })
    .map((listing) => ({ listing, score: titleSimilarity(listing.draft!.title, item.title) }))
    .filter(({ score }) => score >= ASK_TITLE_SCORE)
    .sort((a, b) => b.score - a.score);

  const best = scored[0];
  if (!best) return { kind: 'none' };
  const rivals = scored.filter(({ score }) => best.score - score < CLEAR_LEAD).map(({ listing }) => listing);
  const open = rivals.filter((listing) => couldStillSell(listing, platform));
  if (open.length === 0) return { kind: 'known', listing: best.listing, via: 'title' };
  if (rivals.length > 1) return { kind: 'ambiguous', candidates: open, reason: 'several listings have similar titles' };
  if (best.score < AUTO_TITLE_SCORE || !onlyAddsWords(best.listing.draft!.title, item.title)) {
    return { kind: 'ambiguous', candidates: open, reason: 'the titles are similar but not the same' };
  }
  return { kind: 'match', listing: best.listing, via: 'title' };
}

/** True when the sale clearly predates the listing (a day of slack for time zones). */
function soldBefore(item: SoldItem, listedAt: string): boolean {
  const sold = Date.parse(item.soldAt ?? '');
  const listed = Date.parse(listedAt);
  return Number.isFinite(sold) && Number.isFinite(listed) && sold < listed - 36 * 3600 * 1000;
}
