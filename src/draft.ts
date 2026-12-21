import { optionalString, parseLastJson } from './json.ts';
import type { JsonObject } from './json.ts';
import { OpencodeShutdownError } from './opencode.ts';
import type { OpencodeRunner } from './opencode.ts';
import { DEFAULT_PLATFORMS, formatPlatformList } from './platforms.ts';
import type { Condition, Draft, DraftWriter, Logger, Platform, ShippingTier } from './types.ts';

export const MAX_TITLE = 80;
export const DRAFT_AGENT = 'crosslister-draft';

export function cleanTitle(title: string): string {
  const text = title.replace(/\s+/g, ' ').trim();
  const chars = [...text];
  if (chars.length <= MAX_TITLE) return text;
  const cut = chars.slice(0, MAX_TITLE).join('');
  const lastSpace = cut.lastIndexOf(' ');
  // Cut at a word unless the next character already ends one, or that would lose too much.
  return (chars[MAX_TITLE] === ' ' || lastSpace < MAX_TITLE / 2 ? cut : cut.slice(0, lastSpace)).trim();
}

export function parsePrice(value: unknown): number | null {
  const text = typeof value === 'string' ? value.replace(/[$,\s]|usd/gi, '') : value;
  const price = typeof text === 'number' ? text : typeof text === 'string' && text !== '' ? Number(text) : NaN;
  if (!Number.isFinite(price)) return null;
  const rounded = Math.round(price * 100) / 100;
  return rounded > 0 ? rounded : null;
}

export function parseCondition(value: unknown): Condition | null {
  const text = String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z]+/g, ' ')
    .replace(/\b(used|condition|pre owned|preowned)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (/^(like new|very good|excellent|mint|near mint|open box|new without tags|new other)$/.test(text)) return 'Like New';
  if (/^(new|brand new|new with tags|new in box)$/.test(text)) return 'New';
  if (text === 'good') return 'Good';
  if (/^(fair|acceptable|ok|okay)$/.test(text)) return 'Fair';
  if (/^(poor|for parts|broken|parts only|for parts or repair)$/.test(text)) return 'Poor';
  return null;
}

export function parseShipping(value: unknown): ShippingTier | null {
  const text = String(value ?? '')
    .toLowerCase()
    .replace(/\s*\([^)]*\)\s*$/, '')
    .trim();
  if (/^(small|light|s)$/.test(text)) return 'small';
  if (/^(medium|med|m)$/.test(text)) return 'medium';
  if (/^(heavy|large|big|l|bulky)$/.test(text)) return 'heavy';
  return null;
}

export function validateDraft(value: JsonObject): Draft {
  const failure = optionalString(value['error']);
  if (failure && !value['title']) throw new Error(failure);
  const problems: string[] = [];
  const title = cleanTitle(optionalString(value['title']) ?? '');
  if (!title) problems.push('title is missing');
  const description = optionalString(value['description']) ?? '';
  if (!description) problems.push('description is missing');
  const price = parsePrice(value['price']);
  if (price === null) problems.push('price must be more than 0');
  const condition = parseCondition(value['condition']);
  if (!condition) problems.push('condition must be New, Like New, Good, Fair or Poor');
  const shippingTier = parseShipping(value['shippingTier']);
  if (!shippingTier) problems.push('shippingTier must be small, medium or heavy');
  const categoryHint = optionalString(value['categoryHint']) ?? '';
  if (!categoryHint) problems.push('categoryHint is missing');
  if (problems.length > 0 || price === null || !condition || !shippingTier) {
    throw new Error(`Draft is not usable: ${problems.join('; ')}`);
  }
  const draft: Draft = { title, description, price, condition, categoryHint, shippingTier };
  const brand = optionalString(value['brand']);
  const flaws = optionalString(value['flaws']);
  if (brand) draft.brand = brand;
  if (flaws) draft.flaws = flaws;
  return draft;
}

const SCHEMA = `Reply with one JSON object and nothing else:
{
  "title": "at most ${MAX_TITLE} characters, searchable: brand, item, key attributes",
  "description": "2-5 short factual sentences; only claims the photos or note support",
  "price": 25,
  "condition": "New | Like New | Good | Fair | Poor",
  "brand": "brand name, or null if not visible",
  "categoryHint": "short category path, e.g. Men > Shoes > Sneakers",
  "shippingTier": "small | medium | heavy",
  "flaws": "visible or stated flaws, or null"
}
Use shippingTier "small" for under 1 lb, "medium" for 1-5 lb, or "heavy" for over 5 lb.`;

export function createPrompt(note: string, platforms: readonly Platform[] = DEFAULT_PLATFORMS): string {
  return `Draft a resale listing for ${formatPlatformList(platforms)} from the attached photos of one item.

Seller's note (may be empty): ${JSON.stringify(note)}
The note wins over your own guess for price, condition and flaws. Without a price, estimate a fair US resale price.
If you cannot see the photos, reply {"error": "cannot see photos"} instead of guessing.

${SCHEMA}`;
}

export function revisePrompt(draft: Draft, instruction: string, hasPhotos = false): string {
  const { platformPrices, ...shared } = draft; // the AI only deals in the shared price
  const photosNote = hasPhotos ? '\nNew photos of the item are attached; use what they show if relevant to the requested change.' : '';
  return `Here is the current listing draft:
${JSON.stringify(shared, null, 2)}

Apply only this change from the seller and leave everything else as it is: ${JSON.stringify(instruction)}${photosNote}
If it does not ask for a change to the listing, reply {"error": "not an edit"}.

${SCHEMA}`;
}

export interface OpencodeDraftOptions {
  model?: string;
  /** Ordered escalation list of models to try; overrides `model` when non-empty. */
  models?: readonly string[];
  timeoutMs: number;
  platforms?: readonly Platform[];
  log?: Logger;
}

export class OpencodeDraftWriter implements DraftWriter {
  readonly #runner: OpencodeRunner;
  readonly #options: OpencodeDraftOptions;

  constructor(runner: OpencodeRunner, options: OpencodeDraftOptions) {
    this.#runner = runner;
    this.#options = options;
  }

  async create(photos: string[], note: string): Promise<Draft> {
    try {
      return await this.#ask(createPrompt(note, this.#options.platforms), 'crosslister: draft', photos);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/cannot see photos|image input|No JSON object/i.test(message)) throw error;
      throw new Error(`${message}. If the model cannot read images, set OPENCODE_DRAFT_MODEL to one that can.`);
    }
  }

  revise(draft: Draft, instruction: string, photos: string[] = []): Promise<Draft> {
    return this.#ask(
      revisePrompt(draft, instruction, photos.length > 0),
      'crosslister: revise draft',
      photos,
      (error) => error instanceof Error && /^not an edit$/i.test(error.message),
    );
  }

  #models(): (string | undefined)[] {
    const list = (this.#options.models ?? []).map((model) => model.trim()).filter(Boolean);
    if (list.length > 0) return list;
    const single = this.#options.model?.trim();
    return single ? [single] : [undefined];
  }

  async #ask(
    prompt: string,
    title: string,
    files: string[] = [],
    stopEscalating?: (error: unknown) => boolean,
  ): Promise<Draft> {
    const models = this.#models();
    const failures: string[] = [];
    let lastError: unknown;
    for (let index = 0; index < models.length; index += 1) {
      const model = models[index];
      try {
        const result = await this.#runner.run({
          prompt,
          title,
          files,
          agent: DRAFT_AGENT,
          model,
          timeoutMs: this.#options.timeoutMs,
        });
        return parseLastJson(result.text, validateDraft);
      } catch (error) {
        if (error instanceof OpencodeShutdownError || stopEscalating?.(error)) throw error;
        lastError = error;
        const message = error instanceof Error ? error.message : String(error);
        failures.push(model ? `${model}: ${message}` : message);
        const next = models[index + 1];
        if (next) this.#options.log?.(`draft: ${model ?? 'default'} failed (${message}); escalating to ${next}`);
      }
    }
    if (models.length <= 1) throw lastError;
    throw new Error(`All draft models failed (${failures.join(' -> ')})`);
  }
}
