import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import type { BrowseCommandResult, BrowseCommandRunner } from '../src/ebay-comp.ts';
import {
  checkEtsySalesViaBrowse,
  ETSY_ACTIVE_LISTINGS_URL,
  ETSY_ORDERS_URL,
  EXTRACT_ETSY_ACTIVE_EXPRESSION,
  EXTRACT_ETSY_ORDERS_EXPRESSION,
  listEtsyActiveListingsViaBrowse,
  normalizeEtsyActiveRows,
  normalizeEtsyOrderRows,
  parseEtsyDate,
} from '../src/etsy-sales.ts';
import type { RawEtsyOrderRow } from '../src/etsy-sales.ts';

test('parseEtsyDate handles Ordered, full, yearless, slash, ISO, and relative dates', () => {
  const decNow = new Date('2026-12-28T15:00:00Z');
  assert.equal(parseEtsyDate('Ordered Dec 19, 2026', decNow), '2026-12-19');
  assert.equal(parseEtsyDate('Ordered Dec 19, 2026 Shipped on Dec 21', decNow), '2026-12-19');
  assert.equal(parseEtsyDate('Ship by Dec 30 Ordered Dec 19, 2026', decNow), '2026-12-19');
  assert.equal(parseEtsyDate('Dec 19, 2026', decNow), '2026-12-19');
  assert.equal(parseEtsyDate('December 7, 2026', decNow), '2026-12-07');
  assert.equal(parseEtsyDate('Dec 1', decNow), '2026-12-01');
  assert.equal(parseEtsyDate('12/19/2026', decNow), '2026-12-19');
  assert.equal(parseEtsyDate('12/19/26', decNow), '2026-12-19');
  assert.equal(parseEtsyDate('2026-12-19', decNow), '2026-12-19');
  assert.equal(parseEtsyDate('Just now', decNow), '2026-12-28');
  assert.equal(parseEtsyDate('Today', decNow), '2026-12-28');
  assert.equal(parseEtsyDate('3h ago', decNow), '2026-12-28');
  assert.equal(parseEtsyDate('Yesterday', decNow), '2026-12-27');
  assert.equal(parseEtsyDate('2 days ago', decNow), '2026-12-26');

  // Year rollover in early January
  const janNow = new Date('2027-01-04T12:00:00Z');
  assert.equal(parseEtsyDate('Dec 29', janNow), '2026-12-29');
  assert.equal(parseEtsyDate('Jan 3', janNow), '2027-01-03');
});

test('normalizeEtsyOrderRows filters excluded/stale orders, canonicalizes URLs/IDs, preserves titles containing Canceled, and caps at 50', () => {
  const now = new Date('2026-12-28T15:00:00Z');
  const rows: RawEtsyOrderRow[] = [
    {
      orderId: '4289722320',
      status: 'Delivered',
      rowText: 'Delivered Ordered Dec 19, 2026 Shipped on Dec 21',
      dateText: 'Ordered Dec 19, 2026',
      items: [
        {
          href: 'https://www.etsy.com/transaction/5363525471',
          listingId: '4635527738',
          transactionId: '5363525471',
          title: 'Vtg Little Tikes Dollhouse Furniture',
        },
      ],
    },
    {
      orderId: '4279197548',
      status: 'Ship by Dec 30 | Partially refunded',
      rowText: 'Ship by Dec 30 Ordered Dec 11, 2026',
      dateText: 'Ordered Dec 11, 2026',
      items: [
        {
          href: 'https://www.etsy.com/listing/4635587700/vintage-popples-plush?ref=orders_manager#top',
          title: 'Vintage White Puffball Popples Plush',
        },
      ],
    },
    {
      orderId: '4271674944',
      status: 'Delivered',
      rowText: 'Delivered Ordered Dec 7, 2026 Vintage Canceled Postage Stamp',
      dateText: 'Ordered Dec 7, 2026',
      items: [
        {
          href: 'https://www.etsy.com/listing/4634010956/vintage-canceled-stamp',
          title: 'Vintage Canceled Postage Stamp',
        },
      ],
    },
    {
      orderId: '4270000001',
      status: 'In transit',
      rowText: 'In transit Ordered Dec 6, 2026',
      dateText: 'Ordered Dec 6, 2026',
      items: [
        {
          href: 'https://www.etsy.com/transaction/5330000001?ref=1',
          transactionId: '5330000001',
          title: 'Unresolved Transaction Only Item',
        },
      ],
    },
    // Excluded statuses
    {
      orderId: '4232458497',
      status: 'Canceled | Fully refunded',
      dateText: 'Ordered Dec 15, 2026',
      items: [{ listingId: '4595264982', title: 'Canceled Bear' }],
    },
    {
      orderId: '4232458498',
      status: 'Cancelled',
      dateText: 'Ordered Dec 15, 2026',
      items: [{ listingId: '4595264983', title: 'Cancelled Bear' }],
    },
    {
      orderId: '4232458499',
      status: 'Refunded',
      dateText: 'Ordered Dec 15, 2026',
      items: [{ listingId: '4595264984', title: 'Refunded Item' }],
    },
    {
      orderId: '4232458500',
      status: 'Not paid',
      dateText: 'Ordered Dec 15, 2026',
      items: [{ listingId: '4595264985', title: 'Not Paid Item' }],
    },
    {
      orderId: '4232458501',
      status: 'Payment processing',
      dateText: 'Ordered Dec 15, 2026',
      items: [{ listingId: '4595264986', title: 'Pending Payment Item' }],
    },
    {
      orderId: '4232458502',
      status: 'Unaccepted offer',
      dateText: 'Ordered Dec 15, 2026',
      items: [{ listingId: '4595264987', title: 'Unaccepted Offer Item' }],
    },
    // Older than 31 days
    {
      orderId: '4200000001',
      status: 'Delivered',
      dateText: 'Ordered Nov 20, 2026',
      items: [{ listingId: '4500000001', title: 'Old Delivered Item' }],
    },
    // Duplicate listing ID
    {
      orderId: '4289722321',
      status: 'Delivered',
      dateText: 'Ordered Dec 20, 2026',
      items: [{ listingId: '4635527738', title: 'Duplicate Little Tikes' }],
    },
    // Bare "Sold Out" badge title ignored
    {
      orderId: '4289722322',
      status: 'Delivered',
      dateText: 'Ordered Dec 20, 2026',
      items: [{ listingId: '4635527799', title: 'Sold Out' }],
    },
    // Per-item excluded status skipped
    {
      orderId: '4289722323',
      status: 'Delivered',
      dateText: 'Ordered Dec 20, 2026',
      items: [{ listingId: '4635527788', title: 'Refunded Line Item', status: 'Fully refunded' }],
    },
  ];

  assert.deepEqual(normalizeEtsyOrderRows(rows, now), [
    {
      title: 'Vtg Little Tikes Dollhouse Furniture',
      url: 'https://www.etsy.com/listing/4635527738',
      platformItemId: '4635527738',
      soldAt: '2026-12-19',
    },
    {
      title: 'Vintage White Puffball Popples Plush',
      url: 'https://www.etsy.com/listing/4635587700',
      platformItemId: '4635587700',
      soldAt: '2026-12-11',
    },
    {
      title: 'Vintage Canceled Postage Stamp',
      url: 'https://www.etsy.com/listing/4634010956',
      platformItemId: '4634010956',
      soldAt: '2026-12-07',
    },
    {
      title: 'Unresolved Transaction Only Item',
      url: 'https://www.etsy.com/transaction/5330000001',
      soldAt: '2026-12-06',
    },
  ]);

  const manyRows: RawEtsyOrderRow[] = Array.from({ length: 60 }, (_, idx) => ({
    orderId: String(4300000000 + idx),
    status: 'Delivered',
    dateText: 'Ordered Dec 25, 2026',
    items: [{ listingId: String(4700000000 + idx), title: `Item ${idx}` }],
  }));
  assert.equal(normalizeEtsyOrderRows(manyRows, now).length, 50);
});

test('normalizeEtsyActiveRows canonicalizes URLs/IDs, parses price/qty, cleans SKUs, and deduplicates', () => {
  const items = normalizeEtsyActiveRows([
    {
      listingId: '4646413735',
      href: 'https://www.etsy.com/listing/4646413735/vintage-1996-doodle-bear?ref=listings_manager_table',
      title: 'Vintage 1996 Doodle Bear',
      priceText: '$20.00 Edit price',
      qtyText: '1 in stock Edit quantity',
      skuText: '---',
    },
    {
      editHref: 'https://www.etsy.com/your/shops/me/listing-editor/edit/4632532622',
      title: 'Vintage Fisher-Price Treehouse',
      priceText: '$1,045.50',
      qtyText: '3 in stock',
      skuText: 'SKU: CL-2026-12-21-ab92bc7b Edit SKU',
    },
    {
      listingId: '4621829033',
      title: 'Strawberry Shortcake Dolls',
      priceText: '18.00',
      qtyText: '2',
      skuText: 'N/A',
    },
    {
      listingId: '4591501786',
      title: 'AmToy Purple Posy Bear',
      priceText: '$70.00',
      qtyText: '1 in stock',
      skuText: '--',
    },
    {
      listingId: '4591501787',
      title: 'Add SKU Item',
      priceText: '$12.00',
      qtyText: '1 in stock',
      skuText: 'Add a SKU',
    },
    {
      listingId: '4591501788',
      title: 'Em Dash Item',
      priceText: '$15.00',
      qtyText: '1 in stock',
      skuText: '—',
    },
    {
      listingId: '4591501789',
      title: 'None SKU Item',
      priceText: '$16.00',
      qtyText: '1 in stock',
      skuText: 'None',
    },
    {
      listingId: '4591501790',
      title: 'Direct SKU Item',
      priceText: '$25.00',
      qtyText: '0 in stock',
      skuText: 'CL-2026-12-22-900d2333',
    },
    // Duplicate ID
    {
      listingId: '4646413735',
      title: 'Duplicate Doodle Bear',
      priceText: '$20.00',
      qtyText: '1 in stock',
    },
  ]);

  assert.deepEqual(items, [
    {
      title: 'Vintage 1996 Doodle Bear',
      url: 'https://www.etsy.com/listing/4646413735',
      platformItemId: '4646413735',
      price: 20,
      quantity: 1,
    },
    {
      title: 'Vintage Fisher-Price Treehouse',
      url: 'https://www.etsy.com/listing/4632532622',
      platformItemId: '4632532622',
      sku: 'CL-2026-12-21-ab92bc7b',
      price: 1045.5,
      quantity: 3,
    },
    {
      title: 'Strawberry Shortcake Dolls',
      url: 'https://www.etsy.com/listing/4621829033',
      platformItemId: '4621829033',
      price: 18,
      quantity: 2,
    },
    {
      title: 'AmToy Purple Posy Bear',
      url: 'https://www.etsy.com/listing/4591501786',
      platformItemId: '4591501786',
      price: 70,
      quantity: 1,
    },
    {
      title: 'Add SKU Item',
      url: 'https://www.etsy.com/listing/4591501787',
      platformItemId: '4591501787',
      price: 12,
      quantity: 1,
    },
    {
      title: 'Em Dash Item',
      url: 'https://www.etsy.com/listing/4591501788',
      platformItemId: '4591501788',
      price: 15,
      quantity: 1,
    },
    {
      title: 'None SKU Item',
      url: 'https://www.etsy.com/listing/4591501789',
      platformItemId: '4591501789',
      price: 16,
      quantity: 1,
    },
    {
      title: 'Direct SKU Item',
      url: 'https://www.etsy.com/listing/4591501790',
      platformItemId: '4591501790',
      sku: 'CL-2026-12-22-900d2333',
      price: 25,
      quantity: 0,
    },
  ]);
});

test('EXTRACT_ETSY_ORDERS_EXPRESSION maps transaction_id to listing_id from script, ignores Sold Out link text, scopes status badges, and reads pagination', () => {
  const mkOrderRow = (opts: {
    orderId: string;
    statusHeading: string;
    headerBadges?: string[];
    dateLine: string;
    items: Array<{ txId: string; title: string; badge?: string }>;
  }) => {
    const flags = opts.items.map((item) => {
      const flagBody = {
        querySelector: (selector: string) =>
          selector === '.break-word' ? { innerText: item.title } : null,
      };
      const flag = {
        querySelector: (selector: string) => {
          if (selector === ':scope > .flag-body') return flagBody;
          // Simulate ancestor .flag-body matching the Sold Out anchor if code forgot :scope
          if (selector === '.flag-body .break-word') return { innerText: 'Sold Out' };
          if (selector === 'img') return { getAttribute: () => item.title };
          return null;
        },
        querySelectorAll: (selector: string) =>
          selector === '.badge, .wt-sem-text-critical'
            ? [{ innerText: item.badge ?? 'Sold Out' }]
            : [],
      };
      const anchor = {
        href: `https://www.etsy.com/transaction/${item.txId}`,
        innerText: 'Sold Out',
        getAttribute: (name: string) => (name === 'title' ? item.title : null),
        querySelector: () => ({ getAttribute: () => item.title }),
        closest: (selector: string) => (selector === '.flag.mt-xs-2' ? flag : null),
      };
      return { flag, anchor };
    });

    const headerBadges = (opts.headerBadges ?? []).map((text) => ({
      innerText: text,
      closest: () => null,
    }));
    const soldOutItemBadge = {
      innerText: 'Sold Out',
      closest: (selector: string) => (selector === '.flag.mt-xs-2' ? {} : null),
    };

    const col4 = {
      innerText: `${opts.statusHeading} ${opts.dateLine} Shipped on Dec 21`,
      querySelectorAll: (selector: string) =>
        selector.includes('wt-text-title-small')
          ? [{ innerText: opts.statusHeading }, { innerText: 'Ship to' }]
          : [],
    };
    const col8 = {
      querySelectorAll: (selector: string) =>
        selector === '.badge, [class*="badge"], .wt-sem-text-critical'
          ? [...headerBadges, soldOutItemBadge]
          : [],
    };
    return {
      innerText: `${opts.statusHeading} ${opts.dateLine} ${opts.items.map((i) => i.title).join(' ')}`,
      querySelector: (selector: string) => {
        if (selector.includes('clg-checkbox')) {
          return { getAttribute: (name: string) => (name === 'name' ? opts.orderId : null), innerText: '' };
        }
        if (selector === '.col-md-4') return col4;
        if (selector === '.col-md-8') return col8;
        return null;
      },
      querySelectorAll: (selector: string) => (selector.includes('/transaction/') ? flags.map((f) => f.anchor) : []),
      closest: () => null,
    };
  };

  const deliveredMultiRow = mkOrderRow({
    orderId: '4289722320',
    statusHeading: 'Delivered',
    dateLine: 'Ordered Dec 19, 2026',
    items: [
      { txId: '5363525471', title: 'Vtg Little Tikes Dollhouse Furniture' },
      { txId: '5363525472', title: 'Vintage Canceled Stamp Lot' },
    ],
  });
  const canceledRow = mkOrderRow({
    orderId: '4232458497',
    statusHeading: 'Canceled',
    headerBadges: ['Fully refunded'],
    dateLine: 'Ordered Dec 14, 2026',
    items: [{ txId: '5291555874', title: 'VTG Clown Teddy Bear' }],
  });

  const scriptPayload = JSON.stringify({
    data: {
      orders_search_limit: 20,
      orders_search: {
        total_count: 25,
        orders: [
          { transactions: [{ transaction_id: 5363525471, listing_id: 4635527738 }, { listing_id: 4635527739, transaction_id: 5363525472 }] },
          { transactions: [{ transaction_id: 5291555874, listing_id: 4595264982 }] },
        ],
      },
    },
  });

  const extracted = JSON.parse(
    JSON.stringify(
      vm.runInNewContext(EXTRACT_ETSY_ORDERS_EXPRESSION, {
        location: { href: ETSY_ORDERS_URL },
        document: {
          title: 'Orders - Etsy',
          body: { innerText: 'Orders' },
          querySelector: (selector: string) =>
            selector.includes('nav[aria-label*="Order"') ? {} : null,
          querySelectorAll: (selector: string) => {
            if (selector === 'script') return [{ textContent: `window.Etsy={};Etsy.Context=${scriptPayload};` }];
            if (selector === '.panel-body-row') return [deliveredMultiRow, canceledRow];
            if (selector.includes('a[rel="next"]')) {
              return [{ href: 'https://www.etsy.com/your/orders/sold/all?page=2', getAttribute: () => null, className: '' }];
            }
            return [];
          },
        },
      }),
    ),
  ) as {
    hasOrdersView: boolean;
    hasNextPage: boolean;
    nextHref: string;
    totalCount: number;
    pageLimit: number;
    rows: RawEtsyOrderRow[];
  };

  assert.equal(extracted.hasOrdersView, true);
  assert.equal(extracted.hasNextPage, true);
  assert.equal(extracted.nextHref, 'https://www.etsy.com/your/orders/sold/all?page=2');
  assert.equal(extracted.totalCount, 25);
  assert.equal(extracted.pageLimit, 20);
  assert.equal(extracted.rows.length, 2);
  assert.equal(extracted.rows[0]!.status, 'Delivered');
  assert.equal(extracted.rows[0]!.dateText, 'Ordered Dec 19, 2026');
  assert.deepEqual(extracted.rows[0]!.items, [
    { href: 'https://www.etsy.com/transaction/5363525471', title: 'Vtg Little Tikes Dollhouse Furniture', listingId: '4635527738', transactionId: '5363525471' },
    { href: 'https://www.etsy.com/transaction/5363525472', title: 'Vintage Canceled Stamp Lot', listingId: '4635527739', transactionId: '5363525472' },
  ]);
  assert.equal(extracted.rows[1]!.status, 'Canceled | Fully refunded');

  const normalized = normalizeEtsyOrderRows(extracted.rows, new Date('2026-12-28T15:00:00Z'));
  assert.deepEqual(normalized, [
    {
      title: 'Vtg Little Tikes Dollhouse Furniture',
      url: 'https://www.etsy.com/listing/4635527738',
      platformItemId: '4635527738',
      soldAt: '2026-12-19',
    },
    {
      title: 'Vintage Canceled Stamp Lot',
      url: 'https://www.etsy.com/listing/4635527739',
      platformItemId: '4635527739',
      soldAt: '2026-12-19',
    },
  ]);

  // Empty orders page
  const emptyExtracted = JSON.parse(
    JSON.stringify(
      vm.runInNewContext(EXTRACT_ETSY_ORDERS_EXPRESSION, {
        location: { href: ETSY_ORDERS_URL },
        document: {
          title: 'Orders - Etsy',
          body: { innerText: 'You’re all caught up! You don’t have any open orders right now.' },
          querySelector: () => ({}),
          querySelectorAll: () => [],
        },
      }),
    ),
  ) as { hasEmptyState: boolean; rows: RawEtsyOrderRow[] };
  assert.equal(emptyExtracted.hasEmptyState, true);
  assert.equal(emptyExtracted.rows.length, 0);
});

test('EXTRACT_ETSY_ACTIVE_EXPRESSION supports table rows, grid card fallback, empty state, and non-active radio detection', () => {
  const rowPlaceholderSku = {
    querySelector: (selector: string) => {
      if (selector === '.listing-row-title a[href]') {
        return {
          innerText: 'Vintage 1996 Doodle Bear',
          href: 'https://www.etsy.com/your/shops/me/listing-editor/edit/4646413735',
          getAttribute: () => null,
        };
      }
      if (selector === 'a[href*="/listing/"]') {
        return {
          href: 'https://www.etsy.com/listing/4646413735/vintage-doodle-bear?ref=listings_manager_table',
          getAttribute: () => null,
        };
      }
      if (selector === '[data-testid="stock-cell"]') return { innerText: '1 in stock' };
      if (selector === '[data-testid="price-link"] #nondgp-price, [data-testid="price-link"] .display-table-cell') {
        return { innerText: '$20.00' };
      }
      if (selector === '[data-testid="sku-link"] .sku-table-row, [data-testid="sku-cell"]') {
        return { innerText: '---' };
      }
      if (selector === '[data-testid="sku-link"]') return { innerText: '--- Edit SKU' };
      return null;
    },
  };
  const rowWithSku = {
    querySelector: (selector: string) => {
      if (selector === '.listing-row-title a[href]') {
        return {
          innerText: 'Vintage Fisher-Price Treehouse',
          href: 'https://www.etsy.com/your/shops/me/listing-editor/edit/4632532622',
          getAttribute: () => null,
        };
      }
      if (selector === '[data-testid="stock-link"]') return { innerText: '2 in stock Edit quantity' };
      if (selector === '[data-testid="price-link"]') return { innerText: '$45.00 Edit price' };
      if (selector === '[data-testid="sku-link"]') return { innerText: 'CL-2026-12-21-ab92bc7b Edit SKU' };
      return null;
    },
  };

  const tableRes = JSON.parse(
    JSON.stringify(
      vm.runInNewContext(EXTRACT_ETSY_ACTIVE_EXPRESSION, {
        location: { href: ETSY_ACTIVE_LISTINGS_URL },
        document: {
          title: 'Listings - Etsy',
          body: { innerText: 'Active 2' },
          querySelector: (selector: string) => (selector.includes('.listing-editor-table') ? {} : null),
          querySelectorAll: (selector: string) => {
            if (selector === 'input[name="item_status"]') {
              return [
                { value: 'active', checked: true, closest: () => ({ innerText: 'Active2' }) },
                { value: 'draft', checked: false, closest: () => ({ innerText: 'Draft1' }) },
              ];
            }
            if (selector === '.listing-row') return [rowPlaceholderSku, rowWithSku];
            return [];
          },
        },
      }),
    ),
  ) as { activeStateSelected: boolean; hasEmptyState: boolean; rows: Array<Record<string, unknown>> };

  assert.equal(tableRes.activeStateSelected, true);
  assert.equal(tableRes.hasEmptyState, false);
  assert.deepEqual(normalizeEtsyActiveRows(tableRes.rows), [
    {
      title: 'Vintage 1996 Doodle Bear',
      url: 'https://www.etsy.com/listing/4646413735',
      platformItemId: '4646413735',
      price: 20,
      quantity: 1,
    },
    {
      title: 'Vintage Fisher-Price Treehouse',
      url: 'https://www.etsy.com/listing/4632532622',
      platformItemId: '4632532622',
      sku: 'CL-2026-12-21-ab92bc7b',
      price: 45,
      quantity: 2,
    },
  ]);

  // Grid card fallback
  const card = {
    innerText: 'Vintage Doodle Bear 1 in stock $20.00 Expires Apr 23, 2027',
    querySelector: (selector: string) => {
      if (selector === 'a[href*="/listing-editor/edit/"]') {
        return {
          href: 'https://www.etsy.com/your/shops/me/listing-editor/edit/4646413735',
          innerText: 'Vintage Doodle Bear 1 in stock $20.00 Expires Apr 23, 2027',
          getAttribute: () => null,
        };
      }
      return null;
    },
  };
  const gridRes = JSON.parse(
    JSON.stringify(
      vm.runInNewContext(EXTRACT_ETSY_ACTIVE_EXPRESSION, {
        location: { href: 'https://www.etsy.com/your/shops/me/tools/listings?view=grid' },
        document: {
          title: 'Listings - Etsy',
          body: { innerText: 'Active 1' },
          querySelector: () => null,
          querySelectorAll: (selector: string) => (selector === '.card' ? [card] : []),
        },
      }),
    ),
  ) as { rows: Array<Record<string, unknown>> };
  assert.deepEqual(normalizeEtsyActiveRows(gridRes.rows), [
    {
      title: 'Vintage Doodle Bear',
      url: 'https://www.etsy.com/listing/4646413735',
      platformItemId: '4646413735',
      price: 20,
      quantity: 1,
    },
  ]);

  // Empty state + non-active radio detection
  const emptyRes = JSON.parse(
    JSON.stringify(
      vm.runInNewContext(EXTRACT_ETSY_ACTIVE_EXPRESSION, {
        location: { href: ETSY_ACTIVE_LISTINGS_URL },
        document: {
          title: 'Listings - Etsy',
          body: { innerText: 'No listings matched these filters.' },
          querySelector: () => ({}),
          querySelectorAll: (selector: string) =>
            selector === 'input[name="item_status"]'
              ? [
                  { value: 'active', checked: true, closest: () => ({ innerText: 'Active0' }) },
                  { value: 'draft', checked: false, closest: () => ({ innerText: 'Draft2' }) },
                ]
              : [],
        },
      }),
    ),
  ) as { hasEmptyState: boolean; activeStateSelected: boolean };
  assert.equal(emptyRes.hasEmptyState, true);
  assert.equal(emptyRes.activeStateSelected, true);

  const wrongFilterRes = JSON.parse(
    JSON.stringify(
      vm.runInNewContext(EXTRACT_ETSY_ACTIVE_EXPRESSION, {
        location: { href: 'https://www.etsy.com/your/shops/me/tools/listings?view=table&state=draft' },
        document: {
          title: 'Listings - Etsy',
          body: { innerText: 'Draft 2' },
          querySelector: () => ({}),
          querySelectorAll: (selector: string) =>
            selector === 'input[name="item_status"]'
              ? [
                  { value: 'active', checked: false, closest: () => ({ innerText: 'Active4' }) },
                  { value: 'draft', checked: true, closest: () => ({ innerText: 'Draft2' }) },
                ]
              : [],
        },
      }),
    ),
  ) as { activeStateSelected: boolean };
  assert.equal(wrongFilterRes.activeStateSelected, false);
});

test('checkEtsySalesViaBrowse paginates, stops on stale page, recovers from pending, handles empty/gates/errors, and cleans tabs', async () => {
  const navUrls: string[] = [];
  const navTimeouts: { browseTimeout: unknown; procTimeout: number }[] = [];
  let closed = false;
  let evalCount = 0;

  const run: BrowseCommandRunner = async (_bin, args, timeoutMs): Promise<BrowseCommandResult> => {
    const payload = JSON.parse(args[2]!) as { url?: string; action?: string; timeout?: unknown };
    if (args[0] === 'navigate') {
      navUrls.push(payload.url!);
      navTimeouts.push({ browseTimeout: payload.timeout, procTimeout: timeoutMs });
      return { code: 0, stdout: JSON.stringify({ tab: 401, ...(navUrls.length === 1 ? { pending: true } : {}) }), stderr: '' };
    }
    if (args[0] === 'eval') {
      evalCount += 1;
      if (evalCount === 1) {
        // Initial unhydrated response triggers retry
        return {
          code: 0,
          stdout: JSON.stringify({
            value: { url: ETSY_ORDERS_URL, title: 'Orders', bodySnippet: '', hasOrdersView: false, hasEmptyState: false, rows: [] },
          }),
          stderr: '',
        };
      }
      if (navUrls.length === 1) {
        return {
          code: 0,
          stdout: JSON.stringify({
            value: {
              url: ETSY_ORDERS_URL,
              title: 'Orders - Etsy',
              hasOrdersView: true,
              hasEmptyState: false,
              hasNextPage: true,
              totalCount: 60,
              pageLimit: 20,
              rows: [
                {
                  orderId: '4289722320',
                  status: 'Delivered',
                  dateText: 'Ordered Dec 19, 2026',
                  items: [{ listingId: '4635527738', title: 'Recent Item' }],
                },
              ],
            },
          }),
          stderr: '',
        };
      }
      // Page 2 is all older than 31 days -> stops before page 3
      return {
        code: 0,
        stdout: JSON.stringify({
          value: {
            url: `${ETSY_ORDERS_URL}?page=2`,
            title: 'Orders - Etsy',
            hasOrdersView: true,
            hasEmptyState: false,
            hasNextPage: true,
            totalCount: 60,
            pageLimit: 20,
            rows: [
              {
                orderId: '4200000001',
                status: 'Delivered',
                dateText: 'Ordered Nov 10, 2026',
                items: [{ listingId: '4500000001', title: 'Stale Item' }],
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

  const res = await checkEtsySalesViaBrowse({
    bin: '/usr/local/bin/browse',
    run,
    now: () => new Date('2026-12-28T15:00:00Z'),
  });
  assert.equal(res.status, 'ok');
  assert.equal(closed, true);
  assert.deepEqual(navUrls, [ETSY_ORDERS_URL, `${ETSY_ORDERS_URL}?page=2`]);
  assert.equal(evalCount, 3);
  assert.deepEqual(res.items, [
    {
      title: 'Recent Item',
      url: 'https://www.etsy.com/listing/4635527738',
      platformItemId: '4635527738',
      soldAt: '2026-12-19',
    },
  ]);
  for (const t of navTimeouts) {
    assert.equal(typeof t.browseTimeout, 'number');
    assert.ok((t.browseTimeout as number) < t.procTimeout);
  }

  // Empty state returns ok with []
  let emptyClosed = false;
  const emptyRes = await checkEtsySalesViaBrowse({
    bin: '/usr/local/bin/browse',
    run: async (_bin, args) => {
      if (args[0] === 'navigate') return { code: 0, stdout: JSON.stringify({ tab: 402 }), stderr: '' };
      if (args[0] === 'eval') {
        return {
          code: 0,
          stdout: JSON.stringify({
            value: { url: ETSY_ORDERS_URL, title: 'Orders - Etsy', hasOrdersView: true, hasEmptyState: true, rows: [] },
          }),
          stderr: '',
        };
      }
      emptyClosed = true;
      return { code: 0, stdout: '{}', stderr: '' };
    },
  });
  assert.deepEqual(emptyRes, { status: 'ok', items: [] });
  assert.equal(emptyClosed, true);

  // Security / DataDome gate leaves tab open
  for (const gatePage of [
    { url: 'https://www.etsy.com/signin?from_page=orders', title: 'Sign in - Etsy', bodySnippet: 'Sign in to continue', rows: [] },
    { url: 'https://geo.captcha-delivery.com/captcha/', title: 'etsy.com', bodySnippet: 'Slide right to complete the puzzle', rows: [] },
  ]) {
    const calls: string[] = [];
    const gated = await checkEtsySalesViaBrowse({
      bin: '/usr/local/bin/browse',
      run: async (_bin, args) => {
        calls.push(args[0]!);
        if (args[0] === 'navigate') return { code: 0, stdout: JSON.stringify({ tab: 403 }), stderr: '' };
        return { code: 0, stdout: JSON.stringify({ value: gatePage }), stderr: '' };
      },
    });
    assert.equal(gated.status, 'needs_human');
    assert.deepEqual(calls, ['navigate', 'eval']);
  }

  // Unreadable DOM without empty state returns error and closes tab
  let badClosed = false;
  const badRes = await checkEtsySalesViaBrowse({
    bin: '/usr/local/bin/browse',
    run: async (_bin, args) => {
      if (args[0] === 'navigate') return { code: 0, stdout: JSON.stringify({ tab: 404 }), stderr: '' };
      if (args[0] === 'eval') {
        return {
          code: 0,
          stdout: JSON.stringify({
            value: { url: ETSY_ORDERS_URL, title: 'Orders - Etsy', bodySnippet: 'Something unexpected', hasOrdersView: false, hasEmptyState: false, rows: [] },
          }),
          stderr: '',
        };
      }
      badClosed = true;
      return { code: 0, stdout: '{}', stderr: '' };
    },
  });
  assert.equal(badRes.status, 'error');
  assert.equal(badClosed, true);

  // Missing browse bin
  const missingBin = await checkEtsySalesViaBrowse({ bin: '' });
  assert.equal(missingBin.status, 'error');
  assert.match(missingBin.detail ?? '', /not installed/i);
});

test('listEtsyActiveListingsViaBrowse paginates via nextHref and hasNextPage, rejects non-active filter, handles empty/gates, and closes tab', async () => {
  // nextHref pagination
  const navUrls1: string[] = [];
  let closed1 = false;
  const res1 = await listEtsyActiveListingsViaBrowse({
    bin: '/usr/local/bin/browse',
    run: async (_bin, args, timeoutMs) => {
      const payload = JSON.parse(args[2]!) as { url?: string; action?: string; timeout?: unknown };
      if (args[0] === 'navigate') {
        navUrls1.push(payload.url!);
        assert.ok((payload.timeout as number) < timeoutMs);
        return { code: 0, stdout: JSON.stringify({ tab: 501 }), stderr: '' };
      }
      if (args[0] === 'eval') {
        const pageNum = navUrls1.length;
        return {
          code: 0,
          stdout: JSON.stringify({
            value: {
              url: navUrls1.at(-1),
              title: 'Listings - Etsy',
              hasListingsContainer: true,
              activeStateSelected: true,
              hasEmptyState: false,
              nextHref: pageNum === 1 ? 'https://www.etsy.com/your/shops/me/tools/listings?view=table&state=active&page=2' : undefined,
              hasNextPage: pageNum === 1,
              rows: [
                {
                  listingId: `464000000${pageNum}`,
                  title: `Active Etsy Item ${pageNum}`,
                  priceText: `$${15 + pageNum}.00`,
                  qtyText: '1 in stock',
                  skuText: pageNum === 1 ? 'CL-2026-12-28-aaaabbbb' : '---',
                },
              ],
            },
          }),
          stderr: '',
        };
      }
      if (args[0] === 'tabs' && payload.action === 'close') {
        closed1 = true;
        return { code: 0, stdout: '{}', stderr: '' };
      }
      throw new Error(`Unexpected ${args[0]}`);
    },
  });
  assert.equal(res1.status, 'ok');
  assert.equal(closed1, true);
  assert.equal(navUrls1.length, 2);
  assert.deepEqual(res1.items, [
    {
      title: 'Active Etsy Item 1',
      url: 'https://www.etsy.com/listing/4640000001',
      platformItemId: '4640000001',
      sku: 'CL-2026-12-28-aaaabbbb',
      price: 16,
      quantity: 1,
    },
    {
      title: 'Active Etsy Item 2',
      url: 'https://www.etsy.com/listing/4640000002',
      platformItemId: '4640000002',
      price: 17,
      quantity: 1,
    },
  ]);

  // hasNextPage fallback (?page=2)
  const navUrls2: string[] = [];
  const res2 = await listEtsyActiveListingsViaBrowse({
    bin: '/usr/local/bin/browse',
    run: async (_bin, args) => {
      const payload = JSON.parse(args[2]!) as { url?: string };
      if (args[0] === 'navigate') {
        navUrls2.push(payload.url!);
        return { code: 0, stdout: JSON.stringify({ tab: 502 }), stderr: '' };
      }
      if (args[0] === 'eval') {
        const pageNum = navUrls2.length;
        return {
          code: 0,
          stdout: JSON.stringify({
            value: {
              url: navUrls2.at(-1),
              title: 'Listings - Etsy',
              hasListingsContainer: true,
              activeStateSelected: true,
              hasEmptyState: false,
              hasNextPage: pageNum === 1,
              rows: [{ listingId: `465000000${pageNum}`, title: `Page ${pageNum} Item`, priceText: '$10.00', qtyText: '1 in stock' }],
            },
          }),
          stderr: '',
        };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    },
  });
  assert.equal(res2.status, 'ok');
  assert.deepEqual(navUrls2, [ETSY_ACTIVE_LISTINGS_URL, `${ETSY_ACTIVE_LISTINGS_URL}&page=2`]);
  assert.equal(res2.items.length, 2);

  // activeStateSelected: false returns error and closes tab
  let wrongStateClosed = false;
  const wrongStateRes = await listEtsyActiveListingsViaBrowse({
    bin: '/usr/local/bin/browse',
    run: async (_bin, args) => {
      if (args[0] === 'navigate') return { code: 0, stdout: JSON.stringify({ tab: 503 }), stderr: '' };
      if (args[0] === 'eval') {
        return {
          code: 0,
          stdout: JSON.stringify({
            value: {
              url: ETSY_ACTIVE_LISTINGS_URL,
              title: 'Listings - Etsy',
              hasListingsContainer: true,
              activeStateSelected: false,
              hasEmptyState: false,
              rows: [{ listingId: '4660000001', title: 'Draft Item' }],
            },
          }),
          stderr: '',
        };
      }
      wrongStateClosed = true;
      return { code: 0, stdout: '{}', stderr: '' };
    },
  });
  assert.equal(wrongStateRes.status, 'error');
  assert.equal(wrongStateClosed, true);

  // Empty state returns ok with []
  const emptyRes = await listEtsyActiveListingsViaBrowse({
    bin: '/usr/local/bin/browse',
    run: async (_bin, args) => {
      if (args[0] === 'navigate') return { code: 0, stdout: JSON.stringify({ tab: 504 }), stderr: '' };
      if (args[0] === 'eval') {
        return {
          code: 0,
          stdout: JSON.stringify({
            value: { url: ETSY_ACTIVE_LISTINGS_URL, title: 'Listings - Etsy', hasListingsContainer: true, activeStateSelected: true, hasEmptyState: true, rows: [] },
          }),
          stderr: '',
        };
      }
      return { code: 0, stdout: '{}', stderr: '' };
    },
  });
  assert.deepEqual(emptyRes, { status: 'ok', items: [] });

  // Security gate leaves tab open
  const gateCalls: string[] = [];
  const gated = await listEtsyActiveListingsViaBrowse({
    bin: '/usr/local/bin/browse',
    run: async (_bin, args) => {
      gateCalls.push(args[0]!);
      if (args[0] === 'navigate') return { code: 0, stdout: JSON.stringify({ tab: 505 }), stderr: '' };
      return {
        code: 0,
        stdout: JSON.stringify({
          value: { url: 'https://www.etsy.com/signin', title: 'Sign in - Etsy', bodySnippet: 'Sign in', rows: [] },
        }),
        stderr: '',
      };
    },
  });
  assert.equal(gated.status, 'needs_human');
  assert.deepEqual(gateCalls, ['navigate', 'eval']);
});

test('Etsy browse readers close unique group on navigate timeout and skip close when disconnected', async () => {
  for (const [fn, prefix] of [
    [checkEtsySalesViaBrowse, 'cl-etsy-sales-'],
    [listEtsyActiveListingsViaBrowse, 'cl-etsy-active-'],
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
        return { code: 1, stdout: '', stderr: 'browser not connected' };
      },
    });
    assert.equal(discRes.status, 'error');
    assert.deepEqual(discCalls, ['navigate']);
  }
});
