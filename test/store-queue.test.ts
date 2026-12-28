import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { JobQueue } from '../src/queue.ts';
import { ListingStore } from '../src/store.ts';
import { makeListing, tempDir } from './helpers.ts';

test('concurrent updates are serialized and survive a reload', async (t) => {
  const file = path.join(tempDir(t), 'nested', 'listings.json');
  const store = new ListingStore(file);
  await store.insert(makeListing());
  await Promise.all(Array.from({ length: 25 }, (_, i) => store.update('one', (listing) => void listing.saleKeys.push(String(i)))));
  const reloaded = new ListingStore(file);
  await reloaded.load();
  assert.equal(reloaded.get('one')!.saleKeys.length, 25);
  assert.deepEqual(readdirSync(path.dirname(file)), ['listings.json'], 'no temp files left behind');
});

test('insert refuses a listing ID that is already tracked', async (t) => {
  const store = new ListingStore(path.join(tempDir(t), 'l.json'));
  assert.deepEqual(await Promise.all([store.insert(makeListing()), store.insert(makeListing())]), [true, false]);
});

test('a throwing update changes nothing and does not block later ones', async (t) => {
  const store = new ListingStore(path.join(tempDir(t), 'l.json'));
  await store.insert(makeListing());
  await assert.rejects(store.update('one', (listing) => { listing.status = 'sold'; throw new Error('no'); }), /no/);
  assert.equal(store.get('one')!.status, 'listed');
  await store.update('one', (listing) => void (listing.status = 'delisted'));
  assert.equal(store.get('one')!.status, 'delisted');
});

test('reads are copies', async (t) => {
  const store = new ListingStore(path.join(tempDir(t), 'l.json'));
  await store.insert(makeListing());
  store.get('one')!.status = 'cancelled';
  store.all()[0]!.status = 'cancelled';
  assert.equal(store.get('one')!.status, 'listed');
});

test('a corrupt file is refused and left untouched', async (t) => {
  const file = path.join(tempDir(t), 'l.json');
  writeFileSync(file, '{"version":1,');
  await assert.rejects(new ListingStore(file).load(), /unreadable/);
  assert.equal(readFileSync(file, 'utf8'), '{"version":1,');
});

test('alerts are recorded once until cleared', async (t) => {
  const store = new ListingStore(path.join(tempDir(t), 'l.json'));
  assert.equal(await store.addAlert('a'), true);
  assert.equal(await store.addAlert('a'), false);
  await store.clearAlert('a');
  assert.equal(await store.addAlert('a'), true);
});

test('gmailCursor persists across reload, never moves backwards, and resets on mailbox/uidValidity change', async (t) => {
  const file = path.join(tempDir(t), 'l.json');
  const store = new ListingStore(file);
  assert.equal(store.gmailCursor, undefined);
  await store.setGmailCursor({ mailbox: 'INBOX', uidValidity: 10, lastUid: 50 });
  await store.setGmailCursor({ mailbox: 'INBOX', uidValidity: 10, lastUid: 40 });
  assert.deepEqual(store.gmailCursor, { mailbox: 'INBOX', uidValidity: 10, lastUid: 50 });
  await store.setGmailCursor({ mailbox: 'INBOX', uidValidity: 10, lastUid: 55 });
  await store.setGmailCursor({ mailbox: 'crosslister-sold', uidValidity: 99, lastUid: 3 });
  const reloaded = new ListingStore(file);
  await reloaded.load();
  assert.deepEqual(reloaded.gmailCursor, { mailbox: 'crosslister-sold', uidValidity: 99, lastUid: 3 });
});

test('queue runs one job at a time, in order, and isolates failures', async () => {
  const queue = new JobQueue();
  const events: string[] = [];
  const job = (name: string, ms: number, fail = false) =>
    queue.run(async () => {
      events.push(`start ${name}`);
      await new Promise((resolve) => setTimeout(resolve, ms));
      events.push(`end ${name}`);
      if (fail) throw new Error(name);
      return name;
    });
  const results = await Promise.allSettled([job('a', 20), job('b', 1, true), job('c', 5)]);
  assert.deepEqual(events, ['start a', 'end a', 'start b', 'end b', 'start c', 'end c']);
  assert.deepEqual(results.map((result) => result.status), ['fulfilled', 'rejected', 'fulfilled']);
  assert.equal(queue.size, 0);
});

test('a stopped queue rejects jobs that have not started', async () => {
  const queue = new JobQueue();
  let ran = false;
  const running = queue.run(() => new Promise((resolve) => setTimeout(() => resolve('done'), 10)));
  const waiting = queue.run(async () => void (ran = true));
  waiting.catch(() => {});
  await new Promise((resolve) => setImmediate(resolve));
  queue.stop();
  assert.equal(await running, 'done');
  await assert.rejects(waiting, /Shutting down/);
  assert.equal(ran, false);
});

test('delete removes a listing and its per-listing alerts across reload', async (t) => {
  const file = path.join(tempDir(t), 'l.json');
  const store = new ListingStore(file);
  await store.insert(makeListing({ id: 'one' }));
  await store.insert(makeListing({ id: 'two' }));
  await store.addAlert('dryrun:one:ebay');
  await store.addAlert('check:ebay');
  await store.addAlert('dryrun:two:mercari');

  assert.equal(await store.delete('missing'), undefined);
  const removed = await store.delete('one');
  assert.equal(removed?.id, 'one');
  assert.equal(store.get('one'), undefined);
  assert.equal(store.get('two')?.id, 'two');

  // Re-adding the deleted listing's alert succeeds (it was cleaned up), while global and other listing alerts stay.
  assert.equal(await store.addAlert('dryrun:one:ebay'), true);
  assert.equal(await store.addAlert('check:ebay'), false);
  assert.equal(await store.addAlert('dryrun:two:mercari'), false);

  const reloaded = new ListingStore(file);
  await reloaded.load();
  assert.deepEqual(reloaded.all().map((l) => l.id), ['two']);
});

test('alertDetails persist across reload, update in place, and clear on clearAlert/delete', async (t) => {
  const file = path.join(tempDir(t), 'l.json');
  const store = new ListingStore(file);
  await store.insert(makeListing({ id: 'one' }));
  assert.equal(await store.addAlert('check:ebay', 'Sign in required'), true);
  assert.equal(await store.addAlert('check:ebay', 'Sign in required'), false);
  assert.equal(await store.addAlert('check:ebay', 'CAPTCHA challenge'), false);
  assert.equal(await store.addAlert('double:one:ebay', 'Double sale'), true);

  const reloaded = new ListingStore(file);
  await reloaded.load();
  const alerts = reloaded.activeAlerts();
  assert.equal(alerts.length, 2);
  assert.equal(alerts.find((a) => a.key === 'check:ebay')?.detail, 'CAPTCHA challenge');
  assert.equal(alerts.find((a) => a.key === 'double:one:ebay')?.detail, 'Double sale');

  await reloaded.delete('one');
  assert.deepEqual(
    reloaded.activeAlerts().map((a) => a.key),
    ['check:ebay'],
  );
  await reloaded.clearAlert('check:ebay');
  assert.deepEqual(reloaded.activeAlerts(), []);
});

test('externalSalesState seeds, deduplicates, caps at 500, survives reload, and is unaffected by delete', async (t) => {
  const file = path.join(tempDir(t), 'l.json');
  const store = new ListingStore(file);
  assert.equal(store.externalSalesState('ebay'), undefined);

  await store.seedExternalSales('ebay', ['ebay:1', 'ebay:2', 'ebay:1'], '2026-12-22T00:00:00.000Z');
  assert.deepEqual(store.externalSalesState('ebay'), {
    seededAt: '2026-12-22T00:00:00.000Z',
    seenKeys: ['ebay:1', 'ebay:2'],
  });

  const many = Array.from({ length: 520 }, (_, i) => `ebay:${i + 10}`);
  await store.recordExternalSalesSeen('ebay', [...many, 'ebay:2']);
  const state = store.externalSalesState('ebay')!;
  assert.equal(state.seenKeys.length, 500);
  assert.equal(state.seenKeys.at(-1), 'ebay:529');
  assert.equal(state.seenKeys[0], 'ebay:30');

  await store.insert(makeListing({ id: 'ext1' }));
  await store.delete('ext1');

  const reloaded = new ListingStore(file);
  await reloaded.load();
  assert.deepEqual(reloaded.externalSalesState('ebay'), state);
});

test('peek returns O(1) indexed live listing and stays consistent across load, insert, update, and delete', async (t) => {
  const file = path.join(tempDir(t), 'l.json');
  const store = new ListingStore(file);
  assert.equal(store.peek('one'), undefined);

  await store.insert(makeListing({ id: 'one', status: 'review' }));
  await store.insert(makeListing({ id: 'two', status: 'listed' }));
  assert.equal(store.peek('one')?.status, 'review');
  assert.equal(store.peek('one'), store.peek('one'));
  assert.equal(store.peek('missing'), undefined);

  await store.update('one', (entry) => {
    entry.status = 'listed';
  });
  assert.equal(store.peek('one')?.status, 'listed');

  await store.delete('one');
  assert.equal(store.peek('one'), undefined);
  assert.equal(store.peek('two')?.status, 'listed');

  const reloaded = new ListingStore(file);
  await reloaded.load();
  assert.equal(reloaded.peek('one'), undefined);
  assert.equal(reloaded.peek('two')?.id, 'two');
});
