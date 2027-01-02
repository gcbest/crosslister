import assert from 'node:assert/strict';
import { test } from 'node:test';
import { statusMessage } from '../src/messages.ts';
import { JobQueue } from '../src/queue.ts';
import { SalesMonitor, syncPlatformPrice } from '../src/sales.ts';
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

test('untracked sales baseline existing orders first, then auto-delist new high-confidence eBay sales', async (t) => {
  const h = await harness(t, { watchUntrackedSales: true });
  h.browser.onSales = (on) =>
    on === 'ebay'
      ? { status: 'ok', items: [{ title: 'Old External Toy Lot Complete', platformItemId: '198000000001', soldAt: '2026-12-20' }] }
      : { status: 'ok', items: [] };
  h.browser.onActiveListings = (on) =>
    on === 'mercari'
      ? {
          status: 'ok',
          items: [
            {
              title: 'Little Tikes Plastic White Kid Baseball T-Ball Balls Replacement LOT 6',
              url: 'https://www.mercari.com/us/item/m99999999999/',
              platformItemId: 'm99999999999',
              price: 22,
            },
          ],
        }
      : { status: 'ok', items: [] };

  // First run baselines without checking active listings or delisting
  await h.app.tick();
  assert.deepEqual(h.browser.calls, ['sales ebay', 'sales mercari']);
  assert.equal(h.store.all().length, 0);
  assert.deepEqual(h.store.externalSalesState('ebay')?.seenKeys, ['ebay:198000000001']);

  // Second run detects a brand-new untracked eBay sale, verifies not still active on eBay, inserts record, and delists Mercari
  h.browser.calls = [];
  h.browser.onSales = (on) =>
    on === 'ebay'
      ? {
          status: 'ok',
          items: [
            { title: 'Little Tikes Plastic White Kid Baseball T-Ball Balls Replacement LOT 6', platformItemId: '198712791371', soldAt: '2026-12-21' },
            { title: 'Old External Toy Lot Complete', platformItemId: '198000000001', soldAt: '2026-12-20' },
          ],
        }
      : { status: 'ok', items: [] };
  await h.app.tick();
  assert.ok(h.browser.calls.includes('active mercari'));
  assert.ok(h.browser.calls.includes('active ebay'));
  const created = h.store.all();
  assert.equal(created.length, 1);
  assert.equal(created[0]!.status, 'sold');
  assert.equal(created[0]!.soldOn, 'ebay');
  assert.equal(created[0]!.platforms.mercari?.status, 'delisted');
  assert.deepEqual(created[0]!.saleKeys, ['ebay:198712791371']);
  assert.equal(delists(h).length, 1);
  assert.equal(h.posts.said(/untracked listing.*delisting on Mercari/i), 1);

  // Subsequent poll does not re-check active listings or delist again
  h.browser.calls = [];
  await h.app.tick();
  assert.deepEqual(h.browser.calls, ['sales ebay', 'sales mercari']);
});

test('untracked Mercari sale triggers even with zero tracked live listings and auto-delists eBay', async (t) => {
  const h = await harness(t, { watchUntrackedSales: true });
  await h.store.seedExternalSales('mercari', []);
  h.browser.onSales = (on) =>
    on === 'mercari'
      ? { status: 'ok', items: [{ title: 'Lambs & Ivy 2016 Giraffe Plush Brown Spots Floppy Baby Zoo Safari 17"', platformItemId: 'm75447415923', soldAt: '2026-12-22' }] }
      : { status: 'ok', items: [] };
  h.browser.onActiveListings = (on) =>
    on === 'ebay'
      ? {
          status: 'ok',
          items: [
            {
              title: 'Lambs & Ivy 2016 Giraffe Plush Brown Spots Floppy Baby Zoo Safari 17"',
              url: 'https://www.ebay.com/itm/198884047621',
              platformItemId: '198884047621',
              price: 15,
            },
          ],
        }
      : { status: 'ok', items: [] };

  h.app.handleSaleEmail({ platform: 'mercari', subject: "You've made a sale: Lambs & Ivy 2016 Giraffe Plush" });
  await h.app.idle();
  assert.deepEqual(h.browser.calls.slice(0, 2), ['sales mercari', 'active ebay']);
  assert.equal(delists(h).length, 1);
  assert.equal(h.store.all()[0]!.platforms.ebay?.status, 'delisted');
});

test('untracked ambiguous match alerts once without delisting; no-match marks seen silently', async (t) => {
  const h = await harness(t, { watchUntrackedSales: true });
  await h.store.seedExternalSales('ebay', []);
  await h.store.seedExternalSales('mercari', []);
  h.browser.onSales = (on) =>
    on === 'ebay'
      ? {
          status: 'ok',
          items: [
            { title: 'Converse Chuck Taylor All Star Lugged Pink Glitter Platform Little Kid 11', platformItemId: '198803236744', soldAt: '2026-12-22' },
            { title: 'Completely Unrelated Single Platform Item', platformItemId: '198999999999', soldAt: '2026-12-22' },
          ],
        }
      : { status: 'ok', items: [] };
  h.browser.onActiveListings = () => ({
    status: 'ok',
    items: [
      {
        title: 'Converse Chuck Taylor All Star Lugged Pink Glitter High Top Platform Youth 11',
        url: 'https://www.mercari.com/us/item/m56296994768/',
        platformItemId: 'm56296994768',
      },
    ],
  });

  await h.app.tick();
  assert.deepEqual(delists(h), []);
  assert.equal(h.store.all().length, 0);
  assert.equal(h.posts.said(/did not auto-delist on Mercari/i), 1);

  // Repeat poll does not duplicate the alert or re-check active listings
  h.browser.calls = [];
  await h.app.tick();
  assert.deepEqual(h.browser.calls, ['sales ebay', 'sales mercari']);
  assert.equal(h.posts.said(/did not auto-delist on Mercari/i), 1);
});

test('eBay multi-quantity guard skips auto-delist when sold item ID is still active on eBay', async (t) => {
  const h = await harness(t, { watchUntrackedSales: true });
  await h.store.seedExternalSales('ebay', []);
  await h.store.seedExternalSales('mercari', []);
  h.browser.onSales = (on) =>
    on === 'ebay'
      ? { status: 'ok', items: [{ title: 'Brand New Collectible Widget Multi Qty Box', platformItemId: '198123456789', soldAt: '2026-12-22' }] }
      : { status: 'ok', items: [] };
  h.browser.onActiveListings = (on) => ({
    status: 'ok',
    items: [
      on === 'mercari'
        ? { title: 'Brand New Collectible Widget Multi Qty Box', platformItemId: 'm12345678901', url: 'https://www.mercari.com/us/item/m12345678901/' }
        : { title: 'Brand New Collectible Widget Multi Qty Box', platformItemId: '198123456789', quantity: 2 },
    ],
  });

  await h.app.tick();
  assert.deepEqual(delists(h), []);
  assert.equal(h.store.all().length, 0);
  assert.equal(h.posts.said(/still appears active on eBay/i), 1);
});

test('transient active-listings failure does not mark sale seen and retries when recovered', async (t) => {
  const h = await harness(t, { watchUntrackedSales: true });
  await h.store.seedExternalSales('ebay', []);
  await h.store.seedExternalSales('mercari', []);
  h.browser.onSales = (on) =>
    on === 'ebay'
      ? { status: 'ok', items: [{ title: 'Vintage Brass Desk Lamp Heavy Base', platformItemId: '198555555555', soldAt: '2026-12-22' }] }
      : { status: 'ok', items: [] };
  h.browser.onActiveListings = () => ({ status: 'error', items: [], detail: 'timeout' });

  await h.app.tick();
  assert.deepEqual(h.store.externalSalesState('ebay')?.seenKeys, []);
  assert.equal(h.posts.said(/active listings check failed/i), 1);

  h.browser.onActiveListings = (on) =>
    on === 'mercari'
      ? { status: 'ok', items: [{ title: 'Vintage Brass Desk Lamp Heavy Base', platformItemId: 'm55555555555', url: 'https://www.mercari.com/us/item/m55555555555/' }] }
      : { status: 'ok', items: [] };
  await h.app.tick();
  assert.equal(delists(h).length, 1);
  assert.ok(h.store.externalSalesState('ebay')?.seenKeys.includes('ebay:198555555555'));
});

test('untracked dry run posts once without delisting or marking seen, then acts once dry run is turned off', async (t) => {
  const dry = await harness(t, { watchUntrackedSales: true, dryRun: true });
  await dry.store.seedExternalSales('ebay', []);
  await dry.store.seedExternalSales('mercari', []);
  dry.browser.onSales = (on) =>
    on === 'ebay'
      ? { status: 'ok', items: [{ title: 'Vintage Brass Desk Lamp Heavy Base', platformItemId: '198666666666', soldAt: '2026-12-22' }] }
      : { status: 'ok', items: [] };
  dry.browser.onActiveListings = (on) =>
    on === 'mercari'
      ? { status: 'ok', items: [{ title: 'Vintage Brass Desk Lamp Heavy Base', platformItemId: 'm66666666666', url: 'https://www.mercari.com/us/item/m66666666666/' }] }
      : { status: 'ok', items: [] };

  await dry.app.tick();
  await dry.app.tick();
  assert.deepEqual(delists(dry), []);
  assert.equal(dry.store.all().length, 0);
  assert.deepEqual(dry.store.externalSalesState('ebay')?.seenKeys, []);
  assert.equal(dry.posts.said(/Dry run: untracked sale/i), 1);
});

test('external delist needs_human persists on the created record and finishes on retry', async (t) => {
  const h = await harness(t, { watchUntrackedSales: true });
  await h.store.seedExternalSales('ebay', []);
  await h.store.seedExternalSales('mercari', []);
  h.browser.onSales = (on) =>
    on === 'ebay'
      ? { status: 'ok', items: [{ title: 'Vintage Brass Desk Lamp Heavy Base', platformItemId: '198777777777', soldAt: '2026-12-22' }] }
      : { status: 'ok', items: [] };
  h.browser.onActiveListings = (on) =>
    on === 'mercari'
      ? { status: 'ok', items: [{ title: 'Vintage Brass Desk Lamp Heavy Base', platformItemId: 'm77777777777', url: 'https://www.mercari.com/us/item/m77777777777/' }] }
      : { status: 'ok', items: [] };
  h.browser.onDelist = () => ({ status: 'needs_human', detail: '2FA required' });

  await h.app.tick();
  const id = h.store.all()[0]!.id;
  assert.equal(h.listing(id).platforms.mercari?.delist?.status, 'needs_human');
  h.browser.onDelist = () => ({ status: 'delisted' });
  await h.command('retry', id);
  assert.equal(h.listing(id).platforms.mercari?.status, 'delisted');
  assert.equal(h.listing(id).platforms.mercari?.delist, undefined);
});

test('syncPlatformPrice preserves other sites, collapses equal prices, and handles single-site listings', () => {
  const single = syncPlatformPrice(DRAFT, 'ebay', 40, ['ebay']);
  assert.equal(single.changed, true);
  assert.equal(single.oldPrice, 45);
  assert.equal(single.draft.price, 40);
  assert.equal(single.draft.platformPrices, undefined);

  const divergent = syncPlatformPrice(DRAFT, 'ebay', 48, ['ebay', 'mercari']);
  assert.equal(divergent.changed, true);
  assert.equal(divergent.draft.price, 45);
  assert.deepEqual(divergent.draft.platformPrices, { ebay: 48 });

  const collapsed = syncPlatformPrice(divergent.draft, 'mercari', 48, ['ebay', 'mercari']);
  assert.equal(collapsed.changed, true);
  assert.equal(collapsed.draft.price, 48);
  assert.equal(collapsed.draft.platformPrices, undefined);

  const backToBase = syncPlatformPrice(divergent.draft, 'ebay', 45, ['ebay', 'mercari']);
  assert.equal(backToBase.changed, true);
  assert.equal(backToBase.draft.price, 45);
  assert.equal(backToBase.draft.platformPrices, undefined);

  const unchanged = syncPlatformPrice(DRAFT, 'ebay', 45, ['ebay', 'mercari']);
  assert.equal(unchanged.changed, false);
});

test('status sync promotes drafts across eBay, Mercari, and Etsy, updates prices, and backfills missing links', async (t) => {
  const h = await harness(
    t,
    { platforms: ['ebay', 'mercari', 'etsy'] },
    [
      makeListing({
        id: '2026-12-22-ebay1',
        draft: { ...DRAFT, title: 'Jellycat Love Bug Plush', price: 50 },
        platforms: {
          ebay: platform('draft', { url: 'https://www.ebay.com/lstng?draftId=5302219563402&mode=AddItem' }),
          mercari: platform('draft', { url: 'https://www.mercari.com/sell/draft/abc/' }),
        },
      }),
      makeListing({
        id: '2026-12-22-etsy1',
        draft: { ...DRAFT, title: 'Handmade Ceramic Teapot Blue', price: 60 },
        platforms: {
          etsy: platform('draft', { url: 'https://www.etsy.com/your/shops/me/listing-editor/edit/1234567' }),
        },
      }),
      makeListing({
        id: '2026-12-22-live1',
        draft: { ...DRAFT, title: 'Patagonia Fleece Vest Black Medium', price: 40 },
        platforms: {
          ebay: platform('published', { url: undefined, platformItemId: undefined }),
          mercari: platform('published', { url: 'https://www.mercari.com/us/item/m33333333333/', platformItemId: 'm33333333333' }),
        },
      }),
      makeListing({
        id: '2026-12-22-upd1',
        draft: { ...DRAFT, title: 'In Flight Update Item', price: 30 },
        platforms: {
          ebay: platform('draft', { update: { status: 'updating', attempts: 1 } }),
        },
      }),
    ],
  );

  h.browser.onActiveListings = (on) => {
    if (on === 'ebay') {
      return {
        status: 'ok',
        items: [
          {
            title: 'Renamed Cute Red Bug Toy',
            url: 'https://www.ebay.com/itm/198111222333',
            platformItemId: '198111222333',
            sku: 'CL-2026-12-22-ebay1',
            price: 45,
          },
          {
            title: 'Patagonia Fleece Vest Black Medium',
            url: 'https://www.ebay.com/itm/198444555666',
            platformItemId: '198444555666',
            price: 38,
          },
          {
            title: 'In Flight Update Item',
            url: 'https://www.ebay.com/itm/198777888999',
            platformItemId: '198777888999',
            price: 25,
          },
        ],
      };
    }
    if (on === 'mercari') {
      return {
        status: 'ok',
        items: [
          {
            title: 'Jellycat Love Bug Plush',
            url: 'https://www.mercari.com/us/item/m44455566677/',
            platformItemId: 'm44455566677',
            price: 45,
          },
        ],
      };
    }
    return {
      status: 'ok',
      items: [
        {
          title: 'Blue Pottery Teapot Gift',
          url: 'https://www.etsy.com/listing/9876543210/blue-pottery-teapot',
          platformItemId: '9876543210',
          sku: 'CL-2026-12-22-etsy1',
          price: 65,
        },
      ],
    };
  };

  await h.app.syncStatus();

  const ebay1 = h.listing('2026-12-22-ebay1');
  assert.equal(ebay1.platforms.ebay?.status, 'published');
  assert.equal(ebay1.platforms.ebay?.url, 'https://www.ebay.com/itm/198111222333');
  assert.equal(ebay1.platforms.ebay?.platformItemId, '198111222333');
  assert.ok(ebay1.platforms.ebay?.publishedAt);
  assert.equal(ebay1.platforms.mercari?.status, 'published');
  assert.equal(ebay1.platforms.mercari?.url, 'https://www.mercari.com/us/item/m44455566677/');
  assert.equal(ebay1.platforms.mercari?.platformItemId, 'm44455566677');
  // Both sites moved to $45, so base price collapsed to 45 with no platformPrices override
  assert.equal(ebay1.draft?.price, 45);
  assert.equal(ebay1.draft?.platformPrices, undefined);

  // Single-site Etsy listing updated price directly via SKU match
  const etsy1 = h.listing('2026-12-22-etsy1');
  assert.equal(etsy1.platforms.etsy?.status, 'published');
  assert.equal(etsy1.platforms.etsy?.platformItemId, '9876543210');
  assert.equal(etsy1.draft?.price, 65);

  // Already-live listing backfilled URL/ID and set per-site price without touching Mercari
  const live1 = h.listing('2026-12-22-live1');
  assert.equal(live1.platforms.ebay?.url, 'https://www.ebay.com/itm/198444555666');
  assert.equal(live1.platforms.ebay?.platformItemId, '198444555666');
  assert.equal(live1.draft?.price, 40);
  assert.deepEqual(live1.draft?.platformPrices, { ebay: 38 });

  // In-flight updating listing is left untouched
  const upd1 = h.listing('2026-12-22-upd1');
  assert.equal(upd1.platforms.ebay?.status, 'draft');
  assert.equal(upd1.draft?.price, 30);

  // Now that drafts are live, syncStatusNow reports clean no-op counts and doesn't duplicate alerts
  h.app.syncStatusNow();
  await h.app.idle();
  assert.match(h.posts.items.at(-1)!.text, /Status sync done\./);
});

test('status sync handles empty store, overlap, ambiguous alerts, and error recovery', async (t) => {
  const empty = await harness(t);
  empty.app.syncStatusNow();
  await empty.app.idle();
  assert.equal(empty.posts.said(/No draft or live listings to sync/), 1);

  const h = await harness(t, {}, [
    makeListing({
      id: 'ambig-1',
      draft: { ...DRAFT, title: 'Aurora World Plush Palm Pals Stuffed Animal' },
      platforms: { ebay: platform('draft') },
    }),
  ]);
  h.browser.onActiveListings = () => ({
    status: 'ok',
    items: [
      { title: 'Aurora World Plush Palm Pals Stuffed Animal Pink', url: 'https://www.ebay.com/itm/198111111111', platformItemId: '198111111111', price: 18 },
    ],
  });
  await h.app.syncStatus();
  await h.app.syncStatus();
  assert.equal(h.listing('ambig-1').platforms.ebay?.status, 'draft');
  assert.equal(h.posts.said(/did not auto-sync it because/), 1);

  // Transient error alerts once until recovered
  h.browser.onActiveListings = () => ({ status: 'needs_human', items: [], detail: 'CAPTCHA' });
  await h.app.syncStatus();
  await h.app.syncStatus();
  assert.equal(h.posts.said(/eBay status sync needs you in Chrome/), 1);

  h.browser.onActiveListings = () => ({ status: 'ok', items: [] });
  await h.app.syncStatus();
  h.browser.onActiveListings = () => ({ status: 'error', items: [], detail: 'timeout' });
  await h.app.syncStatus();
  assert.equal(h.posts.said(/eBay status sync failed/), 1);
});

test('syncStatusNow rejects overlapping sync requests', async (t) => {
  const h = await harness(t, {}, [makeListing({ platforms: { ebay: platform('draft') } })]);
  let release!: () => void;
  h.browser.onActiveListings = () =>
    new Promise((resolve) => {
      release = () => resolve({ status: 'ok', items: [] });
    });

  const first = h.app.syncStatus();
  await new Promise((resolve) => setImmediate(resolve));
  h.app.syncStatusNow();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.posts.said(/A status sync is already queued or running/), 1);
  release();
  await first;
  await h.app.idle();
});

test('urgent alerts fire on blocked checks, re-alert on every blocked sale email, and handle untracked/delist/gmail alerts', async (t) => {
  const h = await harness(t, { watchUntrackedSales: true }, [makeListing()]);
  await h.store.seedExternalSales('ebay', []);
  await h.store.seedExternalSales('mercari', []);
  h.browser.onSales = (on) =>
    on === 'ebay' ? { status: 'needs_human', items: [], detail: 'Sign in or Register | eBay' } : { status: 'ok', items: [] };

  // Scheduled check alerts once and notifies urgently
  await h.app.tick();
  await h.app.tick();
  assert.equal(h.posts.said(/eBay sale check needs you in Chrome/), 1);
  assert.equal(h.notifications.filter((n) => n.severity === 'urgent' && n.platform === 'ebay').length, 1);

  // Subsequent eBay sold emails MUST re-alert even though check:ebay is already recorded
  h.app.handleSaleEmail({ platform: 'ebay', subject: 'You made the sale for Item One' });
  await h.app.idle();
  h.app.handleSaleEmail({ platform: 'ebay', subject: 'You made the sale for Item Two' });
  await h.app.idle();
  assert.equal(h.posts.said(/Sold email received: "You made the sale for Item One"/), 1);
  assert.equal(h.posts.said(/Sold email received: "You made the sale for Item Two"/), 1);
  assert.equal(h.notifications.filter((n) => n.title.includes('sale blocked')).length, 2);

  // Untracked Mercari sale while eBay active listings needs sign-in alerts and re-alerts on email
  h.browser.onSales = (on) =>
    on === 'mercari'
      ? { status: 'ok', items: [{ title: 'Mercari Sold Item A', platformItemId: 'm99900011122', soldAt: '2026-12-26' }] }
      : { status: 'needs_human', items: [], detail: 'Sign in or Register | eBay' };
  h.browser.onActiveListings = () => ({ status: 'needs_human', items: [], detail: 'Sign in or Register | eBay' });
  h.app.handleSaleEmail({ platform: 'mercari', subject: "You've made a sale: Mercari Sold Item A" });
  await h.app.idle();
  h.app.handleSaleEmail({ platform: 'mercari', subject: "You've made a sale: Mercari Sold Item B" });
  await h.app.idle();
  assert.equal(h.posts.said(/eBay active listings check needs you in Chrome/), 2);
  assert.equal(h.notifications.filter((n) => n.title.includes('delist blocked')).length, 2);

  // Delist needs_human and max-attempt error both trigger urgent notifications
  const delistNeedsHuman = await harness(t, {}, [owing({ status: 'pending', attempts: 0 })]);
  delistNeedsHuman.browser.onDelist = () => ({ status: 'needs_human', detail: 'Login required' });
  await delistNeedsHuman.command('delist mercari');
  assert.equal(delistNeedsHuman.notifications.filter((n) => n.title === 'Mercari delist needs sign-in').length, 1);

  const delistMaxErr = await harness(t, {}, [owing({ status: 'error', attempts: 2, detail: 'boom' })]);
  delistMaxErr.browser.onDelist = () => ({ status: 'error', detail: 'still boom' });
  delistMaxErr.app.start();
  await until(() => delistMaxErr.notifications.some((n) => n.title === 'Mercari delist failed 3 times'));
  await delistMaxErr.app.idle();

  // Gmail fatal failure stores alert detail and sends warning notification
  await h.app.gmailFailed('Invalid credentials');
  assert.equal(h.store.activeAlerts().find((a) => a.key === 'gmail:fatal')?.detail, 'Invalid credentials');
  assert.equal(h.notifications.filter((n) => n.key === 'gmail:fatal' && n.severity === 'warning').length, 1);
});

test('a successful platform sale check clears stale sync-check and active-check alerts for that platform', async (t) => {
  const h = await harness(t, {}, [makeListing()]);
  await h.store.addAlert('check:ebay', 'Sign in required');
  await h.store.addAlert('active-check:ebay', 'Sign in required');
  await h.store.addAlert('sync-check:ebay', 'Sign in required');
  await h.store.addAlert('sync-check:mercari', 'Mercari sign in required');

  h.browser.onSales = (on) =>
    on === 'ebay' ? { status: 'ok', items: [] } : { status: 'needs_human', items: [], detail: 'Mercari sign in required' };
  await h.app.tick();

  const keys = h.store.activeAlerts().map((a) => a.key);
  assert.ok(!keys.includes('check:ebay'));
  assert.ok(!keys.includes('active-check:ebay'));
  assert.ok(!keys.includes('sync-check:ebay'));
  assert.ok(keys.includes('sync-check:mercari'));
});

test('status sync checks Chrome seller session for sign-in-blocked items and clears Needs You once signed back in', async (t) => {
  const h = await harness(t, {}, [
    // Sign-in blocked on eBay (no URL, pre-form verification gate) — should clear once signed in
    makeListing({
      id: 'signin-blocked',
      platforms: {
        ebay: platform('needs_human', {
          attempts: 1,
          detail: 'eBay verification page (Sign in or Register | eBay)',
        }),
        mercari: platform('published', { url: 'https://www.mercari.com/us/item/m22222222222/', platformItemId: 'm22222222222' }),
      },
    }),
    // Non-auth needs_human (e.g. half-done draft with URL) — must NOT be cleared by session check
    makeListing({
      id: 'non-auth-needs-human',
      platforms: {
        ebay: platform('needs_human', {
          attempts: 1,
          url: 'https://www.ebay.com/lstng?draftId=123',
          detail: 'Missing required item specifics',
        }),
        mercari: platform('published', { url: 'https://www.mercari.com/us/item/m33333333333/', platformItemId: 'm33333333333' }),
      },
    }),
  ]);

  h.browser.onActiveListings = () => ({ status: 'ok', items: [] });

  // 1. Still signed out in Chrome -> keeps needs_human and reports it in sync summary
  h.browser.onCheckSellerSession = () => ({
    status: 'needs_human',
    detail: 'eBay verification page (Sign in or Register | eBay)',
  });
  h.app.syncStatusNow();
  await h.app.idle();
  assert.equal(h.listing('signin-blocked').platforms.ebay?.status, 'needs_human');
  assert.equal(h.listing('non-auth-needs-human').platforms.ebay?.status, 'needs_human');
  assert.match(h.posts.items.at(-1)!.text, /still needs sign-in in Chrome/);

  // 2. Signed back in -> clears sign-in-blocked item to pending (attempts=0, detail cleared), leaves non-auth intact
  h.browser.onCheckSellerSession = () => ({ status: 'signed_in' });
  h.app.syncStatusNow();
  await h.app.idle();

  const cleared = h.listing('signin-blocked').platforms.ebay!;
  assert.equal(cleared.status, 'pending');
  assert.equal(cleared.attempts, 0);
  assert.equal(cleared.detail, undefined);
  assert.equal(cleared.preFormGate, undefined);
  assert.equal(h.listing('non-auth-needs-human').platforms.ebay?.status, 'needs_human');
  assert.match(h.posts.items.at(-1)!.text, /1 sign-in block\(s\) cleared/);
  assert.equal(h.posts.said(/Signed back in to eBay — cleared "Needs You" status/), 1);

  // 3. Once cleared, subsequent sync does not run checkSellerSession again
  const sessionCallsBefore = h.browser.calls.filter((c) => c === 'session ebay').length;
  await h.app.syncStatus();
  const sessionCallsAfter = h.browser.calls.filter((c) => c === 'session ebay').length;
  assert.equal(sessionCallsAfter, sessionCallsBefore);
});

test('retrying a needs_human platform clears stale detail immediately while publishing', async (t) => {
  const h = await harness(t, {}, [
    makeListing({
      id: 'retry-clear-detail',
      platforms: {
        ebay: platform('needs_human', {
          attempts: 1,
          detail: 'eBay verification page (Sign in or Register | eBay)',
        }),
        mercari: platform('published', { url: 'https://www.mercari.com/us/item/m44444444444/', platformItemId: 'm44444444444' }),
      },
    }),
  ]);

  let detailWhilePublishing: string | undefined = 'not-checked';
  let preFormGateWhilePublishing: boolean | undefined;
  h.browser.onPublish = (listing) => {
    detailWhilePublishing = listing.platforms.ebay?.detail;
    preFormGateWhilePublishing = listing.platforms.ebay?.preFormGate;
    return { status: 'draft', url: 'https://www.ebay.com/mys/drafts' };
  };

  await h.app.publishListing('retry-clear-detail', { platforms: ['ebay'], mode: 'draft' });
  await h.app.idle();

  assert.equal(detailWhilePublishing, undefined, 'stale sign-in detail should be cleared before publish runs');
  assert.equal(preFormGateWhilePublishing, true, 'preFormGate should be preserved for fast direct-publisher retry');
  assert.equal(h.listing('retry-clear-detail').platforms.ebay?.status, 'draft');
  assert.equal(h.listing('retry-clear-detail').platforms.ebay?.preFormGate, undefined);
});
