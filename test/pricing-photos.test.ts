import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { priceForPlatform } from '../src/types.ts';
import type { Listing, Platform } from '../src/types.ts';
import { DRAFT, harness, makeListing, photo, platform } from './helpers.ts';

const pending = () => ({ ebay: platform('pending'), mercari: platform('pending') });
const live = (count: number) => ({ ebay: platform('published', { uploadedPhotoCount: count }), mercari: platform('published', { uploadedPhotoCount: count }) });

/** A listing with real photo files 01-a.jpg, 02-b.jpg, ... */
async function withPhotos(t: TestContext, names: string[], extra: Partial<Listing> = {}) {
  const h = await harness(t, {}, [makeListing({ status: 'review', platforms: pending(), ...extra })]);
  const directory = path.join(h.dataDir, 'photos', 'one');
  mkdirSync(directory, { recursive: true });
  const photos = names.map((name, index) => path.join(directory, `0${index + 1}-${name}.jpg`));
  for (const file of photos) writeFileSync(file, file);
  const files = names.map((name) => ({ name, url: `https://files.slack.com/${name}` }));
  await h.store.update('one', (listing) => void Object.assign(listing, { photos, files }));
  return { h, photos, names: () => h.listing().photos.map((file) => path.basename(file, '.jpg').slice(3)).join('') };
}

// ---- Prices

test('per-site prices are shown and used when listing', async (t) => {
  const h = await harness(t, {}, [makeListing({ status: 'review', platforms: pending() })]);
  const asked: Partial<Record<Platform, number>> = {};
  h.browser.onPublish = (listing, on) => ((asked[on] = priceForPlatform(listing.draft!, on)), { status: 'published' });
  await h.reply('price ebay 48');
  assert.equal(h.slack.said(/Price: \$45 \(eBay: \$48\)\n/), 1);
  await h.reply('mercari $42');
  assert.equal(h.slack.said(/Price: \$45 \(eBay: \$48, Mercari: \$42\)/), 1);
  await h.channel('status');
  assert.match(h.slack.posts.at(-1)!.text, /\$45 \(eBay: \$48, Mercari: \$42\) - review/);
  await h.reply('go live');
  assert.deepEqual(asked, { ebay: 48, mercari: 42 });
});

test('a shared price replaces per-site prices', async (t) => {
  const h = await harness(t, {}, [makeListing({ draft: { ...DRAFT, platformPrices: { ebay: 48 } } })]);
  await h.reply('$40');
  assert.deepEqual(h.listing().draft, { ...DRAFT, price: 40 });
  assert.equal(h.slack.said(/Price: \$40\n/), 1);
});

test('drops chain with update and go', async (t) => {
  const h = await harness(t, {}, [makeListing()]);
  const asked: number[] = [];
  h.browser.onUpdate = (listing, on) => (asked.push(priceForPlatform(listing.draft!, on)), { status: 'updated' });
  await h.reply('drop 10%, update');
  assert.deepEqual(asked, [40.5, 40.5]);
  await h.reply('drop ebay $3, update ebay');
  assert.deepEqual(asked.slice(2), [37.5]);
  assert.deepEqual(h.listing().draft!.platformPrices, { ebay: 37.5 });
  await h.reply('drop $5, update');
  assert.deepEqual(asked.slice(3), [32.5, 35.5], 'a drop without a site lowers every price');

  const fresh = await harness(t, {}, [makeListing({ status: 'review', platforms: pending() })]);
  await fresh.reply('drop 5, go');
  assert.equal(fresh.listing().draft!.price, 40);
  assert.equal(fresh.browser.calls.length, 2);
});

test('a drop to nothing is refused and blocks go and update', async (t) => {
  for (const drop of ['drop 45', 'drop $60', 'drop 100%', 'drop ebay 45', 'drop 0', 'drop mercari 120%']) {
    const h = await harness(t, {}, [makeListing()]);
    await h.reply(`${drop}, update`);
    assert.deepEqual(h.browser.calls, [], drop);
    assert.deepEqual(h.listing().draft, DRAFT, drop);
    assert.equal(h.slack.said(/Cannot drop|less than 100%|not an amount/), 1, drop);
    const fresh = await harness(t, {}, [makeListing({ status: 'review', platforms: pending() })]);
    await fresh.reply(`${drop}, go live`);
    assert.deepEqual(fresh.browser.calls, [], drop);
  }
});

test('an AI edit keeps per-site prices unless it changes the price', async (t) => {
  const h = await harness(t, {}, [makeListing({ status: 'review', platforms: pending(), draft: { ...DRAFT, platformPrices: { ebay: 48 } } })]);
  const { platformPrices, ...plain } = h.listing().draft!;
  h.drafts.onRevise = async () => ({ ...plain, title: 'Snappier' }); // as the real one: it knows no per-site prices
  await h.reply('make it snappier');
  assert.equal(h.listing().draft!.title, 'Snappier');
  assert.deepEqual(h.listing().draft!.platformPrices, platformPrices);
  h.drafts.onRevise = async (draft) => ({ ...draft, price: 30 });
  await h.reply('make it thirty bucks');
  assert.equal(h.listing().draft!.price, 30);
  assert.equal(h.listing().draft!.platformPrices, undefined);
});

// ---- Photos

test('cover and remove photo before listing', async (t) => {
  const { h, photos, names } = await withPhotos(t, ['a', 'b', 'c']);
  await h.reply('cover 3');
  assert.equal(names(), 'cab');
  assert.deepEqual(h.listing().files.map((file) => file.name), ['c', 'a', 'b']);
  assert.match(h.slack.posts.at(-1)!.text, /Photos:\n1\. 03-c\.jpg \(cover\)\n2\. 01-a\.jpg\n3\. 02-b\.jpg\nThese will be used/);
  await h.reply('remove photo 2');
  assert.equal(names(), 'cb');
  assert.deepEqual(h.listing().files.map((file) => file.name), ['c', 'b']);
  assert.equal(existsSync(photos[0]!), false);
  assert.ok(existsSync(photos[1]!) && existsSync(photos[2]!));
  assert.equal(h.listing().platforms.ebay!.photosDirty, undefined, 'nothing on the site yet');
  assert.deepEqual(h.browser.calls, []);

  let published: string[] = [];
  h.browser.onPublish = (listing) => ((published = listing.photos), { status: 'draft' });
  await h.reply('cover 2, go');
  assert.deepEqual(published, [photos[1], photos[2]]);
});

test('files that do not line up with the photos are left alone', async (t) => {
  const { h, names } = await withPhotos(t, ['a', 'b']);
  await h.store.update('one', (listing) => void listing.files.push({ name: 'failed', url: 'x' }));
  await h.reply('cover 2');
  assert.equal(names(), 'ba');
  assert.deepEqual(h.listing().files.map((file) => file.name), ['a', 'b', 'failed']);
});

test('out of range and last-photo changes are refused and block go and update', async (t) => {
  for (const [command, problem] of [['cover 3', /no photo 3 \(this listing has 2\)/], ['cover 0', /no photo 0/], ['remove photo 9', /no photo 9/], ['remove photo 1, remove photo 2', /at least one photo/]] as const) {
    const before = await withPhotos(t, ['a', 'b']);
    await before.h.reply(`${command}, go live`);
    assert.deepEqual(before.h.browser.calls, [], command);
    assert.equal(before.names(), 'ab');
    assert.equal(before.h.slack.said(problem), 1, command);
    assert.ok(before.photos.every((file) => existsSync(file)));

    const after = await withPhotos(t, ['a', 'b'], { status: 'listed', platforms: live(2) });
    await after.h.reply(`${command}, update`);
    assert.deepEqual(after.h.browser.calls, [], command);
    assert.equal(after.h.listing().platforms.ebay!.photosDirty, undefined);
  }
  const { h, photos } = await withPhotos(t, ['a']);
  await h.reply('remove photo 1');
  assert.ok(existsSync(photos[0]!));
  assert.equal(h.listing().photos.length, 1);
});

test('after listing, update replaces the photos on each site until it has worked there', async (t) => {
  const { h, photos } = await withPhotos(t, ['a', 'b', 'c'], { status: 'listed', platforms: live(3) });
  await h.reply('cover 3, remove photo 1');
  assert.deepEqual(h.browser.calls, []);
  assert.equal(h.listing().platforms.ebay!.photosDirty, true);
  assert.equal(h.listing().platforms.mercari!.photosDirty, true);
  assert.equal(h.slack.said(/Reply "update" to sync the photos on eBay and Mercari/), 1);

  h.browser.onUpdate = (_l, on) => (on === 'mercari' ? { status: 'error', detail: 'page broke' } : { status: 'updated' });
  await h.reply('update');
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
  await h.reply('retry');
  assert.deepEqual(h.browser.updatedPhotos, [{ platform: 'mercari', photos: full, sync: 'replace' }]);
  assert.equal(h.listing().platforms.mercari!.photosDirty, undefined);

  h.browser.updatedPhotos = [];
  await h.reply('update ebay', '100.1', [photo('d.jpg')]);
  assert.deepEqual(h.browser.updatedPhotos, [{ platform: 'ebay', photos: [h.listing().photos[2]!], sync: 'append' }], 'and adding is quick again');
});

test('a new photo can become the cover in the same message', async (t) => {
  const { h, names } = await withPhotos(t, ['a', 'b'], { status: 'listed', platforms: live(2) });
  await h.reply('cover 3, update', '100.1', [photo('c.jpg')]);
  assert.equal(names(), 'cab');
  assert.equal(h.slack.said(/Added 1 photo \(total 3\)\.\nPhotos:\n1\. 03-c\.jpg \(cover\)/), 1);
  assert.deepEqual(h.browser.updatedPhotos.map(({ sync, photos }) => [sync, photos.length]), [['replace', 3], ['replace', 3]]);
});

test('cover 1 changes nothing, and drafts promoted with go live are in sync again', async (t) => {
  const drafts = { ebay: platform('draft', { uploadedPhotoCount: 2 }), mercari: platform('draft', { uploadedPhotoCount: 2 }) };
  const { h } = await withPhotos(t, ['a', 'b'], { status: 'listed', platforms: drafts });
  await h.reply('cover 1');
  assert.equal(h.listing().platforms.ebay!.photosDirty, undefined);
  await h.reply('cover 2');
  assert.equal(h.listing().platforms.ebay!.photosDirty, true);
  await h.reply('go live');
  assert.equal(h.listing().platforms.ebay!.status, 'published');
  assert.equal(h.listing().platforms.ebay!.photosDirty, undefined);
});

test('photos cannot change while a site is being updated, or once the item is closed', async (t) => {
  const { h, names } = await withPhotos(t, ['a', 'b'], {
    status: 'listed',
    platforms: { ...live(2), ebay: platform('published', { update: { status: 'updating', attempts: 1 } }) },
  });
  await h.reply('remove photo 1');
  assert.equal(names(), 'ab');
  assert.equal(h.slack.said(/Already updating/), 1);
  const closed = await withPhotos(t, ['a', 'b'], { status: 'cancelled' });
  await closed.h.reply('remove photo 1');
  assert.equal(closed.names(), 'ab');
  assert.equal(closed.h.slack.said(/This listing is cancelled/), 1);
});
