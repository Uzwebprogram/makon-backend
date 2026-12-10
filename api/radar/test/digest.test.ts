import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dueFor, isQuiet, localSlot, parseQuiet, pickCards, type DigestCard } from '../src/digest.ts';

test('quiet hours wrap past midnight and can be turned off', () => {
  const q = parseQuiet('23-8');
  assert.deepEqual(q, [23, 8]);
  assert.equal(isQuiet(23, q), true);
  assert.equal(isQuiet(3, q), true);
  assert.equal(isQuiet(8, q), false);
  assert.equal(isQuiet(14, q), false);
  assert.equal(parseQuiet('off'), null);
  assert.equal(isQuiet(3, parseQuiet('off')), false);
});

test('hourly for "now", 09:00 and 19:00 for "digest", never for "off"', () => {
  const q = parseQuiet('23-8');
  assert.equal(dueFor('now', 12, q), true);
  assert.equal(dueFor('now', 2, q), false);
  assert.equal(dueFor('digest', 9, q), true);
  assert.equal(dueFor('digest', 12, q), false);
  assert.equal(dueFor('off', 9, q), false);
});

test('local slot is Tashkent time', () => {
  assert.deepEqual(localSlot(Date.parse('2026-12-10T04:30:00Z')), { hour: 9, slot: '2026-12-10T09' });
  assert.deepEqual(localSlot(Date.parse('2026-12-10T20:10:00Z')), { hour: 1, slot: '2026-12-11T01' });
});

test('cards: drops rented and flagged, best price first', () => {
  const c = (id: number, delta: number | null, extra: Partial<DigestCard> = {}): DigestCard => ({
    id, rooms: 2, area: 50, floor: 3, floors: 9, price_usd: 500, district: null, landmark: null, owner_kind: 'owner', commission_pct: null,
    photo: null, market: { delta_pct: delta }, status: 'active', ...extra,
  });
  const out = pickCards([c(1, 0), c(2, -20), c(3, -5, { status: 'rented' }), c(4, null, { suspicious: true }), c(5, 0)], [5, 4, 3, 2, 1]);
  assert.deepEqual(out.map(x => x.id), [2, 5, 1]);
});
