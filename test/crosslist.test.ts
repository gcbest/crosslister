import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { App } from '../src/app.ts';
import { statusMessage } from '../src/messages.ts';
import { JobQueue } from '../src/queue.ts';
import { ListingStore } from '../src/store.ts';
import { priceForPlatform } from '../src/types.ts';
import type { ImportResult, Listing } from '../src/types.ts';
import {
  DRAFT,
  EBAY_LINK,
  FakeBrowser,
  FakeDrafts,
  FakePosts,
  harness,
  importedListing,
  makeListing,
  MERCARI_LINK,
  photoUpload,
  platform,
  tempDir,
} from './helpers.ts';

/** Waits for a condition the background work will make true. */
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(check(), 'timed out');
}

test('a bare eBay link is read, then saved as a Mercari draft (PUBLISH_MODE=draft)', async (t) => {
  const h = await harness(t);
  const created = await h.app.createListingFromLink(`${EBAY_LINK}?hash=item4d&_trksid=p1`);
  assert.ok(created.listing);
  await h.app.idle();
  assert.deepEqual(h.browser.calls, [`import ebay ${EBAY_LINK}`, 'publish mercari draft']);
  assert.equal(h.browser.maxConcurrent, 1);
  const listing = h.listing(created.listing.id);
  assert.equal(listing.status, 'listed');
  assert.equal(listing.mode, 'draft');
  assert.deepEqual(listing.draft, DRAFT);
  assert.equal(listing.importFrom?.status, 'done');
  assert.equal(listing.importFrom?.attempts, 1);
  const ebay = listing.platforms.ebay!;
  assert.equal(ebay.status, 'published');
  assert.equal(ebay.url, EBAY_LINK);
  assert.equal(ebay.platformItemId, '333333333333');
  assert.ok(ebay.publishedAt);
  assert.equal(ebay.uploadedPhotoCount, 2);
  assert.equal(ebay.attempts, 0, 'never published by this app');
  assert.equal(listing.platforms.mercari!.status, 'draft');
  assert.equal(listing.photos.length, 2);
  for (const file of listing.photos) assert.ok(file.startsWith(path.join(h.dataDir, 'photos', listing.id)) && existsSync(file));
  assert.deepEqual(h.images.downloads, ['https://i.ebayimg.com/images/g/abc/1.jpg', 'https://i.ebayimg.com/images/g/abc/2.jpg']);
  assert.deepEqual(h.drafts.created, [], 'no AI draft is needed');
  assert.ok(h.posts.items.every((post) => post.listingId === listing.id));
  assert.match(h.posts.items[0]!.text, /Reading your eBay listing, then save it as a draft on Mercari/);
  assert.match(h.posts.items[1]!.text, /Imported 2 photos[\s\S]*Imported from eBay:[\s\S]*Title: Patagonia[\s\S]*Save it as a draft on Mercari now/);
  assert.match(h.posts.items.at(-1)!.text, /Mercari: draft saved/);
});

test('a Mercari link with "live" is published live on eBay, whatever PUBLISH_MODE says', async (t) => {
  const h = await harness(t, { publishMode: 'draft' });
  let published: Listing | undefined;
  h.browser.onPublish = (listing) => ((published = listing), { status: 'published', url: 'https://www.ebay.com/itm/555555555555', platformItemId: '555555555555' });
  const created = await h.app.createListingFromLink(`crosslist ${MERCARI_LINK} live`);
  assert.ok(created.listing);
  await h.app.idle();
  assert.deepEqual(h.browser.calls, [`import mercari ${MERCARI_LINK}`, 'publish ebay live']);
  assert.equal(published!.platforms.mercari!.status, 'published', 'the source is on file before the copy is made');
  const listing = h.listing(created.listing.id);
  assert.equal(listing.mode, 'live');
  assert.equal(listing.platforms.mercari!.platformItemId, 'm44444444444');
  assert.equal(listing.platforms.ebay!.status, 'published');
  assert.equal(listing.platforms.ebay!.platformItemId, '555555555555');
  assert.deepEqual(h.images.downloads, ['https://u-mercari-images.mercdn.net/photos/1.jpg', 'https://u-mercari-images.mercdn.net/photos/2.jpg']);
});

test('PUBLISH_MODE=live applies to a bare link, and "draft" overrides it', async (t) => {
  const live = await harness(t, { publishMode: 'live' });
  await live.app.createListingFromLink(EBAY_LINK);
  await live.app.idle();
  assert.deepEqual(live.browser.calls.slice(1), ['publish mercari live']);

  const draft = await harness(t, { publishMode: 'live' });
  await draft.app.createListingFromLink(`${EBAY_LINK} go draft`);
  await draft.app.idle();
  assert.deepEqual(draft.browser.calls.slice(1), ['publish mercari draft']);
});

test('the copy never touches the source, even if the source is only a draft', async (t) => {
  const h = await harness(t, { publishMode: 'live' });
  h.browser.onImport = (url, on) => importedListing(url, on, { status: 'draft' });
  await h.app.createListingFromLink(EBAY_LINK);
  await h.app.idle();
  assert.deepEqual(h.browser.calls.slice(1), ['publish mercari live'], 'the eBay draft is not promoted');
  const listing = h.listing();
  assert.equal(listing.platforms.ebay!.status, 'draft');
  assert.equal(listing.platforms.ebay!.publishedAt, undefined);
});

test('edits in the link text apply to the copy; the source keeps its real price', async (t) => {
  const h = await harness(t);
  let mercariPrice: number | undefined;
  h.browser.onPublish = (listing, on) => ((mercariPrice = priceForPlatform(listing.draft!, on)), { status: 'draft' });
  const created = await h.app.createListingFromLink(`${EBAY_LINK} price 40, shipping heavy, flaws none`);
  assert.ok(created.listing);
  await h.app.idle();
  assert.deepEqual(h.browser.calls.slice(1), ['publish mercari draft']);
  assert.equal(mercariPrice, 40);
  const { flaws, ...rest } = DRAFT;
  assert.deepEqual(h.listing(created.listing.id).draft, { ...rest, price: 40, shippingTier: 'heavy', platformPrices: { ebay: 45 } });
  assert.match(h.posts.items[1]!.text, /Price: \$40 \(eBay: \$45\)/);

  // "update ebay" pushes edits to the source later, like any listing.
  await h.command('price 42, update ebay', created.listing.id);
  assert.deepEqual(h.browser.calls.slice(2), [`update ebay ${created.listing.id}`]);
});

test('a bad edit, a review request or a free-text change holds the copy until "go"', async (t) => {
  const bad = await harness(t);
  const badCreated = await bad.app.createListingFromLink(`${EBAY_LINK} condition shiny`);
  await bad.app.idle();
  assert.deepEqual(bad.browser.calls, [`import ebay ${EBAY_LINK}`]);
  assert.equal(bad.listing(badCreated.listing!.id).status, 'listed');
  assert.equal(bad.listing(badCreated.listing!.id).platforms.mercari!.status, 'pending');
  assert.match(bad.posts.items.at(-1)!.text, /"shiny" is not a condition[\s\S]*Reply "go" to save it as a draft on Mercari/);
  await bad.command('go live', badCreated.listing!.id);
  assert.deepEqual(bad.browser.calls.slice(1), ['publish mercari live'], 'eBay is left alone');
  assert.equal(bad.listing(badCreated.listing!.id).platforms.ebay!.attempts, 0);

  const review = await harness(t);
  const revCreated = await review.app.createListingFromLink(`${EBAY_LINK} review`);
  await review.app.idle();
  assert.deepEqual(review.browser.calls, [`import ebay ${EBAY_LINK}`]);
  assert.match(review.posts.items[0]!.text, /show it to you before cross-listing to Mercari/);
  await review.command('go', revCreated.listing!.id);
  assert.deepEqual(review.browser.calls.slice(1), ['publish mercari draft']);

  const prose = await harness(t);
  prose.drafts.onRevise = async (draft, instruction) => ({ ...draft, description: `${draft.description} ${instruction}` });
  const proseCreated = await prose.app.createListingFromLink(`${EBAY_LINK} say it comes with the original box`);
  await prose.app.idle();
  assert.deepEqual(prose.drafts.revised, ['say it comes with the original box']);
  assert.deepEqual(prose.browser.calls, [`import ebay ${EBAY_LINK}`], 'an AI change is always shown first');
  assert.match(prose.listing(proseCreated.listing!.id).draft!.description, /original box/);
});

test('the same item is not tracked twice', async (t) => {
  const h = await harness(t, {}, [
    makeListing(), // eBay 111111111111 + Mercari m22222222222, both live
    makeListing({ id: 'closed', status: 'sold', platforms: { ebay: platform('sold', { platformItemId: '333333333333' }), mercari: platform('delisted') } }),
  ]);
  const dupMercari = await h.app.createListingFromLink('https://www.mercari.com/us/item/m22222222222/');
  const dupEbay = await h.app.createListingFromLink('https://www.ebay.co.uk/itm/Fleece/111111111111?x=1');
  await h.app.idle();
  assert.equal(h.store.all().length, 2);
  assert.equal(dupMercari.duplicate, true);
  assert.equal(dupMercari.listing?.id, 'one');
  assert.equal(dupEbay.duplicate, true);
  assert.equal(dupEbay.listing?.id, 'one');
  assert.deepEqual(h.browser.calls, []);

  // A sold listing does not block a new one; two imports of the same new link at once make one listing.
  const [first, second] = await Promise.all([h.app.createListingFromLink(EBAY_LINK), h.app.createListingFromLink(EBAY_LINK)]);
  await h.app.idle();
  assert.equal(h.store.all().length, 3);
  assert.equal((h.browser.calls as string[]).filter((call) => call.startsWith('import')).length, 1);
  assert.equal(Boolean(first.duplicate) !== Boolean(second.duplicate), true);
});

test('one link per request', async (t) => {
  const h = await harness(t);
  const result = await h.app.createListingFromLink(`${EBAY_LINK} ${MERCARI_LINK}`);
  assert.equal(h.store.all().length, 0);
  assert.match(result.error ?? '', /one link at a time/);
});

test('a sold or vanished source is not cross-listed', async (t) => {
  for (const status of ['sold', 'already_gone'] as const) {
    const h = await harness(t);
    h.browser.onImport = () => ({ status });
    const created = await h.app.createListingFromLink(EBAY_LINK);
    await h.app.idle();
    assert.deepEqual(h.browser.calls, [`import ebay ${EBAY_LINK}`]);
    const listing = h.listing(created.listing!.id);
    assert.equal(listing.status, 'cancelled');
    assert.equal(listing.importFrom?.status, status);
    assert.match(h.posts.items.at(-1)!.text, status === 'sold' ? /has already sold, so nothing was cross-listed/ : /no longer for sale/);
    assert.deepEqual(h.images.downloads, []);
    await h.command('go', listing.id);
    assert.equal(h.browser.calls.length, 1, 'and "go" afterwards does nothing');
  }
});

test('needs_human notifies, and "retry" reads it again and cross-lists', async (t) => {
  const h = await harness(t);
  h.browser.onImport = () => ({ status: 'needs_human', detail: 'eBay <login> page' });
  const created = await h.app.createListingFromLink(`${EBAY_LINK} live`);
  const id = created.listing!.id;
  await h.app.idle();
  let listing = h.listing(id);
  assert.equal(listing.status, 'error');
  assert.equal(listing.importFrom?.status, 'needs_human');
  assert.match(h.posts.items.at(-1)!.text, /Reading the eBay listing needs you in Chrome.*eBay <login> page[\s\S]*reply "retry"/);
  await h.command('go', id);
  assert.equal(h.browser.calls.length, 1, '"go" does not skip the import');
  assert.match(h.posts.items.at(-1)!.text, /no draft yet/);

  h.browser.onImport = (url, on) => importedListing(url, on);
  await h.command('retry', id);
  assert.deepEqual(h.browser.calls, [`import ebay ${EBAY_LINK}`, `import ebay ${EBAY_LINK}`, 'publish mercari live']);
  listing = h.listing(id);
  assert.equal(listing.importFrom?.attempts, 2);
  assert.equal(listing.platforms.mercari!.status, 'published');
});

test('an import error can be retried or cancelled', async (t) => {
  const h = await harness(t);
  h.browser.onImport = () => ({ status: 'error', detail: 'page did not load' });
  const created = await h.app.createListingFromLink(EBAY_LINK);
  const id = created.listing!.id;
  await h.app.idle();
  assert.match(h.posts.items.at(-1)!.text, /Could not read the eBay listing: page did not load\nReply "retry"/);
  h.browser.onImport = () => { throw new Error('opencode crashed'); };
  await h.command('retry', id);
  assert.match(h.posts.items.at(-1)!.text, /opencode crashed/);
  await h.command('cancel', id);
  assert.equal(h.listing(id).status, 'cancelled');
  assert.equal(h.posts.items.at(-1)!.text, 'Cancelled.');
  await h.command('retry', id);
  assert.equal(h.browser.calls.length, 2);
});

test('cancel while the listing is being read: nothing is cross-listed', async (t) => {
  const h = await harness(t);
  let release!: () => void;
  const reading = new Promise<void>((resolve) => (release = resolve));
  let started!: () => void;
  const began = new Promise<void>((resolve) => (started = resolve));
  h.browser.onImport = async (url, on) => {
    started();
    await reading;
    return importedListing(url, on);
  };
  const created = await h.app.createListingFromLink(EBAY_LINK);
  const id = created.listing!.id;
  await began;
  await h.app.runListingCommand(id, 'status');
  await h.app.runListingCommand(id, 'cancel');
  await until(() => h.posts.said(/Cancelling/) === 1);
  release();
  await h.app.idle();
  assert.deepEqual(h.browser.calls, [`import ebay ${EBAY_LINK}`]);
  assert.equal(h.listing(id).status, 'cancelled');
  assert.equal(h.posts.said(/^importing\n/), 1);
  assert.equal(h.posts.said(/Cancelling. Nothing will be cross-listed/), 1);
  assert.equal(h.posts.said(/Cancelled. Nothing was cross-listed/), 1);
  assert.deepEqual(h.images.downloads, []);
});

test('cancel before the browser gets to it skips the import', async (t) => {
  const h = await harness(t, {}, [makeListing({ status: 'review', platforms: { ebay: platform('pending'), mercari: platform('pending') } })]);
  let release!: () => void;
  const blocking = new Promise<void>((resolve) => (release = resolve));
  h.browser.onPublish = async () => (await blocking, { status: 'draft' });
  void h.app.runListingCommand('one', 'go');
  await until(() => h.browser.calls.length === 1);
  const created = await h.app.createListingFromLink(EBAY_LINK);
  const id = created.listing!.id;
  await until(() => h.posts.said(/Reading your eBay listing/) === 1);
  await h.app.runListingCommand(id, 'cancel');
  await until(() => h.posts.said(/Cancelling/) === 1);
  release();
  await h.app.idle();
  assert.ok(!h.browser.calls.some((call) => call.startsWith('import')));
  assert.equal(h.listing(id).status, 'cancelled');
  assert.equal(h.posts.items.filter((post) => post.listingId === id && /Cancelled. Nothing was cross-listed/.test(post.text)).length, 1);
});

test('photos: partial failures are reported, none at all is a retryable error', async (t) => {
  const h = await harness(t);
  h.images.fail.add('https://i.ebayimg.com/images/g/abc/1.jpg');
  const created = await h.app.createListingFromLink(EBAY_LINK);
  await h.app.idle();
  assert.equal(h.listing(created.listing!.id).photos.length, 1);
  assert.match(h.posts.items[1]!.text, /Imported 1 photo\.\nSkipped 1 photo\(s\):\nebay-1: download failed/);
  assert.equal(h.listing(created.listing!.id).platforms.ebay!.uploadedPhotoCount, 1);

  const none = await harness(t);
  none.images.fail.add('https://i.ebayimg.com/images/g/abc/1.jpg').add('https://i.ebayimg.com/images/g/abc/2.jpg');
  const noneCreated = await none.app.createListingFromLink(EBAY_LINK);
  const noneId = noneCreated.listing!.id;
  await none.app.idle();
  assert.equal(none.listing(noneId).status, 'error');
  assert.match(none.posts.items.at(-1)!.text, /Could not read the eBay listing: No photo could be downloaded from the listing/);
  assert.deepEqual(none.browser.calls, [`import ebay ${EBAY_LINK}`]);
  none.images.fail.clear();
  await none.command('retry', noneId);
  assert.equal(none.listing(noneId).status, 'listed');
  assert.equal(none.listing(noneId).photos.length, 2);
});

test('Mercari takes at most 12 photos', async (t) => {
  const h = await harness(t);
  h.browser.onImport = (url, on) =>
    importedListing(url, on, { photoUrls: Array.from({ length: 15 }, (_, i) => `https://i.ebayimg.com/images/g/${i}/s-l1600.jpg`) });
  await h.app.createListingFromLink(EBAY_LINK);
  await h.app.idle();
  assert.equal(h.images.downloads.length, 12);
  assert.equal(h.listing().photos.length, 12);
  assert.match(h.posts.items[1]!.text, /Mercari takes at most 12 photos/);
});

test('extra photos attached to a link import are added after the listing\'s own', async (t) => {
  const h = await harness(t);
  const created = await h.app.createListingFromLink(`crosslist ${EBAY_LINK}`, [photoUpload('extra.jpg')]);
  await h.app.idle();
  const listing = h.listing(created.listing!.id);
  assert.deepEqual(listing.photos.map((file) => path.basename(file)), ['01-ebay-1.jpg', '02-ebay-2.jpg', '03-extra.jpg']);
  assert.equal(listing.platforms.ebay!.uploadedPhotoCount, 2, '"update ebay" would add the extra one there');
  assert.deepEqual(h.drafts.created, []);
});

test('a restart during an import never re-runs it silently', async (t) => {
  const listing = makeListing({
    status: 'drafting',
    mode: 'draft',
    draft: null,
    platforms: { ebay: platform('pending'), mercari: platform('pending') },
    importFrom: { platform: 'ebay', url: EBAY_LINK, platformItemId: '333333333333', status: 'importing', attempts: 1 },
  });
  const cancelled = makeListing({ ...structuredClone(listing), id: 'two', cancelRequested: true });
  const h = await harness(t, {}, [listing, cancelled]);
  await h.app.recover();
  await h.app.idle();
  assert.deepEqual(h.browser.calls, []);
  const recovered = h.listing('one');
  assert.equal(recovered.status, 'error');
  assert.equal(recovered.importFrom?.status, 'error');
  assert.equal(recovered.importFrom?.detail, 'interrupted by a restart');
  assert.match(h.posts.items.find((post) => post.listingId === 'one')!.text, /Importing the eBay listing was interrupted[\s\S]*Reply "retry"/);
  assert.equal(h.listing('two').status, 'cancelled');
  assert.match(h.posts.items.find((post) => post.listingId === 'two')!.text, /Cancelled/);

  await h.command('retry', 'one');
  assert.deepEqual(h.browser.calls, [`import ebay ${EBAY_LINK}`, 'publish mercari draft']);
});

test('a listing file from before imports existed still loads and works', async (t) => {
  const h = await harness(t, {}, [makeListing({ status: 'review', platforms: { ebay: platform('pending'), mercari: platform('pending') } })]);
  assert.equal(h.listing().importFrom, undefined);
  await h.command('go');
  assert.deepEqual(h.browser.calls, ['publish ebay draft', 'publish mercari draft']);
});

test('once cross-listed, a sale on the copy delists the source', async (t) => {
  const h = await harness(t, { publishMode: 'live' });
  h.browser.onPublish = () => ({ status: 'published', url: 'https://www.mercari.com/us/item/m55555555555/' });
  const created = await h.app.createListingFromLink(EBAY_LINK);
  await h.app.idle();
  h.browser.onSales = (on) =>
    on === 'mercari' ? { status: 'ok', items: [{ title: DRAFT.title, platformItemId: 'm55555555555' }] } : { status: 'ok', items: [] };
  await h.app.tick();
  await h.app.idle();
  const listing = h.listing(created.listing!.id);
  assert.equal(listing.status, 'sold');
  assert.equal(listing.soldOn, 'mercari');
  assert.ok(h.browser.calls.includes(`delist ebay ${listing.id}`));
  assert.equal(listing.platforms.ebay!.status, 'delisted');
});

test('once cross-listed, a sale on the source delists the copy, and the browser never overlaps', async (t) => {
  const h = await harness(t, { publishMode: 'live' });
  const first = await h.app.createListingFromLink(EBAY_LINK);
  await h.app.createListingFromLink(MERCARI_LINK);
  await h.app.idle();
  assert.equal(h.browser.maxConcurrent, 1);
  assert.equal(h.store.all().length, 2);
  const fromEbay = first.listing!;
  h.browser.onSales = (on) => (on === 'ebay' ? { status: 'ok', items: [{ title: DRAFT.title, platformItemId: '333333333333' }] } : { status: 'ok', items: [] });
  await h.app.tick();
  await h.app.idle();
  assert.equal(h.listing(fromEbay.id).status, 'sold');
  assert.ok(h.browser.calls.includes(`delist mercari ${fromEbay.id}`));
});

test('status shows an import in progress, and blocks edits/delists while importing', async (t) => {
  const h = await harness(t);
  let release!: () => void;
  const reading = new Promise<void>((resolve) => (release = resolve));
  h.browser.onImport = async (url, on) => (await reading, importedListing(url, on));
  const created = await h.app.createListingFromLink(EBAY_LINK);
  const id = created.listing!.id;
  await until(() => h.browser.calls.length === 1);
  assert.match(statusMessage(h.store.all(), 1), new RegExp(`\\*${EBAY_LINK.replace(/[./]/g, '\\$&')}\\* - importing`));
  await h.app.runListingCommand(id, 'price 40');
  await h.app.runListingCommand(id, 'delist');
  release();
  await h.app.idle();
  assert.equal(h.posts.said(/^Still importing\. One moment\.$/), 1);
  assert.equal(h.posts.said(/^Still importing\. Try again when that has finished\.$/), 1);
  assert.equal(h.listing(id).platforms.mercari!.status, 'draft');
});

test('the default photo downloader refuses non-marketplace hosts without the network', async (t) => {
  const dataDir = tempDir(t);
  const store = new ListingStore(path.join(dataDir, 'listings.json'));
  const posts = new FakePosts();
  const browser = new FakeBrowser();
  browser.onImport = (url, on): ImportResult => importedListing(url, on, { photoUrls: ['https://127.0.0.1/a.jpg'] });
  const app = new App(
    { publishMode: 'draft', saleCheckIntervalMinutes: 0, dryRun: false, dataDir },
    { post: (text, listingId) => posts.post(text, listingId), store, queue: new JobQueue(), drafts: new FakeDrafts(), browser, log: () => {} },
  );
  t.after(() => app.stop());
  await app.createListingFromLink(EBAY_LINK);
  await app.idle();
  assert.equal(store.all()[0]!.status, 'error');
  assert.match(posts.items.at(-1)!.text, /No photo could be downloaded[\s\S]*Refusing to download a photo from https:\/\/127\.0\.0\.1/);
});

test('review mode keeps the requested mode on "go", never promotes a draft source, and can be cancelled safely', async (t) => {
  const h = await harness(t, { publishMode: 'draft' });
  h.browser.onImport = (url, on) => importedListing(url, on, { status: 'draft' });
  const created = await h.app.createListingFromLink(`${EBAY_LINK} live review`);
  const id = created.listing!.id;
  await h.app.idle();
  assert.deepEqual(h.browser.calls, [`import ebay ${EBAY_LINK}`]);
  assert.equal(h.listing(id).mode, 'live');
  assert.equal(h.listing(id).platforms.ebay!.status, 'draft');

  // Replying "go" uses the listing's requested "live" mode and never promotes the eBay draft.
  await h.command('go', id);
  assert.deepEqual(h.browser.calls, [`import ebay ${EBAY_LINK}`, 'publish mercari live']);
  assert.equal(h.listing(id).platforms.ebay!.status, 'draft');
  assert.equal(h.listing(id).platforms.mercari!.status, 'published');

  // Cancelling a reviewed import before the copy is listed drops tracking without asking to delist the source.
  const c = await harness(t);
  const cCreated = await c.app.createListingFromLink(`${EBAY_LINK} review`);
  await c.app.idle();
  await c.command('cancel', cCreated.listing!.id);
  assert.equal(c.listing(cCreated.listing!.id).status, 'cancelled');
  assert.match(c.posts.items.at(-1)!.text, /Your eBay listing was left alone, and nothing was listed on Mercari/);
  assert.deepEqual(c.browser.calls, [`import ebay ${EBAY_LINK}`]);
});

test('duplicate detection catches listings tracked only by URL and interrupted queued copies can be retried', async (t) => {
  const h = await harness(t, {}, [
    makeListing({
      platforms: {
        ebay: platform('published', { url: 'https://www.ebay.com/itm/111111111111', platformItemId: undefined }),
        mercari: platform('published'),
      },
    }),
  ]);
  const dup = await h.app.createListingFromLink('https://www.ebay.co.uk/itm/Patagonia-Jacket/111111111111');
  await h.app.idle();
  assert.equal(h.store.all().length, 1);
  assert.equal(dup.duplicate, true);

  const r = await harness(t, { publishMode: 'live' }, [
    makeListing({
      id: 'imp',
      status: 'publishing',
      mode: 'live',
      importFrom: { platform: 'ebay', url: EBAY_LINK, platformItemId: '333333333333', status: 'done', attempts: 1 },
      platforms: {
        ebay: platform('draft', { attempts: 0, url: EBAY_LINK, platformItemId: '333333333333' }),
        mercari: platform('queued', { attempts: 0 }),
      },
    }),
  ]);
  await r.app.recover();
  await r.command('retry', 'imp');
  assert.deepEqual(r.browser.calls, ['publish mercari live']);
  assert.equal(r.listing('imp').platforms.ebay!.status, 'draft');
  assert.equal(r.listing('imp').platforms.mercari!.status, 'published');
});
