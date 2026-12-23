import assert from 'node:assert/strict';
import { test } from 'node:test';
import vm from 'node:vm';
import type { BrowseCommandResult, BrowseCommandRunner } from '../src/ebay-comp.ts';
import {
  checkMercariSalesViaBrowse,
  EXTRACT_MERCARI_LISTINGS_EXPRESSION,
  listMercariActiveListingsViaBrowse,
  MERCARI_ACTIVE_LISTINGS_URL,
  MERCARI_COMPLETE_URL,
  MERCARI_IN_PROGRESS_URL,
  normalizeMercariActiveRows,
  normalizeMercariSoldRows,
  parseMercariDate,
} from '../src/mercari-sales.ts';

test('parseMercariDate handles slash, ISO, relative, and month-day formats', () => {
  const now = new Date('2026-12-22T15:00:00Z');
  assert.equal(parseMercariDate('12/04/26', now), '2026-12-04');
  assert.equal(parseMercariDate('11/29/2026', now), '2026-11-29');
  assert.equal(parseMercariDate('2026-12-20', now), '2026-12-20');
  assert.equal(parseMercariDate('Just now', now), '2026-12-22');
  assert.equal(parseMercariDate('3h ago', now), '2026-12-22');
  assert.equal(parseMercariDate('Yesterday', now), '2026-12-21');
  assert.equal(parseMercariDate('2 days ago', now), '2026-12-20');
  assert.equal(parseMercariDate('Dec 21', now), '2026-12-21');
});

test('normalizeMercariSoldRows filters canceled/refunded/stale rows and deduplicates by m-ID', () => {
  const now = new Date('2026-12-22T15:00:00Z');
  const items = normalizeMercariSoldRows(
    [
      {
        href: 'https://www.mercari.com/us/item/m22605661222/?ref=1',
        title: '2 American Girl Doll Chairs',
        status: 'SOLD',
        dateText: '12/04/26',
      },
      {
        href: 'https://www.mercari.com/us/item/m22605661222/',
        title: 'Duplicate American Girl Doll Chairs',
        status: 'SOLD',
        dateText: '12/04/26',
      },
      {
        href: 'https://www.mercari.com/us/item/m11111111111/',
        title: 'Canceled Order Item',
        status: 'Canceled',
        dateText: '12/15/26',
      },
      {
        href: 'https://www.mercari.com/us/item/m22222222222/',
        title: 'Refunded Order Item',
        status: 'Refunded',
        dateText: '12/15/26',
      },
      {
        href: 'https://www.mercari.com/us/item/m33333333333/',
        title: 'Old Sold Item',
        status: 'SOLD',
        dateText: '11/10/26',
      },
    ],
    now,
  );
  assert.deepEqual(items, [
    {
      title: '2 American Girl Doll Chairs',
      url: 'https://www.mercari.com/us/item/m22605661222/',
      platformItemId: 'm22605661222',
      soldAt: '2026-12-04',
    },
  ]);
});

test('normalizeMercariActiveRows reads input values and dollar prices and deduplicates', () => {
  const items = normalizeMercariActiveRows([
    { href: 'https://www.mercari.com/us/item/m75447415923/', title: 'Lambs & Ivy Giraffe', priceText: '23.99' },
    { href: 'https://www.mercari.com/us/item/m75447415923/?foo=bar', title: 'Duplicate Giraffe', priceText: '23.99' },
    { href: 'https://www.mercari.com/us/item/m26443222822/', title: 'Vintage Tigger Pillow', priceText: '$34.00' },
  ]);
  assert.deepEqual(items, [
    {
      title: 'Lambs & Ivy Giraffe',
      url: 'https://www.mercari.com/us/item/m75447415923/',
      platformItemId: 'm75447415923',
      price: 23.99,
    },
    {
      title: 'Vintage Tigger Pillow',
      url: 'https://www.mercari.com/us/item/m26443222822/',
      platformItemId: 'm26443222822',
      price: 34,
    },
  ]);
});

test('EXTRACT_MERCARI_LISTINGS_EXPRESSION reads active input prices, sold plain-text prices, NextPage, and ZeroListings', () => {
  const activeRow = {
    querySelector: (selector: string) => {
      if (selector === 'th') return null;
      if (selector === 'a[data-testid="ItemLink"]') {
        return { innerText: 'Lambs & Ivy Giraffe Plush', href: 'https://www.mercari.com/us/item/m75447415923/' };
      }
      if (selector === 'input[data-testid="EditItemPriceInput"]') return { value: '23.99' };
      return null;
    },
    querySelectorAll: (selector: string) => (selector === ':scope > td' ? [{ innerText: '' }, { innerText: '$23.99' }] : []),
  };
  const activeRes = JSON.parse(
    JSON.stringify(
      vm.runInNewContext(EXTRACT_MERCARI_LISTINGS_EXPRESSION, {
        location: { href: MERCARI_ACTIVE_LISTINGS_URL },
        document: {
          title: 'My listings | Mercari',
          body: { innerText: 'Active 27' },
          querySelector: (selector: string) => {
            if (selector === 'table[data-testid="Listings"]') {
              return { querySelectorAll: () => [activeRow] };
            }
            if (selector === 'table[data-testid="Listings"], [data-testid="ListingsFilters"]') return {};
            if (selector === 'button[data-testid="NextPage"]') return { disabled: false, getAttribute: () => null };
            return null;
          },
          querySelectorAll: () => [],
        },
      }),
    ),
  ) as { hasListingsTable: boolean; hasNextPage: boolean; rows: Array<{ href: string; title: string; priceText: string }> };

  assert.equal(activeRes.hasListingsTable, true);
  assert.equal(activeRes.hasNextPage, true);
  assert.deepEqual(activeRes.rows[0], {
    href: 'https://www.mercari.com/us/item/m75447415923/',
    title: 'Lambs & Ivy Giraffe Plush',
    priceText: '23.99',
    status: '',
    dateText: '',
  });

  const soldRow = {
    querySelector: (selector: string) => {
      if (selector === 'th') return null;
      if (selector === 'a[data-testid="ItemLink"]') {
        return { innerText: '2 American Girl Doll Chairs', href: 'https://www.mercari.com/us/item/m22605661222/' };
      }
      if (selector === '[data-testid="RowItemWithMeta"]') return { innerText: '2 American Girl Doll Chairs $20.00' };
      if (selector === '[data-testid="ItemStatusDecoration"]') return { innerText: 'SOLD' };
      return null;
    },
    querySelectorAll: (selector: string) =>
      selector === ':scope > td'
        ? [{ innerText: 'SOLD' }, { innerText: '$20.00' }, { innerText: '1' }, { innerText: '2' }, { innerText: '3' }, { innerText: '12/04/26' }]
        : [],
  };
  const soldRes = JSON.parse(
    JSON.stringify(
      vm.runInNewContext(EXTRACT_MERCARI_LISTINGS_EXPRESSION, {
        location: { href: MERCARI_COMPLETE_URL },
        document: {
          title: 'My listings | Mercari',
          body: { innerText: 'Complete 7' },
          querySelector: (selector: string) => {
            if (selector === 'table[data-testid="Listings"]') return { querySelectorAll: () => [soldRow] };
            if (selector === 'table[data-testid="Listings"], [data-testid="ListingsFilters"]') return {};
            return null;
          },
          querySelectorAll: () => [],
        },
      }),
    ),
  ) as { hasListingsTable: boolean; hasNextPage: boolean; rows: Array<{ status: string; dateText: string; priceText: string }> };

  assert.equal(soldRes.hasListingsTable, true);
  assert.equal(soldRes.hasNextPage, false);
  assert.equal(soldRes.rows[0]!.status, 'SOLD');
  assert.equal(soldRes.rows[0]!.dateText, '12/04/26');
  assert.match(soldRes.rows[0]!.priceText, /\$20\.00/);
});

test('checkMercariSalesViaBrowse reads in_progress and complete tabs, closes tab, and leaves tab open on login gate', async () => {
  const navUrls: string[] = [];
  const navTimeouts: { browseTimeout: unknown; procTimeout: number }[] = [];
  let closed = false;
  const run: BrowseCommandRunner = async (_bin, args, timeoutMs): Promise<BrowseCommandResult> => {
    const payload = JSON.parse(args[2]!) as { url?: string; action?: string; timeout?: unknown };
    if (args[0] === 'navigate') {
      navUrls.push(payload.url!);
      navTimeouts.push({ browseTimeout: payload.timeout, procTimeout: timeoutMs });
      return { code: 0, stdout: JSON.stringify({ tab: 601 }), stderr: '' };
    }
    if (args[0] === 'eval') {
      const current = navUrls.at(-1)!;
      if (current === MERCARI_IN_PROGRESS_URL) {
        return {
          code: 0,
          stdout: JSON.stringify({
            value: { url: current, title: 'My listings | Mercari', hasListingsTable: true, hasEmptyState: true, hasNextPage: false, rows: [] },
          }),
          stderr: '',
        };
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          value: {
            url: current,
            title: 'My listings | Mercari',
            hasListingsTable: true,
            hasEmptyState: false,
            hasNextPage: false,
            rows: [
              { href: 'https://www.mercari.com/us/item/m22605661222/', title: 'Doll Chairs', status: 'SOLD', dateText: '12/04/26' },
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
  const res = await checkMercariSalesViaBrowse({
    bin: '/usr/local/bin/browse',
    run,
    now: () => new Date('2026-12-22T15:00:00Z'),
  });
  assert.equal(res.status, 'ok');
  assert.equal(closed, true);
  assert.deepEqual(navUrls, [MERCARI_IN_PROGRESS_URL, MERCARI_COMPLETE_URL]);
  assert.equal(res.items[0]!.platformItemId, 'm22605661222');
  for (const t of navTimeouts) {
    assert.equal(typeof t.browseTimeout, 'number');
    assert.ok((t.browseTimeout as number) < t.procTimeout);
  }

  // Security gate leaves tab open
  const gateCalls: string[] = [];
  const gateRun: BrowseCommandRunner = async (_bin, args) => {
    gateCalls.push(args[0]!);
    if (args[0] === 'navigate') return { code: 0, stdout: JSON.stringify({ tab: 602 }), stderr: '' };
    return {
      code: 0,
      stdout: JSON.stringify({
        value: { url: 'https://www.mercari.com/login/', title: 'Log in | Mercari', bodySnippet: 'Log in to Mercari', rows: [] },
      }),
      stderr: '',
    };
  };
  const gated = await checkMercariSalesViaBrowse({ bin: '/usr/local/bin/browse', run: gateRun });
  assert.equal(gated.status, 'needs_human');
  assert.deepEqual(gateCalls, ['navigate', 'eval']);
});

test('listMercariActiveListingsViaBrowse paginates page 1 -> page 2 and closes tab', async () => {
  const navUrls: string[] = [];
  const navTimeouts: { browseTimeout: unknown; procTimeout: number }[] = [];
  let closed = false;
  const run: BrowseCommandRunner = async (_bin, args, timeoutMs) => {
    const payload = JSON.parse(args[2]!) as { url?: string; action?: string; timeout?: unknown };
    if (args[0] === 'navigate') {
      navUrls.push(payload.url!);
      navTimeouts.push({ browseTimeout: payload.timeout, procTimeout: timeoutMs });
      return { code: 0, stdout: JSON.stringify({ tab: 701 }), stderr: '' };
    }
    if (args[0] === 'eval') {
      const pageNum = navUrls.length;
      return {
        code: 0,
        stdout: JSON.stringify({
          value: {
            url: navUrls.at(-1),
            title: 'My listings | Mercari',
            hasListingsTable: true,
            hasEmptyState: false,
            hasNextPage: pageNum === 1,
            rows: [
              {
                href: `https://www.mercari.com/us/item/m1000000000${pageNum}/`,
                title: `Active Item Page ${pageNum}`,
                priceText: `${10 + pageNum}.00`,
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
  const res = await listMercariActiveListingsViaBrowse({ bin: '/usr/local/bin/browse', run });
  assert.equal(res.status, 'ok');
  assert.equal(closed, true);
  assert.deepEqual(navUrls, [
    'https://www.mercari.com/mypage/listings/active/?page=1',
    'https://www.mercari.com/mypage/listings/active/?page=2',
  ]);
  assert.equal(res.items.length, 2);
  assert.equal(res.items[1]!.price, 12);
  for (const t of navTimeouts) {
    assert.equal(typeof t.browseTimeout, 'number');
    assert.ok((t.browseTimeout as number) < t.procTimeout);
  }
});

test('Mercari browse readers close unique group on navigate timeout and skip close when disconnected', async () => {
  for (const [fn, prefix] of [
    [checkMercariSalesViaBrowse, 'cl-mercari-sales-'],
    [listMercariActiveListingsViaBrowse, 'cl-mercari-active-'],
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
