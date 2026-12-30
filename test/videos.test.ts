import assert from 'node:assert/strict';
import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { liveAtMs } from '../src/app.ts';
import { OpencodeBrowser } from '../src/browser.ts';
import { loadConfig } from '../src/config.ts';
import { publishPrompt } from '../src/prompts.ts';
import { JobQueue } from '../src/queue.ts';
import type { Listing, Platform } from '../src/types.ts';
import { nextVideoIndex, saveVideoBuffers, videoFilename } from '../src/videos.ts';
import { ActivityLog } from '../src/web/activity.ts';
import { WebServer } from '../src/web/server.ts';
import { detectVideoType } from '../src/web/uploads.ts';
import { harness, makeListing, platform } from './helpers.ts';

function fakeMp4(payload = 'mp4-video-data-payload-0123456789'): Buffer {
  // Minimal ISO BMFF ftyp box with brand 'isom'
  const header = Buffer.from([
    0x00, 0x00, 0x00, 0x18, // box size 24
    0x66, 0x74, 0x79, 0x70, // 'ftyp'
    0x69, 0x73, 0x6f, 0x6d, // 'isom'
    0x00, 0x00, 0x02, 0x00, // minor version
    0x69, 0x73, 0x6f, 0x6d, // compatible 'isom'
    0x6d, 0x70, 0x34, 0x31, // compatible 'mp41'
  ]);
  return Buffer.concat([header, Buffer.from(payload)]);
}

function fakeMov(): Buffer {
  return Buffer.from([
    0x00, 0x00, 0x00, 0x14,
    0x66, 0x74, 0x79, 0x70, // 'ftyp'
    0x71, 0x74, 0x20, 0x20, // 'qt  '
    0x00, 0x00, 0x00, 0x00,
    0x71, 0x74, 0x20, 0x20,
  ]);
}

function fakeWebm(): Buffer {
  return Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84]), Buffer.from('webm')]);
}

function fakeJpeg(): Buffer {
  return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00]);
}

function fakeHeic(): Buffer {
  return Buffer.from([
    0x00, 0x00, 0x00, 0x18,
    0x66, 0x74, 0x79, 0x70, // 'ftyp'
    0x68, 0x65, 0x69, 0x63, // 'heic'
    0x00, 0x00, 0x00, 0x00,
    0x6d, 0x69, 0x66, 0x31,
  ]);
}

function withVideoFiles(dataDir: string, id: string, count: number, mtime?: Date): string[] {
  const dir = path.join(dataDir, 'photos', id, 'videos');
  mkdirSync(dir, { recursive: true });
  return Array.from({ length: count }, (_, idx) => {
    const file = path.join(dir, `${String(idx + 1).padStart(2, '0')}-clip.mp4`);
    writeFileSync(file, fakeMp4(`video-${idx + 1}-${'x'.repeat(256)}`));
    if (mtime) utimesSync(file, mtime, mtime);
    return file;
  });
}

test('detectVideoType identifies MP4, MOV, WebM, and 3GP and rejects images or arbitrary files', () => {
  assert.equal(detectVideoType(fakeMp4()), 'video/mp4');
  assert.equal(detectVideoType(fakeMov()), 'video/quicktime');
  assert.equal(detectVideoType(fakeWebm()), 'video/webm');
  assert.equal(
    detectVideoType(Buffer.from([0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x33, 0x67, 0x70, 0x34, 0, 0, 0, 0])),
    'video/3gpp',
  );
  assert.equal(detectVideoType(fakeHeic()), null);
  assert.equal(detectVideoType(fakeJpeg()), null);
  assert.equal(detectVideoType(Buffer.from('<html><script>alert(1)</script></html>')), null);
  assert.equal(detectVideoType(Buffer.from('short')), null);
});

test('videoFilename, nextVideoIndex, and saveVideoBuffers produce safe numbered video paths', async () => {
  assert.equal(videoFilename(0, '../My Clip (1).MOV', 'video/quicktime'), '01-my-clip-1.mov');
  assert.equal(videoFilename(2, 'demo.webm', 'video/webm'), '03-demo.webm');
  assert.equal(nextVideoIndex(['/tmp/01-a.mp4', '/tmp/04-b.mov']), 4);

  const dir = await mkdtemp(path.join(tmpdir(), 'crosslister-videos-'));
  const saved = await saveVideoBuffers(
    [{ name: 'Walkaround.MP4', data: fakeMp4(), contentType: 'video/mp4' }],
    dir,
    () => {},
  );
  assert.equal(saved.failures.length, 0);
  assert.equal(saved.videos.length, 1);
  assert.equal(path.basename(saved.videos[0]!), '01-walkaround.mp4');
  assert.equal(existsSync(saved.videos[0]!), true);
});

test('loadConfig defaults pruneLiveVideosDays to 3 and parses PRUNE_LIVE_VIDEOS_DAYS', () => {
  assert.equal(loadConfig({}).pruneLiveVideosDays, 3);
  assert.equal(loadConfig({ PRUNE_LIVE_VIDEOS_DAYS: '7' }).pruneLiveVideosDays, 7);
  assert.equal(loadConfig({ PRUNE_LIVE_VIDEOS_DAYS: '0' }).pruneLiveVideosDays, 0);
});

test('pruneLiveVideos removes local videos 3 days after going live without touching updatedAt or newer clips', async (t) => {
  const now = new Date('2026-12-23T12:00:00.000Z');
  const fourDaysAgo = new Date('2026-12-19T11:00:00.000Z');
  const twoDaysAgo = new Date('2026-12-21T13:00:00.000Z');
  const h = await harness(t, { now: () => now, pruneLiveVideosDays: 3 });

  const liveOldVideos = withVideoFiles(h.dataDir, 'live-old', 2, fourDaysAgo);
  const liveRecentVideos = withVideoFiles(h.dataDir, 'live-recent', 1, fourDaysAgo);
  const liveMultiRecentVideos = withVideoFiles(h.dataDir, 'live-multi-recent', 1, fourDaysAgo);
  const draftOldVideos = withVideoFiles(h.dataDir, 'draft-old', 1, fourDaysAgo);
  const liveAddedLateVideos = withVideoFiles(h.dataDir, 'live-added-late', 2, fourDaysAgo);
  // Make the second video newer than the 3-day cutoff (uploaded 2 days ago after listing went live)
  utimesSync(liveAddedLateVideos[1]!, twoDaysAgo, twoDaysAgo);
  const cancelledOldVideos = withVideoFiles(h.dataDir, 'cancelled-old', 1, fourDaysAgo);

  const items: Listing[] = [
    makeListing({
      id: 'live-old',
      status: 'listed',
      updatedAt: twoDaysAgo.toISOString(),
      videos: liveOldVideos,
      platforms: {
        ebay: platform('published', { publishedAt: fourDaysAgo.toISOString() }),
        mercari: platform('published', { publishedAt: fourDaysAgo.toISOString() }),
      },
    }),
    makeListing({
      id: 'live-recent',
      status: 'listed',
      updatedAt: twoDaysAgo.toISOString(),
      videos: liveRecentVideos,
      platforms: {
        ebay: platform('published', { publishedAt: twoDaysAgo.toISOString() }),
      },
    }),
    makeListing({
      id: 'live-multi-recent',
      status: 'listed',
      updatedAt: twoDaysAgo.toISOString(),
      videos: liveMultiRecentVideos,
      platforms: {
        ebay: platform('published', { publishedAt: fourDaysAgo.toISOString() }),
        etsy: platform('published', { publishedAt: twoDaysAgo.toISOString() }),
      },
    }),
    makeListing({
      id: 'draft-old',
      status: 'listed',
      createdAt: fourDaysAgo.toISOString(),
      updatedAt: fourDaysAgo.toISOString(),
      videos: draftOldVideos,
      platforms: {
        ebay: platform('draft', { updatedAt: fourDaysAgo.toISOString() }),
      },
    }),
    makeListing({
      id: 'live-added-late',
      status: 'listed',
      updatedAt: twoDaysAgo.toISOString(),
      videos: liveAddedLateVideos,
      platforms: {
        ebay: platform('published', { publishedAt: fourDaysAgo.toISOString() }),
      },
    }),
    makeListing({
      id: 'cancelled-old',
      status: 'cancelled',
      updatedAt: fourDaysAgo.toISOString(),
      videos: cancelledOldVideos,
    }),
  ];
  for (const item of items) await h.store.insert(item);

  assert.equal(liveAtMs(items[3]!), undefined);
  assert.equal(liveAtMs(items[2]!), twoDaysAgo.getTime());

  const res = await h.app.pruneLiveVideos();
  assert.equal(res.listings, 3);
  assert.equal(res.videosRemoved, 4);
  assert.ok(res.bytesFreed > 0);

  // Live > 3 days: all videos removed, updatedAt preserved
  assert.equal(h.listing('live-old').videos, undefined);
  assert.equal(h.listing('live-old').updatedAt, twoDaysAgo.toISOString());
  assert.equal(existsSync(liveOldVideos[0]!), false);
  assert.equal(existsSync(liveOldVideos[1]!), false);

  // Live < 3 days or latest site live < 3 days or draft-only: untouched
  assert.deepEqual(h.listing('live-recent').videos, liveRecentVideos);
  assert.equal(existsSync(liveRecentVideos[0]!), true);
  assert.deepEqual(h.listing('live-multi-recent').videos, liveMultiRecentVideos);
  assert.equal(existsSync(liveMultiRecentVideos[0]!), true);
  assert.deepEqual(h.listing('draft-old').videos, draftOldVideos);
  assert.equal(existsSync(draftOldVideos[0]!), true);

  // Live > 3 days with a newer video added later: old video pruned, newer video kept
  assert.deepEqual(h.listing('live-added-late').videos, [liveAddedLateVideos[1]]);
  assert.equal(existsSync(liveAddedLateVideos[0]!), false);
  assert.equal(existsSync(liveAddedLateVideos[1]!), true);

  // Closed > 3 days: pruned
  assert.equal(h.listing('cancelled-old').videos, undefined);
  assert.equal(existsSync(cancelledOldVideos[0]!), false);
});

test('pruneLiveVideos respects disabled setting and runs on App.start()', async (t) => {
  const now = new Date('2026-12-23T12:00:00.000Z');
  const old = new Date('2026-12-10T00:00:00.000Z');

  const disabled = await harness(t, { now: () => now, pruneLiveVideosDays: 0 });
  const keepVideos = withVideoFiles(disabled.dataDir, 'live-old', 1, old);
  await disabled.store.insert(
    makeListing({
      id: 'live-old',
      status: 'listed',
      videos: keepVideos,
      platforms: { ebay: platform('published', { publishedAt: old.toISOString() }) },
    }),
  );
  assert.deepEqual(await disabled.app.pruneLiveVideos(), { listings: 0, videosRemoved: 0, bytesFreed: 0 });
  assert.equal(existsSync(keepVideos[0]!), true);

  const active = await harness(t, { now: () => now, pruneClosedPhotosDays: 0, pruneLiveVideosDays: 3, photoPruneIntervalMs: 60_000 });
  const oldVideos = withVideoFiles(active.dataDir, 'live-start', 1, old);
  await active.store.insert(
    makeListing({
      id: 'live-start',
      status: 'listed',
      videos: oldVideos,
      platforms: { ebay: platform('published', { publishedAt: old.toISOString() }) },
    }),
  );
  active.app.start();
  await active.app.idle();
  active.app.stop();
  assert.equal(active.listing('live-start').videos, undefined);
  assert.equal(existsSync(oldVideos[0]!), false);
});

test('Web API uploads, streams with HTTP Range, and deletes listing videos, and ships camera video UI', async (t) => {
  const h = await harness(t, { pruneLiveVideosDays: 3 });
  const activity = new ActivityLog({ file: path.join(h.dataDir, 'activity.json') });
  const server = new WebServer({
    host: '127.0.0.1',
    port: 0,
    dataDir: h.dataDir,
    gmailEnabled: false,
    app: h.app,
    store: h.store,
    queue: new JobQueue(),
    activity,
    heartbeatMs: 0,
  });
  await server.start();
  t.after(() => server.stop());
  const baseUrl = `http://127.0.0.1:${server.port}`;

  // 1. State exposes video config and platform maxVideos
  const stateRes = await fetch(`${baseUrl}/api/state`);
  assert.equal(stateRes.status, 200);
  const stateBody = (await stateRes.json()) as {
    config: { pruneLiveVideosDays: number; maxVideosPerListing: number; allPlatforms: { id: Platform; maxVideos: number }[] };
  };
  assert.equal(stateBody.config.pruneLiveVideosDays, 3);
  assert.equal(stateBody.config.maxVideosPerListing, 5);
  assert.equal(stateBody.config.allPlatforms.find((p) => p.id === 'ebay')?.maxVideos, 1);
  assert.equal(stateBody.config.allPlatforms.find((p) => p.id === 'mercari')?.maxVideos, 0);
  assert.equal(stateBody.config.allPlatforms.find((p) => p.id === 'etsy')?.maxVideos, 1);

  // 2. Create listing with both a photo and a video
  const mp4Bytes = fakeMp4('range-test-video-bytes-0123456789');
  const createForm = new FormData();
  createForm.append('photos', new Blob([new Uint8Array(fakeJpeg())], { type: 'image/jpeg' }), 'front.jpg');
  createForm.append('videos', new Blob([new Uint8Array(mp4Bytes)], { type: 'video/mp4' }), 'spin.mp4');
  const createRes = await fetch(`${baseUrl}/api/listings`, { method: 'POST', body: createForm });
  assert.equal(createRes.status, 201);
  const created = (await createRes.json()) as {
    listing: { id: string; photos: { filename: string }[]; videos: { index: number; filename: string; url: string; contentType: string }[] };
  };
  await h.app.idle();
  assert.equal(created.listing.photos.length, 1);
  assert.equal(created.listing.videos.length, 1);
  const video = created.listing.videos[0]!;
  assert.equal(video.filename, '01-spin.mp4');
  assert.equal(video.contentType, 'video/mp4');

  // 3. HEAD & Range GET (206 Partial Content) & invalid Range (416)
  const headRes = await fetch(`${baseUrl}${video.url}`, { method: 'HEAD' });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get('accept-ranges'), 'bytes');
  assert.equal(headRes.headers.get('content-type'), 'video/mp4');
  assert.equal(Number(headRes.headers.get('content-length')), mp4Bytes.length);

  const rangeRes = await fetch(`${baseUrl}${video.url}`, { headers: { Range: 'bytes=0-11' } });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get('content-range'), `bytes 0-11/${mp4Bytes.length}`);
  assert.equal(Number(rangeRes.headers.get('content-length')), 12);
  const rangeChunk = Buffer.from(await rangeRes.arrayBuffer());
  assert.deepEqual(rangeChunk, mp4Bytes.subarray(0, 12));

  const badRangeRes = await fetch(`${baseUrl}${video.url}`, { headers: { Range: 'bytes=999999-1000000' } });
  assert.equal(badRangeRes.status, 416);

  // 4. Add another video via POST /api/listings/:id/videos
  const addForm = new FormData();
  addForm.append('videos', new Blob([new Uint8Array(fakeWebm())], { type: 'video/webm' }), 'detail.webm');
  const addRes = await fetch(`${baseUrl}/api/listings/${created.listing.id}/videos`, { method: 'POST', body: addForm });
  assert.equal(addRes.status, 200);
  const added = (await addRes.json()) as { listing: { videos: { filename: string; contentType: string }[] } };
  assert.equal(added.listing.videos.length, 2);
  assert.equal(added.listing.videos[1]!.filename, '02-detail.webm');
  assert.equal(added.listing.videos[1]!.contentType, 'video/webm');

  // 5. Reject non-video on /videos endpoint
  const badForm = new FormData();
  badForm.append('videos', new Blob([new Uint8Array(fakeJpeg())], { type: 'image/jpeg' }), 'not-a-video.jpg');
  const badRes = await fetch(`${baseUrl}/api/listings/${created.listing.id}/videos`, { method: 'POST', body: badForm });
  assert.equal(badRes.status, 400);

  // 6. Delete a video
  const delRes = await fetch(`${baseUrl}/api/listings/${created.listing.id}/videos/${encodeURIComponent(video.filename)}`, {
    method: 'DELETE',
  });
  assert.equal(delRes.status, 200);
  const afterDel = (await delRes.json()) as { listing: { videos: { filename: string }[] } };
  assert.deepEqual(
    afterDel.listing.videos.map((v) => v.filename),
    ['02-detail.webm'],
  );
  const missingRes = await fetch(`${baseUrl}${video.url}`);
  assert.equal(missingRes.status, 404);

  // 7. Web UI ships video recording and playback controls
  const appJs = await (await fetch(`${baseUrl}/app.js`)).text();
  assert.match(appJs, /MediaRecorder/);
  assert.match(appJs, /Record Video/);
  assert.match(appJs, /renderVideosCard/);
});

test('OpencodeBrowser.publish stages videos for eBay and omits them for Mercari', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'crosslister-browser-vid-'));
  const photo = path.join(dir, '01-front.jpg');
  const video = path.join(dir, '01-clip.mp4');
  writeFileSync(photo, fakeJpeg());
  writeFileSync(video, fakeMp4());

  const listing = makeListing({
    id: 'vid-pub',
    photos: [photo],
    videos: [video],
    status: 'review',
  });

  const seenPrompts: Record<string, string> = {};
  const runner = {
    async run(options: { prompt: string }) {
      const site = options.prompt.includes('Create one eBay listing') ? 'ebay' : 'mercari';
      seenPrompts[site] = options.prompt;
      return {
        text: JSON.stringify({
          status: 'draft',
          url: site === 'ebay' ? 'https://www.ebay.com/itm/123456789012' : 'https://www.mercari.com/us/item/m12345678901/',
          platformItemId: site === 'ebay' ? '123456789012' : 'm12345678901',
          notes: 'ok',
          error: null,
        }),
        tools: ['browse_open', 'browse_upload'],
        completedTools: ['browse_open', 'browse_upload'],
        mutated: true,
      };
    },
    stop() {},
  };

  const browser = new OpencodeBrowser(runner, { timeoutMs: 30_000, minSiteGapMs: 0 });
  await browser.publish(listing, 'ebay', 'draft');
  await browser.publish(listing, 'mercari', 'draft');

  assert.match(seenPrompts.ebay!, /Optional video\(s\) to upload/);
  assert.match(seenPrompts.ebay!, /01-clip\.mp4/);
  assert.doesNotMatch(seenPrompts.mercari!, /Optional video\(s\) to upload/);
  assert.doesNotMatch(seenPrompts.mercari!, /01-clip\.mp4/);

  const promptWithVideo = publishPrompt(listing, 'ebay', 'draft', ['/tmp/01-front.jpg'], undefined, ['/tmp/01-clip.mp4']);
  assert.match(promptWithVideo, /Optional video\(s\) to upload/);
});
