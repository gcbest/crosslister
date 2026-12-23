import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import type { BrowseCommandResult, BrowseCommandRunner } from '../src/ebay-comp.ts';
import {
  checkEbaySalesViaBrowse,
  EBAY_ACTIVE_LISTINGS_URL,
  EBAY_ALL_ORDERS_URL,
  EXTRACT_EBAY_ACTIVE_EXPRESSION,
  EXTRACT_EBAY_ORDERS_EXPRESSION,
  listEbayActiveListingsViaBrowse,
  normalizeEbayActiveRows,
  normalizeEbayOrderRows,
  parseEbayOrderDate,
} from '../src/ebay-sales.ts';
import type { RawEbayOrderRow } from '../src/ebay-sales.ts';

test('parseEbayOrderDate handles Seller Hub dates with and without year, including year rollover', () => {
  const decNow = new Date('2026-12-22T05:00:00Z');
  assert.equal(parseEbayOrderDate('Dec 21 1:55pm PST', decNow), '2026-12-21');
  assert.equal(parseEbayOrderDate('Nov 28', decNow), '2026-11-28');
  assert.equal(parseEbayOrderDate('Dec 21, 2026', decNow), '2026-12-21');
  assert.equal(parseEbayOrderDate('2026-12-19', decNow), '2026-12-19');

  // Early January reading December orders should roll back to the previous year
  const janNow = new Date('2027-01-05T12:00:00Z');
  assert.equal(parseEbayOrderDate('Dec 28 3:10pm PST', janNow), '2026-12-28');
  assert.equal(parseEbayOrderDate('Jan 4 9:00am PST', janNow), '2027-01-04');
});

test('normalizeEbayOrderRows filters canceled, refunded, unpaid, and stale orders while keeping valid recent sales', () => {
  const now = new Date('2026-12-22T05:00:00Z');
  const rows: RawEbayOrderRow[] = [
    {
      status: 'Ship by Dec 24',
      rowText: '20-15578-11712 Ship by Dec 24 Little Tikes Balls 198712791371 Dec 21 1:55pm PST',
      dateText: 'Dec 21 1:55pm PST',
      items: [
        {
          href: 'https://www.ebay.com/itm/198712791371?trk=1',
          title: 'View large images and more details of the sold item - Little Tikes Plastic White Kid Baseball T-Ball Balls Replacement LOT 6',
          itemId: '198712791371',
        },
      ],
    },
    {
      status: 'Delivered Dec 18',
      rowText: 'Delivered Dec 18 Fossil Handbag 198696580903 Dec 14',
      dateText: 'Dec 14',
      items: [
        {
          href: 'https://www.ebay.com/itm/Fossil-Bag/198696580903',
          title: 'Fossil Blackburn Pebbled Leather Hand Bag',
        },
      ],
    },
    {
      status: 'Canceled See cancel details',
      rowText: '03-15484-18511 Canceled See cancel details Nov 23',
      dateText: 'Nov 23',
      items: [{ href: 'https://www.ebay.com/itm/198111111111', title: 'Canceled Item' }],
    },
    {
      status: 'Refunded',
      rowText: 'Refunded Dec 10',
      dateText: 'Dec 10',
      items: [{ href: 'https://www.ebay.com/itm/198222222222', title: 'Refunded Item' }],
    },
    {
      status: 'Awaiting payment',
      rowText: 'Awaiting payment Dec 20',
      dateText: 'Dec 20',
      items: [{ href: 'https://www.ebay.com/itm/198333333333', title: 'Unpaid Item' }],
    },
    {
      status: 'Delivered Nov 10',
      rowText: 'Delivered Nov 10 Old Item Oct 25',
      dateText: 'Oct 25',
      items: [{ href: 'https://www.ebay.com/itm/198444444444', title: 'Too Old Item' }],
    },
    {
      status: 'Partially refunded View order details',
      rowText: '14-15267-17253 Partially refunded View order details Dec 15',
      dateText: 'Dec 15',
      items: [{ href: 'https://www.ebay.com/itm/198555555555', title: 'Neopets Plush Partial Refund' }],
    },
    {
      status: 'Ship by Dec 24',
      rowText: 'Ship by Dec 24 Canceled Postage Stamp Lot Dec 21',
      dateText: 'Dec 21',
      items: [{ href: 'https://www.ebay.com/itm/198666666666', title: 'Canceled Postage Stamp Lot' }],
    },
    {
      status: '',
      rowText: 'Canceled See cancel details Dec 20',
      dateText: 'Dec 20',
      items: [{ href: 'https://www.ebay.com/itm/198777777777', title: 'Empty Status Canceled Item' }],
    },
    // Duplicate item ID is deduplicated
    {
      status: 'Shipped',
      rowText: 'Shipped Dec 21',
      dateText: 'Dec 21',
      items: [{ href: 'https://www.ebay.com/itm/198712791371', title: 'Little Tikes Duplicate' }],
    },
  ];

  const items = normalizeEbayOrderRows(rows, now);
  assert.deepEqual(items, [
    {
      title: 'Little Tikes Plastic White Kid Baseball T-Ball Balls Replacement LOT 6',
      url: 'https://www.ebay.com/itm/198712791371',
      platformItemId: '198712791371',
      soldAt: '2026-12-21',
    },
    {
      title: 'Fossil Blackburn Pebbled Leather Hand Bag',
      url: 'https://www.ebay.com/itm/Fossil-Bag/198696580903',
      platformItemId: '198696580903',
      soldAt: '2026-12-14',
    },
    {
      title: 'Neopets Plush Partial Refund',
      url: 'https://www.ebay.com/itm/198555555555',
      platformItemId: '198555555555',
      soldAt: '2026-12-15',
    },
    {
      title: 'Canceled Postage Stamp Lot',
      url: 'https://www.ebay.com/itm/198666666666',
      platformItemId: '198666666666',
      soldAt: '2026-12-21',
    },
  ]);
});

test('EXTRACT_EBAY_ORDERS_EXPRESSION skips summary table and extracts Seller Hub order rows outside main', () => {
  const link = {
    href: 'https://www.ebay.com/itm/198712791371',
    innerText: 'Little Tikes Plastic White Kid Baseball T-Ball Balls Replacement LOT 6',
    getAttribute: () => null,
  };
  const cells = [
    { innerText: '' },
    { innerText: 'Ship by Dec 24 Get shipping label' },
    { innerText: '20-15578-11712 Little Tikes Plastic White Kid Baseball T-Ball Balls Replacement LOT 6' },
    { innerText: '1' },
    { innerText: '$20.00 +$9.74 shipping' },
    { innerText: '$30.99' },
    { innerText: 'Dec 21 1:55pm PST' },
    { innerText: 'Dec 21' },
  ];
  const headerRow = {
    innerText: 'Actions Order Quantity Subtotal Total Date sold Date paid',
    querySelector: (selector: string) => (selector === 'th' ? {} : null),
    querySelectorAll: () => [],
  };
  const orderRow = {
    innerText: 'Ship by Dec 24 20-15578-11712 Little Tikes Plastic White Kid Baseball T-Ball Balls Replacement LOT 6 Dec 21 1:55pm PST',
    querySelector: () => null,
    querySelectorAll: (selector: string) => {
      if (selector === ':scope > td, :scope > [role="cell"]') return cells;
      if (selector === 'a[href*="/itm/"]') return [link];
      return [];
    },
  };
  const summaryTable = {
    querySelector: () => null,
    querySelectorAll: (selector: string) =>
      selector === 'th' ? [{ innerText: 'Item subtotal' }, { innerText: 'Order total' }, { innerText: 'Paid' }] : [],
  };
  const ordersTable = {
    querySelector: (selector: string) => (selector.includes('/itm/') ? link : null),
    querySelectorAll: (selector: string) => (selector === 'tbody tr, tr' ? [headerRow, orderRow] : []),
  };
  const result = JSON.parse(
    JSON.stringify(
      vm.runInNewContext(EXTRACT_EBAY_ORDERS_EXPRESSION, {
        location: { href: EBAY_ALL_ORDERS_URL },
        document: {
          title: 'Orders — eBay Seller Hub',
          body: { innerText: 'Orders' },
          querySelector: () => null,
          querySelectorAll: (selector: string) => (selector === 'table' ? [summaryTable, ordersTable] : []),
        },
      }),
    ),
  ) as {
    hasOrdersTable: boolean;
    hasEmptyState: boolean;
    rows: Array<{ status: string; dateText: string; items: Array<{ href: string; title: string; itemId: string }> }>;
  };

  assert.equal(result.hasOrdersTable, true);
  assert.equal(result.hasEmptyState, false);
  assert.equal(result.rows.length, 1);
  assert.equal(result.rows[0]!.status, 'Ship by Dec 24 Get shipping label');
  assert.equal(result.rows[0]!.dateText, 'Dec 21 1:55pm PST');
  assert.deepEqual(result.rows[0]!.items, [
    {
      href: 'https://www.ebay.com/itm/198712791371',
      title: 'Little Tikes Plastic White Kid Baseball T-Ball Balls Replacement LOT 6',
      itemId: '198712791371',
    },
  ]);
});

test('checkEbaySalesViaBrowse reads All Orders directly, closes tab, and leaves tab open on security gate', async () => {
  const calls: { args: string[] }[] = [];
  const run: BrowseCommandRunner = async (_bin, args): Promise<BrowseCommandResult> => {
    calls.push({ args });
    if (args[0] === 'navigate') return { code: 0, stdout: JSON.stringify({ tab: 501 }), stderr: '' };
    if (args[0] === 'eval') {
      return {
        code: 0,
        stdout: JSON.stringify({
          value: {
            url: EBAY_ALL_ORDERS_URL,
            title: 'Orders — eBay Seller Hub',
            bodySnippet: 'All orders (2)',
            hasOrdersTable: true,
            hasEmptyState: false,
            rows: [
              {
                status: 'Ship by Dec 24',
                rowText: 'Ship by Dec 24 Dec 21 1:55pm PST',
                dateText: 'Dec 21 1:55pm PST',
                items: [{ href: 'https://www.ebay.com/itm/198712791371', title: 'Little Tikes Balls' }],
              },
            ],
          },
        }),
        stderr: '',
      };
    }
    if (args[0] === 'tabs') return { code: 0, stdout: JSON.stringify({ closed: [501] }), stderr: '' };
    throw new Error(`Unexpected command ${args[0]}`);
  };

  const res = await checkEbaySalesViaBrowse({
    bin: '/usr/local/bin/browse',
    run,
    now: () => new Date('2026-12-22T05:00:00Z'),
  });
  assert.equal(res.status, 'ok');
  assert.deepEqual(res.items, [
    {
      title: 'Little Tikes Balls',
      url: 'https://www.ebay.com/itm/198712791371',
      platformItemId: '198712791371',
      soldAt: '2026-12-21',
    },
  ]);
  const nav = JSON.parse(calls[0]!.args[2]!) as { url: string; allowedOrigins: string[] };
  assert.equal(nav.url, EBAY_ALL_ORDERS_URL);
  assert.deepEqual(nav.allowedOrigins, ['ebay.com', '*.ebay.com', 'www.ebay.com']);
  assert.equal(calls.at(-1)!.args[0], 'tabs');

  // Security gate leaves tab open
  const gateCalls: string[] = [];
  const gateRun: BrowseCommandRunner = async (_bin, args) => {
    gateCalls.push(args[0]!);
    if (args[0] === 'navigate') return { code: 0, stdout: JSON.stringify({ tab: 502 }), stderr: '' };
    return {
      code: 0,
      stdout: JSON.stringify({
        value: {
          url: 'https://www.ebay.com/signin',
          title: 'Sign in or Register | eBay',
          bodySnippet: 'Sign in or register',
          rows: [],
        },
      }),
      stderr: '',
    };
  };
  const gated = await checkEbaySalesViaBrowse({ bin: '/usr/local/bin/browse', run: gateRun });
  assert.equal(gated.status, 'needs_human');
  assert.deepEqual(gateCalls, ['navigate', 'eval']);

  // Empty Seller Hub orders page returns ok with []
  const emptyRun: BrowseCommandRunner = async (_bin, args) => {
    if (args[0] === 'navigate') return { code: 0, stdout: JSON.stringify({ tab: 503 }), stderr: '' };
    if (args[0] === 'eval') {
      return {
        code: 0,
        stdout: JSON.stringify({
          value: {
            url: EBAY_ALL_ORDERS_URL,
            title: 'Orders — eBay Seller Hub',
            bodySnippet: '0 orders found',
            hasOrdersTable: true,
            hasEmptyState: true,
            rows: [],
          },
        }),
        stderr: '',
      };
    }
    return { code: 0, stdout: '{}', stderr: '' };
  };
  const empty = await checkEbaySalesViaBrowse({ bin: '/usr/local/bin/browse', run: emptyRun });
  assert.deepEqual(empty, { status: 'ok', items: [] });
});

test('normalizeEbayActiveRows extracts price, qty, canonical URL, and deduplicates by itemId', () => {
  const items = normalizeEbayActiveRows([
    {
      itemId: '198829600011',
      href: 'https://www.ebay.com/itm/198829600011?trk=abc',
      title: 'Mixed Bundle Of 12 Fisher Price Blocks',
      priceText: '$16.00 Buy It Now or Best Offer',
      qtyText: '1',
    },
    {
      itemId: '198829600011',
      href: 'https://www.ebay.com/itm/198829600011',
      title: 'Duplicate Notification Row',
      priceText: '$16.00',
      qtyText: '1',
    },
  ]);
  assert.deepEqual(items, [
    {
      title: 'Mixed Bundle Of 12 Fisher Price Blocks',
      url: 'https://www.ebay.com/itm/198829600011',
      platformItemId: '198829600011',
      price: 16,
      quantity: 1,
    },
  ]);
});

test('EXTRACT_EBAY_ACTIVE_EXPRESSION scopes strictly to grid-table rows and skips note rows and header notifications', () => {
  const gridRow = {
    getAttribute: (name: string) => (name === 'data-id' ? '198829600011' : null),
    querySelector: (selector: string) => {
      if (selector === 'td.shui-dt-column__title a[href*="/itm/"]') {
        return { innerText: 'Mixed Bundle Of 12 Fisher Price Blocks', href: 'https://www.ebay.com/itm/198829600011', getAttribute: () => null };
      }
      if (selector === 'td.shui-dt-column__price') return { innerText: '$16.00 Buy It Now' };
      if (selector === 'td.shui-dt-column__availableQuantity') return { innerText: '2' };
      return null;
    },
  };
  const noteRow = {
    getAttribute: (name: string) => (name === 'data-id' ? '198829600011_myNote' : null),
    querySelector: () => null,
  };
  const gridTable = {
    querySelectorAll: (selector: string) => (selector === 'tr.grid-row' ? [gridRow, noteRow] : []),
  };
  const result = JSON.parse(
    JSON.stringify(
      vm.runInNewContext(EXTRACT_EBAY_ACTIVE_EXPRESSION, {
        location: { href: EBAY_ACTIVE_LISTINGS_URL },
        document: {
          title: 'Active listings',
          body: { innerText: 'Manage active listings(1)' },
          querySelector: (selector: string) => {
            if (selector === 'table[id*="@grid-table"]') return gridTable;
            if (selector === '.results-count') return { innerText: '(1)' };
            return null;
          },
          querySelectorAll: () => {
            throw new Error('Must not query global links outside grid table');
          },
        },
      }),
    ),
  ) as { hasGridTable: boolean; hasEmptyState: boolean; rows: Array<{ itemId: string; title: string; priceText: string; qtyText: string }> };

  assert.equal(result.hasGridTable, true);
  assert.equal(result.hasEmptyState, false);
  assert.deepEqual(result.rows, [
    {
      itemId: '198829600011',
      title: 'Mixed Bundle Of 12 Fisher Price Blocks',
      href: 'https://www.ebay.com/itm/198829600011',
      priceText: '$16.00 Buy It Now',
      qtyText: '2',
    },
  ]);
});

test('listEbayActiveListingsViaBrowse paginates, closes tab, and handles empty state and security gate', async () => {
  const navUrls: string[] = [];
  const navTimeouts: { browseTimeout: unknown; procTimeout: number }[] = [];
  let closed = false;
  const run: BrowseCommandRunner = async (_bin, args, timeoutMs) => {
    const payload = JSON.parse(args[2]!) as { url?: string; action?: string; timeout?: unknown };
    if (args[0] === 'navigate') {
      navUrls.push(payload.url!);
      navTimeouts.push({ browseTimeout: payload.timeout, procTimeout: timeoutMs });
      return { code: 0, stdout: JSON.stringify({ tab: 801 }), stderr: '' };
    }
    if (args[0] === 'eval') {
      const pageNum = navUrls.length;
      return {
        code: 0,
        stdout: JSON.stringify({
          value: {
            url: navUrls.at(-1),
            title: 'Active listings',
            hasGridTable: true,
            hasEmptyState: false,
            nextHref: pageNum === 1 ? 'https://www.ebay.com/sh/lst/active?offset=200&limit=200&sort=timeRemaining' : '',
            rows: [
              {
                itemId: `19800000000${pageNum}`,
                href: `https://www.ebay.com/itm/19800000000${pageNum}`,
                title: `Active eBay Item ${pageNum}`,
                priceText: `$${20 + pageNum}.00`,
                qtyText: '1',
              },
            ],
          },
        }),
        stderr: '',
      };
    }
    if (args[0] === 'tabs' && payload.action === 'close') {
      closed = true;
      return { code: 0, stdout: '{}', stderr: '' };
    }
    throw new Error(`Unexpected ${args[0]}`);
  };
  const res = await listEbayActiveListingsViaBrowse({ bin: '/usr/local/bin/browse', run });
  assert.equal(res.status, 'ok');
  assert.equal(closed, true);
  assert.equal(res.items.length, 2);
  assert.equal(navUrls.length, 2);
  for (const t of navTimeouts) {
    assert.equal(typeof t.browseTimeout, 'number');
    assert.ok((t.browseTimeout as number) < t.procTimeout);
  }

  // Empty state
  const emptyRun: BrowseCommandRunner = async (_bin, args) => {
    if (args[0] === 'navigate') return { code: 0, stdout: JSON.stringify({ tab: 802 }), stderr: '' };
    if (args[0] === 'eval') {
      return {
        code: 0,
        stdout: JSON.stringify({
          value: { url: EBAY_ACTIVE_LISTINGS_URL, title: 'Active listings', hasGridTable: true, hasEmptyState: true, nextHref: '', rows: [] },
        }),
        stderr: '',
      };
    }
    return { code: 0, stdout: '{}', stderr: '' };
  };
  assert.deepEqual(await listEbayActiveListingsViaBrowse({ bin: '/usr/local/bin/browse', run: emptyRun }), { status: 'ok', items: [] });

  // Security gate leaves tab open
  const gateCalls: string[] = [];
  const gateRun: BrowseCommandRunner = async (_bin, args) => {
    gateCalls.push(args[0]!);
    if (args[0] === 'navigate') return { code: 0, stdout: JSON.stringify({ tab: 803 }), stderr: '' };
    return {
      code: 0,
      stdout: JSON.stringify({ value: { url: 'https://www.ebay.com/signin', title: 'Sign in | eBay', bodySnippet: 'Sign in', rows: [] } }),
      stderr: '',
    };
  };
  assert.equal((await listEbayActiveListingsViaBrowse({ bin: '/usr/local/bin/browse', run: gateRun })).status, 'needs_human');
  assert.deepEqual(gateCalls, ['navigate', 'eval']);
});

test('checkEbaySalesViaBrowse aligns navigate timeout below process timeout and recovers from pending navigation', async () => {
  let navBrowseTimeout: unknown;
  let navProcTimeout = 0;
  let evalCount = 0;
  let closed = false;
  const run: BrowseCommandRunner = async (_bin, args, timeoutMs) => {
    if (args[0] === 'navigate') {
      const payload = JSON.parse(args[2]!) as { timeout?: unknown };
      navBrowseTimeout = payload.timeout;
      navProcTimeout = timeoutMs;
      return { code: 0, stdout: JSON.stringify({ tab: 901, pending: true }), stderr: '' };
    }
    if (args[0] === 'eval') {
      evalCount += 1;
      if (evalCount === 1) {
        return {
          code: 0,
          stdout: JSON.stringify({
            value: { url: EBAY_ALL_ORDERS_URL, title: 'Orders', bodySnippet: '', hasOrdersTable: false, hasEmptyState: false, rows: [] },
          }),
          stderr: '',
        };
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          value: {
            url: EBAY_ALL_ORDERS_URL,
            title: 'Orders — eBay Seller Hub',
            bodySnippet: 'All orders (1)',
            hasOrdersTable: true,
            hasEmptyState: false,
            rows: [
              {
                status: 'Shipped',
                rowText: 'Shipped Dec 21',
                dateText: 'Dec 21',
                items: [{ href: 'https://www.ebay.com/itm/198712791371', title: 'Little Tikes Balls' }],
              },
            ],
          },
        }),
        stderr: '',
      };
    }
    if (args[0] === 'tabs') {
      closed = true;
      return { code: 0, stdout: '{}', stderr: '' };
    }
    throw new Error(`Unexpected ${args[0]}`);
  };

  const res = await checkEbaySalesViaBrowse({
    bin: '/usr/local/bin/browse',
    run,
    now: () => new Date('2026-12-22T05:00:00Z'),
  });
  assert.equal(typeof navBrowseTimeout, 'number');
  assert.ok((navBrowseTimeout as number) < navProcTimeout, 'browse navigate timeout must be strictly below process timeout');
  assert.equal(res.status, 'ok');
  assert.equal(res.items.length, 1);
  assert.equal(evalCount, 2);
  assert.equal(closed, true);
});

test('EXTRACT_EBAY_ACTIVE_EXPRESSION and normalizeEbayActiveRows extract SKU from customLabel cell or inline title and strip placeholders', () => {
  const rowWithCell = {
    getAttribute: (name: string) => (name === 'data-id' ? '198829600022' : null),
    querySelector: (selector: string) => {
      if (selector === 'td.shui-dt-column__title a[href*="/itm/"]') {
        return { innerText: 'Jellycat Plush Love Bug', href: 'https://www.ebay.com/itm/198829600022', getAttribute: () => null };
      }
      if (selector === 'td.shui-dt-column__customLabel, td[class*="customLabel"], td[class*="sku"]') {
        return { innerText: 'CL-2026-12-21-ab92bc7b' };
      }
      if (selector === 'td.shui-dt-column__price') return { innerText: '$50.00' };
      if (selector === 'td.shui-dt-column__availableQuantity') return { innerText: '1' };
      return null;
    },
  };
  const rowWithInline = {
    getAttribute: (name: string) => (name === 'data-id' ? '198829600033' : null),
    querySelector: (selector: string) => {
      if (selector === 'td.shui-dt-column__title a[href*="/itm/"]') {
        return { innerText: 'Disney Tigger Wall Hanger', href: 'https://www.ebay.com/itm/198829600033', getAttribute: () => null };
      }
      if (selector === 'td.shui-dt-column__title') {
        return { innerText: 'Disney Tigger Wall Hanger Custom label (SKU): CL-2026-12-21-7234eeb2' };
      }
      if (selector === 'td.shui-dt-column__price') return { innerText: '$18.00' };
      return null;
    },
  };
  const gridTable = {
    querySelectorAll: (selector: string) => (selector === 'tr.grid-row' ? [rowWithCell, rowWithInline] : []),
  };
  const extracted = JSON.parse(
    JSON.stringify(
      vm.runInNewContext(EXTRACT_EBAY_ACTIVE_EXPRESSION, {
        location: { href: EBAY_ACTIVE_LISTINGS_URL },
        document: {
          title: 'Active listings',
          body: { innerText: 'Manage active listings(2)' },
          querySelector: (selector: string) => {
            if (selector === 'table[id*="@grid-table"]') return gridTable;
            if (selector === '.results-count') return { innerText: '(2)' };
            return null;
          },
          querySelectorAll: () => [],
        },
      }),
    ),
  ) as { rows: Array<{ itemId: string; title: string; href: string; priceText: string; qtyText: string; skuText?: string }> };

  assert.equal(extracted.rows[0]!.skuText, 'CL-2026-12-21-ab92bc7b');
  assert.equal(extracted.rows[1]!.skuText, 'CL-2026-12-21-7234eeb2');

  const normalized = normalizeEbayActiveRows([
    ...extracted.rows,
    {
      itemId: '198829600044',
      href: 'https://www.ebay.com/itm/198829600044',
      title: 'Placeholder SKU Item',
      skuText: '--',
      priceText: '$12.00',
    },
    {
      itemId: '198829600055',
      href: 'https://www.ebay.com/itm/198829600055',
      title: 'Add SKU Item',
      skuText: 'Add SKU',
      priceText: '$14.00',
    },
    {
      itemId: '198829600066',
      href: 'https://www.ebay.com/itm/198829600066',
      title: 'Prefixed SKU Item',
      skuText: 'SKU: CL-2026-12-22-900d2333',
      priceText: '$22.00',
    },
  ]);

  assert.equal(normalized[0]!.sku, 'CL-2026-12-21-ab92bc7b');
  assert.equal(normalized[1]!.sku, 'CL-2026-12-21-7234eeb2');
  assert.equal('sku' in normalized[2]!, false);
  assert.equal('sku' in normalized[3]!, false);
  assert.equal(normalized[4]!.sku, 'CL-2026-12-22-900d2333');
});

test('eBay browse readers close unique group on navigate timeout and skip close when disconnected', async () => {
  for (const [fn, prefix] of [
    [checkEbaySalesViaBrowse, 'cl-ebay-sales-'],
    [listEbayActiveListingsViaBrowse, 'cl-ebay-active-'],
  ] as const) {
    const calls: { cmd: string; payload: Record<string, unknown> }[] = [];
    const timeoutRes = await fn({
      bin: '/usr/local/bin/browse',
      run: async (_bin, args) => {
        calls.push({ cmd: args[0]!, payload: JSON.parse(args[2]!) as Record<string, unknown> });
        return { code: 1, stdout: '', stderr: 'timed out' };
      },
    });
    assert.equal(timeoutRes.status, 'error');
    const group = String(calls[0]!.payload['group']);
    assert.ok(group.startsWith(prefix), `expected ${group} to start with ${prefix}`);
    assert.deepEqual(calls[1], { cmd: 'tabs', payload: { action: 'close', group } });

    const discCalls: string[] = [];
    const discRes = await fn({
      bin: '/usr/local/bin/browse',
      run: async (_bin, args) => {
        discCalls.push(args[0]!);
        return { code: 1, stdout: '', stderr: 'Chrome disconnected' };
      },
    });
    assert.equal(discRes.status, 'error');
    assert.deepEqual(discCalls, ['navigate']);
  }
});
