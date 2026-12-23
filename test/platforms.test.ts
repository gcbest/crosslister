import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { OpencodeBrowser, parseImport } from '../src/browser.ts';
import { parseLinkMessage, parseThreadCommand } from '../src/commands.ts';
import { loadConfig } from '../src/config.ts';
import { createPrompt } from '../src/draft.ts';
import { classifySaleEmail } from '../src/gmail-imap.ts';
import type { OpencodeRequest, OpencodeRunner } from '../src/opencode.ts';
import {
  ALL_PLATFORMS,
  DEFAULT_PLATFORMS,
  formatPlatformList,
  getPlatform,
  otherPlatforms,
  parsePlatformList,
} from '../src/platforms.ts';
import { delistPrompt, importPrompt, publishPrompt, salesPrompt, updatePrompt } from '../src/prompts.ts';
import { isAllowedImageUrl } from '../src/remote-images.ts';
import { priceForPlatform } from '../src/types.ts';
import type { Platform } from '../src/types.ts';
import { findListingLinks, itemIdFromUrl, listingLink, normalizeItemId, platformUrl } from '../src/urls.ts';
import { DRAFT, EBAY_LINK, ETSY_LINK, harness, importedListing, makeListing, photoUpload, platform, tempDir } from './helpers.ts';

test('platform registry exposes consistent metadata for every built-in marketplace', () => {
  assert.deepEqual(DEFAULT_PLATFORMS, ['ebay', 'mercari']);
  assert.ok(ALL_PLATFORMS.includes('etsy'));
  for (const id of ALL_PLATFORMS) {
    const spec = getPlatform(id);
    assert.equal(spec.id, id);
    assert.ok(spec.name.length > 0);
    assert.ok(spec.domains.length > 0);
    assert.ok(spec.imageHostDomains.length > 0);
    assert.ok(spec.maxPhotos > 0);
    assert.ok(spec.urls.home.startsWith('https://'));
    assert.ok(spec.urls.sell.startsWith('https://'));
    assert.ok(spec.urls.selling.startsWith('https://'));
    assert.ok(spec.urls.sold.includes('https://'));
    assert.ok(spec.app.name.length > 0);
    assert.ok(spec.app.draftLabel.length > 0);
    assert.ok(spec.app.androidPackage.length > 0);
    assert.ok(spec.app.draftAppUrl().startsWith('https://'));
    assert.ok(spec.itemIdPattern.test(spec.prompts.itemIdExample), `${id} itemIdExample matches itemIdPattern`);
  }
  assert.equal(formatPlatformList(['ebay']), 'eBay');
  assert.equal(formatPlatformList(['ebay', 'mercari']), 'eBay and Mercari');
  assert.equal(formatPlatformList(['ebay', 'mercari', 'etsy']), 'eBay, Mercari, and Etsy');
  assert.equal(formatPlatformList(['ebay', 'mercari', 'etsy'], 'or'), 'eBay, Mercari, or Etsy');
  assert.deepEqual(otherPlatforms('ebay', ['ebay', 'mercari', 'etsy']), ['mercari', 'etsy']);
});

test('PLATFORMS config defaults to ebay,mercari, preserves order, deduplicates, and rejects unknown names', () => {
  assert.deepEqual(loadConfig({}).platforms, ['ebay', 'mercari']);
  assert.deepEqual(loadConfig({ PLATFORMS: 'etsy, eBay, mercari, etsy' }).platforms, ['etsy', 'ebay', 'mercari']);
  assert.deepEqual(loadConfig({ PLATFORMS: '  ' }).platforms, ['ebay', 'mercari']);
  assert.throws(
    () => loadConfig({ PLATFORMS: 'ebay, etsy, notamarket' }),
    /PLATFORMS contains unknown platform\(s\): notamarket \(supported: ebay, mercari, etsy\)/,
  );
  assert.deepEqual(parsePlatformList('etsy mercari'), { platforms: ['etsy', 'mercari'], invalid: [] });
});

test('Etsy URLs, item IDs, image hosts, photo upscaling, prompts, and Gmail sale emails work end-to-end', async (t) => {
  assert.deepEqual(listingLink('https://www.etsy.com/listing/1234567890/vintage-brass-lamp?ga_order=most_relevant#top'), {
    platform: 'etsy',
    url: 'https://www.etsy.com/listing/1234567890/vintage-brass-lamp',
    platformItemId: '1234567890',
  });
  assert.equal(listingLink('https://www.etsy.com/uk/listing/9876543210/cool-mug')?.platformItemId, '9876543210');
  assert.equal(listingLink('https://www.etsy.com/shop/MyShop'), undefined);
  assert.equal(listingLink('https://etsy.com.evil.example/listing/1234567890'), undefined);
  assert.equal(platformUrl('etsy', 'https://www.etsy.com/listing/1234567890/mug'), 'https://www.etsy.com/listing/1234567890/mug');
  assert.equal(itemIdFromUrl('etsy', 'https://www.etsy.com/listing/1234567890/mug'), '1234567890');
  assert.equal(normalizeItemId('etsy', '1234567890'), '1234567890');
  assert.equal(normalizeItemId('etsy', 'abc'), undefined);
  assert.equal(findListingLinks(`Check ${ETSY_LINK}`)[0]?.platform, 'etsy');

  assert.equal(isAllowedImageUrl('https://i.etsystatic.com/12345678/r/il/abc/1234567890/il_794xN.1234567890_abcd.jpg'), true);
  assert.equal(isAllowedImageUrl('https://etsystatic.com.evil.example/a.jpg'), false);

  const imported = parseImport(
    {
      status: 'published',
      title: 'Vintage Brass Table Lamp',
      description: 'Solid brass lamp in working condition.',
      price: 65,
      condition: 'Good',
      categoryHint: 'Home & Living > Lighting',
      shippingTier: 'medium',
      url: `${ETSY_LINK}?ref=share`,
      platformItemId: '5555555555',
      photoUrls: [
        'https://i.etsystatic.com/12/r/il/aa/1/il_340x270.1_x.jpg',
        'https://i.etsystatic.com/12/r/il/bb/2/il_794xN.2_y.jpg',
      ],
    },
    'etsy',
    ETSY_LINK,
  );
  assert.equal(imported.status, 'published');
  assert.deepEqual(imported.photoUrls, [
    'https://i.etsystatic.com/12/r/il/aa/1/il_fullxfull.1_x.jpg',
    'https://i.etsystatic.com/12/r/il/bb/2/il_fullxfull.2_y.jpg',
  ]);

  // Prompts use Etsy-specific metadata without any hardcoded conditionals
  const listing = makeListing({
    platforms: {
      ebay: platform('published'),
      mercari: platform('published'),
      etsy: platform('draft', { url: ETSY_LINK, platformItemId: '5555555555' }),
    },
  });
  assert.match(createPrompt('note', ['ebay', 'mercari', 'etsy']), /eBay, Mercari, and Etsy/);
  assert.match(publishPrompt(listing, 'etsy', 'draft', ['/tmp/a.jpg']), /Create one Etsy listing[\s\S]*etsy\.com\/your\/shops\/me\/tools\/listings\/create[\s\S]*physical item/);
  assert.match(updatePrompt(listing, 'etsy', []), /Update one existing Etsy listing[\s\S]*5555555555/);
  assert.match(salesPrompt('etsy'), /Read recent sales on Etsy[\s\S]*etsy\.com\/your\/orders\/sold/);
  assert.match(delistPrompt(listing, 'etsy'), /Remove exactly one Etsy listing[\s\S]*deactivate the listing/);
  assert.match(importPrompt(ETSY_LINK, 'etsy'), /Read one Etsy listing[\s\S]*numeric listing ID/);

  // OpencodeBrowser enforces per-platform maxPhotos when staging photos for Etsy (20 max)
  const dir = tempDir(t);
  const twentyTwoPhotos = Array.from({ length: 22 }, (_, i) => {
    const file = path.join(dir, `${String(i + 1).padStart(2, '0')}-p.jpg`);
    writeFileSync(file, `img-${i + 1}`);
    return file;
  });
  const requests: OpencodeRequest[] = [];
  const runner: OpencodeRunner = {
    run: async (req) => {
      requests.push(req);
      return { text: JSON.stringify({ status: 'draft', url: ETSY_LINK }), completedTools: ['browse_upload'] };
    },
  };
  const browser = new OpencodeBrowser(runner, { timeoutMs: 1000 });
  await browser.publish(makeListing({ photos: twentyTwoPhotos }), 'etsy', 'draft');
  const staged = [...requests[0]!.prompt.matchAll(/^- (\/.*\.jpg)$/gm)].map((m) => path.basename(m[1]!));
  assert.equal(staged.length, 20, 'Etsy publish stages at most 20 photos');
  assert.equal(staged[0], '01-p.jpg');
  assert.equal(staged[19], '20-p.jpg');

  // Gmail IMAP classification for Etsy
  assert.equal(classifySaleEmail({ from: 'Etsy Transactions <transaction@etsy.com>', subject: 'You made a sale on Etsy!' }, 'INBOX'), 'etsy');
  assert.equal(
    classifySaleEmail(
      { from: 'Etsy Transactions <transaction@etsy.com>', subject: 'You made a sale on Etsy - Ship by Dec 24 - [$46.08, Order #4289722320]' },
      'INBOX',
    ),
    'etsy',
  );
  assert.equal(
    classifySaleEmail(
      { from: 'Etsy <noreply@mail.etsy.com>', subject: 'Zakiya, congrats on your first sale! Here are your order details.' },
      'INBOX',
    ),
    'etsy',
  );
  assert.equal(classifySaleEmail({ from: 'Etsy <noreply@mail.etsy.com>', subject: 'Someone favorited your shop' }, 'INBOX'), null);
  assert.equal(classifySaleEmail({ from: 'Etsy <transaction@etsy.com>', subject: 'Order #12345' }, 'crosslister-sold'), 'etsy');
  assert.equal(classifySaleEmail({ from: 'me@gmail.com', subject: 'Fwd: Etsy - You made a sale!' }, 'crosslister-sold'), 'etsy');
});

test('commands support Etsy, "all", selective go, selective delist, and selective crosslist targets', () => {
  assert.deepEqual(parseThreadCommand('sold etsy'), { kind: 'sold', platform: 'etsy' });
  assert.deepEqual(parseThreadCommand('sold all'), { kind: 'sold' });
  assert.deepEqual(parseThreadCommand('delist etsy'), { kind: 'delist', platform: 'etsy' });
  assert.deepEqual(parseThreadCommand('delist all'), { kind: 'delist' });
  assert.deepEqual(parseThreadCommand(`live ${ETSY_LINK}`), { kind: 'live', platform: 'etsy', url: ETSY_LINK });

  const goEtsy = parseThreadCommand('go live etsy');
  assert.equal(goEtsy.kind, 'edit');
  assert.deepEqual(goEtsy.go, { mode: 'live', platform: 'etsy' });

  const goEtsyOrder2 = parseThreadCommand('go etsy draft');
  assert.equal(goEtsyOrder2.kind, 'edit');
  assert.deepEqual(goEtsyOrder2.go, { mode: 'draft', platform: 'etsy' });

  const priceEtsy = parseThreadCommand('etsy $52, drop all 10%, update etsy');
  assert.equal(priceEtsy.kind, 'edit');
  assert.deepEqual(priceEtsy.prices, [
    { kind: 'set', platform: 'etsy', price: 52 },
    { kind: 'drop', amount: 10, unit: '%' },
  ]);
  assert.deepEqual(priceEtsy.update, { platform: 'etsy' });

  const linkToEtsy = parseLinkMessage(`crosslist ${EBAY_LINK} to etsy live`)!;
  assert.deepEqual(linkToEtsy.targets, ['etsy']);
  assert.equal(linkToEtsy.mode, 'live');
  assert.equal(linkToEtsy.bare, true);

  const linkToTwo = parseLinkMessage(`crosslist ${EBAY_LINK} to mercari and etsy`)!;
  assert.deepEqual(linkToTwo.targets, ['mercari', 'etsy']);

  const linkWithEdit = parseLinkMessage(`crosslist ${EBAY_LINK} to etsy price 55`)!;
  assert.deepEqual(linkWithEdit.targets, ['etsy']);
  assert.deepEqual(linkWithEdit.edits.edits, { price: 55 });
  assert.equal(linkWithEdit.edits.freeform, '');

  const bareSourceNamed = parseLinkMessage(`Crosslist my eBay listing ${EBAY_LINK}`)!;
  assert.equal(bareSourceNamed.targets, undefined, 'mentioning the source site does not restrict targets');
});

test('3-platform photo workflow: publish, per-site price, update, selective delist, and sale delists all remaining sites', async (t) => {
  const platforms: Platform[] = ['ebay', 'mercari', 'etsy'];
  const h = await harness(t, { platforms, publishMode: 'live' });
  const askedPrices: Partial<Record<Platform, number>> = {};
  h.browser.onPublish = (listing, on) => {
    askedPrices[on] = priceForPlatform(listing.draft!, on);
    return {
      status: 'published',
      url:
        on === 'ebay'
          ? 'https://www.ebay.com/itm/111111111111'
          : on === 'mercari'
            ? 'https://www.mercari.com/us/item/m22222222222/'
            : ETSY_LINK,
      platformItemId: on === 'ebay' ? '111111111111' : on === 'mercari' ? 'm22222222222' : '5555555555',
    };
  };

  const created = await h.app.createListingFromPhotos([photoUpload('a.jpg')], '$45');
  await h.app.idle();
  assert.match(h.posts.items.at(-1)!.text, /publish live on eBay, Mercari, and Etsy/);

  await h.command('etsy $52, go', created.id);
  assert.deepEqual(h.browser.calls, ['comp ebay', 'publish ebay live', 'publish mercari live', 'publish etsy live']);
  assert.deepEqual(askedPrices, { ebay: 45, mercari: 45, etsy: 52 });
  assert.equal(h.listing(created.id).platforms.etsy?.status, 'published');

  // Selective delist of Etsy leaves eBay and Mercari live
  h.browser.calls = [];
  await h.command('delist etsy', created.id);
  assert.deepEqual(h.browser.calls, [`delist etsy ${created.id}`]);
  assert.equal(h.listing(created.id).status, 'listed');
  assert.equal(h.listing(created.id).platforms.etsy?.status, 'delisted');
  assert.equal(h.listing(created.id).platforms.ebay?.status, 'published');
  assert.equal(h.listing(created.id).platforms.mercari?.status, 'published');
});

test('3-platform sale delists both other sites, including via Gmail email trigger and update sold discovery', async (t) => {
  const platforms: Platform[] = ['ebay', 'mercari', 'etsy'];
  const threeSiteListing = () =>
    makeListing({
      platforms: {
        ebay: platform('published', { url: 'https://www.ebay.com/itm/111111111111', platformItemId: '111111111111' }),
        mercari: platform('published', { url: 'https://www.mercari.com/us/item/m22222222222/', platformItemId: 'm22222222222' }),
        etsy: platform('published', { url: ETSY_LINK, platformItemId: '5555555555' }),
      },
    });

  // Sale on Etsy triggered by Gmail email delists both eBay and Mercari
  const h = await harness(t, { platforms }, [threeSiteListing()]);
  h.browser.onSales = (on) =>
    on === 'etsy' ? { status: 'ok', items: [{ title: DRAFT.title, platformItemId: '5555555555' }] } : { status: 'ok', items: [] };
  h.app.handleSaleEmail({ platform: 'etsy', subject: 'You made a sale on Etsy!' });
  await h.app.idle();
  assert.deepEqual(h.browser.calls, ['sales etsy', 'delist ebay one', 'delist mercari one']);
  assert.equal(h.listing().soldOn, 'etsy');
  assert.deepEqual(h.listing().delistedFrom, ['ebay', 'mercari']);
  assert.equal(h.listing().platforms.ebay?.status, 'delisted');
  assert.equal(h.listing().platforms.mercari?.status, 'delisted');

  // Dry run with 3 sites reports all other active sites
  const dry = await harness(t, { platforms, dryRun: true }, [threeSiteListing()]);
  dry.browser.onSales = (on) =>
    on === 'ebay' ? { status: 'ok', items: [{ title: DRAFT.title, platformItemId: '111111111111' }] } : { status: 'ok', items: [] };
  await dry.app.tick();
  assert.equal(dry.posts.said(/Would delist it on Mercari and Etsy\./), 1);

  // Update finding a sale on eBay delists both Mercari and Etsy
  const upd = await harness(t, { platforms }, [threeSiteListing()]);
  upd.browser.onUpdate = (_l, on) => (on === 'ebay' ? { status: 'sold' } : { status: 'updated' });
  await upd.command('update');
  assert.deepEqual(upd.browser.calls, ['update ebay one', 'delist mercari one', 'delist etsy one']);
  assert.equal(upd.listing().status, 'sold');
  assert.equal(upd.listing().platforms.mercari?.status, 'delisted');
  assert.equal(upd.listing().platforms.etsy?.status, 'delisted');

  // Multiple-site double sale alert names the sold sites
  const multi = await harness(t, { platforms }, [threeSiteListing()]);
  multi.browser.onSales = (on) =>
    on === 'ebay'
      ? { status: 'ok', items: [{ title: DRAFT.title, platformItemId: '111111111111' }] }
      : on === 'etsy'
        ? { status: 'ok', items: [{ title: DRAFT.title, platformItemId: '5555555555' }] }
        : { status: 'ok', items: [] };
  multi.browser.onDelist = (_l, on) => (on === 'etsy' ? { status: 'sold' } : { status: 'delisted' });
  await multi.app.tick();
  assert.equal(multi.posts.said(/sold on MULTIPLE sites \(eBay and Etsy\)/), 1);
});

test('3-platform cross-listing from links: all other sites, selective target, Etsy source, and photo limits', async (t) => {
  const platforms: Platform[] = ['ebay', 'mercari', 'etsy'];

  // Bare eBay link cross-lists to both Mercari and Etsy, noting Mercari's 12-photo limit when 22 photos exist
  const all = await harness(t, { platforms });
  all.browser.onImport = (url, on) =>
    importedListing(url, on, { photoUrls: Array.from({ length: 22 }, (_, i) => `https://i.ebayimg.com/images/g/${i}/s-l1600.jpg`) });
  await all.app.createListingFromLink(EBAY_LINK);
  await all.app.idle();
  assert.deepEqual(all.browser.calls, [`import ebay ${EBAY_LINK}`, 'publish mercari draft', 'publish etsy draft']);
  assert.equal(all.listing().photos.length, 20, 'downloads up to max across targets (20 for Etsy)');
  assert.equal(all.listing().platforms.mercari?.uploadedPhotoCount, 12, 'Mercari caps at 12 photos');
  assert.equal(all.listing().platforms.etsy?.uploadedPhotoCount, 20, 'Etsy caps at 20 photos');
  assert.match(all.posts.items[1]!.text, /Mercari takes at most 12 photos, so it will use the first 12/);

  // Selective cross-list: eBay link -> Etsy only
  const onlyEtsy = await harness(t, { platforms });
  await onlyEtsy.app.createListingFromLink(`crosslist ${EBAY_LINK} to etsy live`);
  await onlyEtsy.app.idle();
  assert.deepEqual(onlyEtsy.browser.calls, [`import ebay ${EBAY_LINK}`, 'publish etsy live']);
  assert.equal(onlyEtsy.listing().platforms.mercari, undefined);
  assert.equal(onlyEtsy.listing().platforms.etsy?.status, 'published');

  // Cross-list FROM an Etsy link -> eBay and Mercari
  const fromEtsy = await harness(t, { platforms, publishMode: 'live' });
  await fromEtsy.app.createListingFromLink(ETSY_LINK);
  await fromEtsy.app.idle();
  assert.deepEqual(fromEtsy.browser.calls, [`import etsy ${ETSY_LINK}`, 'publish ebay live', 'publish mercari live']);
  assert.equal(fromEtsy.listing().platforms.etsy?.status, 'published');
  assert.equal(fromEtsy.listing().platforms.ebay?.status, 'published');
  assert.equal(fromEtsy.listing().platforms.mercari?.status, 'published');

  // Single-platform config cannot cross-list from that same platform
  const single = await harness(t, { platforms: ['ebay'] });
  const result = await single.app.createListingFromLink(EBAY_LINK);
  await single.app.idle();
  assert.deepEqual(single.browser.calls, []);
  assert.equal(single.store.all().length, 0);
  assert.match(result.error ?? '', /No other platform is enabled to cross-list from eBay/);
});

test('older 2-platform listings work when Etsy is enabled later, and disabled platforms still get watched and delisted', async (t) => {
  // Older listing only has eBay + Mercari; user enables Etsy and runs "go live etsy"
  const old = makeListing();
  const h = await harness(t, { platforms: ['ebay', 'mercari', 'etsy'] }, [old]);
  const dir = path.join(h.dataDir, 'photos', old.id);
  mkdirSync(dir, { recursive: true });
  await h.command('status');
  assert.doesNotMatch(h.posts.items.at(-1)!.text, /Etsy/, 'status shows only sites tracked on that listing');

  await h.command('go live etsy');
  assert.deepEqual(h.browser.calls, ['publish etsy live']);
  assert.equal(h.listing().platforms.etsy?.status, 'published');

  // Later user removes Mercari from PLATFORMS, keeping ebay,etsy: existing live Mercari listing is still checked and delisted!
  const trimmed = await harness(t, { platforms: ['ebay', 'etsy'] }, [
    makeListing({
      platforms: {
        ebay: platform('published', { platformItemId: '111111111111' }),
        mercari: platform('published', { platformItemId: 'm22222222222' }),
        etsy: platform('published', { platformItemId: '5555555555' }),
      },
    }),
  ]);
  trimmed.browser.onSales = (on) =>
    on === 'mercari' ? { status: 'ok', items: [{ title: DRAFT.title, platformItemId: 'm22222222222' }] } : { status: 'ok', items: [] };
  await trimmed.app.tick();
  assert.ok(trimmed.browser.calls.includes('sales mercari'), 'still checks live Mercari listings even after disabling Mercari for new items');
  assert.ok(trimmed.browser.calls.includes('delist ebay one'));
  assert.ok(trimmed.browser.calls.includes('delist etsy one'));
  assert.equal(trimmed.listing().soldOn, 'mercari');
});
