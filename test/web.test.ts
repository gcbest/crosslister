import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { App } from '../src/app.ts';
import type { AppOptions } from '../src/app.ts';
import { JobQueue } from '../src/queue.ts';
import { ListingStore } from '../src/store.ts';
import type { Listing } from '../src/types.ts';
import { ActivityLog } from '../src/web/activity.ts';
import { AuthManager } from '../src/web/auth.ts';
import { filterListingsByQuery, matchesListingSearch, tokenizeSearchQuery } from '../src/web/search.ts';
import { discoverUrls, WebServer } from '../src/web/server.ts';
import type { WebListing } from '../src/web/server.ts';
import { detectImageType } from '../src/web/uploads.ts';
import type { MultipartLimits } from '../src/web/uploads.ts';
import {
  DRAFT,
  EBAY_LINK,
  FakeBrowser,
  FakeDrafts,
  FakeImages,
  makeListing,
  SOLD_COMP,
  tempDir,
} from './helpers.ts';

// Minimal valid image headers for upload tests
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const WEBP_BYTES = Buffer.from('RIFF\x12\x00\x00\x00WEBPVP8 ', 'latin1');

interface WebHarnessOptions {
  password?: string;
  listings?: Listing[];
  appOptions?: Partial<AppOptions>;
  auth?: AuthManager;
  uploadLimits?: MultipartLimits;
  publicDir?: string;
  iconFile?: string;
}

async function webHarness(t: TestContext, options: WebHarnessOptions = {}) {
  const dataDir = tempDir(t);
  const store = new ListingStore(path.join(dataDir, 'listings.json'));
  for (const listing of options.listings ?? []) await store.insert(listing);
  const queue = new JobQueue();
  const drafts = new FakeDrafts();
  const browser = new FakeBrowser();
  const images = new FakeImages();
  const activity = new ActivityLog({ file: path.join(dataDir, 'activity.json') });

  const app = new App(
    {
      publishMode: 'draft',
      saleCheckIntervalMinutes: 0,
      dryRun: false,
      dataDir,
      ...options.appOptions,
    },
    {
      post: async (text, listingId) => {
        activity.record({ role: 'bot', text, ...(listingId ? { listingId } : {}) });
      },
      store,
      queue,
      drafts,
      browser,
      log: () => {},
      images: (url) => images.download(url),
      onUserMessage: (event) => void activity.record({ role: 'user', ...event }),
    },
  );

  const server = new WebServer({
    host: '127.0.0.1',
    port: 0,
    password: options.password,
    dataDir,
    publicDir: options.publicDir,
    iconFile: options.iconFile,
    gmailEnabled: false,
    app,
    store,
    queue,
    activity,
    auth: options.auth,
    uploadLimits: options.uploadLimits,
    heartbeatMs: 0,
  });
  await server.start();
  t.after(async () => {
    app.stop();
    await server.stop();
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;
  return { server, baseUrl, app, store, queue, drafts, browser, images, activity, dataDir };
}

function extractCookie(res: Response): string {
  const setCookie = res.headers.get('set-cookie') ?? '';
  return setCookie.split(';')[0] ?? '';
}

test('serves mobile PWA shell, manifest, icon, and security headers', async (t) => {
  const h = await webHarness(t);

  const home = await fetch(`${h.baseUrl}/`);
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-type') ?? '', /text\/html/);
  assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(home.headers.get('x-frame-options'), 'DENY');
  const html = await home.text();
  assert.match(html, /name="viewport"/);
  assert.match(html, /apple-mobile-web-app-capable/);
  assert.match(html, /rel="manifest" href="\/manifest\.webmanifest"/);

  const manifest = await fetch(`${h.baseUrl}/manifest.webmanifest`);
  assert.equal(manifest.status, 200);
  const manifestJson = (await manifest.json()) as { display?: string; name?: string };
  assert.equal(manifestJson.display, 'standalone');
  assert.equal(manifestJson.name, 'Crosslister');

  const icon = await fetch(`${h.baseUrl}/icon.svg`);
  assert.equal(icon.status, 200);
  assert.match(icon.headers.get('content-type') ?? '', /image\/svg\+xml/);
});

test('authentication protects all API, SSE, and photo routes, signs HttpOnly cookies, and throttles failures', async (t) => {
  let clock = 1_700_000_000_000;
  const auth = new AuthManager({
    password: 'my-strong-password',
    maxFailedAttempts: 3,
    lockWindowMs: 60_000,
    sessionTtlMs: 3600_000,
    now: () => clock,
  });

  const h = await webHarness(t, { auth });
  const photoDir = path.join(h.dataDir, 'photos', 'item-1');
  mkdirSync(photoDir, { recursive: true });
  const photoPath = path.join(photoDir, '01-front.jpg');
  writeFileSync(photoPath, JPEG_BYTES);
  await h.store.insert(makeListing({ id: 'item-1', photos: [photoPath] }));

  // Unauthenticated checks
  const status0 = (await (await fetch(`${h.baseUrl}/api/auth/status`)).json()) as { authRequired: boolean; authenticated: boolean };
  assert.deepEqual(status0, { authRequired: true, authenticated: false });

  for (const [method, url] of [
    ['GET', '/api/state'],
    ['GET', '/api/listings'],
    ['GET', '/api/events'],
    ['POST', '/api/sales/check'],
    ['POST', '/api/sync'],
    ['GET', '/api/listings/item-1/photos/01-front.jpg'],
  ] as const) {
    const res = await fetch(`${h.baseUrl}${url}`, { method });
    assert.equal(res.status, 401, `${method} ${url} must require auth`);
  }

  // Wrong password triggers throttling after 3 failures (scoped by CF-Connecting-IP when behind loopback cloudflared)
  for (let i = 0; i < 3; i += 1) {
    const bad = await fetch(`${h.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.10' },
      body: JSON.stringify({ password: 'wrong' }),
    });
    assert.equal(bad.status, 401);
  }
  const throttled = await fetch(`${h.baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.10' },
    body: JSON.stringify({ password: 'my-strong-password' }),
  });
  assert.equal(throttled.status, 429);
  assert.ok(Number(throttled.headers.get('retry-after')) > 0);

  // Another IP is not blocked; proxy HTTPS header adds Secure cookie attribute
  const loginHttps = await fetch(`${h.baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'cf-connecting-ip': '203.0.113.20',
      'x-forwarded-proto': 'https',
    },
    body: JSON.stringify({ password: 'my-strong-password' }),
  });
  assert.equal(loginHttps.status, 200);
  const rawSetCookie = loginHttps.headers.get('set-cookie') ?? '';
  assert.match(rawSetCookie, /HttpOnly/);
  assert.match(rawSetCookie, /SameSite=Lax/);
  assert.match(rawSetCookie, /; Secure/);

  const cookie = extractCookie(loginHttps);

  // Plain LAN HTTP login omits Secure so Safari/Chrome on LAN stores it
  clock += 61_000; // throttle window expired for 203.0.113.10
  const loginLan = await fetch(`${h.baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.10' },
    body: JSON.stringify({ password: 'my-strong-password' }),
  });
  assert.equal(loginLan.status, 200);
  assert.doesNotMatch(loginLan.headers.get('set-cookie') ?? '', /; Secure/);

  // Authenticated requests succeed
  const stateRes = await fetch(`${h.baseUrl}/api/state`, { headers: { cookie } });
  assert.equal(stateRes.status, 200);

  const photoRes = await fetch(`${h.baseUrl}/api/listings/item-1/photos/01-front.jpg`, { headers: { cookie } });
  assert.equal(photoRes.status, 200);
  assert.deepEqual(Buffer.from(await photoRes.arrayBuffer()), JPEG_BYTES);

  // Tampered cookie is rejected
  const tampered = `${cookie.slice(0, -4)}XXXX`;
  const badCookieRes = await fetch(`${h.baseUrl}/api/state`, { headers: { cookie: tampered } });
  assert.equal(badCookieRes.status, 401);

  // Cross-origin mutating request is rejected
  const csrfRes = await fetch(`${h.baseUrl}/api/sales/check`, {
    method: 'POST',
    headers: { cookie, origin: 'https://evil.example' },
  });
  assert.equal(csrfRes.status, 403);

  const syncCsrfRes = await fetch(`${h.baseUrl}/api/sync`, {
    method: 'POST',
    headers: { cookie, origin: 'https://evil.example' },
  });
  assert.equal(syncCsrfRes.status, 403);

  // Expired cookie is rejected
  clock += 4000_000;
  const expiredRes = await fetch(`${h.baseUrl}/api/state`, { headers: { cookie } });
  assert.equal(expiredRes.status, 401);

  // Logout clears cookie
  const logoutRes = await fetch(`${h.baseUrl}/api/auth/logout`, { method: 'POST', headers: { cookie } });
  assert.equal(logoutRes.status, 200);
  assert.match(logoutRes.headers.get('set-cookie') ?? '', /Max-Age=0/);
});

test('image upload validation accepts genuine images and rejects spoofed, SVG, or oversized files', async (t) => {
  assert.equal(detectImageType(JPEG_BYTES), 'image/jpeg');
  assert.equal(detectImageType(PNG_BYTES), 'image/png');
  assert.equal(detectImageType(WEBP_BYTES), 'image/webp');
  assert.equal(detectImageType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null);
  assert.equal(detectImageType(Buffer.from('<html><body>not an image</body></html>')), null);

  const h = await webHarness(t, { uploadLimits: { maxPhotoBytes: 1024, maxTotalBytes: 2048 } });

  // Spoofed HTML claiming image/jpeg is rejected
  const badForm = new FormData();
  badForm.append('photos', new Blob(['<html>evil</html>'], { type: 'image/jpeg' }), 'fake.jpg');
  const badRes = await fetch(`${h.baseUrl}/api/listings`, { method: 'POST', body: badForm });
  assert.equal(badRes.status, 400);

  // SVG is rejected
  const svgForm = new FormData();
  svgForm.append('photos', new Blob(['<svg></svg>'], { type: 'image/svg+xml' }), 'pic.svg');
  const svgRes = await fetch(`${h.baseUrl}/api/listings`, { method: 'POST', body: svgForm });
  assert.equal(svgRes.status, 400);

  // Oversized image is rejected with 413
  const bigForm = new FormData();
  const oversized = Buffer.concat([JPEG_BYTES, Buffer.alloc(1500)]);
  bigForm.append('photos', new Blob([oversized], { type: 'image/jpeg' }), 'huge.jpg');
  const bigRes = await fetch(`${h.baseUrl}/api/listings`, { method: 'POST', body: bigForm });
  assert.equal(bigRes.status, 413);
});

test('photo upload creates a draft, serves photos safely, and blocks traversal or unlisted files', async (t) => {
  const h = await webHarness(t);

  const form = new FormData();
  form.append('note', '$45, Patagonia Medium');
  form.append('photos', new Blob([JPEG_BYTES], { type: 'image/jpeg' }), 'Front Pic.jpg');
  form.append('photos', new Blob([PNG_BYTES], { type: 'image/png' }), 'Tag.png');

  const createRes = await fetch(`${h.baseUrl}/api/listings`, { method: 'POST', body: form });
  assert.equal(createRes.status, 201);
  const created = (await createRes.json()) as { listing: WebListing };
  assert.equal(created.listing.status, 'drafting');
  assert.equal(created.listing.photos.length, 2);
  assert.equal(created.listing.photos[0]!.filename, '01-front-pic.jpg');
  assert.equal(created.listing.photos[1]!.filename, '02-tag.png');
  // Raw filesystem paths are never exposed in the API response
  assert.doesNotMatch(JSON.stringify(created.listing), new RegExp(h.dataDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  await h.app.idle();
  assert.equal(h.drafts.created.length, 1);
  assert.equal(h.drafts.created[0]!.note, '$45, Patagonia Medium');

  const detailRes = await fetch(`${h.baseUrl}/api/listings/${created.listing.id}`);
  assert.equal(detailRes.status, 200);
  const detail = (await detailRes.json()) as { listing: WebListing };
  assert.equal(detail.listing.status, 'review');
  assert.equal(detail.listing.draft?.title, DRAFT.title);

  // Valid photo serves with exact bytes and safe MIME type
  const photoRes = await fetch(`${h.baseUrl}${detail.listing.photos[1]!.url}`);
  assert.equal(photoRes.status, 200);
  assert.equal(photoRes.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await photoRes.arrayBuffer()), PNG_BYTES);

  // Extra unlisted file in the same directory or parent directory cannot be read
  writeFileSync(path.join(h.dataDir, 'photos', created.listing.id, 'secret.txt'), 'nope');
  const unlisted = await fetch(`${h.baseUrl}/api/listings/${created.listing.id}/photos/secret.txt`);
  assert.equal(unlisted.status, 404);

  const traversal = await fetch(`${h.baseUrl}/api/listings/${created.listing.id}/photos/..%2F..%2Flistings.json`);
  assert.equal(traversal.status, 400);
});

test('structured draft editing, photo management, commands, AI edits, link import, and Check Sales work through App', async (t) => {
  const h = await webHarness(t);

  // 1. Create listing from photos
  const form = new FormData();
  form.append('photos', new Blob([JPEG_BYTES], { type: 'image/jpeg' }), 'a.jpg');
  form.append('photos', new Blob([PNG_BYTES], { type: 'image/png' }), 'b.png');
  const created = ((await (await fetch(`${h.baseUrl}/api/listings`, { method: 'POST', body: form })).json()) as { listing: WebListing }).listing;
  await h.app.idle();

  // 2. Structured draft editor (including per-site prices)
  const editRes = await fetch(`${h.baseUrl}/api/listings/${created.id}/draft`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      title: 'Patagonia Fleece Updated',
      price: 50,
      platformPrices: { ebay: 55, mercari: 50 },
      condition: 'Like New',
      shippingTier: 'heavy',
      flaws: '',
    }),
  });
  assert.equal(editRes.status, 200);
  const edited = ((await editRes.json()) as { listing: WebListing }).listing;
  assert.equal(edited.draft?.title, 'Patagonia Fleece Updated');
  assert.equal(edited.draft?.price, 50);
  assert.deepEqual(edited.draft?.platformPrices, { ebay: 55 }); // mercari equal to base price is pruned
  assert.equal(edited.draft?.condition, 'Like New');
  assert.equal(edited.draft?.shippingTier, 'heavy');
  assert.equal(edited.draft?.flaws, undefined);

  // Invalid draft patch returns 400
  const badPatch = await fetch(`${h.baseUrl}/api/listings/${created.id}/draft`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ price: -5 }),
  });
  assert.equal(badPatch.status, 400);

  // 3. Cover & add photos & remove photo
  await fetch(`${h.baseUrl}/api/listings/${created.id}/command`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'cover 2' }),
  });
  assert.equal(h.store.get(created.id)!.photos.map((p) => path.basename(p))[0], '02-b.png');

  const addForm = new FormData();
  addForm.append('photos', new Blob([WEBP_BYTES], { type: 'image/webp' }), 'c.webp');
  const addRes = await fetch(`${h.baseUrl}/api/listings/${created.id}/photos`, { method: 'POST', body: addForm });
  assert.equal(addRes.status, 200);
  assert.equal(h.store.get(created.id)!.photos.length, 3);

  await fetch(`${h.baseUrl}/api/listings/${created.id}/command`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'remove photo 3' }),
  });
  assert.equal(h.store.get(created.id)!.photos.length, 2);

  // 4. Go live via command
  const goRes = await fetch(`${h.baseUrl}/api/listings/${created.id}/command`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'go live' }),
  });
  assert.equal(goRes.status, 200);
  await h.app.idle();
  assert.deepEqual(h.browser.calls, ['comp ebay', 'publish ebay live', 'publish mercari live']);
  assert.equal(h.store.get(created.id)!.status, 'listed');

  // 5. Free-text AI edit works on a listed item via Web UI command box
  const aiRes = await fetch(`${h.baseUrl}/api/listings/${created.id}/command`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'mention smoke-free home' }),
  });
  assert.equal(aiRes.status, 200);
  assert.equal(h.drafts.revised.at(-1), 'mention smoke-free home');
  assert.equal(h.store.get(created.id)!.draft?.title, 'Revised by AI');

  // 6. Global Check Sales detects a sale and delists the other platform
  h.browser.onSales = (platform) =>
    platform === 'ebay'
      ? { status: 'ok', items: [{ title: 'Revised by AI', platformItemId: '111111111111' }] }
      : { status: 'ok', items: [] };
  const salesRes = await fetch(`${h.baseUrl}/api/sales/check`, { method: 'POST' });
  assert.equal(salesRes.status, 202);
  await h.app.idle();
  assert.equal(h.store.get(created.id)!.status, 'sold');
  assert.deepEqual(h.store.get(created.id)!.delistedFrom, ['mercari']);

  // 7. Import from existing listing link + duplicate detection
  const importRes = await fetch(`${h.baseUrl}/api/listings/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: `${EBAY_LINK} review` }),
  });
  assert.equal(importRes.status, 201);
  const imported = ((await importRes.json()) as { listing: WebListing }).listing;
  await h.app.idle();
  assert.equal(h.store.get(imported.id)!.importFrom?.status, 'done');
  assert.equal(h.store.get(imported.id)!.platforms.ebay?.status, 'published');
  assert.equal(h.store.get(imported.id)!.platforms.mercari?.status, 'pending');

  const dupRes = await fetch(`${h.baseUrl}/api/listings/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: EBAY_LINK }),
  });
  assert.equal(dupRes.status, 200);
  const dup = (await dupRes.json()) as { listing: WebListing; duplicate?: boolean };
  assert.equal(dup.duplicate, true);
  assert.equal(dup.listing.id, imported.id);
});

test('SSE streams initial state, live listing updates, activity messages, and queue updates', async (t) => {
  const h = await webHarness(t);
  const controller = new AbortController();
  t.after(() => controller.abort());

  const res = await fetch(`${h.baseUrl}/api/events`, { signal: controller.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
  assert.equal(res.headers.get('x-accel-buffering'), 'no');

  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const events: { event: string; data: unknown }[] = [];

  const readUntil = async (predicate: () => boolean, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for SSE event. Got: ${events.map((e) => e.event).join(', ')}`);
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let sep: number;
      while ((sep = buffer.indexOf('\n\n')) !== -1) {
        const raw = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        let event = 'message';
        let data = '';
        for (const line of raw.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) data += line.slice(5).trim();
        }
        if (data) events.push({ event, data: JSON.parse(data) });
      }
    }
  };

  await readUntil(() => events.some((e) => e.event === 'state'));

  // Trigger a listing upload + go live while SSE is connected
  const form = new FormData();
  form.append('photos', new Blob([JPEG_BYTES], { type: 'image/jpeg' }), 'pic.jpg');
  const created = ((await (await fetch(`${h.baseUrl}/api/listings`, { method: 'POST', body: form })).json()) as { listing: WebListing }).listing;
  await h.app.idle();

  await fetch(`${h.baseUrl}/api/listings/${created.id}/command`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'go live' }),
  });
  await h.app.idle();

  await readUntil(
    () =>
      events.some((e) => e.event === 'queue') &&
      events.some((e) => e.event === 'activity' && /eBay: live/.test(String((e.data as { text?: string }).text ?? ''))) &&
      events.some(
        (e) =>
          e.event === 'listings' &&
          ((e.data as { listings: WebListing[] }).listings.find((l) => l.id === created.id)?.status ?? '') === 'listed',
      ),
  );

  controller.abort();
});

test('multi-site selection works for photo upload, link import, and publishing to chosen sites', async (t) => {
  const h = await webHarness(t); // default enabled platforms: ['ebay', 'mercari']

  // 1. Upload photos targeting a custom multi-site subset including Etsy
  const form = new FormData();
  form.append('note', 'Vintage mug');
  form.append('platforms', 'ebay,etsy');
  form.append('photos', new Blob([JPEG_BYTES], { type: 'image/jpeg' }), 'mug.jpg');
  const createRes = await fetch(`${h.baseUrl}/api/listings`, { method: 'POST', body: form });
  assert.equal(createRes.status, 201);
  const created = ((await createRes.json()) as { listing: WebListing }).listing;
  assert.deepEqual(created.trackedPlatforms, ['ebay', 'etsy']);
  await h.app.idle();

  // Rejects unknown site names on upload
  const badForm = new FormData();
  badForm.append('platforms', 'ebay,notamarket');
  badForm.append('photos', new Blob([JPEG_BYTES], { type: 'image/jpeg' }), 'mug.jpg');
  const badUpload = await fetch(`${h.baseUrl}/api/listings`, { method: 'POST', body: badForm });
  assert.equal(badUpload.status, 400);

  // 2. Publish via /api/listings/:id/publish to selected sites (draft mode)
  const emptyPublish = await fetch(`${h.baseUrl}/api/listings/${created.id}/publish`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ platforms: [], mode: 'draft' }),
  });
  assert.equal(emptyPublish.status, 400);

  const badPublish = await fetch(`${h.baseUrl}/api/listings/${created.id}/publish`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ platforms: ['ebay', 'unknown'], mode: 'live' }),
  });
  assert.equal(badPublish.status, 400);

  const pubDraftRes = await fetch(`${h.baseUrl}/api/listings/${created.id}/publish`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ platforms: ['ebay', 'etsy'], mode: 'draft' }),
  });
  assert.equal(pubDraftRes.status, 200);
  await h.app.idle();
  assert.deepEqual(h.browser.calls, ['comp ebay', 'publish ebay draft', 'publish etsy draft']);
  assert.equal(h.store.get(created.id)!.platforms.ebay?.status, 'draft');
  assert.equal(h.store.get(created.id)!.platforms.etsy?.status, 'draft');
  assert.equal(h.store.get(created.id)!.platforms.mercari, undefined);
  const afterDraft = ((await (await fetch(`${h.baseUrl}/api/listings/${created.id}`)).json()) as { listing: WebListing }).listing;
  assert.equal(afterDraft.stage, 'drafts completed');

  // 3. Publish Live across previously-untracked Mercari + promote eBay draft in one request
  h.browser.calls = [];
  const pubLiveRes = await fetch(`${h.baseUrl}/api/listings/${created.id}/publish`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ platforms: ['ebay', 'mercari'], mode: 'live' }),
  });
  assert.equal(pubLiveRes.status, 200);
  await h.app.idle();
  assert.deepEqual(h.browser.calls, ['publish ebay live', 'publish mercari live']);
  assert.equal(h.store.get(created.id)!.platforms.ebay?.status, 'published');
  assert.equal(h.store.get(created.id)!.platforms.mercari?.status, 'published');
  assert.equal(h.store.get(created.id)!.platforms.etsy?.status, 'draft');
  const afterLive = ((await (await fetch(`${h.baseUrl}/api/listings/${created.id}`)).json()) as { listing: WebListing }).listing;
  assert.equal(afterLive.stage, 'listed');

  const js = await (await fetch(`${h.baseUrl}/app.js`)).text();
  assert.match(js, /'draft completed': 'Draft Completed'/);
  assert.match(js, /'drafts completed': 'Drafts Completed'/);

  // 4. Structured link import targets + mode + review work alongside inline edits
  h.browser.calls = [];
  const importRes = await fetch(`${h.baseUrl}/api/listings/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      text: `${EBAY_LINK} price 40`,
      targets: ['mercari', 'etsy'],
      mode: 'live',
      review: false,
    }),
  });
  assert.equal(importRes.status, 201);
  const imported = ((await importRes.json()) as { listing: WebListing }).listing;
  await h.app.idle();
  assert.deepEqual(h.browser.calls, [`import ebay ${EBAY_LINK}`, 'publish mercari live', 'publish etsy live']);
  assert.equal(h.store.get(imported.id)!.draft?.price, 40);
  assert.equal(h.store.get(imported.id)!.platforms.mercari?.status, 'published');
  assert.equal(h.store.get(imported.id)!.platforms.etsy?.status, 'published');

  // 5. Multi-platform "go" command works through /api/listings/:id/command too
  const form2 = new FormData();
  form2.append('photos', new Blob([PNG_BYTES], { type: 'image/png' }), 'hat.png');
  const created2 = ((await (await fetch(`${h.baseUrl}/api/listings`, { method: 'POST', body: form2 })).json()) as { listing: WebListing }).listing;
  await h.app.idle();
  h.browser.calls = [];
  const cmdRes = await fetch(`${h.baseUrl}/api/listings/${created2.id}/command`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'go live ebay and etsy' }),
  });
  assert.equal(cmdRes.status, 200);
  await h.app.idle();
  assert.deepEqual(h.browser.calls, ['publish ebay live', 'publish etsy live']);
});

test('discoverUrls returns localhost and LAN URLs appropriately', () => {
  const loopback = discoverUrls('127.0.0.1', 3000);
  assert.deepEqual(loopback, { local: 'http://localhost:3000', lan: [] });

  const wildcard = discoverUrls('0.0.0.0', 3456);
  assert.equal(wildcard.local, 'http://localhost:3456');
  for (const url of wildcard.lan) assert.match(url, /^http:\/\/\d+\.\d+\.\d+\.\d+:3456$/);

  const custom = discoverUrls('192.168.1.50', 8080);
  assert.deepEqual(custom, { local: 'http://192.168.1.50:8080', lan: [] });
});

test('Web API exposes the eBay sold comp link on listings and preserves it across draft edits', async (t) => {
  const h = await webHarness(t);
  h.browser.onFindSoldComp = () => ({ status: 'found', comp: SOLD_COMP });
  h.drafts.onCreate = async (comp) => ({ ...DRAFT, price: comp ? comp.price : DRAFT.price });

  const form = new FormData();
  form.append('note', 'Navy fleece');
  form.append('platforms', 'ebay,mercari,etsy');
  form.append('photos', new Blob([JPEG_BYTES], { type: 'image/jpeg' }), 'front.jpg');
  const createRes = await fetch(`${h.baseUrl}/api/listings`, { method: 'POST', body: form });
  assert.equal(createRes.status, 201);
  const created = ((await createRes.json()) as { listing: WebListing }).listing;
  await h.app.idle();

  const detailRes = await fetch(`${h.baseUrl}/api/listings/${created.id}`);
  assert.equal(detailRes.status, 200);
  const detail = (await detailRes.json()) as { listing: WebListing; activity: { text: string }[] };
  assert.deepEqual(detail.listing.comp, SOLD_COMP);
  assert.equal(detail.listing.draft?.price, 48);
  assert.ok(detail.activity.some((entry) => entry.text.includes(SOLD_COMP.url)));

  const stateRes = await fetch(`${h.baseUrl}/api/state`);
  const snapshot = (await stateRes.json()) as { listings: WebListing[] };
  assert.equal(snapshot.listings.find((l) => l.id === created.id)?.comp?.url, SOLD_COMP.url);

  // Editing the draft preserves the comp link
  const patchRes = await fetch(`${h.baseUrl}/api/listings/${created.id}/draft`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ price: 45 }),
  });
  assert.equal(patchRes.status, 200);
  const patched = ((await patchRes.json()) as { listing: WebListing }).listing;
  assert.equal(patched.draft?.price, 45);
  assert.equal(patched.comp?.url, SOLD_COMP.url);

  // Web UI bundle includes comp rendering
  const js = await (await fetch(`${h.baseUrl}/app.js`)).text();
  assert.match(js, /eBay Sold Comp/);
  assert.match(js, /View comp/);
});

test('Web UI ships a swipeable full-size photo lightbox gallery', async (t) => {
  const h = await webHarness(t);

  const html = await (await fetch(`${h.baseUrl}/`)).text();
  assert.match(html, /id="lightbox"/);
  assert.match(html, /id="lightbox-stage"/);
  assert.match(html, /id="lightbox-track"/);
  assert.match(html, /id="lightbox-prev"/);
  assert.match(html, /id="lightbox-next"/);
  assert.match(html, /id="lightbox-counter"/);
  assert.match(html, /id="lightbox-close"/);
  assert.match(html, /id="lightbox-caption"/);
  assert.doesNotMatch(html, /id="lightbox-img"/);

  const css = await (await fetch(`${h.baseUrl}/styles.css`)).text();
  assert.match(css, /\.lightbox-stage\s*\{[^}]*touch-action:\s*pan-y/);
  assert.match(css, /\.lightbox-track\s*\{/);
  assert.match(css, /\.lightbox-track\.is-dragging\s*\{[^}]*transition:\s*none/);
  assert.match(css, /\.lightbox-slide\s*\{/);
  assert.match(css, /\.lightbox-nav\s*\{/);
  assert.match(css, /body\.lightbox-open\s*\{[^}]*overflow:\s*hidden/);
  assert.match(css, /prefers-reduced-motion/);

  const js = await (await fetch(`${h.baseUrl}/app.js`)).text();
  assert.match(js, /function resolveLightboxSwipe/);
  assert.match(js, /ArrowLeft/);
  assert.match(js, /ArrowRight/);
  for (const eventName of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) {
    assert.match(js, new RegExp(`lightboxStage\\.addEventListener\\(\\s*'${eventName}'`));
  }
  assert.match(js, /lightboxStage\.addEventListener\('pointerdown'/);
  for (const eventName of ['pointermove', 'pointerup', 'pointercancel']) {
    assert.match(js, new RegExp(`window\\.addEventListener\\('${eventName}'`));
    assert.match(js, new RegExp(`window\\.removeEventListener\\('${eventName}'`));
  }
  // All three gallery call sites pass the whole photo list plus a start index.
  assert.match(js, /openLightbox\(\s*state\.createFiles\.map\(/);
  assert.match(js, /openLightbox\(\s*state\.createLinkFiles\.map\(/);
  assert.match(js, /openLightbox\(\s*listing\.photos\.map\(/);
  assert.doesNotMatch(js, /openLightbox\(\s*(?:item\.previewUrl|photo\.url)/);

  const swipeFnMatch = /function resolveLightboxSwipe\([^)]*\)\s*\{[\s\S]*?\n\}/.exec(js);
  assert.ok(swipeFnMatch, 'resolveLightboxSwipe should be defined in app.js');
  const resolveLightboxSwipe = runInNewContext(`(${swipeFnMatch[0]})`) as (
    dx: number,
    elapsedMs: number,
    stageWidth: number,
    currentIndex: number,
    total: number,
  ) => number;

  // Past the distance threshold: left advances, right retreats.
  assert.equal(resolveLightboxSwipe(-80, 400, 375, 2, 5), 3);
  assert.equal(resolveLightboxSwipe(80, 400, 375, 2, 5), 1);
  // Fast flick below the distance threshold still triggers via velocity.
  assert.equal(resolveLightboxSwipe(-30, 50, 375, 2, 5), 3);
  assert.equal(resolveLightboxSwipe(30, 50, 375, 2, 5), 1);
  // Short / slow drags snap back.
  assert.equal(resolveLightboxSwipe(-20, 300, 375, 2, 5), 2);
  assert.equal(resolveLightboxSwipe(-30, 200, 375, 2, 5), 2);
  // Tiny-but-fast moves under the 24px floor don't count as flicks.
  assert.equal(resolveLightboxSwipe(-20, 10, 375, 2, 5), 2);
  // Bounds are clamped.
  assert.equal(resolveLightboxSwipe(80, 400, 375, 0, 5), 0);
  assert.equal(resolveLightboxSwipe(-80, 400, 375, 4, 5), 4);
  // Single photo, zero and non-finite deltas stay put.
  assert.equal(resolveLightboxSwipe(-80, 400, 375, 0, 1), 0);
  assert.equal(resolveLightboxSwipe(0, 400, 375, 2, 5), 2);
  assert.equal(resolveLightboxSwipe(Number.NaN, 400, 375, 2, 5), 2);
  assert.equal(resolveLightboxSwipe(Number.POSITIVE_INFINITY, 400, 375, 2, 5), 2);
  // Unknown stage width falls back to 320px (threshold 64 -> clamped to 60).
  assert.equal(resolveLightboxSwipe(-59, 1000, 0, 1, 3), 1);
  assert.equal(resolveLightboxSwipe(-60, 1000, 0, 1, 3), 2);
  // Narrow stages use the 36px minimum distance threshold.
  assert.equal(resolveLightboxSwipe(-36, 1000, 100, 1, 3), 2);
  assert.equal(resolveLightboxSwipe(-35, 1000, 100, 1, 3), 1);

  // Zoom controls, gestures, and pan clamping.
  assert.match(html, /id="lightbox-zoom-out"/);
  assert.match(html, /id="lightbox-zoom-reset"/);
  assert.match(html, /id="lightbox-zoom-in"/);
  assert.match(css, /\.lightbox-stage\.is-zoomed\s*\{[^}]*touch-action:\s*none/);
  assert.match(js, /lightboxStage\.addEventListener\(\s*'wheel'/);
  assert.match(js, /lightboxStage\.addEventListener\('dblclick'/);

  const zoomFnMatch = /function clampLightboxZoomPan\([^)]*\)\s*\{[\s\S]*?\n\}/.exec(js);
  assert.ok(zoomFnMatch, 'clampLightboxZoomPan should be defined in app.js');
  const rawClampLightboxZoomPan = runInNewContext(
    `const LIGHTBOX_ZOOM_MIN = 1; const LIGHTBOX_ZOOM_MAX = 4; (${zoomFnMatch[0]})`,
  ) as (
    scale: number,
    tx: number,
    ty: number,
    imgWidth: number,
    imgHeight: number,
    stageWidth: number,
    stageHeight: number,
  ) => { scale: number; x: number; y: number };
  const clampLightboxZoomPan = (...args: Parameters<typeof rawClampLightboxZoomPan>) => ({
    ...rawClampLightboxZoomPan(...args),
  });

  assert.deepEqual(clampLightboxZoomPan(1, 50, -40, 400, 300, 400, 600), { scale: 1, x: 0, y: 0 });
  assert.deepEqual(clampLightboxZoomPan(0.5, 10, 10, 400, 300, 400, 600), { scale: 1, x: 0, y: 0 });
  assert.deepEqual(clampLightboxZoomPan(10, 0, 0, 400, 300, 400, 600), { scale: 4, x: 0, y: 0 });
  assert.deepEqual(clampLightboxZoomPan(2, 500, -500, 400, 300, 400, 600), { scale: 2, x: 200, y: 0 });
  assert.deepEqual(clampLightboxZoomPan(2.5, -100, 200, 400, 300, 400, 600), { scale: 2.5, x: -100, y: 75 });
  assert.deepEqual(clampLightboxZoomPan(Number.NaN, 10, 10, 400, 300, 400, 600), { scale: 1, x: 0, y: 0 });
});

test('Web UI ships multi-shot camera overlay and accepts multi-photo camera uploads', async (t) => {
  const h = await webHarness(t);

  const html = await (await fetch(`${h.baseUrl}/`)).text();
  assert.match(html, /id="camera-overlay"/);

  const css = await (await fetch(`${h.baseUrl}/styles.css`)).text();
  assert.match(css, /\.camera-overlay/);
  assert.match(css, /\.camera-frame/);
  assert.match(css, /\.camera-stage\.square \.camera-frame/);
  assert.match(css, /\.camera-aspect-toggle/);
  assert.match(css, /\.camera-aspect-btn\.active/);
  assert.match(css, /\.camera-shutter/);
  assert.match(css, /\.camera-tray/);

  const js = await (await fetch(`${h.baseUrl}/app.js`)).text();
  assert.match(js, /function openMultiShotCamera/);
  assert.match(js, /function computeCameraCrop/);
  assert.match(js, /camera-aspect-toggle/);
  assert.match(js, /aspect-portrait/);
  assert.match(js, /aspect-square/);
  assert.match(js, /crosslister\.cameraAspect/);
  assert.match(js, /ctx\.drawImage\(video, crop\.sx, crop\.sy, crop\.sw, crop\.sh, 0, 0, crop\.width, crop\.height\)/);
  assert.match(js, /navigator\.mediaDevices\.getUserMedia/);
  assert.match(js, /Take Photos/);
  assert.match(js, /Snap multiple in a row/);

  const cropFnMatch = /function computeCameraCrop\([^)]*\)\s*\{[\s\S]*?\n\}/.exec(js);
  assert.ok(cropFnMatch, 'computeCameraCrop should be defined in app.js');
  const rawComputeCameraCrop = runInNewContext(`(${cropFnMatch[0]})`) as (
    videoWidth: number,
    videoHeight: number,
    aspect: string,
  ) => { sx: number; sy: number; sw: number; sh: number; width: number; height: number };
  const computeCameraCrop = (videoWidth: number, videoHeight: number, aspect: string) => ({
    ...rawComputeCameraCrop(videoWidth, videoHeight, aspect),
  });

  assert.deepEqual(computeCameraCrop(1080, 1920, 'portrait'), {
    sx: 0,
    sy: 0,
    sw: 1080,
    sh: 1920,
    width: 1080,
    height: 1920,
  });
  assert.deepEqual(computeCameraCrop(1080, 1920, 'square'), {
    sx: 0,
    sy: 420,
    sw: 1080,
    sh: 1080,
    width: 1080,
    height: 1080,
  });
  assert.deepEqual(computeCameraCrop(1080, 1440, 'square'), {
    sx: 0,
    sy: 180,
    sw: 1080,
    sh: 1080,
    width: 1080,
    height: 1080,
  });
  assert.deepEqual(computeCameraCrop(1920, 1080, 'square'), {
    sx: 420,
    sy: 0,
    sw: 1080,
    sh: 1080,
    width: 1080,
    height: 1080,
  });
  assert.deepEqual(computeCameraCrop(1081, 1920, 'square'), {
    sx: 0,
    sy: 419,
    sw: 1081,
    sh: 1081,
    width: 1081,
    height: 1081,
  });
  assert.deepEqual(computeCameraCrop(1080, 1080, 'square'), {
    sx: 0,
    sy: 0,
    sw: 1080,
    sh: 1080,
    width: 1080,
    height: 1080,
  });

  // Batch upload of multiple camera-captured JPEGs on create + append
  const createForm = new FormData();
  createForm.append('photos', new Blob([JPEG_BYTES], { type: 'image/jpeg' }), 'camera-20261221130000-01.jpg');
  createForm.append('photos', new Blob([JPEG_BYTES], { type: 'image/jpeg' }), 'camera-20261221130000-02.jpg');
  createForm.append('photos', new Blob([JPEG_BYTES], { type: 'image/jpeg' }), 'camera-20261221130000-03.jpg');
  const createRes = await fetch(`${h.baseUrl}/api/listings`, { method: 'POST', body: createForm });
  assert.equal(createRes.status, 201);
  const created = ((await createRes.json()) as { listing: WebListing }).listing;
  assert.equal(created.photos.length, 3);
  await h.app.idle();

  const appendForm = new FormData();
  appendForm.append('photos', new Blob([JPEG_BYTES], { type: 'image/jpeg' }), 'camera-20261221130100-01.jpg');
  appendForm.append('photos', new Blob([JPEG_BYTES], { type: 'image/jpeg' }), 'camera-20261221130100-02.jpg');
  const appendRes = await fetch(`${h.baseUrl}/api/listings/${created.id}/photos`, { method: 'POST', body: appendForm });
  assert.equal(appendRes.status, 200);
  const updated = ((await appendRes.json()) as { listing: WebListing }).listing;
  assert.equal(updated.photos.length, 5);
});

test('Web API supports adding photos while drafting and deleting listings from the list', async (t) => {
  const h = await webHarness(t);

  let releaseDraft!: () => void;
  const draftStarted = new Promise<void>((resolve) => {
    const draftWait = new Promise<void>((done) => {
      releaseDraft = done;
    });
    h.drafts.onCreate = async () => {
      resolve();
      await draftWait;
      return { ...DRAFT };
    };
  });

  // Upload 1 photo -> starts drafting
  const createForm = new FormData();
  createForm.append('photos', new Blob([JPEG_BYTES], { type: 'image/jpeg' }), 'first.jpg');
  const createRes = await fetch(`${h.baseUrl}/api/listings`, { method: 'POST', body: createForm });
  assert.equal(createRes.status, 201);
  const created = ((await createRes.json()) as { listing: WebListing }).listing;
  await draftStarted;

  // Add another photo while drafting is still in progress
  const extraForm = new FormData();
  extraForm.append('photos', new Blob([PNG_BYTES], { type: 'image/png' }), 'second.png');
  const addWhileDrafting = await fetch(`${h.baseUrl}/api/listings/${created.id}/photos`, { method: 'POST', body: extraForm });
  assert.equal(addWhileDrafting.status, 200);
  const draftingUpdated = ((await addWhileDrafting.json()) as { listing: WebListing }).listing;
  assert.equal(draftingUpdated.status, 'drafting');
  assert.equal(draftingUpdated.photos.length, 2);

  // Deleting while drafting is rejected with 409
  const deleteWhileDrafting = await fetch(`${h.baseUrl}/api/listings/${created.id}`, { method: 'DELETE' });
  assert.equal(deleteWhileDrafting.status, 409);

  // Finish drafting -> both photos stay attached
  releaseDraft();
  await h.app.idle();
  const stored = h.store.get(created.id)!;
  assert.equal(stored.status, 'review');
  assert.equal(stored.photos.length, 2);
  const photoDir = path.join(h.dataDir, 'photos', created.id);
  assert.ok(existsSync(photoDir));

  // Delete listing after drafting finishes
  const deleteRes = await fetch(`${h.baseUrl}/api/listings/${created.id}`, { method: 'DELETE' });
  assert.equal(deleteRes.status, 200);
  const deleteBody = (await deleteRes.json()) as { deleted: boolean; id: string };
  assert.equal(deleteBody.deleted, true);
  assert.equal(deleteBody.id, created.id);

  // Listing, photos on disk, and per-listing activity are gone
  assert.equal(h.store.get(created.id), undefined);
  assert.equal(existsSync(photoDir), false);
  assert.equal(h.activity.forListing(created.id).length, 0);
  const listRes = await fetch(`${h.baseUrl}/api/listings`);
  const listBody = (await listRes.json()) as { listings: WebListing[] };
  assert.equal(listBody.listings.some((l) => l.id === created.id), false);

  // Repeating DELETE returns 404
  const deleteAgain = await fetch(`${h.baseUrl}/api/listings/${created.id}`, { method: 'DELETE' });
  assert.equal(deleteAgain.status, 404);

  // Web UI bundle exposes list delete controls and drafting photo hint
  const css = await (await fetch(`${h.baseUrl}/styles.css`)).text();
  assert.match(css, /\.listing-card-delete/);
  const js = await (await fetch(`${h.baseUrl}/app.js`)).text();
  assert.match(js, /function openDeleteListingModal/);
  assert.match(js, /Delete from List/);
  assert.match(js, /Drafting in progress — you can still add more photos now\./);
});

test('WebServer serves native HTTPS with reloadable TLS context and formats HTTPS URLs', async (t) => {
  const httpsUrls = discoverUrls('0.0.0.0', 3000, { scheme: 'https', tlsHost: 'app.home.example.com' });
  assert.equal(httpsUrls.local, 'https://localhost:3000');
  assert.equal(httpsUrls.tls, 'https://app.home.example.com:3000');
  const port443 = discoverUrls('127.0.0.1', 443, { scheme: 'https', tlsHost: 'app.home.example.com' });
  assert.equal(port443.local, 'https://localhost');
  assert.equal(port443.tls, 'https://app.home.example.com');

  const dir = tempDir(t);
  const keyFile = path.join(dir, 'test.key');
  const certFile = path.join(dir, 'test.crt');
  execFileSync('openssl', [
    'req',
    '-x509',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:prime256v1',
    '-keyout',
    keyFile,
    '-out',
    certFile,
    '-days',
    '1',
    '-nodes',
    '-subj',
    '/CN=localhost',
    '-addext',
    'subjectAltName=DNS:localhost,IP:127.0.0.1',
  ]);

  const dataDir = tempDir(t);
  const store = new ListingStore(path.join(dataDir, 'listings.json'));
  const queue = new JobQueue();
  const activity = new ActivityLog({ file: path.join(dataDir, 'activity.json') });
  const app = new App(
    { publishMode: 'draft', saleCheckIntervalMinutes: 0, dryRun: false, dataDir },
    {
      post: async () => {},
      store,
      queue,
      drafts: new FakeDrafts(),
      browser: new FakeBrowser(),
      log: () => {},
      images: (url) => new FakeImages().download(url),
    },
  );
  const server = new WebServer({
    host: '127.0.0.1',
    port: 0,
    tls: { certFile, keyFile, host: 'app.home.example.com' },
    dataDir,
    gmailEnabled: false,
    app,
    store,
    queue,
    activity,
    heartbeatMs: 0,
  });
  await server.start();
  t.after(async () => {
    app.stop();
    await server.stop();
  });

  assert.equal(server.tlsEnabled, true);
  assert.equal(server.urls.tls, `https://app.home.example.com:${server.port}`);

  const ca = readFileSync(certFile);
  const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpsRequest(
      { host: '127.0.0.1', port: server.port, path: '/api/auth/status', method: 'GET', ca },
      (response) => {
        let body = '';
        response.on('data', (chunk) => {
          body += chunk;
        });
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), { authRequired: false, authenticated: true });
  assert.equal(server.reloadTls(), true);
});

test('keyword search filters listings via API and ships search UI in the Web bundle', async (t) => {
  assert.deepEqual(tokenizeSearchQuery('  Patagonia   NAVY  '), ['patagonia', 'navy']);
  assert.deepEqual(tokenizeSearchQuery('   '), []);

  const now = '2026-12-22T10:00:00.000Z';
  const fleece = makeListing({
    id: 'item-fleece',
    note: 'Closet shelf bin 2',
    status: 'listed',
    createdAt: '2026-12-22T10:03:00.000Z',
    draft: {
      title: 'Patagonia Better Sweater Fleece Jacket Men M Navy',
      description: 'Warm quarter-zip pullover in navy blue.',
      price: 48,
      platformPrices: { ebay: 52 },
      condition: 'Good',
      brand: 'Patagonia',
      categoryHint: 'Outerwear',
      shippingTier: 'medium',
      flaws: 'Light pilling on cuffs',
    },
    platforms: {
      ebay: { status: 'published', attempts: 1, url: 'https://www.ebay.com/itm/111', updatedAt: now },
      mercari: { status: 'needs_human', attempts: 1, detail: 'Verify shipping', updatedAt: now },
    },
  });

  const mug = makeListing({
    id: 'item-mug',
    note: 'Kitchen box',
    status: 'listed',
    createdAt: '2026-12-22T10:02:00.000Z',
    draft: {
      title: 'Vintage Ceramic Coffee Mug Handmade',
      description: 'Speckled stoneware mug with wide handle.',
      price: 22,
      condition: 'Like New',
      brand: 'Heath Ceramics',
      categoryHint: 'Home & Kitchen',
      shippingTier: 'small',
    },
    platforms: {
      etsy: { status: 'draft', attempts: 1, updatedAt: now },
    },
  });

  const soldSneakers = makeListing({
    id: 'item-sneakers',
    note: 'Garage rack',
    status: 'sold',
    soldOn: 'ebay',
    createdAt: '2026-12-22T10:01:00.000Z',
    draft: {
      title: 'Nike Air Max 90 Running Shoes Size 10',
      description: 'Clean white and red sneakers.',
      price: 95,
      condition: 'Good',
      brand: 'Nike',
      categoryHint: 'Athletic Shoes',
      shippingTier: 'heavy',
    },
    platforms: {
      ebay: { status: 'sold', attempts: 1, updatedAt: now },
      mercari: { status: 'delisted', attempts: 1, updatedAt: now },
    },
  });

  const h = await webHarness(t, { listings: [fleece, mug, soldSneakers] });

  const searchApi = async (query?: string): Promise<string[]> => {
    const suffix = query === undefined ? '' : `?q=${encodeURIComponent(query)}`;
    const res = await fetch(`${h.baseUrl}/api/listings${suffix}`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { listings: WebListing[] };
    return body.listings.map((item) => item.id);
  };

  // Blank or missing query returns all listings
  assert.deepEqual(await searchApi(), ['item-fleece', 'item-mug', 'item-sneakers']);
  assert.deepEqual(await searchApi('   '), ['item-fleece', 'item-mug', 'item-sneakers']);

  // Single keyword matches title, brand, note, flaws, price, platform, and stage/status
  assert.deepEqual(await searchApi('patagonia'), ['item-fleece']);
  assert.deepEqual(await searchApi('stoneware'), ['item-mug']);
  assert.deepEqual(await searchApi('garage'), ['item-sneakers']);
  assert.deepEqual(await searchApi('pilling'), ['item-fleece']);
  assert.deepEqual(await searchApi('$52'), ['item-fleece']);
  assert.deepEqual(await searchApi('etsy'), ['item-mug']);
  assert.deepEqual(await searchApi('draft completed'), ['item-mug']);
  assert.deepEqual(await searchApi('needs you'), ['item-fleece']);
  assert.deepEqual(await searchApi('sold'), ['item-sneakers']);

  // Multi-keyword AND matching works in any order and is case-insensitive
  assert.deepEqual(await searchApi('NAVY jacket ebay'), ['item-fleece']);
  assert.deepEqual(await searchApi('nike shoes 95'), ['item-sneakers']);
  assert.deepEqual(await searchApi('patagonia mug'), []);

  // Direct helper parity check
  const allListings = ((await (await fetch(`${h.baseUrl}/api/listings`)).json()) as { listings: WebListing[] }).listings;
  assert.equal(matchesListingSearch(allListings[0]!, 'outerwear $48'), true);
  assert.deepEqual(
    filterListingsByQuery(allListings, 'heath kitchen').map((item) => item.id),
    ['item-mug'],
  );

  // Web UI assets include keyword search controls and styling
  const css = await (await fetch(`${h.baseUrl}/styles.css`)).text();
  assert.match(css, /\.search-bar/);
  assert.match(css, /\.search-input/);
  assert.match(css, /\.search-clear/);

  const js = await (await fetch(`${h.baseUrl}/app.js`)).text();
  assert.match(js, /id: 'listing-search-input'/);
  assert.match(js, /function matchesListingSearch/);
  assert.match(js, /function populateHomeListRegion/);
  assert.match(js, /Clear search/);
});

test('Web UI ships a copy-item-ID button with clipboard fallback', async (t) => {
  const h = await webHarness(t);

  const css = await (await fetch(`${h.baseUrl}/styles.css`)).text();
  assert.match(css, /\.copy-id-btn/);
  assert.match(css, /\.copy-id-btn\.copied/);

  const js = await (await fetch(`${h.baseUrl}/app.js`)).text();
  assert.match(js, /async function copyText/);
  assert.match(js, /navigator\.clipboard\.writeText/);
  assert.match(js, /function renderCopyIdButton/);
  assert.match(js, /renderCopyIdButton\(listing\.id\)/);
  assert.match(js, /Copied ID:/);
});

test('Web API exposes appUrl for draft listings without mutating stored URLs and ships app deep-link UI', async (t) => {
  const now = '2026-12-22T18:25:00.000Z';
  const ebayDraftUrl = 'https://www.ebay.com/lstng?draftId=5303589219600&mode=AddItem';
  const mercariDraftUrl = 'https://www.mercari.com/sell/draft/b9RgDiRpyplwzhqjoPPmNLyDZVmbGiNI/';
  const etsyDraftUrl = 'https://www.etsy.com/your/shops/me/listing-editor/edit/4646413735';
  const liveEbayUrl = 'https://www.ebay.com/itm/198883853126';

  const draftItem = makeListing({
    id: 'item-drafts',
    status: 'listed',
    platforms: {
      ebay: { status: 'draft', attempts: 1, url: ebayDraftUrl, updatedAt: now },
      mercari: { status: 'draft', attempts: 1, url: mercariDraftUrl, updatedAt: now },
      etsy: { status: 'draft', attempts: 1, url: etsyDraftUrl, platformItemId: '4646413735', updatedAt: now },
    },
  });
  const liveItem = makeListing({
    id: 'item-live',
    status: 'listed',
    platforms: {
      ebay: { status: 'published', attempts: 1, url: liveEbayUrl, platformItemId: '198883853126', updatedAt: now },
    },
  });

  const h = await webHarness(t, { listings: [draftItem, liveItem] });

  const stateRes = await fetch(`${h.baseUrl}/api/state`);
  assert.equal(stateRes.status, 200);
  const snapshot = (await stateRes.json()) as {
    config: { allPlatforms: { id: string; appName?: string; draftLabel?: string; androidPackage?: string }[] };
    listings: WebListing[];
  };
  assert.deepEqual(
    snapshot.config.allPlatforms.map(({ id, appName, draftLabel, androidPackage }) => ({ id, appName, draftLabel, androidPackage })),
    [
      { id: 'ebay', appName: 'eBay app', draftLabel: 'Open eBay drafts', androidPackage: 'com.ebay.mobile' },
      { id: 'mercari', appName: 'Mercari app', draftLabel: 'Open Mercari drafts', androidPackage: 'com.mercariapp.mercari' },
      { id: 'etsy', appName: 'Etsy Seller app', draftLabel: 'Open in Etsy Seller app', androidPackage: 'com.etsy.butter.sell_on_etsy' },
    ],
  );

  const detailRes = await fetch(`${h.baseUrl}/api/listings/item-drafts`);
  assert.equal(detailRes.status, 200);
  const detail = (await detailRes.json()) as { listing: WebListing };
  assert.equal(detail.listing.platforms.ebay?.appUrl, 'https://www.ebay.com/mys/drafts');
  assert.equal(detail.listing.platforms.mercari?.appUrl, 'https://www.mercari.com/mypage/listings/draft/');
  assert.equal(detail.listing.platforms.etsy?.appUrl, etsyDraftUrl);
  assert.equal(detail.listing.platforms.ebay?.url, ebayDraftUrl);
  assert.equal(detail.listing.platforms.mercari?.url, mercariDraftUrl);

  const stored = h.store.get('item-drafts')!;
  assert.equal(stored.platforms.ebay?.url, ebayDraftUrl);
  assert.equal('appUrl' in stored.platforms.ebay!, false);
  assert.equal(stored.platforms.mercari?.url, mercariDraftUrl);
  assert.equal(stored.platforms.etsy?.url, etsyDraftUrl);

  const liveDetail = ((await (await fetch(`${h.baseUrl}/api/listings/item-live`)).json()) as { listing: WebListing }).listing;
  assert.equal(liveDetail.platforms.ebay?.url, liveEbayUrl);
  assert.equal(liveDetail.platforms.ebay?.appUrl, undefined);

  const js = await (await fetch(`${h.baseUrl}/app.js`)).text();
  assert.match(js, /function renderDraftAppLink/);
  assert.match(js, /function androidIntentUrl/);
  assert.match(js, /function detectDraftLinkInText/);

  const css = await (await fetch(`${h.baseUrl}/styles.css`)).text();
  assert.match(css, /\.app-deep-link/);
});

test('PUT /api/listings/:id/photos/order reorders photos, broadcasts SSE, enforces guards, and ships drag-and-drop UI', async (t) => {
  const h = await webHarness(t);

  // Start SSE stream before reordering so we verify the live broadcast
  const controller = new AbortController();
  t.after(() => controller.abort());
  const sseRes = await fetch(`${h.baseUrl}/api/events`, { signal: controller.signal });
  const reader = sseRes.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const events: { event: string; data: unknown }[] = [];
  const readUntil = async (predicate: () => boolean, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for SSE event. Got: ${events.map((e) => e.event).join(', ')}`);
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let sep: number;
      while ((sep = buffer.indexOf('\n\n')) !== -1) {
        const raw = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        let event = 'message';
        let data = '';
        for (const line of raw.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) data += line.slice(5).trim();
        }
        if (data) events.push({ event, data: JSON.parse(data) });
      }
    }
  };
  await readUntil(() => events.some((e) => e.event === 'state'));

  // Upload 3 distinct images (JPEG, PNG, WEBP)
  const form = new FormData();
  form.append('photos', new Blob([JPEG_BYTES], { type: 'image/jpeg' }), 'first.jpg');
  form.append('photos', new Blob([PNG_BYTES], { type: 'image/png' }), 'second.png');
  form.append('photos', new Blob([WEBP_BYTES], { type: 'image/webp' }), 'third.webp');
  const createRes = await fetch(`${h.baseUrl}/api/listings`, { method: 'POST', body: form });
  assert.equal(createRes.status, 201);
  const created = ((await createRes.json()) as { listing: WebListing }).listing;

  // Rejects reorder while drafting (409)
  const draftingReorder = await fetch(`${h.baseUrl}/api/listings/${created.id}/photos/order`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ order: ['03-third.webp', '01-first.jpg', '02-second.png'] }),
  });
  assert.equal(draftingReorder.status, 409);

  await h.app.idle();

  // Reorder to [3rd, 1st, 2nd]
  const reorderRes = await fetch(`${h.baseUrl}/api/listings/${created.id}/photos/order`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ order: ['03-third.webp', '01-first.jpg', '02-second.png'] }),
  });
  assert.equal(reorderRes.status, 200);
  const reordered = ((await reorderRes.json()) as { listing: WebListing }).listing;
  assert.deepEqual(
    reordered.photos.map((p) => ({ index: p.index, filename: p.filename })),
    [
      { index: 1, filename: '03-third.webp' },
      { index: 2, filename: '01-first.jpg' },
      { index: 3, filename: '02-second.png' },
    ],
  );
  assert.deepEqual(
    h.store.get(created.id)!.photos.map((p) => path.basename(p)),
    ['03-third.webp', '01-first.jpg', '02-second.png'],
  );

  // Each photo URL still serves its exact original image bytes
  assert.deepEqual(Buffer.from(await (await fetch(`${h.baseUrl}${reordered.photos[0]!.url}`)).arrayBuffer()), WEBP_BYTES);
  assert.deepEqual(Buffer.from(await (await fetch(`${h.baseUrl}${reordered.photos[1]!.url}`)).arrayBuffer()), JPEG_BYTES);
  assert.deepEqual(Buffer.from(await (await fetch(`${h.baseUrl}${reordered.photos[2]!.url}`)).arrayBuffer()), PNG_BYTES);

  // SSE broadcast includes the reordered listing
  await readUntil(() =>
    events.some(
      (e) =>
        e.event === 'listings' &&
        (e.data as { listings: WebListing[] }).listings.find((l) => l.id === created.id)?.photos[0]?.filename ===
          '03-third.webp',
    ),
  );

  // Publish live, reorder again, and verify photosDirty + sync: 'replace'
  await fetch(`${h.baseUrl}/api/listings/${created.id}/command`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'go live' }),
  });
  await h.app.idle();

  const reorderListed = await fetch(`${h.baseUrl}/api/listings/${created.id}/photos/order`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ order: ['02-second.png', '03-third.webp', '01-first.jpg'] }),
  });
  assert.equal(reorderListed.status, 200);
  assert.equal(h.store.get(created.id)!.platforms.ebay?.photosDirty, true);
  assert.equal(h.store.get(created.id)!.platforms.mercari?.photosDirty, true);

  await fetch(`${h.baseUrl}/api/listings/${created.id}/command`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'update' }),
  });
  await h.app.idle();
  assert.deepEqual(
    h.browser.updatedPhotos.map((u) => ({
      platform: u.platform,
      sync: u.sync,
      files: u.photos.map((p) => path.basename(p)),
    })),
    [
      { platform: 'ebay', sync: 'replace', files: ['02-second.png', '03-third.webp', '01-first.jpg'] },
      { platform: 'mercari', sync: 'replace', files: ['02-second.png', '03-third.webp', '01-first.jpg'] },
    ],
  );

  // Error responses: 400 invalid payloads, 404 unknown listing, 403 cross-origin, 409 closed
  for (const body of [
    { order: 'not-an-array' },
    { order: [1, 2, 3] },
    { order: ['01-first.jpg', '02-second.png'] },
    { order: ['01-first.jpg', '01-first.jpg', '03-third.webp'] },
    { order: ['01-first.jpg', '02-second.png', 'unknown.jpg'] },
  ]) {
    const bad = await fetch(`${h.baseUrl}/api/listings/${created.id}/photos/order`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(bad.status, 400, JSON.stringify(body));
  }

  const missing = await fetch(`${h.baseUrl}/api/listings/does-not-exist/photos/order`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ order: ['01-first.jpg'] }),
  });
  assert.equal(missing.status, 404);

  const csrf = await fetch(`${h.baseUrl}/api/listings/${created.id}/photos/order`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
    body: JSON.stringify({ order: ['01-first.jpg', '02-second.png', '03-third.webp'] }),
  });
  assert.equal(csrf.status, 403);

  await h.store.update(created.id, (entry) => {
    entry.status = 'cancelled';
  });
  const closed = await fetch(`${h.baseUrl}/api/listings/${created.id}/photos/order`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ order: ['01-first.jpg', '02-second.png', '03-third.webp'] }),
  });
  assert.equal(closed.status, 409);

  // Auth enforcement (401 when WEB_PASSWORD is set)
  const authH = await webHarness(t, { password: 'secret-password' });
  const unauth = await fetch(`${authH.baseUrl}/api/listings/${created.id}/photos/order`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ order: ['01-first.jpg'] }),
  });
  assert.equal(unauth.status, 401);

  // Web UI assets include drag-and-drop reorder code, toggle control, and styles
  const js = await (await fetch(`${h.baseUrl}/app.js`)).text();
  assert.match(js, /function attachPhotoGridReorder/);
  assert.match(js, /function renderPhotoReorderBar/);
  assert.match(js, /photoReorderEnabled:\s*false/);
  assert.match(js, /async function reorderListingPhotos/);
  assert.match(js, /\/photos\/order/);

  const css = await (await fetch(`${h.baseUrl}/styles.css`)).text();
  assert.match(css, /\.photo-reorder-bar/);
  assert.match(css, /\.photo-reorder-toggle/);
  assert.match(css, /\.photo-drag-handle/);
  assert.match(css, /\.photo-drag-ghost/);
  assert.match(css, /\.is-dragging-placeholder/);

  controller.abort();
});

test('PUT /api/listings/:id/photos/:filename replaces a photo with a fresh filename, marks published listings dirty, and ships crop UI', async (t) => {
  const h = await webHarness(t);

  const form = new FormData();
  form.append('note', 'Vintage mug');
  form.append('photos', new Blob([JPEG_BYTES], { type: 'image/jpeg' }), 'first.jpg');
  form.append('photos', new Blob([PNG_BYTES], { type: 'image/png' }), 'second.png');
  const createdRes = await fetch(`${h.baseUrl}/api/listings`, { method: 'POST', body: form });
  assert.equal(createdRes.status, 201);
  const created = ((await createdRes.json()) as { listing: { id: string; photos: { filename: string; url: string }[] } }).listing;
  const origFirst = created.photos[0]!.filename;
  const origSecond = created.photos[1]!.filename;

  // Reject while still drafting
  const draftingForm = new FormData();
  draftingForm.append('photo', new Blob([JPEG_BYTES], { type: 'image/jpeg' }), 'cropped.jpg');
  const draftingRes = await fetch(`${h.baseUrl}/api/listings/${created.id}/photos/${origFirst}`, {
    method: 'PUT',
    body: draftingForm,
  });
  assert.equal(draftingRes.status, 409);

  // Move to review and replace first photo
  await h.store.update(created.id, (entry) => {
    entry.status = 'review';
  });
  const replaceForm = new FormData();
  replaceForm.append('photo', new Blob([JPEG_BYTES], { type: 'image/jpeg' }), origFirst);
  const replaceRes = await fetch(`${h.baseUrl}/api/listings/${created.id}/photos/${origFirst}`, {
    method: 'PUT',
    body: replaceForm,
  });
  assert.equal(replaceRes.status, 200);
  const replaced = ((await replaceRes.json()) as { listing: { photos: { index: number; filename: string; url: string }[] } }).listing;
  assert.equal(replaced.photos.length, 2);
  assert.notEqual(replaced.photos[0]!.filename, origFirst);
  assert.match(replaced.photos[0]!.filename, /^01-.*-crop-[0-9a-f]{6}\.jpg$/);
  assert.equal(replaced.photos[1]!.filename, origSecond);

  // New photo is served; old photo is 404
  const newGet = await fetch(`${h.baseUrl}${replaced.photos[0]!.url}`);
  assert.equal(newGet.status, 200);
  const oldGet = await fetch(`${h.baseUrl}/api/listings/${created.id}/photos/${origFirst}`);
  assert.equal(oldGet.status, 404);

  // Reject empty or unknown photo
  const emptyRes = await fetch(`${h.baseUrl}/api/listings/${created.id}/photos/${replaced.photos[0]!.filename}`, {
    method: 'PUT',
    body: new FormData(),
  });
  assert.equal(emptyRes.status, 400);

  const missingPhotoForm = new FormData();
  missingPhotoForm.append('photo', new Blob([JPEG_BYTES], { type: 'image/jpeg' }), 'crop.jpg');
  const missingPhotoRes = await fetch(`${h.baseUrl}/api/listings/${created.id}/photos/nope.jpg`, {
    method: 'PUT',
    body: missingPhotoForm,
  });
  assert.equal(missingPhotoRes.status, 404);

  // Published listing gets photosDirty = true on crop
  await h.store.update(created.id, (entry) => {
    entry.status = 'listed';
    entry.platforms.ebay = {
      status: 'published',
      url: 'https://www.ebay.com/itm/123',
      attempts: 1,
      updatedAt: new Date().toISOString(),
      photosDirty: false,
    };
  });
  const liveForm = new FormData();
  liveForm.append('photo', new Blob([JPEG_BYTES], { type: 'image/jpeg' }), 'crop.jpg');
  const liveRes = await fetch(`${h.baseUrl}/api/listings/${created.id}/photos/${replaced.photos[0]!.filename}`, {
    method: 'PUT',
    body: liveForm,
  });
  assert.equal(liveRes.status, 200);
  const afterLive = h.store.get(created.id)!;
  assert.equal(afterLive.platforms.ebay?.photosDirty, true);

  // CSRF check
  const csrfForm = new FormData();
  csrfForm.append('photo', new Blob([JPEG_BYTES], { type: 'image/jpeg' }), 'crop.jpg');
  const csrfRes = await fetch(`${h.baseUrl}/api/listings/${created.id}/photos/${origSecond}`, {
    method: 'PUT',
    headers: { origin: 'https://evil.example' },
    body: csrfForm,
  });
  assert.equal(csrfRes.status, 403);

  // Web UI assets include cropper overlay, handlers, and styles
  const html = await (await fetch(`${h.baseUrl}/`)).text();
  assert.match(html, /id="crop-overlay"/);
  assert.match(html, /id="lightbox-crop"/);

  const js = await (await fetch(`${h.baseUrl}/app.js`)).text();
  assert.match(js, /function openPhotoCropper/);
  assert.match(js, /function cropListingPhoto/);
  assert.match(js, /function cropLocalPhoto/);

  const css = await (await fetch(`${h.baseUrl}/styles.css`)).text();
  assert.match(css, /\.crop-overlay/);
  assert.match(css, /\.crop-box/);
  assert.match(css, /\.lightbox-crop-btn/);
});

test('WebServer exposes matching uiVersion in HTML, cache-busted asset URLs, /api/state, and SSE state events', async (t) => {
  const h = await webHarness(t);

  const html = await (await fetch(`${h.baseUrl}/`)).text();
  const metaMatch = /<meta name="ui-version" content="([0-9a-f]{12})">/.exec(html);
  assert.ok(metaMatch, 'index.html should include ui-version meta tag');
  const htmlVersion = metaMatch[1]!;

  assert.match(html, new RegExp(`href="/styles\\.css\\?v=${htmlVersion}"`));
  assert.match(html, new RegExp(`src="/app\\.js\\?v=${htmlVersion}"`));
  assert.match(html, /id="update-banner"/);
  assert.match(html, /id="btn-refresh-app"/);

  const stateRes = await fetch(`${h.baseUrl}/api/state`);
  assert.equal(stateRes.status, 200);
  const snapshot = (await stateRes.json()) as { uiVersion?: string };
  assert.equal(snapshot.uiVersion, htmlVersion);

  const controller = new AbortController();
  const sseRes = await fetch(`${h.baseUrl}/api/events`, { signal: controller.signal });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  try {
    while (!buf.includes('\n\n')) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
    }
  } finally {
    controller.abort();
    reader.releaseLock();
  }
  const eventMatch = /event: state\ndata: (.+)\n\n/.exec(buf);
  assert.ok(eventMatch, 'SSE should emit initial state event');
  const sseSnapshot = JSON.parse(eventMatch[1]!) as { uiVersion?: string };
  assert.equal(sseSnapshot.uiVersion, htmlVersion);

  const js = await (await fetch(`${h.baseUrl}/app.js?v=${htmlVersion}`)).text();
  assert.match(js, /function checkUiVersion/);
  assert.match(js, /addEventListener\('ui_version'/);
  assert.match(js, /window\.location\.reload\(\)/);

  const css = await (await fetch(`${h.baseUrl}/styles.css?v=${htmlVersion}`)).text();
  assert.match(css, /\.update-banner/);
});

test('WebServer.reloadUi atomically reloads assets, broadcasts ui_version over SSE, and preserves existing bundle on error', async (t) => {
  const dir = tempDir(t);
  const publicDir = path.join(dir, 'public');
  mkdirSync(publicDir, { recursive: true });
  const iconFile = path.join(dir, 'icon.svg');

  const html = '<!doctype html><html><head><link rel="stylesheet" href="/styles.css"></head><body><script src="/app.js"></script></body></html>';
  writeFileSync(path.join(publicDir, 'index.html'), html);
  writeFileSync(path.join(publicDir, 'styles.css'), 'body { color: black; }');
  writeFileSync(path.join(publicDir, 'app.js'), 'console.log("v1");');
  writeFileSync(path.join(publicDir, 'manifest.webmanifest'), '{"name":"Test"}');
  writeFileSync(iconFile, '<svg></svg>');

  const h = await webHarness(t, { publicDir, iconFile });
  const v1 = h.server.uiVersion;
  assert.match(v1, /^[0-9a-f]{12}$/);

  const controller = new AbortController();
  const sseRes = await fetch(`${h.baseUrl}/api/events`, { signal: controller.signal });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const readEvent = async (): Promise<string> => {
    while (!buf.includes('\n\n')) {
      const { value, done } = await reader.read();
      if (done) throw new Error('SSE stream closed unexpectedly');
      buf += decoder.decode(value, { stream: true });
    }
    const idx = buf.indexOf('\n\n');
    const frame = buf.slice(0, idx);
    buf = buf.slice(idx + 2);
    return frame;
  };

  try {
    const initialFrame = await readEvent();
    const initialMatch = /^event: state\ndata: (.+)$/s.exec(initialFrame);
    assert.ok(initialMatch, `expected initial state SSE event, got: ${initialFrame}`);
    assert.equal((JSON.parse(initialMatch[1]!) as { uiVersion: string }).uiVersion, v1);

    const unchanged = h.server.reloadUi();
    assert.deepEqual(unchanged, { ok: true, changed: false, uiVersion: v1 });

    writeFileSync(path.join(publicDir, 'app.js'), 'console.log("v2");');
    writeFileSync(path.join(publicDir, 'styles.css'), 'body { color: teal; }');
    const reloaded = h.server.reloadUi();
    assert.equal(reloaded.ok, true);
    assert.equal(reloaded.changed, true);
    const v2 = reloaded.uiVersion;
    assert.notEqual(v2, v1);
    assert.equal(h.server.uiVersion, v2);

    const updateFrame = await readEvent();
    const updateMatch = /^event: ui_version\ndata: (.+)$/s.exec(updateFrame);
    assert.ok(updateMatch, `expected ui_version SSE event, got: ${updateFrame}`);
    assert.deepEqual(JSON.parse(updateMatch[1]!), { uiVersion: v2 });

    const htmlV2 = await (await fetch(`${h.baseUrl}/`)).text();
    assert.match(htmlV2, new RegExp(`<meta name="ui-version" content="${v2}">`));
    assert.match(htmlV2, new RegExp(`href="/styles\\.css\\?v=${v2}"`));
    assert.match(htmlV2, new RegExp(`src="/app\\.js\\?v=${v2}"`));
    assert.equal(await (await fetch(`${h.baseUrl}/styles.css`)).text(), 'body { color: teal; }');
    assert.equal(await (await fetch(`${h.baseUrl}/app.js`)).text(), 'console.log("v2");');
    const stateV2 = (await (await fetch(`${h.baseUrl}/api/state`)).json()) as { uiVersion: string };
    assert.equal(stateV2.uiVersion, v2);

    rmSync(path.join(publicDir, 'styles.css'));
    const failed = h.server.reloadUi();
    assert.deepEqual(failed, { ok: false, changed: false, uiVersion: v2 });
    assert.equal(h.server.uiVersion, v2);
    assert.equal(await (await fetch(`${h.baseUrl}/styles.css`)).text(), 'body { color: teal; }');
    assert.match(await (await fetch(`${h.baseUrl}/`)).text(), new RegExp(`<meta name="ui-version" content="${v2}">`));
    const stateAfterFail = (await (await fetch(`${h.baseUrl}/api/state`)).json()) as { uiVersion: string };
    assert.equal(stateAfterFail.uiVersion, v2);
  } finally {
    controller.abort();
    reader.releaseLock();
  }
});

test('POST /api/sync promotes drafts, syncs prices, exposes statusSyncIntervalMinutes, and ships Sync button in UI', async (t) => {
  const h = await webHarness(t);
  await h.store.insert({
    id: '2026-12-23-sync1',
    note: '',
    photos: [],
    draft: {
      title: 'Jellycat Love Bug Plush Red Black',
      description: 'Cute plush',
      price: 50,
      condition: 'Good',
      categoryHint: 'Toys',
      shippingTier: 'small',
    },
    status: 'listed',
    mode: 'draft',
    platforms: {
      ebay: {
        status: 'draft',
        attempts: 1,
        url: 'https://www.ebay.com/lstng?draftId=555&mode=AddItem',
        updatedAt: '2026-12-23T00:00:00.000Z',
      },
    },
    delistedFrom: [],
    saleKeys: [],
    createdAt: '2026-12-23T00:00:00.000Z',
    updatedAt: '2026-12-23T00:00:00.000Z',
  });
  h.browser.onActiveListings = (on) =>
    on === 'ebay'
      ? {
          status: 'ok',
          items: [
            {
              title: 'Jellycat Love Bug Plush Red Black',
              url: 'https://www.ebay.com/itm/198999888777',
              platformItemId: '198999888777',
              sku: 'CL-2026-12-23-sync1',
              price: 44,
            },
          ],
        }
      : { status: 'ok', items: [] };

  const html = await (await fetch(`${h.baseUrl}/`)).text();
  assert.match(html, /id="btn-marketplace-checks"[^>]*>Checks ▾<\/button>/);
  assert.doesNotMatch(html, /id="btn-sync-status"/);
  assert.doesNotMatch(html, /id="btn-check-sales"/);
  const appJs = await (await fetch(`${h.baseUrl}/app.js`)).text();
  assert.match(appJs, /\/api\/sync/);
  assert.match(appJs, /function openMarketplaceChecksModal/);
  assert.match(appJs, /Refresh Status & Prices/);
  assert.match(appJs, /Check Sales/);
  assert.match(appJs, /Push Edits/);
  assert.match(appJs, /Push Edits to Sites/);
  assert.match(appJs, /Refresh Status from Sites/);

  const stateRes = (await (await fetch(`${h.baseUrl}/api/state`)).json()) as {
    config: { statusSyncIntervalMinutes: number };
  };
  assert.equal(stateRes.config.statusSyncIntervalMinutes, 0);

  const syncRes = await fetch(`${h.baseUrl}/api/sync`, { method: 'POST' });
  assert.equal(syncRes.status, 202);
  await h.app.idle();

  const updated = h.store.get('2026-12-23-sync1')!;
  assert.equal(updated.platforms.ebay?.status, 'published');
  assert.equal(updated.platforms.ebay?.url, 'https://www.ebay.com/itm/198999888777');
  assert.equal(updated.platforms.ebay?.platformItemId, '198999888777');
  assert.equal(updated.draft?.price, 44);
});

test('Web API accepts weight and dimensions on photo upload, link import, and draft PATCH, and ships valid UI', async (t) => {
  const h = await webHarness(t);

  // Reject invalid partial dimensions on upload
  const badForm = new FormData();
  badForm.append('photos', new Blob([JPEG_BYTES], { type: 'image/jpeg' }), 'pic.jpg');
  badForm.append('dimLength', '12');
  badForm.append('dimWidth', '10');
  const badUpload = await fetch(`${h.baseUrl}/api/listings`, { method: 'POST', body: badForm });
  assert.equal(badUpload.status, 400);

  // Reject zero weight on upload
  const zeroWeightForm = new FormData();
  zeroWeightForm.append('photos', new Blob([JPEG_BYTES], { type: 'image/jpeg' }), 'pic.jpg');
  zeroWeightForm.append('weightLbs', '0');
  zeroWeightForm.append('weightOz', '0');
  assert.equal((await fetch(`${h.baseUrl}/api/listings`, { method: 'POST', body: zeroWeightForm })).status, 400);

  // Valid upload with weight & dimensions persists and flows into draft
  const okForm = new FormData();
  okForm.append('photos', new Blob([JPEG_BYTES], { type: 'image/jpeg' }), 'pic.jpg');
  okForm.append('weightLbs', '1');
  okForm.append('weightOz', '4');
  okForm.append('dimLength', '12');
  okForm.append('dimWidth', '10');
  okForm.append('dimHeight', '4');
  const createRes = await fetch(`${h.baseUrl}/api/listings`, { method: 'POST', body: okForm });
  assert.equal(createRes.status, 201);
  const created = (await createRes.json()) as { listing: WebListing };
  assert.deepEqual(created.listing.initialWeight, { lbs: 1, oz: 4 });
  assert.deepEqual(created.listing.initialDimensions, { length: 12, width: 10, height: 4 });

  await h.app.idle();
  const detail = (await (await fetch(`${h.baseUrl}/api/listings/${created.listing.id}`)).json()) as { listing: WebListing };
  assert.deepEqual(detail.listing.draft?.weight, { lbs: 1, oz: 4 });
  assert.deepEqual(detail.listing.draft?.dimensions, { length: 12, width: 10, height: 4 });
  assert.equal(detail.listing.draft?.shippingTier, 'medium');

  // PATCH draft updates weight (auto-syncing shippingTier) and clears dimensions
  const patchRes = await fetch(`${h.baseUrl}/api/listings/${created.listing.id}/draft`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ weight: { lbs: 0, oz: 12 }, dimensions: null }),
  });
  assert.equal(patchRes.status, 200);
  const patched = (await patchRes.json()) as { listing: WebListing };
  assert.deepEqual(patched.listing.draft?.weight, { lbs: 0, oz: 12 });
  assert.equal(patched.listing.draft?.dimensions, undefined);
  assert.equal(patched.listing.draft?.shippingTier, 'small');

  // Import JSON with weight & dimensions
  const importRes = await fetch(`${h.baseUrl}/api/listings/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      text: EBAY_LINK,
      weight: { lbs: 2, oz: 8 },
      dimensions: { length: 14, width: 10, height: 6 },
    }),
  });
  assert.equal(importRes.status, 201);
  const imported = (await importRes.json()) as { listing: WebListing };
  assert.deepEqual(imported.listing.initialWeight, { lbs: 2, oz: 8 });
  assert.deepEqual(imported.listing.initialDimensions, { length: 14, width: 10, height: 6 });

  // Verify app.js syntax and shipping UI markers
  const appJs = await (await fetch(`${h.baseUrl}/app.js`)).text();
  assert.match(appJs, /Package weight & dimensions \(optional\)/);
  assert.match(appJs, /Auto-picks the cheapest shipping option on each site/);
  assert.match(appJs, /Weight \(lbs\)/);
  assert.match(appJs, /Length \(in\)/);
  execFileSync(process.execPath, ['--check', path.resolve('src/web/public/app.js')]);
});

test('Web API accepts eBay-only quantity on photo upload, link import, and draft PATCH, and ships valid UI', async (t) => {
  const h = await webHarness(t);

  // Reject invalid quantity on upload
  const badForm = new FormData();
  badForm.append('photos', new Blob([JPEG_BYTES], { type: 'image/jpeg' }), 'pic.jpg');
  badForm.append('quantity', '0');
  assert.equal((await fetch(`${h.baseUrl}/api/listings`, { method: 'POST', body: badForm })).status, 400);

  // Valid upload with quantity persists when eBay is selected and flows into draft
  const okForm = new FormData();
  okForm.append('photos', new Blob([JPEG_BYTES], { type: 'image/jpeg' }), 'pic.jpg');
  okForm.append('platforms', 'ebay,mercari');
  okForm.append('quantity', '4');
  const createRes = await fetch(`${h.baseUrl}/api/listings`, { method: 'POST', body: okForm });
  assert.equal(createRes.status, 201);
  const created = (await createRes.json()) as { listing: WebListing };
  assert.equal(created.listing.initialQuantity, 4);

  await h.app.idle();
  const detail = (await (await fetch(`${h.baseUrl}/api/listings/${created.listing.id}`)).json()) as { listing: WebListing };
  assert.equal(detail.listing.draft?.quantity, 4);

  // PATCH draft updates quantity and resets to omitted when set to 1
  const patchRes = await fetch(`${h.baseUrl}/api/listings/${created.listing.id}/draft`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ quantity: 6 }),
  });
  assert.equal(patchRes.status, 200);
  const patched = (await patchRes.json()) as { listing: WebListing };
  assert.equal(patched.listing.draft?.quantity, 6);

  const resetRes = await fetch(`${h.baseUrl}/api/listings/${created.listing.id}/draft`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ quantity: 1 }),
  });
  assert.equal(resetRes.status, 200);
  const reset = (await resetRes.json()) as { listing: WebListing };
  assert.equal(reset.listing.draft?.quantity, undefined);

  // Mercari-only photo upload ignores quantity
  const mercariForm = new FormData();
  mercariForm.append('photos', new Blob([JPEG_BYTES], { type: 'image/jpeg' }), 'pic.jpg');
  mercariForm.append('platforms', 'mercari');
  mercariForm.append('quantity', '3');
  const mercariRes = await fetch(`${h.baseUrl}/api/listings`, { method: 'POST', body: mercariForm });
  assert.equal(mercariRes.status, 201);
  const mercariCreated = (await mercariRes.json()) as { listing: WebListing };
  assert.equal(mercariCreated.listing.initialQuantity, undefined);

  // Import JSON from Mercari -> eBay preserves quantity; eBay -> Mercari ignores it
  const importToEbay = await fetch(`${h.baseUrl}/api/listings/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      text: 'https://www.mercari.com/us/item/m12345678901/',
      targets: ['ebay'],
      quantity: 3,
    }),
  });
  assert.equal(importToEbay.status, 201);
  const importedEbay = (await importToEbay.json()) as { listing: WebListing };
  assert.equal(importedEbay.listing.initialQuantity, 3);

  const importToMercari = await fetch(`${h.baseUrl}/api/listings/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      text: EBAY_LINK,
      targets: ['mercari'],
      quantity: 3,
    }),
  });
  assert.equal(importToMercari.status, 201);
  const importedMercari = (await importToMercari.json()) as { listing: WebListing };
  assert.equal(importedMercari.listing.initialQuantity, undefined);

  // Verify app.js syntax and eBay-only quantity UI markers
  const appJs = await (await fetch(`${h.baseUrl}/app.js`)).text();
  assert.match(appJs, /Quantity \(eBay only\)/);
  assert.match(appJs, /create-photo-quantity/);
  assert.match(appJs, /create-link-quantity/);
  execFileSync(process.execPath, ['--check', path.resolve('src/web/public/app.js')]);
});

function rawHttpGet(
  port: number,
  urlPath: string,
  headers: Record<string, string> = {},
  method: 'GET' | 'HEAD' = 'GET',
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: urlPath, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function makeRealJpegForWeb(dir: string, name: string, width: number, height: number): string {
  const bmp = path.join(dir, `${name}.bmp`);
  const jpg = path.join(dir, `${name}.jpg`);
  const rowStride = Math.ceil((width * 3) / 4) * 4;
  const headerSize = 54;
  const buf = Buffer.alloc(headerSize + rowStride * height);
  buf.write('BM', 0, 'ascii');
  buf.writeUInt32LE(buf.length, 2);
  buf.writeUInt32LE(headerSize, 10);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  buf.writeUInt32LE(rowStride * height, 34);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = headerSize + y * rowStride + x * 3;
      const u = x / width;
      const v = y / height;
      const wave = 0.5 + 0.5 * Math.sin(u * 18 + Math.cos(v * 14) * 2.5) * Math.cos(v * 15 - u * 7);
      buf[offset] = Math.round((u * 0.6 + wave * 0.4) * 255);
      buf[offset + 1] = Math.round((v * 0.5 + (1 - wave) * 0.5) * 255);
      buf[offset + 2] = Math.round(((1 - u) * 0.4 + v * 0.3 + wave * 0.3) * 255);
    }
  }
  writeFileSync(bmp, buf);
  execFileSync('/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '100', bmp, '--out', jpg], { stdio: 'ignore' });
  return jpg;
}

test('photo routes serve thumbnails, fallback on tiny stubs, validate size, and support ETag/304/immutable/HEAD', async (t) => {
  const h = await webHarness(t);
  const photoDir = path.join(h.dataDir, 'photos', 'item-opt');
  mkdirSync(photoDir, { recursive: true });
  const realPhoto = makeRealJpegForWeb(photoDir, '01-real', 1200, 900);
  const stubPhoto = path.join(photoDir, '02-stub.jpg');
  writeFileSync(stubPhoto, JPEG_BYTES);

  await h.store.insert(makeListing({ id: 'item-opt', photos: [realPhoto, stubPhoto] }));

  const detail = (await (await fetch(`${h.baseUrl}/api/listings/item-opt`)).json()) as { listing: WebListing };
  assert.equal(detail.listing.photos[0]!.thumbUrl, `${detail.listing.photos[0]!.url}?size=thumb`);
  assert.equal(detail.listing.photos[1]!.thumbUrl, `${detail.listing.photos[1]!.url}?size=thumb`);

  // Invalid size returns 400
  const badSize = await fetch(`${h.baseUrl}${detail.listing.photos[0]!.url}?size=huge`);
  assert.equal(badSize.status, 400);

  // Real photo thumbnail is smaller than full photo with immutable caching + ETag + Last-Modified
  const thumbRes = await rawHttpGet(h.server.port, detail.listing.photos[0]!.thumbUrl);
  assert.equal(thumbRes.status, 200);
  assert.equal(thumbRes.headers['content-type'], 'image/jpeg');
  assert.equal(thumbRes.headers['cache-control'], 'private, max-age=31536000, immutable');
  assert.ok(thumbRes.headers['etag']);
  assert.ok(thumbRes.headers['last-modified']);
  assert.ok(thumbRes.body.length > 0 && thumbRes.body.length < statSync(realPhoto).size);

  // If-None-Match returns 304 with no body
  const etag = String(thumbRes.headers['etag']);
  const notMod = await rawHttpGet(h.server.port, detail.listing.photos[0]!.thumbUrl, { 'if-none-match': etag });
  assert.equal(notMod.status, 304);
  assert.equal(notMod.body.length, 0);

  // Weak ETag also matches 304
  const weakNotMod = await rawHttpGet(h.server.port, detail.listing.photos[0]!.thumbUrl, { 'if-none-match': `W/${etag}` });
  assert.equal(weakNotMod.status, 304);

  // HEAD returns headers and empty body
  const headRes = await rawHttpGet(h.server.port, detail.listing.photos[0]!.thumbUrl, {}, 'HEAD');
  assert.equal(headRes.status, 200);
  assert.equal(Number(headRes.headers['content-length']), thumbRes.body.length);
  assert.equal(headRes.body.length, 0);

  // Full photo serves exact original bytes
  const fullRes = await rawHttpGet(h.server.port, `${detail.listing.photos[0]!.url}?size=full`);
  assert.equal(fullRes.status, 200);
  assert.equal(fullRes.headers['cache-control'], 'private, max-age=31536000, immutable');
  assert.equal(fullRes.body.length, statSync(realPhoto).size);

  // Minimal stub image falls back cleanly to original bytes on ?size=thumb
  const stubThumb = await rawHttpGet(h.server.port, detail.listing.photos[1]!.thumbUrl);
  assert.equal(stubThumb.status, 200);
  assert.deepEqual(stubThumb.body, JPEG_BYTES);
});

test('static assets and JSON responses negotiate br/gzip compression, cache versioned assets immutably, and return 304', async (t) => {
  const listings = Array.from({ length: 12 }, (_, i) =>
    makeListing({ id: `item-${i}`, note: `Large payload listing note ${i} `.repeat(4) }),
  );
  const h = await webHarness(t, { listings });
  const version = h.server.uiVersion;

  // Versioned static asset gets immutable cache + brotli compression
  const jsBr = await rawHttpGet(h.server.port, `/app.js?v=${version}`, { 'accept-encoding': 'br, gzip' });
  assert.equal(jsBr.status, 200);
  assert.equal(jsBr.headers['cache-control'], 'public, max-age=31536000, immutable');
  assert.equal(jsBr.headers['content-encoding'], 'br');
  assert.equal(jsBr.headers['vary'], 'Accept-Encoding');
  assert.ok(jsBr.headers['etag']);
  const decompressedBr = brotliDecompressSync(jsBr.body).toString('utf8');
  assert.match(decompressedBr, /function connectSse/);

  // 304 on matching ETag
  const js304 = await rawHttpGet(h.server.port, `/app.js?v=${version}`, {
    'accept-encoding': 'br, gzip',
    'if-none-match': String(jsBr.headers['etag']),
  });
  assert.equal(js304.status, 304);
  assert.equal(js304.body.length, 0);

  // Unversioned asset stays no-cache; gzip works
  const cssGz = await rawHttpGet(h.server.port, '/styles.css', { 'accept-encoding': 'gzip' });
  assert.equal(cssGz.status, 200);
  assert.equal(cssGz.headers['cache-control'], 'no-cache');
  assert.equal(cssGz.headers['content-encoding'], 'gzip');
  assert.equal(cssGz.headers['vary'], 'Accept-Encoding');
  assert.match(gunzipSync(cssGz.body).toString('utf8'), /\.listing-card/);

  // q=0 excludes br and gzip
  const jsIdentity = await rawHttpGet(h.server.port, `/app.js?v=${version}`, { 'accept-encoding': 'br;q=0, gzip;q=0' });
  assert.equal(jsIdentity.status, 200);
  assert.equal(jsIdentity.headers['content-encoding'], undefined);
  assert.equal(jsIdentity.headers['vary'], 'Accept-Encoding');

  // Large JSON response compresses when accepted
  const stateBr = await rawHttpGet(h.server.port, '/api/state', { 'accept-encoding': 'br, gzip' });
  assert.equal(stateBr.status, 200);
  assert.equal(stateBr.headers['content-encoding'], 'br');
  assert.equal(stateBr.headers['vary'], 'Accept-Encoding');
  const parsedBr = JSON.parse(brotliDecompressSync(stateBr.body).toString('utf8')) as { stateRev: number; listings: WebListing[] };
  assert.equal(typeof parsedBr.stateRev, 'number');
  assert.equal(parsedBr.listings.length, 12);

  const stateGz = await rawHttpGet(h.server.port, '/api/state', { 'accept-encoding': 'gzip' });
  assert.equal(stateGz.status, 200);
  assert.equal(stateGz.headers['content-encoding'], 'gzip');
  assert.equal(JSON.parse(gunzipSync(stateGz.body).toString('utf8')).listings.length, 12);

  // Small JSON response stays uncompressed
  const authRaw = await rawHttpGet(h.server.port, '/api/auth/status', { 'accept-encoding': 'br, gzip' });
  assert.equal(authRaw.status, 200);
  assert.equal(authRaw.headers['content-encoding'], undefined);
});

test('SSE afterRev skips duplicate snapshot on matching revision and resyncs on stale revision or Last-Event-ID', async (t) => {
  const h = await webHarness(t);

  const readFirstSseFrame = async (urlPath: string, headers: Record<string, string> = {}): Promise<string> => {
    const controller = new AbortController();
    const res = await fetch(`${h.baseUrl}${urlPath}`, { headers, signal: controller.signal });
    assert.equal(res.status, 200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    try {
      while (!buf.includes('\n\n')) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
      }
      return buf.slice(0, buf.indexOf('\n\n'));
    } finally {
      controller.abort();
      reader.releaseLock();
    }
  };

  const stateSnapshot = (await (await fetch(`${h.baseUrl}/api/state`)).json()) as { stateRev: number };
  assert.equal(typeof stateSnapshot.stateRev, 'number');

  // Matching afterRev without Last-Event-ID emits lightweight ready frame with id:
  const readyFrame = await readFirstSseFrame(`/api/events?afterRev=${stateSnapshot.stateRev}`);
  assert.match(readyFrame, new RegExp(`^id: ${stateSnapshot.stateRev}\\nevent: ready\\ndata: `));
  const readyData = JSON.parse(readyFrame.split('data: ')[1]!) as { stateRev: number };
  assert.equal(readyData.stateRev, stateSnapshot.stateRev);

  // Stale afterRev sends full state snapshot
  const staleFrame = await readFirstSseFrame(`/api/events?afterRev=${stateSnapshot.stateRev + 99}`);
  assert.match(staleFrame, /^event: state\ndata: /);

  // Last-Event-ID reconnect forces full state snapshot even when afterRev matches
  const reconnectFrame = await readFirstSseFrame(`/api/events?afterRev=${stateSnapshot.stateRev}`, {
    'last-event-id': String(stateSnapshot.stateRev),
  });
  assert.match(reconnectFrame, /^event: state\ndata: /);
});

test('Web UI uses thumbnails, sync decoding for Safari reliability, afterRev SSE boot, and adjacent-only lightbox loading', async (t) => {
  const h = await webHarness(t);
  const js = await (await fetch(`${h.baseUrl}/app.js`)).text();
  const css = await (await fetch(`${h.baseUrl}/styles.css`)).text();

  assert.match(js, /afterRev/);
  assert.match(js, /addEventListener\('ready'/);
  assert.match(js, /connectSse\(\{\s*afterRev:\s*snapshot\.stateRev\s*\}\)/);
  assert.match(js, /cover\.thumbUrl \|\| cover\.url/);
  assert.match(js, /photo\.thumbUrl \|\| photo\.url/);
  assert.match(js, /decoding:\s*'sync'/);
  assert.doesNotMatch(js, /decoding:\s*'async'/);
  assert.match(js, /dataset:\s*\{\s*src:\s*item\.url\s*\}/);
  assert.doesNotMatch(css, /\.lightbox-track\s*\{[^}]*will-change:\s*transform/);
  assert.match(css, /\.lightbox-img\.is-loaded\s*\{[^}]*opacity:\s*1/);

  const fnMatch = /function shouldLoadLightboxSlide\([^)]*\)\s*\{[\s\S]*?\n\}/.exec(js);
  assert.ok(fnMatch, 'shouldLoadLightboxSlide should be defined in app.js');
  const shouldLoadLightboxSlide = runInNewContext(`(${fnMatch[0]})`) as (
    slideIndex: number,
    currentIndex: number,
    radius?: number,
  ) => boolean;

  assert.equal(shouldLoadLightboxSlide(0, 0), true);
  assert.equal(shouldLoadLightboxSlide(1, 0), true);
  assert.equal(shouldLoadLightboxSlide(2, 0), false);
  assert.equal(shouldLoadLightboxSlide(3, 4), true);
  assert.equal(shouldLoadLightboxSlide(5, 4), true);
  assert.equal(shouldLoadLightboxSlide(2, 4), false);
  assert.equal(shouldLoadLightboxSlide(6, 4), false);
});

test('storage location API saves, serves, replaces, searches, preserves after sale, and deletes cleanly', async (t) => {
  const listing = makeListing({
    id: '2026-04-20-storage1',
    status: 'review',
    draft: DRAFT,
    photos: [],
  });
  const h = await webHarness(t, { listings: [listing], appOptions: { pruneClosedPhotosDays: 1 } });

  // Put two listing photos on disk so we can verify pruning preserves storage photo
  const photoDir = path.join(h.dataDir, 'photos', listing.id);
  mkdirSync(photoDir, { recursive: true });
  const coverPath = path.join(photoDir, '01-cover.jpg');
  const extraPath = path.join(photoDir, '02-extra.jpg');
  writeFileSync(coverPath, JPEG_BYTES);
  writeFileSync(extraPath, JPEG_BYTES);
  await h.store.update(listing.id, (entry) => {
    entry.photos = [coverPath, extraPath];
  });

  // 1. Save description + photo via multipart PUT
  const form = new FormData();
  form.append('description', 'Garage shelf B, clear bin #3');
  form.append('photo', new Blob([PNG_BYTES], { type: 'image/png' }), 'bin-3.png');
  const saveRes = await fetch(`${h.baseUrl}/api/listings/${listing.id}/storage`, {
    method: 'PUT',
    body: form,
  });
  assert.equal(saveRes.status, 200);
  const savedBody = (await saveRes.json()) as { listing: WebListing };
  assert.equal(savedBody.listing.storage?.description, 'Garage shelf B, clear bin #3');
  assert.ok(savedBody.listing.storage?.photo?.url.includes('/storage/photo/'));
  assert.equal(savedBody.listing.photos.length, 2, 'storage photo must never enter marketplace listing.photos');

  const firstStoredPath = h.store.get(listing.id)?.storage?.photo;
  assert.ok(firstStoredPath && existsSync(firstStoredPath));

  // 2. Serve the storage photo (GET & HEAD) and reject unknown filename
  const photoRes = await fetch(`${h.baseUrl}${savedBody.listing.storage!.photo!.url}`);
  assert.equal(photoRes.status, 200);
  assert.match(photoRes.headers.get('content-type') ?? '', /^image\/(png|jpeg)$/);
  const headRes = await fetch(`${h.baseUrl}${savedBody.listing.storage!.photo!.url}`, { method: 'HEAD' });
  assert.equal(headRes.status, 200);
  const missingRes = await fetch(`${h.baseUrl}/api/listings/${listing.id}/storage/photo/does-not-exist.jpg`);
  assert.equal(missingRes.status, 404);

  // 3. Search matches storage description
  const searchRes = await fetch(`${h.baseUrl}/api/listings?q=${encodeURIComponent('clear bin #3')}`);
  assert.equal(searchRes.status, 200);
  const searchBody = (await searchRes.json()) as { listings: WebListing[] };
  assert.deepEqual(
    searchBody.listings.map((item) => item.id),
    [listing.id],
  );

  // 4. Update description via JSON PUT without losing the photo
  const patchRes = await fetch(`${h.baseUrl}/api/listings/${listing.id}/storage`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ description: 'Hall closet, top shelf' }),
  });
  assert.equal(patchRes.status, 200);
  const patchBody = (await patchRes.json()) as { listing: WebListing };
  assert.equal(patchBody.listing.storage?.description, 'Hall closet, top shelf');
  assert.equal(patchBody.listing.storage?.photo?.filename, savedBody.listing.storage?.photo?.filename);

  // 5. Replace photo via multipart PUT -> old file removed from disk
  const replaceForm = new FormData();
  replaceForm.append('photo', new Blob([JPEG_BYTES], { type: 'image/jpeg' }), 'closet.jpg');
  const replaceRes = await fetch(`${h.baseUrl}/api/listings/${listing.id}/storage`, {
    method: 'PUT',
    body: replaceForm,
  });
  assert.equal(replaceRes.status, 200);
  const replaceBody = (await replaceRes.json()) as { listing: WebListing };
  const secondStoredPath = h.store.get(listing.id)?.storage?.photo;
  assert.ok(secondStoredPath && secondStoredPath !== firstStoredPath);
  assert.equal(existsSync(firstStoredPath!), false, 'replaced storage photo should be removed from disk');
  assert.equal(existsSync(secondStoredPath!), true);
  assert.equal(replaceBody.listing.storage?.description, 'Hall closet, top shelf');

  // 6. Mark listing sold in the past and run pruneClosedPhotos -> storage photo is preserved!
  const oldSoldAt = new Date(Date.now() - 5 * 86_400_000).toISOString();
  await h.store.update(listing.id, (entry) => {
    entry.status = 'sold';
    entry.soldOn = 'ebay';
    entry.soldAt = oldSoldAt;
    if (entry.platforms.ebay) entry.platforms.ebay.status = 'sold';
    if (entry.platforms.mercari) entry.platforms.mercari.status = 'delisted';
  });
  const pruned = await h.app.pruneClosedPhotos();
  assert.equal(pruned.photosRemoved, 1, 'non-cover marketplace photo should be pruned');
  assert.equal(existsSync(secondStoredPath!), true, 'storage photo must survive closed-listing pruning');

  // Still editable even after sold
  const soldEditRes = await fetch(`${h.baseUrl}/api/listings/${listing.id}/storage`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ description: 'Packed on dining table' }),
  });
  assert.equal(soldEditRes.status, 200);
  assert.equal(h.store.get(listing.id)?.storage?.description, 'Packed on dining table');

  // 7. Remove photo only via JSON removePhoto: true
  const removePhotoRes = await fetch(`${h.baseUrl}/api/listings/${listing.id}/storage`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ removePhoto: true }),
  });
  assert.equal(removePhotoRes.status, 200);
  const afterRemovePhoto = (await removePhotoRes.json()) as { listing: WebListing };
  assert.equal(afterRemovePhoto.listing.storage?.photo, undefined);
  assert.equal(afterRemovePhoto.listing.storage?.description, 'Packed on dining table');
  assert.equal(existsSync(secondStoredPath!), false);

  // 8. DELETE /api/listings/:id/storage clears storage completely
  const clearRes = await fetch(`${h.baseUrl}/api/listings/${listing.id}/storage`, { method: 'DELETE' });
  assert.equal(clearRes.status, 200);
  const clearedBody = (await clearRes.json()) as { listing: WebListing };
  assert.equal(clearedBody.listing.storage, undefined);
  assert.equal(h.store.get(listing.id)?.storage, undefined);
});

test('serves offline fallback page, minimal service worker, and in-app network UI', async (t) => {
  const h = await webHarness(t);

  const offlineRes = await fetch(`${h.baseUrl}/offline.html`);
  assert.equal(offlineRes.status, 200);
  assert.match(offlineRes.headers.get('content-type') ?? '', /text\/html/);
  assert.equal(offlineRes.headers.get('cache-control'), 'no-cache');
  const offlineHtml = await offlineRes.text();
  assert.match(offlineHtml, /Can't Reach Crosslister/);
  assert.match(offlineHtml, /internet connection/i);
  assert.doesNotMatch(offlineHtml, /Wi-Fi|cellular/i);
  assert.match(offlineHtml, /id="retry"/);

  const swRes = await fetch(`${h.baseUrl}/sw.js`);
  assert.equal(swRes.status, 200);
  assert.match(swRes.headers.get('content-type') ?? '', /text\/javascript/);
  assert.equal(swRes.headers.get('cache-control'), 'no-cache');
  assert.equal(swRes.headers.get('service-worker-allowed'), '/');
  const swJs = await swRes.text();
  assert.match(swJs, /crosslister-offline-/);
  assert.match(swJs, /\/offline\.html/);
  assert.match(swJs, /request\.mode === 'navigate'/);
  assert.doesNotMatch(swJs, /cache\.add\([^)]*\/api\//);
  assert.doesNotMatch(swJs, /Wi-Fi|cellular/i);

  const html = await (await fetch(`${h.baseUrl}/`)).text();
  assert.match(html, /id="offline-view"/);
  assert.match(html, /id="offline-retry"/);
  assert.match(html, /id="network-banner"/);
  assert.match(html, /id="btn-retry-connection"/);
  assert.doesNotMatch(html, /Wi-Fi|cellular/i);

  const css = await (await fetch(`${h.baseUrl}/styles.css`)).text();
  assert.match(css, /\.network-banner/);
  assert.match(css, /\.offline-actions/);

  const js = await (await fetch(`${h.baseUrl}/app.js`)).text();
  assert.match(js, /function isNetworkError/);
  assert.match(js, /function networkHelpMessage/);
  assert.match(js, /function setNetworkBanner/);
  assert.match(js, /function showOfflineView/);
  assert.match(js, /function registerServiceWorker/);
  assert.match(js, /navigator\.serviceWorker\.register\('\/sw\.js'/);
  assert.doesNotMatch(js, /home Wi-Fi|cellular/i);
});

test('exposes consolidated active alerts in /api/state, SSE listings events, and persistent alert banner UI', async (t) => {
  const h = await webHarness(t);
  const controller = new AbortController();
  t.after(() => controller.abort());

  const res = await fetch(`${h.baseUrl}/api/events`, { signal: controller.signal });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const readEvent = async (target: string): Promise<string> => {
    for (;;) {
      const idx = buffer.indexOf('\n\n');
      if (idx >= 0) {
        const block = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const eventMatch = /^event:\s*(\S+)$/m.exec(block);
        const dataMatch = /^data:\s*(.+)$/m.exec(block);
        if (eventMatch?.[1] === target && dataMatch?.[1]) return dataMatch[1];
        continue;
      }
      const chunk = await reader.read();
      if (chunk.done) throw new Error(`SSE stream ended before ${target}`);
      buffer += decoder.decode(chunk.value, { stream: true });
    }
  };
  await readEvent('state');

  await h.store.addAlert('check:ebay', 'eBay verification page (Sign in or Register | eBay)');
  await h.store.addAlert('active-check:ebay', 'eBay verification page (Sign in or Register | eBay)');
  await h.store.addAlert('sync-check:ebay', 'eBay verification page (Sign in or Register | eBay)');
  await h.store.addAlert('gmail:fatal', 'Bad credentials');
  await h.store.addAlert('double:one:ebay', 'Ignored one-off alert');

  const listingEventData = await readEvent('listings');
  const payload = JSON.parse(listingEventData) as { alerts?: { id: string; kind: string; title: string; detail?: string }[] };
  assert.ok(Array.isArray(payload.alerts));

  const stateRes = (await (await fetch(`${h.baseUrl}/api/state`)).json()) as {
    alerts: { id: string; kind: string; platform?: string; scopes?: string[]; title: string; detail?: string }[];
  };
  assert.equal(stateRes.alerts.length, 2);
  const ebayAlert = stateRes.alerts.find((a) => a.id === 'platform:ebay');
  assert.ok(ebayAlert);
  assert.equal(ebayAlert.kind, 'platform');
  assert.equal(ebayAlert.platform, 'ebay');
  assert.deepEqual(ebayAlert.scopes, ['sale check', 'active listings', 'status sync']);
  assert.equal(ebayAlert.title, 'eBay needs attention (sale check, active listings, status sync)');
  assert.equal(ebayAlert.detail, 'eBay verification page (Sign in or Register | eBay)');
  const gmailAlert = stateRes.alerts.find((a) => a.id === 'gmail:fatal');
  assert.ok(gmailAlert);
  assert.equal(gmailAlert.kind, 'gmail');
  assert.equal(gmailAlert.detail, 'Bad credentials');

  const html = await (await fetch(`${h.baseUrl}/`)).text();
  assert.match(html, /id="alert-banner"/);
  const css = await (await fetch(`${h.baseUrl}/styles.css`)).text();
  assert.match(css, /\.alert-banner/);
  const js = await (await fetch(`${h.baseUrl}/app.js`)).text();
  assert.match(js, /function applyAlerts/);
  assert.match(js, /applyAlerts\(snapshot\.alerts/);
  assert.match(js, /Refresh Status/);
});

test('POST /api/listings/:id/template creates a new listing from an open or sold listing via JSON or multipart', async (t) => {
  const h = await webHarness(t);

  // Create an initial listing and wait for its draft
  const jpg1 = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('photo-one')]);
  const jpg2 = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('photo-two')]);
  const jpg3 = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('photo-three')]);

  const uploadForm = new FormData();
  uploadForm.append('note', 'Template source');
  uploadForm.append('photos', new Blob([jpg1], { type: 'image/jpeg' }), 'one.jpg');
  uploadForm.append('photos', new Blob([jpg2], { type: 'image/jpeg' }), 'two.jpg');
  const createRes = await fetch(`${h.baseUrl}/api/listings`, { method: 'POST', body: uploadForm });
  assert.equal(createRes.status, 201);
  const { listing: source } = (await createRes.json()) as {
    listing: { id: string; photos: { filename: string; url: string }[] };
  };
  await h.app.idle();

  // 1. JSON request from an open listing
  const jsonRes = await fetch(`${h.baseUrl}/api/listings/${encodeURIComponent(source.id)}/template`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      draft: { title: 'Cloned From Open', price: 79 },
      platforms: ['ebay', 'mercari'],
    }),
  });
  assert.equal(jsonRes.status, 201);
  const { listing: clonedOpen } = (await jsonRes.json()) as {
    listing: {
      id: string;
      status: string;
      templateFrom?: string;
      draft: { title: string; price: number };
      photos: { filename: string; url: string }[];
    };
  };
  assert.notEqual(clonedOpen.id, source.id);
  assert.equal(clonedOpen.status, 'review');
  assert.equal(clonedOpen.templateFrom, source.id);
  assert.equal(clonedOpen.draft.title, 'Cloned From Open');
  assert.equal(clonedOpen.draft.price, 79);
  assert.equal(clonedOpen.photos.length, 2);

  // Copied photo is served from the new listing's endpoint
  const photoRes = await fetch(`${h.baseUrl}${clonedOpen.photos[0]!.url}`);
  assert.equal(photoRes.status, 200);
  assert.deepEqual(Buffer.from(await photoRes.arrayBuffer()), jpg1);

  // 2. Mark source sold, then create via multipart keeping 1 photo + uploading 1 new photo
  await h.store.update(source.id, (entry) => {
    entry.status = 'sold';
    entry.soldOn = 'ebay';
    entry.soldAt = new Date().toISOString();
  });

  const mpForm = new FormData();
  mpForm.append('keepPhotos', JSON.stringify([source.photos[1]!.filename]));
  mpForm.append('platforms', 'ebay');
  mpForm.append('draft', JSON.stringify({ title: 'Cloned From Sold', price: 89, quantity: 2 }));
  mpForm.append('photos', new Blob([jpg3], { type: 'image/jpeg' }), 'three.jpg');

  const mpRes = await fetch(`${h.baseUrl}/api/listings/${encodeURIComponent(source.id)}/template`, {
    method: 'POST',
    body: mpForm,
  });
  assert.equal(mpRes.status, 201);
  const { listing: clonedSold } = (await mpRes.json()) as {
    listing: {
      id: string;
      status: string;
      templateFrom?: string;
      trackedPlatforms: string[];
      draft: { title: string; price: number; quantity?: number };
      photos: { filename: string; url: string }[];
    };
  };
  assert.equal(clonedSold.status, 'review');
  assert.equal(clonedSold.templateFrom, source.id);
  assert.deepEqual(clonedSold.trackedPlatforms, ['ebay']);
  assert.equal(clonedSold.draft.title, 'Cloned From Sold');
  assert.equal(clonedSold.draft.price, 89);
  assert.equal(clonedSold.draft.quantity, 2);
  assert.equal(clonedSold.photos.length, 2);
  assert.deepEqual(Buffer.from(await (await fetch(`${h.baseUrl}${clonedSold.photos[0]!.url}`)).arrayBuffer()), jpg2);
  assert.deepEqual(Buffer.from(await (await fetch(`${h.baseUrl}${clonedSold.photos[1]!.url}`)).arrayBuffer()), jpg3);

  // 3. Error cases
  const missingRes = await fetch(`${h.baseUrl}/api/listings/nonexistent/template`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(missingRes.status, 404);

  const emptyPhotosRes = await fetch(`${h.baseUrl}/api/listings/${encodeURIComponent(source.id)}/template`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ keepPhotos: [] }),
  });
  assert.equal(emptyPhotosRes.status, 400);

  // 4. Web UI exposes template tab & action
  const js = await (await fetch(`${h.baseUrl}/app.js`)).text();
  assert.match(js, /From Template/);
  assert.match(js, /Use as Template/);
  assert.match(js, /function renderCreateTemplateForm/);
});
