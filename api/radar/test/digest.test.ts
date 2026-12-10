import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AUTO, dueFor, isQuiet, localSlot, parseQuiet, plan, type DigestCard } from '../src/digest.ts';
import type { Req } from '../src/score.ts';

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

test('hourly for "now" and "off", 09:00 and 19:00 for "digest"', () => {
  const q = parseQuiet('23-8');
  assert.equal(dueFor('now', 12, q), true);
  assert.equal(dueFor('now', 2, q), false);
  assert.equal(dueFor('digest', 9, q), true);
  assert.equal(dueFor('digest', 12, q), false);
  assert.equal(dueFor('off', 12, q), true);
});

test('local slot is Tashkent time', () => {
  assert.deepEqual(localSlot(Date.parse('2026-12-10T04:30:00Z')), { hour: 9, slot: '2026-12-10T09' });
  assert.deepEqual(localSlot(Date.parse('2026-12-10T20:10:00Z')), { hour: 1, slot: '2026-12-11T01' });
});

const req = (x: Partial<Req> = {}): Req => ({ rooms: [2], price_min: null, price_max: 600, owners_only: false, household: null, raw_text: null, ...x });
const card = (id: number, x: Partial<DigestCard> = {}): DigestCard => ({
  id, rooms: 2, area: 50, floor: 3, floors: 9, price_usd: 500, district: null, landmark: null, owner_kind: 'owner', commission_pct: null,
  photo: '/v1/img/x', market: { delta_pct: 0 }, status: 'active', collected: true, description: '', ...x,
});

test('plan: only collected, good, not yet offered flats become offers; rented and flagged are left out', () => {
  const reqs = new Map([['r1', req()]]);
  const cards = [
    card(1, { market: { delta_pct: -20 } }),                // great: offer
    card(2, { collected: false, market: { delta_pct: -8 } }), // posted in the app: owner offers it himself
    card(3, { status: 'rented' }),
    card(4, { suspicious: true }),
    card(5, { photo: null, owner_kind: 'realtor', market: { delta_pct: 25 } }), // weak: album only
    card(6, { market: { delta_pct: -10 } }),                // already offered by someone
  ];
  const pairs = cards.map(c => ({ request_id: 'r1', listing_id: c.id }));
  const { offers, album } = plan(reqs, pairs, cards, new Set(['r1:6']), new Map());
  assert.deepEqual(offers.map(o => o.card.id), [1]);
  assert.match(offers[0].note, /ниже рынка/);
  assert.deepEqual(album.map(c => c.id).sort(), [1, 2, 5, 6]);
  assert.equal(album[0].id, 1); // best first
});

test('plan: daily limit per request', () => {
  const reqs = new Map([['r1', req()]]);
  const cards = Array.from({ length: 15 }, (_, i) => card(i + 1, { market: { delta_pct: -20 } }));
  const pairs = cards.map(c => ({ request_id: 'r1', listing_id: c.id }));
  assert.equal(plan(reqs, pairs, cards, new Set(), new Map()).offers.length, AUTO.perDay);
  assert.equal(plan(reqs, pairs, cards, new Set(), new Map([['r1', AUTO.perDay - 2]])).offers.length, 2);
});

test('plan: a flat that says "без животных" is not sent to someone who asked for a cat', () => {
  const reqs = new Map([['r1', req({ raw_text: 'хочу с котом' })]]);
  const cards = [card(1, { description: 'Сдаётся квартира, без животных' })];
  const { offers, album } = plan(reqs, [{ request_id: 'r1', listing_id: 1 }], cards, new Set(), new Map());
  assert.equal(offers.length, 0);
  assert.equal(album.length, 0);
});

test('plan: flats posted earlier can become offers but are not posted again', () => {
  const reqs = new Map([['r1', req()]]);
  const cards = [card(1, { market: { delta_pct: -20 } }), card(2, { market: { delta_pct: -20 } })];
  const { offers, album } = plan(reqs, [{ request_id: 'r1', listing_id: 1, old: true }, { request_id: 'r1', listing_id: 2 }], cards, new Set(), new Map());
  assert.deepEqual(offers.map(o => o.card.id).sort(), [1, 2]);
  assert.deepEqual(album.map(c => c.id), [2]);
});
