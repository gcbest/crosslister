import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { cleanTitle, parseCondition, parsePrice } from './draft.ts';
import { optionalString } from './json.ts';
import { sanitizedEnv } from './opencode.ts';
import { buildCompSearchQueries, ebaySoldSearchUrl } from './prompts.ts';
import type { CompLookupResult, Draft, Logger, SoldComp } from './types.ts';
import { listingLink } from './urls.ts';

const EBAY_ALLOWED_ORIGINS = ['ebay.com', '*.ebay.com', 'www.ebay.com'];
const MAX_CANDIDATES = 6;
const MIN_PRIMARY_CANDIDATES = 3;
const DEFAULT_COMP_TIMEOUT_MS = 60_000;
const PER_CALL_TIMEOUT_MS = 25_000;
const CLOSE_TIMEOUT_MS = 10_000;
const DEFAULT_MIN_NAV_GAP_MS = 1800;
const DEFAULT_JITTER_MS = 1000;

let lastEbayNavAt = 0;

const MONTHS: Record<string, string> = {
  jan: '01',
  feb: '02',
  mar: '03',
  apr: '04',
  may: '05',
  jun: '06',
  jul: '07',
  aug: '08',
  sep: '09',
  oct: '10',
  nov: '11',
  dec: '12',
};

const STOP_WORDS = new Set([
  'a',
  'an',
  'and',
  'at',
  'by',
  'for',
  'from',
  'in',
  'of',
  'on',
  'or',
  'the',
  'to',
  'with',
]);

const SECURITY_URL_PATTERN = /\/(signin|splashui\/captcha|challenge|verify|security)/i;
const SECURITY_TEXT_PATTERN =
  /\b(pardon our interruption|checking your browser|security measure|verify yourself|verify you are human|are you a human|please verify yourself|sign in or register|captcha)\b/i;

export interface RawEbaySearchCard {
  href?: unknown;
  title?: unknown;
  subtitle?: unknown;
  price?: unknown;
  caption?: unknown;
  shipping?: unknown;
  exact?: unknown;
}

export interface RawEbaySearchPage {
  url?: string;
  title?: string;
  heading?: string;
  bodySnippet?: string;
  zeroExact?: boolean;
  cards?: RawEbaySearchCard[];
}

export interface BrowseCommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  problem?: string;
}

export type BrowseCommandRunner = (bin: string, args: string[], timeoutMs: number) => Promise<BrowseCommandResult>;

export interface BrowseCompFinderOptions {
  bin?: string;
  timeoutMs?: number;
  /** Minimum polite delay between eBay search navigations (default ~1.8–2.8s; pass 0 in tests). */
  minNavGapMs?: number;
  log?: Logger;
  run?: BrowseCommandRunner;
}

/**
 * Pure read-only DOM extractor run inside the eBay Sold & Completed search tab.
 * Extracts the top visible sold cards without clicking, scrolling, or modifying the page.
 */
export const EXTRACT_EBAY_SOLD_EXPRESSION = `(() => {
  const url = location.href;
  const title = document.title || '';
  const heading = (document.querySelector('.srp-controls__count-heading, h1.srp-controls__count-heading')?.innerText || '').trim();
  const bodySnippet = (document.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 800);
  const zeroExact = /^0\\s+results?\\b/i.test(heading) || /no exact matches found/i.test(bodySnippet);
  const cards = [];
  let inFewerWords = zeroExact;
  const nodes = document.querySelectorAll('li.s-card, li.s-item, .srp-river-answer');
  for (const el of nodes) {
    const text = (el.innerText || '').replace(/\\s+/g, ' ').trim();
    if (!el.matches('li.s-card, li.s-item')) {
      if (/results matching fewer words/i.test(text)) inFewerWords = true;
      continue;
    }
    const a = el.querySelector('a[href*="/itm/"]');
    if (!a) continue;
    const caption = (el.querySelector('.s-card__caption, .s-item__caption, .POSITIVE')?.innerText || '').trim();
    const titleEl = (el.querySelector('.s-card__title, .s-item__title')?.innerText || '').trim();
    const subtitle = (el.querySelector('.s-card__subtitle, .s-item__subtitle, .SECONDARY_INFO')?.innerText || '').trim();
    const price = (el.querySelector('.s-card__price, .s-item__price')?.innerText || '').trim();
    const attrTexts = [...el.querySelectorAll('.s-card__attribute-row, .s-item__shipping, .s-item__logisticsCost')]
      .map((n) => (n.innerText || '').replace(/\\s+/g, ' ').trim())
      .filter(Boolean);
    const shipping = attrTexts.find((line) => /free\\s*(delivery|shipping)|\\+\\s*\\$\\d|\\$\\d[\\d.,]*\\s*(delivery|shipping)/i.test(line)) || '';
    cards.push({
      href: a.href,
      title: titleEl,
      subtitle,
      price,
      caption,
      shipping,
      exact: !inFewerWords,
    });
    if (cards.length >= 24) break;
  }
  return { url, title, heading, bodySnippet, zeroExact, cards };
})()`;

/** Finds the `browse` CLI executable on PATH, ~/.opencode/bin, or ~/.bun/bin. */
export function findBrowseBin(env: NodeJS.ProcessEnv = process.env, homeDir = homedir()): string | undefined {
  const folders = [
    ...(env['PATH'] ?? '').split(path.delimiter).filter(Boolean),
    path.join(homeDir, '.opencode', 'bin'),
    path.join(homeDir, '.bun', 'bin'),
  ];
  for (const folder of folders) {
    const candidate = path.join(folder, 'browse');
    if (isExecutable(candidate)) return candidate;
  }
  return undefined;
}

function isExecutable(file: string): boolean {
  try {
    if (!existsSync(file)) return false;
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Parses an eBay sold date caption like "Sold Nov 5, 2026" into YYYY-MM-DD, or undefined. */
export function parseEbaySoldDate(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const iso = /\b(\d{4}-\d{2}-\d{2})\b/.exec(value);
  if (iso) return iso[1];
  const match = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})\b/i.exec(value);
  if (!match) return undefined;
  const month = MONTHS[match[1]!.slice(0, 3).toLowerCase()];
  if (!month) return undefined;
  const day = String(Number(match[2])).padStart(2, '0');
  return `${match[3]}-${month}-${day}`;
}

/** Detects whether eBay returned a login, CAPTCHA, or anti-bot verification page. */
export function detectSecurityGate(page: RawEbaySearchPage): string | undefined {
  const url = page.url ?? '';
  const title = page.title ?? '';
  const body = page.bodySnippet ?? '';
  if (SECURITY_URL_PATTERN.test(url)) return `eBay verification page (${title || url})`;
  const hasCards = Array.isArray(page.cards) && page.cards.some((card) => typeof card.href === 'string' && /\/itm\/\d{9,}/.test(card.href));
  if (!hasCards && (SECURITY_TEXT_PATTERN.test(title) || SECURITY_TEXT_PATTERN.test(body))) {
    return title || 'eBay verification or CAPTCHA required';
  }
  return undefined;
}

interface RankedCandidate {
  comp: SoldComp;
  exact: boolean;
  score: number;
  order: number;
}

function tokenize(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length > 1 && !STOP_WORDS.has(word));
  return new Set(tokens);
}

/**
 * Validates, deduplicates, filters, and ranks raw eBay search cards against the target item.
 * Only genuine eBay `/itm/...` sold listings are kept.
 */
export function normalizeEbaySearchCards(
  rawCards: readonly RawEbaySearchCard[],
  item: Pick<Draft, 'title' | 'brand' | 'condition'>,
  note = '',
): SoldComp[] {
  const targetText = `${item.brand ?? ''} ${item.title} ${note}`.trim();
  const targetTokens = tokenize(targetText);
  const brandLower = item.brand?.trim().toLowerCase() ?? '';
  const wantsLot = /\b(lot|bundle|set of \d+|pack of \d+)\b/i.test(targetText);
  const wantsParts = item.condition === 'Poor' || /\b(for parts|parts only|broken|not working|repair)\b/i.test(targetText);

  const seen = new Set<string>();
  const ranked: RankedCandidate[] = [];

  for (let index = 0; index < rawCards.length; index += 1) {
    const raw = rawCards[index]!;
    const rawHref = optionalString(raw.href);
    const link = rawHref ? listingLink(rawHref) : undefined;
    if (!link || link.platform !== 'ebay' || seen.has(link.platformItemId)) continue;

    const caption = optionalString(raw.caption) ?? '';
    if (!/\bsold\b/i.test(caption)) continue;

    const rawTitle = (optionalString(raw.title) ?? '')
      .replace(/\s*opens in a new window or tab\s*$/i, '')
      .replace(/^new listing\s+/i, '')
      .trim();
    const title = cleanTitle(rawTitle);
    if (!title || /^shop on ebay$/i.test(title)) continue;

    if (!wantsLot && /\b(lot of \d+|bundle of \d+|bulk lot)\b/i.test(title)) continue;

    const price = parsePrice(raw.price);
    if (price === null) continue;

    const conditionText = optionalString(raw.subtitle)?.slice(0, 100);
    const condition =
      parseCondition(conditionText) ??
      (/\b(used|pre-?owned|good)\b/i.test(conditionText ?? '') ? 'Good' : null);
    if (!wantsParts && (condition === 'Poor' || /\b(for parts|parts only|not working)\b/i.test(`${title} ${conditionText ?? ''}`))) {
      continue;
    }

    const soldAt = parseEbaySoldDate(caption);
    const shippingNote = optionalString(raw.shipping)?.slice(0, 120);

    const comp: SoldComp = {
      platform: 'ebay',
      url: link.url,
      platformItemId: link.platformItemId,
      title,
      price,
      ...(soldAt ? { soldAt } : {}),
      ...(condition ? { condition } : {}),
      ...(conditionText ? { conditionText } : {}),
      ...(shippingNote ? { shippingNote } : {}),
    };

    const cardTokens = tokenize(title);
    let overlap = 0;
    for (const token of targetTokens) {
      if (cardTokens.has(token)) overlap += 1;
    }
    const brandBonus = brandLower && title.toLowerCase().includes(brandLower) ? 1.5 : 0;
    const exact = raw.exact !== false;
    const exactBonus = exact ? 2 : 0;
    const conditionBonus = condition && condition === item.condition ? 0.5 : 0;
    const score = overlap + brandBonus + exactBonus + conditionBonus;

    seen.add(link.platformItemId);
    ranked.push({ comp, exact, score, order: index });
  }

  ranked.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const dateA = a.comp.soldAt ?? '';
    const dateB = b.comp.soldAt ?? '';
    if (dateB !== dateA) return dateB.localeCompare(dateA);
    return a.order - b.order;
  });

  return ranked.slice(0, MAX_CANDIDATES).map((entry) => entry.comp);
}

/**
 * Computes aligned `browse navigate` internal timeout and child-process kill timeout so
 * `browse` can emit `{ tab, pending: true }` before `execFile` terminates it.
 */
export function computeBrowseNavTimeouts(
  budgetMs: number,
  maxBrowseTimeoutMs = 25_000,
  maxProcTimeoutMs = 35_000,
): { browseTimeoutMs: number; procTimeoutMs: number } {
  const procTimeoutMs = Math.max(2_000, Math.min(maxProcTimeoutMs, budgetMs));
  const buffer = Math.min(8_000, Math.floor(procTimeoutMs / 2));
  const browseTimeoutMs = Math.max(1_000, Math.min(maxBrowseTimeoutMs, procTimeoutMs - buffer));
  return { browseTimeoutMs, procTimeoutMs };
}

/** Generates a unique lowercase browse tab group label for one job run. */
export function makeBrowseTabGroup(prefix: string): string {
  return `cl-${prefix}-${randomBytes(4).toString('hex')}`;
}

/**
 * Best-effort tab cleanup for direct `browse` CLI helpers.
 * Closes by exact tab ID when known (logging non-zero exit codes), or falls back to closing
 * the unique run `group` if `navigate()` was attempted but did not return a tab ID.
 */
export async function closeDirectBrowseTab(options: {
  bin: string;
  run: BrowseCommandRunner;
  tabId?: number | string;
  group: string;
  navAttempted: boolean;
  disconnected: boolean;
  log?: Logger;
  label: string;
}): Promise<void> {
  if (options.disconnected) return;
  if (options.tabId !== undefined) {
    try {
      const res = await options.run(
        options.bin,
        ['tabs', '--json', JSON.stringify({ action: 'close', tab: options.tabId })],
        CLOSE_TIMEOUT_MS,
      );
      if (res.code !== 0) {
        options.log?.(`${options.label}: failed to close tab ${String(options.tabId)} (${formatCommandFailure(res)})`);
      }
    } catch (error) {
      options.log?.(
        `${options.label}: failed to close tab ${String(options.tabId)}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return;
  }
  if (!options.navAttempted) return;
  try {
    await options.run(
      options.bin,
      ['tabs', '--json', JSON.stringify({ action: 'close', group: options.group })],
      CLOSE_TIMEOUT_MS,
    );
  } catch (error) {
    options.log?.(
      `${options.label}: failed to close tab group ${options.group}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Searches eBay Sold & Completed directly through OpenCode Browse's CLI (zero LLM calls, ~2–4s).
 * Returns top verified eBay sold candidates so the vision model can select the closest match.
 */
export async function findEbaySoldCompViaBrowse(
  item: Draft,
  note = '',
  options: BrowseCompFinderOptions = {},
): Promise<CompLookupResult> {
  const queries = buildCompSearchQueries(item, note);
  const primaryQuery = queries[0];
  if (!primaryQuery) return { status: 'not_found', detail: 'No search terms available for eBay comp lookup' };

  const bin = options.bin ?? findBrowseBin();
  if (!bin) {
    return { status: 'error', query: primaryQuery, detail: '`browse` CLI is not installed' };
  }

  const run = options.run ?? runBrowseCommand;
  const minGap = options.minNavGapMs ?? (options.run ? 0 : DEFAULT_MIN_NAV_GAP_MS);
  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_COMP_TIMEOUT_MS);
  const remaining = () => Math.max(2000, Math.min(PER_CALL_TIMEOUT_MS, deadline - Date.now()));

  const tabGroup = makeBrowseTabGroup('ebay-comp');
  let tabId: number | string | undefined;
  let keepTabOpen = false;
  let navAttempted = false;
  let disconnected = false;
  const allCards: RawEbaySearchCard[] = [];
  let usedQuery = primaryQuery;

  try {
    for (let i = 0; i < queries.length; i += 1) {
      if (minGap > 0 && lastEbayNavAt > 0) {
        const targetGap = minGap + Math.floor(Math.random() * DEFAULT_JITTER_MS);
        const waitMs = lastEbayNavAt + targetGap - Date.now();
        if (waitMs > 0) {
          const cappedWait = Math.min(waitMs, Math.max(0, deadline - Date.now() - 2000));
          if (cappedWait > 0) await new Promise((resolve) => setTimeout(resolve, cappedWait));
        }
      }
      if (Date.now() >= deadline) {
        return { status: 'error', query: usedQuery, detail: 'eBay comp lookup timed out' };
      }
      const query = queries[i]!;
      usedQuery = query;
      const searchUrl = ebaySoldSearchUrl(query);
      const { browseTimeoutMs, procTimeoutMs } = computeBrowseNavTimeouts(deadline - Date.now());
      const navPayload =
        tabId === undefined
          ? { url: searchUrl, group: tabGroup, allowedOrigins: EBAY_ALLOWED_ORIGINS, timeout: browseTimeoutMs }
          : { tab: tabId, url: searchUrl, timeout: browseTimeoutMs };

      lastEbayNavAt = Date.now();
      navAttempted = true;
      const navRes = await run(bin, ['navigate', '--json', JSON.stringify(navPayload)], procTimeoutMs);
      if (navRes.code !== 0) {
        const err = formatCommandFailure(navRes);
        if (/not connected|no browser|disconnected|not paired/i.test(err)) {
          disconnected = true;
          return { status: 'error', query, detail: `Chrome is not connected to OpenCode Browse (${err})` };
        }
        return { status: 'error', query, detail: `eBay navigation failed (${err})` };
      }

      if (tabId === undefined) {
        const navJson = parseJsonStdout(navRes.stdout);
        const extractedTab = navJson?.['tab'];
        if (typeof extractedTab !== 'number' && typeof extractedTab !== 'string') {
          return { status: 'error', query, detail: 'OpenCode Browse did not return a tab id' };
        }
        tabId = extractedTab;
      }

      const evalRes = await run(
        bin,
        ['eval', '--json', JSON.stringify({ tab: tabId, expression: EXTRACT_EBAY_SOLD_EXPRESSION })],
        remaining(),
      );
      if (evalRes.code !== 0) {
        return { status: 'error', query, detail: `Could not read eBay sold results (${formatCommandFailure(evalRes)})` };
      }

      const page = unwrapEvalPage(evalRes.stdout);
      if (!page) {
        return { status: 'error', query, detail: 'Unreadable response while reading eBay sold results' };
      }

      const gate = detectSecurityGate(page);
      if (gate) {
        keepTabOpen = true;
        return { status: 'needs_human', query, detail: gate };
      }

      if (Array.isArray(page.cards)) allCards.push(...page.cards);
      const soFar = normalizeEbaySearchCards(allCards, item, note);
      if (soFar.length >= MIN_PRIMARY_CANDIDATES) break;
    }

    const candidates = normalizeEbaySearchCards(allCards, item, note);
    if (candidates.length === 0) {
      return { status: 'not_found', query: usedQuery, detail: 'No matching recently sold listings found on eBay' };
    }
    return { status: 'found', query: usedQuery, comp: candidates[0]!, candidates };
  } finally {
    if (!keepTabOpen) {
      await closeDirectBrowseTab({
        bin,
        run,
        tabId,
        group: tabGroup,
        navAttempted,
        disconnected,
        log: options.log,
        label: 'comp',
      });
    }
  }
}

export function parseJsonStdout(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start === -1 || end <= start) return null;
    try {
      const parsed: unknown = JSON.parse(trimmed.slice(start, end + 1));
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
}

function unwrapEvalPage(stdout: string): RawEbaySearchPage | null {
  const parsed = parseJsonStdout(stdout);
  if (!parsed) return null;
  const candidate =
    parsed['value'] !== null && typeof parsed['value'] === 'object' && !Array.isArray(parsed['value'])
      ? (parsed['value'] as Record<string, unknown>)
      : parsed;
  return candidate as RawEbaySearchPage;
}

export function formatCommandFailure(result: BrowseCommandResult): string {
  if (result.problem) return result.problem;
  const text = (result.stderr || result.stdout).trim();
  const firstLine = (text.split('\n').find((line) => line.trim()) ?? '').trim();
  return firstLine.slice(0, 200) || `exit code ${String(result.code)}`;
}

export function runBrowseCommand(bin: string, args: string[], timeoutMs: number): Promise<BrowseCommandResult> {
  return new Promise((resolve) => {
    try {
      const child = execFile(
        bin,
        args,
        { env: sanitizedEnv(), timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
        (error, stdout, stderr) => {
          if (!error) resolve({ code: 0, stdout, stderr });
          else if (typeof error.code === 'number') resolve({ code: error.code, stdout, stderr });
          else {
            resolve({
              code: null,
              stdout,
              stderr,
              problem: error.killed ? 'timed out' : error.code === 'ENOENT' ? 'browse not found' : error.message,
            });
          }
        },
      );
      child.stdin?.end();
    } catch (error) {
      resolve({
        code: null,
        stdout: '',
        stderr: '',
        problem: error instanceof Error ? error.message : String(error),
      });
    }
  });
}
