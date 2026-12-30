/**
 * Single source of truth for every marketplace platform.
 *
 * To add a new marketplace (e.g. Poshmark, Depop, Grailed, Facebook Marketplace), add one entry to
 * `PLATFORM_REGISTRY` below. Commands, URL matching, image host allowlists, browser prompts,
 * Gmail sale-email classification, publishing, updating and delisting all read from this registry.
 */

export interface PlatformSpec {
  readonly id: string;
  readonly name: string;
  /** Optional extra lowercase command aliases (e.g. `posh` for Poshmark). */
  readonly aliases?: readonly string[];
  /** Site domains (subdomains included) for listing URLs and sale emails. */
  readonly domains: readonly string[];
  /** Extracts the listing item ID (capture group 1) from a listing URL pathname. */
  readonly listingPathPattern: RegExp;
  /** Validates a normalized (trimmed, lowercased) item ID. */
  readonly itemIdPattern: RegExp;
  /** Maximum number of photos allowed on one listing. */
  readonly maxPhotos: number;
  /** Maximum number of videos allowed on one listing (0 if the site does not support videos). */
  readonly maxVideos: number;
  /** Optional seller-only SKU / custom label field name used to store Crosslister's listing ID. */
  readonly skuField?: string;
  /** Domains (subdomains included) allowed when downloading imported listing photos. */
  readonly imageHostDomains: readonly string[];
  /** Optional rewrite to request the highest-resolution version of an imported photo URL. */
  readonly upgradeImageUrl?: (url: URL) => void;
  readonly urls: {
    readonly home: string;
    readonly sell: string;
    readonly selling: string;
    /** Human description (including URL) of where to inspect recent sales. */
    readonly sold: string;
  };
  readonly app: {
    /** Human-readable native mobile app name (e.g. "eBay app", "Mercari app", "Etsy Seller app"). */
    readonly name: string;
    /** Label shown for draft links in the Web UI. */
    readonly draftLabel: string;
    /** Verified Android package name from /.well-known/assetlinks.json for intent:// deep links. */
    readonly androidPackage: string;
    /** Builds the URL used to open a saved draft (app Universal Link or drafts homepage). */
    readonly draftAppUrl: (webUrl?: string, platformItemId?: string) => string;
  };
  readonly prompts: {
    /** Instruction for taking down a listing or draft. */
    readonly delistAction: string;
    /** Item ID hint in publish/update JSON schema. */
    readonly itemIdLabel: string;
    /** Short item ID hint in sales JSON schema. */
    readonly salesItemIdLabel: string;
    /** Item ID hint in import prompt. */
    readonly importItemIdHint: string;
    /** Example item ID in import JSON schema. */
    readonly itemIdExample: string;
    /** Optional clause appended to "Start a new listing" in the publish prompt. */
    readonly publishStartNote?: string;
    /** Optional extra platform-specific guidance during publish. */
    readonly publishExtraNote?: string;
    /** Optional guidance on formatting/entering the description during publish/update. */
    readonly descriptionFormatNote?: string;
    /** Optional note on reading the description during import. */
    readonly importDescriptionNote?: string;
  };
  readonly email: {
    /** Extra email sender domains beyond `domains` (subdomains included). */
    readonly senderDomains?: readonly string[];
    /** Subject pattern indicating a sale notification. */
    readonly saleSubject: RegExp;
    /** Pattern matching the platform name in forwarded email subjects. */
    readonly subjectNamePattern?: RegExp;
  };
}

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

const EBAY_DOMAINS_BY_LENGTH = [...EBAY_DOMAINS].sort((a, b) => b.length - a.length);

function parseHttpsUrlForDomains(
  domains: readonly string[],
  value: string | undefined,
): { url: URL; matchedDomain: string } | undefined {
  if (!value) return undefined;
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return undefined;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const matchedDomain = domains.find((domain) => host === domain || host.endsWith(`.${domain}`));
  return matchedDomain ? { url, matchedDomain } : undefined;
}

export const PLATFORM_REGISTRY = {
  ebay: {
    id: 'ebay',
    name: 'eBay',
    domains: EBAY_DOMAINS,
    listingPathPattern: /\/itm\/(?:[^/]+\/)?(\d{9,})/,
    itemIdPattern: /^\d{9,}$/,
    maxPhotos: 24,
    maxVideos: 1,
    skuField: 'Custom label (SKU)',
    imageHostDomains: ['ebayimg.com', 'ebaystatic.com'],
    upgradeImageUrl(url: URL): void {
      // eBay serves each photo in several sizes; s-l1600 is the largest.
      if (/(^|\.)ebayimg\.com$/i.test(url.hostname)) {
        url.pathname = url.pathname.replace(/\/s-l\d+\.(jpe?g|png|webp)$/i, '/s-l1600.$1');
      }
    },
    urls: {
      home: 'https://www.ebay.com',
      sell: 'https://www.ebay.com/sl/sell',
      selling: 'https://www.ebay.com/sh/lst/active',
      sold: 'the Seller Hub orders / sold view (https://www.ebay.com/sh/ord?filter=status%3AALL_ORDERS)',
    },
    app: {
      name: 'eBay app',
      draftLabel: 'Open eBay drafts',
      androidPackage: 'com.ebay.mobile',
      draftAppUrl(webUrl?: string): string {
        const parsed = parseHttpsUrlForDomains(EBAY_DOMAINS_BY_LENGTH, webUrl);
        const wwwHost = `www.${parsed?.matchedDomain ?? 'ebay.com'}`;
        return `https://${wwwHost}/mys/drafts`;
      },
    },
    prompts: {
      delistAction: 'end the listing early (reason: the item is no longer available), or delete it if it is only a draft',
      itemIdLabel: 'the 12-digit item number',
      salesItemIdLabel: 'item number',
      importItemIdHint: 'the item number (digits only)',
      itemIdExample: '123456789012',
      publishStartNote: ' without copying a catalog product that does not match exactly',
      descriptionFormatNote:
        'For the eBay Description, toggle "Show HTML code" ON and enter clean HTML using <br> for line breaks (e.g. <br><br> between paragraphs) — never use <div> tags or &nbsp; non-breaking spaces, and do not paste multi-line plain text into the rich-text editor.',
      importDescriptionNote: ' (eBay shows it in an "Item description from the seller" frame; open it if needed)',
    },
    email: {
      saleSubject:
        /\b(you(?:['’]ve|\s+have)? made (?:a|the) sale|item sold|has sold|you sold|order confirmed|new order|buyer paid|time to ship|ready to ship|sale confirmed|congrats[^.\n]*sold)\b|^\s*sold[:!]/i,
    },
  },
  mercari: {
    id: 'mercari',
    name: 'Mercari',
    domains: ['mercari.com'],
    listingPathPattern: /\/item\/(m\d+)/i,
    itemIdPattern: /^m\d{6,}$/,
    maxPhotos: 12,
    maxVideos: 0,
    imageHostDomains: ['mercdn.net', 'mercari.com'],
    urls: {
      home: 'https://www.mercari.com',
      sell: 'https://www.mercari.com/sell/',
      selling: 'https://www.mercari.com/mypage/listings/',
      sold: 'the In progress and Sold tabs of your listings (https://www.mercari.com/mypage/listings/)',
    },
    app: {
      name: 'Mercari app',
      draftLabel: 'Open Mercari drafts',
      androidPackage: 'com.mercariapp.mercari',
      draftAppUrl(): string {
        return 'https://www.mercari.com/mypage/listings/draft/';
      },
    },
    prompts: {
      delistAction: 'deactivate the listing, or delete it if deactivating is not offered or it is only a draft',
      itemIdLabel: 'the m-number',
      salesItemIdLabel: 'm-number',
      importItemIdHint: 'the m-number (e.g. m12345678901)',
      itemIdExample: 'm12345678901',
    },
    email: {
      saleSubject:
        /\b(you(?:['’]ve|\s+have)? made (?:a|the) sale|you sold|item sold|has sold|order confirmed|new order|time to ship|please ship|ship your item|sale confirmed|congrats[^.\n]*sold)\b|\bsold!|^\s*sold:/i,
    },
  },
  etsy: {
    id: 'etsy',
    name: 'Etsy',
    domains: ['etsy.com'],
    listingPathPattern: /\/listing\/(\d{7,})/,
    itemIdPattern: /^\d{7,}$/,
    maxPhotos: 20,
    maxVideos: 1,
    skuField: 'SKU',
    imageHostDomains: ['etsystatic.com', 'etsy.com'],
    upgradeImageUrl(url: URL): void {
      // Etsy serves thumbnails such as il_340x270 or il_794xN; il_fullxfull is the full-size photo.
      if (/(^|\.)etsystatic\.com$/i.test(url.hostname)) {
        url.pathname = url.pathname.replace(/\/il_\d+x(?:\d+|N)\./i, '/il_fullxfull.');
      }
    },
    urls: {
      home: 'https://www.etsy.com',
      sell: 'https://www.etsy.com/your/shops/me/tools/listings/create',
      selling: 'https://www.etsy.com/your/shops/me/tools/listings',
      sold: 'the Shop Manager Orders & Shipping page (https://www.etsy.com/your/orders/sold)',
    },
    app: {
      name: 'Etsy Seller app',
      draftLabel: 'Open in Etsy Seller app',
      androidPackage: 'com.etsy.butter.sell_on_etsy',
      draftAppUrl(webUrl?: string, platformItemId?: string): string {
        const parsed = parseHttpsUrlForDomains(['etsy.com'], webUrl);
        const urlMatch = parsed
          ? /\/(?:your\/shops\/[^/]+\/listing-editor\/edit|listing)\/(\d{7,})/i.exec(parsed.url.pathname)
          : null;
        const fallbackId = platformItemId?.trim();
        const listingId = urlMatch?.[1] ?? (fallbackId && /^\d{7,}$/.test(fallbackId) ? fallbackId : undefined);
        if (listingId) return `https://www.etsy.com/your/shops/me/listing-editor/edit/${listingId}`;
        return 'https://www.etsy.com/your/shops/me/tools/listings/state:draft';
      },
    },
    prompts: {
      delistAction: 'deactivate the listing, or delete it if it is only a draft',
      itemIdLabel: 'the numeric listing ID',
      salesItemIdLabel: 'listing ID',
      importItemIdHint: 'the numeric listing ID (digits only)',
      itemIdExample: '1234567890',
      publishExtraNote:
        'Set type to physical item and renewal to manual; pick the closest who-made / when-made option from the item details (or return "needs_human" if Etsy requires shop, compliance, or listing-fee confirmation).',
      importDescriptionNote: ' (expand the item description if it is collapsed)',
    },
    email: {
      saleSubject:
        /\b(you(?:['’]ve|\s+have)? made (?:a|the) sale|made (?:a|the) sale|new order|order confirmed|you sold|item sold|has sold|time to ship|ready to ship|ship your order|sale confirmed|congrats[^.\n]*(?:sold|on your (?:first )?sale))\b|^\s*sold[:!]/i,
    },
  },
} as const satisfies Record<string, PlatformSpec>;

export type Platform = keyof typeof PLATFORM_REGISTRY;

/** Every marketplace registered in the codebase, in canonical order. */
export const ALL_PLATFORMS = Object.keys(PLATFORM_REGISTRY) as readonly Platform[];

/** Enabled by default when `PLATFORMS` is not set in `.env`. */
export const DEFAULT_PLATFORMS: readonly Platform[] = ['ebay', 'mercari'];

export const PLATFORM_NAMES: Readonly<Record<Platform, string>> = Object.fromEntries(
  ALL_PLATFORMS.map((platform) => [platform, PLATFORM_REGISTRY[platform].name]),
) as Record<Platform, string>;

function subdomainsOf(domains: readonly string[]): RegExp {
  return new RegExp(`^(?:[a-z0-9-]+\\.)*(?:${domains.map((domain) => escapeRegex(domain)).join('|')})$`);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Host names (lower case) that belong to each platform, subdomains included. */
export const PLATFORM_HOSTS: Readonly<Record<Platform, RegExp>> = Object.fromEntries(
  ALL_PLATFORMS.map((platform) => [platform, subdomainsOf(PLATFORM_REGISTRY[platform].domains)]),
) as Record<Platform, RegExp>;

const EMAIL_SENDER_HOSTS: Readonly<Record<Platform, RegExp>> = Object.fromEntries(
  ALL_PLATFORMS.map((platform) => {
    const spec: PlatformSpec = PLATFORM_REGISTRY[platform];
    const domains = [...spec.domains, ...(spec.email.senderDomains ?? [])];
    return [platform, subdomainsOf(domains)];
  }),
) as Record<Platform, RegExp>;

const SUBJECT_NAME_PATTERNS: Readonly<Record<Platform, RegExp>> = Object.fromEntries(
  ALL_PLATFORMS.map((platform) => {
    const spec: PlatformSpec = PLATFORM_REGISTRY[platform];
    const tokens = [spec.id, spec.name, ...(spec.aliases ?? [])];
    const fallback = new RegExp(`\\b(?:${tokens.map((t) => escapeRegex(t)).join('|')})\\b`, 'i');
    return [platform, spec.email.subjectNamePattern ?? fallback];
  }),
) as Record<Platform, RegExp>;

/** Every marketplace image CDN domain allowed for remote photo downloads. */
export const IMAGE_HOST_DOMAINS: readonly string[] = [
  ...new Set(ALL_PLATFORMS.flatMap((platform) => PLATFORM_REGISTRY[platform].imageHostDomains)),
];

/** Highest per-listing photo limit across all registered platforms. */
export const MAX_IMPORTED_PHOTOS: number = Math.max(...ALL_PLATFORMS.map((platform) => PLATFORM_REGISTRY[platform].maxPhotos));

const TOKEN_TO_PLATFORM = new Map<string, Platform>();
for (const platform of ALL_PLATFORMS) {
  const spec: PlatformSpec = PLATFORM_REGISTRY[platform];
  TOKEN_TO_PLATFORM.set(platform, platform);
  TOKEN_TO_PLATFORM.set(spec.name.toLowerCase(), platform);
  for (const alias of spec.aliases ?? []) TOKEN_TO_PLATFORM.set(alias.toLowerCase(), platform);
}

/** All command tokens (IDs and aliases), longest first so regexes prefer multi-word/longer matches. */
export const PLATFORM_TOKENS: readonly string[] = [...TOKEN_TO_PLATFORM.keys()].sort((a, b) => b.length - a.length);

/** Regex alternation matching any registered platform ID or alias (case-insensitive when used with `/i`). */
export const PLATFORM_TOKEN_PATTERN: string = PLATFORM_TOKENS.map(escapeRegex).join('|');

export function getPlatform(platform: Platform): PlatformSpec {
  return PLATFORM_REGISTRY[platform];
}

export function isPlatform(value: string): value is Platform {
  return Object.hasOwn(PLATFORM_REGISTRY, value);
}

export function resolvePlatformToken(token: string | undefined): Platform | undefined {
  if (!token) return undefined;
  return TOKEN_TO_PLATFORM.get(token.trim().toLowerCase());
}

/** Every platform in `among` except `platform`. */
export function otherPlatforms(platform: Platform, among: readonly Platform[] = ALL_PLATFORMS): Platform[] {
  return among.filter((candidate) => candidate !== platform);
}

/**
 * Platforms tracked on a listing, ordered by `preferredOrder` first, then canonical registry order
 * for any additional (e.g. previously-enabled) platforms still on the record.
 */
export function listingPlatforms(
  listing: { platforms: Partial<Record<Platform, unknown>> },
  preferredOrder: readonly Platform[] = ALL_PLATFORMS,
): Platform[] {
  const ordered: Platform[] = [];
  for (const platform of preferredOrder) {
    if (listing.platforms[platform] !== undefined && !ordered.includes(platform)) ordered.push(platform);
  }
  for (const platform of ALL_PLATFORMS) {
    if (listing.platforms[platform] !== undefined && !ordered.includes(platform)) ordered.push(platform);
  }
  return ordered;
}

/** Platforms managed by this app for a listing (everything except the imported source site). */
export function managedPlatforms(
  listing: { importFrom?: { platform: Platform }; platforms: Partial<Record<Platform, unknown>> },
  preferredOrder: readonly Platform[] = ALL_PLATFORMS,
): Platform[] {
  const all = listingPlatforms(listing, preferredOrder);
  return listing.importFrom ? otherPlatforms(listing.importFrom.platform, all) : all;
}

/** Natural English list of platform names: "eBay", "eBay and Mercari", "eBay, Mercari, and Etsy". */
export function formatPlatformList(platforms: readonly Platform[], conjunction: 'and' | 'or' = 'and'): string {
  const names = platforms.map((platform) => PLATFORM_NAMES[platform]);
  if (names.length <= 1) return names[0] ?? '';
  if (names.length === 2) return `${names[0]} ${conjunction} ${names[1]}`;
  return `${names.slice(0, -1).join(', ')}, ${conjunction} ${names.at(-1)}`;
}

/** Parses a comma/whitespace-separated `PLATFORMS` config value, deduplicating while keeping order. */
export function parsePlatformList(raw: string): { platforms: Platform[]; invalid: string[] } {
  const platforms: Platform[] = [];
  const invalid: string[] = [];
  for (const token of raw.split(/[\s,]+/).filter(Boolean)) {
    const resolved = resolvePlatformToken(token);
    if (!resolved) invalid.push(token);
    else if (!platforms.includes(resolved)) platforms.push(resolved);
  }
  return { platforms, invalid };
}

export function matchesEmailSender(platform: Platform, domain: string): boolean {
  return EMAIL_SENDER_HOSTS[platform].test(domain);
}

export function matchesEmailSubjectName(platform: Platform, subject: string): boolean {
  return SUBJECT_NAME_PATTERNS[platform].test(subject);
}

/** Runs the owning platform's image-URL upgrade hook (if any) in place. */
export function upgradePlatformImageUrl(url: URL): void {
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  for (const platform of ALL_PLATFORMS) {
    const spec: PlatformSpec = PLATFORM_REGISTRY[platform];
    if (!spec.upgradeImageUrl) continue;
    if (spec.imageHostDomains.some((domain) => host === domain || host.endsWith(`.${domain}`))) {
      spec.upgradeImageUrl(url);
      return;
    }
  }
}
