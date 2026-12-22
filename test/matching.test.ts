import assert from 'node:assert/strict';
import { test } from 'node:test';
import { externalSaleKey, matchExternalListing, matchSoldItem, saleKey, titleSimilarity } from '../src/matching.ts';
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
