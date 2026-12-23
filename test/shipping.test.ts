import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  dimensionsForCarrierInputs,
  extractShippingOptionPrice,
  fitsInStandardShoebox,
  formatDimensions,
  formatWeight,
  normalizeDimensions,
  normalizeWeight,
  parseDimensions,
  parseWeight,
  pickCheapestShippingOption,
  shippingTierFromWeight,
  weightForCarrierInputs,
} from '../src/shipping.ts';
import { DRAFT } from './helpers.ts';

test('normalizeWeight and parseWeight normalize units, carry ounces, and reject invalid or unitless inputs', () => {
  assert.deepEqual(normalizeWeight(0, 20), { lbs: 1, oz: 4 });
  assert.deepEqual(normalizeWeight(1.5, 0), { lbs: 1, oz: 8 });
  assert.deepEqual(normalizeWeight(1, 16), { lbs: 2, oz: 0 });
  assert.deepEqual(normalizeWeight(150, 0), { lbs: 150, oz: 0 });
  assert.equal(normalizeWeight(150, 1), null);
  assert.equal(normalizeWeight(0, 0), null);
  assert.equal(normalizeWeight(-1, 5), null);

  assert.deepEqual(parseWeight({ lbs: 1, oz: 20 }), { lbs: 2, oz: 4 });
  assert.deepEqual(parseWeight({ lbs: '', oz: '12' }), { lbs: 0, oz: 12 });
  assert.deepEqual(parseWeight({ lbs: '2', oz: '' }), { lbs: 2, oz: 0 });
  assert.equal(parseWeight({ lbs: '', oz: '' }), null);
  assert.equal(parseWeight({ lbs: 'abc', oz: '0' }), null);

  assert.deepEqual(parseWeight('12 oz'), { lbs: 0, oz: 12 });
  assert.deepEqual(parseWeight('20 oz'), { lbs: 1, oz: 4 });
  assert.deepEqual(parseWeight('1.5 lb'), { lbs: 1, oz: 8 });
  assert.deepEqual(parseWeight('2 lbs 6 oz'), { lbs: 2, oz: 6 });
  assert.deepEqual(parseWeight('1 pound, 3 ounces'), { lbs: 1, oz: 3 });
  assert.equal(parseWeight('12'), null, 'unitless strings must be rejected');
  assert.equal(parseWeight('0 oz'), null);
  assert.equal(parseWeight('heavy'), null);
});

test('weightForCarrierInputs rounds up fractional oz and carries 16 oz', () => {
  assert.deepEqual(weightForCarrierInputs({ lbs: 0, oz: 12.1 }), { lbs: '0', oz: '13' });
  assert.deepEqual(weightForCarrierInputs({ lbs: 1, oz: 15.2 }), { lbs: '2', oz: '0' });
  assert.deepEqual(weightForCarrierInputs({ lbs: 2, oz: 4 }), { lbs: '2', oz: '4' });
  assert.equal(formatWeight({ lbs: 1, oz: 4 }), '1 lb 4 oz');
  assert.equal(formatWeight({ lbs: 2, oz: 0 }), '2 lb');
  assert.equal(formatWeight({ lbs: 0, oz: 12 }), '12 oz');
});

test('shippingTierFromWeight follows <1 lb, 1-5 lb, >5 lb boundaries', () => {
  assert.equal(shippingTierFromWeight({ lbs: 0, oz: 15.9 }), 'small');
  assert.equal(shippingTierFromWeight({ lbs: 1, oz: 0 }), 'medium');
  assert.equal(shippingTierFromWeight({ lbs: 5, oz: 0 }), 'medium');
  assert.equal(shippingTierFromWeight({ lbs: 5, oz: 1 }), 'heavy');
});

test('parseDimensions, normalizeDimensions, dimensionsForCarrierInputs, and shoebox check', () => {
  assert.deepEqual(parseDimensions('12x10x4'), { length: 12, width: 10, height: 4 });
  assert.deepEqual(parseDimensions('12.5 x 8.2 x 3 in'), { length: 12.5, width: 8.2, height: 3 });
  assert.deepEqual(parseDimensions('10" × 6" × 4"'), { length: 10, width: 6, height: 4 });
  assert.deepEqual(parseDimensions('10 by 6 by 4'), { length: 10, width: 6, height: 4 });
  assert.deepEqual(parseDimensions({ length: '12', width: 10, height: '4.25' }), { length: 12, width: 10, height: 4.25 });

  assert.equal(parseDimensions({ length: 12, width: 10, height: '' }), null);
  assert.equal(parseDimensions('12x10'), null);
  assert.equal(normalizeDimensions(0, 10, 4), null);
  assert.equal(normalizeDimensions(201, 10, 4), null);

  assert.deepEqual(dimensionsForCarrierInputs({ length: 12.1, width: 8, height: 3.4 }), {
    length: '13',
    width: '8',
    height: '4',
  });
  assert.equal(formatDimensions({ length: 12, width: 10, height: 4 }), '12 x 10 x 4 in');
  assert.equal(fitsInStandardShoebox({ length: 6, width: 14, height: 10 }), true);
  assert.equal(fitsInStandardShoebox({ length: 15, width: 10, height: 6 }), false);
});

test('extractShippingOptionPrice parses single prices, Mercari discounted pairs, and eBay ranges', () => {
  assert.deepEqual(extractShippingOptionPrice('USPS Ground Advantage — $6.99'), { low: 6.99, high: 6.99, sortPrice: 6.99 });
  assert.deepEqual(extractShippingOptionPrice('USPS Ground Advantage — $7.99 $8.99 | 1 - 7 days'), {
    low: 7.99,
    high: 7.99,
    sortPrice: 7.99,
  });
  assert.deepEqual(extractShippingOptionPrice('UPS Ground — $5.15 - $8.95'), { low: 5.15, high: 8.95, sortPrice: 7.05 });
  assert.equal(extractShippingOptionPrice('Calculated shipping (no rate shown)'), null);
  assert.equal(extractShippingOptionPrice('Free shipping $0.00'), null);
});

test('pickCheapestShippingOption picks cheapest eligible option and enforces Media Mail / Flat Rate / Standard Envelope rules', () => {
  const jacket = { ...DRAFT, title: 'Patagonia Fleece Jacket', categoryHint: 'Clothing > Coats & Jackets', price: 45, weight: { lbs: 1, oz: 4 } };

  const picked = pickCheapestShippingOption(
    [
      'Local Pickup — $0.00',
      'USPS Media Mail — $4.63',
      'USPS Priority Mail Flat Rate Envelope — $9.00',
      'eBay Standard Envelope — $1.25',
      'UPS Ground — $8.50 - $12.50',
      'USPS Ground Advantage — $5.50 - $8.50',
      'FedEx Ground Economy — $6.99',
    ],
    jacket,
  );
  assert.equal(picked?.index, 6);
  assert.equal(picked?.sortPrice, 6.99);

  // Media Mail IS allowed for books (including under eBay's "Books & Magazines > Books")
  const book = { ...DRAFT, title: 'The Hobbit Hardcover Book', categoryHint: 'Books & Magazines > Books', price: 15, weight: { lbs: 1, oz: 2 } };
  const bookPick = pickCheapestShippingOption(
    ['USPS Ground Advantage — $7.50', 'USPS Media Mail — $4.63'],
    book,
  );
  assert.equal(bookPick?.index, 1);

  // Magazines are NOT eligible for Media Mail
  const magazine = { ...DRAFT, title: 'Time Magazine Issue 42', categoryHint: 'Books & Magazines > Magazines', price: 8, weight: { lbs: 0, oz: 10 } };
  const magPick = pickCheapestShippingOption(
    ['USPS Ground Advantage — $5.50', 'USPS Media Mail — $4.63'],
    magazine,
  );
  assert.equal(magPick?.index, 0);

  // Falls back to Flat Rate only when no regular priced option is eligible
  const onlyFlatRate = pickCheapestShippingOption(
    ['Local Pickup — $1.00', 'USPS Priority Mail Flat Rate Box — $16.50', 'USPS Priority Mail Padded Flat Rate Envelope — $10.40'],
    jacket,
  );
  assert.equal(onlyFlatRate?.index, 2);

  // Trading card under $20 and <= 3 oz CAN use eBay Standard Envelope
  const card = { ...DRAFT, title: 'Pokemon Holo Trading Card', categoryHint: 'Toys > Trading Cards', price: 12, weight: { lbs: 0, oz: 2 } };
  const cardPick = pickCheapestShippingOption(
    ['USPS Ground Advantage — $4.50', 'eBay Standard Envelope — $1.25'],
    card,
  );
  assert.equal(cardPick?.index, 1);
});
