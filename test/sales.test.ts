import assert from 'node:assert/strict';
import { test } from 'node:test';
import { statusMessage } from '../src/messages.ts';
import { JobQueue } from '../src/queue.ts';
import { SalesMonitor } from '../src/sales.ts';
import type { DelistState, Listing, Platform, SoldItem } from '../src/types.ts';
import { DRAFT, harness, makeListing, platform } from './helpers.ts';
import type { Harness } from './helpers.ts';

const EBAY_SALE: SoldItem = { title: DRAFT.title, platformItemId: '111111111111', soldAt: '2026-11-05' };
const MERCARI_SALE: SoldItem = { title: DRAFT.title, url: 'https://www.mercari.com/us/item/m22222222222/' };

function sells(h: Harness, on: Platform, ...items: SoldItem[]) {
  h.browser.onSales = (checked) => ({ status: 'ok', items: checked === on ? items : [] });
}
const delists = (h: Harness) => h.browser.calls.filter((call) => call.startsWith('delist'));
const untitledIds = (id: string, title: string): Listing =>
  makeListing({ id, draft: { ...DRAFT, title }, platforms: { ebay: platform('published'), mercari: platform('published') } });

test('sold on eBay takes it off Mercari, once', async (t) => {
  const h = await harness(t, {}, [makeListing()]);
  sells(h, 'ebay', EBAY_SALE);
  await h.app.tick();
  const listing = h.listing();
  assert.equal(listing.status, 'sold');
  assert.equal(listing.soldOn, 'ebay');
  assert.match(listing.soldAt!, /^2026-11-05/);
  assert.deepEqual(listing.delistedFrom, ['mercari']);
  assert.equal(listing.platforms.ebay!.status, 'sold');
  assert.equal(listing.platforms.mercari!.status, 'delisted');
  assert.ok(listing.platforms.mercari!.delistedAt);
  assert.ok(h.posts.items.every((post) => post.listingId === 'one'));
  assert.equal(h.posts.said(/sold on eBay/), 1);
  assert.equal(h.posts.said(/delisted on Mercari/), 1);

  const calls = h.browser.calls.length;
  await h.app.tick();
  assert.equal(h.browser.calls.length, calls, 'nothing live, so no browser run');
  assert.deepEqual(delists(h), ['delist mercari one']);
});

test('sold on Mercari ends the eBay listing', async (t) => {
  const h = await harness(t, {}, [makeListing()]);
  sells(h, 'mercari', MERCARI_SALE);
  await h.app.tick();
  assert.equal(h.listing().soldOn, 'mercari');
  assert.deepEqual(h.listing().delistedFrom, ['ebay']);
  assert.deepEqual(delists(h), ['delist ebay one']);
});

test('only platforms with live listings are polled', async (t) => {
  const h = await harness(t, {}, [makeListing({ platforms: { ebay: platform('published'), mercari: platform('draft') } })]);
  await h.app.tick();
  assert.deepEqual(h.browser.calls, ['sales ebay']);
  const none = await harness(t, {}, [makeListing({ platforms: { ebay: platform('draft'), mercari: platform('pending') } })]);
  await none.app.tick();
  assert.deepEqual(none.browser.calls, []);
  await none.checkSales();
  assert.equal(none.posts.said(/No live listings/), 1);
});

test('check sales runs now and reports', async (t) => {
  const h = await harness(t, {}, [makeListing()]);
  await h.checkSales();
  assert.deepEqual(h.browser.calls, ['sales ebay', 'sales mercari']);
  assert.match(h.posts.items.at(-1)!.text, /eBay: 0 recent sale/);
});

test('overlapping checks are skipped', async (t) => {
  const h = await harness(t, {}, [makeListing()]);
  await Promise.all([h.app.tick(), h.app.tick()]);
  assert.deepEqual(h.browser.calls, ['sales ebay', 'sales mercari']);
  const first = h.app.tick();
  await h.checkSales();
  await first;
  assert.equal(h.posts.said(/already queued or running/), 1);
});

test('browser work never overlaps, even with publishing', async (t) => {
  const unlisted = makeListing({ id: 'two', status: 'review', platforms: { ebay: platform('pending'), mercari: platform('pending') } });
  const h = await harness(t, {}, [makeListing(), unlisted]);
  sells(h, 'ebay', EBAY_SALE);
  void h.app.runListingCommand('two', 'go');
  await Promise.all([h.app.tick(), h.app.idle()]);
  await h.app.idle();
  assert.equal(h.browser.maxConcurrent, 1);
  assert.equal(h.browser.calls.length, 5);
});

test('a confident title match is enough when there are no IDs', async (t) => {
  const h = await harness(t, {}, [untitledIds('a', DRAFT.title)]);
  sells(h, 'ebay', { title: DRAFT.title.toUpperCase() });
  await h.app.tick();
  assert.deepEqual(delists(h), ['delist mercari a']);
});

test('an unsure match asks once, on the listing, and delists nothing', async (t) => {
  const h = await harness(t, {}, [untitledIds('a', DRAFT.title)]);
  sells(h, 'ebay', { title: 'Patagonia Better Sweater Fleece Vest Mens Navy' });
  await h.app.tick();
  await h.app.tick();
  assert.deepEqual(delists(h), []);
  assert.equal(h.posts.items.length, 1);
  assert.equal(h.posts.items[0]!.listingId, 'a');
  assert.match(h.posts.items[0]!.text, /Reply "sold ebay"/);
  await h.command('sold ebay', 'a');
  assert.deepEqual(delists(h), ['delist mercari a']);
});

test('twins are asked about globally', async (t) => {
  const h = await harness(t, {}, [untitledIds('a', DRAFT.title), untitledIds('b', DRAFT.title)]);
  sells(h, 'ebay', { title: DRAFT.title });
  await h.app.tick();
  await h.app.tick();
  assert.deepEqual(delists(h), []);
  assert.equal(h.posts.items.length, 1);
  assert.equal(h.posts.items[0]!.listingId, undefined);
});

test('an alert that could not be posted is tried again', async (t) => {
  const h = await harness(t, {}, [untitledIds('a', DRAFT.title), untitledIds('b', DRAFT.title)]);
  sells(h, 'ebay', { title: DRAFT.title });
  h.posts.failPosts = true;
  await h.app.tick(); // logged, not thrown
  h.posts.failPosts = false;
  await h.app.tick();
  assert.equal(h.posts.items.length, 1);
  await h.app.tick();
  assert.equal(h.posts.items.length, 1, 'once posted, said once');
});

test('a failed alert does not stop the rest of the check, the other site, or delists', async (t) => {
  // eBay: an ambiguous sale (alert) then a sure one; Mercari: a sure sale on another listing.
  const twinA = untitledIds('a', 'Vintage Pyrex Mixing Bowl Set');
  const twinB = untitledIds('b', 'Vintage Pyrex Mixing Bowl Set');
  const ebaySold = makeListing({ id: 'c', platforms: { ebay: platform('published', { platformItemId: '333333333333' }), mercari: platform('published') } });
  const mercariSold = makeListing({
    id: 'd',
    draft: { ...DRAFT, title: 'Nintendo Switch OLED Console White' },
    platforms: { ebay: platform('published'), mercari: platform('published', { platformItemId: 'm44444444444' }) },
  });
  const h = await harness(t, {}, [twinA, twinB, ebaySold, mercariSold]);
  h.browser.onSales = (on) =>
    on === 'ebay'
      ? { status: 'ok', items: [{ title: 'Vintage Pyrex Mixing Bowl Set' }, { title: 'whatever', platformItemId: '333333333333' }] }
      : { status: 'ok', items: [{ title: 'Nintendo Switch OLED Console White', platformItemId: 'm44444444444' }] };
  h.posts.failPosts = true;
  await h.app.tick();
  assert.equal(h.listing('c').soldOn, 'ebay');
  assert.equal(h.listing('d').soldOn, 'mercari');
  assert.deepEqual(delists(h).sort(), ['delist ebay d', 'delist mercari c']);
  h.posts.failPosts = false;
  await h.app.tick();
  assert.equal(h.posts.said(/can't tell which listing/), 1, 'the lost alert is posted next time');
});

test('a post outage does not stop a delist', async (t) => {
  const h = await harness(t, {}, [makeListing()]);
  sells(h, 'ebay', EBAY_SALE);
  h.posts.failPosts = true;
  await h.app.tick().catch(() => {});
  assert.equal(h.listing().platforms.mercari!.status, 'delisted');
});

test('NEEDS_HUMAN during a check is reported once and changes nothing', async (t) => {
  const h = await harness(t, {}, [makeListing()]);
  h.browser.onSales = (on) => (on === 'ebay' ? { status: 'needs_human', items: [], detail: 'login page' } : { status: 'ok', items: [] });
  await h.app.tick();
  await h.app.tick();
  assert.equal(h.posts.said(/eBay sale check needs you[\s\S]*login page/), 1);
  assert.equal(h.listing().status, 'listed');
  h.browser.onSales = () => ({ status: 'ok', items: [] });
  await h.app.tick();
  h.browser.onSales = () => ({ status: 'needs_human', items: [], detail: 'login page' });
  await h.app.tick();
  assert.equal(h.posts.said(/eBay sale check needs you/), 2, 'a new outage is reported again');
});

test('NEEDS_HUMAN during a delist is not marked delisted and waits for retry', async (t) => {
  const h = await harness(t, {}, [makeListing()]);
  sells(h, 'ebay', EBAY_SALE);
  h.browser.onDelist = () => ({ status: 'needs_human', detail: '2FA' });
  await h.app.tick();
  assert.equal(h.listing().status, 'sold');
  assert.equal(h.listing().platforms.mercari!.status, 'published');
  assert.deepEqual(h.listing().delistedFrom, []);
  assert.equal(h.posts.said(/Mercari is NOT delisted yet[\s\S]*2FA/), 1);
  await h.app.tick();
  assert.equal(delists(h).length, 1, 'the poller leaves it to the human');
  assert.match(statusMessage(h.store.all(), 0), /still to delist/);
  h.browser.onDelist = () => ({ status: 'already_gone' });
  await h.command('retry');
  assert.equal(h.listing().platforms.mercari!.status, 'delisted');
  assert.equal(h.listing().platforms.mercari!.delist, undefined);
});

test('a failed delist is retried by the poller, up to a limit', async (t) => {
  const h = await harness(t, {}, [makeListing()]);
  sells(h, 'ebay', EBAY_SALE);
  h.browser.onDelist = () => ({ status: 'error', detail: 'page broke' });
  for (let i = 0; i < 6; i += 1) await h.app.tick();
  assert.equal(delists(h).length, 3);
  h.browser.onDelist = () => ({ status: 'delisted' });
  await h.command('retry');
  assert.deepEqual(h.listing().delistedFrom, ['mercari']);
});

test('dry run reports a detected sale once and delists nothing', async (t) => {
  const h = await harness(t, { dryRun: true }, [makeListing()]);
  sells(h, 'ebay', EBAY_SALE);
  await h.app.tick();
  await h.app.tick();
  assert.deepEqual(delists(h), []);
  assert.equal(h.listing().status, 'listed');
  assert.equal(h.listing().platforms.mercari!.status, 'published');
  assert.deepEqual(h.posts.items.map((post) => post.text.match(/Would delist it on .*\./)?.[0]), ['Would delist it on Mercari.']);
});

test('dry run does not hold back manual sold, delist or retry commands', async (t) => {
  const expected = { 'sold ebay': ['mercari'], 'sold mercari': ['ebay'], sold: ['ebay', 'mercari'], delist: ['ebay', 'mercari'] };
  for (const [command, targets] of Object.entries(expected)) {
    const h = await harness(t, { dryRun: true }, [makeListing()]);
    await h.command(command);
    assert.deepEqual(delists(h), targets.map((target) => `delist ${target} one`), command);
    assert.equal(h.listing().status, command === 'delist' ? 'delisted' : 'sold');
    assert.equal(h.posts.said(/Dry run/), 0);
  }

  const failing = await harness(t, { dryRun: true }, [makeListing()]);
  failing.browser.onDelist = () => ({ status: 'error', detail: 'page broke' });
  await failing.command('sold ebay');
  assert.equal(delists(failing).length, 1);
  await failing.app.tick();
  assert.equal(delists(failing).length, 1, 'no automatic retry in a dry run');
  failing.browser.onDelist = () => ({ status: 'delisted' });
  await failing.command('retry');
  assert.equal(failing.listing().platforms.mercari!.status, 'delisted');
});

test('dry run holds back a delist that follows from an update finding a sale, until asked', async (t) => {
  const h = await harness(t, { dryRun: true }, [makeListing()]);
  h.browser.onUpdate = () => ({ status: 'sold' });
  await h.command('update ebay');
  assert.deepEqual(delists(h), []);
  assert.equal(h.posts.said(/Dry run: Would delist it on Mercari/), 1);
  await h.command('sold ebay');
  assert.deepEqual(delists(h), ['delist mercari one']);
});

test('an item with a buyer on both sites is flagged, not delisted', async (t) => {
  const h = await harness(t, {}, [makeListing()]);
  h.browser.onSales = (on) => ({ status: 'ok', items: on === 'ebay' ? [EBAY_SALE] : [] });
  h.browser.onDelist = () => ({ status: 'sold' });
  await h.app.tick();
  assert.equal(h.listing().soldOn, 'ebay');
  assert.equal(h.listing().platforms.mercari!.status, 'sold');
  assert.equal(h.listing().platforms.mercari!.delist, undefined);
  assert.equal(h.posts.said(/sold on BOTH sites/), 1);

  const both = await harness(t, {}, [makeListing()]);
  both.browser.onSales = (on) => ({ status: 'ok', items: on === 'ebay' ? [EBAY_SALE] : [MERCARI_SALE] });
  both.browser.onDelist = () => ({ status: 'error' });
  await both.app.tick();
  assert.equal(both.posts.said(/sold on BOTH sites/), 1);
  assert.equal(both.listing().platforms.mercari!.status, 'sold');
});

test('a platform already sold or delisted is never delisted again', async (t) => {
  const h = await harness(t, {}, [makeListing({ platforms: { ebay: platform('published', { platformItemId: '111111111111' }), mercari: platform('delisted') } })]);
  sells(h, 'ebay', EBAY_SALE);
  await h.app.tick();
  await h.command('sold ebay');
  await h.command('delist');
  assert.deepEqual(delists(h), []);
  assert.equal(h.listing().status, 'sold');
});

test('sold ebay / sold mercari delist the other side', async (t) => {
  for (const [command, target] of [['sold ebay', 'mercari'], ['sold mercari', 'ebay']] as const) {
    const h = await harness(t, {}, [makeListing()]);
    await h.command(command);
    assert.deepEqual(delists(h), [`delist ${target} one`]);
    assert.equal(h.listing().status, 'sold');
    await h.command(command);
    assert.equal(delists(h).length, 1);
  }
});

test('sold and delist without a platform take it off both', async (t) => {
  for (const [command, status] of [['sold', 'sold'], ['delist', 'delisted']] as const) {
    const h = await harness(t, {}, [makeListing()]);
    await h.command(command);
    assert.deepEqual(delists(h), ['delist ebay one', 'delist mercari one']);
    assert.equal(h.listing().status, status);
    assert.deepEqual(h.listing().delistedFrom, ['ebay', 'mercari']);
  }
});

test('two sold commands in a row delist once', async (t) => {
  const h = await harness(t, {}, [makeListing()]);
  await Promise.all([h.app.runListingCommand('one', 'sold ebay'), h.app.runListingCommand('one', 'sold ebay')]);
  await h.app.idle();
  assert.equal(delists(h).length, 1);
});

test('drafts on the other side are removed too, and unconfirmed ones are pointed out', async (t) => {
  const draft = await harness(t, {}, [makeListing({ platforms: { ebay: platform('published'), mercari: platform('draft') } })]);
  await draft.command('sold ebay');
  assert.deepEqual(delists(draft), ['delist mercari one']);
  const unsure = await harness(t, {}, [makeListing({ platforms: { ebay: platform('published'), mercari: platform('needs_human') } })]);
  await unsure.command('sold ebay');
  assert.deepEqual(delists(unsure), []);
  assert.equal(unsure.posts.said(/never confirmed the Mercari listing/), 1);
});

test('selling while the other platform is still being published ends in a delist', async (t) => {
  const listing = makeListing({ status: 'review', platforms: { ebay: platform('published', { platformItemId: '111111111111' }), mercari: platform('pending') } });
  const h = await harness(t, {}, [listing]);
  sells(h, 'ebay', EBAY_SALE);
  let publish = () => {};
  h.browser.onPublish = () => new Promise((resolve) => { publish = () => resolve({ status: 'published' }); });
  const check = h.app.tick(); // its browser job is queued first; its result lands during the publish
  void h.app.runListingCommand('one', 'go live');
  while (h.listing().status !== 'sold' || !h.browser.calls.includes('publish mercari live')) {
    await new Promise((resolve) => setTimeout(resolve, 2));
    if (h.listing().platforms.mercari!.status === 'pending' && h.listing().status === 'sold') break;
  }
  publish();
  await Promise.all([check, h.app.idle()]);
  const { status } = h.listing().platforms.mercari!;
  assert.ok(status === 'delisted' || status === 'pending', status);
  assert.equal(h.listing().status, 'sold');
});

test('sale email checks only that platform, skips if nothing is live there, and queues when overlapping', async (t) => {
  const h = await harness(t, {}, [makeListing()]);
  sells(h, 'ebay', EBAY_SALE);
  assert.equal(h.app.handleSaleEmail({ platform: 'ebay', subject: 'You made a sale!' }), undefined, 'returns at once');
  await h.app.idle();
  assert.deepEqual(h.browser.calls, ['sales ebay', 'delist mercari one']);
  assert.equal(h.listing().status, 'sold');

  // Nothing live on eBay anymore: zero browser calls
  const countBefore = h.browser.calls.length;
  h.app.handleSaleEmail({ platform: 'ebay', subject: 'Unrelated item sold' });
  await h.app.idle();
  assert.equal(h.browser.calls.length, countBefore);

  // Overlapping trigger for Mercari while eBay check is running is queued, not dropped
  const overlap = await harness(t, {}, [makeListing()]);
  let releaseEbay = () => {};
  overlap.browser.onSales = (on) =>
    on === 'ebay'
      ? new Promise((resolve) => {
          releaseEbay = () => resolve({ status: 'ok', items: [] });
        })
      : { status: 'ok', items: [MERCARI_SALE] };
  overlap.app.handleSaleEmail({ platform: 'ebay' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  overlap.app.handleSaleEmail({ platform: 'mercari' });
  releaseEbay();
  await overlap.app.idle();
  assert.deepEqual(overlap.browser.calls, ['sales ebay', 'sales mercari', 'delist ebay one']);
  assert.equal(overlap.listing().soldOn, 'mercari');
});

const owing = (delist: DelistState) =>
  makeListing({ status: 'sold', soldOn: 'ebay', platforms: { ebay: platform('sold'), mercari: platform('published', { delist }) } });

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(check(), 'condition not reached');
}

test('failed delists are retried on their own timer, even with sale checks off', async (t) => {
  const h = await harness(t, { saleCheckIntervalMinutes: 0, delistRetryMs: 15 }, [owing({ status: 'error', attempts: 1, detail: 'page broke' })]);
  h.browser.onDelist = () => ({ status: 'error', detail: 'still broken' });
  h.app.start();
  await until(() => delists(h).length === 2);
  await new Promise((resolve) => setTimeout(resolve, 80));
  await h.app.idle();
  assert.equal(delists(h).length, 2, 'stops at the attempt limit');
  assert.ok(!h.browser.calls.some((call) => call.startsWith('sales')), 'no sale checks');
});

test('a delist a restart left pending is finished on start-up', async (t) => {
  const h = await harness(t, { saleCheckIntervalMinutes: 0 }, [owing({ status: 'pending', attempts: 0 })]);
  await h.app.recover();
  h.app.start();
  await h.app.idle();
  assert.deepEqual(delists(h), ['delist mercari one']);
  assert.equal(h.listing().platforms.mercari!.status, 'delisted');
  assert.equal(h.posts.said(/is delisted on Mercari/), 1);

  const waiting = await harness(t, { saleCheckIntervalMinutes: 0 }, [owing({ status: 'needs_human', attempts: 1 })]);
  await waiting.app.recover();
  waiting.app.start();
  await waiting.app.idle();
  assert.deepEqual(delists(waiting), [], 'one that needs a human waits for the human');
});

test('in a dry run, start-up finishes only the delists the user asked for', async (t) => {
  const automatic = await harness(t, { dryRun: true, delistRetryMs: 10 }, [owing({ status: 'pending', attempts: 0 })]);
  automatic.app.start();
  await new Promise((resolve) => setTimeout(resolve, 50));
  await automatic.app.idle();
  assert.deepEqual(delists(automatic), []);
  assert.equal(automatic.posts.items.length, 0, 'and no dry-run chatter every few minutes');

  const asked = await harness(t, { dryRun: true }, [owing({ status: 'pending', attempts: 0, manual: true })]);
  asked.app.start();
  await asked.app.idle();
  assert.deepEqual(delists(asked), ['delist mercari one']);
});

test('a dry run counts a detected sale as new only once', async (t) => {
  const h = await harness(t, { dryRun: true }, [makeListing()]);
  sells(h, 'ebay', EBAY_SALE);
  await h.checkSales();
  assert.match(h.posts.items.at(-1)!.text, /eBay: 1 recent sale\(s\), 1 new/);
  await h.checkSales();
  assert.match(h.posts.items.at(-1)!.text, /eBay: 1 recent sale\(s\), 0 new/);
  assert.equal(h.posts.said(/Dry run: .*sold on eBay/), 1);
});

test('a dry-run "would delist" note is said once per listing and site', async (t) => {
  const h = await harness(t, { dryRun: true }, [owing({ status: 'pending', attempts: 0 })]);
  const posts: string[] = [];
  const post = async (text: string) => void posts.push(text);
  const monitor = new SalesMonitor({ store: h.store, queue: new JobQueue(), browser: h.browser, post, log: () => {}, dryRun: true });
  await monitor.delistOwed('one');
  await monitor.delistOwed('one');
  assert.deepEqual(posts, ['Dry run: Would delist it on Mercari.']);
  assert.deepEqual(delists(h), []);
});
