import { BrowseCliError, BrowseClient, findAllNodes, findNode, findSectionNodes, parseSnapshot } from './browse-client.ts';
import type { SnapshotNode } from './browse-client.ts';
import { formatEbayDescriptionHtml, normalizeDescriptionText } from './draft.ts';
import { detectSecurityGate, makeBrowseTabGroup } from './ebay-comp.ts';
import type { BrowseCommandRunner } from './ebay-comp.ts';
import {
  DecisionsApiError,
  DecisionsRateLimitError,
  DEFAULT_DECISIONS_MIN_CONFIDENCE,
  loadImageInputPart,
} from './gemini-decisions.ts';
import type { ChoiceQuestionSpec, DecisionInputPart, DecisionsClient, NoulQuestionSpec } from './gemini-decisions.ts';
import { listingSku } from './matching.ts';
import { getPlatform } from './platforms.ts';
import {
  dimensionsForCarrierInputs,
  fitsInStandardShoebox,
  formatDimensions,
  formatWeight,
  pickCheapestShippingOption,
  weightForCarrierInputs,
} from './shipping.ts';
import { priceForPlatform } from './types.ts';
import type {
  Draft,
  Listing,
  Logger,
  Platform,
  PublishMode,
  PublishResult,
  SellerSessionResult,
  ShippingTier,
} from './types.ts';
import { listingLink } from './urls.ts';

const EBAY_ALLOWED_ORIGINS = ['ebay.com', '*.ebay.com', 'www.ebay.com'];
const MERCARI_ALLOWED_ORIGINS = ['mercari.com', '*.mercari.com', 'www.mercari.com'];
const ETSY_ALLOWED_ORIGINS = ['etsy.com', '*.etsy.com', 'www.etsy.com'];
const EBAY_PRELIST_URL = 'https://www.ebay.com/sl/prelist/home?sr=shListingsCTA';
const MERCARI_SELL_URL = 'https://www.mercari.com/sell/';
const ETSY_CREATE_URL = 'https://www.etsy.com/your/shops/me/tools/listings/create';

const UPSELL_OR_GATE_PATTERN =
  /\b(sign in|log in|verify your(?:self| identity)|two-factor|2-step|security code|captcha|robot|pardon our interruption|checking your browser|accept new terms|billing agreement|seller agreement|payout method)\b/i;

const SIGN_IN_GATE_DETAIL_PATTERN =
  /\b(sign in|log in|login|verification page|verify your(?:self| identity)|two-factor|2-step|security code|captcha|pardon our interruption|checking your browser|security measure)\b/i;

const SIGN_IN_URL_PATTERN = /\/(signin|login|auth|account\/signin|splashui\/captcha|challenge|verify|security)/i;
const SIGN_IN_TITLE_PATTERN = /\b(sign in|log in|register|verify|captcha|security measure|pardon our interruption)\b/i;

/** True when a `needs_human` detail string describes a login/verification gate rather than a listing-form issue. */
export function isSignInGateDetail(detail?: string): boolean {
  return Boolean(detail && SIGN_IN_GATE_DETAIL_PATTERN.test(detail));
}

export type DirectPublishOutcome =
  | { outcome: 'done'; result: PublishResult }
  | { outcome: 'fallback'; reason: string; draftUrl?: string; platformItemId?: string };

export interface DecisionPublisherOptions {
  decisions: DecisionsClient;
  bin?: string;
  run?: BrowseCommandRunner;
  minConfidence?: number;
  /** Attach the cover photo to Gemini Decision 2 calls for stronger visual matching (default true). */
  includeCoverPhoto?: boolean;
  /** Polite settle delay between UI transitions (ms; pass 0 in tests). */
  settleDelayMs?: number;
  log?: Logger;
}

export type DirectPublisherFn = (
  listing: Listing,
  mode: PublishMode,
  stagedPhotos: string[],
  stagedVideos?: string[],
) => Promise<DirectPublishOutcome>;

/**
 * Creates direct `browse` + `gemini-decision-2` publishers for supported marketplaces (eBay and Mercari).
 * Falls back cleanly to the OpenCode browser agent whenever layout, confidence, or free-tier quota
 * cannot be resolved deterministically.
 */
export function createDecisionPublishers(
  options: DecisionPublisherOptions,
): Partial<Record<Platform, DirectPublisherFn>> {
  return {
    ebay: (listing, mode, photos, videos) => publishEbayWithDecisions(listing, mode, photos, options, videos),
    mercari: (listing, mode, photos) => publishMercariWithDecisions(listing, mode, photos, options),
  };
}

/** Builds shared multimodal item context for Gemini Decision 2 (billed once per batched request). */
export function buildItemDecisionInput(
  listing: Listing,
  platform: Platform,
  stagedPhotos: readonly string[],
  includeCoverPhoto = true,
): DecisionInputPart[] {
  if (!listing.draft) throw new Error('Listing has no draft');
  const price = priceForPlatform(listing.draft, platform);
  const summary = {
    platform: getPlatform(platform).name,
    title: listing.draft.title,
    ...(listing.draft.description ? { description: listing.draft.description } : {}),
    priceUsd: price,
    ...(platform === 'ebay' && listing.draft.quantity && listing.draft.quantity > 1 ? { quantity: listing.draft.quantity } : {}),
    condition: listing.draft.condition,
    brand: listing.draft.brand ?? null,
    categoryHint: listing.draft.categoryHint,
    shippingTier: listing.draft.shippingTier,
    shippingTierMeaning: shippingTierDescription(listing.draft.shippingTier),
    ...(listing.draft.weight ? { weight: listing.draft.weight, weightFormatted: formatWeight(listing.draft.weight) } : {}),
    ...(listing.draft.dimensions
      ? { dimensions: listing.draft.dimensions, dimensionsFormatted: formatDimensions(listing.draft.dimensions) }
      : {}),
    flaws: listing.draft.flaws ?? null,
  };

  const parts: DecisionInputPart[] = [];
  if (includeCoverPhoto && stagedPhotos[0]) {
    const img = loadImageInputPart(stagedPhotos[0]);
    if (img) parts.push(img);
  }
  parts.push({
    type: 'text',
    text: `Item to list on ${getPlatform(platform).name} (facts only; do not invent attributes not shown here):\n${JSON.stringify(summary, null, 2)}`,
  });
  return parts;
}

function shippingTierDescription(tier: ShippingTier): string {
  if (tier === 'small') return 'small: under 1 lb (e.g. 4-15 oz, USPS Ground Advantage / First Class)';
  if (tier === 'medium') return 'medium: 1-5 lb (e.g. 2 lb standard ground shipping)';
  return 'heavy: over 5 lb (e.g. 6+ lb ground/parcel shipping)';
}

function defaultWeightForTier(tier: ShippingTier): { lbs: string; oz: string } {
  if (tier === 'small') return { lbs: '0', oz: '12' };
  if (tier === 'medium') return { lbs: '2', oz: '0' };
  return { lbs: '6', oz: '0' };
}

function shouldDeferToAgent(listing: Listing, platform: Platform): string | null {
  if (!listing.draft) return 'listing has no draft';
  const state = listing.platforms[platform];
  const preFormOnly = Boolean(
    !state?.url &&
      !state?.platformItemId &&
      (state?.preFormGate || (state?.status === 'needs_human' && isSignInGateDetail(state.detail))),
  );
  if ((!preFormOnly && (state?.attempts ?? 0) > 1) || state?.url || state?.photosDirty) {
    return 'earlier attempt or existing draft URL present; deferring duplicate check to browser agent';
  }
  return null;
}

export interface SellerSessionCheckOptions {
  bin?: string;
  run?: BrowseCommandRunner;
  log?: Logger;
}

/**
 * Checks whether the user's Chrome profile is signed in to a marketplace's seller listing page.
 * Read-only: opens a temporary tab, checks for a sign-in/verification redirect, and always closes the tab.
 */
export async function checkSellerSessionViaBrowse(
  platform: Platform,
  options: SellerSessionCheckOptions = {},
): Promise<SellerSessionResult> {
  const target =
    platform === 'ebay'
      ? { url: EBAY_PRELIST_URL, allowedOrigins: EBAY_ALLOWED_ORIGINS, label: 'eBay' }
      : platform === 'mercari'
        ? { url: MERCARI_SELL_URL, allowedOrigins: MERCARI_ALLOWED_ORIGINS, label: 'Mercari' }
        : { url: ETSY_CREATE_URL, allowedOrigins: ETSY_ALLOWED_ORIGINS, label: 'Etsy' };

  let browse: BrowseClient;
  try {
    browse = new BrowseClient({ bin: options.bin, run: options.run, log: options.log });
  } catch (error) {
    return { status: 'error', detail: error instanceof Error ? error.message : String(error) };
  }

  const tabGroup = makeBrowseTabGroup(`${platform}-auth`);
  let tab: number | string | undefined;
  try {
    const nav = await browse.navigate({
      url: target.url,
      group: tabGroup,
      allowedOrigins: target.allowedOrigins,
    });
    tab = nav.tab;
    await browse.waitFor(tab, { load: 'settle', timeout: 12_000 }).catch(() => undefined);
    const meta = await readPageMeta(browse, tab);
    const gate = detectSecurityGate({ url: meta.url, title: meta.title, bodySnippet: meta.bodySnippet, cards: [] });
    if (gate) return { status: 'needs_human', detail: gate };
    if (SIGN_IN_URL_PATTERN.test(meta.url) || SIGN_IN_TITLE_PATTERN.test(meta.title)) {
      return { status: 'needs_human', detail: `${target.label} sign-in required (${meta.title || meta.url})` };
    }
    return { status: 'signed_in' };
  } catch (error) {
    if (error instanceof BrowseCliError && error.disconnected) {
      return { status: 'error', detail: error.message };
    }
    return { status: 'error', detail: error instanceof Error ? error.message : String(error) };
  } finally {
    if (tab !== undefined) {
      const closed = await browse.closeGroup(tabGroup).catch(() => false);
      if (!closed) await browse.closeTabs([tab]).catch(() => undefined);
    }
  }
}

async function sleep(ms: number): Promise<void> {
  if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
}

async function findNodeOrSearch(
  browse: BrowseClient,
  tab: number | string,
  snap: readonly SnapshotNode[],
  role: string | readonly string[],
  namePattern: RegExp,
  findText: string,
  opts?: { requireRef?: boolean; allowDisabled?: boolean },
): Promise<SnapshotNode | undefined> {
  const found = findNode(snap, role, namePattern, opts);
  if (found) return found;
  const focused = parseSnapshot(await browse.snapshot(tab, { find: findText, context: 3, maxItems: 100 }));
  return findNode(focused, role, namePattern, opts);
}

interface PageMeta {
  url: string;
  title: string;
  bodySnippet: string;
}

const READ_PAGE_META_EXPRESSION = `(() => ({
  url: location.href,
  title: document.title || '',
  bodySnippet: (document.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 1200),
}))()`;

async function readPageMeta(browse: BrowseClient, tab: number | string): Promise<PageMeta> {
  const raw = await browse.eval<Partial<PageMeta> | null>(tab, READ_PAGE_META_EXPRESSION);
  return {
    url: typeof raw?.url === 'string' ? raw.url : '',
    title: typeof raw?.title === 'string' ? raw.title : '',
    bodySnippet: typeof raw?.bodySnippet === 'string' ? raw.bodySnippet : '',
  };
}

async function detectGateOrWall(
  meta: PageMeta,
  decisions: DecisionsClient,
  platformName: string,
  mode: PublishMode,
): Promise<string | null> {
  const deterministic = detectSecurityGate({ url: meta.url, title: meta.title, bodySnippet: meta.bodySnippet, cards: [] });
  if (deterministic) return deterministic;
  if (UPSELL_OR_GATE_PATTERN.test(`${meta.url} ${meta.title} ${meta.bodySnippet.slice(0, 600)}`)) {
    const classified = await decisions.classifyPageState(
      `URL: ${meta.url}\nTitle: ${meta.title}\nText: ${meta.bodySnippet.slice(0, 900)}`,
      platformName,
      mode,
    );
    if (classified.needsHuman) {
      return `${platformName} requires human attention (${classified.state}: ${meta.title || meta.url})`;
    }
  }
  return null;
}

/**
 * Publishes (or saves a draft) on Mercari using `browse` CLI + Gemini Decision 2.
 */
export async function publishMercariWithDecisions(
  listing: Listing,
  mode: PublishMode,
  stagedPhotos: string[],
  options: DecisionPublisherOptions,
): Promise<DirectPublishOutcome> {
  const deferReason = shouldDeferToAgent(listing, 'mercari');
  if (deferReason) return { outcome: 'fallback', reason: deferReason };
  const draft = listing.draft!;
  const price = priceForPlatform(draft, 'mercari');
  const minConfidence = options.minConfidence ?? DEFAULT_DECISIONS_MIN_CONFIDENCE;
  const settleMs = options.settleDelayMs ?? 1200;

  let browse: BrowseClient;
  try {
    browse = new BrowseClient({ bin: options.bin, run: options.run, log: options.log });
  } catch (error) {
    if (error instanceof BrowseCliError && error.disconnected) {
      return { outcome: 'done', result: { status: 'error', detail: error.message } };
    }
    return { outcome: 'fallback', reason: error instanceof Error ? error.message : String(error) };
  }

  const tabGroup = makeBrowseTabGroup('mercari-pub');
  let tab: number | string | undefined;
  let keepTabOpen = false;
  let navAttempted = false;
  let browseDisconnected = false;
  let liveSubmitClicked = false;

  try {
    const itemInput = buildItemDecisionInput(listing, 'mercari', stagedPhotos, options.includeCoverPhoto ?? true);
    navAttempted = true;
    const nav = await browse.navigate({
      url: MERCARI_SELL_URL,
      group: tabGroup,
      allowedOrigins: MERCARI_ALLOWED_ORIGINS,
    });
    tab = nav.tab;
    await browse.waitFor(tab, { load: 'settle', timeout: 12_000 }).catch(() => undefined);

    const initialMeta = await readPageMeta(browse, tab);
    const gate = await detectGateOrWall(initialMeta, options.decisions, 'Mercari', mode);
    if (gate) {
      keepTabOpen = true;
      return { outcome: 'done', result: { status: 'needs_human', detail: gate, preFormGate: true } };
    }

    let snap = parseSnapshot(await browse.snapshot(tab));

    // Dismiss onboarding / promo modal ("Got it") if present.
    const gotIt = findNode(snap, 'button', /^got it$/i);
    if (gotIt?.ref) {
      await browse.click(tab, { ref: gotIt.ref }).catch(() => undefined);
      await sleep(Math.min(settleMs, 600));
      snap = parseSnapshot(await browse.snapshot(tab));
    }

    // 1. Upload all photos in one shot and poll for thumbnails (multi-photo uploads can take >2.4s).
    if (stagedPhotos.length > 0) {
      try {
        await browse.upload(tab, { selector: 'input[type=file]', files: stagedPhotos, timeout: 30_000 });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return { outcome: 'fallback', reason: `Mercari photo upload via selector failed (${msg})` };
      }
      await sleep(settleMs * 2);
      snap = parseSnapshot(await browse.snapshot(tab));
      let hasThumb = hasMercariPhotoThumbnail(snap);
      if (!hasThumb) {
        const pollWaitMs = settleMs > 0 ? Math.max(settleMs, 1500) : 0;
        for (let poll = 0; poll < 5 && !hasThumb; poll += 1) {
          await sleep(pollWaitMs);
          snap = parseSnapshot(await browse.snapshot(tab));
          hasThumb = hasMercariPhotoThumbnail(snap);
        }
      }
      if (!hasThumb) {
        const domHasThumb = await browse
          .eval<boolean>(
            tab,
            `(() => Boolean(document.querySelector('[data-testid*="Thumbnail"] img, [data-testid*="Photo"] img, img[src*="mercari.com"], img[src*="mercdn.net"]')))()`,
          )
          .catch(() => false);
        hasThumb = Boolean(domHasThumb);
      }
      if (!hasThumb) {
        return { outcome: 'fallback', reason: 'Mercari photo thumbnails did not appear after upload' };
      }
    }

    // 2. Fill Title (and Description only if present).
    const titleBox = findNode(snap, 'textbox', /^title$/i);
    if (!titleBox?.ref) {
      return { outcome: 'fallback', reason: 'Mercari Title textbox not found in snapshot' };
    }
    const descBox = findNode(snap, 'textbox', /^description$/i);
    const descText = composeDescription(draft);
    const fillFields: { ref: string; value: string }[] = [{ ref: titleBox.ref, value: draft.title }];
    if (descBox?.ref && descText) {
      fillFields.push({ ref: descBox.ref, value: descText });
    }
    await browse.fill(tab, { fields: fillFields });
    await sleep(settleMs);
    snap = parseSnapshot(await browse.snapshot(tab));

    // 3. Batch initial form decisions in ONE Gemini Decision 2 call (condition + category check + suggested brand + shipping check).
    const conditionRadios = findSectionNodes(snap, 'radiogroup', /^condition$/i).filter(
      (n) => n.role === 'radio' && Boolean(n.ref),
    );
    const conditionOptions = conditionRadios.length > 0
      ? conditionRadios
      : findAllNodes(snap, 'radio', { namePattern: /\b(new|like new|good|fair|poor)\b/i });
    if (conditionOptions.length === 0) {
      return { outcome: 'fallback', reason: 'Mercari condition radio options not found' };
    }

    const categoryButton = findNode(snap, 'button', />/);
    const suggestedBrandBoxes = findAllNodes(snap, 'checkbox').filter(
      (n) => !/select\s*all|free\s*shipping|smart\s*pricing/i.test(n.name) && n.name.length > 0,
    );
    const shippingBox = findNode(snap, 'textbox', /selectshipping/i, { requireRef: false });
    const shippingMetaLine = snap.find((n) => n.role === 'p' && /\b(up to|lb|oz|buyer pays)\b/i.test(n.name))?.name ?? '';
    const shippingSelected =
      Boolean(shippingBox?.value) && !/add title and category/i.test(shippingBox?.value ?? '');
    const hasExactShipping = Boolean(draft.weight || draft.dimensions);

    const choiceSpecs: ChoiceQuestionSpec[] = [
      {
        id: 'condition',
        instructions: `Select the Mercari condition radio that best matches condition "${draft.condition}"${draft.flaws ? ` with flaws "${draft.flaws}"` : ''}.`,
        options: conditionOptions.map((n) => n.name),
      },
    ];
    if (draft.brand && suggestedBrandBoxes.length > 0) {
      choiceSpecs.push({
        id: 'suggested_brand',
        instructions: `If the item's brand "${draft.brand}" matches one of these suggested Mercari brand checkboxes, choose it; otherwise pick none.`,
        options: suggestedBrandBoxes.map((n) => n.name),
        noneOption: { label: 'None of these', description: 'Brand is not listed among the suggested checkboxes; search manually instead.' },
      });
    }

    const noulSpecs: NoulQuestionSpec[] = [];
    if (categoryButton) {
      noulSpecs.push({
        id: 'category_ok',
        instructions: `Mercari auto-selected the category "${categoryButton.name}". Does this reasonably match the item and categoryHint "${draft.categoryHint}"?`,
      });
    }
    if (shippingSelected && !hasExactShipping) {
      noulSpecs.push({
        id: 'shipping_ok',
        instructions: `Mercari auto-selected shipping "${shippingBox!.value}${shippingMetaLine ? ` (${shippingMetaLine})` : ''}". Is this an appropriate standard prepaid shipping option for shippingTier "${draft.shippingTier}" (${shippingTierDescription(draft.shippingTier)})?`,
      });
    }

    const batch = await options.decisions.batchDecide(itemInput, choiceSpecs, noulSpecs);

    // 4. Apply Condition.
    const condChoice = batch.choices['condition'];
    if (!condChoice || condChoice.selectedIndex === null || condChoice.confidence < minConfidence) {
      return {
        outcome: 'fallback',
        reason: `Low confidence selecting Mercari condition (${condChoice?.confidence.toFixed(2) ?? '0'})`,
      };
    }
    const chosenCond = conditionOptions[condChoice.selectedIndex]!;
    if (!chosenCond.checked && chosenCond.ref) {
      await browse.click(tab, { ref: chosenCond.ref });
    }

    // 5. Handle Category before Brand when missing or rejected by Gemini Decision 2.
    let categoryChanged = false;
    let needsCategoryPick = !categoryButton || Boolean(batch.nouls['category_ok'] && !batch.nouls['category_ok'].yes);
    let activeCategoryButton = categoryButton;

    // Mercari often auto-selects a category asynchronously while step 3-4 ran; re-check before clicking a stale ref.
    if (!activeCategoryButton) {
      snap = parseSnapshot(await browse.snapshot(tab));
      const lateCategoryButton = findNode(snap, 'button', />/);
      if (lateCategoryButton) {
        activeCategoryButton = lateCategoryButton;
        const lateCheck = await options.decisions.batchDecide(itemInput, [], [
          {
            id: 'category_ok',
            instructions: `Mercari auto-selected the category "${lateCategoryButton.name}". Does this reasonably match the item and categoryHint "${draft.categoryHint}"?`,
          },
        ]);
        needsCategoryPick = Boolean(lateCheck.nouls['category_ok'] && !lateCheck.nouls['category_ok'].yes);
      }
    }

    if (needsCategoryPick) {
      let catTrigger = activeCategoryButton ?? findNode(snap, ['button', 'combobox'], /category/i);
      if (!catTrigger?.ref) {
        return { outcome: 'fallback', reason: 'Mercari category selector not found' };
      }
      try {
        await browse.click(tab, { ref: catTrigger.ref });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (!/stale/i.test(msg)) throw error;
        snap = parseSnapshot(await browse.snapshot(tab));
        const refreshedAuto = findNode(snap, 'button', />/);
        if (refreshedAuto && !activeCategoryButton) {
          const lateCheck = await options.decisions.batchDecide(itemInput, [], [
            {
              id: 'category_ok',
              instructions: `Mercari auto-selected the category "${refreshedAuto.name}". Does this reasonably match the item and categoryHint "${draft.categoryHint}"?`,
            },
          ]);
          if (!lateCheck.nouls['category_ok'] || lateCheck.nouls['category_ok'].yes) {
            needsCategoryPick = false;
          }
        }
        if (needsCategoryPick) {
          catTrigger = refreshedAuto ?? findNode(snap, ['button', 'combobox'], /category/i);
          if (!catTrigger?.ref) {
            return { outcome: 'fallback', reason: 'Mercari category selector not found' };
          }
          await browse.click(tab, { ref: catTrigger.ref });
        }
      }
      if (needsCategoryPick) {
        await sleep(settleMs);
        const pickedCategory = await walkMercariCategoryPicker(
          browse,
          tab,
          options.decisions,
          itemInput,
          draft,
          minConfidence,
          settleMs,
          options.log,
        );
        if (!pickedCategory) {
          return { outcome: 'fallback', reason: 'Could not confidently select Mercari category' };
        }
        categoryChanged = true;
        await sleep(Math.min(settleMs, 800));
        snap = parseSnapshot(await browse.snapshot(tab));
      }
    }

    // 6. Handle Brand (re-evaluated against refreshed suggestions if category changed).
    if (draft.brand) {
      const brandLower = draft.brand.trim().toLowerCase();
      if (categoryChanged) {
        const freshBrandBoxes = findAllNodes(snap, 'checkbox').filter(
          (n) => !/select\s*all|free\s*shipping|smart\s*pricing/i.test(n.name) && n.name.length > 0,
        );
        const exactMatch = freshBrandBoxes.find((n) => n.name.trim().toLowerCase() === brandLower);
        if (exactMatch) {
          if (!exactMatch.checked && exactMatch.ref) await browse.click(tab, { ref: exactMatch.ref });
        } else {
          await searchMercariBrandAutocomplete(browse, tab, snap, options.decisions, itemInput, draft.brand, minConfidence, settleMs);
        }
      } else {
        const exactChecked = suggestedBrandBoxes.find(
          (n) => n.checked && n.name.trim().toLowerCase() === brandLower,
        );
        const brandPick = batch.choices['suggested_brand'];
        if (exactChecked) {
          // Already selected.
        } else if (brandPick && brandPick.selectedIndex !== null && brandPick.confidence >= minConfidence) {
          const box = suggestedBrandBoxes[brandPick.selectedIndex]!;
          if (!box.checked && box.ref) await browse.click(tab, { ref: box.ref });
        } else {
          await searchMercariBrandAutocomplete(browse, tab, snap, options.decisions, itemInput, draft.brand, minConfidence, settleMs);
        }
      }
    } else {
      const noBrand = findNode(snap, 'checkbox', /no brand/i);
      if (noBrand?.ref && !noBrand.checked) await browse.click(tab, { ref: noBrand.ref });
    }

    // Refresh snapshot after brand/category.
    await sleep(Math.min(settleMs, 800));
    snap = parseSnapshot(await browse.snapshot(tab));

    // 7. Handle Shipping if exact measurements are given, or if not selected / rejected (re-check if category changed).
    const latestShippingBox = findNode(snap, 'textbox', /selectshipping/i);
    const latestShippingMetaLine = snap.find((n) => n.role === 'p' && /\b(up to|lb|oz|buyer pays)\b/i.test(n.name))?.name ?? '';
    const latestShippingSelected =
      Boolean(latestShippingBox?.value) && !/add title and category/i.test(latestShippingBox?.value ?? '');
    let shippingRejected = Boolean(batch.nouls['shipping_ok'] && !batch.nouls['shipping_ok'].yes);
    if (!hasExactShipping && categoryChanged && latestShippingSelected) {
      const recheck = await options.decisions.batchDecide(itemInput, [], [
        {
          id: 'shipping_ok',
          instructions: `Mercari auto-selected shipping "${latestShippingBox!.value}${latestShippingMetaLine ? ` (${latestShippingMetaLine})` : ''}". Is this an appropriate standard prepaid shipping option for shippingTier "${draft.shippingTier}" (${shippingTierDescription(draft.shippingTier)})?`,
        },
      ]);
      shippingRejected = Boolean(recheck.nouls['shipping_ok'] && !recheck.nouls['shipping_ok'].yes);
    }
    const needsShipping = hasExactShipping || !latestShippingSelected || shippingRejected;
    if (needsShipping && latestShippingBox?.ref) {
      const ok = await configureMercariShipping(
        browse,
        tab,
        latestShippingBox.ref,
        options.decisions,
        itemInput,
        draft,
        minConfidence,
        settleMs,
        options.log,
      );
      if (!ok) {
        return { outcome: 'fallback', reason: 'Could not configure Mercari shipping label automatically' };
      }
      snap = parseSnapshot(await browse.snapshot(tab));
    }

    // 8. Fill Price (React input: fill, then fallback to click + select-all + type).
    const priceBox = findNode(snap, 'textbox', /min \$|price/i);
    if (!priceBox?.ref) {
      return { outcome: 'fallback', reason: 'Mercari price textbox not found' };
    }
    const priceStr = String(price);
    await browse.click(tab, { ref: priceBox.ref });
    await browse.press(tab, { ref: priceBox.ref, key: 'ControlOrMeta+A' });
    await browse.press(tab, { ref: priceBox.ref, key: 'Backspace' });
    await browse.type(tab, { ref: priceBox.ref, text: priceStr });
    await sleep(Math.min(settleMs, 800));

    // 9. Turn Smart Pricing OFF (rule: no automatic price drops).
    snap = parseSnapshot(await browse.snapshot(tab));
    const smartOnBtn = findNode(snap, 'button', /^on$/i);
    if (smartOnBtn?.ref) {
      await browse.click(tab, { ref: smartOnBtn.ref });
      await sleep(Math.min(settleMs, 600));
      const confirmSnap = parseSnapshot(await browse.snapshot(tab));
      const turnOffBtn = findNode(confirmSnap, 'button', /^turn off$/i);
      if (turnOffBtn?.ref) {
        await browse.click(tab, { ref: turnOffBtn.ref });
        await sleep(Math.min(settleMs, 600));
      }
      snap = parseSnapshot(await browse.snapshot(tab));
    }

    // 10. Submit ("Save draft" or "List").
    const submitPattern = mode === 'live' ? /^list$/i : /^save draft$/i;
    const submitBtn = findNode(snap, 'button', submitPattern);
    if (!submitBtn?.ref) {
      return { outcome: 'fallback', reason: `Mercari ${mode === 'live' ? 'List' : 'Save draft'} button not found or disabled` };
    }

    if (mode === 'live') {
      const preSubmitMeta = await readPageMeta(browse, tab);
      const preCheck = await options.decisions.classifyPageState(
        `URL: ${preSubmitMeta.url}\nTitle: ${preSubmitMeta.title}\nText: ${preSubmitMeta.bodySnippet}`,
        'Mercari',
        mode,
      );
      if (preCheck.needsHuman) {
        keepTabOpen = true;
        return { outcome: 'done', result: { status: 'needs_human', detail: `Mercari requires human attention (${preCheck.state})` } };
      }
      if (preCheck.hasBlockingError) {
        return { outcome: 'fallback', reason: 'Mercari form shows a validation error before listing' };
      }
      liveSubmitClicked = true;
    }

    await browse.click(tab, { ref: submitBtn.ref });
    await sleep(settleMs * 2);
    await browse.waitFor(tab, { load: 'settle', timeout: 15_000 }).catch(() => undefined);

    const postMeta = await readPageMeta(browse, tab);
    const postGate = await detectGateOrWall(postMeta, options.decisions, 'Mercari', mode);
    if (postGate) {
      keepTabOpen = true;
      return { outcome: 'done', result: { status: 'needs_human', detail: postGate } };
    }

    if (mode === 'draft') {
      const postSnap = parseSnapshot(await browse.snapshot(tab));
      const onDraftsPage = /\/mypage\/listings\/draft/i.test(postMeta.url) || /\/sell\/draft\//i.test(postMeta.url);
      const titleSnippet = draft.title.slice(0, 24);
      const savedRow = postSnap.find((n) => n.name.includes(titleSnippet));
      if (onDraftsPage || savedRow) {
        let draftUrl = postMeta.url && postMeta.url !== MERCARI_SELL_URL ? postMeta.url : undefined;
        if (/\/mypage\/listings\/draft/i.test(postMeta.url)) {
          const foundDraftHref = await browse
            .eval<string | null>(
              tab,
              `(() => {
                const snippet = ${JSON.stringify(titleSnippet.toLowerCase())};
                const links = [...document.querySelectorAll('a[href*="/sell/draft/"]')];
                const match = links.find((a) => (a.textContent || '').toLowerCase().includes(snippet));
                return match?.href ?? null;
              })()`,
            )
            .catch(() => null);
          if (typeof foundDraftHref === 'string' && foundDraftHref.includes('/sell/draft/')) {
            draftUrl = foundDraftHref;
          }
        }
        return {
          outcome: 'done',
          result: {
            status: 'draft',
            ...(draftUrl ? { url: draftUrl } : {}),
            detail: 'Saved Mercari draft via Gemini Decision 2 + browse',
          },
        };
      }
      const postClass = await options.decisions.classifyPageState(
        `URL: ${postMeta.url}\nTitle: ${postMeta.title}\nText: ${postMeta.bodySnippet}`,
        'Mercari',
        'draft',
      );
      if (postClass.state === 'draft_saved' && postClass.stateConfidence >= minConfidence) {
        return {
          outcome: 'done',
          result: { status: 'draft', url: postMeta.url || undefined, detail: 'Saved Mercari draft via Gemini Decision 2 + browse' },
        };
      }
      return { outcome: 'fallback', reason: `Mercari draft save could not be confirmed (${postClass.state})` };
    }

    // Live mode verification.
    const directLink = listingLink(postMeta.url);
    if (directLink?.platform === 'mercari') {
      return {
        outcome: 'done',
        result: {
          status: 'published',
          url: directLink.url,
          platformItemId: directLink.platformItemId,
          detail: 'Published on Mercari via Gemini Decision 2 + browse',
        },
      };
    }

    const postClass = await options.decisions.classifyPageState(
      `URL: ${postMeta.url}\nTitle: ${postMeta.title}\nText: ${postMeta.bodySnippet}`,
      'Mercari',
      'live',
    );
    if (postClass.state === 'published_live' && postClass.stateConfidence >= minConfidence) {
      // Try finding an /item/m... link on the confirmation page.
      const itemHref = await browse
        .eval<string | null>(tab, `document.querySelector('a[href*="/item/m"]')?.href ?? null`)
        .catch(() => null);
      const found = itemHref ? listingLink(itemHref) : undefined;
      return {
        outcome: 'done',
        result: {
          status: 'published',
          ...(found?.platform === 'mercari' ? { url: found.url, platformItemId: found.platformItemId } : {}),
          detail: 'Published on Mercari via Gemini Decision 2 + browse',
        },
      };
    }

    keepTabOpen = true;
    return {
      outcome: 'done',
      result: {
        status: 'needs_human',
        detail: `Clicked Mercari List but could not confirm live status (${postClass.state}). Check the open tab before retrying.`,
      },
    };
  } catch (error) {
    if (error instanceof BrowseCliError && error.disconnected) browseDisconnected = true;
    return handlePublisherError(error, 'Mercari', liveSubmitClicked, undefined, () => {
      keepTabOpen = true;
    });
  } finally {
    if (!keepTabOpen && !browseDisconnected && navAttempted) {
      const closed = await browse.closeGroup(tabGroup);
      if (!closed && tab !== undefined) {
        await browse.closeTab(tab);
      }
    }
  }
}

async function searchMercariBrandAutocomplete(
  browse: BrowseClient,
  tab: number | string,
  snap: readonly SnapshotNode[],
  decisions: DecisionsClient,
  itemInput: DecisionInputPart[],
  brand: string,
  minConfidence: number,
  settleMs: number,
): Promise<void> {
  const brandInput = findNode(snap, 'textbox', /select brand/i);
  if (!brandInput?.ref) return;
  await browse.fill(tab, { ref: brandInput.ref, value: brand });
  await sleep(settleMs);
  const brandSnap = parseSnapshot(await browse.snapshot(tab));
  const brandOpts = findAllNodes(brandSnap, 'option');
  if (brandOpts.length > 0) {
    const brandRes = await decisions.batchDecide(itemInput, [
      {
        id: 'brand_option',
        instructions: `Pick the autocomplete brand option that best matches "${brand}", or none if unrelated.`,
        options: brandOpts.map((n) => n.name),
        noneOption: { label: 'No match', description: 'None of these options match the item brand.' },
      },
    ]);
    const picked = brandRes.choices['brand_option'];
    if (picked && picked.selectedIndex !== null && picked.confidence >= minConfidence) {
      await browse.click(tab, { ref: brandOpts[picked.selectedIndex]!.ref! });
      return;
    }
  }
  // Dismiss the brand autocomplete dropdown before clicking "No brand / Not sure" so options don't intercept clicks.
  await browse.press(tab, { key: 'Escape' }).catch(() => undefined);
  await browse.fill(tab, { ref: brandInput.ref, value: '' }).catch(() => undefined);
  await browse.press(tab, { ref: brandInput.ref, key: 'Tab' }).catch(() => undefined);
  await sleep(Math.min(settleMs, 400));
  const dismissedSnap = parseSnapshot(await browse.snapshot(tab));
  const noBrand = findNode(dismissedSnap, 'checkbox', /no brand/i);
  if (noBrand?.ref && !noBrand.checked) await browse.click(tab, { ref: noBrand.ref });
}

const CATEGORY_SEARCH_STOP_WORDS = new Set([
  'home',
  'other',
  'items',
  'supplies',
  'accessories',
  'goods',
  'products',
  'men',
  'women',
  'kids',
  'vintage',
  'collectibles',
  'general',
  'misc',
  'miscellaneous',
  'and',
  'the',
  'for',
]);

function hasMercariPhotoThumbnail(snap: readonly SnapshotNode[]): boolean {
  return Boolean(
    findNode(snap, 'button', /thumbnail|remove.*photo|delete.*photo|edit.*photo/i, { requireRef: false }) ??
      findNode(snap, 'img', /photo|thumbnail|preview|uploaded/i, { requireRef: false }),
  );
}

/**
 * When selecting from many sibling options (e.g. 10+ categories or eBay "Type" values), probability mass
 * splits across close synonyms. Allow a slightly lower top-1 floor when the model did not pick `noneOption`.
 */
function effectiveMinConfidence(minConfidence: number, optionCount: number): number {
  return optionCount >= 6 ? Math.min(minConfidence, 0.45) : minConfidence;
}

function mercariCategorySearchTerms(draft: Draft): string[] {
  const parts = draft.categoryHint
    .split(/[>\/|]/)
    .map((s) => s.trim())
    .filter(Boolean);
  const candidates: string[] = [];
  if (parts.length > 0) candidates.push(parts[parts.length - 1]!);
  if (parts.length > 1) candidates.push(parts[parts.length - 2]!);
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const words = parts[i]!.match(/[\p{L}\p{N}]+/gu) ?? [];
    for (const word of words) {
      if (word.length >= 4 && !CATEGORY_SEARCH_STOP_WORDS.has(word.toLowerCase())) {
        candidates.push(word);
      }
    }
  }
  // Fall back to significant words from the title when categoryHint yields few terms.
  const titleWords = draft.title.match(/[\p{L}\p{N}]+/gu) ?? [];
  for (const word of titleWords) {
    if (word.length >= 4 && !CATEGORY_SEARCH_STOP_WORDS.has(word.toLowerCase())) {
      candidates.push(word);
    }
  }
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const term of candidates) {
    const key = term.toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    terms.push(term);
    if (terms.length >= 4) break;
  }
  return terms;
}

async function walkMercariCategoryPicker(
  browse: BrowseClient,
  tab: number | string,
  decisions: DecisionsClient,
  itemInput: DecisionInputPart[],
  draft: Draft,
  minConfidence: number,
  settleMs: number,
  log?: Logger,
): Promise<boolean> {
  let snap = parseSnapshot(await browse.snapshot(tab));
  let dialogNodes = findSectionNodes(snap, 'dialog', /.*/);
  let scope = dialogNodes.length > 0 ? dialogNodes : snap;

  // Phase 1: Use the built-in category searchbox when available.
  let searchBox = findNode(scope, 'searchbox', /search categor/i) ?? findNode(scope, 'searchbox', /.*/);
  if (searchBox?.ref) {
    let enteredSubmenu = false;
    for (const term of mercariCategorySearchTerms(draft)) {
      if (!searchBox?.ref) break;
      await browse.fill(tab, { ref: searchBox.ref, value: term });
      await sleep(Math.min(settleMs, 800));
      snap = parseSnapshot(await browse.snapshot(tab));
      dialogNodes = findSectionNodes(snap, 'dialog', /.*/);
      scope = dialogNodes.length > 0 ? dialogNodes : snap;
      searchBox = findNode(scope, 'searchbox', /search categor/i) ?? findNode(scope, 'searchbox', /.*/);
      const results = findAllNodes(scope, ['button', 'option', 'listitem']).filter(
        (n) => Boolean(n.ref) && n.name.length > 1 && !/^(close|back|cancel|done|save|clear|skip)/i.test(n.name),
      );
      if (results.length === 0) continue;
      const res = await decisions.batchDecide(itemInput, [
        {
          id: 'category_search',
          instructions: `Choose the Mercari category search result that best matches "${draft.title}" (categoryHint: "${draft.categoryHint}"), or none if unrelated.`,
          options: results.map((n) => n.name),
          noneOption: { label: 'None match', description: 'None of these search results fit the item.' },
        },
      ]);
      const pick = res.choices['category_search'];
      const threshold = effectiveMinConfidence(minConfidence, results.length);
      if (pick && pick.selectedIndex !== null && pick.confidence >= threshold) {
        await browse.click(tab, { ref: results[pick.selectedIndex]!.ref! });
        await sleep(Math.min(settleMs, 800));
        const after = parseSnapshot(await browse.snapshot(tab));
        if (!findNode(after, 'dialog', /.*/, { requireRef: false })) return true;
        enteredSubmenu = true;
        break;
      }
    }
    if (!enteredSubmenu) {
      const clearBtn = findNode(scope, 'button', /^clear/i);
      if (clearBtn?.ref) {
        await browse.click(tab, { ref: clearBtn.ref }).catch(() => undefined);
      } else if (searchBox?.ref) {
        await browse.fill(tab, { ref: searchBox.ref, value: '' }).catch(() => undefined);
      }
      await sleep(Math.min(settleMs, 600));
    }
  }

  // Phase 2: Tree walk with 1-step backtracking.
  const visitedDeadEnds = new Set<string>();
  let backtracked = false;
  let lastBranch: string | null = null;
  for (let depth = 0; depth < 6; depth += 1) {
    const stepSnap = parseSnapshot(await browse.snapshot(tab));
    const stepDialog = findSectionNodes(stepSnap, 'dialog', /.*/);
    const stepScope = stepDialog.length > 0 ? stepDialog : stepSnap;
    const backBtn = findNode(stepScope, 'button', /^back$/i);
    const options = findAllNodes(stepScope, ['button', 'option', 'listitem']).filter(
      (n) =>
        Boolean(n.ref) &&
        n.name.length > 1 &&
        !/^(close|back|cancel|done|save|clear|skip)/i.test(n.name) &&
        !visitedDeadEnds.has(n.name.trim().toLowerCase()),
    );
    if (options.length === 0) {
      if (backBtn?.ref && !backtracked && lastBranch) {
        visitedDeadEnds.add(lastBranch);
        lastBranch = null;
        backtracked = true;
        await browse.click(tab, { ref: backBtn.ref });
        await sleep(Math.min(settleMs, 800));
        continue;
      }
      return depth > 0 && !findNode(stepSnap, 'dialog', /.*/, { requireRef: false });
    }
    const res = await decisions.batchDecide(itemInput, [
      {
        id: 'category_step',
        instructions: `Choose the Mercari category option that best matches "${draft.title}" (categoryHint: "${draft.categoryHint}").`,
        options: options.map((n) => n.name),
        ...(backBtn?.ref
          ? {
              noneOption: {
                label: 'None match; go back',
                description: 'None of these options fit the item; backtrack to parent category.',
              },
            }
          : {}),
      },
    ]);
    const pick = res.choices['category_step'];
    const threshold = effectiveMinConfidence(minConfidence, options.length);
    if (!pick || pick.selectedIndex === null || pick.confidence < threshold) {
      if (backBtn?.ref && !backtracked && lastBranch) {
        visitedDeadEnds.add(lastBranch);
        lastBranch = null;
        backtracked = true;
        await browse.click(tab, { ref: backBtn.ref });
        await sleep(Math.min(settleMs, 800));
        continue;
      }
      // If we are already inside a parent category and an "Other" subcategory exists, pick it rather than failing.
      const otherOption = backBtn?.ref ? options.find((n) => /^other\b/i.test(n.name.trim())) : undefined;
      if (otherOption?.ref) {
        log?.(`mercari category: low confidence at depth ${depth}; selecting "${otherOption.name}"`);
        await browse.click(tab, { ref: otherOption.ref });
        await sleep(Math.min(settleMs, 800));
        const after = parseSnapshot(await browse.snapshot(tab));
        if (!findNode(after, 'dialog', /.*/, { requireRef: false })) return true;
        continue;
      }
      log?.(
        `mercari category: rejected at depth ${depth} (selected=${pick?.selectedIndex ?? 'none'}, conf=${pick?.confidence.toFixed(2) ?? '0'}, options=${options.length})`,
      );
      return false;
    }
    const chosen = options[pick.selectedIndex]!;
    lastBranch = chosen.name.trim().toLowerCase();
    await browse.click(tab, { ref: chosen.ref! });
    await sleep(Math.min(settleMs, 800));
    const after = parseSnapshot(await browse.snapshot(tab));
    if (!findNode(after, 'dialog', /.*/, { requireRef: false })) return true;
  }
  const finalSnap = parseSnapshot(await browse.snapshot(tab));
  const closeBtn = findNode(finalSnap, 'button', /^(close|done|save)$/i);
  if (closeBtn?.ref) await browse.click(tab, { ref: closeBtn.ref }).catch(() => undefined);
  return true;
}

async function configureMercariShipping(
  browse: BrowseClient,
  tab: number | string,
  shippingRef: string,
  decisions: DecisionsClient,
  itemInput: DecisionInputPart[],
  draft: Draft,
  minConfidence: number,
  settleMs: number,
  log?: Logger,
): Promise<boolean> {
  await browse.click(tab, { ref: shippingRef });
  await sleep(settleMs);
  let snap = parseSnapshot(await browse.snapshot(tab));

  const gotIt = findNode(snap, 'button', /^got it$/i);
  if (gotIt?.ref) {
    await browse.click(tab, { ref: gotIt.ref });
    await sleep(Math.min(settleMs, 600));
    snap = parseSnapshot(await browse.snapshot(tab));
  }

  // If clicking SelectShipping only dismissed an overlay, click it again to open the modal.
  if (!findNode(snap, 'dialog', /.*/, { requireRef: false })) {
    const reopen = findNode(snap, 'textbox', /selectshipping/i);
    if (reopen?.ref) {
      await browse.click(tab, { ref: reopen.ref });
      await sleep(settleMs);
      snap = parseSnapshot(await browse.snapshot(tab));
    }
  }

  let dialogNodes = findSectionNodes(snap, 'dialog', /.*/);
  let scope = dialogNodes.length > 0 ? dialogNodes : snap;

  let weightFilled = false;
  let dimsFilled = false;

  // Walk up to 4 shipping modal steps (e.g. payer/method -> weight -> dimensions -> carriers).
  for (let step = 0; step < 4; step += 1) {
    // Select buyer-paid Mercari prepaid label if the modal asks who pays or how to ship.
    const buyerPaysRadio = findNode(scope, ['radio', 'button'], /buyer\s+pays/i);
    if (buyerPaysRadio?.ref && buyerPaysRadio.role === 'radio' && !buyerPaysRadio.checked) {
      await browse.click(tab, { ref: buyerPaysRadio.ref });
      await sleep(Math.min(settleMs, 500));
      snap = parseSnapshot(await browse.snapshot(tab));
      dialogNodes = findSectionNodes(snap, 'dialog', /.*/);
      scope = dialogNodes.length > 0 ? dialogNodes : snap;
    }
    const prepaidRadio = findNode(scope, 'radio', /^(?:mercariShipping|mercari\s+prepaid)/i);
    if (prepaidRadio?.ref && !prepaidRadio.checked) {
      await browse.click(tab, { ref: prepaidRadio.ref });
      await sleep(Math.min(settleMs, 500));
      snap = parseSnapshot(await browse.snapshot(tab));
      dialogNodes = findSectionNodes(snap, 'dialog', /.*/);
      scope = dialogNodes.length > 0 ? dialogNodes : snap;
    }

    let filledThisStep = false;
    const weightBoxes = findMercariWeightBoxes(scope);
    const hasWeightPair = weightBoxes.length >= 2 && !weightFilled;
    if (hasWeightPair) {
      const w = draft.weight ? weightForCarrierInputs(draft.weight) : defaultWeightForTier(draft.shippingTier);
      await browse.fill(tab, {
        fields: [
          { ref: weightBoxes[0]!.ref!, value: w.lbs },
          { ref: weightBoxes[1]!.ref!, value: w.oz },
        ],
      });
      weightFilled = true;
      filledThisStep = true;
    }

    const weightRefs = new Set(weightBoxes.map((n) => n.ref).filter(Boolean));
    let yesNoHandled = false;

    if (draft.dimensions && !dimsFilled) {
      let dimBoxes = findPackageDimensionBoxes(scope, weightRefs);
      if (!dimBoxes) {
        const revealBtn = findNode(
          scope,
          ['checkbox', 'button', 'link'],
          /dimension|package size|measure|custom size/i,
        );
        if (revealBtn?.ref && !revealBtn.checked) {
          await browse.click(tab, { ref: revealBtn.ref });
          await sleep(Math.min(settleMs, 600));
          snap = parseSnapshot(await browse.snapshot(tab));
          dialogNodes = findSectionNodes(snap, 'dialog', /.*/);
          scope = dialogNodes.length > 0 ? dialogNodes : snap;
          dimBoxes = findPackageDimensionBoxes(scope, weightRefs);
        }
      }
      if (!dimBoxes) {
        const yesRadio = findNode(scope, 'radio', /^yes$/i);
        const noRadio = findNode(scope, 'radio', /^no$/i);
        if (yesRadio && noRadio) {
          const contextText = scopeTextAround(scope, yesRadio);
          if (/shoebox/i.test(contextText)) {
            const target = fitsInStandardShoebox(draft.dimensions) ? yesRadio : noRadio;
            if (target.ref && !target.checked) await browse.click(tab, { ref: target.ref });
            yesNoHandled = true;
            await sleep(Math.min(settleMs, 600));
            snap = parseSnapshot(await browse.snapshot(tab));
            dialogNodes = findSectionNodes(snap, 'dialog', /.*/);
            scope = dialogNodes.length > 0 ? dialogNodes : snap;
            dimBoxes = findPackageDimensionBoxes(scope, weightRefs);
          } else if (/dimension/i.test(contextText)) {
            if (yesRadio.ref && !yesRadio.checked) await browse.click(tab, { ref: yesRadio.ref });
            yesNoHandled = true;
            await sleep(Math.min(settleMs, 600));
            snap = parseSnapshot(await browse.snapshot(tab));
            dialogNodes = findSectionNodes(snap, 'dialog', /.*/);
            scope = dialogNodes.length > 0 ? dialogNodes : snap;
            dimBoxes = findPackageDimensionBoxes(scope, weightRefs);
          }
        }
      }
      if (dimBoxes) {
        const d = dimensionsForCarrierInputs(draft.dimensions);
        await browse.fill(tab, {
          fields: [
            { ref: dimBoxes.length.ref!, value: d.length },
            { ref: dimBoxes.width.ref!, value: d.width },
            { ref: dimBoxes.height.ref!, value: d.height },
          ],
        });
        dimsFilled = true;
        filledThisStep = true;
      }
    }

    if (!yesNoHandled) {
      const yesRadio = findNode(scope, 'radio', /^yes$/i);
      const noRadio = findNode(scope, 'radio', /^no$/i);
      if (yesRadio) {
        const contextText = scopeTextAround(scope, yesRadio);
        if (/shoebox/i.test(contextText) && noRadio?.ref) {
          const target = draft.dimensions && !fitsInStandardShoebox(draft.dimensions) ? noRadio : yesRadio;
          if (target.ref && !target.checked) await browse.click(tab, { ref: target.ref });
        } else if (/free\s+shipping/i.test(contextText) && noRadio?.ref) {
          if (!noRadio.checked) await browse.click(tab, { ref: noRadio.ref });
        } else if (yesRadio.ref && !yesRadio.checked) {
          await browse.click(tab, { ref: yesRadio.ref });
        }
      }
    }

    if (filledThisStep) {
      await sleep(Math.min(settleMs, 400));
      snap = parseSnapshot(await browse.snapshot(tab));
      dialogNodes = findSectionNodes(snap, 'dialog', /.*/);
      scope = dialogNodes.length > 0 ? dialogNodes : snap;
    }

    const carriersNow = collectMercariCarrierRadios(scope);
    if (carriersNow.length > 0) break;

    const nextBtn = findNode(
      scope,
      'button',
      /^(?:next|continue|calculate|select carrier|choose carrier|view (?:shipping )?options|choose shipping|next step)$/i,
    );
    if (!nextBtn?.ref) break;
    await browse.click(tab, { ref: nextBtn.ref });
    await sleep(settleMs);
    snap = parseSnapshot(await browse.snapshot(tab));
    dialogNodes = findSectionNodes(snap, 'dialog', /.*/);
    scope = dialogNodes.length > 0 ? dialogNodes : snap;
  }

  const carrierRadios = collectMercariCarrierRadios(scope);
  if (draft.weight && !weightFilled && carrierRadios.length === 0) {
    log?.('mercari shipping: weight inputs and carrier options were not found in modal');
    return false;
  }
  if (draft.dimensions && !dimsFilled && carrierRadios.length === 0) {
    log?.('mercari shipping: dimension inputs and carrier options were not found in modal');
    return false;
  }

  if (carrierRadios.length > 0) {
    const cheapest = pickCheapestShippingOption(
      carrierRadios.map((c) => c.label),
      draft,
    );
    if (cheapest) {
      log?.(`mercari shipping: picked cheapest eligible option "${cheapest.label}" ($${cheapest.sortPrice.toFixed(2)})`);
      const target = carrierRadios[cheapest.index]!;
      if (!target.node.checked) await browse.click(tab, { ref: target.node.ref! });
      await sleep(Math.min(settleMs, 400));
    } else if (carrierRadios.length > 1) {
      const res = await decisions.batchDecide(itemInput, [
        {
          id: 'carrier',
          instructions: `Pick the cheapest eligible standard carrier option for shippingTier "${draft.shippingTier}" (${shippingTierDescription(draft.shippingTier)}).`,
          options: carrierRadios.map((c) => c.label),
        },
      ]);
      const pick = res.choices['carrier'];
      if (pick && pick.selectedIndex !== null && pick.confidence >= minConfidence) {
        await browse.click(tab, { ref: carrierRadios[pick.selectedIndex]!.node.ref! });
      } else {
        await browse.click(tab, { ref: carrierRadios[0]!.node.ref! });
      }
      await sleep(Math.min(settleMs, 400));
    } else {
      await browse.click(tab, { ref: carrierRadios[0]!.node.ref! });
      await sleep(Math.min(settleMs, 400));
    }
  }

  let saveBtn = findNode(scope, 'button', /^(?:save|save shipping|confirm|done|apply)$/i);
  if (!saveBtn?.ref) {
    snap = parseSnapshot(await browse.snapshot(tab));
    dialogNodes = findSectionNodes(snap, 'dialog', /.*/);
    scope = dialogNodes.length > 0 ? dialogNodes : snap;
    saveBtn = findNode(scope, 'button', /^(?:save|save shipping|confirm|done|apply)$/i);
  }
  if (!saveBtn?.ref) {
    const buttons = findAllNodes(scope, 'button')
      .map((b) => b.name)
      .filter(Boolean)
      .slice(0, 6);
    log?.(
      `mercari shipping: save button not found (weightFilled=${weightFilled}, dimsFilled=${dimsFilled}, carriers=${carrierRadios.length}, buttons=${JSON.stringify(buttons)})`,
    );
    return false;
  }
  await browse.click(tab, { ref: saveBtn.ref });
  await sleep(settleMs);
  return true;
}

function findMercariWeightBoxes(scope: readonly SnapshotNode[]): SnapshotNode[] {
  const inputs = findAllNodes(scope, ['textbox', 'spinbutton']).filter((n) => Boolean(n.ref) && !n.disabled);
  const direct = inputs.filter((n) => /\b(lb|lbs|oz|weight|pound|ounce)\b|^0$/i.test(n.name));
  if (direct.length >= 2) return direct;
  const scopeText = scope.map((n) => n.name).join(' ');
  if (/\b(weight|lb|lbs|pound|oz|ounce)\b/i.test(scopeText)) {
    const numeric = inputs.filter((n) => !n.name || /^\d+(?:\.\d+)?$/.test(n.name.trim()));
    if (numeric.length >= 2) return numeric;
  }
  return direct;
}

function scopeTextAround(scope: readonly SnapshotNode[], target: SnapshotNode): string {
  const idx = scope.indexOf(target);
  const start = idx >= 0 ? Math.max(0, idx - 6) : 0;
  const end = idx >= 0 ? Math.min(scope.length, idx + 3) : scope.length;
  return scope
    .slice(start, end)
    .map((n) => n.name)
    .filter(Boolean)
    .join(' ');
}

function collectMercariCarrierRadios(scope: readonly SnapshotNode[]): { node: SnapshotNode; label: string }[] {
  const carrierRadios: { node: SnapshotNode; label: string }[] = [];
  for (let i = 0; i < scope.length; i += 1) {
    const node = scope[i]!;
    if (node.role !== 'radio' || !node.ref || node.disabled) continue;
    if (/^(mercariShipping|shipOnYourOwn|yes|no|new|like new|good|fair|poor)$/i.test(node.name)) continue;
    let label = node.name;
    if (!label) {
      const labelParts: string[] = [];
      for (let j = i + 1; j < scope.length && labelParts.length < 4; j += 1) {
        const next = scope[j]!;
        if (next.role === 'radio' || next.role === 'button') break;
        if ((next.role === 'p' || next.role === 'heading' || next.role === 'text') && next.name) {
          labelParts.push(next.name);
        }
      }
      label = labelParts.join(' — ') || `Carrier option ${carrierRadios.length + 1}`;
    }
    carrierRadios.push({ node, label });
  }
  return carrierRadios;
}

interface DimensionBoxes {
  length: SnapshotNode;
  width: SnapshotNode;
  height: SnapshotNode;
}

const ITEM_SPECIFIC_DIM_EXCLUDE =
  /\b(sleeve|dress|skirt|inseam|blade|chain|cord|cable|strap|heel|shaft|waist|item|product)\b/i;

function findPackageDimensionBoxes(
  scope: readonly SnapshotNode[],
  excludeRefs: ReadonlySet<string | undefined> = new Set(),
): DimensionBoxes | null {
  const inputs = findAllNodes(scope, ['textbox', 'spinbutton']).filter(
    (n) => Boolean(n.ref) && !n.disabled && !excludeRefs.has(n.ref) && !ITEM_SPECIFIC_DIM_EXCLUDE.test(n.name),
  );
  const length = inputs.find((n) => /\blength\b|^l$/i.test(n.name));
  const width = inputs.find((n) => /\bwidth\b|^w$/i.test(n.name));
  const height = inputs.find((n) => /\b(?:height|depth)\b|^[hd]$/i.test(n.name));
  if (length && width && height) return { length, width, height };

  const scopeText = scope.map((n) => n.name).join(' ');
  if (/\b(dimension|length|width|height|depth|inches)\b/i.test(scopeText)) {
    const numeric = inputs.filter((n) => !n.name || /^(0|\d+(?:\.\d+)?|in\.?|inches)$/i.test(n.name.trim()));
    if (numeric.length === 3) {
      return { length: numeric[0]!, width: numeric[1]!, height: numeric[2]! };
    }
  }
  return null;
}

/**
 * Publishes (or saves a draft) on eBay using `browse` CLI + Gemini Decision 2.
 */
export async function publishEbayWithDecisions(
  listing: Listing,
  mode: PublishMode,
  stagedPhotos: string[],
  options: DecisionPublisherOptions,
  stagedVideos: string[] = [],
): Promise<DirectPublishOutcome> {
  const deferReason = shouldDeferToAgent(listing, 'ebay');
  if (deferReason) return { outcome: 'fallback', reason: deferReason };
  const draft = listing.draft!;
  const price = priceForPlatform(draft, 'ebay');
  const minConfidence = options.minConfidence ?? DEFAULT_DECISIONS_MIN_CONFIDENCE;
  const settleMs = options.settleDelayMs ?? 1200;

  let browse: BrowseClient;
  try {
    browse = new BrowseClient({ bin: options.bin, run: options.run, log: options.log });
  } catch (error) {
    if (error instanceof BrowseCliError && error.disconnected) {
      return { outcome: 'done', result: { status: 'error', detail: error.message } };
    }
    return { outcome: 'fallback', reason: error instanceof Error ? error.message : String(error) };
  }

  const tabGroup = makeBrowseTabGroup('ebay-pub');
  let tab: number | string | undefined;
  let keepTabOpen = false;
  let navAttempted = false;
  let browseDisconnected = false;
  let draftUrl: string | undefined;
  let liveSubmitClicked = false;

  try {
    const itemInput = buildItemDecisionInput(listing, 'ebay', stagedPhotos, options.includeCoverPhoto ?? true);
    navAttempted = true;
    const nav = await browse.navigate({
      url: EBAY_PRELIST_URL,
      group: tabGroup,
      allowedOrigins: EBAY_ALLOWED_ORIGINS,
    });
    tab = nav.tab;
    await browse.waitFor(tab, { load: 'settle', timeout: 12_000 }).catch(() => undefined);

    let meta = await readPageMeta(browse, tab);
    const gate = await detectGateOrWall(meta, options.decisions, 'eBay', mode);
    if (gate) {
      keepTabOpen = true;
      return { outcome: 'done', result: { status: 'needs_human', detail: gate, preFormGate: true } };
    }

    let snap = parseSnapshot(await browse.snapshot(tab));

    // If eBay redirected to Seller Hub active listings, click "Create listing".
    if (/\/sh\/lst\//i.test(meta.url)) {
      const createLink = findNode(snap, ['link', 'button'], /create listing/i);
      if (!createLink?.ref) return { outcome: 'fallback', reason: 'eBay Create listing link not found' };
      await browse.click(tab, { ref: createLink.ref });
      await browse.waitFor(tab, { load: 'settle', timeout: 12_000 }).catch(() => undefined);
      meta = await readPageMeta(browse, tab);
      snap = parseSnapshot(await browse.snapshot(tab));
    }

    // Step 1: Prelist search box ("Enter brand, model, description, etc.").
    const searchBox = findNode(snap, ['textbox', 'searchbox'], /enter brand|what are you selling|search|title/i);
    if (searchBox?.ref && /\/sl\/prelist\/home/i.test(meta.url)) {
      await browse.fill(tab, { ref: searchBox.ref, value: draft.title });
      const searchBtn = findNode(snap, 'button', /^search$/i);
      if (!searchBtn?.ref) return { outcome: 'fallback', reason: 'eBay prelist Search button not found' };
      await browse.click(tab, { ref: searchBtn.ref });
      await sleep(settleMs);
      await browse.waitFor(tab, { load: 'settle', timeout: 15_000 }).catch(() => undefined);
      meta = await readPageMeta(browse, tab);
      snap = parseSnapshot(await browse.snapshot(tab));
    }

    // Step 2: Prelist identify (optional category picker -> Continue without match -> Condition modal).
    if (/\/sl\/prelist\/identify/i.test(meta.url)) {
      let categoryPicked = false;
      let conditionPicked = false;
      let continueNoMatchClicks = 0;
      let waitedForRender = false;
      const continueListingPattern = /continue to listing|go to listing|start listing/i;
      const continueNoMatchPattern = /continue without(?: a)? (?:match|selecting)|list without(?: a)? match/i;

      for (let step = 0; step < 6 && /\/sl\/prelist\/identify/i.test(meta.url); step++) {
        const catInput = !categoryPicked ? findNode(snap, 'textbox', /enter a category/i) : undefined;
        if (catInput?.ref) {
          const terms = categorySearchTerms(draft);
          let pickedRadio = false;
          for (const term of terms) {
            await browse.fill(tab, { ref: catInput.ref, value: term });
            await sleep(settleMs);
            const catSnap = parseSnapshot(await browse.snapshot(tab));
            const catRadios = findAllNodes(catSnap, 'radio');
            if (catRadios.length > 0) {
              const pickRes = await options.decisions.batchDecide(itemInput, [
                {
                  id: 'prelist_category',
                  instructions: `Pick the closest eBay category for "${draft.title}" (categoryHint: "${draft.categoryHint}").`,
                  options: catRadios.map((n) => n.name),
                  noneOption: { label: 'None match', description: 'None of these categories fit the item.' },
                },
              ]);
              const pick = pickRes.choices['prelist_category'];
              if (pick && pick.selectedIndex !== null && pick.confidence >= minConfidence) {
                await browse.click(tab, { ref: catRadios[pick.selectedIndex]!.ref! });
                await sleep(Math.min(settleMs, 800));
                pickedRadio = true;
                break;
              }
            }
          }
          if (!pickedRadio) {
            return { outcome: 'fallback', reason: 'Could not select eBay prelist category with confidence' };
          }
          categoryPicked = true;
          meta = await readPageMeta(browse, tab);
          if (/\/lstng\b/i.test(meta.url)) break;
          snap = parseSnapshot(await browse.snapshot(tab));
          continue;
        }

        const dialogNodes = findSectionNodes(snap, 'dialog', /.*/);
        const dialogHasConditionOrContinue =
          dialogNodes.length > 0 &&
          (findAllNodes(dialogNodes, 'radio').length > 0 ||
            Boolean(findNode(dialogNodes, ['button', 'link'], continueListingPattern)) ||
            Boolean(findNode(dialogNodes, 'button', /^continue$/i)));
        const hasDialogOrRadios =
          dialogHasConditionOrContinue ||
          findAllNodes(snap, 'radio').length > 0 ||
          Boolean(findNode(snap, ['button', 'link'], continueListingPattern));

        if (continueNoMatchClicks < 2 && !hasDialogOrRadios) {
          const continueNoMatch = await findNodeOrSearch(
            browse,
            tab,
            snap,
            ['button', 'link'],
            continueNoMatchPattern,
            'Continue without match',
          );
          if (continueNoMatch?.ref) {
            continueNoMatchClicks++;
            await browse.click(tab, { ref: continueNoMatch.ref });
            await sleep(settleMs);
            await browse.waitFor(tab, { load: 'settle', timeout: 8_000 }).catch(() => undefined);
            meta = await readPageMeta(browse, tab);
            if (/\/lstng\b/i.test(meta.url)) break;
            snap = parseSnapshot(await browse.snapshot(tab));
            continue;
          }
        }

        // Condition dialog ("Confirm details" / "Select the condition of your item").
        const condScope = dialogNodes.length > 0 ? dialogNodes : snap;
        const condRadios = !conditionPicked ? findAllNodes(condScope, 'radio') : [];
        if (condRadios.length > 0) {
          const condRes = await options.decisions.batchDecide(itemInput, [
            {
              id: 'ebay_condition',
              instructions: `Choose the closest eBay item condition for "${draft.condition}"${draft.flaws ? ` (flaws: ${draft.flaws})` : ''}.`,
              options: condRadios.map((n) => n.name),
            },
          ]);
          const condPick = condRes.choices['ebay_condition'];
          if (!condPick || condPick.selectedIndex === null || condPick.confidence < minConfidence) {
            return {
              outcome: 'fallback',
              reason: `Low confidence choosing eBay condition (${condPick?.confidence.toFixed(2) ?? '0'})`,
            };
          }
          await browse.click(tab, { ref: condRadios[condPick.selectedIndex]!.ref! });
          conditionPicked = true;
          await sleep(Math.min(settleMs, 600));
          meta = await readPageMeta(browse, tab);
          if (/\/lstng\b/i.test(meta.url)) break;
          snap = parseSnapshot(await browse.snapshot(tab));
        }

        const refreshedDialog = findSectionNodes(snap, 'dialog', /.*/);
        const continueListing =
          (await findNodeOrSearch(
            browse,
            tab,
            snap,
            ['button', 'link'],
            continueListingPattern,
            'Continue to listing',
          )) ??
          (refreshedDialog.length > 0 ? findNode(refreshedDialog, 'button', /^continue$/i) : undefined) ??
          (conditionPicked ? findNode(snap, 'button', /^continue$/i) : undefined);

        if (continueListing?.ref) {
          await browse.click(tab, { ref: continueListing.ref });
          await browse.waitFor(tab, { url: '/lstng', timeout: 20_000 }).catch(() => undefined);
          await browse.waitFor(tab, { load: 'settle', timeout: 15_000 }).catch(() => undefined);
          meta = await readPageMeta(browse, tab);
          break;
        }

        if (!waitedForRender) {
          waitedForRender = true;
          await sleep(settleMs > 0 ? Math.max(settleMs, 1000) : 0);
          await browse.waitFor(tab, { load: 'settle', timeout: 8_000 }).catch(() => undefined);
          meta = await readPageMeta(browse, tab);
          if (/\/lstng\b/i.test(meta.url)) break;
          snap = parseSnapshot(await browse.snapshot(tab));
          continue;
        }

        const visibleButtons = findAllNodes(snap, ['button', 'link'])
          .map((n) => n.name)
          .filter(Boolean)
          .slice(0, 12);
        options.log?.(
          `ebay prelist: Continue to listing not found (url=${meta.url}, continueNoMatchClicks=${continueNoMatchClicks}, conditionPicked=${conditionPicked}, dialogs=${refreshedDialog.length}, buttons=${JSON.stringify(visibleButtons)})`,
        );
        return { outcome: 'fallback', reason: 'eBay Continue to listing button not found' };
      }
    }

    if (!/\/lstng\b/i.test(meta.url)) {
      return { outcome: 'fallback', reason: `Did not reach eBay listing editor (at ${meta.url})` };
    }
    draftUrl = meta.url;

    const editorGate = await detectGateOrWall(meta, options.decisions, 'eBay', mode);
    if (editorGate) {
      keepTabOpen = true;
      return { outcome: 'done', result: { status: 'needs_human', detail: editorGate, url: draftUrl } };
    }

    snap = parseSnapshot(await browse.snapshot(tab));

    // Step 3: Upload all photos in one call.
    if (stagedPhotos.length > 0) {
      const uploadBtn = findNode(snap, 'button', /upload from computer|^add$|upload photo/i);
      try {
        if (uploadBtn?.ref) {
          await browse.upload(tab, { ref: uploadBtn.ref, files: stagedPhotos, timeout: 45_000 });
        } else {
          await browse.upload(tab, { selector: 'input[type=file]', files: stagedPhotos, timeout: 45_000 });
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return { outcome: 'fallback', reason: `eBay photo upload failed (${msg})`, draftUrl };
      }
      await sleep(settleMs * 2);
      snap = parseSnapshot(await browse.snapshot(tab));
    }

    // Best-effort video upload on eBay (uses the same Photos & Video file uploader).
    if (stagedVideos.length > 0) {
      try {
        const videoBtn = findNode(snap, 'button', /upload video|add video|upload from computer/i);
        if (videoBtn?.ref) {
          await browse.upload(tab, { ref: videoBtn.ref, files: stagedVideos.slice(0, 1), timeout: 60_000 });
        } else {
          await browse.upload(tab, { selector: 'input[type=file]', files: stagedVideos.slice(0, 1), timeout: 60_000 });
        }
        await sleep(settleMs * 2);
        snap = parseSnapshot(await browse.snapshot(tab));
      } catch (error) {
        options.log?.(
          `eBay optional video upload skipped (${error instanceof Error ? error.message : String(error)})`,
        );
      }
    }

    // Step 4: Fill Item Title.
    const titleBox = findNode(snap, 'textbox', /item title/i);
    if (!titleBox?.ref) {
      return { outcome: 'fallback', reason: 'eBay Item title textbox not found', draftUrl };
    }
    await browse.fill(tab, { ref: titleBox.ref, value: draft.title });
    const skuBox = findNode(snap, 'textbox', /custom label|\bsku\b/i);
    if (skuBox?.ref && !skuBox.value) {
      await browse.fill(tab, { ref: skuBox.ref, value: listingSku(listing.id) }).catch(() => undefined);
    }
    await sleep(Math.min(settleMs, 600));
    snap = parseSnapshot(await browse.snapshot(tab));

    // Step 5: Handle Required Item Specifics (using Gemini Decision 2 for dropdown choices).
    const specificsOk = await fillEbayRequiredSpecifics(
      browse,
      tab,
      snap,
      options.decisions,
      itemInput,
      draft,
      minConfidence,
      settleMs,
      options.log,
    );
    if (!specificsOk.ok) {
      return { outcome: 'fallback', reason: specificsOk.reason, draftUrl };
    }

    // Refresh snapshot after specifics.
    snap = parseSnapshot(await browse.snapshot(tab));

    // Step 6: Condition description (flaws) and optional Description (leave blank in draft mode when undrafted).
    const flawsText = draft.flaws?.trim() ?? '';
    let filledConditionDesc = false;
    if (flawsText) {
      const condDescBox = await findNodeOrSearch(browse, tab, snap, 'textbox', /condition description/i, 'Condition description');
      if (condDescBox?.ref) {
        await browse.fill(tab, { ref: condDescBox.ref, value: flawsText }).catch(() => undefined);
        filledConditionDesc = true;
      }
    }
    const rawDesc = normalizeDescriptionText(draft.description);
    const descToFill = rawDesc
      ? filledConditionDesc
        ? rawDesc
        : composeDescription(draft)
      : mode === 'live' && !filledConditionDesc
        ? flawsText || draft.title
        : '';
    if (descToFill) {
      await fillEbayDescription(browse, tab, snap, descToFill, settleMs);
    }

    // Step 7: Verify Buy It Now format and fill Item price (and Quantity when > 1).
    const formatBtn = await findNodeOrSearch(browse, tab, snap, 'button', /^format\b/i, 'Format', { requireRef: false });
    if (formatBtn && !/buy it now/i.test(formatBtn.name)) {
      return { outcome: 'fallback', reason: `eBay listing format is "${formatBtn.name}" instead of Buy It Now`, draftUrl };
    }
    const priceBox = await findNodeOrSearch(browse, tab, snap, 'textbox', /item price/i, 'Item price');
    if (!priceBox?.ref) {
      return { outcome: 'fallback', reason: 'eBay Item price textbox not found', draftUrl };
    }
    await browse.fill(tab, { ref: priceBox.ref, value: String(price) });
    await browse.press(tab, { ref: priceBox.ref, key: 'Tab' });
    await sleep(Math.min(settleMs, 600));

    const ebayQuantity = draft.quantity && draft.quantity > 1 ? draft.quantity : 1;
    if (ebayQuantity > 1) {
      const qtyBox = await findNodeOrSearch(
        browse,
        tab,
        snap,
        ['textbox', 'spinbutton'],
        /\bquantity\b/i,
        'Quantity',
      );
      if (!qtyBox?.ref) {
        return { outcome: 'fallback', reason: 'eBay Quantity textbox not found', draftUrl };
      }
      await browse.fill(tab, { ref: qtyBox.ref, value: String(ebayQuantity) });
      await browse.press(tab, { ref: qtyBox.ref, key: 'Tab' });
      await sleep(Math.min(settleMs, 600));
    }

    // Step 8: Configure package weight, dimensions, and cheapest eligible shipping option.
    snap = parseSnapshot(await browse.snapshot(tab));
    const shippingOk = await configureEbayShipping(browse, tab, snap, draft, settleMs, options.log);
    if (!shippingOk.ok) {
      return { outcome: 'fallback', reason: shippingOk.reason, draftUrl };
    }

    // Step 9: Submit ("Save for later" or "List it").
    snap = parseSnapshot(await browse.snapshot(tab));
    const submitLabel = mode === 'live' ? 'List it' : 'Save for later';
    const submitBtn = await findNodeOrSearch(
      browse,
      tab,
      snap,
      'button',
      mode === 'live' ? /^list it$/i : /^save for later$/i,
      submitLabel,
    );
    if (!submitBtn?.ref) {
      return {
        outcome: 'fallback',
        reason: `eBay ${submitLabel} button not found`,
        draftUrl,
      };
    }

    if (mode === 'live') {
      const preMeta = await readPageMeta(browse, tab);
      const preCheck = await options.decisions.classifyPageState(
        `URL: ${preMeta.url}\nTitle: ${preMeta.title}\nText: ${preMeta.bodySnippet}`,
        'eBay',
        'live',
      );
      if (preCheck.needsHuman) {
        keepTabOpen = true;
        return { outcome: 'done', result: { status: 'needs_human', detail: `eBay requires human attention (${preCheck.state})`, url: draftUrl } };
      }
      if (preCheck.hasBlockingError) {
        return { outcome: 'fallback', reason: 'eBay editor shows a validation error before listing live', draftUrl };
      }
      liveSubmitClicked = true;
    }

    await browse.click(tab, { ref: submitBtn.ref });
    await sleep(settleMs * 2);
    await browse.waitFor(tab, { load: 'settle', timeout: 15_000 }).catch(() => undefined);

    const postMeta = await readPageMeta(browse, tab);
    const postGate = await detectGateOrWall(postMeta, options.decisions, 'eBay', mode);
    if (postGate) {
      keepTabOpen = true;
      return { outcome: 'done', result: { status: 'needs_human', detail: postGate, url: draftUrl } };
    }

    if (mode === 'draft') {
      if (/\/(?:sh\/lst|mys)\/drafts/i.test(postMeta.url) || /draft\s+saved/i.test(postMeta.bodySnippet)) {
        return {
          outcome: 'done',
          result: {
            status: 'draft',
            url: draftUrl,
            detail: 'Saved eBay draft via Gemini Decision 2 + browse',
          },
        };
      }
      const postClass = await options.decisions.classifyPageState(
        `URL: ${postMeta.url}\nTitle: ${postMeta.title}\nText: ${postMeta.bodySnippet}`,
        'eBay',
        'draft',
      );
      if (postClass.state === 'draft_saved' && postClass.stateConfidence >= minConfidence) {
        return {
          outcome: 'done',
          result: { status: 'draft', url: draftUrl, detail: 'Saved eBay draft via Gemini Decision 2 + browse' },
        };
      }
      return { outcome: 'fallback', reason: `eBay draft save unconfirmed (${postClass.state})`, draftUrl };
    }

    // Live mode verification.
    const direct = listingLink(postMeta.url);
    if (direct?.platform === 'ebay') {
      return {
        outcome: 'done',
        result: {
          status: 'published',
          url: direct.url,
          platformItemId: direct.platformItemId,
          detail: 'Published on eBay via Gemini Decision 2 + browse',
        },
      };
    }

    const itemHref = await browse
      .eval<string | null>(tab, `document.querySelector('a[href*="/itm/"]')?.href ?? null`)
      .catch(() => null);
    const found = itemHref ? listingLink(itemHref) : undefined;
    if (found?.platform === 'ebay') {
      return {
        outcome: 'done',
        result: {
          status: 'published',
          url: found.url,
          platformItemId: found.platformItemId,
          detail: 'Published on eBay via Gemini Decision 2 + browse',
        },
      };
    }

    const postClass = await options.decisions.classifyPageState(
      `URL: ${postMeta.url}\nTitle: ${postMeta.title}\nText: ${postMeta.bodySnippet}`,
      'eBay',
      'live',
    );
    if (postClass.state === 'published_live' && postClass.stateConfidence >= minConfidence) {
      return {
        outcome: 'done',
        result: { status: 'published', detail: 'Published on eBay via Gemini Decision 2 + browse' },
      };
    }

    keepTabOpen = true;
    return {
      outcome: 'done',
      result: {
        status: 'needs_human',
        url: draftUrl,
        detail: `Clicked eBay List it but could not confirm live status (${postClass.state}). Check the open tab before retrying.`,
      },
    };
  } catch (error) {
    if (error instanceof BrowseCliError && error.disconnected) browseDisconnected = true;
    return handlePublisherError(error, 'eBay', liveSubmitClicked, draftUrl, () => {
      keepTabOpen = true;
    });
  } finally {
    if (!keepTabOpen && !browseDisconnected && navAttempted) {
      const closed = await browse.closeGroup(tabGroup);
      if (!closed && tab !== undefined) {
        await browse.closeTab(tab);
      }
    }
  }
}

interface UnfilledEbaySpecific {
  label: string;
  ref: string;
  quickPicks: SnapshotNode[];
}

function normalizeLabel(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

function extractUnfilledEbayRequired(snap: readonly SnapshotNode[]): UnfilledEbaySpecific[] {
  const rawRequired = findSectionNodes(snap, 'group', /^required$/i);
  if (rawRequired.length === 0) return [];

  // Exclude nested group "Additional (optional)" (and any nested group/heading matching additional|optional).
  const requiredNodes: SnapshotNode[] = [];
  for (const node of rawRequired) {
    if (node.role === 'group') break;
    if (node.role === 'heading' && /additional|optional/i.test(node.name)) break;
    requiredNodes.push(node);
  }

  const unfilled: UnfilledEbaySpecific[] = [];
  for (let i = 0; i < requiredNodes.length; i += 1) {
    const node = requiredNodes[i]!;
    if (node.role !== 'button' || !node.ref || node.disabled) continue;
    if (/^(help|show more)\b/i.test(node.name)) continue;

    // Layout 1: paired label button + value/dropdown button at the same indent (real eBay editor).
    const next = requiredNodes[i + 1];
    if (node.expanded === undefined && next && next.role === 'button' && next.indent === node.indent && next.expanded !== undefined) {
      const label = node.name.trim();
      const value = next.name.trim();
      const quickPicks: SnapshotNode[] = [];
      let j = i + 2;
      while (j < requiredNodes.length && requiredNodes[j]!.indent > next.indent) {
        const child = requiredNodes[j]!;
        if (child.role === 'button' && child.ref && !child.disabled && child.name.length > 0) {
          quickPicks.push(child);
        }
        j += 1;
      }
      i = j - 1;
      if (!next.ref || next.disabled) continue;
      const isPlaceholder =
        normalizeLabel(value) === normalizeLabel(label) ||
        /^(?:—|-|select|choose|add|required|enter)\b/i.test(value);
      if (isPlaceholder) {
        unfilled.push({ label, ref: next.ref, quickPicks });
      }
      continue;
    }

    // Layout 2: single button like "Brand — Required".
    if (/(?:^|\s)(?:—|-|select|add|required|enter)\b/i.test(node.name)) {
      const label = node.name.replace(/\s*(?:—|-|required|select).*$/i, '').trim() || node.name;
      unfilled.push({ label, ref: node.ref, quickPicks: [] });
    }
  }
  return unfilled;
}

async function fillEbayRequiredSpecifics(
  browse: BrowseClient,
  tab: number | string,
  initialSnap: readonly SnapshotNode[],
  decisions: DecisionsClient,
  itemInput: DecisionInputPart[],
  draft: Draft,
  minConfidence: number,
  settleMs: number,
  log?: Logger,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const attempted = new Set<string>();
  let currentSnap = initialSnap;

  // Limit iterations so we never loop endlessly on a dynamic form.
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const field = extractUnfilledEbayRequired(currentSnap).find((f) => !attempted.has(normalizeLabel(f.label)));
    if (!field) return { ok: true };
    attempted.add(normalizeLabel(field.label));

    // Use quick-pick suggestion chips nested directly under the dropdown when available.
    if (field.quickPicks.length > 0) {
      if (/^brand$/i.test(field.label) && draft.brand) {
        const brandLower = normalizeLabel(draft.brand);
        const exactChip = field.quickPicks.find((c) => normalizeLabel(c.name) === brandLower);
        if (exactChip?.ref) {
          await browse.click(tab, { ref: exactChip.ref });
          await sleep(Math.min(settleMs, 500));
          currentSnap = parseSnapshot(await browse.snapshot(tab));
          continue;
        }
      }
      const chipRes = await decisions.batchDecide(itemInput, [
        {
          id: 'specific_chip',
          instructions: `Pick a quick-pick value for the required eBay Item Specific "${field.label}" if one accurately matches the item facts/photo; otherwise choose "Open full dropdown".`,
          options: field.quickPicks.map((c) => c.name),
          noneOption: {
            label: 'Open full dropdown',
            description: 'None of these quick-pick chips fit; inspect the full dropdown list instead.',
          },
        },
      ]);
      const chipPick = chipRes.choices['specific_chip'];
      if (chipPick && chipPick.selectedIndex !== null && chipPick.confidence >= minConfidence) {
        await browse.click(tab, { ref: field.quickPicks[chipPick.selectedIndex]!.ref! });
        await sleep(Math.min(settleMs, 500));
        currentSnap = parseSnapshot(await browse.snapshot(tab));
        continue;
      }
    }

    await browse.click(tab, { ref: field.ref });
    await sleep(Math.min(settleMs, 700));
    const menuSnap = parseSnapshot(await browse.snapshot(tab));

    // Check if an option list / menu popped up.
    const menuOptions = findAllNodes(menuSnap, ['option', 'menuitemradio', 'menuitem', 'radio']).filter(
      (n) => Boolean(n.ref) && n.name.length > 0 && !/^(close|cancel|done|help)$/i.test(n.name),
    );

    if (menuOptions.length >= 2) {
      const choiceRes = await decisions.batchDecide(itemInput, [
        {
          id: 'specific',
          instructions: `Choose the most accurate value for the required eBay Item Specific "${field.label}" based strictly on the item facts/photo. If not determinable, pick a neutral option like "Does not apply" or "Unbranded" if available, otherwise pick none.`,
          options: menuOptions.map((n) => n.name),
          noneOption: {
            label: 'Cannot answer',
            description: 'None of these options are supported by the item facts or neutral.',
          },
        },
      ]);
      const pick = choiceRes.choices['specific'];
      const threshold = effectiveMinConfidence(minConfidence, menuOptions.length);
      if (pick && pick.selectedIndex !== null && pick.confidence >= threshold) {
        await browse.click(tab, { ref: menuOptions[pick.selectedIndex]!.ref! });
        await sleep(Math.min(settleMs, 500));
        currentSnap = parseSnapshot(await browse.snapshot(tab));
        continue;
      }
      // Fall back to an explicit neutral option (e.g. "Does not apply", "Other", "Not specified") if present.
      const neutralOption =
        menuOptions.find((n) => /^does not apply$/i.test(n.name.trim())) ??
        (/^brand$/i.test(field.label) ? menuOptions.find((n) => /^unbranded$/i.test(n.name.trim())) : undefined) ??
        menuOptions.find((n) => /^(?:other|not specified|n\/a)$/i.test(n.name.trim()));
      if (neutralOption?.ref) {
        log?.(
          `ebay specifics: "${field.label}" low confidence (${pick?.confidence.toFixed(2) ?? '0'} across ${menuOptions.length} options); selecting neutral "${neutralOption.name}"`,
        );
        await browse.click(tab, { ref: neutralOption.ref });
        await sleep(Math.min(settleMs, 500));
        currentSnap = parseSnapshot(await browse.snapshot(tab));
        continue;
      }
      log?.(
        `ebay specifics: "${field.label}" unresolved (selected=${pick?.selectedIndex ?? 'none'}, conf=${pick?.confidence.toFixed(2) ?? '0'}, options=${menuOptions.length})`,
      );
      await browse.press(tab, { key: 'Escape' }).catch(() => undefined);
      return { ok: false, reason: `Required eBay field "${field.label}" could not be answered confidently` };
    }

    // If a Brand textbox opened, fill draft.brand or "Unbranded".
    if (/^brand$/i.test(field.label)) {
      const box = findNode(menuSnap, 'textbox', /brand|search|enter/i);
      if (box?.ref) {
        await browse.fill(tab, { ref: box.ref, value: draft.brand ?? 'Unbranded' });
        await browse.press(tab, { ref: box.ref, key: 'Enter' }).catch(() => undefined);
        await sleep(Math.min(settleMs, 500));
        currentSnap = parseSnapshot(await browse.snapshot(tab));
        continue;
      }
    }

    await browse.press(tab, { key: 'Escape' }).catch(() => undefined);
    return { ok: false, reason: `Required eBay field "${field.label}" had an unsupported control` };
  }

  return { ok: true };
}

function categorySearchTerms(draft: Draft): string[] {
  const parts = draft.categoryHint
    .split(/[>\/|]/)
    .map((s) => s.trim())
    .filter(Boolean);
  const terms: string[] = [];
  if (parts.length > 0) terms.push(parts[parts.length - 1]!);
  if (parts.length > 1) terms.push(parts[parts.length - 2]!);
  if (draft.brand) terms.push(draft.brand);
  const titleHead = draft.title.split(/\s+/).slice(0, 3).join(' ').trim();
  if (titleHead) terms.push(titleHead);
  return [...new Set(terms)];
}

function composeDescription(draft: Draft): string {
  const desc = normalizeDescriptionText(draft.description);
  const flaws = normalizeDescriptionText(draft.flaws ?? '');
  if (desc && flaws && !desc.toLowerCase().includes(flaws.toLowerCase())) {
    return `${desc}\n\nFlaws: ${flaws}`;
  }
  return desc || (flaws ? `Flaws: ${flaws}` : '');
}

async function fillEbayDescription(
  browse: BrowseClient,
  tab: number | string,
  snap: readonly SnapshotNode[],
  description: string,
  settleMs: number,
): Promise<void> {
  const normalized = normalizeDescriptionText(description);
  if (!normalized) return;

  // Prefer eBay's "Show HTML code" textarea with clean `<br>` line breaks so eBay's
  // contenteditable rich-text editor never wraps lines in `<div>` or injects `&nbsp;`.
  let htmlToggle = findNode(snap, ['checkbox', 'switch'], /show html/i);
  let descSnap: readonly SnapshotNode[] = snap;
  if (!htmlToggle) {
    const focused = parseSnapshot(
      await browse.snapshot(tab, { find: 'Show HTML', context: 4, maxItems: 100 }).catch(() => ''),
    );
    htmlToggle = findNode(focused, ['checkbox', 'switch'], /show html/i);
    if (htmlToggle) descSnap = focused;
  }

  if (htmlToggle?.ref) {
    if (!htmlToggle.checked) {
      await browse.click(tab, { ref: htmlToggle.ref }).catch(() => undefined);
      await sleep(Math.min(settleMs, 400));
      descSnap = parseSnapshot(
        await browse.snapshot(tab, { find: 'Description', context: 4, maxItems: 100 }).catch(() => ''),
      );
    }
    const htmlBox =
      findNode(descSnap, 'textbox', /^description$/i) ??
      findNode(descSnap, 'textbox', /html|description/i) ??
      findNode(findSectionNodes(descSnap, ['heading', 'group'], /^description$/i), 'textbox', /.*/) ??
      (await findNodeOrSearch(browse, tab, snap, 'textbox', /^description$/i, 'Description'));
    if (htmlBox?.ref) {
      await browse.fill(tab, { ref: htmlBox.ref, value: formatEbayDescriptionHtml(normalized) }).catch(() => undefined);
      return;
    }
  }

  // Fallback when "Show HTML code" is unavailable: fill normalized plain text (no trailing/double spaces or \u00a0).
  const descBox = await findNodeOrSearch(browse, tab, snap, 'textbox', /^description$/i, 'Description');
  if (descBox?.ref) {
    await browse.fill(tab, { ref: descBox.ref, value: normalized }).catch(() => undefined);
  }
}

async function findEbayDimensionBoxes(
  browse: BrowseClient,
  tab: number | string,
  snap: readonly SnapshotNode[],
): Promise<DimensionBoxes | null> {
  const shippingSection = findSectionNodes(snap, ['heading', 'group'], /^shipping$/i);
  const initialScope = shippingSection.length > 0 ? shippingSection : snap;
  const fromSnap = findPackageDimensionBoxes(initialScope);
  if (fromSnap) return fromSnap;

  let length: SnapshotNode | undefined;
  let width: SnapshotNode | undefined;
  let height: SnapshotNode | undefined;

  for (const query of ['Package dimensions', 'Enter length', 'length', 'dimensions', 'Width', 'Height', 'Depth']) {
    const focused = parseSnapshot(await browse.snapshot(tab, { find: query, context: 15, maxItems: 120 }));
    const found = findPackageDimensionBoxes(focused);
    if (found) return found;
    const inputs = findAllNodes(focused, ['textbox', 'spinbutton']).filter(
      (n) => Boolean(n.ref) && !n.disabled && !ITEM_SPECIFIC_DIM_EXCLUDE.test(n.name),
    );
    length = length ?? inputs.find((n) => /\blength\b|^l$/i.test(n.name));
    width = width ?? inputs.find((n) => /\bwidth\b|^w$/i.test(n.name));
    height = height ?? inputs.find((n) => /\b(?:height|depth)\b|^[hd]$/i.test(n.name));
    if (length && width && height) return { length, width, height };
  }
  return null;
}

async function configureEbayShipping(
  browse: BrowseClient,
  tab: number | string,
  initialSnap: readonly SnapshotNode[],
  draft: Draft,
  settleMs: number,
  log?: Logger,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  let snap = initialSnap;
  const hasExactWeight = Boolean(draft.weight);
  const hasExactDimensions = Boolean(draft.dimensions);
  const hasExactShipping = hasExactWeight || hasExactDimensions;

  // Weight
  let lbsBox = findNode(snap, ['textbox', 'spinbutton'], /weight in pounds|\bpounds\b|\blbs?\b/i);
  let ozBox = findNode(snap, ['textbox', 'spinbutton'], /weight in ounces|\bounces\b|\boz\b/i);
  if (!lbsBox) {
    for (const query of ['Enter weight in', 'Package weight', 'pounds']) {
      const weightSnap = parseSnapshot(await browse.snapshot(tab, { find: query, context: 8, maxItems: 100 }));
      lbsBox = findNode(weightSnap, ['textbox', 'spinbutton'], /weight in pounds|\bpounds\b|\blbs?\b/i);
      ozBox = ozBox ?? findNode(weightSnap, ['textbox', 'spinbutton'], /weight in ounces|\bounces\b|\boz\b/i);
      if (lbsBox) break;
    }
  }
  if (hasExactWeight) {
    if (!lbsBox?.ref) {
      return { ok: false, reason: 'eBay package weight inputs not found' };
    }
    const w = weightForCarrierInputs(draft.weight!);
    const weightFields: { ref: string; value: string }[] = [{ ref: lbsBox.ref, value: w.lbs }];
    if (ozBox?.ref) weightFields.push({ ref: ozBox.ref, value: w.oz });
    await browse.fill(tab, { fields: weightFields });
    if (ozBox?.ref) await browse.press(tab, { ref: ozBox.ref, key: 'Tab' }).catch(() => undefined);
    else await browse.press(tab, { ref: lbsBox.ref, key: 'Tab' }).catch(() => undefined);
    await sleep(Math.min(settleMs, 600));
    snap = parseSnapshot(await browse.snapshot(tab));
  } else if (lbsBox?.ref && !lbsBox.value) {
    const w = defaultWeightForTier(draft.shippingTier);
    const weightFields: { ref: string; value: string }[] = [{ ref: lbsBox.ref, value: w.lbs }];
    if (ozBox?.ref && !ozBox.value) weightFields.push({ ref: ozBox.ref, value: w.oz });
    await browse.fill(tab, { fields: weightFields }).catch(() => undefined);
  }

  // Dimensions
  if (hasExactDimensions) {
    let dimBoxes = await findEbayDimensionBoxes(browse, tab, snap);
    if (!dimBoxes) {
      const expandPattern =
        /package\s+(?:details|dimensions|size|weight)|weight\s+and\s+dimensions|add\s+dimensions|enter\s+dimensions|edit\s+package|custom\s+(?:size|dimensions)|dimensions/i;
      let expandBtn = findNode(snap, ['button', 'link', 'checkbox', 'switch'], expandPattern);
      if (!expandBtn) {
        for (const query of ['Package details', 'dimensions', 'Package weight']) {
          const focused = parseSnapshot(await browse.snapshot(tab, { find: query, context: 8, maxItems: 100 }));
          expandBtn = findNode(focused, ['button', 'link', 'checkbox', 'switch'], expandPattern);
          if (expandBtn) break;
        }
      }
      if (expandBtn?.ref) {
        await browse.click(tab, { ref: expandBtn.ref });
        await sleep(settleMs);
        snap = parseSnapshot(await browse.snapshot(tab));
        dimBoxes = await findEbayDimensionBoxes(browse, tab, snap);
      }
    }
    if (!dimBoxes) {
      const shippingSection = findSectionNodes(snap, ['heading', 'group'], /^shipping$/i);
      const controls = findAllNodes(shippingSection.length > 0 ? shippingSection : snap, [
        'textbox',
        'spinbutton',
        'button',
      ])
        .map((n) => `${n.role}:${n.name}`)
        .filter(Boolean)
        .slice(0, 10);
      log?.(`ebay shipping: dimension inputs not found (controls=${JSON.stringify(controls)})`);
      return { ok: false, reason: 'eBay package dimension inputs not found' };
    }
    const d = dimensionsForCarrierInputs(draft.dimensions!);
    await browse.fill(tab, {
      fields: [
        { ref: dimBoxes.length.ref!, value: d.length },
        { ref: dimBoxes.width.ref!, value: d.width },
        { ref: dimBoxes.height.ref!, value: d.height },
      ],
    });
    await browse.press(tab, { ref: dimBoxes.height.ref!, key: 'Tab' }).catch(() => undefined);
    await sleep(settleMs);
    snap = parseSnapshot(await browse.snapshot(tab));
  }

  // Cheapest eligible shipping service (when exact weight or dimensions were supplied).
  if (hasExactShipping) {
    const servicePattern =
      /primary\s+(?:shipping\s+)?service|add\s+(?:primary\s+)?service|select\s+(?:a\s+)?(?:primary\s+)?(?:shipping\s+)?service|change\s+(?:primary\s+)?(?:shipping\s+)?service|usps|ups|fedex/i;
    const isServiceButton = (node: SnapshotNode) =>
      (node.role === 'button' || node.role === 'link' || node.role === 'combobox') &&
      Boolean(node.ref) &&
      !node.disabled &&
      servicePattern.test(node.name) &&
      !/help|learn more|info|shipping policy|shipping method|additional services|your settings/i.test(node.name);

    const shippingSection = findSectionNodes(snap, ['heading', 'group'], /^shipping$/i);
    const shippingScope = shippingSection.length > 0 ? shippingSection : snap;
    let serviceBtn = shippingScope.find(isServiceButton);
    let moreOptionsBtn = !serviceBtn ? findNode(shippingScope, 'button', /^more options$/i) : undefined;
    if (!serviceBtn && !moreOptionsBtn) {
      for (const query of [
        'Primary service',
        'shipping service',
        'USPS',
        'UPS',
        'FedEx',
        'Add primary service',
        'Add service',
      ]) {
        const focused = parseSnapshot(await browse.snapshot(tab, { find: query, context: 6, maxItems: 80 }));
        serviceBtn = focused.find(isServiceButton);
        if (serviceBtn) break;
      }
    }

    let modalOpened = false;
    let moreMenuControls: string[] | undefined;
    if (serviceBtn?.ref) {
      await browse.click(tab, { ref: serviceBtn.ref });
      await sleep(settleMs);
      modalOpened = true;
    } else {
      // eBay's modern /lstng primary service card often exposes a "More options" menu button
      // (between "Cost type" and "Add additional services") whose menu contains "Change service" / "Edit".
      if (!moreOptionsBtn) {
        for (const query of ['More options', 'Add additional services']) {
          const focused = parseSnapshot(await browse.snapshot(tab, { find: query, context: 6, maxItems: 80 }));
          moreOptionsBtn = findNode(focused, 'button', /^more options$/i);
          if (moreOptionsBtn) break;
        }
      }
      if (moreOptionsBtn?.ref) {
        await browse.click(tab, { ref: moreOptionsBtn.ref });
        await sleep(Math.min(settleMs, 600));
        const menuSnap = parseSnapshot(await browse.snapshot(tab));
        const menuNodes = findSectionNodes(menuSnap, ['menu', 'dialog', 'listbox'], /.*/);
        const menuScope = menuNodes.length > 0 ? menuNodes : menuSnap;
        const changeAction = findNode(
          menuScope,
          ['menuitem', 'button', 'link'],
          /^(?:change|edit)$|(?:change|edit|select|switch)\s+(?:(?:primary|shipping)\s+)?(?:service|shipping)(?!\s+policy)/i,
        );
        if (changeAction?.ref) {
          await browse.click(tab, { ref: changeAction.ref });
          await sleep(settleMs);
          modalOpened = true;
        } else if (collectEbayShippingCandidates(menuScope).length > 0) {
          modalOpened = true;
        } else {
          moreMenuControls = findAllNodes(menuScope, ['menuitem', 'button', 'link'])
            .map((n) => `${n.role}:${n.name}`)
            .filter(Boolean)
            .slice(0, 10);
          await browse.press(tab, { key: 'Escape' }).catch(() => undefined);
          await sleep(Math.min(settleMs, 400));
        }
      }
    }

    if (!modalOpened) {
      const controls = findAllNodes(shippingScope, ['button', 'link', 'combobox'])
        .map((n) => `${n.role}:${n.name}`)
        .filter(Boolean)
        .slice(0, 12);
      log?.(
        `ebay shipping: service selector not found (controls=${JSON.stringify(controls)}${moreMenuControls ? `, moreMenu=${JSON.stringify(moreMenuControls)}` : ''})`,
      );
      return { ok: false, reason: 'eBay shipping service selector not found' };
    }

    let dialogSnap = parseSnapshot(await browse.snapshot(tab));
    let dialogNodes = findSectionNodes(dialogSnap, ['dialog', 'listbox', 'menu'], /.*/);
    let scope = dialogNodes.length > 0 ? dialogNodes : dialogSnap;

    const showMoreBtn = findNode(scope, 'button', /show more|see all/i);
    if (showMoreBtn?.ref) {
      await browse.click(tab, { ref: showMoreBtn.ref });
      await sleep(settleMs);
      dialogSnap = parseSnapshot(await browse.snapshot(tab));
      dialogNodes = findSectionNodes(dialogSnap, ['dialog', 'listbox', 'menu'], /.*/);
      scope = dialogNodes.length > 0 ? dialogNodes : dialogSnap;
    }

    const candidates = collectEbayShippingCandidates(scope);
    const cheapest = pickCheapestShippingOption(
      candidates.map((c) => c.label),
      draft,
    );
    if (!cheapest) {
      await browse.press(tab, { key: 'Escape' }).catch(() => undefined);
      return { ok: false, reason: 'Could not determine cheapest eligible eBay shipping service from modal' };
    }

    log?.(`ebay shipping: picked cheapest eligible option "${cheapest.label}" ($${cheapest.sortPrice.toFixed(2)})`);
    const chosen = candidates[cheapest.index]!;
    if (!chosen.node.checked) {
      await browse.click(tab, { ref: chosen.node.ref! });
      await sleep(Math.min(settleMs, 600));
    }

    const postPickSnap = parseSnapshot(await browse.snapshot(tab));
    const postDialogNodes = findSectionNodes(postPickSnap, ['dialog', 'listbox', 'menu'], /.*/);
    const postScope = postDialogNodes.length > 0 ? postDialogNodes : postPickSnap;
    const confirmBtn = findNode(postScope, 'button', /^(?:save|done|apply)$/i);
    if (confirmBtn?.ref) {
      await browse.click(tab, { ref: confirmBtn.ref });
      await sleep(Math.min(settleMs, 800));
    }
  }

  return { ok: true };
}

function collectEbayShippingCandidates(scope: readonly SnapshotNode[]): { node: SnapshotNode; label: string }[] {
  const candidates: { node: SnapshotNode; label: string }[] = [];
  for (let i = 0; i < scope.length; i += 1) {
    const node = scope[i]!;
    if (!node.ref || node.disabled) continue;
    const isSelectableRole =
      node.role === 'radio' ||
      node.role === 'option' ||
      node.role === 'menuitemradio' ||
      (node.role === 'button' && !/^(?:close|cancel|save|done|apply|back|help|show more|see all)\b/i.test(node.name));
    if (!isSelectableRole) continue;
    const parts: string[] = [];
    if (node.name) parts.push(node.name);
    for (let j = i + 1; j < scope.length && parts.length < 5; j += 1) {
      const next = scope[j]!;
      if (next.role === 'radio' || next.role === 'option' || next.role === 'menuitemradio' || next.role === 'button') {
        break;
      }
      if ((next.role === 'p' || next.role === 'heading' || next.role === 'text') && next.name) {
        parts.push(next.name);
      }
    }
    const label = parts.join(' — ').trim();
    if (!label) continue;
    candidates.push({ node, label });
  }
  return candidates;
}

function handlePublisherError(
  error: unknown,
  platformName: string,
  liveSubmitClicked: boolean,
  draftUrl: string | undefined,
  keepOpen: () => void,
): DirectPublishOutcome {
  const detail = error instanceof Error ? error.message : String(error);
  if (liveSubmitClicked) {
    keepOpen();
    return {
      outcome: 'done',
      result: {
        status: 'needs_human',
        ...(draftUrl ? { url: draftUrl } : {}),
        detail: `${platformName} publish errored after clicking submit (${detail}). Check the open tab before retrying.`,
      },
    };
  }
  if (error instanceof BrowseCliError && error.disconnected) {
    return { outcome: 'done', result: { status: 'error', detail } };
  }
  if (error instanceof DecisionsRateLimitError) {
    return { outcome: 'fallback', reason: detail, ...(draftUrl ? { draftUrl } : {}) };
  }
  if (error instanceof DecisionsApiError) {
    return { outcome: 'fallback', reason: `Gemini Decision 2 error: ${detail}`, ...(draftUrl ? { draftUrl } : {}) };
  }
  return { outcome: 'fallback', reason: `${platformName} direct publish error: ${detail}`, ...(draftUrl ? { draftUrl } : {}) };
}
