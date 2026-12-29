import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  cleanTitle,
  createFromCandidatesPrompt,
  createPrompt,
  formatEbayDescriptionHtml,
  normalizeDescriptionText,
  OpencodeDraftWriter,
  parseCondition,
  parseShipping,
  revisePrompt,
  validateDraft,
  validateDraftWithSelection,
} from '../src/draft.ts';
import { findJsonObjects } from '../src/json.ts';
import { OpencodeShutdownError } from '../src/opencode.ts';
import type { OpencodeRequest, OpencodeRunner } from '../src/opencode.ts';
import { DRAFT, SOLD_COMP } from './helpers.ts';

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

const { flaws: draftFlaws, ...draftBase } = DRAFT;
const EXPECTED_DRAFT = { ...draftBase, description: `${DRAFT.description}\n\n${draftFlaws}` };

test('creates a draft from fenced JSON, attaching the photos and note', async () => {
  const { writer, requests } = runner(`Here you go:\n\`\`\`json\n${JSON.stringify(DRAFT)}\n\`\`\``);
  assert.deepEqual(await writer.create(['/p/1.jpg', '/p/2.jpg'], '$45, "scuffed"'), EXPECTED_DRAFT);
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
  assert.equal(validateDraft({ ...DRAFT, description: '' }).description, DRAFT.flaws);
  assert.equal(validateDraft({ ...DRAFT, description: undefined }).description, DRAFT.flaws);
  assert.equal(validateDraft({ ...DRAFT, description: '', flaws: undefined }).description, '');
  assert.match(createPrompt(''), /"shippingTier": "small \| medium \| heavy"/);
  assert.match(createPrompt(''), /"description":/);
  assert.match(createPrompt(''), /refrain from listing or inventorying the items/i);
  assert.match(createFromCandidatesPrompt('', ['ebay'], [SOLD_COMP]), /refrain from listing or inventorying the items/i);
  assert.match(revisePrompt(DRAFT, 'update price'), /do not list items shown in the photos/i);
  assert.doesNotMatch(createPrompt(''), /"flaws":/);
});

test('validation rejects what it cannot fix', () => {
  const bad: [string, unknown, RegExp][] = [
    ['price', 0, /price/], ['price', -5, /price/], ['price', 'free', /price/], ['price', null, /price/],
    ['title', ' ', /title/], ['condition', 'weird', /condition/],
    ['categoryHint', undefined, /categoryHint/], ['shippingTier', 'drone', /shippingTier/],
  ];
  for (const [field, value, pattern] of bad) assert.throws(() => validateDraft({ ...DRAFT, [field]: value }), pattern, `${field}=${String(value)}`);
});

test('escalates through configured draft models until one succeeds', async () => {
  const attempted: (string | undefined)[] = [];
  const logs: string[] = [];
  const fake: OpencodeRunner = {
    run: async (request) => {
      attempted.push(request.model);
      if (request.model === 'google/free') throw new Error('429 rate limited');
      if (request.model === 'opencode/free') return { text: '{"error":"cannot see photos"}', completedTools: [] };
      return { text: JSON.stringify(DRAFT), completedTools: [] };
    },
  };
  const writer = new OpencodeDraftWriter(fake, {
    models: ['google/free', 'opencode/free', 'opencode/paid'],
    timeoutMs: 1000,
    log: (message) => logs.push(message),
  });
  assert.deepEqual(await writer.create(['/p/1.jpg'], ''), EXPECTED_DRAFT);
  assert.deepEqual(attempted, ['google/free', 'opencode/free', 'opencode/paid']);
  assert.equal(logs.length, 2);
  assert.match(logs[0]!, /google\/free failed \(429 rate limited\); escalating to opencode\/free/);
  assert.match(logs[1]!, /opencode\/free failed \(cannot see photos\); escalating to opencode\/paid/);
});

test('escalation stops on shutdown or non-edit revise response, and summarizes when all models fail', async () => {
  const attempted: (string | undefined)[] = [];
  const shutdownRunner: OpencodeRunner = {
    run: async (request) => {
      attempted.push(request.model);
      throw new OpencodeShutdownError('stopping');
    },
  };
  await assert.rejects(
    new OpencodeDraftWriter(shutdownRunner, { models: ['m/1', 'm/2'], timeoutMs: 1000 }).create(['/p/1.jpg'], ''),
    OpencodeShutdownError,
  );
  assert.deepEqual(attempted, ['m/1']);

  const reviseAttempted: (string | undefined)[] = [];
  const notAnEditRunner: OpencodeRunner = {
    run: async (request) => {
      reviseAttempted.push(request.model);
      return { text: '{"error":"not an edit"}', completedTools: [] };
    },
  };
  await assert.rejects(
    new OpencodeDraftWriter(notAnEditRunner, { models: ['m/1', 'm/2'], timeoutMs: 1000 }).revise(DRAFT, 'thanks'),
    /not an edit/,
  );
  assert.deepEqual(reviseAttempted, ['m/1']);

  const allFailRunner: OpencodeRunner = {
    run: async (request) => {
      throw new Error(`${request.model} down`);
    },
  };
  await assert.rejects(
    new OpencodeDraftWriter(allFailRunner, { models: ['m/1', 'm/2'], timeoutMs: 1000 }).create(['/p/1.jpg'], ''),
    /All draft models failed \(m\/1: m\/1 down -> m\/2: m\/2 down\)/,
  );
});

test('createPrompt and writer incorporate an eBay sold comp without leaking its URL', async () => {
  const prompt = createPrompt('minor pilling', ['mercari', 'etsy'], SOLD_COMP);
  assert.match(prompt, /Comparable recently sold eBay listing/);
  assert.match(prompt, /"soldPriceUsd": 48/);
  assert.match(prompt, /Patagonia Better Sweater 1\/4 Zip Fleece Jacket Mens Navy L/);
  assert.match(prompt, /Mercari and Etsy/);
  assert.match(prompt, /seller's note still wins/);
  assert.match(prompt, /Never mention eBay, comparable listings, or URLs/);
  assert.doesNotMatch(prompt, /999999999999/, 'comp URL and item ID are omitted so they are not pasted into descriptions');

  const { writer, requests } = runner(JSON.stringify({ ...DRAFT, price: 46 }));
  const draft = await writer.create(['/p/1.jpg'], 'minor pilling', SOLD_COMP, ['mercari', 'etsy']);
  assert.equal(draft.price, 46);
  assert.equal(requests[0]!.title, 'crosslister: draft with comp');
  assert.match(requests[0]!.prompt, /Comparable recently sold eBay listing/);
  assert.match(requests[0]!.prompt, /Mercari and Etsy/);
});

test('createFromCandidates lets the vision model pick the best matching verified comp without leaking URLs', async () => {
  const secondComp = {
    ...SOLD_COMP,
    url: 'https://www.ebay.com/itm/888888888888',
    platformItemId: '888888888888',
    title: 'Patagonia Better Sweater Quarter Zip Navy',
    price: 42,
  };
  const candidates = [SOLD_COMP, secondComp];
  const prompt = createFromCandidatesPrompt('', ['ebay', 'mercari'], candidates);
  assert.match(prompt, /Candidate recently sold eBay listings/);
  assert.match(prompt, /"compNumber": 2/);
  assert.match(prompt, /"selectedComp"/);
  assert.doesNotMatch(prompt, /999999999999|888888888888/);

  assert.equal(validateDraftWithSelection({ ...DRAFT, selectedComp: 2 }, candidates).comp?.url, secondComp.url);
  assert.equal(validateDraftWithSelection({ ...DRAFT, selectedComp: null }, candidates).comp, undefined);
  assert.equal(validateDraftWithSelection({ ...DRAFT, selectedComp: 99 }, candidates).comp, undefined);

  const { writer } = runner(JSON.stringify({ ...DRAFT, price: 42, selectedComp: 2 }));
  const picked = await writer.createFromCandidates(['/p/1.jpg'], '', candidates, ['ebay', 'mercari']);
  assert.equal(picked.draft.price, 42);
  assert.deepEqual(picked.comp, secondComp);
});

test('normalizeDescriptionText and formatEbayDescriptionHtml prevent <div> and &nbsp; artifacts', () => {
  const messy =
    'Pre-owned with play wear (see photos). \r\n\r\n\r\n  Tested  and\u00a0works. Batteries not included. \n\nArts & Crafts <set> > 3 pcs.  ';
  assert.equal(
    normalizeDescriptionText(messy),
    'Pre-owned with play wear (see photos).\n\nTested and works. Batteries not included.\n\nArts & Crafts <set> > 3 pcs.',
  );
  const html = formatEbayDescriptionHtml(messy);
  assert.equal(
    html,
    'Pre-owned with play wear (see photos).<br><br>Tested and works. Batteries not included.<br><br>Arts &amp; Crafts &lt;set&gt; &gt; 3 pcs.',
  );
  assert.doesNotMatch(html, /<div|&nbsp;/i);
  assert.equal(formatEbayDescriptionHtml('Single  line\u00a0only. '), 'Single line only.');
  assert.equal(formatEbayDescriptionHtml('  \n\u00a0  '), '');
});
