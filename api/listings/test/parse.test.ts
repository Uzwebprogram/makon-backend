import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseQuery } from '../src/parse.ts';

const D = [
  { id: 2, slug: 'chilanzar', aliases: ['chilonzor', 'chilanzar', 'чиланзар', 'чилонзор'] },
  { id: 11, slug: 'yunusabad', aliases: ['yunusobod', 'yunusabad', 'юнусабад', 'юнусобод'] },
];
const today = new Date('2026-12-08T10:00:00Z');

test('russian query from the prototype', () => {
  const q = parseQuery('Двушка в Юнусабаде до 600$ для семьи, с 15 декабря', D, today);
  assert.deepEqual(q, { rooms: [2], district_ids: [11], price_max: 600, household: 'family', move_in: '2026-12-15' });
});

test('uzbek query with owners only', () => {
  const q = parseQuery('Chilonzorda 1 xonali 400$ gacha egasidan', D, today);
  assert.deepEqual(q.rooms, [1]);
  assert.deepEqual(q.district_ids, [2]);
  assert.equal(q.price_max, 400);
  assert.equal(q.owners_only, true);
});

test('range of rooms and budget, next-year date', () => {
  const q = parseQuery('Чиланзар 1-2 комн $350-450, с 5 января', D, today);
  assert.deepEqual(q.rooms, [1, 2]);
  assert.equal(q.price_min, 350);
  assert.equal(q.price_max, 450);
  assert.equal(q.move_in, '2027-01-05');
});
