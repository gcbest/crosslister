import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { test } from 'node:test';
import { photoFilename } from '../src/photos.ts';
import type { PublishResult } from '../src/types.ts';
import { BOT, CHANNEL, DRAFT, harness, makeListing, photo, platform } from './helpers.ts';

const unlisted = (extra = {}) => makeListing({ status: 'review', mode: 'draft', platforms: { ebay: platform('pending'), mercari: platform('pending') }, ...extra });

test('photos become a draft in the thread', async (t) => {
  const h = await harness(t);
  h.send({ ts: '100.1', subtype: 'file_share', text: '$45, slight scuff &amp; heavy', files: [photo('a.jpg'), { name: 'x.pdf', mimetype: 'application/pdf', url_private: 'https://files.slack.com/x.pdf' }, photo('../../b.jpg')] });
  await h.app.idle();
  const listing = h.listing();
  assert.equal(listing.status, 'review');
  assert.equal(listing.note, '$45, slight scuff & heavy');
  assert.equal(listing.photos.length, 2);
  for (const file of listing.photos) assert.ok(file.startsWith(`${h.dataDir}/photos/${listing.id}/`) && existsSync(file));
  assert.deepEqual(h.drafts.created[0]!.photos, listing.photos);
  const last = h.slack.posts.at(-1)!;
  assert.equal(last.threadTs, '100.1');
  assert.match(last.text, /Title: Patagonia/);
  assert.match(last.text, /Coats &amp; Jackets/);
  assert.deepEqual(h.browser.calls, [], 'nothing is published without a go');
});

test('duplicate deliveries, bots, edits, deletions, other channels and strangers are ignored', async (t) => {
  const h = await harness(t, { allowedUserIds: ['U_SELLER'] });
  const files = [photo('a.jpg')];
  h.send({ ts: '1.1', subtype: 'file_share', files }, 'EvA');
  h.send({ ts: '1.1', subtype: 'file_share', files }, 'EvA');
  h.send({ ts: '1.1', files }, 'EvB');
  h.send({ ts: '1.2', files, bot_id: 'B1' });
  h.send({ ts: '1.3', files, user: BOT });
  h.send({ ts: '1.4', files, subtype: 'message_changed' });
  h.send({ ts: '1.5', files, subtype: 'message_deleted' });
  h.send({ ts: '1.6', files, channel: 'C_OTHER' });
  h.send({ ts: '1.7', files, user: 'U_STRANGER' });
  h.send({ ts: '1.8', text: 'nice weather' });
  await h.app.idle();
  assert.equal(h.store.all().length, 1);
  assert.equal(h.drafts.created.length, 1);
});

test('a message redelivered after a restart is not drafted twice', async (t) => {
  const h = await harness(t, {}, [unlisted()]);
  h.send({ ts: '100.1', files: [photo('a.jpg')] });
  await h.app.idle();
  assert.equal(h.drafts.created.length, 0);
});

test('failed photos are skipped; with none left, retry downloads again', async (t) => {
  const h = await harness(t);
  h.slack.failDownloads.add('https://files.slack.com/a.jpg');
  h.send({ ts: '100.1', files: [photo('a.jpg'), photo('b.jpg')] });
  await h.app.idle();
  assert.equal(h.listing().photos.length, 1);
  assert.equal(h.slack.said(/Skipped 1 photo/), 1);

  h.send({ ts: '200.1', files: [photo('a.jpg')] });
  await h.app.idle();
  assert.equal(h.store.findByThread('200.1')!.status, 'error');
  h.slack.failDownloads.clear();
  await h.reply('retry', '200.1');
  assert.equal(h.store.findByThread('200.1')!.status, 'review');
});

test('a failed draft can be retried without downloading again', async (t) => {
  const h = await harness(t);
  h.drafts.onCreate = async () => { throw new Error('model <broke>'); };
  h.send({ ts: '100.1', files: [photo('a.jpg')] });
  await h.app.idle();
  assert.equal(h.slack.said(/model &lt;broke&gt;/), 1);
  await h.reply('go');
  assert.deepEqual(h.browser.calls, []);
  h.drafts.onCreate = async () => ({ ...DRAFT });
  await h.reply('retry');
  assert.equal(h.listing().status, 'review');
  assert.equal(h.slack.downloads.length, 1);
});

test('go saves drafts by default, eBay first, one at a time', async (t) => {
  const h = await harness(t, {}, [unlisted()]);
  await h.reply('go');
  assert.deepEqual(h.browser.calls, ['publish ebay draft', 'publish mercari draft']);
  assert.equal(h.browser.maxConcurrent, 1);
  assert.equal(h.listing().status, 'listed');
  assert.equal(h.listing().platforms.ebay!.status, 'draft');
  assert.match(h.slack.posts.at(-1)!.text, /https:\/\/www\.ebay\.com\/itm\/111111111111[\s\S]*mercari\.com/);
});

test('PUBLISH_MODE=live, go live and go draft', async (t) => {
  const live = await harness(t, { publishMode: 'live' }, [unlisted()]);
  await live.reply('yes');
  assert.deepEqual(live.browser.calls, ['publish ebay live', 'publish mercari live']);
  assert.equal(live.listing().platforms.ebay!.status, 'published');
  assert.ok(live.listing().platforms.ebay!.publishedAt);

  const draft = await harness(t, { publishMode: 'live' }, [unlisted()]);
  await draft.reply('go draft');
  assert.equal(draft.listing().platforms.mercari!.status, 'draft');
  await draft.reply('go live');
  assert.deepEqual(draft.browser.calls.slice(2), ['publish ebay live', 'publish mercari live'], 'go live promotes drafts');
  await draft.reply('go live');
  assert.equal(draft.browser.calls.length, 4, 'and never publishes twice');
});

test('inline edits, then go', async (t) => {
  const h = await harness(t, {}, [unlisted()]);
  await h.reply('price 40, shipping heavy, condition like new');
  assert.deepEqual(h.listing().draft, { ...DRAFT, price: 40, shippingTier: 'heavy', condition: 'Like New' });
  assert.match(h.slack.posts.at(-1)!.text, /Updated draft[\s\S]*\$40/);
  let published: unknown;
  h.browser.onPublish = (listing) => ((published = listing.draft!.price), { status: 'published' });
  await h.reply('$35, flaws none, go live');
  assert.equal(published, 35);
  assert.equal(h.listing().draft!.flaws, undefined);
});

test('a bad edit blocks the go in the same message', async (t) => {
  const h = await harness(t, {}, [unlisted()]);
  await h.reply('price free, go live');
  assert.deepEqual(h.browser.calls, []);
  assert.equal(h.slack.said(/not a price/), 1);
});

test('freeform edits go through the AI and are shown before publishing', async (t) => {
  const h = await harness(t, {}, [unlisted()]);
  await h.reply('make it snappier, price 30, go live');
  assert.deepEqual(h.drafts.revised, ['make it snappier']);
  assert.equal(h.listing().draft!.title, 'Revised by AI');
  assert.equal(h.listing().draft!.price, 30);
  assert.deepEqual(h.browser.calls, []);
  h.drafts.onRevise = async () => { throw new Error('not an edit'); };
  await h.reply('thanks');
  assert.equal(h.listing().draft!.title, 'Revised by AI');
});

test('partial failure keeps the success; retry runs only the rest', async (t) => {
  const h = await harness(t, { publishMode: 'live' }, [unlisted()]);
  h.browser.onPublish = (_l, on): PublishResult => (on === 'ebay' ? { status: 'error', detail: 'category missing' } : { status: 'published', url: 'https://www.mercari.com/us/item/m1/' });
  await h.reply('go');
  assert.equal(h.listing().platforms.mercari!.status, 'published');
  assert.match(h.slack.posts.at(-1)!.text, /eBay: failed \(category missing\)[\s\S]*Mercari: live/);
  h.browser.onPublish = () => ({ status: 'published' });
  h.browser.calls = [];
  await h.reply('retry');
  assert.deepEqual(h.browser.calls, ['publish ebay live']);
  assert.equal(h.listing().platforms.ebay!.detail, undefined);
});

test('a crashing browser job on one platform does not stop the other', async (t) => {
  const h = await harness(t, {}, [unlisted()]);
  h.browser.onPublish = (_l, on) => { if (on === 'ebay') throw new Error('boom'); return { status: 'draft' }; };
  await h.reply('go');
  assert.equal(h.listing().platforms.ebay!.status, 'error');
  assert.equal(h.listing().platforms.mercari!.status, 'draft');
});

test('NEEDS_HUMAN pings the user; go resumes only that platform', async (t) => {
  const h = await harness(t, {}, [unlisted()]);
  h.browser.onPublish = (_l, on) => (on === 'mercari' ? { status: 'needs_human', detail: 'CAPTCHA' } : { status: 'draft' });
  await h.reply('go');
  assert.match(h.slack.posts.at(-1)!.text, /<@U_SELLER> Mercari needs you in Chrome \(the tab is still open\)/);
  h.browser.onPublish = () => ({ status: 'draft' });
  h.browser.calls = [];
  await h.reply('go');
  assert.deepEqual(h.browser.calls, ['publish mercari draft']);
});

test('two quick go messages publish once', async (t) => {
  const h = await harness(t, {}, [unlisted()]);
  h.send({ text: 'go', thread_ts: '100.1' });
  h.send({ text: 'go', thread_ts: '100.1' });
  await h.app.idle();
  assert.equal(h.browser.calls.length, 2);
  assert.equal(h.slack.said(/Already publishing/), 1);
});

test('cancel before, during and after publishing', async (t) => {
  const before = await harness(t, {}, [unlisted()]);
  await before.reply('cancel');
  assert.equal(before.listing().status, 'cancelled');
  await before.reply('go');
  assert.deepEqual(before.browser.calls, []);

  const during = await harness(t, {}, [unlisted()]);
  let release = () => {};
  during.browser.onPublish = () => new Promise((resolve) => { release = () => resolve({ status: 'draft' }); });
  during.send({ text: 'go', thread_ts: '100.1' });
  while (during.listing().platforms.ebay!.status !== 'publishing') await new Promise((resolve) => setTimeout(resolve, 2));
  during.send({ text: 'cancel', thread_ts: '100.1' });
  while (!during.listing().cancelRequested) await new Promise((resolve) => setTimeout(resolve, 2));
  release();
  await during.app.idle();
  assert.deepEqual(during.browser.calls, ['publish ebay draft']);
  assert.equal(during.listing().platforms.mercari!.status, 'pending');

  const after = await harness(t, {}, [makeListing()]);
  await after.reply('cancel');
  assert.equal(after.listing().status, 'listed');
  assert.equal(after.slack.said(/delist/), 1);
});

test('retry before any go does not publish', async (t) => {
  const h = await harness(t, {}, [unlisted()]);
  await h.reply('retry');
  assert.deepEqual(h.browser.calls, []);
});

test('live marks hand-published drafts as live, with the new link', async (t) => {
  const h = await harness(t, {}, [makeListing({ platforms: { ebay: platform('draft', { url: 'https://www.ebay.com/sl/draft/1', platformItemId: '999999999999' }), mercari: platform('needs_human') } })]);
  await h.reply('live https://example.com/x');
  assert.equal(h.listing().platforms.ebay!.status, 'draft');
  await h.reply('live <https://www.ebay.com/itm/123456789012>');
  assert.equal(h.listing().platforms.ebay!.status, 'published');
  assert.equal(h.listing().platforms.ebay!.platformItemId, '123456789012');
  assert.equal(h.listing().platforms.mercari!.status, 'needs_human');
  await h.reply('live mercari');
  assert.equal(h.listing().platforms.mercari!.status, 'published');
});

test('chat under a finished listing is left alone, while explicit edits prepare an update', async (t) => {
  const h = await harness(t, {}, [makeListing()]);
  await h.reply('so happy with this one');
  assert.equal(h.slack.posts.length, 0);
  assert.equal(h.drafts.revised.length, 0);
  await h.reply('price 20');
  assert.equal(h.listing().draft!.price, 20);
  assert.deepEqual(h.browser.calls, []);
  assert.equal(h.slack.said(/Reply "update" to push/), 1);
});

test('adding extra photos in a thread reply before publishing includes all of them', async (t) => {
  const h = await harness(t);
  h.send({ ts: '100.1', subtype: 'file_share', text: '$45', files: [photo('front.jpg'), photo('back.jpg')] });
  await h.app.idle();
  assert.equal(h.listing().photos.length, 2);

  await h.reply('', '100.1', [photo('tag.jpg')]);
  assert.equal(h.listing().photos.length, 3);
  assert.match(h.listing().photos[2]!, /03-tag\.jpg$/);
  assert.equal(h.slack.said(/Added 1 photo \(total 3\)/), 1);

  await h.reply('mention the small scuff shown here', '100.1', [photo('scuff.jpg')]);
  assert.equal(h.listing().photos.length, 4);
  assert.match(h.listing().photos[3]!, /04-scuff\.jpg$/);
  assert.deepEqual(h.drafts.revisedPhotos.at(-1), [h.listing().photos[3]]);
  assert.equal(h.listing().draft!.title, 'Revised by AI');

  let seenPhotos: string[] = [];
  h.browser.onPublish = (listing) => ((seenPhotos = [...listing.photos]), { status: 'published' });
  await h.reply('go live', '100.1');
  assert.equal(seenPhotos.length, 4);
  assert.equal(h.listing().platforms.ebay!.uploadedPhotoCount, 4);
  assert.equal(h.listing().platforms.mercari!.uploadedPhotoCount, 4);
});

test('updating a listed item from a thread reply pushes edits and new photos', async (t) => {
  const h = await harness(t, { publishMode: 'live' });
  h.send({ ts: '100.1', subtype: 'file_share', text: '$45', files: [photo('front.jpg')] });
  await h.app.idle();
  await h.reply('go', '100.1');
  h.browser.calls = [];

  await h.reply('price 35, update', '100.1');
  assert.equal(h.listing().draft!.price, 35);
  assert.deepEqual(h.browser.calls, [`update ebay ${h.listing().id}`, `update mercari ${h.listing().id}`]);
  assert.deepEqual(h.browser.updatedPhotos, [
    { platform: 'ebay', photos: [], sync: 'append' },
    { platform: 'mercari', photos: [], sync: 'append' },
  ]);
  assert.equal(h.slack.said(/Updated on eBay and Mercari/), 1);

  h.browser.calls = [];
  h.browser.updatedPhotos = [];
  h.browser.onUpdate = (_l, on) => (on === 'mercari' ? { status: 'needs_human', detail: '2FA' } : { status: 'updated' });
  await h.reply('update', '100.1', [photo('detail.jpg')]);
  assert.equal(h.listing().photos.length, 2);
  const newPhoto = h.listing().photos[1]!;
  assert.deepEqual(h.browser.updatedPhotos, [
    { platform: 'ebay', photos: [newPhoto], sync: 'append' },
    { platform: 'mercari', photos: [newPhoto], sync: 'append' },
  ]);
  assert.equal(h.listing().platforms.ebay!.uploadedPhotoCount, 2);
  assert.equal(h.listing().platforms.mercari!.uploadedPhotoCount, 1);
  assert.equal(h.listing().platforms.mercari!.update?.status, 'needs_human');
  assert.equal(h.slack.said(/<@U_SELLER> Mercari update needs you/), 1);

  h.browser.calls = [];
  h.browser.updatedPhotos = [];
  h.browser.onUpdate = () => ({ status: 'updated' });
  await h.reply('retry', '100.1');
  assert.deepEqual(h.browser.calls, [`update mercari ${h.listing().id}`]);
  assert.deepEqual(h.browser.updatedPhotos, [{ platform: 'mercari', photos: [newPhoto], sync: 'append' }]);
  assert.equal(h.listing().platforms.mercari!.uploadedPhotoCount, 2);
  assert.equal(h.listing().platforms.mercari!.update, undefined);
});

test('update supports single-platform targeting, AI preview, and sold discovery', async (t) => {
  const h = await harness(t, {}, [makeListing()]);
  await h.reply('update mention original box included');
  assert.equal(h.listing().draft!.title, 'Revised by AI');
  assert.deepEqual(h.browser.calls, [], 'AI update is shown before touching live sites');

  await h.reply('update ebay');
  assert.deepEqual(h.browser.calls, ['update ebay one']);

  h.browser.calls = [];
  h.browser.onUpdate = (_l, on) => (on === 'ebay' ? { status: 'sold' } : { status: 'updated' });
  await h.reply('update');
  assert.equal(h.listing().status, 'sold');
  assert.equal(h.listing().soldOn, 'ebay');
  assert.equal(h.listing().platforms.mercari!.status, 'delisted');
  assert.deepEqual(h.browser.calls, ['update ebay one', 'delist mercari one']);
});

test('restart recovery handles interrupted updates without re-running them', async (t) => {
  const h = await harness(t, {}, [
    makeListing({
      platforms: {
        ebay: platform('published', { update: { status: 'updating', attempts: 1 } }),
        mercari: platform('published', { update: { status: 'queued', attempts: 0 } }),
      },
    }),
  ]);
  await h.app.recover();
  assert.equal(h.listing().platforms.ebay!.update?.status, 'needs_human');
  assert.equal(h.listing().platforms.mercari!.update?.status, 'error');
  assert.equal(h.listing().platforms.ebay!.status, 'published');
  assert.equal(h.slack.said(/Updating was interrupted/), 1);
  assert.deepEqual(h.browser.calls, []);
});

test('status lists open listings with price and links', async (t) => {
  const h = await harness(t, {}, [makeListing(), makeListing({ id: 'two', threadTs: '2', status: 'sold' })]);
  await h.channel('list');
  assert.match(h.slack.posts[0]!.text, /1 tracked[\s\S]*Patagonia[\s\S]*\$45[\s\S]*ebay\.com\/itm\/111111111111/);
  await h.reply('status');
  assert.equal(h.slack.posts[1]!.threadTs, '100.1');
  const empty = await harness(t);
  await empty.channel('status');
  assert.equal(empty.slack.said(/Nothing is being tracked/), 1);
});

test('restart recovery never silently republishes', async (t) => {
  const h = await harness(t, {}, [
    unlisted({ status: 'publishing', platforms: { ebay: platform('publishing'), mercari: platform('queued') } }),
    unlisted({ id: 'two', threadTs: '2', status: 'drafting', draft: null }),
  ]);
  await h.app.recover();
  assert.equal(h.listing('one').platforms.ebay!.status, 'needs_human');
  assert.equal(h.listing('one').platforms.mercari!.status, 'pending');
  assert.equal(h.listing('one').status, 'review');
  assert.equal(h.listing('two').status, 'error');
  assert.deepEqual(h.browser.calls, []);
  assert.equal(h.slack.posts.length, 2);
});

test('a Slack outage does not break publishing', async (t) => {
  const h = await harness(t, {}, [unlisted()]);
  h.slack.failPosts = true;
  await h.reply('go');
  assert.equal(h.listing().status, 'listed');
});

test('photo names are made safe', () => {
  assert.equal(photoFilename(0, '../My Pic (1).JPG', 'image/jpeg'), '01-my-pic-1.jpg');
  assert.equal(photoFilename(9, '..\\..\\', 'image/x/../evil'), '10-photo.xevil');
  assert.equal(photoFilename(1, '.env', 'image/png'), '02-photo.png');
  assert.equal(CHANNEL.length, 11);
});

test('sold and delist wait while drafting, and a cancelled listing has nothing to delist', async (t) => {
  for (const command of ['sold ebay', 'sold', 'delist']) {
    const h = await harness(t, {}, [unlisted({ status: 'drafting', draft: null })]);
    await h.reply(command);
    assert.equal(h.slack.said(/Still drafting/), 1, command);
    assert.equal(h.listing().status, 'drafting', command);
    assert.deepEqual(h.browser.calls, [], command);
  }
  const cancelled = await harness(t, {}, [unlisted({ status: 'cancelled' })]);
  await cancelled.reply('delist');
  assert.equal(cancelled.slack.said(/cancelled\. Nothing to delist/), 1);
  assert.equal(cancelled.listing().status, 'cancelled');
  assert.deepEqual(cancelled.browser.calls, []);
});
