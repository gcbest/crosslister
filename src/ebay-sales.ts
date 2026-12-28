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

const EBAY_ALLOWED_ORIGINS = ['ebay.com', '*.ebay.com', 'www.ebay.com'];
const DEFAULT_SALES_TIMEOUT_MS = 60_000;
const PER_CALL_TIMEOUT_MS = 20_000;
const HYDRATE_POLL_ATTEMPTS = 5;
const HYDRATE_POLL_DELAY_MS = 1200;
const MAX_SOLD_ITEMS = 50;
const LOOKBACK_DAYS = 31; // 30 days + 1-day timezone margin

/** Seller Hub Orders URL pre-filtered to All Orders (avoids clicking status/period dropdowns). */
export const EBAY_ALL_ORDERS_URL = 'https://www.ebay.com/sh/ord?filter=status%3AALL_ORDERS';
/** Seller Hub Active Listings URL requesting up to 200 items per page. */
export const EBAY_ACTIVE_LISTINGS_URL = 'https://www.ebay.com/sh/lst/active?offset=0&limit=200&sort=timeRemaining';
const MAX_ACTIVE_PAGES = 5;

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

const EXCLUDED_STATUS_PATTERN =
  /\b(cancell?ed|(?<!partially\s+)refunded|awaiting\s+payment|unpaid|payment\s+pending|order\s+cancel(?:l?ed|lation))\b|see\s+cancel\s+details/i;

export interface RawEbayOrderItem {
  href?: unknown;
  title?: unknown;
  itemId?: unknown;
}

export interface RawEbayOrderRow {
  status?: unknown;
  rowText?: unknown;
  dateText?: unknown;
  items?: RawEbayOrderItem[];
}

export interface RawEbayOrdersPage {
  url?: string;
  title?: string;
  bodySnippet?: string;
  hasOrdersTable?: boolean;
  hasEmptyState?: boolean;
  rows?: RawEbayOrderRow[];
}

export interface BrowseEbaySalesOptions {
  bin?: string;
  timeoutMs?: number;
  log?: Logger;
  run?: BrowseCommandRunner;
  now?: () => Date;
  hydrateDelayMs?: number;
  selectorStore?: SelectorStore;
}

/**
 * Pure read-only DOM extractor for eBay Seller Hub Orders (`https://www.ebay.com/sh/ord?filter=status%3AALL_ORDERS`).
 * Reads order rows, item links/titles/IDs, status text, and sold dates without clicking or changing anything.
 */
export const EXTRACT_EBAY_ORDERS_EXPRESSION = `(() => {
  const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim();
  const url = location.href;
  const title = document.title || '';
  const bodyText = clean(document.body?.innerText || '');
  const bodySnippet = bodyText.slice(0, 1200);
  const tables = [...document.querySelectorAll('table')];
  const table =
    tables.find((t) => t.querySelector('a[href*="/itm/"], tr.order-info, tr[class*="orderid_"]')) ||
    tables.find((t) =>
      [...t.querySelectorAll('th')].some((th) => /^(?:orders?|date\\s+sold)$/i.test(clean(th.innerText || ''))),
    ) ||
    document.querySelector('main table');
  const rowNodes = table
    ? [...table.querySelectorAll('tbody tr, tr')]
    : [...document.querySelectorAll('main [role="row"], [role="row"]')];
  const hasOrdersTable = Boolean(table) || rowNodes.length > 0;
  const hasEmptyState = /\\b(0\\s+orders?|no\\s+orders?\\s+(?:found|yet|to\\s+show|matching)|you\\s+(?:don't|do\\s+not)\\s+have\\s+any\\s+orders|we\\s+didn't\\s+find\\s+any\\s+orders)\\b/i.test(bodyText);
  const rows = [];
  for (const tr of rowNodes) {
    if (tr.querySelector('th')) continue;
    const rowText = clean(tr.innerText || '');
    if (!rowText || /^bulk actions checkbox\\.\\s*select all/i.test(rowText)) continue;
    const directCells = [...tr.querySelectorAll(':scope > td, :scope > [role="cell"]')];
    const cellEls = directCells.length > 0 ? directCells : [...tr.querySelectorAll('td, [role="cell"]')];
    const cells = cellEls.map((c) => clean(c.innerText || ''));
    const status = cells[1] || '';
    const dateCandidates = cells.slice(4).filter((c) => /\\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?\\s+\\d{1,2}\\b|\\b\\d{4}-\\d{2}-\\d{2}\\b/i.test(c));
    const dateText = dateCandidates[0] || '';
    const links = [...tr.querySelectorAll('a[href*="/itm/"]')];
    const seenHref = new Set();
    const items = [];
    for (const a of links) {
      const href = a.href || '';
      const idMatch = href.match(/\\/itm\\/(?:[^/]+\\/)?(\\d{9,})/);
      const key = idMatch ? idMatch[1] : href;
      const rawTitle = clean(a.innerText || a.getAttribute('aria-label') || a.getAttribute('title') || '');
      const cleanedTitle = rawTitle.replace(/^view large images and more details of the sold item\\s*-\\s*/i, '').trim();
      if (!cleanedTitle) continue;
      if (seenHref.has(key)) continue;
      seenHref.add(key);
      items.push({ href, title: cleanedTitle, itemId: idMatch ? idMatch[1] : undefined });
    }
    if (items.length === 0) {
      const orderCell = cellEls[2];
      if (orderCell) {
        const anyLink = [...orderCell.querySelectorAll('a')].find((a) => {
          const t = clean(a.innerText || '');
          return t.length >= 6 && !/^(leave feedback|view order|add tracking|see cancel|click to view|\\d{2}-\\d{5}-\\d{5})/i.test(t);
        });
        const idMatch = clean(orderCell.innerText || '').match(/\\b(\\d{12})\\b/);
        if (anyLink) {
          items.push({
            href: anyLink.href || '',
            title: clean(anyLink.innerText || ''),
            itemId: idMatch ? idMatch[1] : undefined,
          });
        }
      }
    }
    if (items.length > 0) {
      rows.push({ status, rowText: rowText.slice(0, 600), dateText, items });
    }
  }
  return { url, title, bodySnippet, hasOrdersTable, hasEmptyState, rows };
})()`;

/**
 * Parses eBay Seller Hub order dates such as "Dec 21 1:55pm PST", "Nov 28", "Dec 21, 2026", or "2026-12-21".
 * When the year is omitted (eBay's default on Seller Hub), infers the year relative to `now`.
 */
export function parseEbayOrderDate(value: string | undefined, now: Date = new Date()): string | undefined {
  if (!value) return undefined;
  const iso = /\b(\d{4})-(\d{2})-(\d{2})\b/.exec(value);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;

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
  // Allow 2 days ahead for UTC vs local seller timezone; anything further ahead belongs to last year.
  const twoDaysAheadMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 2);
  if (candidateMs > twoDaysAheadMs) year -= 1;
  return formatIsoDate(year, month, day);
}

function formatIsoDate(year: number, monthIndex: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(monthIndex + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function isWithinLookback(soldAt: string, now: Date): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(soldAt);
  if (!match) return true;
  const soldMs = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const todayMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const ageDays = (todayMs - soldMs) / 86_400_000;
  return ageDays <= LOOKBACK_DAYS;
}

/**
 * Normalizes raw Seller Hub order rows into SoldItem entries:
 * - excludes cancelled, refunded, or unpaid orders
 * - keeps orders within the last 30 days (newest first, max 50)
 * - canonicalizes eBay `/itm/<id>` URLs and item IDs
 */
export function normalizeEbayOrderRows(rawRows: readonly RawEbayOrderRow[], now: Date = new Date()): SoldItem[] {
  const items: SoldItem[] = [];
  const seen = new Set<string>();

  for (const row of rawRows) {
    const statusText = optionalString(row.status) ?? '';
    const rowText = optionalString(row.rowText) ?? '';
    if (EXCLUDED_STATUS_PATTERN.test(statusText || rowText)) continue;

    const dateText = optionalString(row.dateText) ?? '';
    const soldAt = parseEbayOrderDate(dateText, now) ?? parseEbayOrderDate(rowText, now);
    if (soldAt && !isWithinLookback(soldAt, now)) continue;

    if (!Array.isArray(row.items)) continue;
    for (const rawItem of row.items) {
      const title = optionalString(rawItem.title)
        ?.replace(/^view large images and more details of the sold item\s*-\s*/i, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!title) continue;

      const rawHref = optionalString(rawItem.href);
      const link = rawHref ? listingLink(rawHref) : undefined;
      const ebayLink = link?.platform === 'ebay' ? link : undefined;
      const platformItemId = ebayLink?.platformItemId ?? normalizeItemId('ebay', optionalString(rawItem.itemId));
      const url =
        ebayLink?.url ??
        (platformItemId ? `https://www.ebay.com/itm/${platformItemId}` : platformUrl('ebay', rawHref));

      const dedupKey = platformItemId ? `id:${platformItemId}` : `t:${title.toLowerCase()}|${soldAt ?? ''}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      items.push({
        title,
        ...(url ? { url } : {}),
        ...(platformItemId ? { platformItemId } : {}),
        ...(soldAt ? { soldAt } : {}),
      });
      if (items.length >= MAX_SOLD_ITEMS) return items;
    }
  }

  return items;
}

function unwrapEvalOrdersPage(stdout: string): RawEbayOrdersPage | null {
  const parsed = parseJsonStdout(stdout);
  if (!parsed) return null;
  const candidate =
    parsed['value'] !== null && typeof parsed['value'] === 'object' && !Array.isArray(parsed['value'])
      ? (parsed['value'] as Record<string, unknown>)
      : parsed;
  return candidate as RawEbayOrdersPage;
}

/**
 * Reads recent eBay sales directly through OpenCode Browse's CLI (zero LLM calls, ~2–4s).
 * Returns `needs_human` (leaving the tab open) on login/CAPTCHA, or `error` if the DOM could not be read
 * so the caller can fall back to the LLM browser agent if appropriate.
 */
export async function checkEbaySalesViaBrowse(options: BrowseEbaySalesOptions = {}): Promise<SalesResult> {
  const bin = options.bin ?? findBrowseBin();
  if (!bin) return { status: 'error', items: [], detail: '`browse` CLI is not installed' };

  const run = options.run ?? runBrowseCommand;
  const now = options.now ?? (() => new Date());
  const hydrateDelayMs = options.hydrateDelayMs ?? (options.run ? 0 : HYDRATE_POLL_DELAY_MS);
  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_SALES_TIMEOUT_MS);
  const remaining = () => Math.max(2000, Math.min(PER_CALL_TIMEOUT_MS, deadline - Date.now()));

  const tabGroup = makeBrowseTabGroup('ebay-sales');
  let tabId: number | string | undefined;
  let keepTabOpen = false;
  let navAttempted = false;
  let disconnected = false;

  try {
    const { browseTimeoutMs, procTimeoutMs } = computeBrowseNavTimeouts(deadline - Date.now());
    const navPayload = {
      url: EBAY_ALL_ORDERS_URL,
      group: tabGroup,
      allowedOrigins: EBAY_ALLOWED_ORIGINS,
      timeout: browseTimeoutMs,
    };
    navAttempted = true;
    const navRes = await run(bin, ['navigate', '--json', JSON.stringify(navPayload)], procTimeoutMs);
    if (navRes.code !== 0) {
      const err = formatCommandFailure(navRes);
      if (/not connected|no browser|disconnected|not paired/i.test(err)) {
        disconnected = true;
        return { status: 'error', items: [], detail: `Chrome is not connected to OpenCode Browse (${err})` };
      }
      return { status: 'error', items: [], detail: `eBay orders navigation failed (${err})` };
    }

    const navJson = parseJsonStdout(navRes.stdout);
    const extractedTab = navJson?.['tab'];
    if (typeof extractedTab !== 'number' && typeof extractedTab !== 'string') {
      return { status: 'error', items: [], detail: 'OpenCode Browse did not return a tab id' };
    }
    tabId = extractedTab;

    const healedSales = options.selectorStore?.load('ebay', 'sales');
    let usingHealed = Boolean(healedSales);
    let activeExpr = healedSales
      ? buildDeclarativeExtractExpression('ebay', 'sales', healedSales.selectors)
      : EXTRACT_EBAY_ORDERS_EXPRESSION;
    const readOrders = async (expression: string): Promise<{ page?: RawEbayOrdersPage; gate?: string; error?: string }> => {
      let current: RawEbayOrdersPage | null = null;
      for (let attempt = 0; attempt < HYDRATE_POLL_ATTEMPTS; attempt += 1) {
        if (Date.now() >= deadline) return { error: 'eBay sale check timed out' };
        const evalRes = await run(
          bin,
          ['eval', '--json', JSON.stringify({ tab: tabId, expression })],
          remaining(),
        );
        if (evalRes.code !== 0) {
          return { error: `Could not read eBay orders (${formatCommandFailure(evalRes)})` };
        }
        current = unwrapEvalOrdersPage(evalRes.stdout);
        if (!current) return { error: 'Unreadable response while reading eBay orders' };
        const gate = detectSecurityGate({
          url: current.url,
          title: current.title,
          bodySnippet: current.bodySnippet,
          cards: Array.isArray(current.rows) && current.rows.length > 0 ? [{ href: 'https://www.ebay.com/itm/000000000000' }] : [],
        });
        if (gate) return { gate };
        const hasRows = Array.isArray(current.rows) && current.rows.length > 0;
        if (hasRows || current.hasEmptyState) break;
        if (attempt + 1 < HYDRATE_POLL_ATTEMPTS && hydrateDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, hydrateDelayMs));
        }
      }
      return current ? { page: current } : { error: 'Could not read eBay Seller Hub orders page' };
    };

    let read = await readOrders(activeExpr);
    if (read.gate) {
      keepTabOpen = true;
      return { status: 'needs_human', items: [], detail: read.gate };
    }
    if (read.error || !read.page) {
      return { status: 'error', items: [], detail: read.error ?? 'Could not read eBay Seller Hub orders page' };
    }
    let page: RawEbayOrdersPage | null = read.page;
    if (usingHealed && (!Array.isArray(page.rows) || page.rows.length === 0) && !page.hasEmptyState) {
      options.selectorStore?.remove('ebay', 'sales');
      options.log?.('selector-heal: rolled back stale ebay:sales override; trying built-in extractor');
      usingHealed = false;
      activeExpr = EXTRACT_EBAY_ORDERS_EXPRESSION;
      read = await readOrders(activeExpr);
      if (read.gate) {
        keepTabOpen = true;
        return { status: 'needs_human', items: [], detail: read.gate };
      }
      if (read.error || !read.page) {
        return { status: 'error', items: [], detail: read.error ?? 'Could not read eBay Seller Hub orders page' };
      }
      page = read.page;
    }

    if (!page) {
      return { status: 'error', items: [], detail: 'Could not read eBay Seller Hub orders page' };
    }
    const rawRows = Array.isArray(page.rows) ? page.rows : [];
    if (rawRows.length === 0 && !page.hasEmptyState) {
      return {
        status: 'error',
        items: [],
        detail: 'Could not locate orders table on eBay Seller Hub',
      };
    }

    const items = normalizeEbayOrderRows(rawRows, now());
    return { status: 'ok', items };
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

export interface RawEbayActiveRow {
  itemId?: unknown;
  title?: unknown;
  href?: unknown;
  priceText?: unknown;
  qtyText?: unknown;
  skuText?: unknown;
}

export interface RawEbayActivePage {
  url?: string;
  title?: string;
  bodySnippet?: string;
  hasGridTable?: boolean;
  hasEmptyState?: boolean;
  nextHref?: string;
  rows?: RawEbayActiveRow[];
}

/**
 * Pure read-only DOM extractor for eBay Seller Hub Active Listings (`https://www.ebay.com/sh/lst/active`).
 * Scopes strictly to `table[id*="@grid-table"] tr.grid-row` so header notification `/itm/` links are ignored.
 */
export const EXTRACT_EBAY_ACTIVE_EXPRESSION = `(() => {
  const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim();
  const url = location.href;
  const title = document.title || '';
  const bodyText = clean(document.body?.innerText || '');
  const bodySnippet = bodyText.slice(0, 1200);
  const table =
    document.querySelector('table[id*="@grid-table"]') ||
    document.querySelector('div.shui-dt table') ||
    document.querySelector('table');
  const rowNodes = table
    ? [...table.querySelectorAll('tr.grid-row')]
    : [...document.querySelectorAll('tr.grid-row[data-id]')];
  const resultsCount = clean(document.querySelector('.results-count')?.innerText || '');
  const hasEmptyState =
    /^\\(\\s*0\\s*\\)$/.test(resultsCount) ||
    /\\b(0\\s+active\\s+listings?|no\\s+active\\s+listings?|you\\s+(?:don't|do\\s+not)\\s+have\\s+any\\s+active\\s+listings?)\\b/i.test(bodyText);
  const nextHref = document.querySelector('a.pagination__next[href]')?.href || '';
  const rows = [];
  for (const tr of rowNodes) {
    const dataId = (tr.getAttribute('data-id') || '').trim();
    if (/_(?:myNote|ebayNote)$/i.test(dataId)) continue;
    const titleLink = tr.querySelector('td.shui-dt-column__title a[href*="/itm/"]') || tr.querySelector('a[href*="/itm/"]');
    const rowTitle = clean(titleLink?.innerText || titleLink?.getAttribute('title') || titleLink?.getAttribute('aria-label') || '');
    if (!rowTitle) continue;
    const href = titleLink?.href || '';
    const priceText = clean(tr.querySelector('td.shui-dt-column__price')?.innerText || '');
    const qtyText = clean(tr.querySelector('td.shui-dt-column__availableQuantity')?.innerText || '');
    const skuCell = tr.querySelector('td.shui-dt-column__customLabel, td[class*="customLabel"], td[class*="sku"]');
    let skuText = clean(skuCell?.innerText || '');
    if (!skuText) {
      const titleCellText = clean(tr.querySelector('td.shui-dt-column__title')?.innerText || '');
      const skuMatch = /\\b(?:custom\\s+label(?:\\s*\\(sku\\))?|sku)\\s*[:#]\\s*([A-Za-z0-9._-]{2,64})/i.exec(titleCellText);
      if (skuMatch) skuText = skuMatch[1] || '';
    }
    rows.push({
      itemId: dataId || undefined,
      title: rowTitle,
      href,
      priceText,
      qtyText,
      ...(skuText ? { skuText } : {}),
    });
  }
  return { url, title, bodySnippet, hasGridTable: Boolean(table), hasEmptyState, nextHref, rows };
})()`;

/** Normalizes raw Seller Hub Active Listings rows into canonical ActiveListingItem entries. */
export function normalizeEbayActiveRows(rawRows: readonly RawEbayActiveRow[]): ActiveListingItem[] {
  const items: ActiveListingItem[] = [];
  const seen = new Set<string>();
  for (const row of rawRows) {
    const title = optionalString(row.title)?.replace(/\s+/g, ' ').trim();
    if (!title) continue;

    const rawHref = optionalString(row.href);
    const link = rawHref ? listingLink(rawHref) : undefined;
    const ebayLink = link?.platform === 'ebay' ? link : undefined;
    const platformItemId = ebayLink?.platformItemId ?? normalizeItemId('ebay', optionalString(row.itemId));
    const url =
      ebayLink?.url ??
      (platformItemId ? `https://www.ebay.com/itm/${platformItemId}` : platformUrl('ebay', rawHref));

    const priceText = optionalString(row.priceText) ?? '';
    const priceMatch = /\$(\d[\d,]*(?:\.\d{2})?)/.exec(priceText);
    const parsedPrice = priceMatch ? Number(priceMatch[1]!.replace(/,/g, '')) : undefined;
    const price = parsedPrice !== undefined && Number.isFinite(parsedPrice) && parsedPrice > 0 ? parsedPrice : undefined;

    const qtyText = optionalString(row.qtyText) ?? '';
    const qtyMatch = /\b(\d+)\b/.exec(qtyText);
    const parsedQty = qtyMatch ? Number(qtyMatch[1]) : undefined;
    const quantity = parsedQty !== undefined && Number.isInteger(parsedQty) && parsedQty >= 0 ? parsedQty : undefined;

    const rawSku = optionalString(row.skuText)
      ?.replace(/^(?:custom\s+label(?:\s*\(sku\))?|sku)\s*[:#]?\s*/i, '')
      .trim();
    const sku = rawSku && !/^(-+|—|n\/a|none|add(?:\s+sku)?)$/i.test(rawSku) ? rawSku : undefined;

    const dedupKey = platformItemId ? `id:${platformItemId}` : `t:${title.toLowerCase()}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    items.push({
      title,
      ...(url ? { url } : {}),
      ...(platformItemId ? { platformItemId } : {}),
      ...(sku ? { sku } : {}),
      ...(price !== undefined ? { price } : {}),
      ...(quantity !== undefined ? { quantity } : {}),
    });
  }
  return items;
}

function unwrapEvalValue<T>(stdout: string): T | null {
  const parsed = parseJsonStdout(stdout);
  if (!parsed) return null;
  const candidate =
    parsed['value'] !== null && typeof parsed['value'] === 'object' && !Array.isArray(parsed['value'])
      ? (parsed['value'] as Record<string, unknown>)
      : parsed;
  return candidate as T;
}

/**
 * Reads active eBay Seller Hub listings directly via OpenCode Browse (read-only, zero LLM calls).
 * Paginates across `a.pagination__next` in the same tab up to `MAX_ACTIVE_PAGES`.
 */
export async function listEbayActiveListingsViaBrowse(options: BrowseEbaySalesOptions = {}): Promise<ActiveListingsResult> {
  const bin = options.bin ?? findBrowseBin();
  if (!bin) return { status: 'error', items: [], detail: '`browse` CLI is not installed' };

  const run = options.run ?? runBrowseCommand;
  const hydrateDelayMs = options.hydrateDelayMs ?? (options.run ? 0 : HYDRATE_POLL_DELAY_MS);
  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_SALES_TIMEOUT_MS);
  const remaining = () => Math.max(2000, Math.min(PER_CALL_TIMEOUT_MS, deadline - Date.now()));

  const tabGroup = makeBrowseTabGroup('ebay-active');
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
          url: EBAY_ACTIVE_LISTINGS_URL,
          group: tabGroup,
          allowedOrigins: EBAY_ALLOWED_ORIGINS,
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
      return { status: 'error', items: [], detail: `eBay active listings navigation failed (${err})` };
    }

    const navJson = parseJsonStdout(navRes.stdout);
    const extractedTab = navJson?.['tab'];
    if (typeof extractedTab !== 'number' && typeof extractedTab !== 'string') {
      return { status: 'error', items: [], detail: 'OpenCode Browse did not return a tab id' };
    }
    tabId = extractedTab;

    const healedActive = options.selectorStore?.load('ebay', 'active');
    let usingHealed = Boolean(healedActive);
    let activeExpr = healedActive
      ? buildDeclarativeExtractExpression('ebay', 'active', healedActive.selectors)
      : EXTRACT_EBAY_ACTIVE_EXPRESSION;
    const readActivePage = async (expression: string): Promise<{ page?: RawEbayActivePage; gate?: string; error?: string }> => {
      let current: RawEbayActivePage | null = null;
      for (let attempt = 0; attempt < HYDRATE_POLL_ATTEMPTS; attempt += 1) {
        if (Date.now() >= deadline) return { error: 'eBay active listings check timed out' };
        const evalRes = await run(
          bin,
          ['eval', '--json', JSON.stringify({ tab: tabId, expression })],
          remaining(),
        );
        if (evalRes.code !== 0) {
          return { error: `Could not read eBay active listings (${formatCommandFailure(evalRes)})` };
        }
        current = unwrapEvalValue<RawEbayActivePage>(evalRes.stdout);
        if (!current) return { error: 'Unreadable response while reading eBay active listings' };
        const gate = detectSecurityGate({
          url: current.url,
          title: current.title,
          bodySnippet: current.bodySnippet,
          cards: Array.isArray(current.rows) && current.rows.length > 0 ? [{ href: 'https://www.ebay.com/itm/000000000000' }] : [],
        });
        if (gate) return { gate };
        const hasRows = Array.isArray(current.rows) && current.rows.length > 0;
        if (hasRows || current.hasEmptyState) break;
        if (attempt + 1 < HYDRATE_POLL_ATTEMPTS && hydrateDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, hydrateDelayMs));
        }
      }
      return current ? { page: current } : { error: 'Could not read eBay Seller Hub active listings page' };
    };

    const allRows: RawEbayActiveRow[] = [];
    let currentUrl = EBAY_ACTIVE_LISTINGS_URL;
    const visited = new Set<string>();

    for (let pageIdx = 0; pageIdx < MAX_ACTIVE_PAGES; pageIdx += 1) {
      visited.add(currentUrl);
      let read = await readActivePage(activeExpr);
      if (read.gate) {
        keepTabOpen = true;
        return { status: 'needs_human', items: [], detail: read.gate };
      }
      if (read.error || !read.page) {
        return { status: 'error', items: [], detail: read.error ?? 'Could not read eBay Seller Hub active listings page' };
      }
      let page: RawEbayActivePage | null = read.page;
      let rows = Array.isArray(page.rows) ? page.rows : [];
      if (pageIdx === 0 && rows.length === 0 && !page.hasEmptyState && usingHealed) {
        options.selectorStore?.remove('ebay', 'active');
        options.log?.('selector-heal: rolled back stale ebay:active override; trying built-in extractor');
        usingHealed = false;
        activeExpr = EXTRACT_EBAY_ACTIVE_EXPRESSION;
        read = await readActivePage(activeExpr);
        if (read.gate) {
          keepTabOpen = true;
          return { status: 'needs_human', items: [], detail: read.gate };
        }
        if (read.error || !read.page) {
          return { status: 'error', items: [], detail: read.error ?? 'Could not read eBay Seller Hub active listings page' };
        }
        page = read.page;
        rows = Array.isArray(page.rows) ? page.rows : [];
      }
      if (pageIdx === 0 && rows.length === 0 && !page.hasEmptyState) {
        return { status: 'error', items: [], detail: 'Could not locate active listings table on eBay Seller Hub' };
      }
      allRows.push(...rows);

      const nextHref = optionalString(page.nextHref);
      if (!nextHref || nextHref === currentUrl || nextHref === page.url || visited.has(nextHref)) break;
      if (pageIdx + 1 >= MAX_ACTIVE_PAGES) break;

      const nextTimeouts = computeBrowseNavTimeouts(deadline - Date.now());
      const nextNav = await run(
        bin,
        ['navigate', '--json', JSON.stringify({ tab: tabId, url: nextHref, timeout: nextTimeouts.browseTimeoutMs })],
        nextTimeouts.procTimeoutMs,
      );
      if (nextNav.code !== 0) {
        return { status: 'error', items: [], detail: `eBay active listings next page failed (${formatCommandFailure(nextNav)})` };
      }
      currentUrl = nextHref;
    }

    return { status: 'ok', items: normalizeEbayActiveRows(allRows) };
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
