import { cleanTitle, parseCondition, parsePrice, parseShipping } from './draft.ts';
import { formatPrice } from './messages.ts';
import { PLATFORM_NAMES, PLATFORMS, priceForPlatform } from './types.ts';
import type { Draft, Platform, PublishMode } from './types.ts';
import { findListingLinks } from './urls.ts';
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
      clear: ('brand' | 'flaws')[];
      /** In order. Only there when a plain `edits.price` cannot say it; then `edits.price` is not set. */
      prices?: PriceChange[];
      photos?: PhotoChange[];
      errors: string[];
      /** Text that is not a known command, for the AI to apply as an edit. */
      freeform: string;
      go?: { mode?: PublishMode };
      update?: { platform?: Platform };
    }
  | { kind: 'cancel' }
  | { kind: 'retry' }
  | { kind: 'sold'; platform?: Platform }
  | { kind: 'delist' }
  | { kind: 'live'; platform?: Platform; url?: string }
  | { kind: 'status' }
  | { kind: 'check_sales' }
  | { kind: 'help' };

export type ChannelCommand = 'check_sales' | 'status' | 'help';

/** Turns Slack's message markup back into what the user typed. */
export function plainText(text: string): string {
  return text
    .replace(/<(https?:\/\/[^|>]+)(?:\|[^>]*)?>/g, '$1')
    .replace(/<[@#!][^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/ /g, ' ')
    .trim();
}

export function parseChannelCommand(text: string): ChannelCommand | null {
  switch (simplify(plainText(text))) {
    case 'check sales':
    case 'check sale':
      return 'check_sales';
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
  if (simple === 'delist') return { kind: 'delist' };
  const sold = /^sold(?: (?:on )?(ebay|mercari|both))?$/.exec(simple);
  if (sold) return sold[1] && sold[1] !== 'both' ? { kind: 'sold', platform: sold[1] as Platform } : { kind: 'sold' };
  const live = /^live(?:\s+(?:on\s+)?(ebay|mercari))?(?:\s+(https:\/\/\S+))?$/i.exec(plain);
  if (live) {
    const url = live[2];
    const named = live[1]?.toLowerCase() as Platform | undefined;
    return { kind: 'live', platform: named ?? platformOf(url), url };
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
  /** Edits to make to the imported item before it is cross-listed. */
  edits: EditCommand;
  /** Says "crosslist" (or the like), so photos attached to the message belong to this item. */
  explicit: boolean;
  /** Nothing in it but the link and words such as "crosslist", "live" or "review". */
  bare: boolean;
}

const LINK_KEYWORDS = new Set(['crosslist', 'cross-list', 'xlist', 'import', 'relist']);
const LINK_FILLER = new Set([
  ...LINK_KEYWORDS, 'cross', 'list', 'copy', 'please', 'pls', 'plz', 'thanks', 'thank', 'thx', 'you', 'this', 'it', 'item', 'listing',
  'to', 'on', 'onto', 'over', 'across', 'the', 'other', 'site', 'and', 'as', 'a', 'an', 'go', 'now', 'publish', 'post', 'only',
  'auto', 'automatically', 'for', 'me', 'ebay', 'mercari', 'just', 'here', 'is', 'can', 'could', 'would',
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
 * Reads a channel message holding a link to an eBay or Mercari listing: the link, optional words
 * such as "crosslist", "live", "draft" or "review", and optional edits ("price 40, shipping heavy").
 * Null when the message has no listing link.
 */
export function parseLinkMessage(text: string): LinkRequest | null {
  const links = findListingLinks(text);
  const link = links[0];
  if (!link) return null;
  // Strip Slack <url|label> links before plainText so "<url>,live" keeps its comma separator.
  const withoutSlackLinks = text.replace(/<https?:\/\/[^|>\s]+(?:\|[^>]*)?>/gi, ' ');
  const rest = plainText(withoutSlackLinks).replace(/\bhttps?:\/\/\S+/gi, ' ');
  let mode: PublishMode | undefined;
  let review = false;
  let explicit = false;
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
      }
      // Drop its separator too, so it does not end up inside a free-text value such as flaws.
      if (/^[,;\n]$/.test(kept.at(-1) ?? '')) kept.pop();
      continue;
    }
    // "crosslist price 40" or "live price 40": leading keywords/modes are not part of the edit.
    let skip = 0;
    while (skip < words.length && (LINK_KEYWORDS.has(words[skip]!) || ['please', 'pls'].includes(words[skip]!))) {
      if (LINK_KEYWORDS.has(words[skip]!)) explicit = true;
      skip += 1;
    }
    let modeSkip = skip;
    let leadMode: PublishMode | undefined;
    let leadReview = false;
    while (modeSkip < words.length && (words[modeSkip]! in MODE_WORDS || words[modeSkip] === 'go')) {
      const meaning = MODE_WORDS[words[modeSkip]!];
      if (meaning === 'review') leadReview = true;
      else if (meaning) leadMode = meaning;
      modeSkip += 1;
    }
    if (modeSkip > skip && modeSkip < tokens.length) {
      const candidate = parseEdits(tokens.slice(modeSkip).join(' ')) as EditCommand;
      if (candidate.freeform === '') {
        skip = modeSkip;
        if (leadReview) review = true;
        if (leadMode) mode = leadMode;
      }
    }
    kept.push(skip > 0 ? tokens.slice(skip).join(' ') : part);
  }
  const edits = parseEdits(kept.join('')) as EditCommand;
  if (edits.go?.mode) mode = edits.go.mode;
  delete edits.go;
  delete edits.update; // nothing is on the other site yet
  const bare =
    Object.keys(edits.edits).length === 0 &&
    edits.clear.length === 0 &&
    edits.errors.length === 0 &&
    !edits.prices &&
    !edits.photos &&
    edits.freeform === '';
  return { link, otherLinks: links.length - 1, ...(mode ? { mode } : {}), review, edits, explicit, bare };
}

/** The structured part of an edit (fields, prices, clears). Free text and photos are left to the caller. */
export function applyDraftEdits(draft: Draft, command: EditCommand): { draft: Draft; errors: string[] } {
  const { price, ...edits } = command.edits;
  const changes: PriceChange[] = command.prices ?? (price === undefined ? [] : [{ kind: 'set', price }]);
  const priced = applyPriceChanges({ ...draft, ...edits }, changes);
  for (const field of command.clear) delete priced.draft[field];
  return { draft: priced.draft, errors: [...command.errors, ...priced.errors] };
}

const FREE_TEXT = new Set(['title', 'description', 'brand', 'category', 'flaws']);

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
    const go = /^(?:go|yes|y)(?: (live|draft))?$/.exec(simplify(segment));
    const update = /^update(?: (?:on )?(ebay|mercari|both))?$/.exec(simplify(segment));
    const price = /^(?:price\s*(?:to|:|=)?\s*)?(\$\s*[\d.,]+|[\d.,]+(?=\s*$))$/i.exec(segment);
    const edit =
      /^(price|title|description|desc|condition|brand|category|shipping|ship|flaws?)(?:\s*[:=]\s*|\s+)(\S[\s\S]*)$/i.exec(segment);
    const bareNumber = price && !/^price|^\$/i.test(segment);
    const photo = parsePhotoChange(segment);
    const drop = parseDrop(segment);
    const sitePrice = parseSitePrice(segment, FREE_TEXT.has(field));
    if (go || update || photo || drop || sitePrice || (price && !bareNumber) || (edit && startsField(edit[1]!, edit[2]!, field))) {
      value = value.replace(/[,;\s]+$/, '');
      finish();
      if (go) {
        command.go = go[1] ? { mode: go[1] as PublishMode } : {};
      } else if (update) {
        command.update = update[1] && update[1] !== 'both' ? { platform: update[1] as Platform } : {};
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
  const match = /^(?:price )?drop(?: price)?(?: (?:on )?(ebay|mercari|both))?(?: price)?(?: by)? (-?\$?\s?-?[\d.,]+\s?%?)(?: (?:on )?(ebay|mercari|both))?$/.exec(
    simplify(segment),
  );
  if (!match) return null;
  const raw = match[2]!.replace(/\s/g, '');
  const percent = raw.endsWith('%');
  const amount = percent ? Number(raw.slice(0, -1)) : parsePrice(raw);
  if (amount === null || !(amount > 0) || (percent && amount >= 100)) {
    return percent ? `"drop ${raw}" must be more than 0% and less than 100%` : `"drop ${raw}" is not an amount above $0`;
  }
  const on = match[1] ?? match[3];
  return { kind: 'drop', ...(on && on !== 'both' ? { platform: on as Platform } : {}), amount, unit: percent ? '%' : '$' };
}

/** "price ebay 48", "ebay price 48", "ebay $48". A string is what is wrong with it. */
function parseSitePrice(segment: string, inFreeText: boolean): PriceChange | string | null {
  const match = /^(?:(price)(?: on| for)? (ebay|mercari)|(ebay|mercari)( price)?)(?:\s*[:=]\s*| )(?:to |at )?(\S.*)$/.exec(simplify(segment));
  if (!match) return null;
  const [, before, platform, platformFirst, after, value = ''] = match;
  const named = Boolean(before || after);
  const price = parsePrice(value);
  // Without the word "price" it has to look like one, and inside free text it must not be prose.
  const looksLikePrice = inFreeText && !named ? /^\$\s?[\d.,]+$/ : /^\$?\s?[\d.,]+$/;
  if ((inFreeText || !named) && !looksLikePrice.test(value)) return null;
  if (price === null) return `"${value}" is not a price above 0`;
  return { kind: 'set', platform: (platform ?? platformFirst) as Platform, price };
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
    for (const site of PLATFORMS) {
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
  if (field === 'condition') return !FREE_TEXT.has(openField) || parseCondition(value) !== null;
  if (field === 'shipping') return !FREE_TEXT.has(openField) || parseShipping(value) !== null;
  return true;
}

function canonicalField(name: string): string {
  const field = name.toLowerCase();
  return field === 'desc' ? 'description' : field === 'ship' ? 'shipping' : field === 'flaw' ? 'flaws' : field;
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

function platformOf(url: string | undefined): Platform | undefined {
  if (!url) return undefined;
  return /mercari\./i.test(url) ? 'mercari' : /ebay\./i.test(url) ? 'ebay' : undefined;
}
