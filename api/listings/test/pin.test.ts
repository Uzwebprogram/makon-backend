import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pinFields } from '../src/pin.ts';

const code = (f: () => unknown) => { try { f(); } catch (e) { return (e as { details?: { field?: string; reason?: string } }).details; } return null; };

test('a pin inside Tashkent is stored, rounded to 6 places', () => {
  assert.deepEqual(pinFields({ lat: 41.31112345678, lng: 69.27971234567 }, false), { lat: 41.311123, lng: 69.279712 });
});

test('no pin on create clears it; a PATCH without lat/lng leaves it alone', () => {
  assert.deepEqual(pinFields({}, false), { lat: null, lng: null });
  assert.deepEqual(pinFields({ price_usd: 500 }, true), {});
  assert.deepEqual(pinFields({ lat: null, lng: null }, true), { lat: null, lng: null });
});

test('half a pin, a string or a point outside the city is refused', () => {
  assert.deepEqual(code(() => pinFields({ lat: 41.3 }, false)), { field: 'lng', reason: 'required' });
  assert.deepEqual(code(() => pinFields({ lng: 69.2 }, true)), { field: 'lat', reason: 'required' });
  assert.deepEqual(code(() => pinFields({ lat: '41.3', lng: 69.2 }, false)), { field: 'lat', reason: 'invalid' });
  assert.deepEqual(code(() => pinFields({ lat: 55.75, lng: 37.62 }, false)), { field: 'lat', reason: 'out_of_range' });
  assert.deepEqual(code(() => pinFields({ lat: 41.3, lng: 71.0 }, false)), { field: 'lng', reason: 'out_of_range' });
});
