import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { Fail, negotiate } from '../errors.ts';
import { csv, csvValue, Router } from '../http.ts';
import { signClientToken, verifyClientToken, InvalidToken } from '../token.ts';
import { int, intList, only, oneOf, str } from '../valid.ts';

test('negotiate picks uz/ru/en by q-value, default uz', () => {
  assert.equal(negotiate(undefined), 'uz');
  assert.equal(negotiate('ru-RU,ru;q=0.9,en;q=0.8'), 'ru');
  assert.equal(negotiate('de,en;q=0.5,ru;q=0.7'), 'ru');
  assert.equal(negotiate('fr'), 'uz');
});

test('router matches params and reports wrong method', () => {
  const r = new Router().get('/v1/listings/:id', () => ({ status: 200 }));
  const m = r.match('GET', '/v1/listings/42');
  assert.ok(m && m !== 'method');
  assert.deepEqual((m as { params: Record<string, string> }).params, { id: '42' });
  assert.equal(r.match('POST', '/v1/listings/42'), 'method');
  assert.equal(r.match('GET', '/v1/other'), null);
});

test('validators name the bad field', () => {
  assert.throws(() => only({ a: 1, x: 2 }, ['a']), (e: Fail) => e.details.field === 'x');
  assert.equal(str({ s: '  hi ' }, 's'), 'hi');
  assert.throws(() => int({ n: 1.5 }, 'n'), (e: Fail) => e.code === 'VALIDATION_ERROR' && e.details.field === 'n');
  assert.deepEqual(intList({ l: [2, 2, 3] }, 'l'), [2, 3]);
  assert.equal(oneOf({ k: 'ru' }, 'k', ['uz', 'ru'] as const), 'ru');
  assert.throws(() => oneOf({ k: 'de' }, 'k', ['uz', 'ru'] as const));
});

test('client token round trip and rejection', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const other = generateKeyPairSync('ed25519');
  const t = signClientToken(privateKey, { sub: 'acc-1', kind: 'client', tg: 7 }, 60);
  assert.equal(verifyClientToken(publicKey, t).sub, 'acc-1');
  assert.throws(() => verifyClientToken(other.publicKey, t), InvalidToken);
  const expired = signClientToken(privateKey, { sub: 'acc-1', kind: 'client', tg: 7 }, 60, Math.floor(Date.now() / 1000) - 3600);
  assert.throws(() => verifyClientToken(publicKey, expired), InvalidToken);
  const [h, , s] = t.split('.');
  const forged = `${h}.${Buffer.from(JSON.stringify({ sub: 'acc-2', kind: 'realtor' })).toString('base64url')}.${s}`;
  assert.throws(() => verifyClientToken(publicKey, forged), InvalidToken);
});

test('page() reports offset, prev/next cursors and the window total', async () => {
  const { page, paging } = await import('../http.ts');
  const rows = Array.from({ length: 6 }, (_, i) => ({ id: i, _total: 42 }));
  const p = page(rows, 5, 10) as Record<string, any>;
  assert.equal(p.items.length, 5);
  assert.equal(p.total, 42);
  assert.ok(!('_total' in p.items[0]));
  assert.ok(p.next_cursor && p.prev_cursor);
  assert.equal(paging(new URLSearchParams(p.next_cursor ? { cursor: p.next_cursor, limit: '5' } : {})).offset, 15);
  assert.deepEqual(paging(new URLSearchParams({ page: '3', limit: '25' })), { limit: 25, offset: 50 });
  assert.equal((page([], 5, 0) as Record<string, any>).total, 0);
});

test('csv cells: Russian labels, YYYY-MM-DD dates, да/нет', () => {
  assert.equal(csvValue('cash', { cash: 'Наличные' }), 'Наличные');
  assert.equal(csvValue('weird', { cash: 'Наличные' }), 'weird');
  assert.equal(csvValue(new Date('2026-03-05T21:30:00Z')), '2026-03-06'); // Tashkent is UTC+5
  assert.equal(csvValue(new Date('2026-03-05T10:07:00Z'), 'datetime'), '2026-03-05 15:07');
  assert.equal(csvValue(true), 'да');
  assert.equal(csvValue(null, { a: 'b' }), '');
  const out = csv('x.csv', [['m', 'Способ', { card: 'Карта' }], ['d', 'Дата']], [{ m: 'card', d: new Date('2026-01-02T00:00:00Z') }]);
  assert.equal(out.body, '﻿Способ;Дата\r\nКарта;2026-01-02\r\n');
});
