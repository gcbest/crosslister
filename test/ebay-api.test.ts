import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  EbayApiClient,
  EBAY_TRADING_COMPATIBILITY_LEVEL,
  escapeXml,
  normalizeFulfillmentOrders,
  parseTradingActiveListingsXml,
  unescapeXml,
} from '../src/ebay-api.ts';
import type { RawFulfillmentOrder } from '../src/ebay-api.ts';
import { makeListing, platform } from './helpers.ts';

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

function makeMockFetch(
  handler: (req: CapturedRequest, index: number) => Response | Promise<Response>,
): { fetch: typeof globalThis.fetch; calls: CapturedRequest[] } {
  const calls: CapturedRequest[] = [];
  const fetchFn: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = init?.method ?? 'GET';
    const headers: Record<string, string> = {};
    if (init?.headers) {
      const h = new Headers(init.headers);
      h.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
    }
    const body = typeof init?.body === 'string' ? init.body : '';
    const captured: CapturedRequest = { url, method, headers, body };
    calls.push(captured);
    return handler(captured, calls.length - 1);
  };
  return { fetch: fetchFn, calls };
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function xmlResponse(xml: string, status = 200): Response {
  return new Response(xml, {
    status,
    headers: { 'content-type': 'text/xml' },
  });
}

const BASE_CREDS = {
  clientId: 'app-client-id',
  clientSecret: 'super-secret-cert',
  refreshToken: 'v^1.1#refresh-secret-token',
};

test('OAuth token refresh encodes Basic auth, omits scope, caches, refreshes before expiry, and dedupes concurrent calls', async () => {
  let nowMs = Date.parse('2026-12-28T07:00:00Z');
  let tokenCounter = 0;
  const { fetch, calls } = makeMockFetch(async (req) => {
    assert.equal(req.url, 'https://api.ebay.com/identity/v1/oauth2/token');
    tokenCounter += 1;
    // Delay slightly so concurrent callers coalesce onto one request.
    await new Promise((resolve) => setTimeout(resolve, 15));
    return jsonResponse({ access_token: `access-token-${tokenCounter}`, expires_in: 7200 });
  });

  const client = new EbayApiClient({ ...BASE_CREDS, fetch, now: () => nowMs });
  const [t1, t2] = await Promise.all([client.getAccessToken(), client.getAccessToken()]);
  assert.equal(t1, 'access-token-1');
  assert.equal(t2, 'access-token-1');
  assert.equal(calls.length, 1);

  const expectedBasic = Buffer.from(`${BASE_CREDS.clientId}:${BASE_CREDS.clientSecret}`).toString('base64');
  assert.equal(calls[0]!.headers['authorization'], `Basic ${expectedBasic}`);
  assert.equal(calls[0]!.headers['content-type'], 'application/x-www-form-urlencoded');
  const params = new URLSearchParams(calls[0]!.body);
  assert.equal(params.get('grant_type'), 'refresh_token');
  assert.equal(params.get('refresh_token'), BASE_CREDS.refreshToken);
  assert.equal(params.has('scope'), false);

  // Reuses cached token while >120s remain
  nowMs += 7000 * 1000; // 200s remaining
  assert.equal(await client.getAccessToken(), 'access-token-1');
  assert.equal(calls.length, 1);

  // Refreshes automatically inside 120s buffer
  nowMs += 90 * 1000; // 110s remaining
  assert.equal(await client.getAccessToken(), 'access-token-2');
  assert.equal(calls.length, 2);

  // verifyCredentials returns expiresInSeconds
  const verified = await client.verifyCredentials();
  assert.deepEqual(verified, { expiresInSeconds: 7200 });
  assert.equal(calls.length, 3);
});

test('OAuth invalid_grant and invalid_client map to needs_human without leaking secrets', async () => {
  for (const errCode of ['invalid_grant', 'invalid_client']) {
    const { fetch } = makeMockFetch(() =>
      jsonResponse({ error: errCode, error_description: 'The refresh token is invalid' }, 400),
    );
    const client = new EbayApiClient({ ...BASE_CREDS, fetch });
    const sales = await client.checkSales();
    assert.equal(sales.status, 'needs_human');
    assert.match(sales.detail!, /re-authorize EBAY_REFRESH_TOKEN/);
    assert.doesNotMatch(sales.detail!, /super-secret-cert|refresh-secret-token/);

    const active = await client.listActiveListings();
    assert.equal(active.status, 'needs_human');
    assert.doesNotMatch(active.detail!, /super-secret-cert|refresh-secret-token/);

    const delist = await client.delist(makeListing());
    assert.equal(delist.outcome, 'done');
    assert.equal(delist.result.status, 'needs_human');
    assert.doesNotMatch(delist.result.detail!, /super-secret-cert|refresh-secret-token/);
  }
});

test('normalizeFulfillmentOrders sorts newest-first, filters canceled/unpaid/refunded, keeps PAID/PARTIALLY_REFUNDED, and deduplicates', () => {
  const orders: RawFulfillmentOrder[] = [
    {
      creationDate: '2026-12-20T10:00:00.000Z',
      orderPaymentStatus: 'PAID',
      cancelStatus: { cancelState: 'NONE_REQUESTED' },
      lineItems: [{ legacyItemId: '198000000001', title: 'Older  Valid   Item' }],
    },
    {
      creationDate: '2026-12-27T18:30:00.000Z',
      orderPaymentStatus: 'PAID',
      cancelStatus: { cancelState: 'NONE_REQUESTED' },
      lineItems: [{ legacyItemId: '198000000002', title: 'Newest Valid Item' }],
    },
    {
      creationDate: '2026-12-26T12:00:00.000Z',
      orderPaymentStatus: 'PARTIALLY_REFUNDED',
      cancelStatus: { cancelState: 'NONE_REQUESTED' },
      lineItems: [{ legacyItemId: '198000000003', title: 'Partial Refund Kept' }],
    },
    {
      creationDate: '2026-12-27T19:00:00.000Z',
      orderPaymentStatus: 'PAID',
      cancelStatus: { cancelState: 'CANCELED' },
      lineItems: [{ legacyItemId: '198000000004', title: 'Canceled Order' }],
    },
    {
      creationDate: '2026-12-27T19:00:00.000Z',
      orderPaymentStatus: 'PAID',
      cancelStatus: { cancelState: 'CANCELLED' },
      lineItems: [{ legacyItemId: '198000000005', title: 'Cancelled Order UK' }],
    },
    {
      creationDate: '2026-12-27T19:00:00.000Z',
      orderPaymentStatus: 'PAID',
      cancelStatus: { cancelState: 'IN_PROGRESS' },
      lineItems: [{ legacyItemId: '198000000006', title: 'Cancel In Progress' }],
    },
    {
      creationDate: '2026-12-27T19:00:00.000Z',
      orderPaymentStatus: 'PENDING',
      cancelStatus: { cancelState: 'NONE_REQUESTED' },
      lineItems: [{ legacyItemId: '198000000007', title: 'Pending Payment' }],
    },
    {
      creationDate: '2026-12-27T19:00:00.000Z',
      orderPaymentStatus: 'FAILED',
      cancelStatus: { cancelState: 'NONE_REQUESTED' },
      lineItems: [{ legacyItemId: '198000000008', title: 'Failed Payment' }],
    },
    {
      creationDate: '2026-12-27T19:00:00.000Z',
      orderPaymentStatus: 'FULLY_REFUNDED',
      cancelStatus: { cancelState: 'NONE_REQUESTED' },
      lineItems: [{ legacyItemId: '198000000009', title: 'Full Refund' }],
    },
    {
      creationDate: '2026-12-25T10:00:00.000Z',
      orderPaymentStatus: 'PAID',
      cancelStatus: { cancelState: 'COMPLETED' },
      lineItems: [{ legacyItemId: '198000000010', title: 'Completed Cancel' }],
    },
    {
      creationDate: '2026-12-22T10:00:00.000Z',
      orderPaymentStatus: 'PAID',
      cancelStatus: { cancelState: 'NONE_REQUESTED' },
      lineItems: [
        { legacyItemId: '198000000002', title: 'Duplicate Of Newest' },
        { title: 'Title Only Item' },
        { title: '   ' },
      ],
    },
  ];

  assert.deepEqual(normalizeFulfillmentOrders(orders), [
    {
      title: 'Newest Valid Item',
      url: 'https://www.ebay.com/itm/198000000002',
      platformItemId: '198000000002',
      soldAt: '2026-12-27',
    },
    {
      title: 'Partial Refund Kept',
      url: 'https://www.ebay.com/itm/198000000003',
      platformItemId: '198000000003',
      soldAt: '2026-12-26',
    },
    {
      title: 'Title Only Item',
      soldAt: '2026-12-22',
    },
    {
      title: 'Older Valid Item',
      url: 'https://www.ebay.com/itm/198000000001',
      platformItemId: '198000000001',
      soldAt: '2026-12-20',
    },
  ]);
});

test('checkSales paginates Fulfillment API, uses creationdate lookback, and retries once on 401', async () => {
  const nowMs = Date.parse('2026-12-28T07:00:00Z');
  let tokenNum = 0;
  let orderCalls = 0;
  const { fetch, calls } = makeMockFetch((req) => {
    if (req.url.endsWith('/identity/v1/oauth2/token')) {
      tokenNum += 1;
      return jsonResponse({ access_token: `tok-${tokenNum}`, expires_in: 7200 });
    }
    orderCalls += 1;
    if (orderCalls === 1) {
      assert.equal(req.headers['authorization'], 'Bearer tok-1');
      assert.match(req.url, /\/sell\/fulfillment\/v1\/order\?limit=200&offset=0&filter=creationdate%3A%5B2026-11-27T07%3A00%3A00\.000Z\.\.%5D/);
      return jsonResponse({ errors: [{ message: 'Invalid access token' }] }, 401);
    }
    if (orderCalls === 2) {
      assert.equal(req.headers['authorization'], 'Bearer tok-2');
      return jsonResponse({
        total: 2,
        next: 'https://api.ebay.com/sell/fulfillment/v1/order?limit=200&offset=1',
        orders: [
          {
            creationDate: '2026-12-26T15:00:00.000Z',
            orderPaymentStatus: 'PAID',
            cancelStatus: { cancelState: 'NONE_REQUESTED' },
            lineItems: [{ legacyItemId: '198111111111', title: 'Aurora World Plush Palm Pals' }],
          },
        ],
      });
    }
    assert.equal(req.url, 'https://api.ebay.com/sell/fulfillment/v1/order?limit=200&offset=1');
    return jsonResponse({
      total: 2,
      orders: [
        {
          creationDate: '2026-12-27T11:00:00.000Z',
          orderPaymentStatus: 'PAID',
          cancelStatus: { cancelState: 'NONE_REQUESTED' },
          lineItems: [{ legacyItemId: '198222222222', title: 'Crocs Classic Light Purple Clogs' }],
        },
      ],
    });
  });

  const client = new EbayApiClient({ ...BASE_CREDS, fetch, now: () => nowMs });
  const res = await client.checkSales();
  assert.equal(res.status, 'ok');
  assert.deepEqual(res.items, [
    {
      title: 'Crocs Classic Light Purple Clogs',
      url: 'https://www.ebay.com/itm/198222222222',
      platformItemId: '198222222222',
      soldAt: '2026-12-27',
    },
    {
      title: 'Aurora World Plush Palm Pals',
      url: 'https://www.ebay.com/itm/198111111111',
      platformItemId: '198111111111',
      soldAt: '2026-12-26',
    },
  ]);
  assert.equal(calls.filter((c) => c.url.includes('/oauth2/token')).length, 2);
});

test('XML helpers escape/unescape entities and CDATA, and parseTradingActiveListingsXml strips Variations', () => {
  assert.equal(escapeXml(`A & B <C> "D" 'E'`), 'A &amp; B &lt;C&gt; &quot;D&quot; &apos;E&apos;');
  assert.equal(unescapeXml('Tom &amp; Jerry&#39;s &#x26; Toy'), "Tom & Jerry's & Toy");
  assert.equal(unescapeXml('<![CDATA[Fisher Price Kristoff\'s Sleigh]]>'), "Fisher Price Kristoff's Sleigh");

  const parsed = parseTradingActiveListingsXml(`
    <?xml version="1.0" encoding="utf-8"?>
    <GetMyeBaySellingResponse xmlns="urn:ebay:apis:eBLBaseComponents">
      <Ack>Success</Ack>
      <ActiveList>
        <ItemArray>
          <Item>
            <ItemID>198333333333</ItemID>
            <Title><![CDATA[Kids &amp; Toddler Jacket]]></Title>
            <SKU>CL-2026-12-23-abcdef12</SKU>
            <Quantity>3</Quantity>
            <QuantityAvailable>2</QuantityAvailable>
            <SellingStatus>
              <CurrentPrice currencyID="USD">29.50</CurrentPrice>
            </SellingStatus>
            <Variations>
              <Variation>
                <SKU>VAR-SMALL</SKU>
                <Quantity>1</Quantity>
                <StartPrice currencyID="USD">9.99</StartPrice>
              </Variation>
            </Variations>
          </Item>
          <Item>
            <ItemID>198444444444</ItemID>
            <Title>Placeholder SKU Item</Title>
            <SKU>--</SKU>
            <Quantity>1</Quantity>
            <BuyItNowPrice currencyID="USD">14.00</BuyItNowPrice>
          </Item>
          <Item>
            <ItemID>198555555555</ItemID>
            <Title>Variation Only SKU Item</Title>
            <Quantity>5</Quantity>
            <StartPrice currencyID="USD">42</StartPrice>
            <Variations>
              <Variation>
                <SKU>DO-NOT-SHADOW</SKU>
                <Quantity>99</Quantity>
              </Variation>
            </Variations>
          </Item>
        </ItemArray>
        <PaginationResult>
          <TotalNumberOfPages>2</TotalNumberOfPages>
        </PaginationResult>
      </ActiveList>
    </GetMyeBaySellingResponse>
  `);

  assert.equal(parsed.totalPages, 2);
  assert.deepEqual(parsed.items, [
    {
      title: 'Kids & Toddler Jacket',
      url: 'https://www.ebay.com/itm/198333333333',
      platformItemId: '198333333333',
      sku: 'CL-2026-12-23-abcdef12',
      price: 29.5,
      quantity: 2,
    },
    {
      title: 'Placeholder SKU Item',
      url: 'https://www.ebay.com/itm/198444444444',
      platformItemId: '198444444444',
      price: 14,
      quantity: 1,
    },
    {
      title: 'Variation Only SKU Item',
      url: 'https://www.ebay.com/itm/198555555555',
      platformItemId: '198555555555',
      price: 42,
      quantity: 5,
    },
  ]);

  const empty = parseTradingActiveListingsXml('<GetMyeBaySellingResponse><Ack>Success</Ack></GetMyeBaySellingResponse>');
  assert.deepEqual(empty.items, []);
  assert.equal(empty.totalPages, 1);
});

test('listActiveListings sends exact IAF headers without RequesterCredentials, paginates, and retries on Trading error 932', async () => {
  let tokenNum = 0;
  let tradingCalls = 0;
  const { fetch } = makeMockFetch((req) => {
    if (req.url.endsWith('/identity/v1/oauth2/token')) {
      tokenNum += 1;
      return jsonResponse({ access_token: `iaf-tok-${tokenNum}`, expires_in: 7200 });
    }
    assert.equal(req.url, 'https://api.ebay.com/ws/api.dll');
    assert.equal(req.headers['x-ebay-api-call-name'], 'GetMyeBaySelling');
    assert.equal(req.headers['x-ebay-api-compatibility-level'], EBAY_TRADING_COMPATIBILITY_LEVEL);
    assert.equal(req.headers['x-ebay-api-siteid'], '0');
    assert.equal(req.headers['x-ebay-api-dev-name'], 'dev-123');
    assert.doesNotMatch(req.headers['x-ebay-api-iaf-token'] ?? '', /^Bearer /i);
    assert.doesNotMatch(req.body, /RequesterCredentials/i);
    assert.equal(req.headers['x-ebay-api-cert-name'], undefined);

    tradingCalls += 1;
    if (tradingCalls === 1) {
      assert.equal(req.headers['x-ebay-api-iaf-token'], 'iaf-tok-1');
      return xmlResponse(`
        <GetMyeBaySellingResponse>
          <Ack>Failure</Ack>
          <Errors><ErrorCode>932</ErrorCode><ShortMessage>Auth token is hard expired.</ShortMessage><SeverityCode>Error</SeverityCode></Errors>
        </GetMyeBaySellingResponse>
      `);
    }
    if (tradingCalls === 2) {
      assert.equal(req.headers['x-ebay-api-iaf-token'], 'iaf-tok-2');
      assert.match(req.body, /<PageNumber>1<\/PageNumber>/);
      return xmlResponse(`
        <GetMyeBaySellingResponse>
          <Ack>Success</Ack>
          <ActiveList>
            <ItemArray>
              <Item><ItemID>198000000101</ItemID><Title>Page One Item</Title><SellingStatus><CurrentPrice>15.00</CurrentPrice></SellingStatus></Item>
            </ItemArray>
            <PaginationResult><TotalNumberOfPages>2</TotalNumberOfPages></PaginationResult>
          </ActiveList>
        </GetMyeBaySellingResponse>
      `);
    }
    assert.match(req.body, /<PageNumber>2<\/PageNumber>/);
    return xmlResponse(`
      <GetMyeBaySellingResponse>
        <Ack>Warning</Ack>
        <ActiveList>
          <ItemArray>
            <Item><ItemID>198000000102</ItemID><Title>Page Two Item</Title><SellingStatus><CurrentPrice>25.00</CurrentPrice></SellingStatus></Item>
          </ItemArray>
          <PaginationResult><TotalNumberOfPages>2</TotalNumberOfPages></PaginationResult>
        </ActiveList>
      </GetMyeBaySellingResponse>
    `);
  });

  const client = new EbayApiClient({ ...BASE_CREDS, devId: 'dev-123', fetch });
  const res = await client.listActiveListings();
  assert.equal(res.status, 'ok');
  assert.equal(res.items.length, 2);
  assert.equal(res.items[0]!.platformItemId, '198000000101');
  assert.equal(res.items[1]!.platformItemId, '198000000102');
});

test('delist falls back for drafts or missing IDs, ends fixed-price items, retries auctions with EndItem, and disambiguates already ended items via GetItem', async () => {
  // 1. Draft -> fallback
  {
    const { fetch, calls } = makeMockFetch(() => jsonResponse({ access_token: 't', expires_in: 7200 }));
    const client = new EbayApiClient({ ...BASE_CREDS, fetch });
    const draft = makeListing({ platforms: { ebay: platform('draft', { url: 'https://www.ebay.com/lstng?draftId=123' }) } });
    const res = await client.delist(draft);
    assert.equal(res.outcome, 'fallback');
    assert.equal(calls.length, 0);
  }

  // 2. Missing item ID -> fallback
  {
    const { fetch, calls } = makeMockFetch(() => jsonResponse({ access_token: 't', expires_in: 7200 }));
    const client = new EbayApiClient({ ...BASE_CREDS, fetch });
    const noId = makeListing({ platforms: { ebay: platform('published', { url: undefined, platformItemId: undefined }) } });
    const res = await client.delist(noId);
    assert.equal(res.outcome, 'fallback');
    assert.equal(calls.length, 0);
  }

  // 3. Fixed-price EndFixedPriceItem -> delisted
  {
    const { fetch, calls } = makeMockFetch((req) => {
      if (req.url.endsWith('/oauth2/token')) return jsonResponse({ access_token: 't', expires_in: 7200 });
      assert.equal(req.headers['x-ebay-api-call-name'], 'EndFixedPriceItem');
      assert.match(req.body, /<ItemID>111111111111<\/ItemID>/);
      assert.match(req.body, /<EndingReason>NotAvailable<\/EndingReason>/);
      return xmlResponse('<EndFixedPriceItemResponse><Ack>Success</Ack></EndFixedPriceItemResponse>');
    });
    const client = new EbayApiClient({ ...BASE_CREDS, fetch });
    const res = await client.delist(makeListing());
    assert.deepEqual(res, { outcome: 'done', result: { status: 'delisted', detail: 'Ended eBay item 111111111111 via API' } });
    assert.equal(calls.length, 2);
  }

  // 4. Auction mismatch -> retries EndItem
  {
    const callNames: string[] = [];
    const { fetch } = makeMockFetch((req) => {
      if (req.url.endsWith('/oauth2/token')) return jsonResponse({ access_token: 't', expires_in: 7200 });
      const callName = req.headers['x-ebay-api-call-name']!;
      callNames.push(callName);
      if (callName === 'EndFixedPriceItem') {
        return xmlResponse(`
          <EndFixedPriceItemResponse>
            <Ack>Failure</Ack>
            <Errors><ErrorCode>21916286</ErrorCode><LongMessage>This listing is an auction; use EndItem.</LongMessage><SeverityCode>Error</SeverityCode></Errors>
          </EndFixedPriceItemResponse>
        `);
      }
      return xmlResponse('<EndItemResponse><Ack>Success</Ack></EndItemResponse>');
    });
    const client = new EbayApiClient({ ...BASE_CREDS, fetch });
    const res = await client.delist(makeListing());
    assert.equal(res.outcome, 'done');
    assert.equal(res.result.status, 'delisted');
    assert.deepEqual(callNames, ['EndFixedPriceItem', 'EndItem']);
  }

  // 5. Already ended (code 1047) -> GetItem shows sold
  {
    const { fetch } = makeMockFetch((req) => {
      if (req.url.endsWith('/oauth2/token')) return jsonResponse({ access_token: 't', expires_in: 7200 });
      if (req.headers['x-ebay-api-call-name'] === 'EndFixedPriceItem') {
        return xmlResponse(`
          <EndFixedPriceItemResponse>
            <Ack>Failure</Ack>
            <Errors><ErrorCode>1047</ErrorCode><LongMessage>This listing has already ended.</LongMessage><SeverityCode>Error</SeverityCode></Errors>
          </EndFixedPriceItemResponse>
        `);
      }
      return xmlResponse(`
        <GetItemResponse>
          <Ack>Success</Ack>
          <Item>
            <Quantity>1</Quantity>
            <SellingStatus><ListingStatus>Completed</ListingStatus><QuantitySold>1</QuantitySold></SellingStatus>
          </Item>
        </GetItemResponse>
      `);
    });
    const client = new EbayApiClient({ ...BASE_CREDS, fetch });
    const res = await client.delist(makeListing());
    assert.equal(res.outcome, 'done');
    assert.equal(res.result.status, 'sold');
    assert.match(res.result.detail!, /already sold \(1 sold\)/);
  }

  // 6. Already ended (code 17) -> GetItem shows 0 sold -> already_gone
  {
    const { fetch } = makeMockFetch((req) => {
      if (req.url.endsWith('/oauth2/token')) return jsonResponse({ access_token: 't', expires_in: 7200 });
      if (req.headers['x-ebay-api-call-name'] === 'EndFixedPriceItem') {
        return xmlResponse(`
          <EndFixedPriceItemResponse>
            <Ack>Failure</Ack>
            <Errors><ErrorCode>17</ErrorCode><LongMessage>Invalid item ID or already ended.</LongMessage><SeverityCode>Error</SeverityCode></Errors>
          </EndFixedPriceItemResponse>
        `);
      }
      return xmlResponse(`
        <GetItemResponse>
          <Ack>Success</Ack>
          <Item>
            <Quantity>1</Quantity>
            <SellingStatus><ListingStatus>Ended</ListingStatus><QuantitySold>0</QuantitySold></SellingStatus>
          </Item>
        </GetItemResponse>
      `);
    });
    const client = new EbayApiClient({ ...BASE_CREDS, fetch });
    const res = await client.delist(makeListing());
    assert.equal(res.outcome, 'done');
    assert.equal(res.result.status, 'already_gone');
  }

  // 7. Transient Trading API failure -> done error (no browser fallback)
  {
    const { fetch } = makeMockFetch((req) => {
      if (req.url.endsWith('/oauth2/token')) return jsonResponse({ access_token: 't', expires_in: 7200 });
      return xmlResponse(`
        <EndFixedPriceItemResponse>
          <Ack>Failure</Ack>
          <Errors><ErrorCode>10007</ErrorCode><LongMessage>Internal error to the application.</LongMessage><SeverityCode>Error</SeverityCode></Errors>
        </EndFixedPriceItemResponse>
      `);
    });
    const client = new EbayApiClient({ ...BASE_CREDS, fetch });
    const res = await client.delist(makeListing());
    assert.equal(res.outcome, 'done');
    assert.equal(res.result.status, 'error');
    assert.match(res.result.detail!, /10007/);
  }
});

test('sandbox environment targets api.sandbox.ebay.com', async () => {
  const { fetch, calls } = makeMockFetch((req) => {
    if (req.url.endsWith('/oauth2/token')) return jsonResponse({ access_token: 'sb-tok', expires_in: 7200 });
    return jsonResponse({ total: 0, orders: [] });
  });
  const client = new EbayApiClient({ ...BASE_CREDS, environment: 'sandbox', fetch });
  assert.deepEqual(await client.checkSales(), { status: 'ok', items: [] });
  assert.ok(calls[0]!.url.startsWith('https://api.sandbox.ebay.com/'));
  assert.ok(calls[1]!.url.startsWith('https://api.sandbox.ebay.com/'));
});

test('OAuth refresh retries transient 5xx and network failures, and never retries invalid_grant', async () => {
  // 1. HTTP 500 server_error retries and succeeds
  {
    let attempts = 0;
    const logs: string[] = [];
    const { fetch } = makeMockFetch(() => {
      attempts += 1;
      if (attempts === 1) {
        return jsonResponse(
          { error: 'server_error', error_description: 'server encountered an unexpected condition' },
          500,
        );
      }
      return jsonResponse({ access_token: 'recovered-after-500', expires_in: 7200 });
    });
    const client = new EbayApiClient({ ...BASE_CREDS, retryDelayMs: 0, log: (m) => logs.push(m), fetch });
    assert.equal(await client.getAccessToken(), 'recovered-after-500');
    assert.equal(attempts, 2);
    assert.match(logs[0]!, /attempt 2\/3/);
  }

  // 2. Network throw retries and succeeds
  {
    let attempts = 0;
    const { fetch } = makeMockFetch(() => {
      attempts += 1;
      if (attempts === 1) throw new TypeError('fetch failed');
      return jsonResponse({ access_token: 'recovered-after-net', expires_in: 7200 });
    });
    const client = new EbayApiClient({ ...BASE_CREDS, retryDelayMs: 0, fetch });
    assert.equal(await client.getAccessToken(), 'recovered-after-net');
    assert.equal(attempts, 2);
  }

  // 3. 400 invalid_grant is never retried
  {
    let attempts = 0;
    const { fetch } = makeMockFetch(() => {
      attempts += 1;
      return jsonResponse({ error: 'invalid_grant', error_description: 'expired refresh token' }, 400);
    });
    const client = new EbayApiClient({ ...BASE_CREDS, retryDelayMs: 0, fetch });
    const res = await client.checkSales();
    assert.equal(res.status, 'needs_human');
    assert.equal(attempts, 1);
  }
});
