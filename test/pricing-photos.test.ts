import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { statusMessage } from '../src/messages.ts';
import { priceForPlatform } from '../src/types.ts';
import type { Listing, Platform } from '../src/types.ts';
import { DRAFT, harness, makeListing, photoUpload, platform } from './helpers.ts';

const pending = () => ({ ebay: platform('pending'), mercari: platform('pending') });
const live = (count: number) => ({ ebay: platform('published', { uploadedPhotoCount: count }), mercari: platform('published', { uploadedPhotoCount: count }) });

/** A listing with real photo files 01-a.jpg, 02-b.jpg, ... */
async function withPhotos(t: TestContext, names: string[], extra: Partial<Listing> = {}) {
  const h = await harness(t, {}, [makeListing({ status: 'review', platforms: pending(), ...extra })]);
  const directory = path.join(h.dataDir, 'photos', 'one');
  mkdirSync(directory, { recursive: true });
  const photos = names.map((name, index) => path.join(directory, `0${index + 1}-${name}.jpg`));
  for (const file of photos) writeFileSync(file, file);
  await h.store.update('one', (listing) => void Object.assign(listing, { photos }));
  return { h, photos, names: () => h.listing().photos.map((file) => path.basename(file, '.jpg').slice(3)).join('') };
}

// ---- Prices

test('per-site prices are shown and used when listing', async (t) => {
  const h = await harness(t, {}, [makeListing({ status: 'review', platforms: pending() })]);
  const asked: Partial<Record<Platform, number>> = {};
  h.browser.onPublish = (listing, on) => ((asked[on] = priceForPlatform(listing.draft!, on)), { status: 'published' });
  await h.command('price ebay 48');
  assert.equal(h.posts.said(/Price: \$45 \(eBay: \$48\)\n/), 1);
  await h.command('mercari $42');
  assert.equal(h.posts.said(/Price: \$45 \(eBay: \$48, Mercari: \$42\)/), 1);
  assert.match(statusMessage(h.store.all(), 0), /\$45 \(eBay: \$48, Mercari: \$42\) - review/);
  await h.command('go live');
  assert.deepEqual(asked, { ebay: 48, mercari: 42 });
});

test('a shared price replaces per-site prices', async (t) => {
  const h = await harness(t, {}, [makeListing({ draft: { ...DRAFT, platformPrices: { ebay: 48 } } })]);
  await h.command('$40');
  assert.deepEqual(h.listing().draft, { ...DRAFT, price: 40 });
  assert.equal(h.posts.said(/Price: \$40\n/), 1);
});

test('drops chain with update and go', async (t) => {
  const h = await harness(t, {}, [makeListing()]);
  const asked: number[] = [];
  h.browser.onUpdate = (listing, on) => (asked.push(priceForPlatform(listing.draft!, on)), { status: 'updated' });
  await h.command('drop 10%, update');
  assert.deepEqual(asked, [40.5, 40.5]);
  await h.command('drop ebay $3, update ebay');
  assert.deepEqual(asked.slice(2), [37.5]);
  assert.deepEqual(h.listing().draft!.platformPrices, { ebay: 37.5 });
  await h.command('drop $5, update');
  assert.deepEqual(asked.slice(3), [32.5, 35.5], 'a drop without a site lowers every price');

  const fresh = await harness(t, {}, [makeListing({ status: 'review', platforms: pending() })]);
  await fresh.command('drop 5, go');
  assert.equal(fresh.listing().draft!.price, 40);
  assert.equal(fresh.browser.calls.length, 2);
});

test('a drop to nothing is refused and blocks go and update', async (t) => {
  for (const drop of ['drop 45', 'drop $60', 'drop 100%', 'drop ebay 45', 'drop 0', 'drop mercari 120%']) {
    const h = await harness(t, {}, [makeListing()]);
    await h.command(`${drop}, update`);
    assert.deepEqual(h.browser.calls, [], drop);
    assert.deepEqual(h.listing().draft, DRAFT, drop);
    assert.equal(h.posts.said(/Cannot drop|less than 100%|not an amount/), 1, drop);
    const fresh = await harness(t, {}, [makeListing({ status: 'review', platforms: pending() })]);
    await fresh.command(`${drop}, go live`);
    assert.deepEqual(fresh.browser.calls, [], drop);
  }
});

test('an AI edit keeps per-site prices unless it changes the price', async (t) => {
  const h = await harness(t, {}, [makeListing({ status: 'review', platforms: pending(), draft: { ...DRAFT, platformPrices: { ebay: 48 } } })]);
  const { platformPrices, ...plain } = h.listing().draft!;
  h.drafts.onRevise = async () => ({ ...plain, title: 'Snappier' }); // as the real one: it knows no per-site prices
  await h.command('make it snappier');
  assert.equal(h.listing().draft!.title, 'Snappier');
  assert.deepEqual(h.listing().draft!.platformPrices, platformPrices);
  h.drafts.onRevise = async (draft) => ({ ...draft, price: 30 });
  await h.command('make it thirty bucks');
  assert.equal(h.listing().draft!.price, 30);
  assert.equal(h.listing().draft!.platformPrices, undefined);
});

// ---- Photos

test('cover and remove photo before listing', async (t) => {
  const { h, photos, names } = await withPhotos(t, ['a', 'b', 'c']);
  await h.command('cover 3');
  assert.equal(names(), 'cab');
  assert.match(h.posts.items.at(-1)!.text, /Photos:\n1\. 03-c\.jpg \(cover\)\n2\. 01-a\.jpg\n3\. 02-b\.jpg\nThese will be used/);
  await h.command('remove photo 2');
  assert.equal(names(), 'cb');
  assert.equal(existsSync(photos[0]!), false);
  assert.ok(existsSync(photos[1]!) && existsSync(photos[2]!));
  assert.equal(h.listing().platforms.ebay!.photosDirty, undefined, 'nothing on the site yet');
  assert.deepEqual(h.browser.calls, []);

  let published: string[] = [];
  h.browser.onPublish = (listing) => ((published = listing.photos), { status: 'draft' });
  await h.command('cover 2, go');
  assert.deepEqual(published, [photos[1], photos[2]]);
});

test('out of range and last-photo changes are refused and block go and update', async (t) => {
  for (const [command, problem] of [['cover 3', /no photo 3 \(this listing has 2\)/], ['cover 0', /no photo 0/], ['remove photo 9', /no photo 9/], ['remove photo 1, remove photo 2', /at least one photo/]] as const) {
    const before = await withPhotos(t, ['a', 'b']);
    await before.h.command(`${command}, go live`);
    assert.deepEqual(before.h.browser.calls, [], command);
    assert.equal(before.names(), 'ab');
    assert.equal(before.h.posts.said(problem), 1, command);
    assert.ok(before.photos.every((file) => existsSync(file)));

    const after = await withPhotos(t, ['a', 'b'], { status: 'listed', platforms: live(2) });
    await after.h.command(`${command}, update`);
    assert.deepEqual(after.h.browser.calls, [], command);
    assert.equal(after.h.listing().platforms.ebay!.photosDirty, undefined);
  }
  const { h, photos } = await withPhotos(t, ['a']);
  await h.command('remove photo 1');
  assert.ok(existsSync(photos[0]!));
  assert.equal(h.listing().photos.length, 1);
});

test('after listing, update replaces the photos on each site until it has worked there', async (t) => {
  const { h, photos } = await withPhotos(t, ['a', 'b', 'c'], { status: 'listed', platforms: live(3) });
  await h.command('cover 3, remove photo 1');
  assert.deepEqual(h.browser.calls, []);
  assert.equal(h.listing().platforms.ebay!.photosDirty, true);
  assert.equal(h.listing().platforms.mercari!.photosDirty, true);
  assert.equal(h.posts.said(/Reply "update" to sync the photos on eBay and Mercari/), 1);

  h.browser.onUpdate = (_l, on) => (on === 'mercari' ? { status: 'error', detail: 'page broke' } : { status: 'updated' });
  await h.command('update');
  const full = [photos[2]!, photos[1]!];
  assert.deepEqual(h.browser.updatedPhotos, [
    { platform: 'ebay', photos: full, sync: 'replace' },
    { platform: 'mercari', photos: full, sync: 'replace' },
  ]);
  assert.equal(h.listing().platforms.ebay!.photosDirty, undefined);
  assert.equal(h.listing().platforms.ebay!.uploadedPhotoCount, 2);
  assert.equal(h.listing().platforms.mercari!.photosDirty, true);

  h.browser.onUpdate = () => ({ status: 'updated' });
  h.browser.updatedPhotos = [];
  await h.command('retry');
  assert.deepEqual(h.browser.updatedPhotos, [{ platform: 'mercari', photos: full, sync: 'replace' }]);
  assert.equal(h.listing().platforms.mercari!.photosDirty, undefined);

  h.browser.updatedPhotos = [];
  await h.addPhotos([photoUpload('d.jpg')], 'update ebay');
  assert.deepEqual(h.browser.updatedPhotos, [{ platform: 'ebay', photos: [h.listing().photos[2]!], sync: 'append' }], 'and adding is quick again');
});

test('a new photo can become the cover in the same message', async (t) => {
  const { h, names } = await withPhotos(t, ['a', 'b'], { status: 'listed', platforms: live(2) });
  await h.addPhotos([photoUpload('c.jpg')], 'cover 3, update');
  assert.equal(names(), 'cab');
  assert.equal(h.posts.said(/Added 1 photo \(total 3\)\.\nPhotos:\n1\. 03-c\.jpg \(cover\)/), 1);
  assert.deepEqual(h.browser.updatedPhotos.map(({ sync, photos }) => [sync, photos.length]), [['replace', 3], ['replace', 3]]);
});

test('cover 1 changes nothing, and drafts promoted with go live are in sync again', async (t) => {
  const drafts = { ebay: platform('draft', { uploadedPhotoCount: 2 }), mercari: platform('draft', { uploadedPhotoCount: 2 }) };
  const { h } = await withPhotos(t, ['a', 'b'], { status: 'listed', platforms: drafts });
  await h.command('cover 1');
  assert.equal(h.listing().platforms.ebay!.photosDirty, undefined);
  await h.command('cover 2');
  assert.equal(h.listing().platforms.ebay!.photosDirty, true);
  await h.command('go live');
  assert.equal(h.listing().platforms.ebay!.status, 'published');
  assert.equal(h.listing().platforms.ebay!.photosDirty, undefined);
});

test('photos cannot change while a site is being updated, or once the item is closed', async (t) => {
  const { h, names } = await withPhotos(t, ['a', 'b'], {
    status: 'listed',
    platforms: { ...live(2), ebay: platform('published', { update: { status: 'updating', attempts: 1 } }) },
  });
  await h.command('remove photo 1');
  assert.equal(names(), 'ab');
  assert.equal(h.posts.said(/Already updating/), 1);
  const closed = await withPhotos(t, ['a', 'b'], { status: 'cancelled' });
  await closed.h.command('remove photo 1');
  assert.equal(closed.names(), 'ab');
  assert.equal(closed.h.posts.said(/This listing is cancelled/), 1);
});

test('reorderListingPhotos reorders photos before listing without marking dirty and publishes in new order', async (t) => {
  const { h, photos, names } = await withPhotos(t, ['a', 'b', 'c']);
  const outcome = await h.app.reorderListingPhotos('one', ['03-c.jpg', '01-a.jpg', '02-b.jpg']);
  assert.equal(outcome.error, undefined);
  assert.equal(names(), 'cab');
  assert.equal(h.listing().platforms.ebay!.photosDirty, undefined);
  assert.equal(h.listing().platforms.mercari!.photosDirty, undefined);
  assert.match(h.posts.items.at(-1)!.text, /Photos:\n1\. 03-c\.jpg \(cover\)\n2\. 01-a\.jpg\n3\. 02-b\.jpg\nThese will be used/);

  let published: string[] = [];
  h.browser.onPublish = (listing) => ((published = listing.photos), { status: 'draft' });
  await h.command('go');
  assert.deepEqual(published, [photos[2], photos[0], photos[1]]);
});

test('reorderListingPhotos after listing marks on-site platforms dirty and syncs with replace', async (t) => {
  const { h, photos, names } = await withPhotos(t, ['a', 'b', 'c'], { status: 'listed', platforms: live(3) });
  const outcome = await h.app.reorderListingPhotos('one', ['02-b.jpg', '03-c.jpg', '01-a.jpg']);
  assert.equal(outcome.error, undefined);
  assert.equal(names(), 'bca');
  assert.equal(h.listing().platforms.ebay!.photosDirty, true);
  assert.equal(h.listing().platforms.mercari!.photosDirty, true);
  assert.equal(h.posts.said(/Reply "update" to sync the photos on eBay and Mercari/), 1);

  await h.command('update');
  const full = [photos[1]!, photos[2]!, photos[0]!];
  assert.deepEqual(h.browser.updatedPhotos, [
    { platform: 'ebay', photos: full, sync: 'replace' },
    { platform: 'mercari', photos: full, sync: 'replace' },
  ]);
  assert.equal(h.listing().platforms.ebay!.photosDirty, undefined);
  assert.equal(h.listing().platforms.mercari!.photosDirty, undefined);
});

test('reorderListingPhotos is a no-op when the order is unchanged', async (t) => {
  const { h, names } = await withPhotos(t, ['a', 'b', 'c'], { status: 'listed', platforms: live(3) });
  const outcome = await h.app.reorderListingPhotos('one', ['01-a.jpg', '02-b.jpg', '03-c.jpg']);
  assert.equal(outcome.error, undefined);
  assert.equal(names(), 'abc');
  assert.equal(h.listing().platforms.ebay!.photosDirty, undefined);
  assert.equal(h.listing().platforms.mercari!.photosDirty, undefined);
  assert.equal(h.posts.items.length, 0);
});

test('reorderListingPhotos validates filenames and enforces status guards', async (t) => {
  const { h, names } = await withPhotos(t, ['a', 'b', 'c'], { status: 'listed', platforms: live(3) });

  // Missing listing
  const missing = await h.app.reorderListingPhotos('nope', ['01-a.jpg']);
  assert.equal(missing.statusCode, 404);

  // Invalid permutations
  for (const badOrder of [
    ['01-a.jpg', '02-b.jpg'],
    ['01-a.jpg', '02-b.jpg', '03-c.jpg', '04-d.jpg'],
    ['01-a.jpg', '01-a.jpg', '03-c.jpg'],
    ['01-a.jpg', '02-b.jpg', 'missing.jpg'],
    ['01-a.jpg', '', '03-c.jpg'],
  ]) {
    const res = await h.app.reorderListingPhotos('one', badOrder);
    assert.equal(res.statusCode, 400, JSON.stringify(badOrder));
  }
  assert.equal(names(), 'abc');
  assert.equal(h.listing().platforms.ebay!.photosDirty, undefined);

  // Status guards: drafting, publishing, updating, sold, delisted, cancelled
  const busyCases: { extra: Partial<Listing>; label: string }[] = [
    { extra: { status: 'drafting' }, label: 'drafting' },
    { extra: { status: 'drafting', importFrom: { platform: 'ebay', url: 'https://www.ebay.com/itm/1', status: 'importing', attempts: 1 } }, label: 'importing' },
    { extra: { status: 'publishing' }, label: 'publishing' },
    { extra: { status: 'listed', platforms: { ...live(2), ebay: platform('published', { update: { status: 'updating', attempts: 1 } }) } }, label: 'updating' },
    { extra: { status: 'sold' }, label: 'sold' },
    { extra: { status: 'delisted' }, label: 'delisted' },
    { extra: { status: 'cancelled' }, label: 'cancelled' },
  ];
  for (const { extra, label } of busyCases) {
    const caseH = await withPhotos(t, ['a', 'b'], extra);
    const res = await caseH.h.app.reorderListingPhotos('one', ['02-b.jpg', '01-a.jpg']);
    assert.equal(res.statusCode, 409, label);
    assert.equal(caseH.names(), 'ab', label);
  }
});
