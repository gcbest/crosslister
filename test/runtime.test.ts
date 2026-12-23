import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nextScheduledRun } from '../src/app.ts';
import { ImapError } from '../src/gmail-imap.ts';
import { startRuntime } from '../src/index.ts';
import type { Runtime } from '../src/index.ts';
import { harness } from './helpers.ts';

function parts(gmailStart: (() => Promise<void>) | null) {
  const order: string[] = [];
  const logs: string[] = [];
  const runtime: Runtime = {
    app: {
      recover: async () => void order.push('recover'),
      start: () => void order.push('app.start'),
      gmailReady: async () => void order.push('gmailReady'),
    },
    web: { start: async () => void order.push('web.start') },
    gmail: gmailStart
      ? {
          start: () => {
            order.push('gmail.start');
            return gmailStart();
          },
        }
      : null,
    log: (message) => void logs.push(message),
  };
  return { runtime, order, logs };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

test('Web UI and sale checks come first; Gmail starts last, in the background', async () => {
  const { runtime, order } = parts(() => new Promise(() => {})); // a sync that never finishes
  await startRuntime(runtime);
  assert.deepEqual(order, ['recover', 'web.start', 'app.start', 'gmail.start']);
});

test('without Gmail configured, nothing is started for it', async () => {
  const { runtime, order } = parts(null);
  await startRuntime(runtime);
  assert.deepEqual(order, ['recover', 'web.start', 'app.start']);
});

test('a Gmail watcher that starts clears the old warning', async () => {
  const { runtime, order, logs } = parts(async () => {});
  await startRuntime(runtime);
  await settle();
  assert.equal(order.at(-1), 'gmailReady');
  assert.ok(logs.some((line) => /Gmail watch is running/.test(line)));
});

test('a failing Gmail start never throws out of start-up or crashes the process', async () => {
  // Fatal: reported through onFatalError instead, so not logged twice here.
  const fatal = parts(() => Promise.reject(new ImapError('Gmail IMAP login failed', true)));
  await startRuntime(fatal.runtime);
  await settle();
  assert.deepEqual(fatal.logs, []);
  assert.ok(!fatal.order.includes('gmailReady'));

  const stopped = parts(() => Promise.reject(new Error('Gmail watcher stopped')));
  await startRuntime(stopped.runtime);
  await settle();
  assert.deepEqual(stopped.logs, ['Gmail watch did not start: Gmail watcher stopped']);
});

test('a fatal Gmail error warns once, until Gmail works again', async (t) => {
  const h = await harness(t, { saleCheckIntervalMinutes: 60 });
  await h.app.gmailFailed('Gmail IMAP login failed ([AUTHENTICATIONFAILED] Invalid credentials)');
  await h.app.gmailFailed('Gmail IMAP login failed ([AUTHENTICATIONFAILED] Invalid credentials)');
  assert.equal(h.posts.items.length, 1);
  assert.match(h.posts.items[0]!.text, /Gmail sale-email watch stopped[\s\S]*GMAIL_APP_PASSWORD[\s\S]*every 60 min/);
  assert.equal(h.posts.items[0]!.listingId, undefined);

  await h.app.gmailReady();
  await h.app.gmailFailed('Gmail mailbox "sold" could not be opened');
  assert.equal(h.posts.items.length, 2);

  // A failed post is tried again next time.
  const off = await harness(t, { saleCheckIntervalMinutes: 0 });
  off.posts.failPosts = true;
  await off.app.gmailFailed('bad password');
  off.posts.failPosts = false;
  await off.app.gmailFailed('bad password');
  assert.equal(off.posts.items.length, 1);
  assert.match(off.posts.items[0]!.text, /Sale checks are off[\s\S]*Check Sales/);

  const scheduled = await harness(t, { saleCheckIntervalMinutes: 0, saleCheckTimes: ['00:00', '08:00', '16:00'] });
  await scheduled.app.gmailFailed('bad password');
  assert.match(scheduled.posts.items[0]!.text, /daily at 00:00, 08:00, 16:00/);
});

test('nextScheduledRun picks the earliest strictly future daily time and rolls over midnight', () => {
  const times = ['00:00', '08:00', '16:00'];
  const at0000 = nextScheduledRun(times, new Date(2026, 11, 21, 0, 0, 0, 0));
  assert.deepEqual([at0000.getDate(), at0000.getHours(), at0000.getMinutes()], [21, 8, 0]);

  const at0759 = nextScheduledRun(times, new Date(2026, 11, 21, 7, 59, 30, 0));
  assert.deepEqual([at0759.getDate(), at0759.getHours(), at0759.getMinutes()], [21, 8, 0]);

  const at0805 = nextScheduledRun(times, new Date(2026, 11, 21, 8, 5, 0, 0));
  assert.deepEqual([at0805.getDate(), at0805.getHours(), at0805.getMinutes()], [21, 16, 0]);

  const at2330 = nextScheduledRun(times, new Date(2026, 11, 21, 23, 30, 0, 0));
  assert.deepEqual([at2330.getDate(), at2330.getHours(), at2330.getMinutes()], [22, 0, 0]);
});

test('App runs scheduled sale checks at wall-clock times', async (t) => {
  let fakeNow = new Date(2026, 11, 21, 7, 59, 59, 980);
  const h = await harness(t, {
    saleCheckIntervalMinutes: 0,
    saleCheckTimes: ['00:00', '08:00', '16:00'],
    now: () => fakeNow,
  });
  await h.store.insert({
    id: '2026-12-21-a1',
    status: 'listed',
    mode: 'live',
    createdAt: fakeNow.toISOString(),
    updatedAt: fakeNow.toISOString(),
    photos: [],
    note: '',
    delistedFrom: [],
    saleKeys: [],
    draft: { title: 'Test Item', description: 'Nice', price: 20, condition: 'Good', categoryHint: 'Misc', shippingTier: 'small' },
    platforms: {
      ebay: {
        status: 'published',
        attempts: 1,
        url: 'https://www.ebay.com/itm/123',
        platformItemId: '123',
        updatedAt: fakeNow.toISOString(),
      },
    },
  });
  h.app.start();
  await new Promise((resolve) => setTimeout(resolve, 35));
  fakeNow = new Date(2026, 11, 21, 8, 0, 0, 50);
  await new Promise((resolve) => setTimeout(resolve, 40));
  await h.app.idle();
  assert.deepEqual(h.browser.calls, ['sales ebay']);
});

test('App runs status sync immediately before scheduled wall-clock sale checks when enabled', async (t) => {
  let fakeNow = new Date(2026, 11, 21, 7, 59, 59, 980);
  const h = await harness(t, {
    saleCheckIntervalMinutes: 0,
    saleCheckTimes: ['00:00', '08:00', '16:00'],
    statusSyncIntervalMinutes: 60,
    now: () => fakeNow,
  });
  await h.store.insert({
    id: '2026-12-21-s1',
    status: 'listed',
    mode: 'draft',
    createdAt: fakeNow.toISOString(),
    updatedAt: fakeNow.toISOString(),
    photos: [],
    note: '',
    delistedFrom: [],
    saleKeys: [],
    draft: { title: 'Scheduled Sync Draft Item', description: 'Nice', price: 20, condition: 'Good', categoryHint: 'Misc', shippingTier: 'small' },
    platforms: {
      ebay: {
        status: 'draft',
        attempts: 1,
        url: 'https://www.ebay.com/lstng?draftId=12345&mode=AddItem',
        updatedAt: fakeNow.toISOString(),
      },
    },
  });
  h.browser.onActiveListings = () => ({
    status: 'ok',
    items: [{ title: 'Scheduled Sync Draft Item', url: 'https://www.ebay.com/itm/198111222333', platformItemId: '198111222333', price: 22 }],
  });
  h.app.start();
  await new Promise((resolve) => setTimeout(resolve, 35));
  fakeNow = new Date(2026, 11, 21, 8, 0, 0, 50);
  await new Promise((resolve) => setTimeout(resolve, 60));
  await h.app.idle();
  assert.deepEqual(h.browser.calls, ['active ebay', 'sales ebay']);
  assert.equal(h.listing('2026-12-21-s1').platforms.ebay?.status, 'published');
  assert.equal(h.listing('2026-12-21-s1').draft?.price, 22);
});
