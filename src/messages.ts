import path from 'node:path';
import {
  ALL_PLATFORMS,
  DEFAULT_PLATFORMS,
  formatPlatformList,
  listingPlatforms,
  PLATFORM_NAMES,
} from './platforms.ts';
import { formatDimensions, formatWeight } from './shipping.ts';
import type { Draft, Listing, Platform, PlatformState, SoldComp } from './types.ts';
import { draftAppUrl } from './urls.ts';

export function formatPrice(price: number): string {
  return `$${Number.isInteger(price) ? price : price.toFixed(2)}`;
}

/** "$45", or "$45 (eBay: $48)" when a site has its own price. */
export function formatPrices(draft: Draft, preferredOrder: readonly Platform[] = ALL_PLATFORMS): string {
  const order = [...preferredOrder, ...ALL_PLATFORMS.filter((platform) => !preferredOrder.includes(platform))];
  const own = order.flatMap((platform) => {
    const price = draft.platformPrices?.[platform];
    return price === undefined ? [] : [`${PLATFORM_NAMES[platform]}: ${formatPrice(price)}`];
  });
  return own.length > 0 ? `${formatPrice(draft.price)} (${own.join(', ')})` : formatPrice(draft.price);
}

/** Numbered as "cover <n>" and "remove photo <n>" count them. */
export function photoList(photos: string[]): string {
  return ['Photos:', ...photos.map((photo, i) => `${i + 1}. ${path.basename(photo)}${i === 0 ? ' (cover)' : ''}`)].join('\n');
}

export function listingTitle(listing: Listing): string {
  return listing.draft?.title ?? 'Untitled item';
}

export function formatCompLine(comp: SoldComp): string {
  const details = [`${formatPrice(comp.price)} sold`];
  if (comp.soldAt) details.push(comp.soldAt);
  if (comp.condition) details.push(comp.condition);
  return `eBay comp: ${comp.title} (${details.join(', ')}) ${comp.url}`;
}

export function draftMessage(
  draft: Draft,
  mode: string,
  heading = 'Draft',
  footer?: string,
  platforms: readonly Platform[] = DEFAULT_PLATFORMS,
  comp?: SoldComp,
): string {
  const rawDesc = draft.description.trim();
  const rawFlaws = draft.flaws?.trim() ?? '';
  const description =
    rawDesc && rawFlaws && !rawDesc.toLowerCase().includes(rawFlaws.toLowerCase())
      ? `${rawDesc}\n\n${rawFlaws}`
      : rawDesc || rawFlaws;
  const shippingDetails = [
    ...(draft.weight ? [formatWeight(draft.weight)] : []),
    ...(draft.dimensions ? [formatDimensions(draft.dimensions)] : []),
  ];
  const shippingLine =
    shippingDetails.length > 0 ? `Shipping: ${draft.shippingTier} (${shippingDetails.join(', ')})` : `Shipping: ${draft.shippingTier}`;
  const lines = [
    `${heading}:`,
    `Title: ${draft.title}`,
    `Price: ${formatPrices(draft, platforms)}`,
    ...(draft.quantity && draft.quantity > 1 ? [`Quantity: ${draft.quantity} (eBay)`] : []),
    `Condition: ${draft.condition}`,
    `Brand: ${draft.brand ?? 'none'}`,
    `Category: ${draft.categoryHint}`,
    shippingLine,
    ...(comp ? [formatCompLine(comp)] : []),
    ...(description ? ['', description] : []),
    '',
    ...(footer
      ? [footer]
      : [
          `Reply "go" to ${mode === 'live' ? 'publish live' : 'save as drafts'} on ${formatPlatformList(platforms)}, or "go live" / "go draft".`,
          'Edit with e.g. "price 40, shipping heavy", add more photos, or just say what to change. "cancel" to drop it.',
        ]),
  ];
  return lines.join('\n');
}

export function platformLine(platform: Platform, state: PlatformState): string {
  const labels: Record<PlatformState['status'], string> = {
    pending: 'not listed',
    queued: 'waiting for the browser',
    publishing: 'publishing',
    draft: 'draft saved',
    published: 'live',
    needs_human: 'needs you',
    error: 'failed',
    sold: 'sold',
    delisted: 'delisted',
  };
  let line = `${PLATFORM_NAMES[platform]}: ${labels[state.status]}`;
  const displayUrl = state.status === 'draft' ? draftAppUrl(platform, state.url, state.platformItemId) : state.url;
  if (displayUrl) line += ` ${displayUrl}`;
  if (state.detail) line += ` (${state.detail})`;
  if (state.update) {
    const updateLabels = { queued: 'update queued', updating: 'updating', needs_human: 'update needs you', error: 'update failed' };
    line += ` [${updateLabels[state.update.status]}${state.update.detail ? `: ${state.update.detail}` : ''}]`;
  }
  if (state.delist) line += ` [still to delist${state.delist.detail ? `: ${state.delist.detail}` : ''}]`;
  return line;
}

export function platformLines(listing: Listing, preferredOrder?: readonly Platform[]): string {
  return listingPlatforms(listing, preferredOrder)
    .map((platform) => platformLine(platform, listing.platforms[platform]!))
    .join('\n');
}

/**
 * The listing's status as the user thinks of it:
 * - an imported item is "importing", not "drafting"
 * - a listing with only saved drafts (nothing live yet) is "draft completed" or "drafts completed", not "listed"
 */
export function listingStage(listing: Listing): string {
  if (listing.status === 'drafting' && listing.importFrom) return 'importing';
  if (listing.status === 'listed') {
    const platforms = listingPlatforms(listing);
    const hasLive = platforms.some((platform) => listing.platforms[platform]?.status === 'published');
    const draftCount = platforms.filter((platform) => listing.platforms[platform]?.status === 'draft').length;
    if (!hasLive && draftCount > 0) return draftCount === 1 ? 'draft completed' : 'drafts completed';
  }
  return listing.status;
}

/** Listings the user may still want to act on. */
export function isOpen(listing: Listing): boolean {
  if (listingPlatforms(listing).some((platform) => listing.platforms[platform]?.delist || listing.platforms[platform]?.update)) return true;
  return !['sold', 'delisted', 'cancelled'].includes(listing.status);
}

/** Caps the length of a formatted status summary so long lists stay readable. */
export const MAX_STATUS_LENGTH = 3500;
/** Room kept for the "…and N more" line. */
const MORE_ROOM = 40;

export function statusMessage(
  listings: Listing[],
  queued: number,
  maxLength = MAX_STATUS_LENGTH,
  platforms: readonly Platform[] = DEFAULT_PLATFORMS,
): string {
  const open = listings.filter(isOpen);
  if (open.length === 0) {
    return `Nothing is being tracked. Upload photos, or paste a link to a listing on ${formatPlatformList(platforms, 'or')}, to start one.`;
  }
  const blocks = open.map((listing) => {
    const price = listing.draft ? ` ${formatPrices(listing.draft, platforms)}` : '';
    const title = listing.draft || !listing.importFrom ? listingTitle(listing) : listing.importFrom.url;
    return `*${title}*${price} - ${listingStage(listing)}\n${platformLines(listing, platforms)}`;
  });
  const jobs = queued > 0 ? `\n\nBrowser jobs waiting or running: ${queued}` : '';
  const full = `${open.length} tracked:\n\n${blocks.join('\n\n')}${jobs}`;
  if (full.length <= maxLength) return full;
  const budget = maxLength - jobs.length - MORE_ROOM;
  let text = `${open.length} tracked:`;
  let shown = 0;
  for (const block of blocks) {
    if (text.length + 2 + block.length > budget) break;
    text += `\n\n${block}`;
    shown += 1;
  }
  if (shown === 0) {
    // Even one listing is too long (long failure details): show what fits of it.
    text += `\n\n${blocks[0]!.slice(0, Math.max(0, budget - text.length - 3))}…`;
    shown = 1;
  }
  const more = shown < blocks.length ? `\n\n…and ${blocks.length - shown} more` : '';
  return `${text}${more}${jobs}`;
}

export function channelHelp(platforms: readonly Platform[] = DEFAULT_PLATFORMS): string {
  const sample = platforms[0] ?? 'ebay';
  const updateExamples = platforms.map((platform) => `"update ${platform}"`).join('/');
  const soldExamples = platforms.map((platform) => `"sold ${platform}"`).join(', ');
  const siteList = formatPlatformList(platforms, 'or');
  return (
    'Upload photos with an optional note to start a listing, or run "status" / "sync" / "check sales".\n' +
    `Or paste a link to one of your live ${siteList} listings to cross-list it to your other enabled site(s) (PUBLISH_MODE, or add "live" / "draft"; add "review" to check it first; add "to <site>" to pick a target; edits like "price 40" apply to the copy).\n` +
    `Listing commands: "go", "go live", "go draft", "go ${sample}", edits, "price ${sample} 48", "drop 10%", "cover 2", "remove photo 3", "update" (or ${updateExamples}), "retry", "cancel", "live <link>", ${soldExamples}, "sold", "delist" (or "delist ${sample}").`
  );
}

export const CHANNEL_HELP = channelHelp();
