import type { Draft, PackageDimensions, PackageWeight, ShippingTier } from './types.ts';

export const MAX_WEIGHT_LBS = 150;
export const MAX_DIMENSION_IN = 200;

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function parseFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function isBlank(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
}

/** Normalizes non-negative lbs and oz into whole lbs and 0 <= oz < 16 (total > 0 and <= MAX_WEIGHT_LBS). */
export function normalizeWeight(lbs: number, oz: number): PackageWeight | null {
  if (!Number.isFinite(lbs) || !Number.isFinite(oz) || lbs < 0 || oz < 0) return null;
  const totalOz = round2(lbs * 16 + oz);
  if (totalOz <= 0 || totalOz > MAX_WEIGHT_LBS * 16) return null;
  let wholeLbs = Math.floor(totalOz / 16);
  let remOz = round2(totalOz - wholeLbs * 16);
  if (remOz >= 16) {
    wholeLbs += 1;
    remOz = 0;
  }
  if (wholeLbs > MAX_WEIGHT_LBS || (wholeLbs === MAX_WEIGHT_LBS && remOz > 0)) return null;
  return { lbs: wholeLbs, oz: remOz };
}

/**
 * Parses a package weight from either `{ lbs?, oz? }` or a string with explicit units
 * (e.g. `"1 lb 4 oz"`, `"1.5 lb"`, `"12 oz"`). Rejects unitless strings to prevent oz/lb confusion.
 */
export function parseWeight(value: unknown): PackageWeight | null {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const lbsBlank = isBlank(record['lbs']);
    const ozBlank = isBlank(record['oz']);
    if (lbsBlank && ozBlank) return null;
    const lbs = lbsBlank ? 0 : parseFiniteNumber(record['lbs']);
    const oz = ozBlank ? 0 : parseFiniteNumber(record['oz']);
    if (lbs === null || oz === null) return null;
    return normalizeWeight(lbs, oz);
  }
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;

  const both = /^(\d+(?:\.\d+)?)\s*(?:lbs?|pounds?)\s*[,+]?\s*(\d+(?:\.\d+)?)\s*(?:oz|ounces?)$/i.exec(text);
  if (both) return normalizeWeight(Number(both[1]), Number(both[2]));

  const poundsOnly = /^(\d+(?:\.\d+)?)\s*(?:lbs?|pounds?)$/i.exec(text);
  if (poundsOnly) return normalizeWeight(Number(poundsOnly[1]), 0);

  const ouncesOnly = /^(\d+(?:\.\d+)?)\s*(?:oz|ounces?)$/i.exec(text);
  if (ouncesOnly) return normalizeWeight(0, Number(ouncesOnly[1]));

  return null;
}

/** Rounds weight UP to whole ounces so carrier labels are never underpaid. */
export function weightForCarrierInputs(weight: PackageWeight): { lbs: string; oz: string } {
  const totalWholeOz = Math.ceil(weight.lbs * 16 + weight.oz);
  return {
    lbs: String(Math.floor(totalWholeOz / 16)),
    oz: String(totalWholeOz % 16),
  };
}

/** Maps an exact package weight to Crosslister's coarse shipping tier. */
export function shippingTierFromWeight(weight: PackageWeight): ShippingTier {
  const totalOz = weight.lbs * 16 + weight.oz;
  if (totalOz < 16) return 'small';
  if (totalOz <= 80) return 'medium';
  return 'heavy';
}

export function formatWeight(weight: PackageWeight): string {
  if (weight.lbs > 0 && weight.oz > 0) return `${weight.lbs} lb ${weight.oz} oz`;
  if (weight.lbs > 0) return `${weight.lbs} lb`;
  return `${weight.oz} oz`;
}

/** Validates and rounds package dimensions (in inches) to at most 2 decimals. */
export function normalizeDimensions(length: number, width: number, height: number): PackageDimensions | null {
  if (!Number.isFinite(length) || !Number.isFinite(width) || !Number.isFinite(height)) return null;
  if (length <= 0 || width <= 0 || height <= 0) return null;
  if (length > MAX_DIMENSION_IN || width > MAX_DIMENSION_IN || height > MAX_DIMENSION_IN) return null;
  const normL = round2(length);
  const normW = round2(width);
  const normH = round2(height);
  if (normL <= 0 || normW <= 0 || normH <= 0) return null;
  return { length: normL, width: normW, height: normH };
}

/** Parses package dimensions from `{ length, width, height }` or strings like `"12x10x4"` / `"12 x 10 x 4 in"`. */
export function parseDimensions(value: unknown): PackageDimensions | null {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (isBlank(record['length']) || isBlank(record['width']) || isBlank(record['height'])) return null;
    const length = parseFiniteNumber(record['length']);
    const width = parseFiniteNumber(record['width']);
    const height = parseFiniteNumber(record['height']);
    if (length === null || width === null || height === null) return null;
    return normalizeDimensions(length, width, height);
  }
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;
  const match =
    /^(\d+(?:\.\d+)?)\s*(?:"|in(?:ches)?)?\s*(?:[x×*]|by|\s)\s*(\d+(?:\.\d+)?)\s*(?:"|in(?:ches)?)?\s*(?:[x×*]|by|\s)\s*(\d+(?:\.\d+)?)\s*(?:"|in(?:ches)?)?$/i.exec(
      text,
    );
  if (!match) return null;
  return normalizeDimensions(Number(match[1]), Number(match[2]), Number(match[3]));
}

/** Rounds each package dimension UP to whole inches for carrier rate inputs. */
export function dimensionsForCarrierInputs(dims: PackageDimensions): { length: string; width: string; height: string } {
  return {
    length: String(Math.ceil(dims.length)),
    width: String(Math.ceil(dims.width)),
    height: String(Math.ceil(dims.height)),
  };
}

export function formatDimensions(dims: PackageDimensions): string {
  return `${dims.length} x ${dims.width} x ${dims.height} in`;
}

export function fitsInStandardShoebox(dims: PackageDimensions): boolean {
  const sorted = [dims.length, dims.width, dims.height].sort((a, b) => b - a);
  return sorted[0]! <= 14 && sorted[1]! <= 10 && sorted[2]! <= 6;
}

export function isMediaItem(draft: Pick<Draft, 'title' | 'categoryHint' | 'description'>): boolean {
  const text = `${draft.categoryHint} ${draft.title}`;
  const exclusionText = text.replace(/\bbooks\s*(?:&|and)\s*magazines\b/gi, '');
  if (/\b(comics?|comic books?|magazines?|video games?)\b/i.test(exclusionText)) return false;
  return /\b(books?|textbooks?|novels?|dvds?|blu-?rays?|cds?|vinyl|records?|audiobooks?|sheet music|vhs)\b/i.test(text);
}

/**
 * Extracts a positive shipping price (or price range) from a carrier option label.
 * For ranges like `"$5.15 - $8.95"`, sorts by midpoint.
 * For single prices or Mercari discounted+strikethrough pairs like `"$7.99 $8.99 | 1 - 7 days"`, uses the first price.
 */
export function extractShippingOptionPrice(label: string): { low: number; high: number; sortPrice: number } | null {
  const rangeMatch =
    /\$\s*(\d+(?:,\d{3})*(?:\.\d{1,2})?)\s*(?:-|–|—|\bto\b)\s*\$\s*(\d+(?:,\d{3})*(?:\.\d{1,2})?)/i.exec(label);
  if (rangeMatch) {
    const low = Number(rangeMatch[1]!.replace(/,/g, ''));
    const high = Number(rangeMatch[2]!.replace(/,/g, ''));
    if (Number.isFinite(low) && Number.isFinite(high) && low > 0 && high > 0) {
      return { low: Math.min(low, high), high: Math.max(low, high), sortPrice: (low + high) / 2 };
    }
  }
  const singleMatch = /\$\s*(\d+(?:,\d{3})*(?:\.\d{1,2})?)/.exec(label);
  if (singleMatch) {
    const price = Number(singleMatch[1]!.replace(/,/g, ''));
    if (Number.isFinite(price) && price > 0) {
      return { low: price, high: price, sortPrice: price };
    }
  }
  return null;
}

/** True if a marketplace shipping service label is eligible for buyer-paid standard shipping of this item. */
export function isEligibleShippingOption(
  label: string,
  draft: Pick<Draft, 'title' | 'categoryHint' | 'description' | 'price' | 'weight'>,
  options?: { allowFlatRate?: boolean },
): boolean {
  if (
    /\b(local\s+pickup|pickup\s+only|freight|ship\s+on\s+your\s+own|no\s+shipping|free\s+shipping|seller\s+pays|international|global\s+shipping|outside\s+us)\b/i.test(
      label,
    )
  ) {
    return false;
  }
  if (/\bmedia\s+mail\b/i.test(label) && !isMediaItem(draft)) {
    return false;
  }
  if (/\bebay\s+standard\s+envelope\b/i.test(label)) {
    const totalOz = draft.weight ? draft.weight.lbs * 16 + draft.weight.oz : Infinity;
    const isCardLike = /\b(trading\s+cards?|sports\s+cards?|coins?|stamps?|postcards?)\b/i.test(
      `${draft.categoryHint} ${draft.title}`,
    );
    if (!isCardLike || draft.price > 20 || totalOz > 3) return false;
  }
  if (
    !options?.allowFlatRate &&
    /\b(flat\s+rate\s+(?:envelope|box|padded)|padded\s+flat\s+rate|regional\s+rate)\b/i.test(label)
  ) {
    return false;
  }
  return true;
}

export interface CheapestShippingPick {
  index: number;
  label: string;
  low: number;
  high: number;
  sortPrice: number;
}

/**
 * Selects the cheapest eligible priced shipping option.
 * Prefers non-flat-rate services first, falling back to flat-rate only when no regular priced option is eligible.
 */
export function pickCheapestShippingOption(
  labels: readonly string[],
  draft: Pick<Draft, 'title' | 'categoryHint' | 'description' | 'price' | 'weight'>,
): CheapestShippingPick | null {
  for (const allowFlatRate of [false, true]) {
    let best: CheapestShippingPick | null = null;
    for (let index = 0; index < labels.length; index += 1) {
      const label = labels[index]!;
      if (!isEligibleShippingOption(label, draft, { allowFlatRate })) continue;
      const price = extractShippingOptionPrice(label);
      if (!price) continue;
      if (
        !best ||
        price.sortPrice < best.sortPrice ||
        (price.sortPrice === best.sortPrice && price.low < best.low) ||
        (price.sortPrice === best.sortPrice && price.low === best.low && price.high < best.high)
      ) {
        best = { index, label, ...price };
      }
    }
    if (best) return best;
  }
  return null;
}
