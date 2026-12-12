import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OFFER_BATCH_MAX, offerInput, planBatch } from '../src/offers.ts';

const fail = (f: () => unknown) => { try { f(); } catch (e) { const x = e as { code?: string; details?: unknown }; return { code: x.code, details: x.details }; } return null; };

test('one flat, several flats or a message alone', () => {
  assert.deepEqual(offerInput({ listing_id: 7 }), { listingIds: [7] });
  assert.deepEqual(offerInput({ listing_ids: [3, 4, 3], listing_id: 4, message: '  Salom ' }), { listingIds: [4, 3], message: 'Salom' });
  assert.deepEqual(offerInput({ message: 'Bor' }), { listingIds: [] , message: 'Bor' });
});

test('nothing to offer, unknown fields or too many flats are refused', () => {
  assert.equal(fail(() => offerInput({}))?.code, 'VALIDATION_ERROR');
  assert.equal(fail(() => offerInput({ listing_ids: [1], price: 5 }))?.code, 'VALIDATION_ERROR');
  const many = Array.from({ length: OFFER_BATCH_MAX + 1 }, (_, i) => i + 1);
  assert.deepEqual(fail(() => offerInput({ listing_ids: many }))?.details, { field: 'listing_ids', reason: 'too_many', max: OFFER_BATCH_MAX });
});

test('flats already offered are skipped, all of them is a conflict', () => {
  assert.deepEqual(planBatch([1, 2, 3], [2], 0, 10, 'realtor_paid'), { send: [1, 3], skipped: [2] });
  assert.equal(fail(() => planBatch([1, 2], [1, 2], 0, 10, 'realtor_paid'))?.code, 'ALREADY_EXISTS');
  assert.deepEqual(planBatch([], [], 0, 5, 'owner'), { send: [], skipped: [] });
});

test('the quota left must cover the whole batch', () => {
  assert.deepEqual(planBatch([1, 2], [], 3, 5, 'realtor_free'), { send: [1, 2], skipped: [] });
  assert.deepEqual(fail(() => planBatch([1, 2, 3], [], 3, 5, 'realtor_free')), { code: 'OFFER_QUOTA_EXCEEDED', details: { kind: 'realtor_free', limit: 5, left: 2 } });
  assert.equal(fail(() => planBatch([], [], 5, 5, 'owner'))?.code, 'OFFER_QUOTA_EXCEEDED');
});
