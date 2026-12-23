import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  externalSaleKey,
  listingSku,
  matchActiveListings,
  matchExternalListing,
  matchSoldItem,
  saleKey,
  skuMatchesListing,
  titleSimilarity,
} from '../src/matching.ts';
import { DRAFT, makeListing, platform } from './helpers.ts';

const titled = (id: string, title: string, extra = {}) =>
  makeListing({ id, draft: { ...DRAFT, title }, platforms: { ebay: platform('published'), mercari: platform('published') }, ...extra });

test('matches by item ID, from the field or from the link', () => {
  const listings = [makeListing(), titled('two', 'Other thing entirely')];
  for (const item of [{ title: 'x', platformItemId: '111111111111' }, { title: 'x', url: 'https://www.ebay.com/itm/some-slug/111111111111?hash=1' }]) {
    const match = matchSoldItem(listings, 'ebay', item);
    assert.ok(match.kind === 'match' && match.listing.id === 'one' && match.via === 'id');
  }
  const mercari = matchSoldItem(listings, 'mercari', { title: 'x', platformItemId: 'M22222222222' });
  assert.equal(mercari.kind, 'match');
});

test('matches by normalized URL when there is no ID in it', () => {
  const listing = titled('one', 'Thing');
  listing.platforms.ebay!.url = 'https://www.ebay.com/p/abc/';
  const match = matchSoldItem([listing], 'ebay', { title: 'x', url: 'https://ebay.com/p/abc?x=1' });
  assert.ok(match.kind === 'match' && match.via === 'url');
});

test('an ID and link that disagree are not trusted', () => {
  const match = matchSoldItem([makeListing()], 'ebay', { title: 'x', url: 'https://www.ebay.com/itm/111111111111', platformItemId: '999999999999' });
  assert.equal(match.kind, 'ambiguous');
});

test('a different known ID rules out a title match', () => {
  assert.equal(matchSoldItem([makeListing()], 'ebay', { title: DRAFT.title, platformItemId: '999999999999' }).kind, 'none');
});

test('title-only matches need the same words', () => {
  const listing = titled('one', 'Apple iPhone 12 Pro Case Leather Saddle Brown MagSafe');
  const kind = (title: string) => matchSoldItem([listing], 'ebay', { title }).kind;
  assert.equal(kind('apple iphone 12 pro case: leather, saddle brown - MagSafe!'), 'match');
  assert.equal(kind('Apple iPhone 13 Pro Case Leather Saddle Brown MagSafe'), 'ambiguous');
  assert.equal(kind('Apple iPhone Pro Case Leather Brown'), 'ambiguous');
  assert.equal(kind('Wooden kitchen spoon set'), 'none');
  const short = titled('s', 'Blue Mug');
  assert.equal(matchSoldItem([short], 'ebay', { title: 'Blue Mug' }).kind, 'ambiguous', 'too short to be sure');
});

test('similar rivals are ambiguous', () => {
  const listings = [titled('a', 'Nike Hoodie Mens Black Medium'), titled('b', 'Nike Hoodie Mens Black Large'), titled('c', 'Lamp for desk')];
  const match = matchSoldItem(listings, 'ebay', { title: 'Nike Hoodie Mens Black Medium' });
  assert.equal(match.kind, 'match', 'exact words beat a rival with a different size');
  const twins = [titled('a', 'Nike Hoodie Mens Black'), titled('b', 'Nike Hoodie Mens Black')];
  const twin = matchSoldItem(twins, 'ebay', { title: 'Nike Hoodie Mens Black' });
  assert.ok(twin.kind === 'ambiguous' && twin.candidates.length === 2);
});

test('sales from before the listing existed are ignored', () => {
  const listing = titled('one', 'Vintage Coffee Grinder Wood');
  assert.equal(matchSoldItem([listing], 'ebay', { title: 'Vintage Coffee Grinder Wood', soldAt: '2026-10-01' }).kind, 'none');
  assert.equal(matchSoldItem([listing], 'ebay', { title: 'Vintage Coffee Grinder Wood', soldAt: '2026-11-03' }).kind, 'match');
  assert.equal(matchSoldItem([listing], 'ebay', { title: 'Vintage Coffee Grinder Wood', soldAt: 'yesterday-ish' }).kind, 'match');
});

test('sales already handled stay handled', () => {
  const item = { title: 'Vintage Coffee Grinder Wood', soldAt: '2026-11-03' };
  const sold = titled('one', item.title, { status: 'sold', saleKeys: [saleKey('ebay', item)], platforms: { ebay: platform('sold'), mercari: platform('delisted') } });
  const twin = titled('two', item.title);
  assert.equal(matchSoldItem([sold, twin], 'ebay', item).kind, 'known');
  assert.equal(matchSoldItem([sold, twin], 'ebay', { ...item, soldAt: '2026-11-04' }).kind, 'match', 'a second sale is the twin');
});

test('a sale recorded by hand explains its marketplace entry', () => {
  const byHand = titled('one', 'Vintage Coffee Grinder Wood', { status: 'sold', platforms: { ebay: platform('sold'), mercari: platform('delisted') } });
  assert.equal(matchSoldItem([byHand], 'ebay', { title: 'Vintage Coffee Grinder Wood' }).kind, 'known');
  assert.equal(matchSoldItem([byHand, titled('two', 'Vintage Coffee Grinder Wood')], 'ebay', { title: 'Vintage Coffee Grinder Wood' }).kind, 'ambiguous');
});

test('unlisted, cancelled and delisted platforms never match', () => {
  for (const status of ['pending', 'delisted', 'queued'] as const) {
    const listing = titled('one', 'Vintage Coffee Grinder Wood', { platforms: { ebay: platform(status), mercari: platform('published') } });
    assert.equal(matchSoldItem([listing], 'ebay', { title: 'Vintage Coffee Grinder Wood' }).kind, 'none', status);
  }
});

test('similarity ignores case, accents and punctuation', () => {
  assert.equal(titleSimilarity('Café—Mug!', 'cafe mug'), 1);
  assert.equal(titleSimilarity('', 'x'), 0);
});

test('externalSaleKey sorts fallback title words and prefers item ID', () => {
  assert.equal(
    externalSaleKey('ebay', { title: 'Red Vintage Lamp', soldAt: '2026-12-21' }),
    externalSaleKey('ebay', { title: 'Lamp Red Vintage', soldAt: '2026-12-21' }),
  );
  assert.equal(
    externalSaleKey('ebay', { title: 'Red Vintage Lamp', platformItemId: '198712791371', soldAt: '2026-12-21' }),
    'ebay:198712791371',
  );
});

test('matchExternalListing auto-matches only safe high-confidence unique listings', () => {
  // Exact match including trailing period difference
  const belle = matchExternalListing(
    { title: 'Fisher-Price Little People Beauty and the Beast Princess Time for Tea Belle.' },
    [
      {
        title: 'Fisher-Price Little People Beauty and the Beast Princess Time for Tea Belle',
        platformItemId: 'm23280325093',
        url: 'https://www.mercari.com/us/item/m23280325093/',
      },
    ],
    'mercari',
  );
  assert.equal(belle.kind, 'match');

  // Safe extra non-variant word with >= 6 shared words (score = 12/13 >= 0.92)
  const safeExtra = matchExternalListing(
    { title: 'Aurora World Plush Palm Pals Stuffed Animal' },
    [{ title: 'Aurora World Plush Palm Pals Stuffed Animal Toy', platformItemId: 'm11111111111' }],
    'mercari',
  );
  assert.equal(safeExtra.kind, 'match');

  // Variant / qualifier extra word is downgraded to ambiguous
  for (const extra of ['Only', 'Pink', 'Large', 'Lot', 'Replacement']) {
    const res = matchExternalListing(
      { title: 'Aurora World Plush Palm Pals Stuffed Animal' },
      [{ title: `Aurora World Plush Palm Pals Stuffed Animal ${extra}`, platformItemId: 'm11111111111' }],
      'mercari',
    );
    assert.equal(res.kind, 'ambiguous', extra);
  }

  // Numeric extra word is ambiguous
  assert.equal(
    matchExternalListing(
      { title: 'Aurora World Plush Palm Pals Stuffed Animal' },
      [{ title: 'Aurora World Plush Palm Pals Stuffed Animal 13', platformItemId: 'm11111111111' }],
      'mercari',
    ).kind,
    'ambiguous',
  );

  // Truncated titles are ambiguous
  assert.equal(
    matchExternalListing(
      { title: 'Little Tikes Plastic White Kid Baseball T-Ball Ball...' },
      [{ title: 'Little Tikes Plastic White Kid Baseball T-Ball Ball', platformItemId: 'm11111111111' }],
      'mercari',
    ).kind,
    'ambiguous',
  );
  assert.equal(
    matchExternalListing(
      { title: 'Little Tikes Plastic White Kid Baseball T-Ball Ball' },
      [{ title: 'Little Tikes Plastic White Kid Baseball T-Ball Ball…', platformItemId: 'm11111111111' }],
      'mercari',
    ).kind,
    'ambiguous',
  );

  // Short titles (< 3 words) are ambiguous
  assert.equal(
    matchExternalListing(
      { title: 'Blue Mug' },
      [{ title: 'Blue Mug', platformItemId: 'm11111111111' }],
      'mercari',
    ).kind,
    'ambiguous',
  );

  // Real Converse pair (Little Kid 11 vs High Top ... Youth 11) is ambiguous
  assert.equal(
    matchExternalListing(
      { title: 'Converse Chuck Taylor All Star Lugged Pink Glitter Platform Little Kid 11' },
      [{ title: 'Converse Chuck Taylor All Star Lugged Pink Glitter High Top Platform Youth 11', platformItemId: 'm56296994768' }],
      'mercari',
    ).kind,
    'ambiguous',
  );

  // Real Hideaway Hollow non-match returns none
  assert.equal(
    matchExternalListing(
      { title: 'Vintage Fisher Price Hideaway Hollow Trundle Bed, Wagon, Figure, Plate Setting' },
      [{ title: 'Vintage 1996 Fisher-Price Hideaway Hollow Treehouse Playset Only. No figures', platformItemId: '198845463200' }],
      'ebay',
    ).kind,
    'none',
  );

  // Two close active rivals are ambiguous
  const rivals = matchExternalListing(
    { title: 'Nike Hoodie Mens Black Fleece Pullover' },
    [
      { title: 'Nike Hoodie Mens Black Fleece Pullover Medium', platformItemId: 'm11111111111' },
      { title: 'Nike Hoodie Mens Black Fleece Pullover Large', platformItemId: 'm22222222222' },
    ],
    'mercari',
  );
  assert.ok(rivals.kind === 'ambiguous' && rivals.candidates.length === 2);
});

test('listingSku and skuMatchesListing normalize CL- prefixed, raw, and cl: SKUs', () => {
  assert.equal(listingSku('2026-12-21-ab92bc7b'), 'CL-2026-12-21-ab92bc7b');
  assert.equal(listingSku('CL-2026-12-21-ab92bc7b'), 'CL-2026-12-21-ab92bc7b');
  assert.equal(listingSku('cl-custom-123'), 'cl-custom-123');
  assert.equal(listingSku('123456789012345678901234567890123456').length, 32);

  assert.equal(skuMatchesListing('CL-2026-12-21-ab92bc7b', '2026-12-21-ab92bc7b'), true);
  assert.equal(skuMatchesListing('cl-2026-12-21-AB92BC7B', '2026-12-21-ab92bc7b'), true);
  assert.equal(skuMatchesListing('2026-12-21-ab92bc7b', '2026-12-21-ab92bc7b'), true);
  assert.equal(skuMatchesListing('cl:2026-12-21-ab92bc7b', '2026-12-21-ab92bc7b'), true);
  assert.equal(skuMatchesListing('CL-other-id', '2026-12-21-ab92bc7b'), false);
  assert.equal(skuMatchesListing(undefined, '2026-12-21-ab92bc7b'), false);
  assert.equal(skuMatchesListing('   ', '2026-12-21-ab92bc7b'), false);
});

test('matchActiveListings reconciles by ID/URL ownership, SKU metadata, and safe title matching', () => {
  const closed = makeListing({
    id: 'closed-1',
    status: 'sold',
    draft: { ...DRAFT, title: 'Patagonia Better Sweater Fleece Jacket Mens Navy' },
    platforms: {
      ebay: platform('sold', { url: 'https://www.ebay.com/itm/111111111111', platformItemId: '111111111111' }),
    },
  });
  const draftSameTitle = makeListing({
    id: 'draft-1',
    draft: { ...DRAFT, title: 'Patagonia Better Sweater Fleece Jacket Mens Navy' },
    platforms: {
      ebay: platform('draft', { url: 'https://www.ebay.com/lstng?draftId=555&mode=AddItem' }),
    },
  });
  const draftRewritten = makeListing({
    id: '2026-12-21-ab92bc7b',
    draft: { ...DRAFT, title: 'Jellycat Red Love Bug Plush' },
    platforms: {
      ebay: platform('draft', { url: 'https://www.ebay.com/lstng?draftId=777&mode=AddItem' }),
    },
  });
  const draftOtherSku = makeListing({
    id: 'draft-other-sku',
    draft: { ...DRAFT, title: 'Vintage Wooden Train Engine Toy Brio' },
    platforms: {
      ebay: platform('draft', { url: 'https://www.ebay.com/lstng?draftId=888&mode=AddItem' }),
    },
  });
  const draftTitle = makeListing({
    id: 'draft-title',
    draft: { ...DRAFT, title: 'Fisher Price Little People Castle Playset' },
    platforms: {
      ebay: platform('draft', { url: 'https://www.ebay.com/lstng?draftId=999&mode=AddItem' }),
    },
  });
  const pendingOnly = makeListing({
    id: 'pending-only',
    draft: { ...DRAFT, title: 'Disney Mickey Mouse Ceramic Coffee Mug' },
    platforms: {
      ebay: platform('pending'),
    },
  });

  const plan = matchActiveListings(
    [closed, draftSameTitle, draftRewritten, draftOtherSku, draftTitle, pendingOnly],
    'ebay',
    [
      // Owned by closed-1: must NOT be stolen by draftSameTitle
      { title: 'Patagonia Better Sweater Fleece Jacket Mens Navy', url: 'https://www.ebay.com/itm/111111111111', platformItemId: '111111111111', price: 45 },
      // Completely rewritten title, matched via SKU
      { title: 'Cute Red Plush Bug Toy Gift', url: 'https://www.ebay.com/itm/222222222222', platformItemId: '222222222222', sku: 'CL-2026-12-21-ab92bc7b', price: 52 },
      // Has a mismatched CL- SKU: must NOT be title-matched to draftOtherSku
      { title: 'Vintage Wooden Train Engine Toy Brio', url: 'https://www.ebay.com/itm/333333333333', platformItemId: '333333333333', sku: 'CL-someone-else', price: 30 },
      // Exact title match with no SKU
      { title: 'Fisher Price Little People Castle Playset', url: 'https://www.ebay.com/itm/444444444444', platformItemId: '444444444444', price: 40 },
      // Pending listing without matching SKU must be ignored by title pass
      { title: 'Disney Mickey Mouse Ceramic Coffee Mug', url: 'https://www.ebay.com/itm/555555555555', platformItemId: '555555555555', price: 15 },
    ],
  );

  assert.deepEqual(
    plan.matches.map((m) => [m.listing.id, m.active.platformItemId, m.via]).sort(),
    [
      ['2026-12-21-ab92bc7b', '222222222222', 'sku'],
      ['draft-title', '444444444444', 'title'],
    ],
  );
  assert.deepEqual(plan.ambiguous, []);

  // Twin drafts competing for one active listing are downgraded to ambiguous by reverse conflict guard
  const twinA = makeListing({
    id: 'twin-a',
    draft: { ...DRAFT, title: 'Nike Hoodie Mens Black Fleece Pullover' },
    platforms: { mercari: platform('draft') },
  });
  const twinB = makeListing({
    id: 'twin-b',
    draft: { ...DRAFT, title: 'Nike Hoodie Mens Black Fleece Pullover' },
    platforms: { mercari: platform('draft') },
  });
  const twinPlan = matchActiveListings([twinA, twinB], 'mercari', [
    { title: 'Nike Hoodie Mens Black Fleece Pullover', url: 'https://www.mercari.com/us/item/m12345678901/', platformItemId: 'm12345678901', price: 35 },
  ]);
  assert.equal(twinPlan.matches.length, 0);
  assert.equal(twinPlan.ambiguous.length, 2);
  assert.equal(twinPlan.ambiguous[0]!.reason, 'several listings have similar titles');

  // Pending listing WITH matching SKU is allowed
  const pendingSku = matchActiveListings([pendingOnly], 'ebay', [
    { title: 'Completely Different Mug Title', url: 'https://www.ebay.com/itm/666666666666', platformItemId: '666666666666', sku: 'pending-only', price: 18 },
  ]);
  assert.equal(pendingSku.matches.length, 1);
  assert.equal(pendingSku.matches[0]!.via, 'sku');
});
