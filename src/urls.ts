import { ALL_PLATFORMS, EBAY_DOMAINS, getPlatform, PLATFORM_HOSTS } from './platforms.ts';
import type { Platform } from './platforms.ts';

export { EBAY_DOMAINS, PLATFORM_HOSTS };

/** A safe https URL on the platform's own site, or undefined. */
export function platformUrl(platform: Platform, value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && PLATFORM_HOSTS[platform].test(url.hostname) ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** Verified Universal Link (iOS AASA / Android App Link) for opening a saved draft in the marketplace's native app. */
export function draftAppUrl(platform: Platform, webUrl?: string, platformItemId?: string): string {
  return getPlatform(platform).app.draftAppUrl(webUrl, platformItemId);
}

/** Which registered platform an https URL belongs to, or undefined. */
export function platformForUrl(value: string | undefined): Platform | undefined {
  if (!value) return undefined;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:') return undefined;
  return ALL_PLATFORMS.find((platform) => PLATFORM_HOSTS[platform].test(url.hostname));
}

export function itemIdFromUrl(platform: Platform, value: string | undefined): string | undefined {
  const url = platformUrl(platform, value);
  if (!url) return undefined;
  const { pathname } = new URL(url);
  const match = getPlatform(platform).listingPathPattern.exec(pathname);
  return match?.[1]?.toLowerCase();
}

/** IDs the way the platforms write them. Anything else (placeholders, words) is dropped. */
export function normalizeItemId(platform: Platform, value: string | undefined): string | undefined {
  const text = value?.trim().toLowerCase();
  if (!text) return undefined;
  return getPlatform(platform).itemIdPattern.test(text) ? text : undefined;
}

export function normalizeUrl(platform: Platform, value: string | undefined): string | undefined {
  const url = platformUrl(platform, value);
  if (!url) return undefined;
  const { hostname, pathname } = new URL(url);
  return `${hostname.replace(/^(www|m)\./, '')}${pathname.replace(/\/+$/, '')}`.toLowerCase();
}

export interface ListingLink {
  platform: Platform;
  /** https, no query string or fragment. */
  url: string;
  platformItemId: string;
}

/** A link to one item on any supported marketplace, or undefined. Plain http is upgraded. */
export function listingLink(value: string): ListingLink | undefined {
  let url: URL;
  try {
    url = new URL(value.trim().replace(/^http:\/\//i, 'https://'));
  } catch {
    return undefined;
  }
  if (url.username || url.password || url.port) return undefined;
  for (const platform of ALL_PLATFORMS) {
    const clean = platformUrl(platform, `${url.origin}${url.pathname}`);
    const platformItemId = itemIdFromUrl(platform, clean);
    if (clean && platformItemId) return { platform, url: clean, platformItemId };
  }
  return undefined;
}

/**
 * Every distinct supported marketplace item link in a message, in order.
 */
export function findListingLinks(text: string): ListingLink[] {
  const found: ListingLink[] = [];
  for (const match of text.matchAll(/\b(https?:\/\/[^\s<>"'|]+)/gi)) {
    const candidate = match[1]!;
    const link = listingLink(candidate.replace(/[)\].,!?;:'"]+$/, ''));
    if (link && !found.some((known) => known.platform === link.platform && known.platformItemId === link.platformItemId)) {
      found.push(link);
    }
  }
  return found;
}
