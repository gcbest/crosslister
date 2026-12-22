import { BrowseCliError, BrowseClient, findAllNodes, findNode, findSectionNodes, parseSnapshot } from './browse-client.ts';
import type { SnapshotNode } from './browse-client.ts';
import { detectSecurityGate } from './ebay-comp.ts';
import type { BrowseCommandRunner } from './ebay-comp.ts';
import {
  DecisionsApiError,
  DecisionsRateLimitError,
  DEFAULT_DECISIONS_MIN_CONFIDENCE,
  loadImageInputPart,
} from './gemini-decisions.ts';
import type { ChoiceQuestionSpec, DecisionInputPart, DecisionsClient, NoulQuestionSpec } from './gemini-decisions.ts';
import { getPlatform } from './platforms.ts';
import { priceForPlatform } from './types.ts';
import type { Draft, Listing, Logger, Platform, PublishMode, PublishResult, ShippingTier } from './types.ts';
import { listingLink } from './urls.ts';

const EBAY_ALLOWED_ORIGINS = ['ebay.com', '*.ebay.com', 'www.ebay.com'];
const MERCARI_ALLOWED_ORIGINS = ['mercari.com', '*.mercari.com', 'www.mercari.com'];
const EBAY_PRELIST_URL = 'https://www.ebay.com/sl/prelist/home?sr=shListingsCTA';
const MERCARI_SELL_URL = 'https://www.mercari.com/sell/';

const UPSELL_OR_GATE_PATTERN =
  /\b(sign in|log in|verify your(?:self| identity)|two-factor|2-step|security code|captcha|robot|pardon our interruption|checking your browser|accept new terms|billing agreement|seller agreement|payout method)\b/i;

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
    ebay: (listing, mode, photos) => publishEbayWithDecisions(listing, mode, photos, options),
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
    condition: listing.draft.condition,
    brand: listing.draft.brand ?? null,
    categoryHint: listing.draft.categoryHint,
    shippingTier: listing.draft.shippingTier,
    shippingTierMeaning: shippingTierDescription(listing.draft.shippingTier),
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
  if ((state?.attempts ?? 0) > 1 || state?.url || state?.photosDirty) {
    return 'earlier attempt or existing draft URL present; deferring duplicate check to browser agent';
  }
  return null;
}

async function sleep(ms: number): Promise<void> {
  if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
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

  let tab: number | string | undefined;
  let keepTabOpen = false;
  let liveSubmitClicked = false;

  try {
    const itemInput = buildItemDecisionInput(listing, 'mercari', stagedPhotos, options.includeCoverPhoto ?? true);
    const nav = await browse.navigate({
      url: MERCARI_SELL_URL,
      group: 'mercari-publish',
      allowedOrigins: MERCARI_ALLOWED_ORIGINS,
      keepOpen: true,
    });
    tab = nav.tab;
    await browse.waitFor(tab, { load: 'settle', timeout: 12_000 }).catch(() => undefined);

    const initialMeta = await readPageMeta(browse, tab);
    const gate = await detectGateOrWall(initialMeta, options.decisions, 'Mercari', mode);
    if (gate) {
      keepTabOpen = true;
      return { outcome: 'done', result: { status: 'needs_human', detail: gate } };
    }

    let snap = parseSnapshot(await browse.snapshot(tab));

    // Dismiss onboarding / promo modal ("Got it") if present.
    const gotIt = findNode(snap, 'button', /^got it$/i);
    if (gotIt?.ref) {
      await browse.click(tab, { ref: gotIt.ref }).catch(() => undefined);
      await sleep(Math.min(settleMs, 600));
      snap = parseSnapshot(await browse.snapshot(tab));
    }

    // 1. Upload all photos in one shot.
    if (stagedPhotos.length > 0) {
      try {
        await browse.upload(tab, { selector: 'input[type=file]', files: stagedPhotos, timeout: 30_000 });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return { outcome: 'fallback', reason: `Mercari photo upload via selector failed (${msg})` };
      }
      await sleep(settleMs * 2);
      snap = parseSnapshot(await browse.snapshot(tab));
      const hasThumb = Boolean(findNode(snap, 'button', /thumbnail/i, { requireRef: false }));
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
    if (shippingSelected) {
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

    // 5. Handle Brand.
    if (draft.brand) {
      const brandPick = batch.choices['suggested_brand'];
      if (brandPick && brandPick.selectedIndex !== null && brandPick.confidence >= minConfidence) {
        const box = suggestedBrandBoxes[brandPick.selectedIndex]!;
        if (!box.checked && box.ref) await browse.click(tab, { ref: box.ref });
      } else {
        const brandInput = findNode(snap, 'textbox', /select brand/i);
        if (brandInput?.ref) {
          await browse.fill(tab, { ref: brandInput.ref, value: draft.brand });
          await sleep(settleMs);
          const brandSnap = parseSnapshot(await browse.snapshot(tab));
          const brandOpts = findAllNodes(brandSnap, 'option');
          if (brandOpts.length > 0) {
            const brandRes = await options.decisions.batchDecide(itemInput, [
              {
                id: 'brand_option',
                instructions: `Pick the autocomplete brand option that best matches "${draft.brand}", or none if unrelated.`,
                options: brandOpts.map((n) => n.name),
                noneOption: { label: 'No match', description: 'None of these options match the item brand.' },
              },
            ]);
            const picked = brandRes.choices['brand_option'];
            if (picked && picked.selectedIndex !== null && picked.confidence >= minConfidence) {
              await browse.click(tab, { ref: brandOpts[picked.selectedIndex]!.ref! });
            } else {
              const noBrand = findNode(brandSnap, 'checkbox', /no brand/i);
              if (noBrand?.ref && !noBrand.checked) await browse.click(tab, { ref: noBrand.ref });
            }
          }
        }
      }
    } else {
      const noBrand = findNode(snap, 'checkbox', /no brand/i);
      if (noBrand?.ref && !noBrand.checked) await browse.click(tab, { ref: noBrand.ref });
    }

    // 6. Handle Category if missing or rejected by Gemini Decision 2.
    if (!categoryButton || (batch.nouls['category_ok'] && !batch.nouls['category_ok'].yes)) {
      const catTrigger = categoryButton ?? findNode(snap, ['button', 'combobox'], /category/i);
      if (!catTrigger?.ref) {
        return { outcome: 'fallback', reason: 'Mercari category selector not found' };
      }
      await browse.click(tab, { ref: catTrigger.ref });
      await sleep(settleMs);
      const pickedCategory = await walkMercariCategoryPicker(browse, tab, options.decisions, itemInput, draft, minConfidence, settleMs);
      if (!pickedCategory) {
        return { outcome: 'fallback', reason: 'Could not confidently select Mercari category' };
      }
    }

    // Refresh snapshot after brand/category.
    await sleep(Math.min(settleMs, 800));
    snap = parseSnapshot(await browse.snapshot(tab));

    // 7. Handle Shipping if not selected or rejected.
    const latestShippingBox = findNode(snap, 'textbox', /selectshipping/i);
    const needsShipping =
      !shippingSelected ||
      !latestShippingBox?.value ||
      /add title and category/i.test(latestShippingBox.value) ||
      (batch.nouls['shipping_ok'] && !batch.nouls['shipping_ok'].yes);
    if (needsShipping && latestShippingBox?.ref) {
      const ok = await configureMercariShipping(browse, tab, latestShippingBox.ref, options.decisions, itemInput, draft, minConfidence, settleMs);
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
        const draftUrl = postMeta.url && postMeta.url !== MERCARI_SELL_URL ? postMeta.url : undefined;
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
    return handlePublisherError(error, 'Mercari', liveSubmitClicked, undefined, () => {
      keepTabOpen = true;
    });
  } finally {
    if (tab !== undefined && !keepTabOpen) {
      await browse.closeTab(tab);
    }
  }
}

async function walkMercariCategoryPicker(
  browse: BrowseClient,
  tab: number | string,
  decisions: DecisionsClient,
  itemInput: DecisionInputPart[],
  draft: Draft,
  minConfidence: number,
  settleMs: number,
): Promise<boolean> {
  for (let depth = 0; depth < 4; depth += 1) {
    const snap = parseSnapshot(await browse.snapshot(tab));
    const dialogNodes = findSectionNodes(snap, 'dialog', /.*/);
    const scope = dialogNodes.length > 0 ? dialogNodes : snap;
    const options = findAllNodes(scope, ['button', 'option', 'listitem']).filter(
      (n) => Boolean(n.ref) && n.name.length > 1 && !/^(close|back|cancel|done|save|clear|skip)/i.test(n.name),
    );
    if (options.length === 0) return depth > 0;
    const res = await decisions.batchDecide(itemInput, [
      {
        id: 'category_step',
        instructions: `Choose the Mercari category option that best matches "${draft.title}" (categoryHint: "${draft.categoryHint}").`,
        options: options.map((n) => n.name),
      },
    ]);
    const pick = res.choices['category_step'];
    if (!pick || pick.selectedIndex === null || pick.confidence < minConfidence) return false;
    await browse.click(tab, { ref: options[pick.selectedIndex]!.ref! });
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

  // Fill weight inputs if Mercari asks for lbs/oz (typically two numeric textboxes with "0").
  const weightBoxes = findAllNodes(snap, 'textbox').filter((n) => /^(0|lb|lbs|oz|weight|pound|ounce)/i.test(n.name));
  if (weightBoxes.length >= 2) {
    const w = defaultWeightForTier(draft.shippingTier);
    await browse.fill(tab, {
      fields: [
        { ref: weightBoxes[0]!.ref!, value: w.lbs },
        { ref: weightBoxes[1]!.ref!, value: w.oz },
      ],
    });
    // Select buyer pays shipping ("Yes" / buyer pays) if shown.
    const yesRadio = findNode(snap, 'radio', /^yes$/i);
    if (yesRadio?.ref && !yesRadio.checked) await browse.click(tab, { ref: yesRadio.ref });
    const nextBtn = findNode(snap, 'button', /^next$/i);
    if (nextBtn?.ref) {
      await browse.click(tab, { ref: nextBtn.ref });
      await sleep(settleMs);
      snap = parseSnapshot(await browse.snapshot(tab));
    }
  }

  const carrierRadios = findAllNodes(snap, 'radio').filter((n) => !/^(mercariShipping|shipOnYourOwn|new|like new|good|fair|poor)$/i.test(n.name));
  if (carrierRadios.length > 1) {
    const namedRadios = carrierRadios.map((n, idx) => n.name || `Carrier option ${idx + 1}`);
    const res = await decisions.batchDecide(itemInput, [
      {
        id: 'carrier',
        instructions: `Pick the best standard carrier option for shippingTier "${draft.shippingTier}" (${shippingTierDescription(draft.shippingTier)}).`,
        options: namedRadios,
      },
    ]);
    const pick = res.choices['carrier'];
    if (pick && pick.selectedIndex !== null && pick.confidence >= minConfidence) {
      await browse.click(tab, { ref: carrierRadios[pick.selectedIndex]!.ref! });
    } else {
      await browse.click(tab, { ref: carrierRadios[0]!.ref! });
    }
  } else if (carrierRadios.length === 1) {
    await browse.click(tab, { ref: carrierRadios[0]!.ref! });
  }

  const saveBtn = findNode(snap, 'button', /^save$/i);
  if (!saveBtn?.ref) return false;
  await browse.click(tab, { ref: saveBtn.ref });
  await sleep(settleMs);
  return true;
}

/**
 * Publishes (or saves a draft) on eBay using `browse` CLI + Gemini Decision 2.
 */
export async function publishEbayWithDecisions(
  listing: Listing,
  mode: PublishMode,
  stagedPhotos: string[],
  options: DecisionPublisherOptions,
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

  let tab: number | string | undefined;
  let keepTabOpen = false;
  let draftUrl: string | undefined;
  let liveSubmitClicked = false;

  try {
    const itemInput = buildItemDecisionInput(listing, 'ebay', stagedPhotos, options.includeCoverPhoto ?? true);
    const nav = await browse.navigate({
      url: EBAY_PRELIST_URL,
      group: 'ebay-publish',
      allowedOrigins: EBAY_ALLOWED_ORIGINS,
      keepOpen: true,
    });
    tab = nav.tab;
    await browse.waitFor(tab, { load: 'settle', timeout: 12_000 }).catch(() => undefined);

    let meta = await readPageMeta(browse, tab);
    const gate = await detectGateOrWall(meta, options.decisions, 'eBay', mode);
    if (gate) {
      keepTabOpen = true;
      return { outcome: 'done', result: { status: 'needs_human', detail: gate } };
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
      const catInput = findNode(snap, 'textbox', /enter a category/i);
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
        snap = parseSnapshot(await browse.snapshot(tab));
      }

      const continueNoMatch = findNode(snap, 'button', /continue without match/i);
      if (continueNoMatch?.ref) {
        await browse.click(tab, { ref: continueNoMatch.ref });
        await sleep(settleMs);
        snap = parseSnapshot(await browse.snapshot(tab));
      }

      // Condition dialog ("Confirm details" / "Select the condition of your item").
      const condRadios = findAllNodes(snap, 'radio');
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
        await sleep(Math.min(settleMs, 600));
        snap = parseSnapshot(await browse.snapshot(tab));
      }

      const continueListing = findNode(snap, 'button', /continue to listing/i);
      if (!continueListing?.ref) {
        return { outcome: 'fallback', reason: 'eBay Continue to listing button not found' };
      }
      await browse.click(tab, { ref: continueListing.ref });
      await browse.waitFor(tab, { url: '/lstng', timeout: 20_000 }).catch(() => undefined);
      await browse.waitFor(tab, { load: 'settle', timeout: 15_000 }).catch(() => undefined);
      meta = await readPageMeta(browse, tab);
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

    // Step 4: Fill Item Title.
    const titleBox = findNode(snap, 'textbox', /item title/i);
    if (!titleBox?.ref) {
      return { outcome: 'fallback', reason: 'eBay Item title textbox not found', draftUrl };
    }
    await browse.fill(tab, { ref: titleBox.ref, value: draft.title });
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
    );
    if (!specificsOk.ok) {
      return { outcome: 'fallback', reason: specificsOk.reason, draftUrl };
    }

    // Refresh snapshot after specifics.
    snap = parseSnapshot(await browse.snapshot(tab));

    // Step 6: Optional Description / Condition description (skip empty description).
    const descText = composeDescription(draft);
    if (descText) {
      const descBox = findNode(snap, 'textbox', /^description$/i);
      if (descBox?.ref) {
        await browse.fill(tab, { ref: descBox.ref, value: descText }).catch(() => undefined);
      }
    }

    // Step 7: Verify Buy It Now format and fill Item price.
    const formatBtn = findNode(snap, 'button', /^format\b/i, { requireRef: false });
    if (formatBtn && !/buy it now/i.test(formatBtn.name)) {
      return { outcome: 'fallback', reason: `eBay listing format is "${formatBtn.name}" instead of Buy It Now`, draftUrl };
    }
    const priceBox = findNode(snap, 'textbox', /item price/i);
    if (!priceBox?.ref) {
      return { outcome: 'fallback', reason: 'eBay Item price textbox not found', draftUrl };
    }
    await browse.fill(tab, { ref: priceBox.ref, value: String(price) });
    await browse.press(tab, { ref: priceBox.ref, key: 'Tab' });
    await sleep(Math.min(settleMs, 600));

    // Step 8: Fill standard package weight if weight boxes are present and empty.
    snap = parseSnapshot(await browse.snapshot(tab));
    const lbsBox = findNode(snap, 'textbox', /weight in pounds/i);
    const ozBox = findNode(snap, 'textbox', /weight in ounces/i);
    if (lbsBox?.ref && !lbsBox.value) {
      const w = defaultWeightForTier(draft.shippingTier);
      const weightFields: { ref: string; value: string }[] = [{ ref: lbsBox.ref, value: w.lbs }];
      if (ozBox?.ref && !ozBox.value) weightFields.push({ ref: ozBox.ref, value: w.oz });
      await browse.fill(tab, { fields: weightFields }).catch(() => undefined);
    }

    // Step 9: Submit ("Save for later" or "List it").
    snap = parseSnapshot(await browse.snapshot(tab));
    const submitBtn = findNode(snap, 'button', mode === 'live' ? /^list it$/i : /^save for later$/i);
    if (!submitBtn?.ref) {
      return {
        outcome: 'fallback',
        reason: `eBay ${mode === 'live' ? 'List it' : 'Save for later'} button not found`,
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
      if (/\/sh\/lst\/drafts/i.test(postMeta.url) || /draft\s+saved/i.test(postMeta.bodySnippet)) {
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
    return handlePublisherError(error, 'eBay', liveSubmitClicked, draftUrl, () => {
      keepTabOpen = true;
    });
  } finally {
    if (tab !== undefined && !keepTabOpen) {
      await browse.closeTab(tab);
    }
  }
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
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const requiredNodes = findSectionNodes(initialSnap, 'group', /^required$/i);
  if (requiredNodes.length === 0) return { ok: true };

  // Find unfilled required buttons (eBay renders required specifics as buttons like "Brand - Required" or "Type —").
  const unfilled = requiredNodes.filter(
    (n) =>
      n.role === 'button' &&
      Boolean(n.ref) &&
      !n.disabled &&
      /(?:^|\s)(?:—|-|select|add|required|enter)\b/i.test(n.name) &&
      !/^help\b/i.test(n.name),
  );
  if (unfilled.length === 0) return { ok: true };

  // Limit iterations so we never loop endlessly on a dynamic form.
  for (const field of unfilled.slice(0, 8)) {
    const label = field.name.replace(/\s*(?:—|-|required|select).*$/i, '').trim() || field.name;
    await browse.click(tab, { ref: field.ref! });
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
          instructions: `Choose the most accurate value for the required eBay Item Specific "${label}" based strictly on the item facts/photo. If not determinable, pick a neutral option like "Does not apply" or "Unbranded" if available, otherwise pick none.`,
          options: menuOptions.map((n) => n.name),
          noneOption: {
            label: 'Cannot answer',
            description: 'None of these options are supported by the item facts or neutral.',
          },
        },
      ]);
      const pick = choiceRes.choices['specific'];
      if (pick && pick.selectedIndex !== null && pick.confidence >= minConfidence) {
        await browse.click(tab, { ref: menuOptions[pick.selectedIndex]!.ref! });
        await sleep(Math.min(settleMs, 500));
        continue;
      }
      await browse.press(tab, { key: 'Escape' }).catch(() => undefined);
      return { ok: false, reason: `Required eBay field "${label}" could not be answered confidently` };
    }

    // If a Brand textbox opened, fill draft.brand or "Unbranded".
    if (/^brand$/i.test(label)) {
      const box = findNode(menuSnap, 'textbox', /brand|search|enter/i);
      if (box?.ref) {
        await browse.fill(tab, { ref: box.ref, value: draft.brand ?? 'Unbranded' });
        await browse.press(tab, { ref: box.ref, key: 'Enter' }).catch(() => undefined);
        await sleep(Math.min(settleMs, 500));
        continue;
      }
    }

    await browse.press(tab, { key: 'Escape' }).catch(() => undefined);
    return { ok: false, reason: `Required eBay field "${label}" had an unsupported control` };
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
  const desc = draft.description.trim();
  const flaws = draft.flaws?.trim() ?? '';
  if (desc && flaws && !desc.toLowerCase().includes(flaws.toLowerCase())) {
    return `${desc}\n\nFlaws: ${flaws}`;
  }
  return desc || (flaws ? `Flaws: ${flaws}` : '');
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
