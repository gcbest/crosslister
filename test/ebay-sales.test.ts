import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import type { BrowseCommandResult, BrowseCommandRunner } from '../src/ebay-comp.ts';
import {
  checkEbaySalesViaBrowse,
  EBAY_ALL_ORDERS_URL,
  EXTRACT_EBAY_ORDERS_EXPRESSION,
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
