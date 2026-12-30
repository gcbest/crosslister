import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyDraftEdits, applyPhotoChanges, applyPriceChanges, parseChannelCommand, parseThreadCommand } from '../src/commands.ts';
import type { ThreadCommand } from '../src/commands.ts';
import type { Draft } from '../src/types.ts';
import { DRAFT } from './helpers.ts';

const edit = (text: string) => {
  const command = parseThreadCommand(text);
  assert.equal(command.kind, 'edit', text);
  return command as Extract<ThreadCommand, { kind: 'edit' }>;
};

test('go variants', () => {
  for (const text of ['go', 'Go!', 'yes', 'Y', ' yes. ']) assert.deepEqual(edit(text).go, {}, text);
  assert.deepEqual(edit('go live').go, { mode: 'live' });
  assert.deepEqual(edit('Go Draft').go, { mode: 'draft' });
  assert.deepEqual(edit('go ebay etsy').go, { platforms: ['ebay', 'etsy'] });
  assert.deepEqual(edit('go live ebay and mercari').go, { mode: 'live', platforms: ['ebay', 'mercari'] });
  assert.deepEqual(edit('go to ebay & etsy draft').go, { mode: 'draft', platforms: ['ebay', 'etsy'] });
  assert.equal(edit('go ahead and make it blue').go, undefined);
});

test('simple commands', () => {
  assert.deepEqual(parseThreadCommand('cancel'), { kind: 'cancel' });
  assert.deepEqual(parseThreadCommand('Retry'), { kind: 'retry' });
  assert.deepEqual(parseThreadCommand('delist'), { kind: 'delist' });
  assert.deepEqual(parseThreadCommand('sold'), { kind: 'sold' });
  assert.deepEqual(parseThreadCommand('sold ebay'), { kind: 'sold', platform: 'ebay' });
  assert.deepEqual(parseThreadCommand('Sold on Mercari!'), { kind: 'sold', platform: 'mercari' });
  assert.deepEqual(parseThreadCommand('status'), { kind: 'status' });
  assert.deepEqual(parseThreadCommand('check sales'), { kind: 'check_sales' });
  assert.deepEqual(parseThreadCommand('sync'), { kind: 'sync_status' });
  assert.deepEqual(parseThreadCommand('sync status'), { kind: 'sync_status' });
  assert.deepEqual(parseThreadCommand('sync listings'), { kind: 'sync_status' });
  assert.deepEqual(parseThreadCommand('live https://www.mercari.com/us/item/m1/'), { kind: 'live', platform: 'mercari', url: 'https://www.mercari.com/us/item/m1/' });
});

test('channel commands', () => {
  assert.equal(parseChannelCommand('Check sales'), 'check_sales');
  assert.equal(parseChannelCommand('sync'), 'sync_status');
  assert.equal(parseChannelCommand('Sync Status'), 'sync_status');
  assert.equal(parseChannelCommand('sync listings'), 'sync_status');
  assert.equal(parseChannelCommand('status'), 'status');
  assert.equal(parseChannelCommand('list'), 'status');
  assert.equal(parseChannelCommand('listen to this'), null);
});

test('single edits', () => {
  for (const text of ['price 40', '$40', 'price $40', 'price: 40', 'price to 40', 'Price = $40.00']) assert.deepEqual(edit(text).edits, { price: 40 }, text);
  assert.deepEqual(edit('price 1,200.50').edits, { price: 1200.5 });
  assert.deepEqual(edit('condition good').edits, { condition: 'Good' });
  assert.deepEqual(edit('condition like new').edits, { condition: 'Like New' });
  assert.deepEqual(edit('shipping small').edits, { shippingTier: 'small' });
  assert.deepEqual(edit('title Blue & Red Mug').edits, { title: 'Blue & Red Mug' });
  assert.deepEqual(edit('brand Nike').edits, { brand: 'Nike' });
  assert.deepEqual(edit('category Men > Shoes').edits, { categoryHint: 'Men > Shoes' });
  assert.deepEqual(edit('flaws small stain').edits, { flaws: 'small stain' });
  assert.deepEqual(edit('flaws none').clear, ['flaws']);
});

test('chained edits', () => {
  assert.deepEqual(edit('price 40, go'), { kind: 'edit', edits: { price: 40 }, clear: [], errors: [], freeform: '', go: {} });
  const all = edit('price 40, shipping heavy, go live');
  assert.deepEqual(all.edits, { price: 40, shippingTier: 'heavy' });
  assert.deepEqual(all.go, { mode: 'live' });
  assert.deepEqual(edit('$35\ntitle New title\ncondition fair').edits, { price: 35, title: 'New title', condition: 'Fair' });
});

test('commas inside free text stay in the text', () => {
  const command = edit('description Soft, warm, barely worn, price 40, go');
  assert.equal(command.edits.description, 'Soft, warm, barely worn');
  assert.equal(command.edits.price, 40);
  assert.deepEqual(command.go, {});
  assert.equal(edit('description Great shape, condition is better than it looks').edits.description, 'Great shape, condition is better than it looks');
  assert.equal(edit('title Nike Hoodie, Size M').edits.title, 'Nike Hoodie, Size M');
});

test('bad values are reported, not applied', () => {
  for (const text of ['price free', 'price 0', 'condition amazing', 'shipping drone']) {
    const command = edit(text);
    assert.equal(command.errors.length, 1, text);
    assert.deepEqual(command.edits, {});
  }
});

test('anything else becomes freeform text', () => {
  assert.equal(edit('make the title punchier').freeform, 'make the title punchier');
  const mixed = edit('price 40, mention it comes with a case');
  assert.deepEqual(mixed.edits, { price: 40 });
  assert.equal(mixed.freeform, 'mention it comes with a case');
});

test('update variants and chained updates', () => {
  assert.deepEqual(edit('update').update, {});
  assert.deepEqual(edit('Update!').update, {});
  assert.deepEqual(edit('update ebay').update, { platform: 'ebay' });
  assert.deepEqual(edit('update on mercari').update, { platform: 'mercari' });
  assert.deepEqual(edit('update both').update, {});
  const chained = edit('price 35, flaws tiny scratch, update mercari');
  assert.deepEqual(chained.edits, { price: 35, flaws: 'tiny scratch' });
  assert.deepEqual(chained.update, { platform: 'mercari' });
  assert.equal(chained.freeform, '');
  const aiUpdate = edit('update mention original box included');
  assert.deepEqual(aiUpdate.update, {});
  assert.equal(aiUpdate.freeform, 'mention original box included');
});

test('per-site prices', () => {
  assert.deepEqual(edit('price ebay 48, price mercari 42').prices, [
    { kind: 'set', platform: 'ebay', price: 48 },
    { kind: 'set', platform: 'mercari', price: 42 },
  ]);
  for (const text of ['ebay $48', 'price ebay $48', 'Price eBay: 48', 'ebay price 48', 'price ebay to 48', 'ebay 48']) {
    assert.deepEqual(edit(text).prices, [{ kind: 'set', platform: 'ebay', price: 48 }], text);
  }
  const chained = edit('ebay $1,200.50, mercari $42, go live');
  assert.deepEqual(chained.prices?.map((change) => change.kind === 'set' && change.price), [1200.5, 42]);
  assert.deepEqual(chained.go, { mode: 'live' });
  assert.equal(chained.freeform, '');
  for (const text of ['price ebay free', 'price mercari 0', 'ebay $0']) {
    assert.equal(edit(text).errors.length, 1, text);
    assert.equal(edit(text).prices, undefined, text);
  }
  assert.equal(edit('description Same as on ebay, ebay price was higher').edits.description, 'Same as on ebay, ebay price was higher');
  assert.equal(edit('mention the ebay listing').freeform, 'mention the ebay listing');
});

test('price drops', () => {
  for (const text of ['drop 5', 'drop $5', 'Drop by $5.', 'price drop 5', 'drop price by 5']) {
    assert.deepEqual(edit(text).prices, [{ kind: 'drop', amount: 5, unit: '$' }], text);
  }
  assert.deepEqual(edit('drop 10%, update'), { kind: 'edit', edits: {}, clear: [], errors: [], freeform: '', prices: [{ kind: 'drop', amount: 10, unit: '%' }], update: {} });
  assert.deepEqual(edit('drop ebay 5, drop mercari 10%').prices, [
    { kind: 'drop', platform: 'ebay', amount: 5, unit: '$' },
    { kind: 'drop', platform: 'mercari', amount: 10, unit: '%' },
  ]);
  assert.deepEqual(edit('title New title, drop $5, go').edits, { title: 'New title' });
  for (const text of ['drop 0', 'drop -5', 'drop 0%', 'drop 100%', 'drop ebay 150%', 'drop 1.2.3']) {
    assert.equal(edit(text).errors.length, 1, text);
    assert.equal(edit(text).prices, undefined, text);
  }
  assert.equal(edit('drop the word vintage').freeform, 'drop the word vintage');
});

test('price changes apply in order', () => {
  const draft = { ...DRAFT, platformPrices: { ebay: 48, mercari: 42 } };
  const prices = (text: string, from: Draft = draft) => {
    const command = edit(text);
    const changes = command.prices ?? [{ kind: 'set' as const, price: command.edits.price! }];
    const { draft: to, errors } = applyPriceChanges(from, changes);
    return [to.price, to.platformPrices, errors.length];
  };
  assert.deepEqual(prices('price 40'), [40, undefined, 0]);
  assert.deepEqual(prices('price ebay 50'), [45, { ebay: 50, mercari: 42 }, 0]);
  assert.deepEqual(prices('price ebay 50, price 40'), [40, undefined, 0]);
  assert.deepEqual(prices('price 40, price ebay 50'), [40, { ebay: 50 }, 0]);
  assert.deepEqual(prices('price 40, drop 10%'), [36, undefined, 0]);
  assert.deepEqual(prices('drop 5'), [40, { ebay: 43, mercari: 37 }, 0]);
  assert.deepEqual(prices('drop 10%'), [40.5, { ebay: 43.2, mercari: 37.8 }, 0]);
  assert.deepEqual(prices('drop ebay $3'), [45, { ebay: 45, mercari: 42 }, 0]);
  assert.deepEqual(prices('drop mercari 10%', DRAFT), [45, { mercari: 40.5 }, 0]);
  assert.deepEqual(prices('drop 42'), [45, { ebay: 48, mercari: 42 }, 1], 'Mercari would be free, so nothing drops');
  assert.deepEqual(prices('drop 45', DRAFT), [45, undefined, 1]);
  assert.deepEqual(prices('drop 99.99%', { ...DRAFT, price: 0.5 }), [0.5, undefined, 1]);
  assert.match(applyPriceChanges(DRAFT, [{ kind: 'drop', platform: 'ebay', amount: 50, unit: '$' }]).errors[0]!, /Cannot drop \$45 on eBay by \$50.*above \$0/);
});

test('photo commands', () => {
  for (const text of ['cover 3', 'cover photo 3', 'Main photo 3', 'set cover #3.']) assert.deepEqual(edit(text).photos, [{ kind: 'cover', photo: 3 }], text);
  for (const text of ['remove photo 2', 'Delete photo #2']) assert.deepEqual(edit(text).photos, [{ kind: 'remove', photo: 2 }], text);
  const chained = edit('cover 3, remove photo 1, price 40, update ebay');
  assert.deepEqual(chained.photos, [{ kind: 'cover', photo: 3 }, { kind: 'remove', photo: 1 }]);
  assert.deepEqual(chained.edits, { price: 40 });
  assert.deepEqual(chained.update, { platform: 'ebay' });
  assert.equal(edit('remove photo of the tag from the description').photos, undefined);
  assert.equal(edit('cover is torn').freeform, 'cover is torn');
});

test('photo changes count from the order before the message', () => {
  const apply = (text: string, photos = ['a', 'b', 'c']) => {
    const result = applyPhotoChanges(photos, edit(text).photos!);
    return [result.photos.join(''), result.errors.length];
  };
  assert.deepEqual(apply('cover 3'), ['cab', 0]);
  assert.deepEqual(apply('cover 1'), ['abc', 0]);
  assert.deepEqual(apply('remove photo 2'), ['ac', 0]);
  assert.deepEqual(apply('remove photo 1, remove photo 2'), ['c', 0]);
  assert.deepEqual(apply('cover 3, remove photo 1'), ['cb', 0]);
  assert.deepEqual(apply('remove photo 2, remove photo 2'), ['abc', 1]);
  assert.deepEqual(apply('remove photo 2, cover 4'), ['abc', 1], 'all or nothing');
  assert.deepEqual(apply('cover 0'), ['abc', 1]);
  assert.deepEqual(apply('remove photo 1', ['a']), ['a', 1]);
  assert.deepEqual(apply('cover 1', []), ['', 1]);
});

test('weight and dimensions commands parse, clear, sync shippingTier, reject invalid values, and stay safe inside free text', () => {
  assert.deepEqual(edit('weight 1 lb 4 oz').edits, { weight: { lbs: 1, oz: 4 } });
  assert.deepEqual(edit('wt 12 oz').edits, { weight: { lbs: 0, oz: 12 } });
  assert.deepEqual(edit('dimensions 12x10x4').edits, { dimensions: { length: 12, width: 10, height: 4 } });
  assert.deepEqual(edit('dims 12.5 x 8 x 3 in').edits, { dimensions: { length: 12.5, width: 8, height: 3 } });
  assert.deepEqual(edit('weight none').clear, ['weight']);
  assert.deepEqual(edit('dimensions none').clear, ['dimensions']);

  // Invalid values report errors without modifying edits
  const badWeight = edit('weight 12');
  assert.equal(badWeight.errors.length, 1);
  assert.deepEqual(badWeight.edits, {});
  const badDims = edit('dimensions 12x10');
  assert.equal(badDims.errors.length, 1);
  assert.deepEqual(badDims.edits, {});

  // applyDraftEdits syncs shippingTier from weight unless explicitly overridden
  const smallApplied = applyDraftEdits(DRAFT, edit('weight 10 oz, dims 8x6x4'));
  assert.equal(smallApplied.errors.length, 0);
  assert.equal(smallApplied.draft.shippingTier, 'small');
  assert.deepEqual(smallApplied.draft.weight, { lbs: 0, oz: 10 });
  assert.deepEqual(smallApplied.draft.dimensions, { length: 8, width: 6, height: 4 });

  const heavyApplied = applyDraftEdits(DRAFT, edit('weight 6 lb'));
  assert.equal(heavyApplied.draft.shippingTier, 'heavy');

  const clearedApplied = applyDraftEdits(smallApplied.draft, edit('weight none, dimensions none'));
  assert.equal(clearedApplied.draft.weight, undefined);
  assert.equal(clearedApplied.draft.dimensions, undefined);

  // Prose inside description does not split on "weight" or "dimensions"
  assert.equal(
    edit('description Lightweight fabric, weight feels nice and dimensions are generous').edits.description,
    'Lightweight fabric, weight feels nice and dimensions are generous',
  );
});

test('parses and validates quantity commands', () => {
  const setQty = parseThreadCommand('quantity 3');
  assert.equal(setQty.kind, 'edit');
  if (setQty.kind === 'edit') {
    assert.equal(setQty.edits.quantity, 3);
    assert.deepEqual(setQty.errors, []);
  }

  const aliasQty = parseThreadCommand('qty: 5, price 20');
  assert.equal(aliasQty.kind, 'edit');
  if (aliasQty.kind === 'edit') {
    assert.equal(aliasQty.edits.quantity, 5);
    assert.equal(aliasQty.edits.price, 20);
    assert.deepEqual(aliasQty.errors, []);
  }

  const resetQty = parseThreadCommand('qty 1');
  assert.equal(resetQty.kind, 'edit');
  if (resetQty.kind === 'edit') {
    assert.equal(resetQty.edits.quantity, undefined);
    assert.deepEqual(resetQty.clear, ['quantity']);
    assert.deepEqual(resetQty.errors, []);
  }

  const badQty = parseThreadCommand('quantity 0');
  assert.equal(badQty.kind, 'edit');
  if (badQty.kind === 'edit') {
    assert.equal(badQty.edits.quantity, undefined);
    assert.equal(badQty.errors.length, 1);
  }
});
