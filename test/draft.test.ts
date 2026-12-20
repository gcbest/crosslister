import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanTitle, createPrompt, OpencodeDraftWriter, parseCondition, parseShipping, validateDraft } from '../src/draft.ts';
import { findJsonObjects } from '../src/json.ts';
import type { OpencodeRequest, OpencodeRunner } from '../src/opencode.ts';
import { DRAFT } from './helpers.ts';

function runner(text: string) {
  const requests: OpencodeRequest[] = [];
  const fake: OpencodeRunner = { run: async (request) => (requests.push(request), { text, completedTools: [] }) };
  return { writer: new OpencodeDraftWriter(fake, { model: 'a/b', timeoutMs: 1000 }), requests };
}

test('finds JSON in fences, in prose, and next to stray braces', () => {
  assert.deepEqual(findJsonObjects('```json\n{"a":1}\n```'), [{ a: 1 }]);
  assert.deepEqual(findJsonObjects('Sure {not json}. Here: {"a":{"b":"}{\\""}} done {'), [{ a: { b: '}{"' } }]);
  assert.deepEqual(findJsonObjects('{"a":1} then {"b":2}'), [{ a: 1 }, { b: 2 }]);
  assert.deepEqual(findJsonObjects('none'), []);
});

test('creates a draft from fenced JSON, attaching the photos and note', async () => {
  const { writer, requests } = runner(`Here you go:\n\`\`\`json\n${JSON.stringify(DRAFT)}\n\`\`\``);
  assert.deepEqual(await writer.create(['/p/1.jpg', '/p/2.jpg'], '$45, "scuffed"'), DRAFT);
  assert.deepEqual(requests[0]!.files, ['/p/1.jpg', '/p/2.jpg']);
  assert.equal(requests[0]!.agent, 'crosslister-draft');
  assert.equal(requests[0]!.model, 'a/b');
  assert.ok(requests[0]!.prompt.includes('$45, \\"scuffed\\"'));
});

test('uses the last usable object when the model shows its work', async () => {
  const { writer } = runner(`{"title":"half"} and finally ${JSON.stringify(DRAFT)}`);
  assert.equal((await writer.create([], '')).title, DRAFT.title);
});

test('revises the current draft', async () => {
  const { writer, requests } = runner(JSON.stringify({ ...DRAFT, price: 30 }));
  assert.equal((await writer.revise(DRAFT, 'cheaper')).price, 30);
  assert.ok(requests[0]!.prompt.includes(DRAFT.title) && requests[0]!.prompt.includes('cheaper'));
  assert.deepEqual(requests[0]!.files, []);
  await writer.revise(DRAFT, 'note the scuff shown here', ['/p/03-scuff.jpg']);
  assert.deepEqual(requests[1]!.files, ['/p/03-scuff.jpg']);
  assert.match(requests[1]!.prompt, /New photos of the item are attached/);
  await writer.revise({ ...DRAFT, platformPrices: { ebay: 48 } }, 'shorter');
  assert.doesNotMatch(requests[2]!.prompt, /platformPrices|48/);
});

test('a model without vision gets a useful error', async () => {
  await assert.rejects(runner('{"error":"cannot see photos"}').writer.create(['/p.jpg'], ''), /OPENCODE_DRAFT_MODEL/);
  await assert.rejects(runner("I can't read images").writer.create(['/p.jpg'], ''), /OPENCODE_DRAFT_MODEL/);
  await assert.rejects(runner('{"error":"not an edit"}').writer.revise(DRAFT, 'thanks'), /not an edit/);
});

test('titles are cut to 80 characters at a word', () => {
  const title = cleanTitle(`  ${'word '.repeat(30)}`);
  assert.ok(title.length <= 80 && title.endsWith('word'));
  assert.equal(cleanTitle('x'.repeat(100)).length, 80);
  assert.equal(cleanTitle('a\n b'), 'a b');
  assert.equal(cleanTitle(`${'a'.repeat(80)} b`), 'a'.repeat(80));
});

test('validation coerces close values', () => {
  const draft = validateDraft({ ...DRAFT, price: '$1,045.50', condition: 'Pre-owned - Very Good', shippingTier: 'Large', brand: null, flaws: 'None' });
  assert.equal(draft.price, 1045.5);
  assert.equal(draft.condition, 'Like New');
  assert.equal(draft.shippingTier, 'heavy');
  assert.equal('brand' in draft || 'flaws' in draft, false);
  assert.equal(parseCondition('brand new'), 'New');
  assert.equal(parseShipping('small (under 1 lb)'), 'small');
  assert.equal(parseShipping('medium (1-5 lb)'), 'medium');
  assert.equal(parseShipping('heavy (over 5 lb)'), 'heavy');
  assert.equal(validateDraft({ ...DRAFT, shippingTier: 'small (under 1 lb)' }).shippingTier, 'small');
  assert.match(createPrompt(''), /"shippingTier": "small \| medium \| heavy"/);
});

test('validation rejects what it cannot fix', () => {
  const bad: [string, unknown, RegExp][] = [
    ['price', 0, /price/], ['price', -5, /price/], ['price', 'free', /price/], ['price', null, /price/],
    ['title', ' ', /title/], ['description', '', /description/], ['condition', 'weird', /condition/],
    ['categoryHint', undefined, /categoryHint/], ['shippingTier', 'drone', /shippingTier/],
  ];
  for (const [field, value, pattern] of bad) assert.throws(() => validateDraft({ ...DRAFT, [field]: value }), pattern, `${field}=${String(value)}`);
});
