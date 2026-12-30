import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { optimizeExistingPhotos } from '../scripts/optimize-photos.ts';
import { closedAtMs } from '../src/app.ts';
import { croppedPhotoFilename, ensurePhotoThumbnail, optimizePhoto, removePhotoThumbnail, savePhotoBuffers, savePhotos, thumbnailPath } from '../src/photos.ts';
import { ListingStore } from '../src/store.ts';
import type { Listing } from '../src/types.ts';
import { harness, makeListing, platform, tempDir } from './helpers.ts';

/** Writes a deterministic uncompressed 24-bit or 32-bit BMP (no external fixtures needed). */
function writeBmp(file: string, width: number, height: number, alpha = false): void {
  const bytesPerPixel = alpha ? 4 : 3;
  const rowStride = Math.ceil((width * bytesPerPixel) / 4) * 4;
  const pixelBytes = rowStride * height;
  const headerSize = alpha ? 122 : 54;
  const buf = Buffer.alloc(headerSize + pixelBytes);

  buf.write('BM', 0, 'ascii');
  buf.writeUInt32LE(headerSize + pixelBytes, 2);
  buf.writeUInt32LE(headerSize, 10);
  buf.writeUInt32LE(alpha ? 108 : 40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(alpha ? 32 : 24, 28);
  buf.writeUInt32LE(alpha ? 3 : 0, 30); // BI_BITFIELDS for alpha BMP
  buf.writeUInt32LE(pixelBytes, 34);
  if (alpha) {
    buf.writeUInt32LE(0x00ff0000, 54);
    buf.writeUInt32LE(0x0000ff00, 58);
    buf.writeUInt32LE(0x000000ff, 62);
    buf.writeUInt32LE(0xff000000, 66);
    buf.write('BGRs', 70, 'ascii');
  }

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = headerSize + y * rowStride + x * bytesPerPixel;
      const u = x / width;
      const v = y / height;
      const wave = 0.5 + 0.5 * Math.sin(u * 18 + Math.cos(v * 14) * 2.5) * Math.cos(v * 15 - u * 7);
      buf[offset] = Math.min(255, Math.max(0, Math.round((u * 0.6 + wave * 0.4) * 255)));
      buf[offset + 1] = Math.min(255, Math.max(0, Math.round((v * 0.5 + (1 - wave) * 0.5) * 255)));
      buf[offset + 2] = Math.min(255, Math.max(0, Math.round(((1 - u) * 0.4 + v * 0.3 + wave * 0.3) * 255)));
      if (alpha) buf[offset + 3] = x < width / 2 ? 128 : 255;
    }
  }
  writeFileSync(file, buf);
}

function makeRealImage(dir: string, name: string, width: number, height: number, format: 'jpeg' | 'png', alpha = false): string {
  const bmp = path.join(dir, `${name}.bmp`);
  const out = path.join(dir, `${name}.${format === 'jpeg' ? 'jpg' : 'png'}`);
  writeBmp(bmp, width, height, alpha);
  const args = ['-s', 'format', format];
  if (format === 'jpeg') args.push('-s', 'formatOptions', '100');
  args.push(bmp, '--out', out);
  execFileSync('/usr/bin/sips', args, { stdio: 'ignore' });
  return out;
}

function dimensions(file: string): { width: number; height: number } {
  const out = execFileSync('/usr/bin/sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', file], { encoding: 'utf8' });
  return {
    width: Number(/pixelWidth:\s*(\d+)/.exec(out)![1]),
    height: Number(/pixelHeight:\s*(\d+)/.exec(out)![1]),
  };
}

test('optimizePhoto resizes large JPEGs, never upscales small ones, and is idempotent', async (t) => {
  const dir = tempDir(t);
  const large = makeRealImage(dir, 'large', 2400, 1800, 'jpeg');
  const first = await optimizePhoto(large, { maxDimension: 1600, jpegQuality: 60 });
  assert.equal(first.changed, true);
  assert.equal(first.file, large);
  assert.ok(first.afterBytes < first.beforeBytes);
  assert.deepEqual(dimensions(large), { width: 1600, height: 1200 });

  const second = await optimizePhoto(large, { maxDimension: 1600, jpegQuality: 60 });
  assert.equal(second.changed, false);
  assert.equal(second.afterBytes, second.beforeBytes);

  const small = makeRealImage(dir, 'small', 400, 300, 'jpeg');
  await optimizePhoto(small, { maxDimension: 1600, jpegQuality: 60 });
  assert.deepEqual(dimensions(small), { width: 400, height: 300 });
});

test('optimizePhoto converts opaque PNG to JPEG, keeps alpha PNG as PNG, and skips GIF/disabled/invalid files', async (t) => {
  const dir = tempDir(t);
  const opaquePng = makeRealImage(dir, 'opaque', 800, 600, 'png', false);
  const opaqueRes = await optimizePhoto(opaquePng, { maxDimension: 1600, jpegQuality: 60 });
  assert.equal(opaqueRes.changed, true);
  assert.equal(opaqueRes.file, opaquePng.replace(/\.png$/, '.jpg'));
  assert.equal(existsSync(opaquePng), false);
  assert.equal(existsSync(opaqueRes.file), true);

  const alphaPng = makeRealImage(dir, 'alpha', 1800, 900, 'png', true);
  const alphaRes = await optimizePhoto(alphaPng, { maxDimension: 1600, jpegQuality: 60 });
  assert.equal(alphaRes.changed, true);
  assert.equal(alphaRes.file, alphaPng);
  assert.deepEqual(dimensions(alphaPng), { width: 1600, height: 800 });

  const gif = path.join(dir, 'anim.gif');
  writeFileSync(gif, Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;'));
  assert.equal((await optimizePhoto(gif)).changed, false);

  const disabled = makeRealImage(dir, 'disabled', 2000, 1000, 'jpeg');
  assert.equal((await optimizePhoto(disabled, { maxDimension: 0 })).changed, false);
  assert.deepEqual(dimensions(disabled), { width: 2000, height: 1000 });

  const fake = path.join(dir, 'fake.jpg');
  writeFileSync(fake, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
  assert.equal((await optimizePhoto(fake)).changed, false);
});

test('savePhotoBuffers and savePhotos optimize ingested images', async (t) => {
  const dir = tempDir(t);
  const src = makeRealImage(dir, 'src', 2200, 1650, 'jpeg');
  const data = readFileSync(src);
  const outDir = path.join(dir, 'saved');

  const buffered = await savePhotoBuffers([{ name: 'upload.jpg', data, contentType: 'image/jpeg' }], outDir, () => {}, 0, {
    maxDimension: 1600,
    jpegQuality: 60,
  });
  assert.equal(buffered.failures.length, 0);
  assert.deepEqual(dimensions(buffered.photos[0]!), { width: 1600, height: 1200 });

  const downloaded = await savePhotos(
    [{ name: 'remote.jpg', url: 'https://example.com/remote.jpg' }],
    outDir,
    async () => ({ data, contentType: 'image/jpeg' }),
    () => {},
    1,
    { maxDimension: 1200, jpegQuality: 60 },
  );
  assert.equal(downloaded.failures.length, 0);
  assert.deepEqual(dimensions(downloaded.photos[0]!), { width: 1200, height: 900 });
});

test('optimizeExistingPhotos supports dry-run, updates renamed paths without touching updatedAt, and is idempotent', async (t) => {
  const dataDir = tempDir(t);
  const photoDir = path.join(dataDir, 'photos', 'item-1');
  mkdirSync(photoDir, { recursive: true });
  const largeJpg = makeRealImage(photoDir, '01-large', 2000, 1500, 'jpeg');
  const opaquePng = makeRealImage(photoDir, '02-opaque', 900, 700, 'png', false);
  const origJpgSize = statSync(largeJpg).size;

  const store = new ListingStore(path.join(dataDir, 'listings.json'));
  const fixedTime = '2026-11-01T00:00:00.000Z';
  await store.insert(
    makeListing({
      id: 'item-1',
      photos: [largeJpg, opaquePng],
      createdAt: fixedTime,
      updatedAt: fixedTime,
    }),
  );

  const dry = await optimizeExistingPhotos({ dataDir, maxDimension: 1600, jpegQuality: 60, dryRun: true, log: () => {} });
  assert.equal(dry.scanned, 2);
  assert.equal(dry.optimized, 2);
  assert.equal(dry.renamed, 1);
  assert.equal(statSync(largeJpg).size, origJpgSize);
  assert.equal(existsSync(opaquePng), true);

  const real = await optimizeExistingPhotos({ dataDir, maxDimension: 1600, jpegQuality: 60, log: () => {} });
  assert.equal(real.scanned, 2);
  assert.equal(real.optimized, 2);
  assert.equal(real.renamed, 1);
  assert.ok(real.bytesSaved > 0);
  assert.deepEqual(dimensions(largeJpg), { width: 1600, height: 1200 });
  assert.equal(existsSync(opaquePng), false);

  const reloaded = new ListingStore(path.join(dataDir, 'listings.json'));
  await reloaded.load();
  const updated = reloaded.get('item-1')!;
  assert.equal(updated.updatedAt, fixedTime);
  assert.deepEqual(updated.photos, [largeJpg, opaquePng.replace(/\.png$/, '.jpg')]);

  const again = await optimizeExistingPhotos({ dataDir, maxDimension: 1600, jpegQuality: 60, log: () => {} });
  assert.equal(again.optimized, 0);
  assert.equal(again.renamed, 0);
});

function withFiles(dataDir: string, id: string, count: number): string[] {
  const dir = path.join(dataDir, 'photos', id);
  mkdirSync(dir, { recursive: true });
  return Array.from({ length: count }, (_, i) => {
    const file = path.join(dir, `${String(i + 1).padStart(2, '0')}-photo.jpg`);
    writeFileSync(file, `photo-${id}-${i}`);
    return file;
  });
}

test('pruneClosedPhotos keeps only cover photo for closed listings older than 3 days without touching updatedAt', async (t) => {
  const now = new Date('2026-12-23T12:00:00.000Z');
  const fourDaysAgo = '2026-12-19T11:00:00.000Z';
  const twoDaysAgo = '2026-12-21T13:00:00.000Z';
  const h = await harness(t, { now: () => now, pruneClosedPhotosDays: 3 });

  const soldOldPhotos = withFiles(h.dataDir, 'sold-old', 3);
  const soldRecentPhotos = withFiles(h.dataDir, 'sold-recent', 3);
  const soldOpenDelistPhotos = withFiles(h.dataDir, 'sold-open-delist', 3);
  const delistedOldPhotos = withFiles(h.dataDir, 'delisted-old', 2);
  const delistedFallbackPhotos = withFiles(h.dataDir, 'delisted-fallback', 2);
  const cancelledOldPhotos = withFiles(h.dataDir, 'cancelled-old', 2);
  const listedOldPhotos = withFiles(h.dataDir, 'listed-old', 3);
  const reviewOldPhotos = withFiles(h.dataDir, 'review-old', 2);

  const items: Listing[] = [
    makeListing({ id: 'sold-old', status: 'sold', soldOn: 'ebay', soldAt: fourDaysAgo, updatedAt: twoDaysAgo, photos: soldOldPhotos }),
    makeListing({ id: 'sold-recent', status: 'sold', soldOn: 'ebay', soldAt: twoDaysAgo, updatedAt: twoDaysAgo, photos: soldRecentPhotos }),
    makeListing({
      id: 'sold-open-delist',
      status: 'sold',
      soldOn: 'ebay',
      soldAt: fourDaysAgo,
      updatedAt: fourDaysAgo,
      photos: soldOpenDelistPhotos,
      platforms: {
        ebay: platform('sold'),
        mercari: platform('published', { delist: { status: 'error', attempts: 1, detail: 'failed' } }),
      },
    }),
    makeListing({
      id: 'delisted-old',
      status: 'delisted',
      updatedAt: twoDaysAgo,
      photos: delistedOldPhotos,
      platforms: {
        ebay: platform('delisted', { delistedAt: fourDaysAgo }),
        mercari: platform('delisted', { delistedAt: fourDaysAgo }),
      },
    }),
    makeListing({
      id: 'delisted-fallback',
      status: 'delisted',
      updatedAt: fourDaysAgo,
      photos: delistedFallbackPhotos,
      platforms: { ebay: platform('delisted'), mercari: platform('delisted') },
    }),
    makeListing({ id: 'cancelled-old', status: 'cancelled', updatedAt: fourDaysAgo, photos: cancelledOldPhotos }),
    makeListing({ id: 'listed-old', status: 'listed', createdAt: fourDaysAgo, updatedAt: fourDaysAgo, photos: listedOldPhotos }),
    makeListing({ id: 'review-old', status: 'review', createdAt: fourDaysAgo, updatedAt: fourDaysAgo, photos: reviewOldPhotos }),
  ];
  for (const item of items) await h.store.insert(item);

  assert.equal(closedAtMs(items[2]!), undefined);
  assert.equal(closedAtMs(items[6]!), undefined);

  const res = await h.app.pruneClosedPhotos();
  assert.equal(res.listings, 4);
  assert.equal(res.photosRemoved, 5);
  assert.ok(res.bytesFreed > 0);

  // Pruned listings keep cover only and preserve updatedAt
  assert.deepEqual(h.listing('sold-old').photos, [soldOldPhotos[0]]);
  assert.equal(h.listing('sold-old').updatedAt, twoDaysAgo);
  assert.equal(existsSync(soldOldPhotos[0]!), true);
  assert.equal(existsSync(soldOldPhotos[1]!), false);
  assert.equal(existsSync(soldOldPhotos[2]!), false);

  assert.deepEqual(h.listing('delisted-old').photos, [delistedOldPhotos[0]]);
  assert.equal(h.listing('delisted-old').updatedAt, twoDaysAgo);
  assert.equal(existsSync(delistedOldPhotos[1]!), false);

  assert.deepEqual(h.listing('delisted-fallback').photos, [delistedFallbackPhotos[0]]);
  assert.equal(h.listing('delisted-fallback').updatedAt, fourDaysAgo);

  assert.deepEqual(h.listing('cancelled-old').photos, [cancelledOldPhotos[0]]);
  assert.equal(h.listing('cancelled-old').updatedAt, fourDaysAgo);

  // Non-eligible listings are completely untouched
  assert.deepEqual(h.listing('sold-recent').photos, soldRecentPhotos);
  assert.deepEqual(h.listing('sold-open-delist').photos, soldOpenDelistPhotos);
  assert.deepEqual(h.listing('listed-old').photos, listedOldPhotos);
  assert.deepEqual(h.listing('review-old').photos, reviewOldPhotos);
  assert.equal(existsSync(soldOpenDelistPhotos[2]!), true);
});

test('pruneClosedPhotos respects disabled setting and runs on App.start()', async (t) => {
  const now = new Date('2026-12-23T12:00:00.000Z');
  const old = '2026-12-10T00:00:00.000Z';

  const disabled = await harness(t, { now: () => now, pruneClosedPhotosDays: 0 });
  const keepPhotos = withFiles(disabled.dataDir, 'old-sold', 2);
  await disabled.store.insert(makeListing({ id: 'old-sold', status: 'sold', soldAt: old, updatedAt: old, photos: keepPhotos }));
  assert.deepEqual(await disabled.app.pruneClosedPhotos(), { listings: 0, photosRemoved: 0, bytesFreed: 0 });
  assert.equal(disabled.listing('old-sold').photos.length, 2);

  const active = await harness(t, { now: () => now, pruneClosedPhotosDays: 3, photoPruneIntervalMs: 60_000 });
  const prunedPhotos = withFiles(active.dataDir, 'old-sold', 2);
  await active.store.insert(makeListing({ id: 'old-sold', status: 'sold', soldAt: old, updatedAt: old, photos: prunedPhotos }));
  active.app.start();
  await active.app.idle();
  assert.deepEqual(active.listing('old-sold').photos, [prunedPhotos[0]]);
  assert.equal(existsSync(prunedPhotos[1]!), false);
});

test('ensurePhotoThumbnail generates cached thumbnails, refreshes stale mtime, handles alpha PNG/GIF/small/invalid, dedupes concurrent calls, and cleans up', async (t) => {
  const dir = tempDir(t);
  const largeJpg = makeRealImage(dir, 'large', 1600, 1200, 'jpeg');
  const expectedThumb = thumbnailPath(largeJpg);
  assert.match(expectedThumb, /[\\/]\.thumbs[\\/]large\.jpg$/);

  // Deduplicated concurrent generation
  const [t1, t2, t3] = await Promise.all([
    ensurePhotoThumbnail(largeJpg),
    ensurePhotoThumbnail(largeJpg),
    ensurePhotoThumbnail(largeJpg),
  ]);
  assert.equal(t1, expectedThumb);
  assert.equal(t2, expectedThumb);
  assert.equal(t3, expectedThumb);
  assert.equal(existsSync(expectedThumb), true);
  const thumbDims = dimensions(expectedThumb);
  assert.ok(Math.max(thumbDims.width, thumbDims.height) <= 400);
  assert.ok(statSync(expectedThumb).size < statSync(largeJpg).size);

  // Reuses cached thumbnail on repeat call (mtime unchanged)
  const firstMtime = statSync(expectedThumb).mtimeMs;
  const cached = await ensurePhotoThumbnail(largeJpg);
  assert.equal(cached, expectedThumb);
  assert.equal(statSync(expectedThumb).mtimeMs, firstMtime);

  // Regenerates when cached thumbnail is older than source file
  const past = new Date(statSync(largeJpg).mtimeMs - 5000);
  utimesSync(expectedThumb, past, past);
  const regenerated = await ensurePhotoThumbnail(largeJpg);
  assert.equal(regenerated, expectedThumb);
  assert.ok(statSync(expectedThumb).mtimeMs >= statSync(largeJpg).mtimeMs);

  // Alpha PNG keeps .png extension and resizes
  const alphaPng = makeRealImage(dir, 'alpha', 1200, 800, 'png', true);
  const alphaThumb = await ensurePhotoThumbnail(alphaPng);
  assert.ok(alphaThumb);
  assert.ok(alphaThumb.endsWith('.png'));
  const alphaDims = dimensions(alphaThumb);
  assert.ok(Math.max(alphaDims.width, alphaDims.height) <= 400);

  // GIF, disabled option, already-small image, and invalid stub JPEG return null
  const gif = path.join(dir, 'anim.gif');
  writeFileSync(gif, Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;'));
  assert.equal(await ensurePhotoThumbnail(gif), null);
  assert.equal(await ensurePhotoThumbnail(largeJpg, { maxDimension: 0 }), null);

  const tinyJpg = makeRealImage(dir, 'tiny', 120, 90, 'jpeg');
  assert.ok(statSync(tinyJpg).size <= 32 * 1024);
  assert.equal(await ensurePhotoThumbnail(tinyJpg), null);

  const invalidJpg = path.join(dir, 'invalid.jpg');
  writeFileSync(invalidJpg, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]));
  assert.equal(await ensurePhotoThumbnail(invalidJpg), null);

  // removePhotoThumbnail removes cached file
  await removePhotoThumbnail(largeJpg);
  assert.equal(existsSync(expectedThumb), false);
});

test('pruneClosedPhotos deletes cached thumbnails for pruned non-cover photos while keeping cover thumbnail', async (t) => {
  const now = new Date('2026-12-23T12:00:00.000Z');
  const fourDaysAgo = '2026-12-19T11:00:00.000Z';
  const h = await harness(t, { now: () => now, pruneClosedPhotosDays: 3 });

  const photoDir = path.join(h.dataDir, 'photos', 'sold-thumbs');
  mkdirSync(photoDir, { recursive: true });
  const cover = makeRealImage(photoDir, '01-cover', 1200, 900, 'jpeg');
  const extra = makeRealImage(photoDir, '02-extra', 1200, 900, 'jpeg');
  const coverThumb = await ensurePhotoThumbnail(cover);
  const extraThumb = await ensurePhotoThumbnail(extra);
  assert.ok(coverThumb && existsSync(coverThumb));
  assert.ok(extraThumb && existsSync(extraThumb));

  await h.store.insert(
    makeListing({
      id: 'sold-thumbs',
      status: 'sold',
      soldOn: 'ebay',
      soldAt: fourDaysAgo,
      updatedAt: fourDaysAgo,
      photos: [cover, extra],
    }),
  );

  const res = await h.app.pruneClosedPhotos();
  assert.equal(res.listings, 1);
  assert.equal(res.photosRemoved, 1);
  assert.equal(existsSync(cover), true);
  assert.equal(existsSync(coverThumb), true);
  assert.equal(existsSync(extra), false);
  assert.equal(existsSync(extraThumb), false);
});

test('croppedPhotoFilename preserves numeric prefix, replaces prior crop token, and updates extension', () => {
  assert.equal(croppedPhotoFilename('01-my-shirt.jpg', 'image/jpeg', 'a1b2c3'), '01-my-shirt-crop-a1b2c3.jpg');
  assert.equal(croppedPhotoFilename('01-my-shirt-crop-a1b2c3.jpg', 'image/png', 'd4e5f6'), '01-my-shirt-crop-d4e5f6.png');
  assert.equal(croppedPhotoFilename('../02-Hat (Large).WEBP', 'image/jpeg', '123456'), '02-hat-large-crop-123456.jpg');
  assert.equal(croppedPhotoFilename('plain.png', 'image/jpeg', 'abcdef'), 'plain-crop-abcdef.jpg');
});
