import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isCatalogueRead, MemoryWindows } from '../src/ratelimit.ts';

test('memory windows count hits per key within a window', () => {
  const w = new MemoryWindows();
  for (let i = 1; i <= 5; i++) assert.equal(w.hit('ip:1', 60), i);
  assert.equal(w.hit('ip:2', 60), 1);
});

test('catalogue reads are the listing feed, details, collections and AI search', () => {
  assert.equal(isCatalogueRead('GET', '/v1/listings'), true);
  assert.equal(isCatalogueRead('GET', '/v1/listings/77'), true);
  assert.equal(isCatalogueRead('GET', '/v1/collections'), true);
  assert.equal(isCatalogueRead('GET', '/v1/listings/pins'), true);
  assert.equal(isCatalogueRead('GET', '/v1/districts/prices'), true);
  assert.equal(isCatalogueRead('POST', '/v1/search/parse'), true);
  assert.equal(isCatalogueRead('POST', '/v1/listings/77/contact'), false);
  assert.equal(isCatalogueRead('GET', '/v1/me/listings'), false);
});
