import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { App } from '../src/app.ts';
import { JobQueue } from '../src/queue.ts';
import { SlackApiError } from '../src/slack-api.ts';
import { compareTs, ListingStore } from '../src/store.ts';
import { BOT, CHANNEL, FakeBrowser, FakeDrafts, harness, makeListing, photo, platform, tempDir, USER } from './helpers.ts';

const ts = (second: number) => `${second}.000100`;
const post = (second: number, extra: Record<string, unknown> = {}) => ({ type: 'message', user: USER, ts: ts(second), text: '', ...extra });
const photoPost = (second: number, extra: Record<string, unknown> = {}) => post(second, { subtype: 'file_share', files: [photo(`${second}.jpg`)], ...extra });
const reply = (second: number, thread: string, text: string, extra: Record<string, unknown> = {}) => post(second, { thread_ts: thread, text, ...extra });
const unlisted = (extra = {}) => makeListing({ status: 'review', mode: 'draft', platforms: { ebay: platform('pending'), mercari: platform('pending') }, ...extra });

test('the first run starts from the newest message and replays nothing', async (t) => {
  const h = await harness(t, {}, [unlisted()]);
  h.slack.history = [photoPost(500), photoPost(600)];
  h.slack.replies['100.1'] = [reply(550, '100.1', 'go'), reply(700, '100.1', 'go live')];
  await h.app.catchUp();
  await h.app.idle();
  assert.equal(h.store.lastSeenTs, ts(700), 'old thread replies count as history too');
  assert.equal(h.store.all().length, 1);
  assert.deepEqual(h.browser.calls, []);
  assert.deepEqual(h.slack.posts, []);
  assert.equal(h.slack.fetches[0], 'history - 1');

  await h.app.catchUp();
  await h.app.idle();
  assert.equal(h.store.all().length, 1, 'nor does the second look');
  assert.deepEqual(h.browser.calls, []);
});

test('the first run in an empty channel starts from now', async (t) => {
  const h = await harness(t);
  const before = Math.floor(Date.now() / 1000);
  await h.app.catchUp();
  assert.match(h.store.lastSeenTs!, /^\d+\.\d{6}$/);
  assert.ok(Number(h.store.lastSeenTs) >= before && Number(h.store.lastSeenTs) <= Date.now() / 1000 + 1);
});

test('missed posts and replies are handled once, oldest first, filtered as if live', async (t) => {
  const h = await harness(t, { allowedUserIds: [USER] }, [
    unlisted(),
    makeListing({ id: 'closed', threadTs: '90.1', status: 'sold', platforms: { ebay: platform('sold'), mercari: platform('delisted') } }),
  ]);
  await h.store.advanceLastSeenTs(ts(500));
  h.slack.history = [
    photoPost(700), // out of order on purpose
    photoPost(400),
    photoPost(500),
    photoPost(600),
    photoPost(610, { user: 'U_STRANGER' }),
    photoPost(620, { user: BOT }),
    photoPost(630, { bot_id: 'B1' }),
    photoPost(640, { subtype: 'message_changed' }),
  ];
  h.slack.replies['100.1'] = [{ ...post(100), ts: '100.1' }, reply(450, '100.1', 'price 1'), reply(650, '100.1', 'price 40'), reply(660, '100.1', 'drop 10%')];
  await h.app.catchUp();
  await h.app.idle();
  assert.deepEqual(h.store.all().slice(2).map((listing) => listing.threadTs), [ts(600), ts(700)]);
  assert.equal(h.listing('one').draft!.price, 36);
  assert.equal(h.store.lastSeenTs, ts(700));
  assert.deepEqual(h.slack.fetches, [`history ${ts(500)} -`, `replies 100.1 ${ts(500)}`], 'closed listings are not read');

  await h.app.catchUp();
  h.send({ ...photoPost(700) });
  await h.app.idle();
  assert.equal(h.drafts.created.length, 2);
  assert.equal(h.listing('one').draft!.price, 36);
});

test('replies to a post that was itself missed are not lost', async (t) => {
  const h = await harness(t);
  await h.store.advanceLastSeenTs(ts(500));
  h.slack.history = [photoPost(600, { reply_count: 1, thread_ts: ts(600) }), post(610, { text: 'chat', reply_count: 4 })];
  h.slack.replies[ts(600)] = [reply(620, ts(600), 'go live')];
  await h.app.catchUp();
  await h.app.idle();
  assert.deepEqual(h.browser.calls, [], 'the draft had not been seen yet');
  assert.equal(h.slack.said(/Still drafting/), 1);
  assert.equal(h.listing().status, 'review');
  assert.deepEqual(h.slack.fetches.slice(1), [`replies ${ts(600)} ${ts(500)}`]);
});

test('a live message does not hide the gap before it', async (t) => {
  const h = await harness(t);
  await h.store.advanceLastSeenTs(ts(500));
  await h.app.recover();
  h.send(photoPost(700));
  await h.app.idle();
  assert.equal(h.store.lastSeenTs, ts(700));
  h.slack.history = [photoPost(600), photoPost(700)];
  await h.app.catchUp();
  await h.app.idle();
  assert.deepEqual(h.store.all().map((listing) => listing.threadTs), [ts(700), ts(600)]);
  assert.equal(h.drafts.created.length, 2);
  assert.equal(h.store.lastSeenTs, ts(700), 'the watermark never goes back');
});

test('a failed catch-up keeps the gap open for the next one', async (t) => {
  const h = await harness(t);
  await h.store.advanceLastSeenTs(ts(500));
  h.slack.onFetch = () => { throw new Error('offline'); };
  await h.app.catchUp();
  h.send(photoPost(700));
  await h.app.idle();
  h.slack.onFetch = () => {};
  h.slack.history = [photoPost(600), photoPost(700)];
  await h.app.catchUp();
  await h.app.idle();
  assert.equal(h.store.findByThread(ts(600))?.status, 'review');
  h.slack.fetches = [];
  await h.app.catchUp();
  assert.equal(h.slack.fetches[0], `history ${ts(700)} -`);
});

test('one unreadable thread does not hold up the rest, and a deleted one is skipped', async (t) => {
  const h = await harness(t, {}, [unlisted(), unlisted({ id: 'two', threadTs: '200.1' })]);
  await h.store.advanceLastSeenTs(ts(500));
  h.slack.history = [photoPost(600)];
  h.slack.replies['200.1'] = [reply(650, '200.1', 'price 40')];
  const broken = (code: string) => {
    h.slack.fetches = [];
    h.slack.onFetch = () => { if (h.slack.fetches.at(-1)!.startsWith('replies 100.1')) throw new SlackApiError('conversations.replies', code); };
  };
  broken('internal_error');
  await h.app.catchUp();
  await h.app.idle();
  assert.equal(h.listing('two').draft!.price, 40);
  assert.ok(h.store.findByThread(ts(600)));
  broken('thread_not_found');
  await h.app.catchUp();
  assert.equal(h.slack.fetches[0], `history ${ts(500)} -`, 'the gap was still open');
  await h.app.catchUp();
  assert.ok(h.slack.fetches.includes(`history ${ts(650)} -`), 'and is closed now');
  assert.equal(h.drafts.created.length, 1);
});

test('overlapping catch-ups run one after the other and handle messages once', async (t) => {
  const h = await harness(t);
  await h.store.advanceLastSeenTs(ts(500));
  h.slack.history = [photoPost(600)];
  let running = 0;
  let most = 0;
  h.slack.onFetch = async () => {
    most = Math.max(most, (running += 1));
    await new Promise((resolve) => setTimeout(resolve, 5));
    running -= 1;
  };
  await Promise.all([h.app.catchUp(), h.app.catchUp(), h.app.catchUp()]);
  await h.app.idle();
  assert.equal(most, 1);
  assert.equal(h.drafts.created.length, 1);
});

test('handled messages move the watermark; ignored ones do not; it survives a restart', async (t) => {
  const h = await harness(t, {}, [unlisted()]);
  h.send(post(600, { text: 'status' }));
  h.send(reply(700, '100.1', 'price 40'));
  h.send(post(650, { text: 'hello' }));
  h.send(photoPost(710));
  h.send(post(800, { bot_id: 'B1' }));
  h.send(post(900, { channel: 'C_OTHER' }));
  await h.app.idle();
  assert.equal(h.store.lastSeenTs, ts(710));
  const reloaded = new ListingStore(path.join(h.dataDir, 'listings.json'));
  await reloaded.load();
  assert.equal(reloaded.lastSeenTs, ts(710));
  await reloaded.advanceLastSeenTs('rubbish');
  assert.equal(reloaded.lastSeenTs, ts(710));
});

test('after stop, and with a client that cannot read history, nothing happens', async (t) => {
  const h = await harness(t);
  await h.store.advanceLastSeenTs(ts(500));
  h.slack.history = [photoPost(600)];
  h.slack.onFetch = () => h.app.stop();
  await h.app.catchUp();
  await h.app.catchUp();
  assert.equal(h.store.all().length, 0);
  assert.equal(h.slack.fetches.length, 1);

  const dataDir = tempDir(t);
  const store = new ListingStore(path.join(dataDir, 'l.json'));
  const slack = { postMessage: async () => {}, downloadImage: async () => ({ data: Buffer.from('x'), contentType: 'image/png' }) };
  const app = new App(
    { channelId: CHANNEL, botUserId: BOT, allowedUserIds: [], publishMode: 'draft', saleCheckIntervalMinutes: 0, dryRun: false, dataDir },
    { slack, store, queue: new JobQueue(), drafts: new FakeDrafts(), browser: new FakeBrowser(), log: () => {} },
  );
  await app.catchUp();
  assert.equal(store.lastSeenTs, undefined);
});

test('timestamps compare as Slack orders them', () => {
  assert.ok(compareTs('1700000000.000200', '1700000000.000100') > 0);
  assert.ok(compareTs('999999999.999999', '1700000000.000100') < 0);
  assert.equal(compareTs('1.000001', '1.000001'), 0);
});
