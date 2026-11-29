import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseChannelCommand, parseThreadCommand } from '../src/commands.ts';
import type { ThreadCommand } from '../src/commands.ts';

const edit = (text: string) => {
  const command = parseThreadCommand(text);
  assert.equal(command.kind, 'edit', text);
  return command as Extract<ThreadCommand, { kind: 'edit' }>;
};

test('go variants', () => {
  for (const text of ['go', 'Go!', 'yes', 'Y', ' yes. ']) assert.deepEqual(edit(text).go, {}, text);
  assert.deepEqual(edit('go live').go, { mode: 'live' });
  assert.deepEqual(edit('Go Draft').go, { mode: 'draft' });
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
  assert.deepEqual(parseThreadCommand('live <https://www.mercari.com/us/item/m1/|link>'), { kind: 'live', platform: 'mercari', url: 'https://www.mercari.com/us/item/m1/' });
});

test('channel commands', () => {
  assert.equal(parseChannelCommand('Check sales'), 'check_sales');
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
  assert.deepEqual(edit('title Blue &amp; Red Mug').edits, { title: 'Blue & Red Mug' });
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
