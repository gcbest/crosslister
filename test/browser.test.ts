import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { OpencodeBrowser } from '../src/browser.ts';
import { OpencodeError, OpencodeShutdownError, OpencodeTimeoutError } from '../src/opencode.ts';
import type { OpencodeRequest, OpencodeRunner } from '../src/opencode.ts';
import { DRAFT, makeListing, platform, tempDir } from './helpers.ts';

function browser(reply: string | Error, tools = ['browse_navigate'], onRun: (request: OpencodeRequest) => void = () => {}) {
  const requests: OpencodeRequest[] = [];
  const runner: OpencodeRunner = {
    run: async (request) => {
      requests.push(request);
      onRun(request);
      if (reply instanceof Error) throw reply;
      return { text: reply, completedTools: tools };
    },
  };
  return { agent: new OpencodeBrowser(runner, { timeoutMs: 1000 }), requests };
}
const json = (value: unknown) => `Done.\n\`\`\`json\n${JSON.stringify(value)}\n\`\`\``;
const fresh = (extra = {}) => makeListing({ platforms: { ebay: platform('pending'), mercari: platform('pending') }, ...extra });

test('publish stages photos in a temp folder, in order, and cleans up', async (t) => {
  const directory = tempDir(t);
  const photos = ['01-a.jpg', '02-b.jpg'].map((name) => path.join(directory, name));
  for (const photo of photos) {
    writeFileSync(photo, photo);
    if (process.platform !== 'win32') chmodSync(photo, 0o666);
  }
  let staged: string[] = [];
  const { agent, requests } = browser(json({ status: 'published', url: 'https://www.ebay.com/itm/cool-mug/123456789012?x=1', platformItemId: 'wrong' }), ['browse_upload'], (request) => {
    staged = [...request.prompt.matchAll(/^- (\/.*\.jpg)$/gm)].map((match) => match[1]!);
    assert.deepEqual(staged.map((file) => path.basename(file)), ['01-a.jpg', '02-b.jpg']);
    assert.equal(readFileSync(staged[0]!, 'utf8'), photos[0]);
    assert.notEqual(path.dirname(staged[0]!), directory);
    if (process.platform !== 'win32') {
      const canonicalTmp = realpathSync('/tmp');
      for (const file of staged) {
        assert.ok(file.startsWith(`${canonicalTmp}${path.sep}`), `expected ${file} under ${canonicalTmp}`);
        assert.equal(statSync(file).mode & 0o022, 0, 'staged file must not be group/world-writable');
      }
    }
  });
  const result = await agent.publish(fresh({ photos }), 'ebay', 'live');
  assert.equal(result.status, 'published');
  assert.equal(result.platformItemId, '123456789012');
  assert.equal(requests[0]!.agent, 'crosslister-browser');
  assert.ok(staged.every((file) => !existsSync(file)));
});

test('prompts carry mode, data, and the stop-at-security-gates rule', async () => {
  const { agent, requests } = browser(json({ status: 'draft' }));
  await agent.publish(fresh(), 'mercari', 'draft');
  await agent.publish(fresh(), 'ebay', 'live');
  await agent.checkSales('ebay');
  await agent.delist(makeListing(), 'mercari');
  const [draft, live, sales, delist] = requests.map((request) => request.prompt);
  assert.match(draft!, /Do NOT publish/);
  assert.match(live!, /Publish it live/);
  assert.match(delist!, /m22222222222/);
  for (const prompt of [draft, live, sales, delist]) assert.match(prompt!, /CAPTCHA[\s\S]*STOP at once[\s\S]*leave that tab open[\s\S]*needs_human/);
  assert.doesNotMatch(live!, /earlier attempt/);
});

test('a second attempt is told to look for what the first one left', async () => {
  const { agent, requests } = browser(json({ status: 'published' }));
  await agent.publish(makeListing({ platforms: { ebay: platform('publishing', { attempts: 2 }), mercari: platform('pending') } }), 'ebay', 'live');
  assert.match(requests[0]!.prompt, /earlier attempt[\s\S]*Never create a duplicate/);
});

test('NEEDS_HUMAN is recognized in JSON or bare text', async () => {
  for (const reply of [json({ status: 'NEEDS_HUMAN', error: 'CAPTCHA shown' }), 'NEEDS_HUMAN: CAPTCHA shown']) {
    const { agent } = browser(reply, []);
    for (const result of [await agent.publish(fresh(), 'ebay', 'live'), await agent.checkSales('ebay'), await agent.delist(makeListing(), 'ebay')]) {
      assert.equal(result.status, 'needs_human');
      assert.match(result.detail!, /CAPTCHA/);
    }
  }
});

test('success without any browser activity is not believed', async () => {
  for (const status of ['published', 'draft']) assert.match((await browser(json({ status }), []).agent.publish(fresh(), 'ebay', 'live')).detail!, /OpenCode Browse/);
  assert.equal((await browser(json({ status: 'ok', items: [] }), ['skill']).agent.checkSales('ebay')).status, 'error');
  assert.equal((await browser(json({ status: 'delisted' }), []).agent.delist(makeListing(), 'ebay')).status, 'error');
});

test('timeouts on changes need a human; other failures are errors', async () => {
  const timeout = browser(new OpencodeTimeoutError('timed out')).agent;
  assert.equal((await timeout.publish(fresh(), 'ebay', 'live')).status, 'needs_human');
  assert.equal((await timeout.delist(makeListing(), 'ebay')).status, 'needs_human');
  assert.equal((await timeout.checkSales('ebay')).status, 'error');
  assert.deepEqual(await browser(new OpencodeError('no model')).agent.publish(fresh(), 'ebay', 'live'), { status: 'error', detail: 'no model' });
  assert.equal((await browser('gibberish', []).agent.publish(fresh(), 'ebay', 'live')).status, 'error');
  assert.equal((await browser(json({ status: 'great' })).agent.delist(makeListing(), 'ebay')).status, 'error');
});

test('a run that may have changed the site needs a human; one that never reached the browser is retryable', async () => {
  const halfDone = /check the site before retrying/;
  const cases: { error: Error; status: 'needs_human' | 'error' }[] = [
    { error: new OpencodeShutdownError('shutting down'), status: 'needs_human' },
    { error: new OpencodeShutdownError('shutting down', []), status: 'needs_human' },
    { error: new OpencodeError('opencode: Model unavailable', ['browse_navigate', 'browse_click']), status: 'needs_human' },
    { error: new OpencodeError('opencode exited with code 1', ['skill']), status: 'error' },
    { error: new OpencodeError('opencode not found at "opencode" (set OPENCODE_BIN)'), status: 'error' },
    { error: new OpencodeError('opencode: API error'), status: 'error' },
  ];
  for (const { error, status } of cases) {
    const { agent } = browser(error);
    for (const result of [await agent.publish(fresh(), 'ebay', 'live'), await agent.update(makeListing(), 'ebay', []), await agent.delist(makeListing(), 'ebay')]) {
      assert.equal(result.status, status, error.message);
      if (status === 'needs_human') assert.match(result.detail!, halfDone);
      else assert.doesNotMatch(result.detail!, halfDone);
    }
    // A sale check changes nothing, so it is always just an error.
    assert.equal((await agent.checkSales('ebay')).status, 'error');
  }

  // An unreadable reply after real browser steps may hide a half-done change.
  const unreadable = browser('I clicked around and then got confused', ['browse_navigate']).agent;
  const delist = await unreadable.delist(makeListing(), 'ebay');
  assert.equal(delist.status, 'needs_human');
  assert.match(delist.detail!, /Unreadable reply[\s\S]*check the site/);
  assert.equal((await unreadable.publish(fresh(), 'ebay', 'live')).status, 'needs_human');
  assert.equal((await unreadable.checkSales('ebay')).status, 'error');
  assert.equal((await browser('confused', []).agent.delist(makeListing(), 'ebay')).status, 'error');
});

test('links to other sites and made-up IDs are dropped', async () => {
  const { agent } = browser(json({ status: 'published', url: 'https://ebay.com.evil.test/itm/123456789012', platformItemId: 'n/a yet' }));
  const result = await agent.publish(fresh(), 'ebay', 'live');
  assert.equal(result.status, 'published');
  assert.equal(result.url, undefined);
  assert.equal(result.platformItemId, undefined);
});

test('publishing live when a draft was asked for is recorded honestly', async () => {
  const result = await browser(json({ status: 'published' })).agent.publish(fresh(), 'ebay', 'draft');
  assert.equal(result.status, 'published');
  assert.match(result.detail!, /Asked for a draft/);
});

test('sales are parsed and bad rows skipped', async () => {
  const items = [{ title: 'Mug', url: 'https://www.ebay.com/itm/123456789012', platformItemId: 123456789012, soldAt: '2026-11-02' }, { url: 'x' }, null, 'text'];
  const result = await browser(json({ status: 'ok', items, notes: null })).agent.checkSales('ebay');
  assert.deepEqual(result.items, [{ title: 'Mug', url: 'https://www.ebay.com/itm/123456789012', platformItemId: '123456789012', soldAt: '2026-11-02' }]);
  assert.equal((await browser(json({ status: 'ok' })).agent.checkSales('ebay')).status, 'error');
});

test('update stages new photos, enforces browse proof, and parses outcomes', async (t) => {
  const directory = tempDir(t);
  const extra = path.join(directory, '03-tag.jpg');
  writeFileSync(extra, 'tag-bytes');
  let staged: string[] = [];
  const { agent, requests } = browser(json({ status: 'updated', url: 'https://www.ebay.com/itm/111111111111' }), ['browse_click'], (request) => {
    staged = [...request.prompt.matchAll(/^- (\/.*\.jpg)$/gm)].map((match) => match[1]!);
    assert.deepEqual(staged.map((file) => path.basename(file)), ['03-tag.jpg']);
    assert.equal(readFileSync(staged[0]!, 'utf8'), 'tag-bytes');
  });
  const live = await agent.update(makeListing(), 'ebay', [extra]);
  assert.equal(live.status, 'updated');
  assert.match(requests[0]!.prompt, /Never create a duplicate/);
  assert.match(requests[0]!.prompt, /Save\/update the live listing/);
  assert.ok(!existsSync(staged[0]!));

  const draftPrompt = browser(json({ status: 'updated' }));
  await draftPrompt.agent.update(makeListing({ platforms: { ebay: platform('draft'), mercari: platform('draft') } }), 'mercari', []);
  assert.match(draftPrompt.requests[0]!.prompt, /Do NOT publish it live/);
  assert.match(draftPrompt.requests[0]!.prompt, /Do not remove or re-upload existing photos/);

  assert.equal((await browser(json({ status: 'updated' }), []).agent.update(makeListing(), 'ebay', [])).status, 'error');
  assert.equal((await browser(new OpencodeTimeoutError('timed out')).agent.update(makeListing(), 'ebay', [])).status, 'needs_human');
  assert.equal((await browser(json({ status: 'sold' })).agent.update(makeListing(), 'ebay', [])).status, 'sold');
  assert.equal((await browser(json({ status: 'already_gone' })).agent.update(makeListing(), 'ebay', [])).status, 'already_gone');
});

test('each site is given one price', async () => {
  const { agent, requests } = browser(json({ status: 'draft' }));
  const listing = fresh({ draft: { ...DRAFT, platformPrices: { ebay: 48.5 } } });
  await agent.publish(listing, 'ebay', 'draft');
  await agent.publish(listing, 'mercari', 'draft');
  await agent.update(listing, 'ebay', []);
  await agent.update(listing, 'mercari', []);
  await agent.delist(listing, 'ebay');
  const [ebay, mercari, ebayUpdate, mercariUpdate, delist] = requests.map((request) => request.prompt);
  assert.match(ebay!, /"price": 48\.5,[\s\S]*Fixed price \(no auction\) of 48\.5 USD/);
  assert.match(mercari!, /"price": 45,[\s\S]*Fixed price \(no auction\) of 45 USD/);
  assert.match(ebayUpdate!, /"price": 48\.5,[\s\S]*price \(48\.5 USD\)/);
  assert.match(mercariUpdate!, /"price": 45,[\s\S]*price \(45 USD\)/);
  assert.match(delist!, /"price": 48\.5/);
  for (const prompt of requests.map((request) => request.prompt)) assert.doesNotMatch(prompt, /platformPrices/);
});

test('a photo sync hands over the full list in order', async (t) => {
  const directory = tempDir(t);
  const photos = ['03-c.jpg', '01-a.jpg'].map((name) => path.join(directory, name));
  for (const photo of photos) writeFileSync(photo, photo);
  const { agent, requests } = browser(json({ status: 'updated' }), ['browse_upload']);
  assert.equal((await agent.update(makeListing({ photos }), 'ebay', photos, 'replace')).status, 'updated');
  const { prompt } = requests[0]!;
  assert.match(prompt, /complete set of photos, in order[\s\S]*03-c\.jpg\n- .*01-a\.jpg[\s\S]*Replace the photos: remove the ones there now/);
  assert.doesNotMatch(prompt, /append to existing|Do not remove/);

  await agent.update(makeListing({ photos }), 'ebay', [photos[1]!], 'append');
  assert.match(requests[1]!.prompt, /append to existing photos/);
  assert.doesNotMatch(requests[1]!.prompt, /Replace the photos/);

  await agent.publish(makeListing({ photos, platforms: { ebay: platform('publishing', { attempts: 2, photosDirty: true }), mercari: platform('pending') } }), 'ebay', 'live');
  assert.match(requests[2]!.prompt, /photos are out of date: make them match the list below exactly/);
});
