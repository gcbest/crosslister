import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  detectSecurityGate,
  findEbaySoldCompViaBrowse,
  normalizeEbaySearchCards,
  parseEbaySoldDate,
} from '../src/ebay-comp.ts';
import type { BrowseCommandResult, BrowseCommandRunner, RawEbaySearchCard } from '../src/ebay-comp.ts';
import { buildCompSearchQueries } from '../src/prompts.ts';
import { DRAFT } from './helpers.ts';

test('buildCompSearchQueries produces concise primary and broad fallback queries', () => {
  const queries = buildCompSearchQueries({
    title: 'Squishmallows Blue Axolotl Plush with Flower Crown Sparkle Belly',
    brand: 'Squishmallows',
  });
  assert.deepEqual(queries, [
    'Squishmallows Blue Axolotl Plush Flower Crown',
    'Squishmallows Blue Axolotl Plush',
  ]);

  const short = buildCompSearchQueries({ title: 'Better Sweater Jacket', brand: 'Patagonia' });
  assert.deepEqual(short, ['Patagonia Better Sweater Jacket']);
});

test('parseEbaySoldDate parses eBay captions and ISO dates', () => {
  assert.equal(parseEbaySoldDate('Sold Nov 5, 2026'), '2026-11-05');
  assert.equal(parseEbaySoldDate('Sold Oct 22, 2026'), '2026-10-22');
  assert.equal(parseEbaySoldDate('Sold 2026-12-01'), '2026-12-01');
  assert.equal(parseEbaySoldDate('Ended Dec 4'), undefined);
});

test('normalizeEbaySearchCards filters non-eBay/placeholder/unsold/lot/parts cards and ranks best matches first', () => {
  const cards: RawEbaySearchCard[] = [
    // eBay placeholder card (6-digit dummy ID)
    { href: 'https://ebay.com/itm/123456?x=1', title: 'Shop on eBay', price: '$20.00', caption: 'Sold Dec 1, 2026' },
    // Non-eBay URL
    { href: 'https://www.mercari.com/us/item/m12345678901/', title: 'Patagonia Better Sweater', price: '$40', caption: 'Sold Dec 1, 2026' },
    // Unsold / ended without Sold caption
    { href: 'https://www.ebay.com/itm/111111111111', title: 'Patagonia Better Sweater Navy', price: '$40', caption: 'Ended Dec 1, 2026' },
    // Multi-item lot skipped
    { href: 'https://www.ebay.com/itm/222222222222', title: 'Lot of 3 Patagonia Better Sweater Fleece Jackets', price: '$90', caption: 'Sold Dec 2, 2026' },
    // For parts skipped
    { href: 'https://www.ebay.com/itm/333333333333', title: 'Patagonia Better Sweater Fleece', subtitle: 'For parts or not working', price: '$10', caption: 'Sold Dec 3, 2026' },
    // Fewer-words weaker match
    { href: 'https://www.ebay.com/itm/444444444444?trk=abc', title: 'Patagonia Fleece Vest Red\nOpens in a new window or tab', subtitle: 'Pre-Owned', price: '$32.00', caption: 'Sold Dec 10, 2026', shipping: '+$6.50 delivery', exact: false },
    // Exact strong match
    { href: 'https://www.ebay.com/itm/555555555555?itmmeta=xyz', title: 'Patagonia Better Sweater Fleece Jacket Mens Navy L\nOpens in a new window or tab', subtitle: 'Pre-Owned', price: '$48.00', caption: 'Sold Dec 12, 2026', shipping: 'Free delivery', exact: true },
    // Duplicate item ID
    { href: 'https://www.ebay.com/itm/555555555555?other=1', title: 'Patagonia Better Sweater Fleece Jacket Mens Navy L', subtitle: 'Pre-Owned', price: '$48.00', caption: 'Sold Dec 12, 2026', exact: true },
  ];

  const normalized = normalizeEbaySearchCards(cards, DRAFT);
  assert.equal(normalized.length, 2);
  assert.deepEqual(normalized[0], {
    platform: 'ebay',
    url: 'https://www.ebay.com/itm/555555555555',
    platformItemId: '555555555555',
    title: 'Patagonia Better Sweater Fleece Jacket Mens Navy L',
    price: 48,
    soldAt: '2026-12-12',
    condition: 'Good',
    conditionText: 'Pre-Owned',
    shippingNote: 'Free delivery',
  });
  assert.equal(normalized[1]!.platformItemId, '444444444444');
});

test('detectSecurityGate flags CAPTCHA/login pages and ignores normal sold results', () => {
  assert.ok(detectSecurityGate({ url: 'https://www.ebay.com/splashui/captcha', title: 'Security Measure', cards: [] }));
  assert.ok(detectSecurityGate({ url: 'https://www.ebay.com/sch/i.html', title: 'Pardon Our Interruption...', bodySnippet: 'Please verify yourself', cards: [] }));
  assert.equal(
    detectSecurityGate({
      url: 'https://www.ebay.com/sch/i.html?_nkw=jacket',
      title: 'jacket for sale | eBay',
      bodySnippet: '12 results',
      cards: [{ href: 'https://www.ebay.com/itm/123456789012' }],
    }),
    undefined,
  );
});

test('findEbaySoldCompViaBrowse navigates eBay-only tab, extracts sold comps, broadens when sparse, and closes tab', async () => {
  const calls: { args: string[] }[] = [];
  let evalCount = 0;
  const run: BrowseCommandRunner = async (_bin, args): Promise<BrowseCommandResult> => {
    calls.push({ args });
    const cmd = args[0];
    if (cmd === 'navigate') {
      return { code: 0, stdout: JSON.stringify({ tab: 777, navigated: true }), stderr: '' };
    }
    if (cmd === 'eval') {
      evalCount += 1;
      if (evalCount === 1) {
        // Primary search returns only 1 card -> triggers broad fallback in the SAME tab
        return {
          code: 0,
          stdout: JSON.stringify({
            value: {
              url: 'https://www.ebay.com/sch/i.html',
              title: 'eBay search',
              cards: [
                {
                  href: 'https://www.ebay.com/itm/197763601643?skw=x',
                  title: 'Patagonia Better Sweater Fleece Jacket Navy\nOpens in a new window or tab',
                  subtitle: 'Pre-Owned',
                  price: '$46.00',
                  caption: 'Sold Dec 15, 2026',
                  shipping: '+$7.99 delivery',
                  exact: true,
                },
              ],
            },
          }),
          stderr: '',
        };
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          value: {
            url: 'https://www.ebay.com/sch/i.html',
            title: 'eBay search',
            cards: [
              {
                href: 'https://www.ebay.com/itm/326689586325?skw=y',
                title: 'Patagonia Better Sweater Quarter Zip Fleece Mens',
                subtitle: 'Pre-Owned',
                price: '$42.00',
                caption: 'Sold Dec 14, 2026',
                shipping: 'Free delivery',
                exact: true,
              },
            ],
          },
        }),
        stderr: '',
      };
    }
    if (cmd === 'tabs') {
      return { code: 0, stdout: JSON.stringify({ closed: [777] }), stderr: '' };
    }
    throw new Error(`Unexpected command ${cmd}`);
  };

  const result = await findEbaySoldCompViaBrowse(DRAFT, '', { bin: '/usr/local/bin/browse', run });
  assert.equal(result.status, 'found');
  assert.equal(result.comp?.url, 'https://www.ebay.com/itm/197763601643');
  assert.equal(result.candidates?.length, 2);

  // First navigate restricts origins strictly to eBay
  const firstNav = JSON.parse(calls[0]!.args[2]!) as { allowedOrigins?: string[]; url: string };
  assert.deepEqual(firstNav.allowedOrigins, ['ebay.com', '*.ebay.com', 'www.ebay.com']);
  assert.match(firstNav.url, /LH_Sold=1/);
  // Second navigate reuses tab 777
  const secondNav = JSON.parse(calls[2]!.args[2]!) as { tab?: number };
  assert.equal(secondNav.tab, 777);
  // Tab was closed in finally
  assert.equal(calls.at(-1)!.args[0], 'tabs');
  assert.deepEqual(JSON.parse(calls.at(-1)!.args[2]!), { action: 'close', tab: 777 });
});

test('findEbaySoldCompViaBrowse leaves tab open on security gate (needs_human)', async () => {
  const calls: string[] = [];
  const run: BrowseCommandRunner = async (_bin, args): Promise<BrowseCommandResult> => {
    calls.push(args[0]!);
    if (args[0] === 'navigate') return { code: 0, stdout: JSON.stringify({ tab: 888 }), stderr: '' };
    if (args[0] === 'eval') {
      return {
        code: 0,
        stdout: JSON.stringify({
          value: {
            url: 'https://www.ebay.com/splashui/captcha',
            title: 'Pardon Our Interruption',
            bodySnippet: 'Please verify yourself to continue',
            cards: [],
          },
        }),
        stderr: '',
      };
    }
    return { code: 0, stdout: '{}', stderr: '' };
  };

  const result = await findEbaySoldCompViaBrowse(DRAFT, '', { bin: '/usr/local/bin/browse', run });
  assert.equal(result.status, 'needs_human');
  assert.deepEqual(calls, ['navigate', 'eval'], 'tab is left open for the user on needs_human');
});

test('findEbaySoldCompViaBrowse closes unique run group on navigate timeout and skips close when disconnected', async () => {
  const timeoutCalls: { cmd: string; payload: Record<string, unknown> }[] = [];
  const timeoutRun: BrowseCommandRunner = async (_bin, args) => {
    timeoutCalls.push({ cmd: args[0]!, payload: JSON.parse(args[2]!) as Record<string, unknown> });
    return { code: 1, stdout: '', stderr: 'timed out' };
  };
  const timeoutRes = await findEbaySoldCompViaBrowse(DRAFT, '', { bin: '/usr/local/bin/browse', run: timeoutRun });
  assert.equal(timeoutRes.status, 'error');
  const group = timeoutCalls[0]!.payload['group'];
  assert.match(String(group), /^cl-ebay-comp-[a-f0-9]{8}$/);
  assert.deepEqual(timeoutCalls[1], { cmd: 'tabs', payload: { action: 'close', group } });

  const discCalls: string[] = [];
  const discRun: BrowseCommandRunner = async (_bin, args) => {
    discCalls.push(args[0]!);
    return { code: 1, stdout: '', stderr: 'not connected' };
  };
  const discRes = await findEbaySoldCompViaBrowse(DRAFT, '', { bin: '/usr/local/bin/browse', run: discRun });
  assert.equal(discRes.status, 'error');
  assert.deepEqual(discCalls, ['navigate']);
});
