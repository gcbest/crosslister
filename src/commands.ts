import { cleanTitle, parseCondition, parsePrice, parseQuantity, parseShipping } from './draft.ts';
import { formatPrice } from './messages.ts';
import {
  ALL_PLATFORMS,
  PLATFORM_NAMES,
  PLATFORM_TOKEN_PATTERN,
  PLATFORM_TOKENS,
  resolvePlatformToken,
} from './platforms.ts';
import { parseDimensions, parseWeight, shippingTierFromWeight } from './shipping.ts';
import { priceForPlatform } from './types.ts';
import type { Draft, Platform, PublishMode } from './types.ts';
import { findListingLinks, platformForUrl } from './urls.ts';
import type { ListingLink } from './urls.ts';

/** No platform means the shared price, and for a drop the price on every site. */
export type PriceChange =
  | { kind: 'set'; platform?: Platform; price: number }
  | { kind: 'drop'; platform?: Platform; amount: number; unit: '$' | '%' };

/** `photo` counts from 1, as listed before the message. */
export interface PhotoChange {
  kind: 'cover' | 'remove';
  photo: number;
}

export type ThreadCommand =
  | {
      kind: 'edit';
      edits: Partial<Draft>;
      clear: ('brand' | 'flaws' | 'weight' | 'dimensions' | 'quantity')[];
      /** In order. Only there when a plain `edits.price` cannot say it; then `edits.price` is not set. */
      prices?: PriceChange[];
      photos?: PhotoChange[];
      errors: string[];
      /** Text that is not a known command, for the AI to apply as an edit. */
      freeform: string;
      go?: { mode?: PublishMode; platform?: Platform; platforms?: Platform[] };
      update?: { platform?: Platform };
    }
  | { kind: 'cancel' }
  | { kind: 'retry' }
  | { kind: 'sold'; platform?: Platform }
  | { kind: 'delist'; platform?: Platform }
  | { kind: 'live'; platform?: Platform; url?: string }
  | { kind: 'status' }
  | { kind: 'check_sales' }
  | { kind: 'sync_status' }
  | { kind: 'help' };

export type ChannelCommand = 'check_sales' | 'sync_status' | 'status' | 'help';

const TARGET_PATTERN = `${PLATFORM_TOKEN_PATTERN}|both|all`;
const SOLD_RE = new RegExp(`^sold(?: (?:on )?(${TARGET_PATTERN}))?$`);
const DELIST_RE = new RegExp(`^delist(?: (?:from |on )?(${TARGET_PATTERN}))?$`);
const LIVE_RE = new RegExp(`^live(?:\\s+(?:on\\s+)?(${PLATFORM_TOKEN_PATTERN}))?(?:\\s+(https:\\/\\/\\S+))?$`, 'i');
const GO_MODE_THEN_TARGET = new RegExp(`^(?<mode>live|draft)(?: (?:on |to )?(?<target>${TARGET_PATTERN}))?$`);
const GO_TARGET_THEN_MODE = new RegExp(`^(?:(?:on |to )?(?<target>${TARGET_PATTERN}))(?: (?<mode>live|draft))?$`);
const UPDATE_RE = new RegExp(`^update(?: (?:on )?(${TARGET_PATTERN}))?$`);
const DROP_RE = new RegExp(
  `^(?:price )?drop(?: price)?(?: (?:on )?(${TARGET_PATTERN}))?(?: price)?(?: by)? (-?\\$?\\s?-?[\\d.,]+\\s?%?)(?: (?:on )?(${TARGET_PATTERN}))?$`,
);
const SITE_PRICE_RE = new RegExp(
  `^(?:(price)(?: on| for)? (${PLATFORM_TOKEN_PATTERN})|(${PLATFORM_TOKEN_PATTERN})( price)?)(?:\\s*[:=]\\s*| )(?:to |at )?(\\S.*)$`,
);

function parseTarget(token: string | undefined): Platform | undefined {
  if (!token || token === 'both' || token === 'all') return undefined;
  return resolvePlatformToken(token);
}

/** Normalizes non-breaking spaces and outer whitespace. */
export function plainText(text: string): string {
  return text.replace(/ /g, ' ').trim();
}

export function parseChannelCommand(text: string): ChannelCommand | null {
  switch (simplify(plainText(text))) {
    case 'check sales':
    case 'check sale':
      return 'check_sales';
    case 'sync':
    case 'sync status':
    case 'sync listings':
      return 'sync_status';
    case 'status':
    case 'list':
      return 'status';
    case 'help':
      return 'help';
    default:
      return null;
  }
}

export function parseThreadCommand(text: string): ThreadCommand {
  const plain = plainText(text);
  const simple = simplify(plain);

  const channel = parseChannelCommand(plain);
  if (channel) return { kind: channel };
  if (simple === 'cancel') return { kind: 'cancel' };
  if (simple === 'retry') return { kind: 'retry' };
  const delist = DELIST_RE.exec(simple);
  if (delist) {
    const platform = parseTarget(delist[1]);
    return platform ? { kind: 'delist', platform } : { kind: 'delist' };
  }
  const sold = SOLD_RE.exec(simple);
  if (sold) {
    const platform = parseTarget(sold[1]);
    return platform ? { kind: 'sold', platform } : { kind: 'sold' };
  }
  const live = LIVE_RE.exec(plain);
  if (live) {
    const url = live[2];
    const named = resolvePlatformToken(live[1]);
    return { kind: 'live', platform: named ?? platformForUrl(url), url };
  }
  return parseEdits(plain);
}

export type EditCommand = Extract<ThreadCommand, { kind: 'edit' }>;

/** A top-level message that asks for an existing listing to be cross-listed. */
export interface LinkRequest {
  link: ListingLink;
  /** How many other listing links the message has. Only one item per message is cross-listed. */
  otherLinks: number;
  /** "live" or "draft" in the message; otherwise PUBLISH_MODE applies. */
  mode?: PublishMode;
  /** Show the imported draft and wait for "go" rather than cross-listing at once. */
  review: boolean;
  /** Explicit target site(s) named in the message (e.g. "to etsy"); omitted means all other enabled sites. */
  targets?: Platform[];
  /** Edits to make to the imported item before it is cross-listed. */
  edits: EditCommand;
  /** Says "crosslist" (or the like), so photos attached to the message belong to this item. */
  explicit: boolean;
  /** Nothing in it but the link and words such as "crosslist", "live" or "review". */
  bare: boolean;
}

const LINK_KEYWORDS = new Set(['crosslist', 'cross-list', 'xlist', 'import', 'relist']);
const LINK_FILLER = new Set([
  ...LINK_KEYWORDS, ...PLATFORM_TOKENS, 'cross', 'list', 'copy', 'please', 'pls', 'plz', 'thanks', 'thank', 'thx', 'you', 'this',
  'it', 'item', 'listing', 'my', 'from', 'to', 'on', 'onto', 'over', 'across', 'the', 'other', 'site', 'sites', 'both', 'all',
  'and', 'as', 'a', 'an', 'go', 'now', 'publish', 'post', 'only', 'auto', 'automatically', 'for', 'me', 'just', 'here', 'is',
  'can', 'could', 'would',
]);
const MODE_WORDS: Record<string, PublishMode | 'review'> = {
  live: 'live',
  draft: 'draft',
  drafts: 'draft',
  review: 'review',
  preview: 'review',
  hold: 'review',
  wait: 'review',
};

/**
 * Reads a channel message holding a link to a supported marketplace listing: the link, optional
 * words such as "crosslist", "live", "draft", "review", or target sites ("to etsy"), and optional
 * edits ("price 40, shipping heavy"). Null when the message has no listing link.
 */
export function parseLinkMessage(text: string): LinkRequest | null {
  const links = findListingLinks(text);
  const link = links[0];
  if (!link) return null;
  const rest = plainText(text).replace(/\bhttps?:\/\/[^\s,;]+/gi, ' ');
  let mode: PublishMode | undefined;
  let review = false;
  let explicit = false;
  const targets: Platform[] = [];
  const addTarget = (platform: Platform | undefined) => {
    if (platform && platform !== link.platform && !targets.includes(platform)) targets.push(platform);
  };
  const kept: string[] = [];
  for (const part of rest.split(/(,(?!\d{3}(?!\d))|;|\n)/)) {
    if (part === ',' || part === ';' || part === '\n') {
      kept.push(part);
      continue;
    }
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    const words = tokens.map((token) => token.toLowerCase().replace(/^[^a-z0-9$]+|[^a-z0-9%]+$/g, ''));
    const known = (word: string) => word === '' || LINK_FILLER.has(word) || word in MODE_WORDS;
    if (words.every(known)) {
      for (const word of words) {
        const meaning = MODE_WORDS[word];
        if (meaning === 'review') review = true;
        else if (meaning) mode = meaning;
        if (LINK_KEYWORDS.has(word) || (word === 'list' && words.includes('cross'))) explicit = true;
        addTarget(resolvePlatformToken(word));
      }
      // Drop its separator too, so it does not end up inside a free-text value such as flaws.
      if (/^[,;\n]$/.test(kept.at(-1) ?? '')) kept.pop();
      continue;
    }
    // "crosslist price 40", "crosslist to etsy price 40" or "live price 40": leading keywords/modes are not part of the edit.
    let skip = 0;
    while (skip < words.length && (LINK_KEYWORDS.has(words[skip]!) || ['please', 'pls'].includes(words[skip]!))) {
      if (LINK_KEYWORDS.has(words[skip]!)) explicit = true;
      skip += 1;
    }
    let leadSkip = skip;
    let leadMode: PublishMode | undefined;
    let leadReview = false;
    const leadTargets: Platform[] = [];
    while (leadSkip < words.length) {
      const word = words[leadSkip]!;
      if (word in MODE_WORDS || word === 'go') {
        const meaning = MODE_WORDS[word];
        if (meaning === 'review') leadReview = true;
        else if (meaning) leadMode = meaning;
        leadSkip += 1;
        continue;
      }
      if ((word === 'to' || word === 'on' || word === 'onto') && leadSkip + 1 < words.length) {
        const target = resolvePlatformToken(words[leadSkip + 1]);
        if (target) {
          leadTargets.push(target);
          leadSkip += 2;
          continue;
        }
      }
      break;
    }
    if (leadSkip > skip && leadSkip < tokens.length) {
      const candidate = parseEdits(tokens.slice(leadSkip).join(' ')) as EditCommand;
      if (candidate.freeform === '') {
        skip = leadSkip;
        if (leadReview) review = true;
        if (leadMode) mode = leadMode;
        for (const target of leadTargets) addTarget(target);
      }
    }
    kept.push(skip > 0 ? tokens.slice(skip).join(' ') : part);
  }
  const edits = parseEdits(kept.join('')) as EditCommand;
  if (edits.go?.mode) mode = edits.go.mode;
  if (edits.go?.platform) addTarget(edits.go.platform);
  if (edits.go?.platforms) {
    for (const platform of edits.go.platforms) addTarget(platform);
  }
  delete edits.go;
  delete edits.update; // nothing is on the target site(s) yet
  const bare =
    Object.keys(edits.edits).length === 0 &&
    edits.clear.length === 0 &&
    edits.errors.length === 0 &&
    !edits.prices &&
    !edits.photos &&
    edits.freeform === '';
  return {
    link,
    otherLinks: links.length - 1,
    ...(mode ? { mode } : {}),
    ...(targets.length > 0 ? { targets } : {}),
    review,
    edits,
    explicit,
    bare,
  };
}

/** The structured part of an edit (fields, prices, clears). Free text and photos are left to the caller. */
export function applyDraftEdits(draft: Draft, command: EditCommand): { draft: Draft; errors: string[] } {
  const { price, ...edits } = command.edits;
  const changes: PriceChange[] = command.prices ?? (price === undefined ? [] : [{ kind: 'set', price }]);
  const nextEdits: Partial<Draft> = { ...edits };
  if (nextEdits.weight && nextEdits.shippingTier === undefined) {
    nextEdits.shippingTier = shippingTierFromWeight(nextEdits.weight);
  }
  const priced = applyPriceChanges({ ...draft, ...nextEdits }, changes);
  for (const field of command.clear) delete priced.draft[field];
  return { draft: priced.draft, errors: [...command.errors, ...priced.errors] };
}

const FREE_TEXT = new Set(['title', 'description', 'brand', 'category', 'flaws']);

function parseGo(segment: string): { mode?: PublishMode; platform?: Platform; platforms?: Platform[] } | null {
  const head = /^(?:go|yes|y)(?: (.*))?$/.exec(simplify(segment));
  if (!head) return null;
  const rest = head[1];
  if (!rest) return {};
  const match = GO_MODE_THEN_TARGET.exec(rest) ?? GO_TARGET_THEN_MODE.exec(rest);
  if (match) {
    const mode = match.groups?.['mode'] as PublishMode | undefined;
    const platform = parseTarget(match.groups?.['target']);
    return { ...(mode ? { mode } : {}), ...(platform ? { platform } : {}) };
  }
  const tokens = rest.split(/\s+/).filter(Boolean);
  let mode: PublishMode | undefined;
  const platforms: Platform[] = [];
  for (const token of tokens) {
    if (token === 'live' || token === 'draft') {
      if (mode) return null;
      mode = token;
      continue;
    }
    if (token === 'on' || token === 'to' || token === 'and' || token === '&' || token === '+') continue;
    const resolved = resolvePlatformToken(token);
    if (!resolved) return null;
    if (!platforms.includes(resolved)) platforms.push(resolved);
  }
  if (platforms.length === 0) return null;
  if (platforms.length === 1) return { ...(mode ? { mode } : {}), platform: platforms[0] };
  return { ...(mode ? { mode } : {}), platforms };
}

function parseEdits(text: string): ThreadCommand {
  const command: Extract<ThreadCommand, { kind: 'edit' }> = {
    kind: 'edit',
    edits: {},
    clear: [],
    errors: [],
    freeform: '',
  };
  const prices: PriceChange[] = [];
  const photos: PhotoChange[] = [];
  let field = '';
  let value = '';
  const freeform: string[] = [];
  const finish = () => {
    if (field) applyField(command, prices, field, value.trim());
    field = '';
    value = '';
  };

  // Split on commas, semicolons and newlines, but not inside numbers such as 1,200.
  for (const part of text.split(/(,(?!\d{3}(?!\d))|;|\n)/)) {
    const segment = part.trim();
    if (segment === ',' || segment === ';' || part === '\n') {
      if (FREE_TEXT.has(field)) value += part; // may turn out to be punctuation inside the value
      continue;
    }
    if (!segment) continue;
    const go = parseGo(segment);
    const update = UPDATE_RE.exec(simplify(segment));
    const price = /^(?:price\s*(?:to|:|=)?\s*)?(\$\s*[\d.,]+|[\d.,]+(?=\s*$))$/i.exec(segment);
    const edit =
      /^(price|quantity|qty|title|description|desc|condition|brand|category|shipping|ship|weight|wt|dimensions?|dims?|flaws?)(?:\s*[:=]\s*|\s+)(\S[\s\S]*)$/i.exec(
        segment,
      );
    const bareNumber = price && !/^price|^\$/i.test(segment);
    const photo = parsePhotoChange(segment);
    const drop = parseDrop(segment);
    const sitePrice = parseSitePrice(segment, FREE_TEXT.has(field));
    if (go || update || photo || drop || sitePrice || (price && !bareNumber) || (edit && startsField(edit[1]!, edit[2]!, field))) {
      value = value.replace(/[,;\s]+$/, '');
      finish();
      if (go) {
        command.go = go;
      } else if (update) {
        const platform = parseTarget(update[1]);
        command.update = platform ? { platform } : {};
      } else if (photo) {
        photos.push(photo);
      } else if (drop || sitePrice) {
        const change = (drop ?? sitePrice)!;
        if (typeof change === 'string') command.errors.push(change);
        else prices.push(change);
      } else if (price) {
        applyField(command, prices, 'price', price[1]!);
      } else {
        field = canonicalField(edit![1]!);
        value = edit![2]!;
        if (!FREE_TEXT.has(field)) finish();
      }
    } else if (FREE_TEXT.has(field)) {
      value += part.startsWith(' ') ? part : ` ${part}`.slice(value.endsWith('\n') ? 1 : 0);
    } else {
      const updateInstruction = /^update\s+(\S[\s\S]*)$/i.exec(segment);
      if (updateInstruction && !command.update) {
        command.update = {};
        freeform.push(updateInstruction[1]!.trim());
      } else {
        freeform.push(segment);
      }
    }
  }
  finish();
  command.freeform = freeform.join(', ');
  const last = prices.at(-1);
  if (last && prices.every((change) => change.kind === 'set' && !change.platform)) command.edits.price = (last as { price: number }).price;
  else if (last) command.prices = prices;
  if (photos.length > 0) command.photos = photos;
  return command;
}

function parsePhotoChange(segment: string): PhotoChange | null {
  const match = /^(?:(?:set )?(cover|cover photo|main photo)|(?:remove|delete) photo) #?(\d+)$/.exec(simplify(segment));
  return match ? { kind: match[1] ? 'cover' : 'remove', photo: Number(match[2]) } : null;
}

/** "drop 5", "drop $5", "drop 10%", "drop ebay 5". A string is what is wrong with it. */
function parseDrop(segment: string): PriceChange | string | null {
  const match = DROP_RE.exec(simplify(segment));
  if (!match) return null;
  const raw = match[2]!.replace(/\s/g, '');
  const percent = raw.endsWith('%');
  const amount = percent ? Number(raw.slice(0, -1)) : parsePrice(raw);
  if (amount === null || !(amount > 0) || (percent && amount >= 100)) {
    return percent ? `"drop ${raw}" must be more than 0% and less than 100%` : `"drop ${raw}" is not an amount above $0`;
  }
  const platform = parseTarget(match[1] ?? match[3]);
  return { kind: 'drop', ...(platform ? { platform } : {}), amount, unit: percent ? '%' : '$' };
}

/** "price ebay 48", "ebay price 48", "ebay $48". A string is what is wrong with it. */
function parseSitePrice(segment: string, inFreeText: boolean): PriceChange | string | null {
  const match = SITE_PRICE_RE.exec(simplify(segment));
  if (!match) return null;
  const [, before, platform, platformFirst, after, value = ''] = match;
  const named = Boolean(before || after);
  const price = parsePrice(value);
  // Without the word "price" it has to look like one, and inside free text it must not be prose.
  const looksLikePrice = inFreeText && !named ? /^\$\s?[\d.,]+$/ : /^\$?\s?[\d.,]+$/;
  if ((inFreeText || !named) && !looksLikePrice.test(value)) return null;
  if (price === null) return `"${value}" is not a price above 0`;
  const resolved = resolvePlatformToken(platform ?? platformFirst);
  if (!resolved) return null;
  return { kind: 'set', platform: resolved, price };
}

/** Applies price changes in order. One that cannot be applied is reported and changes nothing. */
export function applyPriceChanges(draft: Draft, changes: PriceChange[]): { draft: Draft; errors: string[] } {
  const errors: string[] = [];
  let { price } = draft;
  let own: Partial<Record<Platform, number>> = { ...draft.platformPrices };
  for (const change of changes) {
    if (change.kind === 'set') {
      if (change.platform) own[change.platform] = change.price;
      else {
        price = change.price;
        own = {}; // a shared price means the same price everywhere
      }
      continue;
    }
    const { platform, amount, unit } = change;
    const lower = (from: number): number => {
      const to = Math.round((unit === '%' ? from * (1 - amount / 100) : from - amount) * 100) / 100;
      if (!(to > 0)) {
        const where = platform ? ` on ${PLATFORM_NAMES[platform]}` : '';
        errors.push(`Cannot drop ${formatPrice(from)}${where} by ${unit === '%' ? `${amount}%` : formatPrice(amount)}: the price must stay above $0`);
      }
      return to;
    };
    const before = errors.length;
    if (platform) {
      const lowered = lower(priceForPlatform({ ...draft, price, platformPrices: own }, platform));
      if (errors.length === before) own[platform] = lowered;
      continue;
    }
    const lowered = lower(price);
    const loweredOwn: Partial<Record<Platform, number>> = {};
    for (const site of ALL_PLATFORMS) {
      const from = own[site];
      if (from !== undefined) loweredOwn[site] = lower(from);
    }
    if (errors.length > before) continue;
    price = lowered;
    own = loweredOwn;
  }
  const next: Draft = { ...draft, price };
  if (Object.keys(own).length > 0) next.platformPrices = own;
  else delete next.platformPrices;
  return { draft: next, errors };
}

/** Moves and removes photos. All or nothing: with any error, the photos stay as they were. */
export function applyPhotoChanges<T>(photos: T[], changes: PhotoChange[]): { photos: T[]; errors: string[] } {
  const errors: string[] = [];
  // Numbers refer to the order before the message, so "remove photo 1, remove photo 2" is photos 1 and 2.
  let order = [...photos.keys()];
  for (const { kind, photo } of changes) {
    const at = photo - 1;
    if (at < 0 || at >= photos.length) {
      errors.push(`There is no photo ${photo} (this listing has ${photos.length})`);
    } else if (!order.includes(at)) {
      errors.push(`Photo ${photo} is already being removed`);
    } else if (kind === 'cover') {
      order = [at, ...order.filter((index) => index !== at)];
    } else if (order.length === 1) {
      errors.push('A listing needs at least one photo, so the last one cannot be removed');
    } else {
      order = order.filter((index) => index !== at);
    }
  }
  return errors.length > 0 ? { photos, errors } : { photos: order.map((index) => photos[index]!), errors };
}

/** Inside free text, "condition is great" is prose; only a valid value starts a new field. */
function startsField(name: string, value: string, openField: string): boolean {
  const field = canonicalField(name);
  if (field === 'price') return !FREE_TEXT.has(openField) || parsePrice(value) !== null;
  if (field === 'quantity') {
    return !FREE_TEXT.has(openField) || /^(none|no|n\/a|-|clear|reset)$/i.test(value) || parseQuantity(value) !== null;
  }
  if (field === 'condition') return !FREE_TEXT.has(openField) || parseCondition(value) !== null;
  if (field === 'shipping') return !FREE_TEXT.has(openField) || parseShipping(value) !== null;
  if (field === 'weight') {
    return !FREE_TEXT.has(openField) || /^(none|no|n\/a|-|clear)$/i.test(value) || parseWeight(value) !== null;
  }
  if (field === 'dimensions') {
    return !FREE_TEXT.has(openField) || /^(none|no|n\/a|-|clear)$/i.test(value) || parseDimensions(value) !== null;
  }
  return true;
}

function canonicalField(name: string): string {
  const field = name.toLowerCase();
  if (field === 'qty') return 'quantity';
  if (field === 'desc') return 'description';
  if (field === 'ship') return 'shipping';
  if (field === 'flaw') return 'flaws';
  if (field === 'wt') return 'weight';
  if (field === 'dimension' || field === 'dim' || field === 'dims') return 'dimensions';
  return field;
}

function applyField(command: Extract<ThreadCommand, { kind: 'edit' }>, prices: PriceChange[], field: string, raw: string): void {
  const { edits, errors, clear } = command;
  // Accept "title: X", "title = X" and "price to 40" alike; leave prose values alone.
  const value = raw.replace(/^(?:to\s+(?=[\d$]))/, '').trim();
  switch (field) {
    case 'price': {
      const price = parsePrice(value);
      if (price === null) errors.push(`"${value}" is not a price above 0`);
      else prices.push({ kind: 'set', price });
      break;
    }
    case 'quantity': {
      if (/^(none|no|n\/a|-|clear|reset)$/i.test(value)) clear.push('quantity');
      else {
        const parsed = parseQuantity(value);
        if (parsed === null) errors.push(`"${value}" is not a whole number quantity of at least 1`);
        else if (parsed === 1) clear.push('quantity');
        else edits.quantity = parsed;
      }
      break;
    }
    case 'condition': {
      const condition = parseCondition(value);
      if (!condition) errors.push(`"${value}" is not a condition (New, Like New, Good, Fair, Poor)`);
      else edits.condition = condition;
      break;
    }
    case 'shipping': {
      const tier = parseShipping(value);
      if (!tier) errors.push(`"${value}" is not a shipping tier (small, medium, heavy)`);
      else edits.shippingTier = tier;
      break;
    }
    case 'weight': {
      if (/^(none|no|n\/a|-|clear)$/i.test(value)) clear.push('weight');
      else {
        const parsed = parseWeight(value);
        if (!parsed) errors.push(`"${value}" is not a valid weight (e.g. "12 oz", "2 lb", "1 lb 4 oz")`);
        else edits.weight = parsed;
      }
      break;
    }
    case 'dimensions': {
      if (/^(none|no|n\/a|-|clear)$/i.test(value)) clear.push('dimensions');
      else {
        const parsed = parseDimensions(value);
        if (!parsed) errors.push(`"${value}" is not valid dimensions (e.g. "12x10x4")`);
        else edits.dimensions = parsed;
      }
      break;
    }
    case 'title':
      edits.title = cleanTitle(value);
      break;
    case 'description':
      edits.description = value;
      break;
    case 'category':
      edits.categoryHint = value;
      break;
    case 'brand':
    case 'flaws':
      if (/^(none|no|n\/a|-)$/i.test(value)) clear.push(field);
      else edits[field] = value;
      break;
  }
}

function simplify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[.!]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}
