import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { App } from '../src/app.ts';
import { JobQueue } from '../src/queue.ts';
import { ListingStore } from '../src/store.ts';
import { priceForPlatform } from '../src/types.ts';
import type { ImportResult, Listing } from '../src/types.ts';
import {
  BOT,
  CHANNEL,
  DRAFT,
  EBAY_LINK,
  FakeBrowser,
  FakeDrafts,
  FakeSlack,
  harness,
  importedListing,
  makeListing,
  MERCARI_LINK,
  photo,
  platform,
  tempDir,
  USER,
} from './helpers.ts';

/** Waits for a condition the background work will make true. */
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(check(), 'timed out');
}

const linkPost = (ts: string, text: string, extra: Record<string, unknown> = {}) => ({ ts, text, ...extra });

test('a bare eBay link is read, then saved as a Mercari draft (PUBLISH_MODE=draft)', async (t) => {
  const h = await harness(t);
  h.send(linkPost('500.1', `<${EBAY_LINK}?hash=item4d&amp;_trksid=p1>`));
  await h.app.idle();
  assert.deepEqual(h.browser.calls, [`import ebay ${EBAY_LINK}`, 'publish mercari draft']);
  assert.equal(h.browser.maxConcurrent, 1);
  const listing = h.listing();
  assert.equal(listing.threadTs, '500.1');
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
  assert.deepEqual(h.slack.downloads, [], 'the Slack token is never used for listing photos');
  assert.deepEqual(h.drafts.created, [], 'no AI draft is needed');
  assert.ok(h.slack.posts.every((post) => post.threadTs === '500.1'));
  assert.match(h.slack.posts[0]!.text, /Reading your eBay listing, then save it as a draft on Mercari/);
  assert.match(h.slack.posts[1]!.text, /Imported 2 photos[\s\S]*Imported from eBay:[\s\S]*Title: Patagonia[\s\S]*Save it as a draft on Mercari now/);
  assert.match(h.slack.posts.at(-1)!.text, /Mercari: draft saved/);
});

test('a Mercari link with "live" is published live on eBay, whatever PUBLISH_MODE says', async (t) => {
  const h = await harness(t, { publishMode: 'draft' });
  let published: Listing | undefined;
  h.browser.onPublish = (listing, on) => ((published = listing), { status: 'published', url: 'https://www.ebay.com/itm/555555555555', platformItemId: '555555555555' });
  h.send(linkPost('500.1', `crosslist <${MERCARI_LINK}|mercari.com/us/item/m44444444444> live`));
  await h.app.idle();
  assert.deepEqual(h.browser.calls, [`import mercari ${MERCARI_LINK}`, 'publish ebay live']);
  assert.equal(published!.platforms.mercari!.status, 'published', 'the source is on file before the copy is made');
  const listing = h.listing();
  assert.equal(listing.mode, 'live');
  assert.equal(listing.platforms.mercari!.platformItemId, 'm44444444444');
  assert.equal(listing.platforms.ebay!.status, 'published');
  assert.equal(listing.platforms.ebay!.platformItemId, '555555555555');
  assert.deepEqual(h.images.downloads, ['https://u-mercari-images.mercdn.net/photos/1.jpg', 'https://u-mercari-images.mercdn.net/photos/2.jpg']);
});

test('PUBLISH_MODE=live applies to a bare link, and "draft" overrides it', async (t) => {
  const live = await harness(t, { publishMode: 'live' });
  live.send(linkPost('500.1', EBAY_LINK));
  await live.app.idle();
  assert.deepEqual(live.browser.calls.slice(1), ['publish mercari live']);

  const draft = await harness(t, { publishMode: 'live' });
  draft.send(linkPost('500.1', `${EBAY_LINK} go draft`));
  await draft.app.idle();
  assert.deepEqual(draft.browser.calls.slice(1), ['publish mercari draft']);
});

test('the copy never touches the source, even if the source is only a draft', async (t) => {
  const h = await harness(t, { publishMode: 'live' });
  h.browser.onImport = (url, on) => importedListing(url, on, { status: 'draft' });
  h.send(linkPost('500.1', EBAY_LINK));
  await h.app.idle();
  assert.deepEqual(h.browser.calls.slice(1), ['publish mercari live'], 'the eBay draft is not promoted');
  const listing = h.listing();
  assert.equal(listing.platforms.ebay!.status, 'draft');
  assert.equal(listing.platforms.ebay!.publishedAt, undefined);
});

test('edits in the link message apply to the copy; the source keeps its real price', async (t) => {
  const h = await harness(t);
  let mercariPrice: number | undefined;
  h.browser.onPublish = (listing, on) => ((mercariPrice = priceForPlatform(listing.draft!, on)), { status: 'draft' });
  h.send(linkPost('500.1', `<${EBAY_LINK}> price 40, shipping heavy, flaws none`));
  await h.app.idle();
  assert.deepEqual(h.browser.calls.slice(1), ['publish mercari draft']);
  assert.equal(mercariPrice, 40);
  const { flaws, ...rest } = DRAFT;
  assert.deepEqual(h.listing().draft, { ...rest, price: 40, shippingTier: 'heavy', platformPrices: { ebay: 45 } });
  assert.match(h.slack.posts[1]!.text, /Price: \$40 \(eBay: \$45\)/);

  // "update ebay" pushes edits to the source later, like any listing.
  await h.reply('price 42, update ebay', '500.1');
  assert.deepEqual(h.browser.calls.slice(2), [`update ebay ${h.listing().id}`]);
});

test('a bad edit, a review request or a free-text change holds the copy until "go"', async (t) => {
  const bad = await harness(t);
  bad.send(linkPost('500.1', `${EBAY_LINK} condition shiny`));
  await bad.app.idle();
  assert.deepEqual(bad.browser.calls, [`import ebay ${EBAY_LINK}`]);
  assert.equal(bad.listing().status, 'listed');
  assert.equal(bad.listing().platforms.mercari!.status, 'pending');
  assert.match(bad.slack.posts.at(-1)!.text, /"shiny" is not a condition[\s\S]*Reply "go" to save it as a draft on Mercari/);
  await bad.reply('go live', '500.1');
  assert.deepEqual(bad.browser.calls.slice(1), ['publish mercari live'], 'eBay is left alone');
  assert.equal(bad.listing().platforms.ebay!.attempts, 0);

  const review = await harness(t);
  review.send(linkPost('500.1', `${EBAY_LINK} review`));
  await review.app.idle();
  assert.deepEqual(review.browser.calls, [`import ebay ${EBAY_LINK}`]);
  assert.match(review.slack.posts[0]!.text, /show it to you before cross-listing to Mercari/);
  await review.reply('go', '500.1');
  assert.deepEqual(review.browser.calls.slice(1), ['publish mercari draft']);

  const prose = await harness(t);
  prose.drafts.onRevise = async (draft, instruction) => ({ ...draft, description: `${draft.description} ${instruction}` });
  prose.send(linkPost('500.1', `${EBAY_LINK} say it comes with the original box`));
  await prose.app.idle();
  assert.deepEqual(prose.drafts.revised, ['say it comes with the original box']);
  assert.deepEqual(prose.browser.calls, [`import ebay ${EBAY_LINK}`], 'an AI change is always shown first');
  assert.match(prose.listing().draft!.description, /original box/);
});

test('the same item is not tracked twice', async (t) => {
  const h = await harness(t, {}, [
    makeListing(), // eBay 111111111111 + Mercari m22222222222, both live
    makeListing({ id: 'closed', threadTs: '90.1', status: 'sold', platforms: { ebay: platform('sold', { platformItemId: '333333333333' }), mercari: platform('delisted') } }),
  ]);
  h.send(linkPost('500.1', 'https://www.mercari.com/us/item/m22222222222/'));
  h.send(linkPost('500.2', 'https://www.ebay.co.uk/itm/Fleece/111111111111?x=1'));
  await h.app.idle();
  assert.equal(h.store.all().length, 2);
  assert.equal(h.slack.said(/Already tracking this Mercari item \(\*Patagonia/), 1);
  assert.equal(h.slack.said(/Already tracking this eBay item/), 1);
  assert.equal(h.slack.posts.find((post) => /Already tracking this Mercari/.test(post.text))!.threadTs, '500.1');
  assert.deepEqual(h.browser.calls, []);

  // A sold listing does not block a new one; two posts of the same new link at once make one listing.
  h.send(linkPost('600.1', EBAY_LINK));
  h.send(linkPost('600.2', `<${EBAY_LINK}>`));
  await h.app.idle();
  assert.equal(h.store.all().length, 3);
  assert.equal((h.browser.calls as string[]).filter((call) => call.startsWith('import')).length, 1);
  assert.equal(h.slack.posts.filter((post) => post.threadTs === '600.2' && /Already tracking/.test(post.text)).length, 1);

  // A redelivered message is ignored quietly.
  h.send(linkPost('600.1', EBAY_LINK));
  await h.app.idle();
  assert.equal(h.store.all().length, 3);
});

test('one link per message', async (t) => {
  const h = await harness(t);
  h.send(linkPost('500.1', `${EBAY_LINK} ${MERCARI_LINK}`));
  await h.app.idle();
  assert.equal(h.store.all().length, 0);
  assert.equal(h.slack.said(/one link per message/), 1);
  assert.equal(h.store.lastSeenTs, '500.1');
});

test('a sold or vanished source is not cross-listed', async (t) => {
  for (const status of ['sold', 'already_gone'] as const) {
    const h = await harness(t);
    h.browser.onImport = () => ({ status });
    h.send(linkPost('500.1', EBAY_LINK));
    await h.app.idle();
    assert.deepEqual(h.browser.calls, [`import ebay ${EBAY_LINK}`]);
    const listing = h.listing();
    assert.equal(listing.status, 'cancelled');
    assert.equal(listing.importFrom?.status, status);
    assert.match(h.slack.posts.at(-1)!.text, status === 'sold' ? /has already sold, so nothing was cross-listed/ : /no longer for sale/);
    assert.deepEqual(h.images.downloads, []);
    await h.reply('go', '500.1');
    assert.equal(h.browser.calls.length, 1, 'and "go" afterwards does nothing');
  }
});

test('needs_human pings, and "retry" reads it again and cross-lists', async (t) => {
  const h = await harness(t);
  h.browser.onImport = () => ({ status: 'needs_human', detail: 'eBay <login> page' });
  h.send(linkPost('500.1', `${EBAY_LINK} live`));
  await h.app.idle();
  let listing = h.listing();
  assert.equal(listing.status, 'error');
  assert.equal(listing.importFrom?.status, 'needs_human');
  assert.match(h.slack.posts.at(-1)!.text, new RegExp(`<@${USER}> Reading the eBay listing needs you in Chrome.*eBay &lt;login&gt; page[\\s\\S]*reply "retry"`));
  await h.reply('go', '500.1');
  assert.equal(h.browser.calls.length, 1, '"go" does not skip the import');
  assert.match(h.slack.posts.at(-1)!.text, /no draft yet/);

  h.browser.onImport = (url, on) => importedListing(url, on);
  await h.reply('retry', '500.1');
  assert.deepEqual(h.browser.calls, [`import ebay ${EBAY_LINK}`, `import ebay ${EBAY_LINK}`, 'publish mercari live']);
  listing = h.listing();
  assert.equal(listing.importFrom?.attempts, 2);
  assert.equal(listing.platforms.mercari!.status, 'published');
});

test('an import error can be retried or cancelled', async (t) => {
  const h = await harness(t);
  h.browser.onImport = () => ({ status: 'error', detail: 'page did not load' });
  h.send(linkPost('500.1', EBAY_LINK));
  await h.app.idle();
  assert.match(h.slack.posts.at(-1)!.text, /Could not read the eBay listing: page did not load\nReply "retry"/);
  assert.doesNotMatch(h.slack.posts.at(-1)!.text, /<@/);
  h.browser.onImport = () => { throw new Error('opencode crashed'); };
  await h.reply('retry', '500.1');
  assert.match(h.slack.posts.at(-1)!.text, /opencode crashed/);
  await h.reply('cancel', '500.1');
  assert.equal(h.listing().status, 'cancelled');
  assert.equal(h.slack.posts.at(-1)!.text, 'Cancelled.');
  await h.reply('retry', '500.1');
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
  h.send(linkPost('500.1', EBAY_LINK));
  await began;
  h.send({ text: 'status', thread_ts: '500.1' });
  h.send({ text: 'cancel', thread_ts: '500.1' });
  await until(() => h.slack.said(/Cancelling/) === 1);
  release();
  await h.app.idle();
  assert.deepEqual(h.browser.calls, [`import ebay ${EBAY_LINK}`]);
  assert.equal(h.listing().status, 'cancelled');
  assert.equal(h.slack.said(/^importing\n/), 1);
  assert.equal(h.slack.said(/Cancelling. Nothing will be cross-listed/), 1);
  assert.equal(h.slack.said(/Cancelled. Nothing was cross-listed/), 1);
  assert.deepEqual(h.images.downloads, []);
});

test('cancel before the browser gets to it skips the import', async (t) => {
  const h = await harness(t, {}, [makeListing({ status: 'review', platforms: { ebay: platform('pending'), mercari: platform('pending') } })]);
  let release!: () => void;
  const blocking = new Promise<void>((resolve) => (release = resolve));
  h.browser.onPublish = async () => (await blocking, { status: 'draft' });
  h.send({ text: 'go', thread_ts: '100.1' });
  await until(() => h.browser.calls.length === 1);
  h.send(linkPost('500.1', EBAY_LINK));
  await until(() => h.slack.said(/Reading your eBay listing/) === 1);
  h.send({ text: 'cancel', thread_ts: '500.1' });
  await until(() => h.slack.said(/Cancelling/) === 1);
  release();
  await h.app.idle();
  assert.ok(!h.browser.calls.some((call) => call.startsWith('import')));
  assert.equal(h.store.findByThread('500.1')!.status, 'cancelled');
  assert.equal(h.slack.posts.filter((post) => post.threadTs === '500.1' && /Cancelled. Nothing was cross-listed/.test(post.text)).length, 1);
});

test('photos: partial failures are reported, none at all is a retryable error', async (t) => {
  const h = await harness(t);
  h.images.fail.add('https://i.ebayimg.com/images/g/abc/1.jpg');
  h.send(linkPost('500.1', EBAY_LINK));
  await h.app.idle();
  assert.equal(h.listing().photos.length, 1);
  assert.match(h.slack.posts[1]!.text, /Imported 1 photo\.\nSkipped 1 photo\(s\):\nebay-1: download failed/);
  assert.equal(h.listing().platforms.ebay!.uploadedPhotoCount, 1);

  const none = await harness(t);
  none.images.fail.add('https://i.ebayimg.com/images/g/abc/1.jpg').add('https://i.ebayimg.com/images/g/abc/2.jpg');
  none.send(linkPost('500.1', EBAY_LINK));
  await none.app.idle();
  assert.equal(none.listing().status, 'error');
  assert.match(none.slack.posts.at(-1)!.text, /Could not read the eBay listing: No photo could be downloaded from the listing/);
  assert.deepEqual(none.browser.calls, [`import ebay ${EBAY_LINK}`]);
  none.images.fail.clear();
  await none.reply('retry', '500.1');
  assert.equal(none.listing().status, 'listed');
  assert.equal(none.listing().photos.length, 2);
});

test('Mercari takes at most 12 photos', async (t) => {
  const h = await harness(t);
  h.browser.onImport = (url, on) =>
    importedListing(url, on, { photoUrls: Array.from({ length: 15 }, (_, i) => `https://i.ebayimg.com/images/g/${i}/s-l1600.jpg`) });
  h.send(linkPost('500.1', EBAY_LINK));
  await h.app.idle();
  assert.equal(h.images.downloads.length, 12);
  assert.equal(h.listing().photos.length, 12);
  assert.match(h.slack.posts[1]!.text, /Mercari takes at most 12 photos/);
});

test('photos attached to a crosslist message are added after the listing\'s own', async (t) => {
  const h = await harness(t);
  h.send(linkPost('500.1', `crosslist ${EBAY_LINK}`, { subtype: 'file_share', files: [photo('extra.jpg')] }));
  await h.app.idle();
  const listing = h.listing();
  assert.deepEqual(listing.photos.map((file) => path.basename(file)), ['01-ebay-1.jpg', '02-ebay-2.jpg', '03-extra.jpg']);
  assert.deepEqual(h.slack.downloads, ['https://files.slack.com/extra.jpg']);
  assert.equal(listing.platforms.ebay!.uploadedPhotoCount, 2, '"update ebay" would add the extra one there');
  assert.deepEqual(h.drafts.created, []);
});

test('a photo post whose note mentions a listing link is still a photo post', async (t) => {
  const h = await harness(t);
  h.send(linkPost('500.1', `$40, same as ${EBAY_LINK} but blue`, { subtype: 'file_share', files: [photo('a.jpg')] }));
  await h.app.idle();
  assert.equal(h.drafts.created.length, 1);
  assert.match(h.drafts.created[0]!.note, /same as/);
  assert.deepEqual(h.browser.calls, []);
  assert.equal(h.listing().importFrom, undefined);
});

test('a restart during an import never re-runs it silently', async (t) => {
  const listing = makeListing({
    status: 'drafting',
    mode: 'draft',
    draft: null,
    threadTs: '500.1',
    platforms: { ebay: platform('pending'), mercari: platform('pending') },
    importFrom: { platform: 'ebay', url: EBAY_LINK, platformItemId: '333333333333', status: 'importing', attempts: 1 },
  });
  const cancelled = makeListing({ ...structuredClone(listing), id: 'two', threadTs: '600.1', cancelRequested: true });
  const h = await harness(t, {}, [listing, cancelled]);
  await h.app.recover();
  await h.app.idle();
  assert.deepEqual(h.browser.calls, []);
  const recovered = h.listing('one');
  assert.equal(recovered.status, 'error');
  assert.equal(recovered.importFrom?.status, 'error');
  assert.equal(recovered.importFrom?.detail, 'interrupted by a restart');
  assert.match(h.slack.posts.find((post) => post.threadTs === '500.1')!.text, /Importing the eBay listing was interrupted[\s\S]*Reply "retry"/);
  assert.equal(h.listing('two').status, 'cancelled');
  assert.match(h.slack.posts.find((post) => post.threadTs === '600.1')!.text, /Cancelled/);

  await h.reply('retry', '500.1');
  assert.deepEqual(h.browser.calls, [`import ebay ${EBAY_LINK}`, 'publish mercari draft']);
});

test('a listing file from before imports existed still loads and works', async (t) => {
  const h = await harness(t, {}, [makeListing({ status: 'review', platforms: { ebay: platform('pending'), mercari: platform('pending') } })]);
  assert.equal(h.listing().importFrom, undefined);
  await h.reply('go');
  assert.deepEqual(h.browser.calls, ['publish ebay draft', 'publish mercari draft']);
});

test('catch-up handles a missed link post and its replies', async (t) => {
  const h = await harness(t);
  await h.store.advanceLastSeenTs('400.000100');
  h.slack.history = [{ type: 'message', user: USER, ts: '500.000100', text: `<${EBAY_LINK}>`, reply_count: 1 }];
  h.slack.replies['500.000100'] = [{ type: 'message', user: USER, ts: '510.000100', thread_ts: '500.000100', text: 'cancel' }];
  await h.app.catchUp();
  await h.app.idle();
  assert.ok(h.slack.fetches.includes('replies 500.000100 400.000100'));
  assert.equal(h.listing().status, 'cancelled', 'the reply was applied after the post');
  assert.deepEqual(h.browser.calls, []);
  assert.equal(h.store.lastSeenTs, '510.000100');
});

test('once cross-listed, a sale on the copy delists the source', async (t) => {
  const h = await harness(t, { publishMode: 'live' });
  h.browser.onPublish = () => ({ status: 'published', url: 'https://www.mercari.com/us/item/m55555555555/' });
  h.send(linkPost('500.1', EBAY_LINK));
  await h.app.idle();
  h.browser.onSales = (on) =>
    on === 'mercari' ? { status: 'ok', items: [{ title: DRAFT.title, platformItemId: 'm55555555555' }] } : { status: 'ok', items: [] };
  await h.app.tick();
  await h.app.idle();
  const listing = h.listing();
  assert.equal(listing.status, 'sold');
  assert.equal(listing.soldOn, 'mercari');
  assert.ok(h.browser.calls.includes(`delist ebay ${listing.id}`));
  assert.equal(listing.platforms.ebay!.status, 'delisted');
});

test('once cross-listed, a sale on the source delists the copy, and the browser never overlaps', async (t) => {
  const h = await harness(t, { publishMode: 'live' });
  h.send(linkPost('500.1', EBAY_LINK));
  h.send(linkPost('500.2', MERCARI_LINK));
  await h.app.idle();
  assert.equal(h.browser.maxConcurrent, 1);
  assert.equal(h.store.all().length, 2);
  const fromEbay = h.store.findByThread('500.1')!;
  h.browser.onSales = (on) => (on === 'ebay' ? { status: 'ok', items: [{ title: DRAFT.title, platformItemId: '333333333333' }] } : { status: 'ok', items: [] });
  await h.app.tick();
  await h.app.idle();
  assert.equal(h.listing(fromEbay.id).status, 'sold');
  assert.ok(h.browser.calls.includes(`delist mercari ${fromEbay.id}`));
});

test('status shows an import in progress, and in the channel', async (t) => {
  const h = await harness(t);
  let release!: () => void;
  const reading = new Promise<void>((resolve) => (release = resolve));
  h.browser.onImport = async (url, on) => (await reading, importedListing(url, on));
  h.send(linkPost('500.1', EBAY_LINK));
  await until(() => h.browser.calls.length === 1);
  h.send({ text: 'status' });
  h.send({ text: 'price 40', thread_ts: '500.1' });
  h.send({ text: 'delist', thread_ts: '500.1' });
  await until(() => h.slack.posts.length === 4);
  release();
  await h.app.idle();
  assert.equal(h.slack.said(new RegExp(`\\*${EBAY_LINK.replace(/[./]/g, '\\$&')}\\* - importing`)), 1);
  assert.equal(h.slack.said(/^Still importing\. One moment\.$/), 1);
  assert.equal(h.slack.said(/^Still importing\. Try again when that has finished\.$/), 1);
  assert.equal(h.listing().platforms.mercari!.status, 'draft');
});

test('the default photo downloader refuses non-marketplace hosts without the network', async (t) => {
  const dataDir = tempDir(t);
  const store = new ListingStore(path.join(dataDir, 'listings.json'));
  const slack = new FakeSlack();
  const browser = new FakeBrowser();
  browser.onImport = (url, on): ImportResult => importedListing(url, on, { photoUrls: ['https://127.0.0.1/a.jpg'] });
  const app = new App(
    { channelId: CHANNEL, botUserId: BOT, allowedUserIds: [], publishMode: 'draft', saleCheckIntervalMinutes: 0, dryRun: false, dataDir },
    { slack, store, queue: new JobQueue(), drafts: new FakeDrafts(), browser, log: () => {} },
  );
  t.after(() => app.stop());
  app.handleEvent({ event: { type: 'message', channel: CHANNEL, user: USER, ts: '500.1', text: EBAY_LINK } });
  await app.idle();
  assert.equal(store.all()[0]!.status, 'error');
  assert.match(slack.posts.at(-1)!.text, /No photo could be downloaded[\s\S]*Refusing to download a photo from https:\/\/127\.0\.0\.1/);
  assert.deepEqual(slack.downloads, []);
});

test('review mode keeps the requested mode on "go", never promotes a draft source, and can be cancelled safely', async (t) => {
  const h = await harness(t, { publishMode: 'draft' });
  h.browser.onImport = (url, on) => importedListing(url, on, { status: 'draft' });
  h.send(linkPost('500.1', `${EBAY_LINK} live review`));
  await h.app.idle();
  assert.deepEqual(h.browser.calls, [`import ebay ${EBAY_LINK}`]);
  assert.equal(h.listing().mode, 'live');
  assert.equal(h.listing().platforms.ebay!.status, 'draft');

  // Replying "go" uses the listing's requested "live" mode and never promotes the eBay draft.
  await h.reply('go', '500.1');
  assert.deepEqual(h.browser.calls, [`import ebay ${EBAY_LINK}`, 'publish mercari live']);
  assert.equal(h.listing().platforms.ebay!.status, 'draft');
  assert.equal(h.listing().platforms.mercari!.status, 'published');

  // Cancelling a reviewed import before the copy is listed drops tracking without asking to delist the source.
  const c = await harness(t);
  c.send(linkPost('500.2', `${EBAY_LINK} review`));
  await c.app.idle();
  await c.reply('cancel', '500.2');
  assert.equal(c.listing().status, 'cancelled');
  assert.match(c.slack.posts.at(-1)!.text, /Your eBay listing was left alone, and nothing was listed on Mercari/);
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
  h.send(linkPost('500.1', 'https://www.ebay.co.uk/itm/Patagonia-Jacket/111111111111'));
  await h.app.idle();
  assert.equal(h.store.all().length, 1);
  assert.equal(h.slack.said(/Already tracking this eBay item/), 1);

  const r = await harness(t, { publishMode: 'live' }, [
    makeListing({
      id: 'imp',
      threadTs: '600.1',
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
  await r.reply('retry', '600.1');
  assert.deepEqual(r.browser.calls, ['publish mercari live']);
  assert.equal(r.listing('imp').platforms.ebay!.status, 'draft');
  assert.equal(r.listing('imp').platforms.mercari!.status, 'published');
});
