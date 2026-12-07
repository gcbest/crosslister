import type { Platform } from './types.ts';

/** Every eBay site a listing link (or a sale email) may come from. */
export const EBAY_DOMAINS = [
  'ebay.com',
  'ebay.ca',
  'ebay.de',
  'ebay.fr',
  'ebay.it',
  'ebay.es',
  'ebay.ie',
  'ebay.nl',
  'ebay.pl',
  'ebay.at',
  'ebay.ch',
  'ebay.com.au',
  'ebay.co.uk',
] as const;

const subdomainsOf = (domains: readonly string[]) =>
  new RegExp(`^(?:[a-z0-9-]+\\.)*(?:${domains.map((domain) => domain.replace(/\./g, '\\.')).join('|')})$`);

/** Host names (lower case) that belong to each platform, subdomains included. */
export const PLATFORM_HOSTS: Readonly<Record<Platform, RegExp>> = {
  ebay: subdomainsOf(EBAY_DOMAINS),
  mercari: subdomainsOf(['mercari.com']),
};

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

export function itemIdFromUrl(platform: Platform, value: string | undefined): string | undefined {
  const url = platformUrl(platform, value);
  if (!url) return undefined;
  const { pathname } = new URL(url);
  const match = platform === 'ebay' ? /\/itm\/(?:[^/]+\/)?(\d{9,})/.exec(pathname) : /\/item\/(m\d+)/i.exec(pathname);
  return match?.[1]?.toLowerCase();
}

/** IDs the way the platforms write them. Anything else (placeholders, words) is dropped. */
export function normalizeItemId(platform: Platform, value: string | undefined): string | undefined {
  const text = value?.trim().toLowerCase();
  if (!text) return undefined;
  return (platform === 'ebay' ? /^\d{9,}$/ : /^m\d{6,}$/).test(text) ? text : undefined;
}

export function normalizeUrl(platform: Platform, value: string | undefined): string | undefined {
  const url = platformUrl(platform, value);
  if (!url) return undefined;
  const { hostname, pathname } = new URL(url);
  return `${hostname.replace(/^(www|m)\./, '')}${pathname.replace(/\/+$/, '')}`.toLowerCase();
}
