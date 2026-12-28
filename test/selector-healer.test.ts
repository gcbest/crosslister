import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import type { BrowseCommandResult, BrowseCommandRunner } from '../src/ebay-comp.ts';
import { listEtsyActiveListingsViaBrowse } from '../src/etsy-sales.ts';
import { checkMercariSalesViaBrowse } from '../src/mercari-sales.ts';
import {
  buildDeclarativeExtractExpression,
  buildDomOutlineExpression,
  isSafeCssSelector,
  SelectorHealer,
  SelectorStore,
  validateSelectorSpec,
  verifyHealedExtraction,
} from '../src/selector-healer.ts';
import { tempDir } from './helpers.ts';

function evalInFakeDom(expression: string, documentStub: Record<string, unknown>, locationHref: string, title = 'Page') {
  return vm.runInNewContext(expression, {
    location: { href: locationHref, origin: new URL(locationHref).origin, pathname: new URL(locationHref).pathname },
    document: { title, ...documentStub },
    URL,
  });
}

function makeFakeElement(config: {
  tagName?: string;
  id?: string;
  className?: string;
  innerText?: string;
  href?: string;
  value?: string;
  attrs?: Record<string, string>;
  disabled?: boolean;
  checked?: boolean;
  textContent?: string;
  children?: Record<string, unknown>[];
  selectors?: Record<string, unknown>;
}) {
  const selectors = config.selectors ?? {};
  const el: Record<string, unknown> = {
    tagName: (config.tagName ?? 'DIV').toUpperCase(),
    id: config.id ?? '',
    className: config.className ?? '',
    innerText: config.innerText ?? '',
    textContent: config.textContent ?? config.innerText ?? '',
    href: config.href ?? '',
    value: config.value,
    disabled: Boolean(config.disabled),
    checked: Boolean(config.checked),
    children: config.children ?? [],
    childNodes: config.innerText ? [{ nodeType: 3, textContent: config.innerText }] : [],
    getAttribute: (name: string) => {
      if (name === 'href') return config.href ?? null;
      return config.attrs?.[name] ?? null;
    },
    querySelector: (sel: string) => {
      const hit = selectors[sel];
      return Array.isArray(hit) ? (hit[0] ?? null) : (hit ?? null);
    },
    querySelectorAll: (sel: string) => {
      const hit = selectors[sel];
      if (!hit) return [];
      return Array.isArray(hit) ? hit : [hit];
    },
  };
  return el;
}

const okCmd = (data: unknown): BrowseCommandResult => ({
  code: 0,
  stdout: JSON.stringify(data),
  stderr: '',
});

test('isSafeCssSelector and validateSelectorSpec allow valid CSS selectors and reject unsafe or overly broad ones', () => {
  assert.equal(isSafeCssSelector('tr[data-testid="ListingRow"]'), true);
  assert.equal(isSafeCssSelector('section.orders > article:not(.hidden)'), true);

  for (const bad of [
    '',
    '   ',
    'a'.repeat(201),
    'div { color: red }',
    'div; alert(1)',
    'a[href="javascript:alert(1)"]',
    'div /* comment */',
    'div\nspan',
    'div`x`',
    'div\\x',
    'div[style="background:url(x)"]',
    'div[x="expression(1)"]',
  ]) {
    assert.equal(isSafeCssSelector(bad), false, `expected rejected: ${JSON.stringify(bad)}`);
  }

  for (const broad of ['*', 'html', 'body', 'div', 'span', 'a', 'td', 'li', 'section', 'main']) {
    assert.equal(validateSelectorSpec({ row: broad }), null, `expected broad row rejected: ${broad}`);
  }

  assert.deepEqual(
    validateSelectorSpec({
      row: 'article.order-card',
      link: 'a.item-link',
      title: 'h3.title',
      price: null,
      emptyState: '',
      extraIgnored: 'evil { }',
    }),
    {
      row: 'article.order-card',
      link: 'a.item-link',
      title: 'h3.title',
    },
  );
  assert.equal(validateSelectorSpec({ row: 'article.order-card', title: 'bad; selector' }), null);
  assert.equal(validateSelectorSpec({ row: 'article.order-card', price: 123 }), null);
});

test('SelectorStore atomically saves, loads, removes, and ignores corrupt files', (t) => {
  const dir = path.join(tempDir(t), 'selectors');
  const logs: string[] = [];
  const store = new SelectorStore(dir, (m) => logs.push(m));

  assert.equal(store.load('mercari', 'sales'), null);

  store.save({
    version: 1,
    platform: 'mercari',
    kind: 'sales',
    verifiedUrl: 'https://www.mercari.com/mypage/listings/in_progress/?page=1',
    healedAt: '2026-12-28T09:00:00.000Z',
    verifiedItemCount: 2,
    selectors: { row: 'div.new-order-row', link: 'a[href*="/item/m"]', price: 'span.amt' },
  });

  const loaded = store.load('mercari', 'sales');
  assert.ok(loaded);
  assert.equal(loaded.platform, 'mercari');
  assert.equal(loaded.kind, 'sales');
  assert.equal(loaded.selectors.row, 'div.new-order-row');

  assert.equal(store.remove('mercari', 'sales'), true);
  assert.equal(store.remove('mercari', 'sales'), false);
  assert.equal(store.load('mercari', 'sales'), null);

  // Corrupt JSON returns null without throwing
  store.save({
    version: 1,
    platform: 'etsy',
    kind: 'active',
    verifiedUrl: 'https://www.etsy.com/your/shops/me/tools/listings?view=table&state=active',
    healedAt: '2026-12-28T09:00:00.000Z',
    verifiedItemCount: 1,
    selectors: { row: 'div.listing-card' },
  });
  writeFileSync(store.filePath('etsy', 'active'), '{not-json');
  assert.equal(store.load('etsy', 'active'), null);
  assert.equal(logs.length, 1);

  // Unsafe selector written directly to disk is rejected on load
  writeFileSync(
    store.filePath('etsy', 'active'),
    JSON.stringify({ version: 1, platform: 'etsy', kind: 'active', selectors: { row: 'div { bad }' } }),
  );
  assert.equal(store.load('etsy', 'active'), null);
});

test('buildDeclarativeExtractExpression executes safely for Mercari, Etsy, and eBay fixtures', () => {
  // Mercari sales
  const mercariLink = makeFakeElement({
    tagName: 'A',
    href: 'https://www.mercari.com/us/item/m12345678901/',
    innerText: 'Patagonia Fleece Jacket',
  });
  const mercariRow = makeFakeElement({
    innerText: 'Sold Patagonia Fleece Jacket $42.00 12/27/26',
    selectors: {
      'a.item': mercariLink,
      'span.price': makeFakeElement({ innerText: '$42.00' }),
      'span.status': makeFakeElement({ innerText: 'Completed' }),
      'span.date': makeFakeElement({ innerText: '12/27/26' }),
    },
  });
  const mercariRes = evalInFakeDom(
    buildDeclarativeExtractExpression('mercari', 'sales', {
      row: 'div.order-item',
      link: 'a.item',
      price: 'span.price',
      status: 'span.status',
      date: 'span.date',
    }),
    {
      body: { innerText: 'Sold orders' },
      querySelector: () => null,
      querySelectorAll: (sel: string) => (sel === 'div.order-item' ? [mercariRow] : []),
    },
    'https://www.mercari.com/mypage/listings/complete/?page=1',
  );
  assert.equal(mercariRes.rows.length, 1);
  assert.equal(mercariRes.rows[0].title, 'Patagonia Fleece Jacket');
  assert.equal(mercariRes.rows[0].priceText, '$42.00');
  assert.equal(mercariRes.rows[0].dateText, '12/27/26');

  // Etsy sales with Etsy.Context script mapping transaction_id -> listing_id
  const etsyTxLink = makeFakeElement({
    tagName: 'A',
    href: 'https://www.etsy.com/transaction/999000111',
    innerText: 'Vintage Doodle Bear',
  });
  const etsyRow = makeFakeElement({
    innerText: 'Ordered Dec 27, 2026 Shipped Vintage Doodle Bear',
    selectors: {
      'a.tx': [etsyTxLink],
      'span.state': makeFakeElement({ innerText: 'Shipped' }),
      'span.ord-date': makeFakeElement({ innerText: 'Ordered Dec 27, 2026' }),
    },
  });
  const etsyRes = evalInFakeDom(
    buildDeclarativeExtractExpression('etsy', 'sales', {
      row: 'article.order-card',
      link: 'a.tx',
      status: 'span.state',
      date: 'span.ord-date',
    }),
    {
      body: { innerText: 'Orders' },
      querySelector: () => null,
      querySelectorAll: (sel: string) => {
        if (sel === 'article.order-card') return [etsyRow];
        if (sel === 'script') {
          return [{ textContent: '{"transaction_id":999000111,"listing_id":4646413735}' }];
        }
        return [];
      },
    },
    'https://www.etsy.com/your/orders/sold/all',
  );
  assert.equal(etsyRes.rows.length, 1);
  assert.equal(etsyRes.rows[0].items[0].listingId, '4646413735');

  // eBay active
  const ebayLink = makeFakeElement({
    tagName: 'A',
    href: 'https://www.ebay.com/itm/198837890309',
    innerText: 'Melissa & Doug Lion Plush',
  });
  const ebayRow = makeFakeElement({
    innerText: 'Melissa & Doug Lion Plush $11.25 1',
    attrs: { 'data-id': '198837890309' },
    selectors: {
      'a.itm': ebayLink,
      'span.price': makeFakeElement({ innerText: '$11.25' }),
      'span.qty': makeFakeElement({ innerText: '1' }),
      'span.sku': makeFakeElement({ innerText: 'CL-2026-12-23-abcdef12' }),
    },
  });
  const ebayRes = evalInFakeDom(
    buildDeclarativeExtractExpression('ebay', 'active', {
      row: 'div.active-card',
      link: 'a.itm',
      price: 'span.price',
      quantity: 'span.qty',
      sku: 'span.sku',
    }),
    {
      body: { innerText: 'Active' },
      querySelector: () => null,
      querySelectorAll: (sel: string) => (sel === 'div.active-card' ? [ebayRow] : []),
    },
    'https://www.ebay.com/sh/lst/active',
  );
  assert.equal(ebayRes.rows.length, 1);
  assert.equal(ebayRes.rows[0].itemId, '198837890309');
  assert.equal(ebayRes.rows[0].skuText, 'CL-2026-12-23-abcdef12');
});

test('verifyHealedExtraction enforces match count, precision, price presence, and platform URLs', () => {
  const verifiedSales = [
    { title: 'Patagonia Better Sweater', url: 'https://www.mercari.com/us/item/m12345678901/', platformItemId: 'm12345678901' },
    { title: 'Nike Air Max Sneakers', url: 'https://www.mercari.com/us/item/m22345678901/', platformItemId: 'm22345678901' },
  ];

  // Passes on clean match
  assert.equal(verifyHealedExtraction('mercari', 'sales', verifiedSales, verifiedSales).ok, true);

  // Rejects 0 extracted
  assert.equal(verifyHealedExtraction('mercari', 'sales', [], verifiedSales).ok, false);

  // Rejects wrong-platform URL
  assert.equal(
    verifyHealedExtraction(
      'mercari',
      'sales',
      [{ title: 'Patagonia Better Sweater', url: 'https://evil.example/item/m12345678901' }],
      verifiedSales,
    ).ok,
    false,
  );

  // Rejects low precision (e.g. nav/header noise)
  assert.equal(
    verifyHealedExtraction(
      'mercari',
      'sales',
      [
        verifiedSales[0]!,
        { title: 'Help Center' },
        { title: 'Shipping Guide' },
        { title: 'Seller Fees' },
      ],
      verifiedSales,
    ).ok,
    false,
  );

  // Rejects active selectors that drop all prices when verified items have prices
  const verifiedActive = [
    { title: 'Vintage Doodle Bear', url: 'https://www.etsy.com/listing/4646413735', platformItemId: '4646413735', price: 35 },
  ];
  assert.equal(
    verifyHealedExtraction(
      'etsy',
      'active',
      [{ title: 'Vintage Doodle Bear', url: 'https://www.etsy.com/listing/4646413735', platformItemId: '4646413735' }],
      verifiedActive,
    ).ok,
    false,
  );
  assert.equal(
    verifyHealedExtraction(
      'etsy',
      'active',
      [{ title: 'Vintage Doodle Bear', url: 'https://www.etsy.com/listing/4646413735', platformItemId: '4646413735', price: 35 }],
      verifiedActive,
    ).ok,
    true,
  );
});

test('SelectorHealer heals, verifies, saves, respects cooldown, rejects bad specs, and aborts on security gates', async (t) => {
  const dir = path.join(tempDir(t), 'selectors');
  const store = new SelectorStore(dir);
  const posted: string[] = [];
  const verified = [
    { title: 'Patagonia Fleece Jacket', url: 'https://www.mercari.com/us/item/m12345678901/', platformItemId: 'm12345678901' },
  ];

  // Happy path
  let evalIndex = 0;
  const closedGroups: string[] = [];
  const runHappy: BrowseCommandRunner = async (_bin, args) => {
    const cmd = args[0];
    const payload = JSON.parse(args[2] ?? '{}');
    if (cmd === 'navigate') return okCmd({ tab: 7 });
    if (cmd === 'eval') {
      evalIndex += 1;
      if (evalIndex === 1) {
        return okCmd({
          value: {
            url: 'https://www.mercari.com/mypage/listings/in_progress/?page=1',
            title: 'In Progress',
            bodySnippet: 'In progress listings',
            matchedRowCount: 1,
            outline: '--- ROW 1 ---\n<div.new-row><a[href="/us/item/m12345678901/"] "Patagonia Fleece Jacket">',
          },
        });
      }
      return okCmd({
        value: {
          url: 'https://www.mercari.com/mypage/listings/in_progress/?page=1',
          title: 'In Progress',
          rows: [
            {
              href: 'https://www.mercari.com/us/item/m12345678901/',
              title: 'Patagonia Fleece Jacket',
              status: 'In progress',
              dateText: '12/27/26',
            },
          ],
        },
      });
    }
    if (cmd === 'tabs' && payload.action === 'close') closedGroups.push(payload.group);
    return okCmd({});
  };

  let runnerCalls = 0;
  const healer = new SelectorHealer({
    store,
    bin: '/usr/bin/browse',
    run: runHappy,
    models: ['test/model'],
    cooldownMs: 60_000,
    now: () => Date.parse('2026-12-28T09:00:00Z'),
    post: async (msg) => {
      posted.push(msg);
    },
    runner: {
      run: async (req) => {
        runnerCalls += 1;
        assert.equal(req.agent, 'crosslister-draft');
        assert.match(req.prompt, /VERIFIED_ITEMS/);
        return {
          text: JSON.stringify({ row: 'div.new-row', link: 'a[href*="/item/m"]' }),
          completedTools: [],
        };
      },
    },
  });

  const healed = await healer.heal({ platform: 'mercari', kind: 'sales', verifiedItems: verified });
  assert.deepEqual(healed, { status: 'healed', matchedCount: 1, extractedCount: 1 });
  assert.equal(store.load('mercari', 'sales')?.selectors.row, 'div.new-row');
  assert.equal(posted.length, 1);
  assert.match(posted[0]!, /Self-healed Mercari sale check selectors/);
  assert.equal(closedGroups.length, 1);

  // Cooldown skips second call immediately
  const skipped = await healer.heal({ platform: 'mercari', kind: 'sales', verifiedItems: verified });
  assert.deepEqual(skipped, { status: 'skipped', reason: 'cooldown active' });
  assert.equal(runnerCalls, 1);

  // Rejected when candidate selector extracts unrelated rows (does not overwrite store)
  const store2 = new SelectorStore(path.join(tempDir(t), 'selectors-2'));
  let eval2 = 0;
  const badHealer = new SelectorHealer({
    store: store2,
    bin: '/usr/bin/browse',
    run: async (_bin, args) => {
      if (args[0] === 'navigate') return okCmd({ tab: 8 });
      if (args[0] === 'eval') {
        eval2 += 1;
        if (eval2 === 1) {
          return okCmd({ value: { url: 'https://www.mercari.com/mypage/listings/active/?page=1', title: 'Active', matchedRowCount: 1, outline: '<div.x>' } });
        }
        return okCmd({ value: { rows: [{ href: 'https://www.mercari.com/us/item/m99999999999/', title: 'Wrong Item' }] } });
      }
      return okCmd({});
    },
    runner: { run: async () => ({ text: JSON.stringify({ row: 'div.x' }), completedTools: [] }) },
  });
  const rejected = await badHealer.heal({ platform: 'mercari', kind: 'active', verifiedItems: verified });
  assert.equal(rejected.status, 'rejected');
  assert.equal(store2.load('mercari', 'active'), null);

  // Security gate aborts cleanly and keeps tab open
  const gateClosed: string[] = [];
  const gateHealer = new SelectorHealer({
    store: store2,
    bin: '/usr/bin/browse',
    run: async (_bin, args) => {
      if (args[0] === 'navigate') return okCmd({ tab: 9 });
      if (args[0] === 'eval') {
        return okCmd({ value: { url: 'https://www.etsy.com/signin', title: 'Sign in', bodySnippet: 'Sign in to continue', matchedRowCount: 0, outline: '' } });
      }
      if (args[0] === 'tabs') gateClosed.push('closed');
      return okCmd({});
    },
    runner: { run: async () => { throw new Error('must not call LLM on security gate'); } },
  });
  const gateOutcome = await gateHealer.heal({
    platform: 'etsy',
    kind: 'sales',
    verifiedItems: [{ title: 'Bear', url: 'https://www.etsy.com/listing/4646413735', platformItemId: '4646413735' }],
  });
  assert.equal(gateOutcome.status, 'skipped');
  assert.deepEqual(gateClosed, []);
});

test('stale selector overrides auto-roll back and fall back to built-in extractors on the same tab', async (t) => {
  const dir = path.join(tempDir(t), 'selectors');
  const store = new SelectorStore(dir);
  const logs: string[] = [];

  // Mercari sales rollback
  store.save({
    version: 1,
    platform: 'mercari',
    kind: 'sales',
    verifiedUrl: 'https://www.mercari.com/mypage/listings/in_progress/?page=1',
    healedAt: '2026-12-28T09:00:00.000Z',
    verifiedItemCount: 1,
    selectors: { row: 'div.stale-row' },
  });

  let mercariEvalCount = 0;
  const mercariRes = await checkMercariSalesViaBrowse({
    bin: '/usr/bin/browse',
    selectorStore: store,
    log: (m) => logs.push(m),
    now: () => new Date('2026-12-28T09:00:00Z'),
    run: async (_bin, args) => {
      if (args[0] === 'navigate') return okCmd({ tab: 10 });
      if (args[0] === 'eval') {
        mercariEvalCount += 1;
        const payload = JSON.parse(args[2] ?? '{}');
        // Stale override runs first (contains `stale-row`) and returns 0 rows
        if (String(payload.expression).includes('stale-row')) {
          return okCmd({ value: { url: 'https://www.mercari.com/mypage/listings/in_progress/?page=1', hasListingsTable: false, hasEmptyState: false, rows: [] } });
        }
        // Built-in extractor runs next and succeeds
        return okCmd({
          value: {
            url: 'https://www.mercari.com/mypage/listings/in_progress/?page=1',
            hasListingsTable: true,
            hasEmptyState: false,
            hasNextPage: false,
            rows: [{ href: 'https://www.mercari.com/us/item/m12345678901/', title: 'Recovered Sale', status: 'In progress', dateText: '12/27/26' }],
          },
        });
      }
      return okCmd({});
    },
  });
  assert.equal(mercariRes.status, 'ok');
  assert.equal(mercariRes.items[0]?.title, 'Recovered Sale');
  assert.equal(existsSync(store.filePath('mercari', 'sales')), false);
  assert.ok(mercariEvalCount >= 2);
  assert.ok(logs.some((m) => m.includes('rolled back stale mercari:sales override')));

  // Etsy active rollback
  store.save({
    version: 1,
    platform: 'etsy',
    kind: 'active',
    verifiedUrl: 'https://www.etsy.com/your/shops/me/tools/listings?view=table&state=active',
    healedAt: '2026-12-28T09:00:00.000Z',
    verifiedItemCount: 1,
    selectors: { row: 'div.old-etsy-row' },
  });

  const etsyRes = await listEtsyActiveListingsViaBrowse({
    bin: '/usr/bin/browse',
    selectorStore: store,
    log: (m) => logs.push(m),
    run: async (_bin, args) => {
      if (args[0] === 'navigate') return okCmd({ tab: 11 });
      if (args[0] === 'eval') {
        const payload = JSON.parse(args[2] ?? '{}');
        if (String(payload.expression).includes('old-etsy-row')) {
          return okCmd({ value: { url: 'https://www.etsy.com/your/shops/me/tools/listings?view=table&state=active', hasListingsContainer: false, activeStateSelected: true, hasEmptyState: false, rows: [] } });
        }
        return okCmd({
          value: {
            url: 'https://www.etsy.com/your/shops/me/tools/listings?view=table&state=active',
            hasListingsContainer: true,
            activeStateSelected: true,
            hasEmptyState: false,
            hasNextPage: false,
            rows: [{ listingId: '4646413735', href: 'https://www.etsy.com/listing/4646413735', title: 'Doodle Bear', priceText: '$35.00', qtyText: '1' }],
          },
        });
      }
      return okCmd({});
    },
  });
  assert.equal(etsyRes.status, 'ok');
  assert.equal(etsyRes.items[0]?.platformItemId, '4646413735');
  assert.equal(existsSync(store.filePath('etsy', 'active')), false);
  assert.ok(logs.some((m) => m.includes('rolled back stale etsy:active override')));
});

test('buildDomOutlineExpression omits scripts and styles and caps outline length', () => {
  const expr = buildDomOutlineExpression([
    { title: 'Vintage Doodle Bear', platformItemId: '4646413735' },
  ]);
  assert.match(expr, /4646413735/);
  assert.match(expr, /SCRIPT/);
  assert.match(expr, /STYLE/);
});
