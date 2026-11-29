import { cleanTitle, parseCondition, parsePrice, parseShipping } from './draft.ts';
import type { Draft, Platform, PublishMode } from './types.ts';

export type ThreadCommand =
  | {
      kind: 'edit';
      edits: Partial<Draft>;
      clear: ('brand' | 'flaws')[];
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

const FREE_TEXT = new Set(['title', 'description', 'brand', 'category', 'flaws']);

function parseEdits(text: string): ThreadCommand {
  const command: Extract<ThreadCommand, { kind: 'edit' }> = {
    kind: 'edit',
    edits: {},
    clear: [],
    errors: [],
    freeform: '',
  };
  let field = '';
  let value = '';
  const freeform: string[] = [];
  const finish = () => {
    if (field) applyField(command, field, value.trim());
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
    if (go || update || (price && !bareNumber) || (edit && startsField(edit[1]!, edit[2]!, field))) {
      value = value.replace(/[,;\s]+$/, '');
      finish();
      if (go) {
        command.go = go[1] ? { mode: go[1] as PublishMode } : {};
      } else if (update) {
        command.update = update[1] && update[1] !== 'both' ? { platform: update[1] as Platform } : {};
      } else if (price) {
        applyField(command, 'price', price[1]!);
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
  return command;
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

function applyField(command: Extract<ThreadCommand, { kind: 'edit' }>, field: string, raw: string): void {
  const { edits, errors, clear } = command;
  // Accept "title: X", "title = X" and "price to 40" alike; leave prose values alone.
  const value = raw.replace(/^(?:to\s+(?=[\d$]))/, '').trim();
  switch (field) {
    case 'price': {
      const price = parsePrice(value);
      if (price === null) errors.push(`"${value}" is not a price above 0`);
      else edits.price = price;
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
