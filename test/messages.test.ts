import assert from 'node:assert/strict';
import { test } from 'node:test';
import { draftMessage, MAX_STATUS_LENGTH, statusMessage } from '../src/messages.ts';
import { DRAFT, makeListing, platform, SOLD_COMP } from './helpers.ts';

const many = (count: number, detail = '') =>
  Array.from({ length: count }, (_, i) =>
    makeListing({ id: `l${i}`, draft: { ...DRAFT, title: `Item number ${i}` }, platforms: { ebay: platform('error', { detail }), mercari: platform('published') } }),
  );

test('a short status is shown in full', () => {
  const text = statusMessage(many(3), 2);
  assert.match(text, /^3 tracked:/);
  for (let i = 0; i < 3; i += 1) assert.match(text, new RegExp(`Item number ${i}\\b`));
  assert.doesNotMatch(text, /more/);
  assert.match(text, /Browser jobs waiting or running: 2$/);
  // A status that fits exactly within maxLength is not truncated to reserve room for "…and N more".
  assert.equal(statusMessage(many(3), 2, text.length), text);
});

test('a long status stays within the length limit and says how many were left out', () => {
  const text = statusMessage(many(80), 1);
  assert.ok(text.length <= MAX_STATUS_LENGTH, String(text.length));
  assert.match(text, /^80 tracked:/);
  const shown = (text.match(/Item number \d+/g) ?? []).length;
  assert.ok(shown > 0 && shown < 80);
  assert.match(text, new RegExp(`…and ${80 - shown} more\\n\\nBrowser jobs waiting or running: 1$`));
  assert.match(text, /Mercari: live[^\n]*\n\n…and/, 'the last listing shown is complete');
});

test('a single huge listing is cut to fit', () => {
  const text = statusMessage(many(2, 'x'.repeat(5000)), 0, 1000);
  assert.ok(text.length <= 1000, String(text.length));
  assert.match(text, /…\n\n…and 1 more$/);
});

test('draftMessage displays the eBay comp link when a comp was used', () => {
  const withComp = draftMessage(DRAFT, 'draft', 'Draft', undefined, ['ebay', 'mercari'], SOLD_COMP);
  assert.match(withComp, /eBay comp: Patagonia Better Sweater 1\/4 Zip Fleece Jacket Mens Navy L \(\$48 sold, 2026-12-18, Good\) https:\/\/www\.ebay\.com\/itm\/999999999999/);
  const withoutComp = draftMessage(DRAFT, 'draft', 'Draft', undefined, ['ebay', 'mercari']);
  assert.doesNotMatch(withoutComp, /eBay comp:/);
});
