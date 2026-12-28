import {
  closeDirectBrowseTab,
  computeBrowseNavTimeouts,
  detectSecurityGate,
  findBrowseBin,
  formatCommandFailure,
  makeBrowseTabGroup,
  parseJsonStdout,
  runBrowseCommand,
} from './ebay-comp.ts';
import type { BrowseCommandRunner } from './ebay-comp.ts';
import { optionalString } from './json.ts';
import { buildDeclarativeExtractExpression } from './selector-healer.ts';
import type { SelectorStore } from './selector-healer.ts';
import type { ActiveListingItem, ActiveListingsResult, Logger, SalesResult, SoldItem } from './types.ts';
import { listingLink, normalizeItemId, platformUrl } from './urls.ts';

const MERCARI_ALLOWED_ORIGINS = ['mercari.com', '*.mercari.com', 'www.mercari.com'];
const DEFAULT_MERCARI_TIMEOUT_MS = 60_000;
const PER_CALL_TIMEOUT_MS = 20_000;
const HYDRATE_POLL_ATTEMPTS = 5;
const HYDRATE_POLL_DELAY_MS = 1200;
const MAX_SOLD_ITEMS = 50;
const LOOKBACK_DAYS = 31;
const MAX_SALES_PAGES = 3;
const MAX_ACTIVE_PAGES = 15;

export const MERCARI_ACTIVE_LISTINGS_URL = 'https://www.mercari.com/mypage/listings/active/?page=1';
export const MERCARI_IN_PROGRESS_URL = 'https://www.mercari.com/mypage/listings/in_progress/?page=1';
export const MERCARI_COMPLETE_URL = 'https://www.mercari.com/mypage/listings/complete/?page=1';

const MONTHS: Record<string, number> = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};

const EXCLUDED_STATUS_PATTERN = /\b(cancell?ed|refunded)\b/i;

export interface RawMercariListingRow {
  href?: unknown;
  title?: unknown;
  priceText?: unknown;
  status?: unknown;
  dateText?: unknown;
}

export interface RawMercariListingsPage {
  url?: string;
  title?: string;
  bodySnippet?: string;
  hasListingsTable?: boolean;
  hasEmptyState?: boolean;
  hasNextPage?: boolean;
  rows?: RawMercariListingRow[];
}

export interface BrowseMercariOptions {
  bin?: string;
  timeoutMs?: number;
  log?: Logger;
  run?: BrowseCommandRunner;
  now?: () => Date;
  hydrateDelayMs?: number;
  selectorStore?: SelectorStore;
}

/**
 * Pure read-only DOM extractor for Mercari listings tables (`active`, `in_progress`, and `complete`).
 * Reads item links/titles, inline price inputs (or plain text prices on sold tabs), status badges,
 * updated/sold dates, empty state, and NextPage pagination without mutating anything.
 */
export const EXTRACT_MERCARI_LISTINGS_EXPRESSION = `(() => {
  const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim();
  const url = location.href;
  const title = document.title || '';
  const bodyText = clean(document.body?.innerText || '');
  const bodySnippet = bodyText.slice(0, 1200);
  const table = document.querySelector('table[data-testid="Listings"]');
  const rowNodes = table
    ? [...table.querySelectorAll('tr[data-testid="ListingRow"], tbody tr')]
    : [...document.querySelectorAll('tr[data-testid="ListingRow"]')];
  const hasListingsTable = Boolean(document.querySelector('table[data-testid="Listings"], [data-testid="ListingsFilters"]'));
  const hasEmptyState =
    Boolean(document.querySelector('[data-testid="ZeroListings"]')) ||
    /\\bno\\s+(?:in\\s+progress|completed|active|sold)?\\s*(?:orders?|listings?)\\s+yet\\b/i.test(bodyText);
  const nextBtn = document.querySelector('button[data-testid="NextPage"]');
  const hasNextPage = Boolean(nextBtn && !nextBtn.disabled && nextBtn.getAttribute('aria-disabled') !== 'true');
  const seenRow = new Set();
  const rows = [];
  for (const tr of rowNodes) {
    if (seenRow.has(tr) || tr.querySelector('th')) continue;
    seenRow.add(tr);
    const link = tr.querySelector('a[data-testid="ItemLink"]') || tr.querySelector('a[href*="/item/m"]');
    const rowTitle = clean(
      link?.innerText || tr.querySelector('a[data-testid="ProductThumbWrapper"] img')?.getAttribute('alt') || '',
    );
    if (!rowTitle) continue;
    const href = link?.href || '';
    const priceInput = tr.querySelector('input[data-testid="EditItemPriceInput"]');
    const priceText = clean(
      priceInput ? priceInput.value || '' : tr.querySelector('[data-testid="RowItemWithMeta"]')?.innerText || '',
    );
    const status = clean(
      tr.querySelector('[data-testid="ItemStatusDecoration"]')?.innerText || tr.querySelector('td')?.innerText || '',
    );
    const cells = [...tr.querySelectorAll(':scope > td')].map((td) => clean(td.innerText || ''));
    const dateText =
      cells
        .slice(1)
        .find((c) =>
          /^\\d{1,2}\\/\\d{1,2}\\/\\d{2,4}$|\\b(?:just now|today|yesterday|\\d+\\s*(?:s|sec|m|min|h|hr|hour|d|day)s?\\s*ago)\\b|\\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?\\s+\\d{1,2}\\b/i.test(
            c,
          ),
        ) || '';
    rows.push({ href, title: rowTitle, priceText, status, dateText });
  }
  return { url, title, bodySnippet, hasListingsTable, hasEmptyState, hasNextPage, rows };
})()`;

function formatIsoDate(year: number, monthIndex: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(monthIndex + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function utcDaysAgo(days: number, now: Date): string {
  const ms = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - days);
  const d = new Date(ms);
  return formatIsoDate(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/**
 * Parses Mercari listing dates such as "12/04/26", "11/29/2026", "2026-12-04",
 * "Just now", "3h ago", "Yesterday", "2 days ago", or "Dec 21".
 */
export function parseMercariDate(value: string | undefined, now: Date = new Date()): string | undefined {
  if (!value) return undefined;
  const iso = /\b(\d{4})-(\d{2})-(\d{2})\b/.exec(value);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;

  const slash = /\b(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})\b/.exec(value);
  if (slash) {
    const month = Number(slash[1]) - 1;
    const day = Number(slash[2]);
    const rawYear = Number(slash[3]);
    const year = slash[3]!.length === 2 ? 2000 + rawYear : rawYear;
    if (month < 0 || month > 11 || day < 1 || day > 31) return undefined;
    return formatIsoDate(year, month, day);
  }

  if (/\b(?:just now|today|\d+\s*(?:s|sec|m|min|h|hr|hour)s?\s*ago)\b/i.test(value)) {
    return utcDaysAgo(0, now);
  }
  if (/\b(?:yesterday|1\s*d(?:ay)?\s*ago)\b/i.test(value)) {
    return utcDaysAgo(1, now);
  }
  const daysAgo = /\b(\d+)\s*d(?:ays?)?\s*ago\b/i.exec(value);
  if (daysAgo) {
    return utcDaysAgo(Number(daysAgo[1]), now);
  }

  const withYear = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})\b/i.exec(value);
  if (withYear) {
    const month = MONTHS[withYear[1]!.slice(0, 3).toLowerCase()];
    const day = Number(withYear[2]);
    const year = Number(withYear[3]);
    if (month === undefined || day < 1 || day > 31) return undefined;
    return formatIsoDate(year, month, day);
  }

  const noYear = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})\b/i.exec(value);
  if (!noYear) return undefined;
  const month = MONTHS[noYear[1]!.slice(0, 3).toLowerCase()];
  const day = Number(noYear[2]);
  if (month === undefined || day < 1 || day > 31) return undefined;

  let year = now.getUTCFullYear();
  const candidateMs = Date.UTC(year, month, day);
  const twoDaysAheadMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 2);
  if (candidateMs > twoDaysAheadMs) year -= 1;
  return formatIsoDate(year, month, day);
}

function isWithinLookback(soldAt: string, now: Date): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(soldAt);
  if (!match) return true;
  const soldMs = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const todayMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const ageDays = (todayMs - soldMs) / 86_400_000;
  return ageDays <= LOOKBACK_DAYS;
}

function parsePriceText(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const withDollar = /\$(\d[\d,]*(?:\.\d{2})?)/.exec(value);
  const raw = withDollar ? withDollar[1] : /^\s*(\d[\d,]*(?:\.\d{1,2})?)\s*$/.exec(value)?.[1];
  if (!raw) return undefined;
  const parsed = Number(raw.replace(/,/g, ''));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function normalizeMercariIdentity(row: RawMercariListingRow): { title: string; url?: string; platformItemId?: string } | null {
  const title = optionalString(row.title)?.replace(/\s+/g, ' ').trim();
  if (!title) return null;
  const rawHref = optionalString(row.href);
  const link = rawHref ? listingLink(rawHref) : undefined;
  const mercariLink = link?.platform === 'mercari' ? link : undefined;
  const hrefIdMatch = rawHref ? /\/item\/(m\d{6,})/i.exec(rawHref)?.[1] : undefined;
  const platformItemId = mercariLink?.platformItemId ?? normalizeItemId('mercari', hrefIdMatch);
  const url =
    mercariLink?.url ??
    (platformItemId ? `https://www.mercari.com/us/item/${platformItemId}/` : platformUrl('mercari', rawHref));
  return {
    title,
    ...(url ? { url } : {}),
    ...(platformItemId ? { platformItemId } : {}),
  };
}

/** Normalizes raw Mercari `in_progress` / `complete` rows into SoldItem entries. */
export function normalizeMercariSoldRows(rawRows: readonly RawMercariListingRow[], now: Date = new Date()): SoldItem[] {
  const items: SoldItem[] = [];
  const seen = new Set<string>();
  for (const row of rawRows) {
    const status = optionalString(row.status) ?? '';
    if (EXCLUDED_STATUS_PATTERN.test(status)) continue;

    const identity = normalizeMercariIdentity(row);
    if (!identity) continue;

    const soldAt = parseMercariDate(optionalString(row.dateText), now);
    if (soldAt && !isWithinLookback(soldAt, now)) continue;

    const dedupKey = identity.platformItemId
      ? `id:${identity.platformItemId}`
      : `t:${identity.title.toLowerCase()}|${soldAt ?? ''}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    items.push({
      title: identity.title,
      ...(identity.url ? { url: identity.url } : {}),
      ...(identity.platformItemId ? { platformItemId: identity.platformItemId } : {}),
      ...(soldAt ? { soldAt } : {}),
    });
    if (items.length >= MAX_SOLD_ITEMS) return items;
  }
  return items;
}

/** Normalizes raw Mercari active listing rows into ActiveListingItem entries. */
export function normalizeMercariActiveRows(rawRows: readonly RawMercariListingRow[]): ActiveListingItem[] {
  const items: ActiveListingItem[] = [];
  const seen = new Set<string>();
  for (const row of rawRows) {
    const identity = normalizeMercariIdentity(row);
    if (!identity) continue;
    const price = parsePriceText(optionalString(row.priceText));
    const dedupKey = identity.platformItemId ? `id:${identity.platformItemId}` : `t:${identity.title.toLowerCase()}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    items.push({
      title: identity.title,
      ...(identity.url ? { url: identity.url } : {}),
      ...(identity.platformItemId ? { platformItemId: identity.platformItemId } : {}),
      ...(price !== undefined ? { price } : {}),
    });
  }
  return items;
}

function unwrapEvalPage(stdout: string): RawMercariListingsPage | null {
  const parsed = parseJsonStdout(stdout);
  if (!parsed) return null;
  const candidate =
    parsed['value'] !== null && typeof parsed['value'] === 'object' && !Array.isArray(parsed['value'])
      ? (parsed['value'] as Record<string, unknown>)
      : parsed;
  return candidate as RawMercariListingsPage;
}

function detectMercariSecurityGate(page: RawMercariListingsPage): string | null {
  const gate = detectSecurityGate({
    url: page.url,
    title: page.title,
    bodySnippet: page.bodySnippet,
    cards: Array.isArray(page.rows) && page.rows.length > 0 ? [{ href: 'https://www.mercari.com/us/item/m00000000000/' }] : [],
  });
  if (gate) return gate;
  if (/\/(?:login|signin|sign-in|signup)\b/i.test(page.url ?? '')) {
    return 'Mercari asked to sign in';
  }
  if (
    !page.hasListingsTable &&
    !page.hasEmptyState &&
    /\b(log\s+in|sign\s+in\s+to\s+mercari|verify\s+you\s+are\s+human)\b/i.test(page.bodySnippet ?? '')
  ) {
    return 'Mercari needs sign-in or human verification';
  }
  return null;
}

function withPageParam(baseUrl: string, pageNum: number): string {
  const url = new URL(baseUrl);
  url.searchParams.set('page', String(pageNum));
  return url.href;
}

async function readMercariPage(
  bin: string,
  run: BrowseCommandRunner,
  tabId: number | string,
  remaining: () => number,
  deadline: number,
  hydrateDelayMs: number,
  expression: string = EXTRACT_MERCARI_LISTINGS_EXPRESSION,
): Promise<{ page?: RawMercariListingsPage; gate?: string; error?: string }> {
  let page: RawMercariListingsPage | null = null;
  for (let attempt = 0; attempt < HYDRATE_POLL_ATTEMPTS; attempt += 1) {
    if (Date.now() >= deadline) return { error: 'Mercari listings check timed out' };
    const evalRes = await run(
      bin,
      ['eval', '--json', JSON.stringify({ tab: tabId, expression })],
      remaining(),
    );
    if (evalRes.code !== 0) {
      return { error: `Could not read Mercari listings (${formatCommandFailure(evalRes)})` };
    }
    page = unwrapEvalPage(evalRes.stdout);
    if (!page) return { error: 'Unreadable response while reading Mercari listings' };

    const gate = detectMercariSecurityGate(page);
    if (gate) return { gate };

    const hasRows = Array.isArray(page.rows) && page.rows.length > 0;
    if (hasRows || page.hasEmptyState) break;
    if (attempt + 1 < HYDRATE_POLL_ATTEMPTS && hydrateDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, hydrateDelayMs));
    }
  }
  if (!page) return { error: 'Could not read Mercari listings page' };
  return { page };
}

/**
 * Reads recent Mercari sales (`in_progress` and `complete`) directly via OpenCode Browse (zero LLM calls).
 */
export async function checkMercariSalesViaBrowse(options: BrowseMercariOptions = {}): Promise<SalesResult> {
  const bin = options.bin ?? findBrowseBin();
  if (!bin) return { status: 'error', items: [], detail: '`browse` CLI is not installed' };

  const run = options.run ?? runBrowseCommand;
  const now = options.now ?? (() => new Date());
  const hydrateDelayMs = options.hydrateDelayMs ?? (options.run ? 0 : HYDRATE_POLL_DELAY_MS);
  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_MERCARI_TIMEOUT_MS);
  const remaining = () => Math.max(2000, Math.min(PER_CALL_TIMEOUT_MS, deadline - Date.now()));

  const tabGroup = makeBrowseTabGroup('mercari-sales');
  let tabId: number | string | undefined;
  let keepTabOpen = false;
  let navAttempted = false;
  let disconnected = false;

  try {
    const { browseTimeoutMs, procTimeoutMs } = computeBrowseNavTimeouts(deadline - Date.now());
    navAttempted = true;
    const navRes = await run(
      bin,
      [
        'navigate',
        '--json',
        JSON.stringify({
          url: MERCARI_IN_PROGRESS_URL,
          group: tabGroup,
          allowedOrigins: MERCARI_ALLOWED_ORIGINS,
          timeout: browseTimeoutMs,
        }),
      ],
      procTimeoutMs,
    );
    if (navRes.code !== 0) {
      const err = formatCommandFailure(navRes);
      if (/not connected|no browser|disconnected|not paired/i.test(err)) {
        disconnected = true;
        return { status: 'error', items: [], detail: `Chrome is not connected to OpenCode Browse (${err})` };
      }
      return { status: 'error', items: [], detail: `Mercari sales navigation failed (${err})` };
    }
    const navJson = parseJsonStdout(navRes.stdout);
    const extractedTab = navJson?.['tab'];
    if (typeof extractedTab !== 'number' && typeof extractedTab !== 'string') {
      return { status: 'error', items: [], detail: 'OpenCode Browse did not return a tab id' };
    }
    tabId = extractedTab;

    const combinedRows: RawMercariListingRow[] = [];
    const currentNow = now();
    const healedSales = options.selectorStore?.load('mercari', 'sales');
    let usingHealed = Boolean(healedSales);
    let activeExpr = healedSales
      ? buildDeclarativeExtractExpression('mercari', 'sales', healedSales.selectors)
      : EXTRACT_MERCARI_LISTINGS_EXPRESSION;
    const tabs: { baseUrl: string; stopWhenStale: boolean }[] = [
      { baseUrl: MERCARI_IN_PROGRESS_URL, stopWhenStale: false },
      { baseUrl: MERCARI_COMPLETE_URL, stopWhenStale: true },
    ];

    for (let tabIdx = 0; tabIdx < tabs.length; tabIdx += 1) {
      const spec = tabs[tabIdx]!;
      for (let pageNum = 1; pageNum <= MAX_SALES_PAGES; pageNum += 1) {
        if (!(tabIdx === 0 && pageNum === 1)) {
          const targetUrl = withPageParam(spec.baseUrl, pageNum);
          const nextTimeouts = computeBrowseNavTimeouts(deadline - Date.now());
          const nextNav = await run(
            bin,
            ['navigate', '--json', JSON.stringify({ tab: tabId, url: targetUrl, timeout: nextTimeouts.browseTimeoutMs })],
            nextTimeouts.procTimeoutMs,
          );
          if (nextNav.code !== 0) {
            return { status: 'error', items: [], detail: `Mercari sales navigation failed (${formatCommandFailure(nextNav)})` };
          }
        }
        let read = await readMercariPage(bin, run, tabId, remaining, deadline, hydrateDelayMs, activeExpr);
        if (read.gate) {
          keepTabOpen = true;
          return { status: 'needs_human', items: [], detail: read.gate };
        }
        if (read.error || !read.page) {
          return { status: 'error', items: [], detail: read.error ?? 'Could not read Mercari sales page' };
        }
        let rows = Array.isArray(read.page.rows) ? read.page.rows : [];
        if (pageNum === 1 && rows.length === 0 && !read.page.hasEmptyState && usingHealed) {
          options.selectorStore?.remove('mercari', 'sales');
          options.log?.('selector-heal: rolled back stale mercari:sales override; trying built-in extractor');
          usingHealed = false;
          activeExpr = EXTRACT_MERCARI_LISTINGS_EXPRESSION;
          read = await readMercariPage(bin, run, tabId, remaining, deadline, hydrateDelayMs, activeExpr);
          if (read.gate) {
            keepTabOpen = true;
            return { status: 'needs_human', items: [], detail: read.gate };
          }
          if (read.error || !read.page) {
            return { status: 'error', items: [], detail: read.error ?? 'Could not read Mercari sales page' };
          }
          rows = Array.isArray(read.page.rows) ? read.page.rows : [];
        }
        if (pageNum === 1 && rows.length === 0 && !read.page.hasEmptyState) {
          return { status: 'error', items: [], detail: 'Could not locate listings table on Mercari sales page' };
        }
        combinedRows.push(...rows);

        if (!read.page.hasNextPage) break;
        if (spec.stopWhenStale && rows.length > 0) {
          const parsedDates = rows.map((row) => parseMercariDate(optionalString(row.dateText), currentNow));
          if (parsedDates.every((d) => d !== undefined && !isWithinLookback(d, currentNow))) break;
        }
      }
    }

    return { status: 'ok', items: normalizeMercariSoldRows(combinedRows, currentNow) };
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
        label: 'sales',
      });
    }
  }
}

/**
 * Reads active Mercari listings directly via OpenCode Browse (read-only, zero LLM calls).
 * Paginates across `?page=2..N` while `button[data-testid="NextPage"]` is enabled.
 */
export async function listMercariActiveListingsViaBrowse(options: BrowseMercariOptions = {}): Promise<ActiveListingsResult> {
  const bin = options.bin ?? findBrowseBin();
  if (!bin) return { status: 'error', items: [], detail: '`browse` CLI is not installed' };

  const run = options.run ?? runBrowseCommand;
  const hydrateDelayMs = options.hydrateDelayMs ?? (options.run ? 0 : HYDRATE_POLL_DELAY_MS);
  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_MERCARI_TIMEOUT_MS);
  const remaining = () => Math.max(2000, Math.min(PER_CALL_TIMEOUT_MS, deadline - Date.now()));

  const tabGroup = makeBrowseTabGroup('mercari-active');
  let tabId: number | string | undefined;
  let keepTabOpen = false;
  let navAttempted = false;
  let disconnected = false;

  try {
    const { browseTimeoutMs, procTimeoutMs } = computeBrowseNavTimeouts(deadline - Date.now());
    navAttempted = true;
    const navRes = await run(
      bin,
      [
        'navigate',
        '--json',
        JSON.stringify({
          url: MERCARI_ACTIVE_LISTINGS_URL,
          group: tabGroup,
          allowedOrigins: MERCARI_ALLOWED_ORIGINS,
          timeout: browseTimeoutMs,
        }),
      ],
      procTimeoutMs,
    );
    if (navRes.code !== 0) {
      const err = formatCommandFailure(navRes);
      if (/not connected|no browser|disconnected|not paired/i.test(err)) {
        disconnected = true;
        return { status: 'error', items: [], detail: `Chrome is not connected to OpenCode Browse (${err})` };
      }
      return { status: 'error', items: [], detail: `Mercari active listings navigation failed (${err})` };
    }
    const navJson = parseJsonStdout(navRes.stdout);
    const extractedTab = navJson?.['tab'];
    if (typeof extractedTab !== 'number' && typeof extractedTab !== 'string') {
      return { status: 'error', items: [], detail: 'OpenCode Browse did not return a tab id' };
    }
    tabId = extractedTab;

    const healedActive = options.selectorStore?.load('mercari', 'active');
    let usingHealed = Boolean(healedActive);
    let activeExpr = healedActive
      ? buildDeclarativeExtractExpression('mercari', 'active', healedActive.selectors)
      : EXTRACT_MERCARI_LISTINGS_EXPRESSION;
    const allRows: RawMercariListingRow[] = [];
    for (let pageNum = 1; pageNum <= MAX_ACTIVE_PAGES; pageNum += 1) {
      if (pageNum > 1) {
        const nextUrl = withPageParam(MERCARI_ACTIVE_LISTINGS_URL, pageNum);
        const nextTimeouts = computeBrowseNavTimeouts(deadline - Date.now());
        const nextNav = await run(
          bin,
          ['navigate', '--json', JSON.stringify({ tab: tabId, url: nextUrl, timeout: nextTimeouts.browseTimeoutMs })],
          nextTimeouts.procTimeoutMs,
        );
        if (nextNav.code !== 0) {
          return { status: 'error', items: [], detail: `Mercari active listings page ${pageNum} failed (${formatCommandFailure(nextNav)})` };
        }
      }
      let read = await readMercariPage(bin, run, tabId, remaining, deadline, hydrateDelayMs, activeExpr);
      if (read.gate) {
        keepTabOpen = true;
        return { status: 'needs_human', items: [], detail: read.gate };
      }
      if (read.error || !read.page) {
        return { status: 'error', items: [], detail: read.error ?? 'Could not read Mercari active listings page' };
      }
      let rows = Array.isArray(read.page.rows) ? read.page.rows : [];
      if (pageNum === 1 && rows.length === 0 && !read.page.hasEmptyState && usingHealed) {
        options.selectorStore?.remove('mercari', 'active');
        options.log?.('selector-heal: rolled back stale mercari:active override; trying built-in extractor');
        usingHealed = false;
        activeExpr = EXTRACT_MERCARI_LISTINGS_EXPRESSION;
        read = await readMercariPage(bin, run, tabId, remaining, deadline, hydrateDelayMs, activeExpr);
        if (read.gate) {
          keepTabOpen = true;
          return { status: 'needs_human', items: [], detail: read.gate };
        }
        if (read.error || !read.page) {
          return { status: 'error', items: [], detail: read.error ?? 'Could not read Mercari active listings page' };
        }
        rows = Array.isArray(read.page.rows) ? read.page.rows : [];
      }
      if (pageNum === 1 && rows.length === 0 && !read.page.hasEmptyState) {
        return { status: 'error', items: [], detail: 'Could not locate listings table on Mercari active page' };
      }
      allRows.push(...rows);
      if (!read.page.hasNextPage) break;
    }

    return { status: 'ok', items: normalizeMercariActiveRows(allRows) };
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
        label: 'sales',
      });
    }
  }
}
