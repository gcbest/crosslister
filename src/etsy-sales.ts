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

const ETSY_ALLOWED_ORIGINS = ['etsy.com', '*.etsy.com', 'www.etsy.com'];
const DEFAULT_ETSY_TIMEOUT_MS = 60_000;
const PER_CALL_TIMEOUT_MS = 20_000;
const HYDRATE_POLL_ATTEMPTS = 5;
const HYDRATE_POLL_DELAY_MS = 1200;
const MAX_SOLD_ITEMS = 50;
const LOOKBACK_DAYS = 31;
const MAX_SALES_PAGES = 3;
const MAX_ACTIVE_PAGES = 15;

/** Shop Manager "All" orders URL so completed orders are included alongside open orders. */
export const ETSY_ORDERS_URL = 'https://www.etsy.com/your/orders/sold/all';
/** Shop Manager Active Listings URL in table view (table view exposes SKU; grid view omits it). */
export const ETSY_ACTIVE_LISTINGS_URL = 'https://www.etsy.com/your/shops/me/tools/listings?view=table&state=active';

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
  /\b(cancell?ed|(?<!partially\s+)refunded|fully\s+refunded|not\s+paid|unpaid|awaiting\s+payment|payment\s+(?:pending|processing|failed)|unaccepted|declined|expired\s+offer)\b/i;

const ETSY_SECURITY_URL_PATTERN =
  /\/(?:signin|sign-in|login|join|two-factor|2fa|challenge|verify|security|captcha|account\/verify)\b|captcha-delivery\.com|datadome/i;

const ETSY_SECURITY_TEXT_PATTERN =
  /\b(sign\s+in\s+to\s+(?:continue|etsy)|enter\s+(?:the\s+)?(?:verification|security|6-digit)\s+code|two-?factor|verify\s+your\s+identity|you\s+have\s+been\s+blocked|access\s+is\s+temporarily\s+restricted|slide\s+right\s+to\s+complete\s+the\s+puzzle|datadome)\b/i;

export interface RawEtsyOrderItem {
  href?: unknown;
  title?: unknown;
  listingId?: unknown;
  transactionId?: unknown;
  status?: unknown;
}

export interface RawEtsyOrderRow {
  orderId?: unknown;
  status?: unknown;
  rowText?: unknown;
  dateText?: unknown;
  items?: RawEtsyOrderItem[];
}

export interface RawEtsyOrdersPage {
  url?: string;
  title?: string;
  bodySnippet?: string;
  hasOrdersView?: boolean;
  hasEmptyState?: boolean;
  hasNextPage?: boolean;
  nextHref?: string;
  totalCount?: number;
  pageLimit?: number;
  rows?: RawEtsyOrderRow[];
}

export interface RawEtsyActiveRow {
  listingId?: unknown;
  href?: unknown;
  editHref?: unknown;
  title?: unknown;
  priceText?: unknown;
  qtyText?: unknown;
  skuText?: unknown;
}

export interface RawEtsyActivePage {
  url?: string;
  title?: string;
  bodySnippet?: string;
  hasListingsContainer?: boolean;
  activeStateSelected?: boolean;
  hasEmptyState?: boolean;
  hasNextPage?: boolean;
  nextHref?: string;
  rows?: RawEtsyActiveRow[];
}

export interface BrowseEtsyOptions {
  bin?: string;
  timeoutMs?: number;
  log?: Logger;
  run?: BrowseCommandRunner;
  now?: () => Date;
  hydrateDelayMs?: number;
  selectorStore?: SelectorStore;
}

/**
 * Pure read-only DOM extractor for Etsy Shop Manager Orders (`https://www.etsy.com/your/orders/sold/all`).
 * Reads order rows, status headings/badges (scoped away from item titles), `"Ordered ..."` dates,
 * item blocks, and server-rendered `<script>` `Etsy.Context` `transaction_id -> listing_id` pairs.
 */
export const EXTRACT_ETSY_ORDERS_EXPRESSION = `(() => {
  const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim();
  const url = location.href;
  const title = document.title || '';
  const bodyText = clean(document.body?.innerText || '');
  const bodySnippet = bodyText.slice(0, 1200);

  const txToListing = Object.create(null);
  let totalCount;
  let pageLimit;
  for (const script of [...document.querySelectorAll('script')]) {
    const text = script.textContent || '';
    if (!text.includes('transaction_id') || !text.includes('listing_id')) continue;
    const reFwd = /"transaction_id"\\s*:\\s*"?(\\d+)"?[^}]{0,400}?"listing_id"\\s*:\\s*"?(\\d{7,})"?/g;
    let m;
    while ((m = reFwd.exec(text))) txToListing[m[1]] = m[2];
    const reRev = /"listing_id"\\s*:\\s*"?(\\d{7,})"?[^}]{0,400}?"transaction_id"\\s*:\\s*"?(\\d+)"?/g;
    while ((m = reRev.exec(text))) {
      if (!txToListing[m[2]]) txToListing[m[2]] = m[1];
    }
    if (totalCount === undefined) {
      const tc = /"orders_search"\\s*:\\s*\\{[^}]{0,250}"total_count"\\s*:\\s*(\\d+)/.exec(text);
      if (tc) totalCount = Number(tc[1]);
    }
    if (pageLimit === undefined) {
      const pl = /"orders_search_limit"\\s*:\\s*(\\d+)/.exec(text);
      if (pl) pageLimit = Number(pl[1]);
    }
  }

  const hasOrdersView = Boolean(
    document.querySelector('nav[aria-label*="Order" i], .panel-body-row, [data-testid="select-orders-chip"]'),
  );

  const panelRows = [...document.querySelectorAll('.panel-body-row')].filter((row) =>
    Boolean(
      row.querySelector(
        'clg-checkbox[name], input[type="checkbox"][name], a[href*="order_id="], a[href*="/transaction/"], a[href*="/listing/"]',
      ),
    ),
  );
  const rowNodes =
    panelRows.length > 0
      ? panelRows
      : [...document.querySelectorAll('[data-testid*="order-row"], [data-test-id*="order-row"], [class*="order-row"]')];

  const orderedDateRe =
    /\\bordered\\s+((?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?\\s+\\d{1,2}(?:,?\\s+\\d{4})?|\\d{1,2}\\/\\d{1,2}\\/\\d{2,4}|\\d{4}-\\d{2}-\\d{2}|today|yesterday)/i;
  const checkboxDateRe =
    /\\bon\\s+((?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?\\s+\\d{1,2}(?:,?\\s+\\d{4})?|\\d{1,2}\\/\\d{1,2}\\/\\d{2,4}|\\d{4}-\\d{2}-\\d{2})/i;

  const isDisabledEl = (el) =>
    !el ||
    Boolean(el.disabled) ||
    el.getAttribute('aria-disabled') === 'true' ||
    /\\bwt-is-disabled\\b|\\bdisabled\\b/.test(String(el.className || ''));

  const rows = [];
  for (const row of rowNodes) {
    const checkbox = row.querySelector('clg-checkbox[name], input[type="checkbox"][name]');
    const orderLink = row.querySelector('a[href*="order_id="]');
    const orderHref = orderLink?.getAttribute?.('href') || orderLink?.href || '';
    const orderId =
      clean(checkbox?.getAttribute?.('name') || '') ||
      (/order_id=(\\d+)/.exec(orderHref)?.[1] || '') ||
      undefined;

    const statusParts = [];
    const seenStatus = new Set();
    const addStatus = (raw) => {
      const text = clean(raw);
      if (!text) return;
      if (/^(?:ship\\s+to|sold\\s*out|copy\\s+address|track\\s+package|return\\s+label|get\\s+shipping\\s+labels?)$/i.test(text)) {
        return;
      }
      const key = text.toLowerCase();
      if (seenStatus.has(key)) return;
      seenStatus.add(key);
      statusParts.push(text);
    };

    const col4 = row.querySelector('.col-md-4');
    if (col4) {
      for (const el of [...col4.querySelectorAll('.text-body.strong, .wt-text-title-small, .wt-sem-text-critical, h2, h3')]) {
        addStatus(el.innerText || '');
      }
    }
    const col8 = row.querySelector('.col-md-8');
    if (col8) {
      for (const el of [...col8.querySelectorAll('.badge, [class*="badge"], .wt-sem-text-critical')]) {
        if (el.closest?.('.flag.mt-xs-2')) continue;
        addStatus(el.innerText || '');
      }
    }
    const status = statusParts.join(' | ');

    const rowTextFull = clean(row.innerText || '');
    const col4Text = clean(col4?.innerText || '');
    const panelHeaderText = clean(
      row.closest?.('.panel')?.querySelector?.('.panel-header, .order-group-name')?.innerText || '',
    );
    const checkboxText = clean(checkbox?.innerText || '');
    const dateMatch =
      orderedDateRe.exec(col4Text) ||
      orderedDateRe.exec(rowTextFull) ||
      orderedDateRe.exec(panelHeaderText) ||
      checkboxDateRe.exec(checkboxText);
    const dateText = dateMatch ? dateMatch[0] : '';

    const itemLinks = [...row.querySelectorAll('a[href*="/listing/"], a[href*="/transaction/"]')];
    const seenItem = new Set();
    const items = [];
    for (const a of itemLinks) {
      const href = a.href || a.getAttribute?.('href') || '';
      const txId = /\\/transaction\\/(\\d+)/.exec(href)?.[1] || undefined;
      const directListingId = /\\/listing\\/(\\d{7,})/.exec(href)?.[1] || undefined;
      const listingId = directListingId || (txId ? txToListing[txId] : undefined);
      const itemKey = listingId ? 'l:' + listingId : txId ? 't:' + txId : 'h:' + href;
      if (seenItem.has(itemKey)) continue;

      const flag = a.closest?.('.flag.mt-xs-2') || a.closest?.('.flag') || null;
      const nonSoldOut = (s) => {
        const c = clean(s);
        return c && !/^sold\\s*out$/i.test(c) ? c : '';
      };
      const flagBody = flag?.querySelector?.(':scope > .flag-body') || null;
      const itemTitle =
        nonSoldOut(flagBody?.querySelector?.('.break-word')?.innerText || '') ||
        nonSoldOut(a.getAttribute?.('title') || '') ||
        nonSoldOut(a.querySelector?.('img')?.getAttribute?.('alt') || '') ||
        nonSoldOut(a.getAttribute?.('aria-label') || '') ||
        nonSoldOut(a.innerText || '');
      if (!itemTitle) continue;
      seenItem.add(itemKey);

      const itemStatusParts = [];
      if (flag) {
        for (const badge of [...flag.querySelectorAll('.badge, .wt-sem-text-critical')]) {
          const bt = clean(badge.innerText || '');
          if (bt && !/^sold\\s*out$/i.test(bt)) itemStatusParts.push(bt);
        }
      }
      const itemStatus = itemStatusParts.join(' | ');
      items.push({
        href,
        title: itemTitle,
        ...(listingId ? { listingId } : {}),
        ...(txId ? { transactionId: txId } : {}),
        ...(itemStatus ? { status: itemStatus } : {}),
      });
    }

    if (items.length > 0) {
      rows.push({
        ...(orderId ? { orderId } : {}),
        status,
        rowText: rowTextFull.slice(0, 600),
        dateText,
        items,
      });
    }
  }

  const hasEmptyState =
    /\\b(you['’]re\\s+all\\s+caught\\s+up|you\\s+(?:don['’]t|do\\s+not)\\s+have\\s+any\\s+(?:open\\s+)?orders|no\\s+orders?\\s+(?:found|yet|to\\s+show|matching)|0\\s+orders?)\\b/i.test(
      bodyText,
    );

  const nextLink = [...document.querySelectorAll('a[rel="next"][href], a[aria-label*="Next" i][href]')].find(
    (el) => !isDisabledEl(el),
  );
  const nextHref = nextLink?.href || nextLink?.getAttribute?.('href') || '';
  const nextButton = [...document.querySelectorAll('button[aria-label*="Next" i]')].find((el) => !isDisabledEl(el));
  const hasNextPage = Boolean(nextHref || nextButton);

  return {
    url,
    title,
    bodySnippet,
    hasOrdersView,
    hasEmptyState,
    hasNextPage,
    ...(nextHref ? { nextHref } : {}),
    ...(totalCount !== undefined ? { totalCount } : {}),
    ...(pageLimit !== undefined ? { pageLimit } : {}),
    rows,
  };
})()`;

/**
 * Pure read-only DOM extractor for Etsy Shop Manager Active Listings
 * (`https://www.etsy.com/your/shops/me/tools/listings?view=table&state=active`).
 * Reads table rows (`.listing-row`) with SKU/price/quantity, falling back to grid cards (`.card`).
 */
export const EXTRACT_ETSY_ACTIVE_EXPRESSION = `(() => {
  const clean = (s) => (s || '').replace(/\\s+/g, ' ').trim();
  const url = location.href;
  const title = document.title || '';
  const bodyText = clean(document.body?.innerText || '');
  const bodySnippet = bodyText.slice(0, 1200);

  const statusRadios = [...document.querySelectorAll('input[name="item_status"]')];
  const activeRadio = statusRadios.find((el) => el.value === 'active');
  let activeStateSelected = true;
  if (statusRadios.length > 0) {
    activeStateSelected = Boolean(activeRadio && activeRadio.checked);
  } else if (/[?&]state=(?!active(?:&|$))[^&]+|\\/state:(?!active(?:\\/|\\?|$))[^/?]+/i.test(url)) {
    activeStateSelected = false;
  }

  const hasListingsContainer = Boolean(
    document.querySelector('.listing-editor-table, .listing-row, [data-region="state-actions-region"], input[name="item_status"]'),
  );

  const isDisabledEl = (el) =>
    !el ||
    Boolean(el.disabled) ||
    el.getAttribute('aria-disabled') === 'true' ||
    /\\bwt-is-disabled\\b|\\bdisabled\\b/.test(String(el.className || ''));

  const rows = [];
  const rowNodes = [...document.querySelectorAll('.listing-row')];
  for (const row of rowNodes) {
    const titleLink =
      row.querySelector('.listing-row-title a[href]') || row.querySelector('a[href*="/listing-editor/edit/"]');
    const publicLink = row.querySelector('a[href*="/listing/"]');
    const rowTitle = clean(
      titleLink?.innerText || titleLink?.getAttribute?.('title') || publicLink?.getAttribute?.('title') || '',
    );
    if (!rowTitle) continue;

    const editHref = titleLink?.href || titleLink?.getAttribute?.('href') || '';
    const href = publicLink?.href || publicLink?.getAttribute?.('href') || '';
    const actionsId = row.querySelector('[id^="listing-actions-"]')?.getAttribute?.('id') || '';
    const listingId =
      /\\/listing\\/(\\d{7,})/.exec(href)?.[1] ||
      /\\/listing-editor\\/edit\\/(\\d{7,})/.exec(editHref)?.[1] ||
      /^listing-actions-(\\d{7,})$/.exec(actionsId)?.[1] ||
      undefined;

    const qtyText = clean(
      row.querySelector('[data-testid="stock-cell"]')?.innerText ||
        row.querySelector('[data-testid="stock-link"]')?.innerText ||
        '',
    );
    const priceText = clean(
      row.querySelector('[data-testid="price-link"] #nondgp-price, [data-testid="price-link"] .display-table-cell')?.innerText ||
        row.querySelector('[data-testid="price-link"]')?.innerText ||
        '',
    );
    const skuCellText = clean(
      row.querySelector('[data-testid="sku-link"] .sku-table-row, [data-testid="sku-cell"]')?.innerText || '',
    );
    const skuFallback = clean(row.querySelector('[data-testid="sku-link"]')?.innerText || '')
      .replace(/\\b(?:edit|add(?:\\s+a)?)\\s+sku\\b/gi, '')
      .trim();
    const skuText = skuCellText || skuFallback;

    rows.push({
      ...(listingId ? { listingId } : {}),
      ...(href ? { href } : {}),
      ...(editHref ? { editHref } : {}),
      title: rowTitle,
      priceText,
      qtyText,
      ...(skuText ? { skuText } : {}),
    });
  }

  if (rows.length === 0) {
    const cards = [...document.querySelectorAll('.card')];
    for (const card of cards) {
      const editLink = card.querySelector('a[href*="/listing-editor/edit/"]');
      const publicLink = card.querySelector('a[href*="/listing/"]');
      if (!editLink && !publicLink) continue;

      const editHref = editLink?.href || editLink?.getAttribute?.('href') || '';
      const href = publicLink?.href || publicLink?.getAttribute?.('href') || '';
      const listingId =
        /\\/listing\\/(\\d{7,})/.exec(href)?.[1] ||
        /\\/listing-editor\\/edit\\/(\\d{7,})/.exec(editHref)?.[1] ||
        undefined;

      const cardText = clean(card.innerText || '');
      const rawTitle = clean(
        card.querySelector('.card-title, h2, h3, [class*="title"]')?.innerText ||
          editLink?.getAttribute?.('title') ||
          publicLink?.getAttribute?.('title') ||
          editLink?.innerText ||
          '',
      );
      const rowTitle = clean(
        rawTitle.replace(/\\s+\\d+\\s+in\\s+stock[\\s\\S]*$/i, '').replace(/\\s+\\$\\d[\\d,]*(?:\\.\\d{2})?[\\s\\S]*$/i, ''),
      );
      if (!rowTitle) continue;

      const priceText = (/\\$\\d[\\d,]*(?:\\.\\d{2})?/.exec(cardText) || [''])[0];
      const qtyText = (/\\b\\d+\\s+in\\s+stock\\b/i.exec(cardText) || [''])[0];
      const skuCellText = clean(
        card.querySelector('[data-testid="sku-link"] .sku-table-row, [data-testid="sku-cell"]')?.innerText || '',
      );
      const skuFallback = clean(card.querySelector('[data-testid="sku-link"]')?.innerText || '')
        .replace(/\\b(?:edit|add(?:\\s+a)?)\\s+sku\\b/gi, '')
        .trim();
      const skuText = skuCellText || skuFallback;

      rows.push({
        ...(listingId ? { listingId } : {}),
        ...(href ? { href } : {}),
        ...(editHref ? { editHref } : {}),
        title: rowTitle,
        priceText,
        qtyText,
        ...(skuText ? { skuText } : {}),
      });
    }
  }

  const activeLabel = activeRadio
    ? clean(activeRadio.closest?.('label')?.innerText || activeRadio.parentElement?.innerText || '')
    : '';
  const hasZeroActiveCount = Boolean(activeLabel && /\\bactive\\s*0\\b/i.test(activeLabel));
  const hasEmptyState =
    hasZeroActiveCount ||
    /\\b(no\\s+listings?\\s+(?:matched\\s+these\\s+filters|found|yet|to\\s+show)|you\\s+(?:don['’]t|do\\s+not)\\s+have\\s+any\\s+(?:active\\s+)?listings?|0\\s+active\\s+listings?)\\b/i.test(
      bodyText,
    );

  const nextLink = [...document.querySelectorAll('a[rel="next"][href], a[aria-label*="Next" i][href]')].find(
    (el) => !isDisabledEl(el),
  );
  const nextHref = nextLink?.href || nextLink?.getAttribute?.('href') || '';
  const nextButton = [...document.querySelectorAll('button[aria-label*="Next" i]')].find((el) => !isDisabledEl(el));
  const hasNextPage = Boolean(nextHref || nextButton);

  return {
    url,
    title,
    bodySnippet,
    hasListingsContainer,
    activeStateSelected,
    hasEmptyState,
    hasNextPage,
    ...(nextHref ? { nextHref } : {}),
    rows,
  };
})()`;

function formatIsoDate(year: number, monthIndex: number, day: number): string {
  return `${String(year).padStart(4, '0')}-${String(monthIndex + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function utcDaysAgo(days: number, now: Date): string {
  const ms = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - days);
  const d = new Date(ms);
  return formatIsoDate(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function parseDateSnippet(value: string, now: Date): string | undefined {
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

/**
 * Parses Etsy order dates such as `"Ordered Dec 19, 2026"`, `"Dec 19, 2026"`, `"Dec 19"`,
 * `"12/19/2026"`, `"12/19/26"`, `"2026-12-19"`, `"Today"`, `"Yesterday"`, or `"2 days ago"`.
 * When `"Ordered ..."` appears alongside shipping dates, prefers the ordered date.
 */
export function parseEtsyDate(value: string | undefined, now: Date = new Date()): string | undefined {
  if (!value) return undefined;
  const orderedMatch = /\bordered\s+([^\n|]+?)(?=\s+(?:shipped|ship\s+by|track|return|delivered|estimated)\b|$)/i.exec(value);
  if (orderedMatch) {
    const parsed = parseDateSnippet(orderedMatch[1]!, now);
    if (parsed) return parsed;
  }
  return parseDateSnippet(value, now);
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

function parseQuantityText(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const inStock = /\b(\d+)\s+in\s+stock\b/i.exec(value);
  const match = inStock ?? /\b(\d+)\b/.exec(value);
  if (!match) return undefined;
  const parsed = Number(match[1]);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function cleanSku(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const cleaned = value
    .replace(/^(?:sku)\s*[:#]?\s*/i, '')
    .replace(/\s*(?:edit|add(?:\s+a)?)\s+sku\s*$/i, '')
    .trim();
  if (!cleaned) return undefined;
  if (/^(-+|—|–|n\/a|none|add(?:\s+a)?\s+sku|edit\s+sku)$/i.test(cleaned)) return undefined;
  return cleaned;
}

function stripQueryAndHash(rawHref: string | undefined): string | undefined {
  if (!rawHref) return undefined;
  try {
    const parsed = new URL(rawHref);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return undefined;
  }
}

function resolveEtsyListingIdentity(
  rawHref: string | undefined,
  rawEditHref: string | undefined,
  rawListingId: string | undefined,
): { url?: string; platformItemId?: string } {
  const link = rawHref ? listingLink(rawHref) : undefined;
  const etsyLink = link?.platform === 'etsy' ? link : undefined;
  const editId = rawEditHref ? /\/listing-editor\/edit\/(\d{7,})/i.exec(rawEditHref)?.[1] : undefined;
  const platformItemId =
    etsyLink?.platformItemId ??
    normalizeItemId('etsy', editId) ??
    normalizeItemId('etsy', rawListingId);
  const url = platformItemId
    ? `https://www.etsy.com/listing/${platformItemId}`
    : platformUrl('etsy', stripQueryAndHash(rawHref));
  return {
    ...(url ? { url } : {}),
    ...(platformItemId ? { platformItemId } : {}),
  };
}

/**
 * Normalizes raw Etsy Shop Manager order rows into SoldItem entries:
 * - excludes cancelled, fully refunded, unpaid, or unaccepted orders (keeps partial refunds)
 * - keeps orders within the last 31 days (newest first, max 50)
 * - canonicalizes `https://www.etsy.com/listing/<id>` URLs and numeric listing IDs
 */
export function normalizeEtsyOrderRows(rawRows: readonly RawEtsyOrderRow[], now: Date = new Date()): SoldItem[] {
  const items: SoldItem[] = [];
  const seen = new Set<string>();

  for (const row of rawRows) {
    const statusText = optionalString(row.status) ?? '';
    const rowText = optionalString(row.rowText) ?? '';
    if (EXCLUDED_STATUS_PATTERN.test(statusText || rowText)) continue;

    const dateText = optionalString(row.dateText) ?? '';
    const soldAt = parseEtsyDate(dateText, now) ?? parseEtsyDate(rowText, now);
    if (soldAt && !isWithinLookback(soldAt, now)) continue;

    if (!Array.isArray(row.items)) continue;
    for (const rawItem of row.items) {
      const itemStatus = optionalString(rawItem.status) ?? '';
      if (itemStatus && EXCLUDED_STATUS_PATTERN.test(itemStatus)) continue;

      const title = optionalString(rawItem.title)?.replace(/\s+/g, ' ').trim();
      if (!title || /^sold\s*out$/i.test(title)) continue;

      const rawHref = optionalString(rawItem.href);
      const rawTxId =
        optionalString(rawItem.transactionId) ??
        (rawHref ? /\/transaction\/(\d+)/.exec(rawHref)?.[1] : undefined);
      const identity = resolveEtsyListingIdentity(rawHref, undefined, optionalString(rawItem.listingId));

      const dedupKey = identity.platformItemId
        ? `id:${identity.platformItemId}`
        : rawTxId
          ? `tx:${rawTxId}`
          : `t:${title.toLowerCase()}|${soldAt ?? ''}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      items.push({
        title,
        ...(identity.url ? { url: identity.url } : {}),
        ...(identity.platformItemId ? { platformItemId: identity.platformItemId } : {}),
        ...(soldAt ? { soldAt } : {}),
      });
      if (items.length >= MAX_SOLD_ITEMS) return items;
    }
  }

  return items;
}

/** Normalizes raw Etsy Shop Manager active listing rows into canonical ActiveListingItem entries. */
export function normalizeEtsyActiveRows(rawRows: readonly RawEtsyActiveRow[]): ActiveListingItem[] {
  const items: ActiveListingItem[] = [];
  const seen = new Set<string>();

  for (const row of rawRows) {
    const title = optionalString(row.title)?.replace(/\s+/g, ' ').trim();
    if (!title) continue;

    const identity = resolveEtsyListingIdentity(
      optionalString(row.href),
      optionalString(row.editHref),
      optionalString(row.listingId),
    );
    const price = parsePriceText(optionalString(row.priceText));
    const quantity = parseQuantityText(optionalString(row.qtyText));
    const sku = cleanSku(optionalString(row.skuText));

    const dedupKey = identity.platformItemId ? `id:${identity.platformItemId}` : `t:${title.toLowerCase()}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    items.push({
      title,
      ...(identity.url ? { url: identity.url } : {}),
      ...(identity.platformItemId ? { platformItemId: identity.platformItemId } : {}),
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

function detectEtsySecurityGate(page: {
  url?: string;
  title?: string;
  bodySnippet?: string;
  hasRows: boolean;
  hasContainer: boolean;
  hasEmptyState: boolean;
}): string | null {
  if (ETSY_SECURITY_URL_PATTERN.test(page.url ?? '')) {
    return 'Etsy asked to sign in or verify your session';
  }
  const gate = detectSecurityGate({
    url: page.url,
    title: page.title,
    bodySnippet: page.bodySnippet,
    cards: page.hasRows ? [{ href: 'https://www.ebay.com/itm/000000000000' }] : [],
  });
  if (gate) return gate.replace(/^eBay\b/, 'Etsy');
  if (!page.hasRows && !page.hasContainer && !page.hasEmptyState && ETSY_SECURITY_TEXT_PATTERN.test(page.bodySnippet ?? '')) {
    return 'Etsy needs sign-in or human verification';
  }
  return null;
}

function withPageParam(baseUrl: string, pageNum: number): string {
  const url = new URL(baseUrl);
  url.searchParams.set('page', String(pageNum));
  return url.href;
}

function isDisconnectedError(message: string): boolean {
  return /not connected|no browser|disconnected|not paired/i.test(message);
}

async function readEtsyPage<T extends { url?: string; title?: string; bodySnippet?: string; hasEmptyState?: boolean; rows?: unknown[] }>(options: {
  bin: string;
  run: BrowseCommandRunner;
  tabId: number | string;
  expression: string;
  remaining: () => number;
  deadline: number;
  hydrateDelayMs: number;
  hasContainer: (page: T) => boolean;
  timeoutDetail: string;
  label: string;
}): Promise<{ page?: T; gate?: string; error?: string }> {
  let page: T | null = null;
  for (let attempt = 0; attempt < HYDRATE_POLL_ATTEMPTS; attempt += 1) {
    if (Date.now() >= options.deadline) return { error: options.timeoutDetail };
    const evalRes = await options.run(
      options.bin,
      ['eval', '--json', JSON.stringify({ tab: options.tabId, expression: options.expression })],
      options.remaining(),
    );
    if (evalRes.code !== 0) {
      return { error: `Could not read Etsy ${options.label} (${formatCommandFailure(evalRes)})` };
    }
    page = unwrapEvalValue<T>(evalRes.stdout);
    if (!page) return { error: `Unreadable response while reading Etsy ${options.label}` };

    const hasRows = Array.isArray(page.rows) && page.rows.length > 0;
    const gate = detectEtsySecurityGate({
      url: page.url,
      title: page.title,
      bodySnippet: page.bodySnippet,
      hasRows,
      hasContainer: options.hasContainer(page),
      hasEmptyState: Boolean(page.hasEmptyState),
    });
    if (gate) return { gate };

    if (hasRows || page.hasEmptyState) break;
    if (attempt + 1 < HYDRATE_POLL_ATTEMPTS && options.hydrateDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, options.hydrateDelayMs));
    }
  }
  if (!page) return { error: `Could not read Etsy ${options.label} page` };
  return { page };
}

function orderRowDedupKey(row: RawEtsyOrderRow): string {
  const orderId = optionalString(row.orderId);
  if (orderId) return `o:${orderId}`;
  const firstItem = Array.isArray(row.items) ? row.items[0] : undefined;
  const itemKey = optionalString(firstItem?.listingId) ?? optionalString(firstItem?.transactionId) ?? optionalString(firstItem?.title) ?? '';
  return `r:${itemKey}|${optionalString(row.dateText) ?? ''}|${optionalString(row.rowText)?.slice(0, 80) ?? ''}`;
}

function activeRowDedupKey(row: RawEtsyActiveRow): string {
  const identity = resolveEtsyListingIdentity(
    optionalString(row.href),
    optionalString(row.editHref),
    optionalString(row.listingId),
  );
  if (identity.platformItemId) return `id:${identity.platformItemId}`;
  return `t:${optionalString(row.title)?.replace(/\s+/g, ' ').trim().toLowerCase() ?? ''}`;
}

/**
 * Reads recent Etsy sales directly from Shop Manager (`https://www.etsy.com/your/orders/sold/all`)
 * via OpenCode Browse (read-only, zero LLM calls).
 * Returns `needs_human` (leaving the tab open) on login/CAPTCHA/security gates, or `error` on
 * unreadable DOM so `OpencodeBrowser` can fall back cleanly to the LLM browser agent.
 */
export async function checkEtsySalesViaBrowse(options: BrowseEtsyOptions = {}): Promise<SalesResult> {
  const bin = options.bin ?? findBrowseBin();
  if (!bin) return { status: 'error', items: [], detail: '`browse` CLI is not installed' };

  const run = options.run ?? runBrowseCommand;
  const now = options.now ?? (() => new Date());
  const hydrateDelayMs = options.hydrateDelayMs ?? (options.run ? 0 : HYDRATE_POLL_DELAY_MS);
  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_ETSY_TIMEOUT_MS);
  const remaining = () => Math.max(2000, Math.min(PER_CALL_TIMEOUT_MS, deadline - Date.now()));

  const tabGroup = makeBrowseTabGroup('etsy-sales');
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
          url: ETSY_ORDERS_URL,
          group: tabGroup,
          allowedOrigins: ETSY_ALLOWED_ORIGINS,
          timeout: browseTimeoutMs,
        }),
      ],
      procTimeoutMs,
    );
    if (navRes.code !== 0) {
      const err = formatCommandFailure(navRes);
      if (isDisconnectedError(err)) {
        disconnected = true;
        return { status: 'error', items: [], detail: `Chrome is not connected to OpenCode Browse (${err})` };
      }
      return { status: 'error', items: [], detail: `Etsy orders navigation failed (${err})` };
    }
    const navJson = parseJsonStdout(navRes.stdout);
    const extractedTab = navJson?.['tab'];
    if (typeof extractedTab !== 'number' && typeof extractedTab !== 'string') {
      return { status: 'error', items: [], detail: 'OpenCode Browse did not return a tab id' };
    }
    tabId = extractedTab;

    const currentNow = now();
    const healedSales = options.selectorStore?.load('etsy', 'sales');
    let usingHealed = Boolean(healedSales);
    let activeExpr = healedSales
      ? buildDeclarativeExtractExpression('etsy', 'sales', healedSales.selectors)
      : EXTRACT_ETSY_ORDERS_EXPRESSION;
    const allRows: RawEtsyOrderRow[] = [];
    const seenRowKeys = new Set<string>();
    const visitedUrls = new Set<string>();
    let currentUrl = ETSY_ORDERS_URL;

    for (let pageNum = 1; pageNum <= MAX_SALES_PAGES; pageNum += 1) {
      visitedUrls.add(currentUrl);
      let read = await readEtsyPage<RawEtsyOrdersPage>({
        bin,
        run,
        tabId,
        expression: activeExpr,
        remaining,
        deadline,
        hydrateDelayMs,
        hasContainer: (page) => Boolean(page.hasOrdersView),
        timeoutDetail: 'Etsy sale check timed out',
        label: 'orders',
      });
      if (read.gate) {
        keepTabOpen = true;
        return { status: 'needs_human', items: [], detail: read.gate };
      }
      if (read.error || !read.page) {
        return { status: 'error', items: [], detail: read.error ?? 'Could not read Etsy orders page' };
      }

      let page = read.page;
      let rows = Array.isArray(page.rows) ? page.rows : [];
      if (pageNum === 1 && rows.length === 0 && !page.hasEmptyState && usingHealed) {
        options.selectorStore?.remove('etsy', 'sales');
        options.log?.('selector-heal: rolled back stale etsy:sales override; trying built-in extractor');
        usingHealed = false;
        activeExpr = EXTRACT_ETSY_ORDERS_EXPRESSION;
        read = await readEtsyPage<RawEtsyOrdersPage>({
          bin,
          run,
          tabId,
          expression: activeExpr,
          remaining,
          deadline,
          hydrateDelayMs,
          hasContainer: (p) => Boolean(p.hasOrdersView),
          timeoutDetail: 'Etsy sale check timed out',
          label: 'orders',
        });
        if (read.gate) {
          keepTabOpen = true;
          return { status: 'needs_human', items: [], detail: read.gate };
        }
        if (read.error || !read.page) {
          return { status: 'error', items: [], detail: read.error ?? 'Could not read Etsy orders page' };
        }
        page = read.page;
        rows = Array.isArray(page.rows) ? page.rows : [];
      }
      if (pageNum === 1 && rows.length === 0 && !page.hasEmptyState) {
        return { status: 'error', items: [], detail: 'Could not locate orders list on Etsy Shop Manager' };
      }

      let addedOnPage = 0;
      for (const row of rows) {
        const key = orderRowDedupKey(row);
        if (seenRowKeys.has(key)) continue;
        seenRowKeys.add(key);
        allRows.push(row);
        addedOnPage += 1;
      }

      const normalizedSoFar = normalizeEtsyOrderRows(allRows, currentNow);
      if (normalizedSoFar.length >= MAX_SOLD_ITEMS) break;
      if (pageNum > 1 && addedOnPage === 0) break;

      if (rows.length > 0) {
        const parsedDates = rows.map(
          (row) => parseEtsyDate(optionalString(row.dateText), currentNow) ?? parseEtsyDate(optionalString(row.rowText), currentNow),
        );
        if (parsedDates.every((d) => d !== undefined && !isWithinLookback(d, currentNow))) break;
      }

      const explicitNext = optionalString(page.nextHref);
      const validNext = explicitNext ? platformUrl('etsy', explicitNext) : undefined;
      const totalPages =
        typeof page.totalCount === 'number' &&
        Number.isFinite(page.totalCount) &&
        typeof page.pageLimit === 'number' &&
        Number.isFinite(page.pageLimit) &&
        page.pageLimit > 0
          ? Math.ceil(page.totalCount / page.pageLimit)
          : undefined;
      const moreByCount = totalPages !== undefined ? pageNum < totalPages : false;
      if (!validNext && !page.hasNextPage && !moreByCount) break;
      if (pageNum >= MAX_SALES_PAGES) break;

      const nextUrl = validNext ?? withPageParam(ETSY_ORDERS_URL, pageNum + 1);
      if (nextUrl === currentUrl || nextUrl === page.url || visitedUrls.has(nextUrl)) break;

      const nextTimeouts = computeBrowseNavTimeouts(deadline - Date.now());
      const nextNav = await run(
        bin,
        ['navigate', '--json', JSON.stringify({ tab: tabId, url: nextUrl, timeout: nextTimeouts.browseTimeoutMs })],
        nextTimeouts.procTimeoutMs,
      );
      if (nextNav.code !== 0) {
        return { status: 'error', items: [], detail: `Etsy orders page ${pageNum + 1} failed (${formatCommandFailure(nextNav)})` };
      }
      currentUrl = nextUrl;
    }

    return { status: 'ok', items: normalizeEtsyOrderRows(allRows, currentNow) };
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
 * Reads active Etsy listings directly from Shop Manager (`?view=table&state=active`)
 * via OpenCode Browse (read-only, zero LLM calls), paginating until the last page.
 */
export async function listEtsyActiveListingsViaBrowse(options: BrowseEtsyOptions = {}): Promise<ActiveListingsResult> {
  const bin = options.bin ?? findBrowseBin();
  if (!bin) return { status: 'error', items: [], detail: '`browse` CLI is not installed' };

  const run = options.run ?? runBrowseCommand;
  const hydrateDelayMs = options.hydrateDelayMs ?? (options.run ? 0 : HYDRATE_POLL_DELAY_MS);
  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_ETSY_TIMEOUT_MS);
  const remaining = () => Math.max(2000, Math.min(PER_CALL_TIMEOUT_MS, deadline - Date.now()));

  const tabGroup = makeBrowseTabGroup('etsy-active');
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
          url: ETSY_ACTIVE_LISTINGS_URL,
          group: tabGroup,
          allowedOrigins: ETSY_ALLOWED_ORIGINS,
          timeout: browseTimeoutMs,
        }),
      ],
      procTimeoutMs,
    );
    if (navRes.code !== 0) {
      const err = formatCommandFailure(navRes);
      if (isDisconnectedError(err)) {
        disconnected = true;
        return { status: 'error', items: [], detail: `Chrome is not connected to OpenCode Browse (${err})` };
      }
      return { status: 'error', items: [], detail: `Etsy active listings navigation failed (${err})` };
    }
    const navJson = parseJsonStdout(navRes.stdout);
    const extractedTab = navJson?.['tab'];
    if (typeof extractedTab !== 'number' && typeof extractedTab !== 'string') {
      return { status: 'error', items: [], detail: 'OpenCode Browse did not return a tab id' };
    }
    tabId = extractedTab;

    const healedActive = options.selectorStore?.load('etsy', 'active');
    let usingHealed = Boolean(healedActive);
    let activeExpr = healedActive
      ? buildDeclarativeExtractExpression('etsy', 'active', healedActive.selectors)
      : EXTRACT_ETSY_ACTIVE_EXPRESSION;
    const allRows: RawEtsyActiveRow[] = [];
    const seenKeys = new Set<string>();
    const visitedUrls = new Set<string>();
    let currentUrl = ETSY_ACTIVE_LISTINGS_URL;

    for (let pageNum = 1; pageNum <= MAX_ACTIVE_PAGES; pageNum += 1) {
      visitedUrls.add(currentUrl);
      let read = await readEtsyPage<RawEtsyActivePage>({
        bin,
        run,
        tabId,
        expression: activeExpr,
        remaining,
        deadline,
        hydrateDelayMs,
        hasContainer: (page) => Boolean(page.hasListingsContainer),
        timeoutDetail: 'Etsy active listings check timed out',
        label: 'active listings',
      });
      if (read.gate) {
        keepTabOpen = true;
        return { status: 'needs_human', items: [], detail: read.gate };
      }
      if (read.error || !read.page) {
        return { status: 'error', items: [], detail: read.error ?? 'Could not read Etsy active listings page' };
      }

      let page = read.page;
      if (page.activeStateSelected === false) {
        return { status: 'error', items: [], detail: 'Etsy listings page was not filtered to Active listings' };
      }

      let rows = Array.isArray(page.rows) ? page.rows : [];
      if (pageNum === 1 && rows.length === 0 && !page.hasEmptyState && usingHealed) {
        options.selectorStore?.remove('etsy', 'active');
        options.log?.('selector-heal: rolled back stale etsy:active override; trying built-in extractor');
        usingHealed = false;
        activeExpr = EXTRACT_ETSY_ACTIVE_EXPRESSION;
        read = await readEtsyPage<RawEtsyActivePage>({
          bin,
          run,
          tabId,
          expression: activeExpr,
          remaining,
          deadline,
          hydrateDelayMs,
          hasContainer: (p) => Boolean(p.hasListingsContainer),
          timeoutDetail: 'Etsy active listings check timed out',
          label: 'active listings',
        });
        if (read.gate) {
          keepTabOpen = true;
          return { status: 'needs_human', items: [], detail: read.gate };
        }
        if (read.error || !read.page) {
          return { status: 'error', items: [], detail: read.error ?? 'Could not read Etsy active listings page' };
        }
        page = read.page;
        if (page.activeStateSelected === false) {
          return { status: 'error', items: [], detail: 'Etsy listings page was not filtered to Active listings' };
        }
        rows = Array.isArray(page.rows) ? page.rows : [];
      }
      if (pageNum === 1 && rows.length === 0 && !page.hasEmptyState) {
        return { status: 'error', items: [], detail: 'Could not locate active listings on Etsy Shop Manager' };
      }

      let addedOnPage = 0;
      for (const row of rows) {
        const key = activeRowDedupKey(row);
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        allRows.push(row);
        addedOnPage += 1;
      }

      if (pageNum > 1 && addedOnPage === 0) break;

      const explicitNext = optionalString(page.nextHref);
      const validNext = explicitNext ? platformUrl('etsy', explicitNext) : undefined;
      const nextUrl = validNext ?? (page.hasNextPage ? withPageParam(ETSY_ACTIVE_LISTINGS_URL, pageNum + 1) : undefined);
      if (!nextUrl || nextUrl === currentUrl || nextUrl === page.url || visitedUrls.has(nextUrl)) break;
      if (pageNum >= MAX_ACTIVE_PAGES) break;

      const nextTimeouts = computeBrowseNavTimeouts(deadline - Date.now());
      const nextNav = await run(
        bin,
        ['navigate', '--json', JSON.stringify({ tab: tabId, url: nextUrl, timeout: nextTimeouts.browseTimeoutMs })],
        nextTimeouts.procTimeoutMs,
      );
      if (nextNav.code !== 0) {
        return { status: 'error', items: [], detail: `Etsy active listings page ${pageNum + 1} failed (${formatCommandFailure(nextNav)})` };
      }
      currentUrl = nextUrl;
    }

    return { status: 'ok', items: normalizeEtsyActiveRows(allRows) };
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
