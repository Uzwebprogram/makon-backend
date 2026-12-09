import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sameFlat, scoreCandidate, type Settings } from '../src/selection.ts';

const S: Settings = { enabled: true, min_score: 45, max_over_pct: 25, max_under_pct: 55, min_photos: 1 };
const now = new Date('2026-12-09T12:00:00Z');
const base = { price_usd: 500, photos: 5, phone: true, point: true, area: 60, floor: 3, views: null, owner_kind: 'owner', posted_at: '2026-12-09T08:00:00Z' };

test('cheaper than market and complete scores high and passes', () => {
  const r = scoreCandidate({ ...base, price_usd: 450 }, { median: 500, sample: 10 }, S, now);
  assert.equal(r.delta, -10);
  assert.equal(r.reason, null);
  assert.ok(r.score >= 80, String(r.score));
});

test('rejections: over market, suspiciously cheap, no photos, low score', () => {
  assert.match(scoreCandidate({ ...base, price_usd: 700 }, { median: 500, sample: 10 }, S, now).reason!, /дороже рынка на 40%/);
  assert.match(scoreCandidate({ ...base, price_usd: 150 }, { median: 500, sample: 10 }, S, now).reason!, /подозрительно дёшево/);
  assert.equal(scoreCandidate({ ...base, photos: 0 }, null, S, now).reason, 'нет фото');
  const bare = scoreCandidate({ ...base, photos: 1, phone: false, point: false, area: null, floor: null, owner_kind: 'realtor', posted_at: '2026-11-01' }, { median: 500, sample: 10 }, S, now);
  assert.match(bare.reason!, /низкий балл/);
});

test('thin market is neutral, views add up to 10', () => {
  const thin = scoreCandidate(base, { median: 500, sample: 2 }, S, now);
  assert.equal(thin.delta, null);
  const seen = scoreCandidate({ ...base, views: 200 }, null, S, now);
  assert.equal(seen.score - thin.score, 5);
});

test('sameFlat: phone or close price, with matching rooms/district/area/floor', () => {
  const a = { rooms: 2, district_id: 5, area: 60, floor: 3, price_usd: 500, phone_hash: 'x' };
  assert.ok(sameFlat(a, { ...a, area: 62, price_usd: 540 }));
  assert.ok(sameFlat(a, { ...a, price_usd: 900 }));
  assert.ok(!sameFlat(a, { ...a, price_usd: 900, phone_hash: 'y' }));
  assert.ok(!sameFlat(a, { ...a, floor: 4 }));
  assert.ok(!sameFlat(a, { ...a, district_id: null }));
});
