import type { DirectDelistOutcome } from './browser.ts';
import type { EbayEnvironment } from './config.ts';
import { optionalString } from './json.ts';
import type { ActiveListingItem, ActiveListingsResult, Listing, Logger, SalesResult, SoldItem } from './types.ts';
import { itemIdFromUrl, normalizeItemId, platformUrl } from './urls.ts';

export const EBAY_TRADING_COMPATIBILITY_LEVEL = '1355';
export const EBAY_OAUTH_SCOPES = [
  'https://api.ebay.com/oauth/api_scope',
  'https://api.ebay.com/oauth/api_scope/sell.fulfillment.readonly',
  'https://api.ebay.com/oauth/api_scope/sell.inventory',
] as const;

const LOOKBACK_DAYS = 31;
const TOKEN_REFRESH_BUFFER_MS = 120_000;
const TOKEN_REFRESH_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 500;
const DEFAULT_TIMEOUT_MS = 30_000;
const ORDER_PAGE_LIMIT = 200;
const MAX_ORDER_PAGES = 10;
const MAX_SOLD_ITEMS = 200;
const ACTIVE_PAGE_LIMIT = 200;
const MAX_ACTIVE_PAGES = 10;

const BASE_URLS: Record<EbayEnvironment, string> = {
  production: 'https://api.ebay.com',
  sandbox: 'https://api.sandbox.ebay.com',
};

const EXCLUDED_CANCEL_STATES = /^(?:CANCELED|CANCELLED|COMPLETED|IN_PROGRESS|APPROVED)$/i;
const EXCLUDED_PAYMENT_STATUSES = /^(?:PENDING|FAILED|FULLY_REFUNDED)$/i;
const TRADING_AUTH_ERROR_CODES = new Set(['931', '932', '21916984', '17470']);
const TRADING_AUTH_ERROR_PATTERN = /iaf token|auth token.*expired|invalid.*token/i;
const TRADING_AUCTION_MISMATCH_CODES = new Set(['21916286', '21916328', '21916380']);
const TRADING_AUCTION_MISMATCH_PATTERN = /enditem|fixed[\s-]*price|auction/i;
const TRADING_ALREADY_ENDED_CODES = new Set(['1047', '17', '21916270']);
const TRADING_ALREADY_ENDED_PATTERN = /already\s+(?:ended|closed)|has\s+ended|no\s+longer\s+available|not\s+active/i;
const PLACEHOLDER_SKU = /^(?:-+|—|n\/a|none)$/i;

export class EbayApiError extends Error {
  readonly status?: number;
  readonly code?: string;
  readonly authFailed: boolean;

  constructor(message: string, options: { status?: number; code?: string; authFailed?: boolean } = {}) {
    super(message);
    this.name = 'EbayApiError';
    if (options.status !== undefined) this.status = options.status;
    if (options.code !== undefined) this.code = options.code;
    this.authFailed = Boolean(options.authFailed);
  }
}

export interface EbayApiClientOptions {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  devId?: string;
  environment?: EbayEnvironment;
  siteId?: number;
  timeoutMs?: number;
  retryDelayMs?: number;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  log?: Logger;
}

export interface TradingApiError {
  code?: string;
  shortMessage?: string;
  longMessage?: string;
  severity?: string;
}

export interface RawFulfillmentLineItem {
  title?: unknown;
  legacyItemId?: unknown;
}

export interface RawFulfillmentOrder {
  creationDate?: unknown;
  orderPaymentStatus?: unknown;
  cancelStatus?: {
    cancelState?: unknown;
  };
  lineItems?: unknown;
}

export function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export function unescapeXml(value: string): string {
  const withoutCdata = value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  return withoutCdata
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => safeCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => safeCodePoint(Number.parseInt(dec, 10)))
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

function safeCodePoint(code: number): string {
  return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
}

function extractXmlBlock(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i').exec(xml);
  return match?.[1];
}

function extractXmlText(xml: string, tag: string): string | undefined {
  const block = extractXmlBlock(xml, tag);
  if (block === undefined) return undefined;
  return unescapeXml(block).trim();
}

function extractXmlBlocks(xml: string, tag: string): string[] {
  const regex = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'gi');
  const blocks: string[] = [];
  for (const match of xml.matchAll(regex)) {
    if (match[1] !== undefined) blocks.push(match[1]);
  }
  return blocks;
}

export function parseTradingErrorsXml(xml: string): TradingApiError[] {
  const errors: TradingApiError[] = [];
  for (const block of extractXmlBlocks(xml, 'Errors')) {
    const code = extractXmlText(block, 'ErrorCode');
    const shortMessage = extractXmlText(block, 'ShortMessage');
    const longMessage = extractXmlText(block, 'LongMessage');
    const severity = extractXmlText(block, 'SeverityCode');
    errors.push({
      ...(code ? { code } : {}),
      ...(shortMessage ? { shortMessage } : {}),
      ...(longMessage ? { longMessage } : {}),
      ...(severity ? { severity } : {}),
    });
  }
  return errors;
}

function primaryTradingError(errors: readonly TradingApiError[]): TradingApiError | undefined {
  return errors.find((error) => error.severity?.toLowerCase() === 'error') ?? errors[0];
}

function formatTradingError(ack: string | undefined, errors: readonly TradingApiError[]): string {
  const primary = primaryTradingError(errors);
  if (!primary) return `Trading API returned Ack=${ack || 'unknown'}`;
  const msg = primary.longMessage || primary.shortMessage || `Ack=${ack || 'unknown'}`;
  return primary.code ? `${msg} (code ${primary.code})` : msg;
}

function isTradingAuthError(errors: readonly TradingApiError[]): boolean {
  return errors.some(
    (error) =>
      (error.code !== undefined && TRADING_AUTH_ERROR_CODES.has(error.code)) ||
      TRADING_AUTH_ERROR_PATTERN.test(`${error.shortMessage ?? ''} ${error.longMessage ?? ''}`),
  );
}

function isAuctionMismatchError(errors: readonly TradingApiError[]): boolean {
  return errors.some(
    (error) =>
      (error.code !== undefined && TRADING_AUCTION_MISMATCH_CODES.has(error.code)) ||
      TRADING_AUCTION_MISMATCH_PATTERN.test(`${error.shortMessage ?? ''} ${error.longMessage ?? ''}`),
  );
}

function isAlreadyEndedError(errors: readonly TradingApiError[]): boolean {
  return errors.some(
    (error) =>
      (error.code !== undefined && TRADING_ALREADY_ENDED_CODES.has(error.code)) ||
      TRADING_ALREADY_ENDED_PATTERN.test(`${error.shortMessage ?? ''} ${error.longMessage ?? ''}`),
  );
}

function parsePositiveNumber(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const value = Number(raw.replace(/,/g, '').trim());
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

function parseNonNegativeInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const value = Number(raw.trim());
  return Number.isInteger(value) && value >= 0 ? value : undefined;
}

export function parseTradingActiveListingsXml(xml: string): {
  ack?: string;
  errors: TradingApiError[];
  items: ActiveListingItem[];
  totalPages: number;
} {
  const ack = extractXmlText(xml, 'Ack');
  const errors = parseTradingErrorsXml(xml);
  const activeList = extractXmlBlock(xml, 'ActiveList');
  if (!activeList) {
    return { ...(ack ? { ack } : {}), errors, items: [], totalPages: 1 };
  }

  const pagination = extractXmlBlock(activeList, 'PaginationResult');
  const parsedPages = parseNonNegativeInt(pagination ? extractXmlText(pagination, 'TotalNumberOfPages') : undefined);
  const totalPages = parsedPages && parsedPages > 0 ? parsedPages : 1;

  const itemArray = extractXmlBlock(activeList, 'ItemArray');
  if (!itemArray) {
    return { ...(ack ? { ack } : {}), errors, items: [], totalPages };
  }

  const items: ActiveListingItem[] = [];
  const seen = new Set<string>();
  for (const itemXml of extractXmlBlocks(itemArray, 'Item')) {
    // Strip nested Variations so per-variation SKU/Quantity/StartPrice never shadow item-level fields.
    const stripped = itemXml.replace(/<Variations(?:\s[^>]*)?>[\s\S]*?<\/Variations>/gi, '');
    const title = extractXmlText(stripped, 'Title')?.replace(/\s+/g, ' ').trim();
    if (!title) continue;

    const platformItemId = normalizeItemId('ebay', extractXmlText(stripped, 'ItemID'));
    const listingDetails = extractXmlBlock(stripped, 'ListingDetails');
    const viewItemUrl = listingDetails ? extractXmlText(listingDetails, 'ViewItemURL') : undefined;
    const url = platformItemId ? `https://www.ebay.com/itm/${platformItemId}` : platformUrl('ebay', viewItemUrl);

    const sellingStatus = extractXmlBlock(stripped, 'SellingStatus');
    const price =
      parsePositiveNumber(sellingStatus ? extractXmlText(sellingStatus, 'CurrentPrice') : undefined) ??
      parsePositiveNumber(extractXmlText(stripped, 'BuyItNowPrice')) ??
      parsePositiveNumber(extractXmlText(stripped, 'StartPrice'));

    const quantity =
      parseNonNegativeInt(extractXmlText(stripped, 'QuantityAvailable')) ??
      parseNonNegativeInt(extractXmlText(stripped, 'Quantity'));

    const rawSku = extractXmlText(stripped, 'SKU')?.trim();
    const sku = rawSku && !PLACEHOLDER_SKU.test(rawSku) ? rawSku : undefined;

    const key = platformItemId ? `id:${platformItemId}` : `t:${title.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);

    items.push({
      title,
      ...(url ? { url } : {}),
      ...(platformItemId ? { platformItemId } : {}),
      ...(sku ? { sku } : {}),
      ...(price !== undefined ? { price } : {}),
      ...(quantity !== undefined ? { quantity } : {}),
    });
  }

  return { ...(ack ? { ack } : {}), errors, items, totalPages };
}

export function normalizeFulfillmentOrders(rawOrders: readonly RawFulfillmentOrder[], maxItems = MAX_SOLD_ITEMS): SoldItem[] {
  const sorted = [...rawOrders].sort((a, b) => {
    const aMs = Date.parse(optionalString(a.creationDate) ?? '');
    const bMs = Date.parse(optionalString(b.creationDate) ?? '');
    const aVal = Number.isFinite(aMs) ? aMs : 0;
    const bVal = Number.isFinite(bMs) ? bMs : 0;
    return bVal - aVal;
  });

  const items: SoldItem[] = [];
  const seen = new Set<string>();
  for (const order of sorted) {
    const cancelState = optionalString(order.cancelStatus?.cancelState);
    if (cancelState && EXCLUDED_CANCEL_STATES.test(cancelState)) continue;

    const paymentStatus = optionalString(order.orderPaymentStatus);
    if (paymentStatus && EXCLUDED_PAYMENT_STATUSES.test(paymentStatus)) continue;

    const rawDate = optionalString(order.creationDate);
    const dateMatch = rawDate ? /^(\d{4}-\d{2}-\d{2})(?:T|$)/.exec(rawDate) : null;
    const soldAt = dateMatch && Number.isFinite(Date.parse(rawDate!)) ? dateMatch[1] : undefined;

    if (!Array.isArray(order.lineItems)) continue;
    for (const rawLine of order.lineItems) {
      if (rawLine === null || typeof rawLine !== 'object') continue;
      const line = rawLine as RawFulfillmentLineItem;
      const title = optionalString(line.title)?.replace(/\s+/g, ' ').trim();
      if (!title) continue;

      const platformItemId = normalizeItemId('ebay', optionalString(line.legacyItemId));
      const url = platformItemId ? `https://www.ebay.com/itm/${platformItemId}` : undefined;
      const dedupKey = platformItemId ? `id:${platformItemId}` : `t:${title.toLowerCase()}|${soldAt ?? ''}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      items.push({
        title,
        ...(url ? { url } : {}),
        ...(platformItemId ? { platformItemId } : {}),
        ...(soldAt ? { soldAt } : {}),
      });
      if (items.length >= maxItems) return items;
    }
  }
  return items;
}

export class EbayApiClient {
  readonly #clientId: string;
  readonly #clientSecret: string;
  readonly #refreshToken: string;
  readonly #devId?: string;
  readonly #baseUrl: string;
  readonly #siteId: number;
  readonly #timeoutMs: number;
  readonly #retryDelayMs: number;
  readonly #fetch: typeof globalThis.fetch;
  readonly #now: () => number;
  readonly #log: Logger;

  #cachedToken?: { token: string; expiresAtMs: number; expiresInSeconds: number };
  #refreshPromise?: Promise<{ token: string; expiresInSeconds: number }>;

  constructor(options: EbayApiClientOptions) {
    this.#clientId = options.clientId;
    this.#clientSecret = options.clientSecret;
    this.#refreshToken = options.refreshToken;
    this.#devId = options.devId;
    this.#baseUrl = BASE_URLS[options.environment ?? 'production'];
    this.#siteId = options.siteId ?? 0;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? (() => {});
  }

  async getAccessToken(forceRefresh = false): Promise<string> {
    if (!forceRefresh && this.#cachedToken && this.#now() < this.#cachedToken.expiresAtMs - TOKEN_REFRESH_BUFFER_MS) {
      return this.#cachedToken.token;
    }
    const result = await this.#refreshAccessToken();
    return result.token;
  }

  async verifyCredentials(): Promise<{ expiresInSeconds: number }> {
    const result = await this.#refreshAccessToken();
    return { expiresInSeconds: result.expiresInSeconds };
  }

  async #refreshAccessToken(): Promise<{ token: string; expiresInSeconds: number }> {
    if (this.#refreshPromise) return this.#refreshPromise;
    const promise = (async () => {
      const auth = Buffer.from(`${this.#clientId}:${this.#clientSecret}`).toString('base64');
      // Omit `scope` so eBay defaults to the scopes originally granted to the refresh token.
      const body = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: this.#refreshToken,
      }).toString();

      let lastError: EbayApiError | undefined;
      for (let attempt = 0; attempt < TOKEN_REFRESH_MAX_ATTEMPTS; attempt += 1) {
        let response: Response;
        try {
          response = await this.#fetch(`${this.#baseUrl}/identity/v1/oauth2/token`, {
            method: 'POST',
            headers: {
              Authorization: `Basic ${auth}`,
              'Content-Type': 'application/x-www-form-urlencoded',
              Accept: 'application/json',
            },
            body,
            signal: AbortSignal.timeout(this.#timeoutMs),
          });
        } catch (error) {
          lastError = new EbayApiError(`OAuth token request failed: ${errorMessage(error)}`);
          if (attempt + 1 < TOKEN_REFRESH_MAX_ATTEMPTS) {
            this.#log(`ebay api: OAuth refresh transient failure (${errorMessage(error)}); retrying (attempt ${attempt + 2}/${TOKEN_REFRESH_MAX_ATTEMPTS})`);
            if (this.#retryDelayMs > 0) await delay(this.#retryDelayMs * (attempt + 1));
            continue;
          }
          throw lastError;
        }

        const rawText = await response.text();
        let json: Record<string, unknown> = {};
        try {
          const parsed: unknown = JSON.parse(rawText);
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            json = parsed as Record<string, unknown>;
          }
        } catch {
          // Non-JSON response handled below.
        }

        const token = optionalString(json['access_token']);
        if (!response.ok || !token) {
          const errCode = optionalString(json['error']);
          const errDesc = optionalString(json['error_description']);
          const authFailed =
            response.status === 401 ||
            errCode === 'invalid_grant' ||
            errCode === 'invalid_client' ||
            errCode === 'unauthorized_client';
          const reason = errDesc || errCode || `HTTP ${response.status}`;
          lastError = new EbayApiError(`OAuth refresh failed (${reason})`, {
            status: response.status,
            ...(errCode ? { code: errCode } : {}),
            authFailed,
          });
          const transient =
            !authFailed &&
            (response.status >= 500 || errCode === 'server_error' || errCode === 'temporarily_unavailable');
          if (transient && attempt + 1 < TOKEN_REFRESH_MAX_ATTEMPTS) {
            this.#log(`ebay api: OAuth refresh transient failure (${reason}); retrying (attempt ${attempt + 2}/${TOKEN_REFRESH_MAX_ATTEMPTS})`);
            if (this.#retryDelayMs > 0) await delay(this.#retryDelayMs * (attempt + 1));
            continue;
          }
          throw lastError;
        }

        const rawExpires = Number(json['expires_in']);
        const expiresInSeconds = Number.isFinite(rawExpires) && rawExpires > 0 ? rawExpires : 7200;
        this.#cachedToken = {
          token,
          expiresAtMs: this.#now() + expiresInSeconds * 1000,
          expiresInSeconds,
        };
        return { token, expiresInSeconds };
      }

      throw lastError ?? new EbayApiError('OAuth token request failed');
    })();

    this.#refreshPromise = promise;
    try {
      return await promise;
    } finally {
      if (this.#refreshPromise === promise) this.#refreshPromise = undefined;
    }
  }

  async #fetchFulfillmentPage(url: string, retried = false): Promise<{ orders: RawFulfillmentOrder[]; total?: number; next?: string }> {
    const token = await this.getAccessToken(false);
    const response = await this.#fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(this.#timeoutMs),
    });

    if (response.status === 401 && !retried) {
      this.#cachedToken = undefined;
      await this.getAccessToken(true);
      return this.#fetchFulfillmentPage(url, true);
    }

    const rawText = await response.text();
    let json: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(rawText);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        json = parsed as Record<string, unknown>;
      }
    } catch {
      throw new EbayApiError(`Fulfillment API returned unreadable JSON (HTTP ${response.status})`, {
        status: response.status,
      });
    }

    if (!response.ok) {
      const firstError = Array.isArray(json['errors']) ? (json['errors'][0] as Record<string, unknown> | undefined) : undefined;
      const errMsg = optionalString(firstError?.['message']) || optionalString(firstError?.['longMessage']) || `HTTP ${response.status}`;
      const errCode = firstError?.['errorId'] !== undefined ? String(firstError['errorId']) : undefined;
      throw new EbayApiError(`Fulfillment API failed: ${errMsg}`, {
        status: response.status,
        ...(errCode ? { code: errCode } : {}),
        authFailed: response.status === 401,
      });
    }

    const orders = Array.isArray(json['orders']) ? (json['orders'] as RawFulfillmentOrder[]) : [];
    const total = typeof json['total'] === 'number' && Number.isFinite(json['total']) ? json['total'] : undefined;
    const next = optionalString(json['next']);
    return {
      orders,
      ...(total !== undefined ? { total } : {}),
      ...(next ? { next } : {}),
    };
  }

  async checkSales(): Promise<SalesResult> {
    try {
      const nowMs = this.#now();
      const sinceIso = new Date(nowMs - LOOKBACK_DAYS * 86_400_000).toISOString();
      const filter = `creationdate:[${sinceIso}..]`;

      const allOrders: RawFulfillmentOrder[] = [];
      let offset = 0;
      let nextUrl: string | undefined;

      for (let page = 0; page < MAX_ORDER_PAGES; page += 1) {
        const url =
          nextUrl ??
          `${this.#baseUrl}/sell/fulfillment/v1/order?limit=${ORDER_PAGE_LIMIT}&offset=${offset}&filter=${encodeURIComponent(filter)}`;
        const result = await this.#fetchFulfillmentPage(url);
        allOrders.push(...result.orders);
        offset += result.orders.length;

        if (result.orders.length === 0) break;
        if (result.next && result.next.startsWith(this.#baseUrl)) {
          nextUrl = result.next;
          continue;
        }
        nextUrl = undefined;
        if (result.total !== undefined && offset >= result.total) break;
        if (result.total === undefined && result.orders.length < ORDER_PAGE_LIMIT) break;
      }

      return { status: 'ok', items: normalizeFulfillmentOrders(allOrders, MAX_SOLD_ITEMS) };
    } catch (error) {
      return this.#mapReadError(error, 'eBay Fulfillment API check failed');
    }
  }

  async #callTrading(
    callName: string,
    xmlBody: string,
    retried = false,
  ): Promise<{ xml: string; ack?: string; errors: TradingApiError[] }> {
    const token = await this.getAccessToken(false);
    const headers: Record<string, string> = {
      'Content-Type': 'text/xml; charset=utf-8',
      'X-EBAY-API-COMPATIBILITY-LEVEL': EBAY_TRADING_COMPATIBILITY_LEVEL,
      'X-EBAY-API-SITEID': String(this.#siteId),
      'X-EBAY-API-CALL-NAME': callName,
      'X-EBAY-API-IAF-TOKEN': token,
      ...(this.#devId ? { 'X-EBAY-API-DEV-NAME': this.#devId } : {}),
    };

    const response = await this.#fetch(`${this.#baseUrl}/ws/api.dll`, {
      method: 'POST',
      headers,
      body: xmlBody,
      signal: AbortSignal.timeout(this.#timeoutMs),
    });

    if (response.status === 401 && !retried) {
      this.#cachedToken = undefined;
      await this.getAccessToken(true);
      return this.#callTrading(callName, xmlBody, true);
    }

    const xml = await response.text();
    if (!response.ok) {
      throw new EbayApiError(`Trading API ${callName} failed (HTTP ${response.status})`, {
        status: response.status,
        authFailed: response.status === 401,
      });
    }

    const ack = extractXmlText(xml, 'Ack');
    const errors = parseTradingErrorsXml(xml);
    const isFailure = ack !== 'Success' && ack !== 'Warning';
    if (isFailure && isTradingAuthError(errors)) {
      if (!retried) {
        this.#cachedToken = undefined;
        await this.getAccessToken(true);
        return this.#callTrading(callName, xmlBody, true);
      }
      throw new EbayApiError(formatTradingError(ack, errors), {
        code: primaryTradingError(errors)?.code,
        authFailed: true,
      });
    }

    return { xml, ...(ack ? { ack } : {}), errors };
  }

  async listActiveListings(): Promise<ActiveListingsResult> {
    try {
      const collected: ActiveListingItem[] = [];
      const seen = new Set<string>();
      let totalPages = 1;

      for (let page = 1; page <= Math.min(totalPages, MAX_ACTIVE_PAGES); page += 1) {
        const xmlBody = [
          '<?xml version="1.0" encoding="utf-8"?>',
          '<GetMyeBaySellingRequest xmlns="urn:ebay:apis:eBLBaseComponents">',
          '  <ActiveList>',
          '    <Include>true</Include>',
          '    <Sort>TimeLeft</Sort>',
          '    <Pagination>',
          `      <EntriesPerPage>${ACTIVE_PAGE_LIMIT}</EntriesPerPage>`,
          `      <PageNumber>${page}</PageNumber>`,
          '    </Pagination>',
          '  </ActiveList>',
          '  <ScheduledList><Include>false</Include></ScheduledList>',
          '  <SoldList><Include>false</Include></SoldList>',
          '  <UnsoldList><Include>false</Include></UnsoldList>',
          '  <OutputSelector>ActiveList.PaginationResult</OutputSelector>',
          '  <OutputSelector>ActiveList.ItemArray.Item.ItemID</OutputSelector>',
          '  <OutputSelector>ActiveList.ItemArray.Item.Title</OutputSelector>',
          '  <OutputSelector>ActiveList.ItemArray.Item.SKU</OutputSelector>',
          '  <OutputSelector>ActiveList.ItemArray.Item.Quantity</OutputSelector>',
          '  <OutputSelector>ActiveList.ItemArray.Item.QuantityAvailable</OutputSelector>',
          '  <OutputSelector>ActiveList.ItemArray.Item.SellingStatus.CurrentPrice</OutputSelector>',
          '  <OutputSelector>ActiveList.ItemArray.Item.BuyItNowPrice</OutputSelector>',
          '  <OutputSelector>ActiveList.ItemArray.Item.ListingDetails.ViewItemURL</OutputSelector>',
          '</GetMyeBaySellingRequest>',
        ].join('\n');

        const res = await this.#callTrading('GetMyeBaySelling', xmlBody);
        if (res.ack !== 'Success' && res.ack !== 'Warning') {
          return {
            status: 'error',
            items: [],
            detail: formatTradingError(res.ack, res.errors),
          };
        }

        const parsed = parseTradingActiveListingsXml(res.xml);
        totalPages = Math.max(totalPages, parsed.totalPages);
        for (const item of parsed.items) {
          const key = item.platformItemId ? `id:${item.platformItemId}` : `t:${item.title.toLowerCase()}`;
          if (seen.has(key)) continue;
          seen.add(key);
          collected.push(item);
        }
      }

      return { status: 'ok', items: collected };
    } catch (error) {
      return this.#mapReadError(error, 'eBay Trading API active listings check failed');
    }
  }

  async delist(listing: Listing): Promise<DirectDelistOutcome> {
    const state = listing.platforms.ebay;
    if (state?.status === 'draft') {
      return {
        outcome: 'fallback',
        reason: 'eBay listing is a Seller Hub draft (Trading API cannot delete drafts)',
      };
    }

    const itemId = itemIdFromUrl('ebay', state?.url) ?? normalizeItemId('ebay', state?.platformItemId);
    if (!itemId) {
      return { outcome: 'fallback', reason: 'no eBay item ID recorded on listing' };
    }

    try {
      let res = await this.#callTrading('EndFixedPriceItem', endItemRequestXml('EndFixedPriceItemRequest', itemId));
      if (res.ack !== 'Success' && res.ack !== 'Warning' && isAuctionMismatchError(res.errors)) {
        this.#log(`ebay api: EndFixedPriceItem rejected ${itemId}, retrying with EndItem`);
        res = await this.#callTrading('EndItem', endItemRequestXml('EndItemRequest', itemId));
      }

      if (res.ack === 'Success' || res.ack === 'Warning') {
        return { outcome: 'done', result: { status: 'delisted', detail: `Ended eBay item ${itemId} via API` } };
      }

      if (isAlreadyEndedError(res.errors)) {
        const status = await this.#checkEndedItemSoldStatus(itemId);
        return { outcome: 'done', result: status };
      }

      return {
        outcome: 'done',
        result: { status: 'error', detail: formatTradingError(res.ack, res.errors) },
      };
    } catch (error) {
      if (error instanceof EbayApiError && error.authFailed) {
        return {
          outcome: 'done',
          result: {
            status: 'needs_human',
            detail: `eBay API OAuth token expired or invalid — re-authorize EBAY_REFRESH_TOKEN (${error.message})`,
          },
        };
      }
      return {
        outcome: 'done',
        result: { status: 'error', detail: errorMessage(error) },
      };
    }
  }

  async #checkEndedItemSoldStatus(itemId: string): Promise<{ status: 'sold' | 'already_gone'; detail: string }> {
    const getItemXml = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<GetItemRequest xmlns="urn:ebay:apis:eBLBaseComponents">',
      `  <ItemID>${escapeXml(itemId)}</ItemID>`,
      '  <OutputSelector>Item.SellingStatus.ListingStatus</OutputSelector>',
      '  <OutputSelector>Item.SellingStatus.QuantitySold</OutputSelector>',
      '  <OutputSelector>Item.Quantity</OutputSelector>',
      '</GetItemRequest>',
    ].join('\n');

    try {
      const res = await this.#callTrading('GetItem', getItemXml);
      if (res.ack === 'Success' || res.ack === 'Warning') {
        const itemXml = extractXmlBlock(res.xml, 'Item') ?? '';
        const sellingStatus = extractXmlBlock(itemXml, 'SellingStatus') ?? '';
        const listingStatus = extractXmlText(sellingStatus, 'ListingStatus');
        const qtySold = parseNonNegativeInt(extractXmlText(sellingStatus, 'QuantitySold')) ?? 0;
        if (qtySold > 0 && listingStatus !== 'Active') {
          return { status: 'sold', detail: `eBay item ${itemId} already sold (${qtySold} sold)` };
        }
      }
    } catch (error) {
      this.#log(`ebay api: GetItem status check for ${itemId} failed (${errorMessage(error)})`);
    }
    return { status: 'already_gone', detail: `eBay item ${itemId} was already ended` };
  }

  #mapReadError(error: unknown, fallbackLabel: string): { status: 'needs_human' | 'error'; items: []; detail: string } {
    if (error instanceof EbayApiError && error.authFailed) {
      return {
        status: 'needs_human',
        items: [],
        detail: `eBay API OAuth token expired or invalid — re-authorize EBAY_REFRESH_TOKEN (${error.message})`,
      };
    }
    return {
      status: 'error',
      items: [],
      detail: `${fallbackLabel}: ${errorMessage(error)}`,
    };
  }
}

function endItemRequestXml(rootTag: 'EndFixedPriceItemRequest' | 'EndItemRequest', itemId: string): string {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    `<${rootTag} xmlns="urn:ebay:apis:eBLBaseComponents">`,
    `  <ItemID>${escapeXml(itemId)}</ItemID>`,
    '  <EndingReason>NotAvailable</EndingReason>',
    `</${rootTag}>`,
  ].join('\n');
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
