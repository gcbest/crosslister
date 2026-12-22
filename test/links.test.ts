import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyDraftEdits, parseLinkMessage } from '../src/commands.ts';
import { draftAppUrl, findListingLinks, listingLink } from '../src/urls.ts';
import { DRAFT } from './helpers.ts';

test('listing links: eBay /itm/ on any eBay site, Mercari /item/m..., query strings dropped', () => {
  assert.deepEqual(listingLink('https://www.ebay.com/itm/123456789012?hash=item1c&var=0#x'), {
    platform: 'ebay',
    url: 'https://www.ebay.com/itm/123456789012',
    platformItemId: '123456789012',
  });
  assert.equal(listingLink('https://www.ebay.co.uk/itm/Cool-Mug/123456789012')?.platformItemId, '123456789012');
  assert.equal(listingLink('https://m.ebay.de/itm/123456789012')?.url, 'https://m.ebay.de/itm/123456789012');
  assert.equal(listingLink('http://ebay.com/itm/123456789012')?.url, 'https://ebay.com/itm/123456789012', 'http is upgraded');
  assert.deepEqual(listingLink('https://www.mercari.com/us/item/M12345678901/?ref=share'), {
    platform: 'mercari',
    url: 'https://www.mercari.com/us/item/M12345678901/',
    platformItemId: 'm12345678901',
  });
  for (const bad of [
    'https://www.ebay.com/sch/i.html?_nkw=mug',
    'https://www.ebay.com/itm/123',
    'https://ebay.com.evil.example/itm/123456789012',
    'https://evil.example/www.ebay.com/itm/123456789012',
    'https://user:pw@www.ebay.com/itm/123456789012',
    'https://www.ebay.com:8443/itm/123456789012',
    'https://www.mercari.com/us/category/1/',
    'ftp://www.ebay.com/itm/123456789012',
    'not a url',
  ]) {
    assert.equal(listingLink(bad), undefined, bad);
  }
});

test('links are found in plain text, once each, in order', () => {
  const text =
    'see https://www.ebay.com/itm/123456789012?_trksid=p1&x=2 and ' +
    'https://www.mercari.com/us/item/m98765432101/ and again https://www.ebay.com/itm/123456789012). ' +
    'and https://example.com/itm/123456789012';
  assert.deepEqual(
    findListingLinks(text).map((link) => link.url),
    ['https://www.ebay.com/itm/123456789012', 'https://www.mercari.com/us/item/m98765432101/'],
  );
  assert.deepEqual(findListingLinks('https://www.mercari.com/us/item/m98765432101.'), [
    { platform: 'mercari', url: 'https://www.mercari.com/us/item/m98765432101', platformItemId: 'm98765432101' },
  ]);
  assert.deepEqual(
    findListingLinks('https://www.ebay.com/itm/123456789012 https://www.mercari.com/us/item/m98765432101/').map((link) => link.platform),
    ['ebay', 'mercari'],
  );
  assert.deepEqual(findListingLinks('nice weather https://example.com'), []);
});

test('a bare link, keywords and mode words', () => {
  const bare = parseLinkMessage('https://www.ebay.com/itm/123456789012')!;
  assert.equal(bare.link.platform, 'ebay');
  assert.equal(bare.mode, undefined, 'PUBLISH_MODE applies');
  assert.equal(bare.review, false);
  assert.equal(bare.bare, true);
  assert.equal(bare.explicit, false);
  assert.equal(bare.otherLinks, 0);

  const cases: [string, { mode?: string; review?: boolean; explicit?: boolean }][] = [
    ['crosslist https://www.ebay.com/itm/123456789012', { explicit: true }],
    ['cross-list https://www.ebay.com/itm/123456789012 live', { mode: 'live', explicit: true }],
    ['Cross list this to Mercari please! https://www.ebay.com/itm/123456789012', { explicit: true }],
    ['https://www.ebay.com/itm/123456789012 go live', { mode: 'live' }],
    ['https://www.ebay.com/itm/123456789012 go draft', { mode: 'draft' }],
    ['https://www.ebay.com/itm/123456789012 draft only', { mode: 'draft' }],
    ['https://www.mercari.com/us/item/m12345678901/ as a draft', { mode: 'draft' }],
    ['https://www.ebay.com/itm/123456789012 review', { review: true }],
    ['import https://www.ebay.com/itm/123456789012, live, review', { mode: 'live', review: true, explicit: true }],
  ];
  for (const [text, expected] of cases) {
    const request = parseLinkMessage(text)!;
    assert.equal(request.mode, expected.mode, text);
    assert.equal(request.review, expected.review ?? false, text);
    assert.equal(request.explicit, expected.explicit ?? false, text);
    assert.equal(request.bare, true, text);
  }
  assert.equal(parseLinkMessage('just a note, $40')?.link, undefined);
  assert.equal(parseLinkMessage('https://www.ebay.com/itm/123456789012 https://www.ebay.com/itm/999999999999')!.otherLinks, 1);
});

test('inline edits in a link message', () => {
  const request = parseLinkMessage('crosslist https://www.ebay.com/itm/123456789012 price 40, shipping heavy, condition like new, flaws none, go live')!;
  assert.equal(request.mode, 'live');
  assert.equal(request.bare, false);
  assert.equal(request.explicit, true);
  assert.deepEqual(request.edits.edits, { price: 40, shippingTier: 'heavy', condition: 'Like New' });
  assert.deepEqual(request.edits.clear, ['flaws']);
  assert.equal(request.edits.go, undefined);
  assert.equal(request.edits.freeform, '');

  const site = parseLinkMessage('https://www.ebay.com/itm/123456789012\nmercari $38, cover 2')!;
  assert.deepEqual(site.edits.prices, [{ kind: 'set', platform: 'mercari', price: 38 }]);
  assert.deepEqual(site.edits.photos, [{ kind: 'cover', photo: 2 }]);

  const bad = parseLinkMessage('https://www.ebay.com/itm/123456789012 condition shiny')!;
  assert.equal(bad.edits.errors.length, 1);

  const prose = parseLinkMessage('https://www.ebay.com/itm/123456789012 mention it comes with the box')!;
  assert.equal(prose.edits.freeform, 'mention it comes with the box');
  assert.equal(prose.bare, false);

  const tightComma = parseLinkMessage('https://www.ebay.com/itm/123456789012,live,price 40')!;
  assert.equal(tightComma.mode, 'live');
  assert.deepEqual(tightComma.edits.edits, { price: 40 });
  assert.equal(tightComma.edits.freeform, '');

  const spaceModeEdit = parseLinkMessage('crosslist https://www.ebay.com/itm/123456789012 live price 40')!;
  assert.equal(spaceModeEdit.mode, 'live');
  assert.equal(spaceModeEdit.explicit, true);
  assert.deepEqual(spaceModeEdit.edits.edits, { price: 40 });
  assert.equal(spaceModeEdit.edits.freeform, '');

  const reviewProse = parseLinkMessage('https://www.ebay.com/itm/123456789012 live in a smoke-free home')!;
  assert.equal(reviewProse.mode, undefined, 'prose starting with "live" is not mistaken for a publish mode');
  assert.equal(reviewProse.edits.freeform, 'live in a smoke-free home');

  const edited = applyDraftEdits({ ...DRAFT }, request.edits);
  const { flaws, ...withoutFlaws } = DRAFT;
  assert.deepEqual(edited.draft, { ...withoutFlaws, price: 40, shippingTier: 'heavy', condition: 'Like New' });
  assert.deepEqual(edited.errors, []);
});

test('draftAppUrl links eBay and Mercari to draft homepages and Etsy to the Seller app', () => {
  // eBay: always points to /mys/drafts on normalized www.<ebay-domain>
  assert.equal(
    draftAppUrl('ebay', 'https://www.ebay.com/lstng?draftId=5303589219600&mode=AddItem'),
    'https://www.ebay.com/mys/drafts',
  );
  assert.equal(
    draftAppUrl('ebay', 'https://m.ebay.com/lstng?draftId=5303589219600&ul_noapp=1'),
    'https://www.ebay.com/mys/drafts',
  );
  assert.equal(
    draftAppUrl('ebay', 'https://ebay.com/lstng?draftId=12345'),
    'https://www.ebay.com/mys/drafts',
  );
  assert.equal(
    draftAppUrl('ebay', 'https://ebay.co.uk/lstng?draftId=12345'),
    'https://www.ebay.co.uk/mys/drafts',
  );
  assert.equal(draftAppUrl('ebay', 'https://www.ebay.com/sh/lst/drafts'), 'https://www.ebay.com/mys/drafts');
  assert.equal(draftAppUrl('ebay'), 'https://www.ebay.com/mys/drafts');
  assert.equal(
    draftAppUrl('ebay', 'https://ebay.com.evil.example/lstng?draftId=12345'),
    'https://www.ebay.com/mys/drafts',
  );

  // Mercari: always points to the drafts homepage
  assert.equal(
    draftAppUrl('mercari', 'https://www.mercari.com/sell/draft/abc123/'),
    'https://www.mercari.com/mypage/listings/draft/',
  );
  assert.equal(
    draftAppUrl('mercari', 'https://www.mercari.com/mypage/listings/draft/'),
    'https://www.mercari.com/mypage/listings/draft/',
  );
  assert.equal(draftAppUrl('mercari'), 'https://www.mercari.com/mypage/listings/draft/');

  // Etsy: Seller app listing-editor/edit/{id} on www.etsy.com, or state:draft fallback
  assert.equal(
    draftAppUrl('etsy', 'https://www.etsy.com/your/shops/me/listing-editor/edit/4646413735'),
    'https://www.etsy.com/your/shops/me/listing-editor/edit/4646413735',
  );
  assert.equal(
    draftAppUrl('etsy', 'https://etsy.com/listing/4646413735/vintage-bear'),
    'https://www.etsy.com/your/shops/me/listing-editor/edit/4646413735',
  );
  assert.equal(
    draftAppUrl('etsy', 'https://www.etsy.com/your/shops/me/tools/listings', '4646413735'),
    'https://www.etsy.com/your/shops/me/listing-editor/edit/4646413735',
  );
  assert.equal(
    draftAppUrl('etsy', 'https://www.etsy.com/your/shops/me/tools/listings'),
    'https://www.etsy.com/your/shops/me/tools/listings/state:draft',
  );
  assert.equal(
    draftAppUrl('etsy', 'https://etsy.com.evil.example/listing/4646413735/fake'),
    'https://www.etsy.com/your/shops/me/tools/listings/state:draft',
  );
});
