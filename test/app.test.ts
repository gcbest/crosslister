import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { photoFilename } from '../src/photos.ts';
import type { PublishResult } from '../src/types.ts';
import { DRAFT, harness, makeListing, photoUpload, platform, SOLD_COMP } from './helpers.ts';

const unlisted = (extra = {}) => makeListing({ status: 'review', mode: 'draft', platforms: { ebay: platform('pending'), mercari: platform('pending') }, ...extra });

test('photos become a draft', async (t) => {
  const h = await harness(t);
  const created = await h.app.createListingFromPhotos([photoUpload('a.jpg'), photoUpload('../../b.jpg')], '$45, slight scuff & heavy');
  await h.app.idle();
  const listing = h.listing(created.id);
  assert.equal(listing.status, 'review');
  assert.equal(listing.note, '$45, slight scuff & heavy');
  assert.equal(listing.photos.length, 2);
  for (const file of listing.photos) assert.ok(file.startsWith(`${h.dataDir}/photos/${listing.id}/`) && existsSync(file));
  assert.deepEqual(h.drafts.created[0]!.photos, listing.photos);
  const last = h.posts.items.at(-1)!;
  assert.equal(last.listingId, listing.id);
  assert.match(last.text, /Title: Patagonia/);
  assert.match(last.text, /Coats & Jackets/);
  assert.deepEqual(h.browser.calls, ['comp ebay'], 'only eBay comp lookup runs without a go');
});

test('drafting looks up an eBay sold comp, uses it for drafting, displays the link, and applies similar values to other sites', async (t) => {
  const h = await harness(t, { platforms: ['mercari', 'etsy'], publishMode: 'draft' });
  h.browser.onFindSoldComp = () => ({ status: 'found', comp: SOLD_COMP });
  h.drafts.onCreate = async (comp) =>
    comp
      ? {
          ...DRAFT,
          title: 'Patagonia Better Sweater 1/4 Zip Fleece Jacket Mens Navy',
          price: comp.price,
          categoryHint: comp.categoryHint ?? DRAFT.categoryHint,
        }
      : { ...DRAFT, price: 30 };

  const created = await h.app.createListingFromPhotos([photoUpload('front.jpg')], 'size large');
  await h.app.idle();

  // Even when only targeting Mercari and Etsy, comp lookup pulls strictly from eBay
  assert.deepEqual(h.browser.calls, ['comp ebay']);
  assert.equal(h.browser.compQueries.length, 1);
  assert.equal(h.browser.compQueries[0]!.note, 'size large');

  // Two draft calls: initial identification, then drafting with the eBay sold comp
  assert.equal(h.drafts.created.length, 2);
  assert.equal(h.drafts.created[0]!.comp, undefined);
  assert.deepEqual(h.drafts.created[1]!.comp, SOLD_COMP);
  assert.deepEqual(h.drafts.created[1]!.platforms, ['mercari', 'etsy']);

  const listing = h.listing(created.id);
  assert.equal(listing.status, 'review');
  assert.deepEqual(listing.comp, SOLD_COMP);
  assert.equal(listing.draft!.price, 48);
  assert.equal(listing.draft!.categoryHint, SOLD_COMP.categoryHint);

  const last = h.posts.items.at(-1)!;
  assert.match(last.text, /eBay comp: Patagonia Better Sweater 1\/4 Zip Fleece Jacket Mens Navy L \(\$48 sold, 2026-12-18, Good\) https:\/\/www\.ebay\.com\/itm\/999999999999/);

  // Publishing uses the comp-informed values on the other sites
  const publishedDrafts: Record<string, { price: number; categoryHint: string }> = {};
  h.browser.onPublish = (item, on) => {
    publishedDrafts[on] = { price: item.draft!.price, categoryHint: item.draft!.categoryHint };
    return { status: 'draft' };
  };
  await h.command('go', created.id);
  assert.deepEqual(h.browser.calls, ['comp ebay', 'publish mercari draft', 'publish etsy draft']);
  assert.deepEqual(publishedDrafts, {
    mercari: { price: 48, categoryHint: SOLD_COMP.categoryHint! },
    etsy: { price: 48, categoryHint: SOLD_COMP.categoryHint! },
  });
});

test('comp lookup failures, needs_human, and refinement failures fall back cleanly to the initial draft', async (t) => {
  // needs_human during eBay comp lookup still produces a reviewable draft and warns about Chrome
  const human = await harness(t);
  human.browser.onFindSoldComp = () => ({ status: 'needs_human', detail: 'CAPTCHA on eBay' });
  const c1 = await human.app.createListingFromPhotos([photoUpload('a.jpg')]);
  await human.app.idle();
  assert.equal(human.listing(c1.id).status, 'review');
  assert.equal(human.listing(c1.id).comp, undefined);
  assert.match(human.posts.items.at(-1)!.text, /eBay comp lookup needs you in Chrome[\s\S]*CAPTCHA on eBay[\s\S]*Draft:/);

  // Thrown error during comp lookup falls back cleanly
  const errored = await harness(t);
  errored.browser.onFindSoldComp = () => {
    throw new Error('browser disconnected');
  };
  const c2 = await errored.app.createListingFromPhotos([photoUpload('a.jpg')]);
  await errored.app.idle();
  assert.equal(errored.listing(c2.id).status, 'review');
  assert.equal(errored.listing(c2.id).comp, undefined);
  assert.match(errored.posts.items.at(-1)!.text, /Could not look up an eBay sold comp \(browser disconnected\)/);

  // If re-drafting with the comp fails, keeps the initial draft and reports the comp link
  const refineFail = await harness(t);
  refineFail.browser.onFindSoldComp = () => ({ status: 'found', comp: SOLD_COMP });
  refineFail.drafts.onCreate = async (comp) => {
    if (comp) throw new Error('rate limit');
    return { ...DRAFT };
  };
  const c3 = await refineFail.app.createListingFromPhotos([photoUpload('a.jpg')]);
  await refineFail.app.idle();
  assert.equal(refineFail.listing(c3.id).status, 'review');
  assert.equal(refineFail.listing(c3.id).draft!.title, DRAFT.title);
  assert.equal(refineFail.listing(c3.id).comp, undefined);
  assert.match(refineFail.posts.items.at(-1)!.text, /Found eBay comp \(https:\/\/www\.ebay\.com\/itm\/999999999999\), but could not apply it \(rate limit\)/);

  // Multi-candidate vision selection records the chosen comp (and handles null when none match)
  const secondComp = { ...SOLD_COMP, url: 'https://www.ebay.com/itm/888888888888', platformItemId: '888888888888', price: 42 };
  const multi = await harness(t);
  multi.browser.onFindSoldComp = () => ({ status: 'found', comp: SOLD_COMP, candidates: [SOLD_COMP, secondComp] });
  multi.drafts.onCreateFromCandidates = async (candidates) => ({ draft: { ...DRAFT, price: candidates[1]!.price }, comp: candidates[1] });
  const c4 = await multi.app.createListingFromPhotos([photoUpload('a.jpg')]);
  await multi.app.idle();
  assert.equal(multi.listing(c4.id).comp?.url, secondComp.url);
  assert.equal(multi.listing(c4.id).draft?.price, 42);
  assert.match(multi.posts.items.at(-1)!.text, /https:\/\/www\.ebay\.com\/itm\/888888888888/);
});

test('a failed draft can be retried', async (t) => {
  const h = await harness(t);
  h.drafts.onCreate = async () => { throw new Error('model <broke>'); };
  const created = await h.app.createListingFromPhotos([photoUpload('a.jpg')]);
  await h.app.idle();
  assert.equal(h.posts.said(/model <broke>/), 1);
  await h.command('go', created.id);
  assert.deepEqual(h.browser.calls, []);
  h.drafts.onCreate = async () => ({ ...DRAFT });
  await h.command('retry', created.id);
  assert.equal(h.listing(created.id).status, 'review');
  assert.equal(h.drafts.created.length, 2);
});

test('go saves drafts by default, eBay first, one at a time', async (t) => {
  const h = await harness(t, {}, [unlisted()]);
  await h.command('go');
  assert.deepEqual(h.browser.calls, ['publish ebay draft', 'publish mercari draft']);
  assert.equal(h.browser.maxConcurrent, 1);
  assert.equal(h.listing().status, 'listed');
  assert.equal(h.listing().platforms.ebay!.status, 'draft');
  assert.equal(h.listing().platforms.ebay!.url, 'https://www.ebay.com/itm/111111111111');
  assert.match(
    h.posts.items.at(-1)!.text,
    /https:\/\/www\.ebay\.com\/mys\/drafts[\s\S]*https:\/\/www\.mercari\.com\/mypage\/listings\/draft\//,
  );
});

test('PUBLISH_MODE=live, go live and go draft', async (t) => {
  const live = await harness(t, { publishMode: 'live' }, [unlisted()]);
  await live.command('yes');
  assert.deepEqual(live.browser.calls, ['publish ebay live', 'publish mercari live']);
  assert.equal(live.listing().platforms.ebay!.status, 'published');
  assert.ok(live.listing().platforms.ebay!.publishedAt);

  const draft = await harness(t, { publishMode: 'live' }, [unlisted()]);
  await draft.command('go draft');
  assert.equal(draft.listing().platforms.mercari!.status, 'draft');
  await draft.command('go live');
  assert.deepEqual(draft.browser.calls.slice(2), ['publish ebay live', 'publish mercari live'], 'go live promotes drafts');
  await draft.command('go live');
  assert.equal(draft.browser.calls.length, 4, 'and never publishes twice');
});

test('inline edits, then go', async (t) => {
  const h = await harness(t, {}, [unlisted()]);
  await h.command('price 40, shipping heavy, condition like new');
  assert.deepEqual(h.listing().draft, { ...DRAFT, price: 40, shippingTier: 'heavy', condition: 'Like New' });
  assert.match(h.posts.items.at(-1)!.text, /Updated draft[\s\S]*\$40/);
  let published: unknown;
  h.browser.onPublish = (listing) => ((published = listing.draft!.price), { status: 'published' });
  await h.command('$35, flaws none, go live');
  assert.equal(published, 35);
  assert.equal(h.listing().draft!.flaws, undefined);
});

test('a bad edit blocks the go in the same message', async (t) => {
  const h = await harness(t, {}, [unlisted()]);
  await h.command('price free, go live');
  assert.deepEqual(h.browser.calls, []);
  assert.equal(h.posts.said(/not a price/), 1);
});

test('freeform edits go through the AI and are shown before publishing', async (t) => {
  const h = await harness(t, {}, [unlisted()]);
  await h.command('make it snappier, price 30, go live');
  assert.deepEqual(h.drafts.revised, ['make it snappier']);
  assert.equal(h.listing().draft!.title, 'Revised by AI');
  assert.equal(h.listing().draft!.price, 30);
  assert.deepEqual(h.browser.calls, []);
  h.drafts.onRevise = async () => { throw new Error('not an edit'); };
  await h.command('thanks');
  assert.equal(h.listing().draft!.title, 'Revised by AI');
});

test('partial failure keeps the success; retry runs only the rest', async (t) => {
  const h = await harness(t, { publishMode: 'live' }, [unlisted()]);
  h.browser.onPublish = (_l, on): PublishResult => (on === 'ebay' ? { status: 'error', detail: 'category missing' } : { status: 'published', url: 'https://www.mercari.com/us/item/m1/' });
  await h.command('go');
  assert.equal(h.listing().platforms.mercari!.status, 'published');
  assert.match(h.posts.items.at(-1)!.text, /eBay: failed \(category missing\)[\s\S]*Mercari: live/);
  h.browser.onPublish = () => ({ status: 'published' });
  h.browser.calls = [];
  await h.command('retry');
  assert.deepEqual(h.browser.calls, ['publish ebay live']);
  assert.equal(h.listing().platforms.ebay!.detail, undefined);
});

test('a crashing browser job on one platform does not stop the other', async (t) => {
  const h = await harness(t, {}, [unlisted()]);
  h.browser.onPublish = (_l, on) => { if (on === 'ebay') throw new Error('boom'); return { status: 'draft' }; };
  await h.command('go');
  assert.equal(h.listing().platforms.ebay!.status, 'error');
  assert.equal(h.listing().platforms.mercari!.status, 'draft');
});

test('NEEDS_HUMAN notifies the user; go resumes only that platform', async (t) => {
  const h = await harness(t, {}, [unlisted()]);
  h.browser.onPublish = (_l, on) => (on === 'mercari' ? { status: 'needs_human', detail: 'CAPTCHA' } : { status: 'draft' });
  await h.command('go');
  assert.match(h.posts.items.at(-1)!.text, /Mercari needs you in Chrome \(the tab is still open\)/);
  h.browser.onPublish = () => ({ status: 'draft' });
  h.browser.calls = [];
  await h.command('go');
  assert.deepEqual(h.browser.calls, ['publish mercari draft']);
});

test('two quick go commands publish once', async (t) => {
  const h = await harness(t, {}, [unlisted()]);
  await Promise.all([h.app.runListingCommand('one', 'go'), h.app.runListingCommand('one', 'go')]);
  await h.app.idle();
  assert.equal(h.browser.calls.length, 2);
  assert.equal(h.posts.said(/Already publishing/), 1);
});

test('cancel before, during and after publishing', async (t) => {
  const before = await harness(t, {}, [unlisted()]);
  await before.command('cancel');
  assert.equal(before.listing().status, 'cancelled');
  await before.command('go');
  assert.deepEqual(before.browser.calls, []);

  const during = await harness(t, {}, [unlisted()]);
  let release = () => {};
  during.browser.onPublish = () => new Promise((resolve) => { release = () => resolve({ status: 'draft' }); });
  void during.app.runListingCommand('one', 'go');
  while (during.listing().platforms.ebay!.status !== 'publishing') await new Promise((resolve) => setTimeout(resolve, 2));
  void during.app.runListingCommand('one', 'cancel');
  while (!during.listing().cancelRequested) await new Promise((resolve) => setTimeout(resolve, 2));
  release();
  await during.app.idle();
  assert.deepEqual(during.browser.calls, ['publish ebay draft']);
  assert.equal(during.listing().platforms.mercari!.status, 'pending');

  const after = await harness(t, {}, [makeListing()]);
  await after.command('cancel');
  assert.equal(after.listing().status, 'listed');
  assert.equal(after.posts.said(/delist/), 1);
});

test('retry before any go does not publish', async (t) => {
  const h = await harness(t, {}, [unlisted()]);
  await h.command('retry');
  assert.deepEqual(h.browser.calls, []);
});

test('live marks hand-published drafts as live, with the new link', async (t) => {
  const h = await harness(t, {}, [makeListing({ platforms: { ebay: platform('draft', { url: 'https://www.ebay.com/sl/draft/1', platformItemId: '999999999999' }), mercari: platform('needs_human') } })]);
  await h.command('live https://example.com/x');
  assert.equal(h.listing().platforms.ebay!.status, 'draft');
  await h.command('live https://www.ebay.com/itm/123456789012');
  assert.equal(h.listing().platforms.ebay!.status, 'published');
  assert.equal(h.listing().platforms.ebay!.platformItemId, '123456789012');
  assert.equal(h.listing().platforms.mercari!.status, 'needs_human');
  await h.command('live mercari');
  assert.equal(h.listing().platforms.mercari!.status, 'published');
});

test('explicit edits on a listed item prepare an update', async (t) => {
  const h = await harness(t, {}, [makeListing()]);
  await h.command('price 20');
  assert.equal(h.listing().draft!.price, 20);
  assert.deepEqual(h.browser.calls, []);
  assert.equal(h.posts.said(/Reply "update" to push/), 1);
});

test('adding extra photos before publishing includes all of them', async (t) => {
  const h = await harness(t);
  const created = await h.app.createListingFromPhotos([photoUpload('front.jpg'), photoUpload('back.jpg')], '$45');
  await h.app.idle();
  assert.equal(h.listing(created.id).photos.length, 2);

  await h.addPhotos([photoUpload('tag.jpg')], '', created.id);
  assert.equal(h.listing(created.id).photos.length, 3);
  assert.match(h.listing(created.id).photos[2]!, /03-tag\.jpg$/);
  assert.equal(h.posts.said(/Added 1 photo \(total 3\)/), 1);

  await h.addPhotos([photoUpload('scuff.jpg')], 'mention the small scuff shown here', created.id);
  assert.equal(h.listing(created.id).photos.length, 4);
  assert.match(h.listing(created.id).photos[3]!, /04-scuff\.jpg$/);
  assert.deepEqual(h.drafts.revisedPhotos.at(-1), [h.listing(created.id).photos[3]]);
  assert.equal(h.listing(created.id).draft!.title, 'Revised by AI');

  let seenPhotos: string[] = [];
  h.browser.onPublish = (listing) => ((seenPhotos = [...listing.photos]), { status: 'published' });
  await h.command('go live', created.id);
  assert.equal(seenPhotos.length, 4);
  assert.equal(h.listing(created.id).platforms.ebay!.uploadedPhotoCount, 4);
  assert.equal(h.listing(created.id).platforms.mercari!.uploadedPhotoCount, 4);
});

test('updating a listed item pushes edits and new photos', async (t) => {
  const h = await harness(t, { publishMode: 'live' });
  const created = await h.app.createListingFromPhotos([photoUpload('front.jpg')], '$45');
  await h.app.idle();
  await h.command('go', created.id);
  h.browser.calls = [];

  await h.command('price 35, update', created.id);
  assert.equal(h.listing(created.id).draft!.price, 35);
  assert.deepEqual(h.browser.calls, [`update ebay ${created.id}`, `update mercari ${created.id}`]);
  assert.deepEqual(h.browser.updatedPhotos, [
    { platform: 'ebay', photos: [], sync: 'append' },
    { platform: 'mercari', photos: [], sync: 'append' },
  ]);
  assert.equal(h.posts.said(/Updated on eBay and Mercari/), 1);

  h.browser.calls = [];
  h.browser.updatedPhotos = [];
  h.browser.onUpdate = (_l, on) => (on === 'mercari' ? { status: 'needs_human', detail: '2FA' } : { status: 'updated' });
  await h.addPhotos([photoUpload('detail.jpg')], 'update', created.id);
  assert.equal(h.listing(created.id).photos.length, 2);
  const newPhoto = h.listing(created.id).photos[1]!;
  assert.deepEqual(h.browser.updatedPhotos, [
    { platform: 'ebay', photos: [newPhoto], sync: 'append' },
    { platform: 'mercari', photos: [newPhoto], sync: 'append' },
  ]);
  assert.equal(h.listing(created.id).platforms.ebay!.uploadedPhotoCount, 2);
  assert.equal(h.listing(created.id).platforms.mercari!.uploadedPhotoCount, 1);
  assert.equal(h.listing(created.id).platforms.mercari!.update?.status, 'needs_human');
  assert.equal(h.posts.said(/Mercari update needs you/), 1);

  h.browser.calls = [];
  h.browser.updatedPhotos = [];
  h.browser.onUpdate = () => ({ status: 'updated' });
  await h.command('retry', created.id);
  assert.deepEqual(h.browser.calls, [`update mercari ${created.id}`]);
  assert.deepEqual(h.browser.updatedPhotos, [{ platform: 'mercari', photos: [newPhoto], sync: 'append' }]);
  assert.equal(h.listing(created.id).platforms.mercari!.uploadedPhotoCount, 2);
  assert.equal(h.listing(created.id).platforms.mercari!.update, undefined);
});

test('update supports single-platform targeting, AI preview, and sold discovery', async (t) => {
  const h = await harness(t, {}, [makeListing()]);
  await h.command('update mention original box included');
  assert.equal(h.listing().draft!.title, 'Revised by AI');
  assert.deepEqual(h.browser.calls, [], 'AI update is shown before touching live sites');

  await h.command('update ebay');
  assert.deepEqual(h.browser.calls, ['update ebay one']);

  h.browser.calls = [];
  h.browser.onUpdate = (_l, on) => (on === 'ebay' ? { status: 'sold' } : { status: 'updated' });
  await h.command('update');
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
  assert.equal(h.posts.said(/Updating was interrupted/), 1);
  assert.deepEqual(h.browser.calls, []);
});

test('status command reports a listing stage and platform lines', async (t) => {
  const h = await harness(t, {}, [makeListing()]);
  await h.command('status');
  assert.equal(h.posts.items[0]!.listingId, 'one');
  assert.match(h.posts.items[0]!.text, /^listed\neBay: live https:\/\/www\.ebay\.com\/itm\/111111111111/);
});

test('restart recovery never silently republishes', async (t) => {
  const h = await harness(t, {}, [
    unlisted({ status: 'publishing', platforms: { ebay: platform('publishing'), mercari: platform('queued') } }),
    unlisted({ id: 'two', status: 'drafting', draft: null }),
  ]);
  await h.app.recover();
  assert.equal(h.listing('one').platforms.ebay!.status, 'needs_human');
  assert.equal(h.listing('one').platforms.mercari!.status, 'pending');
  assert.equal(h.listing('one').status, 'review');
  assert.equal(h.listing('two').status, 'error');
  assert.deepEqual(h.browser.calls, []);
  assert.equal(h.posts.items.length, 2);
});

test('a post failure does not break publishing', async (t) => {
  const h = await harness(t, {}, [unlisted()]);
  h.posts.failPosts = true;
  await h.command('go');
  assert.equal(h.listing().status, 'listed');
});

test('photo names are made safe', () => {
  assert.equal(photoFilename(0, '../My Pic (1).JPG', 'image/jpeg'), '01-my-pic-1.jpg');
  assert.equal(photoFilename(9, '..\\..\\', 'image/x/../evil'), '10-photo.xevil');
  assert.equal(photoFilename(1, '.env', 'image/png'), '02-photo.png');
});

test('sold and delist wait while drafting, and a cancelled listing has nothing to delist', async (t) => {
  for (const command of ['sold ebay', 'sold', 'delist']) {
    const h = await harness(t, {}, [unlisted({ status: 'drafting', draft: null })]);
    await h.command(command);
    assert.equal(h.posts.said(/Still drafting/), 1, command);
    assert.equal(h.listing().status, 'drafting', command);
    assert.deepEqual(h.browser.calls, [], command);
  }
  const cancelled = await harness(t, {}, [unlisted({ status: 'cancelled' })]);
  await cancelled.command('delist');
  assert.equal(cancelled.posts.said(/cancelled\. Nothing to delist/), 1);
  assert.equal(cancelled.listing().status, 'cancelled');
  assert.deepEqual(cancelled.browser.calls, []);
});

test('adding photos while a draft is being created saves them and includes them in comp refinement', async (t) => {
  const h = await harness(t);
  let releaseInitialDraft!: () => void;
  const initialDraftStarted = new Promise<void>((resolve) => {
    const initialDraftWait = new Promise<void>((done) => {
      releaseInitialDraft = done;
    });
    h.drafts.onCreate = async (comp) => {
      if (!comp) {
        resolve();
        await initialDraftWait;
      }
      return { ...DRAFT };
    };
  });
  h.browser.onFindSoldComp = () => ({ status: 'found', comp: SOLD_COMP });

  const created = await h.app.createListingFromPhotos([photoUpload('first.jpg')]);
  await initialDraftStarted;
  assert.equal(h.listing(created.id).status, 'drafting');

  const added = await h.app.addListingPhotos(created.id, [photoUpload('second.jpg'), photoUpload('third.jpg')]);
  assert.equal(added.error, undefined);
  assert.equal(added.listing?.status, 'drafting');
  assert.equal(added.listing?.photos.length, 3);

  releaseInitialDraft();
  await h.app.idle();

  const final = h.listing(created.id);
  assert.equal(final.status, 'review');
  assert.equal(final.photos.length, 3);
  for (const file of final.photos) assert.ok(existsSync(file));
  // Initial draft saw 1 photo, comp refinement saw all 3 photos.
  assert.equal(h.drafts.created.length, 2);
  assert.equal(h.drafts.created[0]!.photos.length, 1);
  assert.equal(h.drafts.created[1]!.photos.length, 3);
});

test('deleteListing removes a listing and its photos, and refuses while busy', async (t) => {
  const h = await harness(t);
  const created = await h.app.createListingFromPhotos([photoUpload('a.jpg')]);
  await h.app.idle();
  const photoPath = h.listing(created.id).photos[0]!;
  assert.ok(existsSync(photoPath));

  // Refuse while drafting, publishing, or updating
  const busyDraft = unlisted({ id: 'busy-draft', status: 'drafting', draft: null });
  const busyPub = unlisted({ id: 'busy-pub', status: 'publishing' });
  const busyUpd = makeListing({
    id: 'busy-upd',
    platforms: { ebay: platform('published', { update: { status: 'updating', attempts: 1 } }) },
  });
  await h.store.insert(busyDraft);
  await h.store.insert(busyPub);
  await h.store.insert(busyUpd);

  assert.equal((await h.app.deleteListing('busy-draft')).statusCode, 409);
  assert.equal((await h.app.deleteListing('busy-pub')).statusCode, 409);
  assert.equal((await h.app.deleteListing('busy-upd')).statusCode, 409);
  assert.equal((await h.app.deleteListing('does-not-exist')).statusCode, 404);

  // Delete completed listing
  const deleted = await h.app.deleteListing(created.id);
  assert.equal(deleted.deleted, true);
  assert.equal(h.store.get(created.id), undefined);
  assert.equal(existsSync(photoPath), false);
});

test('initial weight and dimensions survive drafting, comp refinement, updateDraft, and AI revisions', async (t) => {
  const h = await harness(t);
  h.browser.onFindSoldComp = () => ({ status: 'found', comp: SOLD_COMP });
  h.drafts.onCreate = async () => ({ ...DRAFT, shippingTier: 'medium' });

  const created = await h.app.createListingFromPhotos([photoUpload('item.jpg')], '', undefined, {
    weight: { lbs: 0, oz: 12 },
    dimensions: { length: 10, width: 8, height: 4 },
  });
  await h.app.idle();

  const drafted = h.listing(created.id).draft!;
  assert.deepEqual(drafted.weight, { lbs: 0, oz: 12 });
  assert.deepEqual(drafted.dimensions, { length: 10, width: 8, height: 4 });
  assert.equal(drafted.shippingTier, 'small', 'shippingTier synced from initialWeight');

  // updateDraft validates invalid measurements
  const badDim = await h.app.updateDraft(created.id, { dimensions: { length: 10, width: '', height: 4 } });
  assert.equal(badDim.statusCode, 400);
  const badWeight = await h.app.updateDraft(created.id, { weight: { lbs: 0, oz: 0 } });
  assert.equal(badWeight.statusCode, 400);

  // updateDraft updates weight + syncs tier
  const updated = await h.app.updateDraft(created.id, {
    weight: { lbs: 6, oz: 2 },
    dimensions: { length: 14, width: 10, height: 6 },
  });
  assert.equal(updated.error, undefined);
  assert.deepEqual(updated.listing?.draft?.weight, { lbs: 6, oz: 2 });
  assert.deepEqual(updated.listing?.draft?.dimensions, { length: 14, width: 10, height: 6 });
  assert.equal(updated.listing?.draft?.shippingTier, 'heavy');

  // AI revision preserves user-entered weight & dimensions when omitted from revised output
  h.drafts.onRevise = async (draft) => {
    const { weight, dimensions, ...rest } = draft;
    void weight;
    void dimensions;
    return { ...rest, title: 'Updated Title By AI' };
  };
  await h.command('make the title punchier', created.id);
  const afterAi = h.listing(created.id).draft!;
  assert.equal(afterAi.title, 'Updated Title By AI');
  assert.deepEqual(afterAi.weight, { lbs: 6, oz: 2 });
  assert.deepEqual(afterAi.dimensions, { length: 14, width: 10, height: 6 });

  // updateDraft clears weight & dimensions
  const cleared = await h.app.updateDraft(created.id, { weight: null, dimensions: null });
  assert.equal(cleared.error, undefined);
  assert.equal(cleared.listing?.draft?.weight, undefined);
  assert.equal(cleared.listing?.draft?.dimensions, undefined);
});

test('initial quantity survives drafting, comp refinement, updateDraft, and AI revisions, and is eBay-only', async (t) => {
  const h = await harness(t);
  h.browser.onFindSoldComp = () => ({ status: 'found', comp: SOLD_COMP });
  h.drafts.onCreate = async () => ({ ...DRAFT });

  const created = await h.app.createListingFromPhotos([photoUpload('item.jpg')], '', ['ebay', 'mercari'], {
    quantity: 3,
  });
  await h.app.idle();

  assert.equal(h.listing(created.id).initialQuantity, 3);
  assert.equal(h.listing(created.id).draft?.quantity, 3);

  // updateDraft validates invalid quantity
  const badQty = await h.app.updateDraft(created.id, { quantity: 0 });
  assert.equal(badQty.statusCode, 400);
  const floatQty = await h.app.updateDraft(created.id, { quantity: 2.5 });
  assert.equal(floatQty.statusCode, 400);

  // updateDraft updates quantity
  const updated = await h.app.updateDraft(created.id, { quantity: 5 });
  assert.equal(updated.error, undefined);
  assert.equal(updated.listing?.draft?.quantity, 5);

  // AI revision preserves quantity when omitted from revised output
  h.drafts.onRevise = async (draft) => {
    const { quantity, ...rest } = draft;
    void quantity;
    return { ...rest, title: 'Revised Multi Qty Item' };
  };
  await h.command('make title shorter', created.id);
  assert.equal(h.listing(created.id).draft?.title, 'Revised Multi Qty Item');
  assert.equal(h.listing(created.id).draft?.quantity, 5);

  // Setting quantity back to 1 clears draft.quantity
  const reset = await h.app.updateDraft(created.id, { quantity: 1 });
  assert.equal(reset.error, undefined);
  assert.equal(reset.listing?.draft?.quantity, undefined);

  // Mercari-only listing ignores initial quantity
  const mercariOnly = await h.app.createListingFromPhotos([photoUpload('m.jpg')], '', ['mercari'], {
    quantity: 4,
  });
  await h.app.idle();
  assert.equal(h.listing(mercariOnly.id).initialQuantity, undefined);
  assert.equal(h.listing(mercariOnly.id).draft?.quantity, undefined);
});

test('createListingFromTemplate creates a fresh review listing from an open or sold listing without re-drafting', async (t) => {
  const h = await harness(t);
  let draftCreates = 0;
  h.drafts.onCreate = async () => {
    draftCreates += 1;
    return {
      ...DRAFT,
      price: 55,
      platformPrices: { mercari: 52 },
      weight: { lbs: 2, oz: 4 },
      dimensions: { length: 12, width: 8, height: 4 },
    };
  };

  // Create and publish an open listing
  const source = await h.app.createListingFromPhotos(
    [
      { name: 'front.jpg', data: Buffer.from('front-img'), contentType: 'image/jpeg' },
      { name: 'back.jpg', data: Buffer.from('back-img'), contentType: 'image/jpeg' },
    ],
    'Original note',
    ['ebay', 'mercari'],
  );
  await h.app.idle();
  assert.equal(draftCreates, 1);

  await h.app.updateStorageLocation(source.id, { description: 'Shelf A, Bin 2' });
  await h.command('go', source.id);
  await h.app.idle();
  assert.equal(h.listing(source.id).status, 'listed');

  // 1. Create from an OPEN listing with overrides and copied photos
  const fromOpen = await h.app.createListingFromTemplate(source.id, {
    draft: { title: 'Patagonia Jacket Large', price: 65 },
  });
  assert.equal(fromOpen.error, undefined);
  assert.ok(fromOpen.listing);
  assert.equal(draftCreates, 1, 'template creation must not run AI drafting');

  const openClone = h.listing(fromOpen.listing.id);
  assert.notEqual(openClone.id, source.id);
  assert.equal(openClone.status, 'review');
  assert.equal(openClone.templateFrom, source.id);
  assert.equal(openClone.draft?.title, 'Patagonia Jacket Large');
  assert.equal(openClone.draft?.price, 65);
  assert.equal(openClone.draft?.platformPrices?.mercari, 52);
  assert.deepEqual(openClone.draft?.weight, { lbs: 2, oz: 4 });
  assert.deepEqual(openClone.draft?.dimensions, { length: 12, width: 8, height: 4 });
  assert.equal(openClone.storage, undefined, 'storage location is item-specific and not copied');
  assert.equal(openClone.platforms.ebay?.status, 'pending');
  assert.equal(openClone.platforms.ebay?.url, undefined);
  assert.equal(openClone.platforms.mercari?.status, 'pending');
  assert.equal(openClone.photos.length, 2);
  assert.notEqual(openClone.photos[0], h.listing(source.id).photos[0], 'photos must be copied to a new directory');
  assert.equal(await readFile(openClone.photos[0]!, 'utf8'), 'front-img');
  assert.equal(await readFile(openClone.photos[1]!, 'utf8'), 'back-img');

  // 2. Mark the source listing as SOLD, then create another listing from it keeping 1 photo + adding 1 new photo
  await h.command('sold ebay', source.id);
  await h.app.idle();
  assert.equal(h.listing(source.id).status, 'sold');

  const keepName = path.basename(h.listing(source.id).photos[1]!);
  const fromSold = await h.app.createListingFromTemplate(source.id, {
    keepPhotos: [keepName],
    photos: [{ name: 'new-tag.jpg', data: Buffer.from('new-tag-img'), contentType: 'image/jpeg' }],
    platforms: ['mercari'],
    draft: { condition: 'Like New', quantity: 3 },
  });
  assert.equal(fromSold.error, undefined);
  assert.ok(fromSold.listing);

  const soldClone = h.listing(fromSold.listing.id);
  assert.equal(soldClone.status, 'review');
  assert.equal(soldClone.templateFrom, source.id);
  assert.equal(soldClone.soldOn, undefined);
  assert.equal(soldClone.soldAt, undefined);
  assert.equal(soldClone.draft?.condition, 'Like New');
  assert.equal(soldClone.draft?.quantity, undefined, 'quantity is cleared when eBay is not selected');
  assert.deepEqual(Object.keys(soldClone.platforms), ['mercari']);
  assert.equal(soldClone.platforms.mercari?.status, 'pending');
  assert.equal(soldClone.photos.length, 2);
  assert.equal(await readFile(soldClone.photos[0]!, 'utf8'), 'back-img');
  assert.equal(await readFile(soldClone.photos[1]!, 'utf8'), 'new-tag-img');

  // 3. Replace all template photos with new photos only
  const replacedPhotos = await h.app.createListingFromTemplate(source.id, {
    keepPhotos: [],
    photos: [{ name: 'fresh.jpg', data: Buffer.from('fresh-img'), contentType: 'image/jpeg' }],
  });
  assert.equal(replacedPhotos.error, undefined);
  assert.equal(replacedPhotos.listing?.photos.length, 1);
  assert.equal(await readFile(replacedPhotos.listing!.photos[0]!, 'utf8'), 'fresh-img');

  // 4. Validation errors
  const missing = await h.app.createListingFromTemplate('does-not-exist');
  assert.equal(missing.statusCode, 404);

  const noPhotos = await h.app.createListingFromTemplate(source.id, { keepPhotos: [] });
  assert.equal(noPhotos.statusCode, 400);

  const unknownPhoto = await h.app.createListingFromTemplate(source.id, { keepPhotos: ['nope.jpg'] });
  assert.equal(unknownPhoto.statusCode, 400);

  const badDraft = await h.app.createListingFromTemplate(source.id, { draft: { price: -5 } });
  assert.equal(badDraft.statusCode, 400);
});

test('sign-in gates during publish and update trigger alert notifications; form issues do not', async (t) => {
  const h = await harness(t, {}, [unlisted()]);

  h.browser.onPublish = (_l, on): PublishResult =>
    on === 'ebay'
      ? { status: 'needs_human', detail: 'eBay sign-in required (Sign in or Register)', preFormGate: true }
      : { status: 'needs_human', detail: 'Could not select category in form' };

  await h.command('go');
  await h.app.idle();

  assert.equal(h.notifications.length, 1);
  assert.equal(h.notifications[0]!.severity, 'urgent');
  assert.equal(h.notifications[0]!.platform, 'ebay');
  assert.match(h.notifications[0]!.title, /eBay publish needs sign-in/);

  h.browser.onPublish = () => ({ status: 'published', url: 'https://www.ebay.com/itm/123' });
  await h.command('retry');
  await h.app.idle();

  h.browser.onUpdate = (_l, on) =>
    on === 'ebay'
      ? { status: 'needs_human', detail: 'Please verify your identity / sign in' }
      : { status: 'updated' };
  await h.command('price 42');
  await h.app.idle();
  await h.command('update ebay');
  await h.app.idle();

  assert.equal(h.notifications.length, 2);
  assert.equal(h.notifications[1]!.severity, 'urgent');
  assert.equal(h.notifications[1]!.platform, 'ebay');
  assert.match(h.notifications[1]!.title, /eBay update needs sign-in/);
});
