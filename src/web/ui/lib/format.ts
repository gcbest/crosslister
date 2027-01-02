import type {
  Draft,
  PackageDimensions,
  PackageWeight,
  Platform,
  ShippingTier,
  ShippingInputValues,
  WebListing,
  WebPlatformState,
} from './types.ts';

export function formatWeight(weight?: PackageWeight | null): string {
  if (!weight || typeof weight !== 'object') return '';
  const lbs = Number(weight.lbs) || 0;
  const oz = Number(weight.oz) || 0;
  if (lbs > 0 && oz > 0) return `${lbs} lb ${oz} oz`;
  if (lbs > 0) return `${lbs} lb`;
  return oz > 0 ? `${oz} oz` : '';
}

export function formatDimensions(dims?: PackageDimensions | null): string {
  if (!dims || typeof dims !== 'object') return '';
  const l = Number(dims.length);
  const w = Number(dims.width);
  const h = Number(dims.height);
  if (!(l > 0 && w > 0 && h > 0)) return '';
  return `${l} x ${w} x ${h} in`;
}

export function formatPackageSummary(
  weight?: PackageWeight | null,
  dims?: PackageDimensions | null,
): string {
  const parts: string[] = [];
  const wText = formatWeight(weight);
  const dText = formatDimensions(dims);
  if (wText) parts.push(wText);
  if (dText) parts.push(dText);
  return parts.join(' · ');
}

export function shippingTierForWeight(lbsRaw: string, ozRaw: string): ShippingTier | null {
  const lbsText = String(lbsRaw ?? '').trim();
  const ozText = String(ozRaw ?? '').trim();
  if (!lbsText && !ozText) return null;
  const lbs = lbsText ? Number(lbsText) : 0;
  const oz = ozText ? Number(ozText) : 0;
  if (!Number.isFinite(lbs) || !Number.isFinite(oz) || lbs < 0 || oz < 0) return null;
  const totalOz = lbs * 16 + oz;
  if (totalOz <= 0 || totalOz > 150 * 16) return null;
  if (totalOz < 16) return 'small';
  if (totalOz <= 80) return 'medium';
  return 'heavy';
}

export function parseShippingValues(values: ShippingInputValues): {
  weight: PackageWeight | null;
  dimensions: PackageDimensions | null;
  error?: string;
} {
  const lbsText = String(values.weightLbs ?? '').trim();
  const ozText = String(values.weightOz ?? '').trim();
  let weight: PackageWeight | null = null;
  if (lbsText || ozText) {
    const lbs = lbsText ? Number(lbsText) : 0;
    const oz = ozText ? Number(ozText) : 0;
    if (!Number.isFinite(lbs) || !Number.isFinite(oz) || lbs < 0 || oz < 0) {
      return { weight: null, dimensions: null, error: 'Weight values must be non-negative numbers.' };
    }
    const totalOz = Math.round((lbs * 16 + oz) * 100) / 100;
    if (totalOz <= 0 || totalOz > 150 * 16) {
      return { weight: null, dimensions: null, error: 'Weight must be greater than 0 (up to 150 lb).' };
    }
    let wholeLbs = Math.floor(totalOz / 16);
    let remOz = Math.round((totalOz - wholeLbs * 16) * 100) / 100;
    if (remOz >= 16) {
      wholeLbs += 1;
      remOz = 0;
    }
    weight = { lbs: wholeLbs, oz: remOz };
  }

  const lText = String(values.dimL ?? '').trim();
  const wText = String(values.dimW ?? '').trim();
  const hText = String(values.dimH ?? '').trim();
  let dimensions: PackageDimensions | null = null;
  if (lText || wText || hText) {
    if (!lText || !wText || !hText) {
      return {
        weight: null,
        dimensions: null,
        error: 'Enter length, width, and height (in inches), or leave all three blank.',
      };
    }
    const length = Number(lText);
    const width = Number(wText);
    const height = Number(hText);
    if (
      !Number.isFinite(length) ||
      !Number.isFinite(width) ||
      !Number.isFinite(height) ||
      length <= 0 ||
      width <= 0 ||
      height <= 0 ||
      length > 200 ||
      width > 200 ||
      height > 200
    ) {
      return {
        weight: null,
        dimensions: null,
        error: 'Dimensions must be positive numbers up to 200 inches.',
      };
    }
    dimensions = {
      length: Math.round(length * 100) / 100,
      width: Math.round(width * 100) / 100,
      height: Math.round(height * 100) / 100,
    };
  }

  return { weight, dimensions };
}

export function parseQuantityValue(rawValue: string): { quantity: number | null; error?: string } {
  const raw = String(rawValue ?? '').trim();
  if (!raw) return { quantity: null };
  if (!/^\d+$/.test(raw)) return { quantity: null, error: 'Quantity must be a whole number of at least 1.' };
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 9999) {
    return { quantity: null, error: 'Quantity must be a whole number between 1 and 9999.' };
  }
  return { quantity: parsed };
}

export function formatPrice(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '';
  return `$${Number.isInteger(value) ? value : value.toFixed(2)}`;
}

export function formatDraftPrices(
  draft: Draft | null | undefined,
  platforms: readonly Platform[] | undefined,
  getPlatformName: (id: Platform) => string,
): string {
  if (!draft) return '';
  const own: string[] = [];
  for (const platform of platforms ?? []) {
    const p = draft.platformPrices?.[platform];
    if (typeof p === 'number') own.push(`${getPlatformName(platform)}: ${formatPrice(p)}`);
  }
  return own.length > 0 ? `${formatPrice(draft.price)} (${own.join(', ')})` : formatPrice(draft.price);
}

export function formatSiteList(
  ids: readonly Platform[],
  getPlatformName: (id: Platform) => string,
): string {
  const names = ids.map((id) => getPlatformName(id));
  if (names.length <= 1) return names[0] ?? '';
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(', ')}, and ${names[names.length - 1]}`;
}

export function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  } catch {
    return '';
  }
}

export function formatDateTime(iso: string): string {
  try {
    const d = new Date(iso);
    const sameYear = d.getFullYear() === new Date().getFullYear();
    return d.toLocaleString([], {
      month: 'short',
      day: 'numeric',
      ...(sameYear ? {} : { year: 'numeric' }),
      hour: 'numeric',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

export function formatDuration(seconds: number | undefined): string {
  const total = Math.max(0, Math.floor(seconds || 0));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function statusPillClass(status: string): string {
  switch (status) {
    case 'published':
    case 'listed':
      return 'pill-ok';
    case 'draft':
    case 'draft completed':
    case 'drafts completed':
    case 'review':
      return 'pill-accent';
    case 'drafting':
    case 'importing':
    case 'publishing':
    case 'queued':
    case 'updating':
      return 'pill-accent pulsing';
    case 'needs_human':
      return 'pill-warn';
    case 'error':
      return 'pill-danger';
    case 'sold':
      return 'pill-purple';
    default:
      return 'pill-muted';
  }
}

const PLATFORM_STATUS_MAP: Record<string, string> = {
  pending: 'Not listed',
  queued: 'Queued',
  publishing: 'Publishing…',
  draft: 'Draft',
  published: 'Live',
  needs_human: 'Needs You',
  error: 'Failed',
  sold: 'Sold',
  delisted: 'Delisted',
};

export function platformStatusLabel(status: string): string {
  return PLATFORM_STATUS_MAP[status] ?? status;
}

const STAGE_LABEL_MAP: Record<string, string> = {
  drafting: 'Drafting…',
  importing: 'Importing…',
  review: 'Review',
  publishing: 'Publishing…',
  'draft completed': 'Draft Completed',
  'drafts completed': 'Drafts Completed',
  listed: 'Listed',
  sold: 'Sold',
  delisted: 'Delisted',
  cancelled: 'Cancelled',
  error: 'Error',
};

export function stageLabel(stage: string): string {
  return STAGE_LABEL_MAP[stage] ?? stage;
}

export function detectSourcePlatformFromText(text: string): Platform | null {
  const lower = String(text || '').toLowerCase();
  if (/https?:\/\/[^\s]*ebay\.[a-z.]+\/[^\s]*\/itm\//.test(lower)) return 'ebay';
  if (/https?:\/\/[^\s]*mercari\.com\/[^\s]*\/item\/m\d+/.test(lower)) return 'mercari';
  if (/https?:\/\/[^\s]*etsy\.com\/[^\s]*\/listing\/\d+/.test(lower)) return 'etsy';
  return null;
}

export function isListingUpdating(listing: WebListing): boolean {
  return listing.trackedPlatforms.some((p) => {
    const status = listing.platforms[p]?.update?.status;
    return status === 'queued' || status === 'updating';
  });
}

export function isListingDeletable(listing: WebListing): boolean {
  return listing.status !== 'drafting' && listing.status !== 'publishing' && !isListingUpdating(listing);
}

export function isPlatformSelectableForPublish(pState: WebPlatformState | undefined): boolean {
  if (!pState) return true;
  return ['pending', 'error', 'needs_human', 'draft'].includes(pState.status);
}

export function isVideoFile(file: File | null | undefined): boolean {
  if (!file) return false;
  if (typeof file.type === 'string' && file.type.toLowerCase().startsWith('video/')) return true;
  return /\.(mp4|mov|webm|3gp|3g2|m4v)$/i.test(file.name || '');
}

export function isCroppablePhotoName(name: string | null | undefined): boolean {
  if (!name || typeof name !== 'string') return false;
  return !/\.gif$/i.test(name.trim());
}

export function mergeDraftDescription(draft: Draft): string {
  const descText = (draft.description || '').trim();
  const flawsText = (draft.flaws || '').trim();
  if (descText && flawsText && !descText.toLowerCase().includes(flawsText.toLowerCase())) {
    return `${descText}\n\n${flawsText}`;
  }
  return descText || flawsText;
}

export function listingDisplayTitle(listing: WebListing): string {
  return listing.draft?.title || listing.importFrom?.url || listing.note || 'Untitled item';
}

export function emptyShippingValues(): ShippingInputValues {
  return { weightLbs: '', weightOz: '', dimL: '', dimW: '', dimH: '' };
}
