import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bestMatch, DUP, dupScore, hamming, km, simhash, type FlatKey } from '../src/dedup.ts';

const TEXT = 'Сдаётся 2 комнатная квартира в Чиланзаре, 9 квартал, рядом метро Новза. Евроремонт, мебель, техника, кондиционер. Только семейным.';
const flat: FlatKey = {
  rooms: 2, district_id: 5, area: 60, floor: 3, floors: 9, price_usd: 500, phone_hash: null,
  lat: 41.2850, lng: 69.2040, text_hash: simhash(TEXT), source: 'olx',
};

test('simhash: the same text with another phone is the same, another text is far', () => {
  const a = simhash(TEXT + ' +998 90 123 45 67')!;
  const b = simhash(TEXT + ' +998 93 765 43 21')!;
  assert.ok(hamming(a, b) <= 6, String(hamming(a, b)));
  const other = simhash('Продаётся трёхкомнатная квартира на Юнусабаде, 4 квартал, кирпичный дом, третий этаж, хозяин, торг уместен.')!;
  assert.ok(hamming(a, other) > 12, String(hamming(a, other)));
  assert.equal(simhash('2 xona ijara'), null);
  assert.ok(simhash(TEXT)! >= -(2n ** 63n) && simhash(TEXT)! < 2n ** 63n);
});

test('km: one degree of latitude is about 111 km', () => {
  assert.ok(Math.abs(km(41, 69, 42, 69) - 111.2) < 0.5);
});

test('hard mismatches are never duplicates', () => {
  for (const ch of [{ rooms: 3 }, { district_id: 6 }, { floor: 4 }, { floors: 12 }, { area: 70 }, { lat: 41.4 }]) {
    assert.equal(dupScore(flat, { ...flat, ...ch, source: 'uybor' }).score, 0, JSON.stringify(ch));
  }
});

test('same text on another site plus matching numbers is a duplicate, with reasons', () => {
  const r = dupScore(flat, { ...flat, source: 'uybor', price_usd: 510 });
  assert.ok(r.score >= DUP.duplicate, String(r.score));
  assert.ok(r.reasons.includes('тот же текст'));
  assert.ok(r.reasons.includes('та же цена'));
});

test('same phone is a duplicate even without text or point', () => {
  const a = { ...flat, phone_hash: 'p1', text_hash: null, lat: null, lng: null };
  assert.ok(dupScore(a, { ...a, source: 'joymee' }).score >= DUP.duplicate);
});

test('the same text on the same site does not count (site templates look alike)', () => {
  const a = { ...flat, lat: null, lng: null };
  const r = dupScore(a, { ...a });
  assert.ok(!r.reasons.includes('тот же текст'));
  assert.ok(r.score < DUP.duplicate && r.score >= DUP.suspect, String(r.score));
});

test('matching numbers only, without phone, text or point, wait for staff as a suspect', () => {
  const a = { ...flat, text_hash: null, lat: null, lng: null };
  const r = dupScore(a, { ...a, source: 'realt24' });
  assert.ok(r.score >= DUP.suspect && r.score < DUP.duplicate, String(r.score));
});

test('a price far apart counts against', () => {
  const a = { ...flat, text_hash: null, lat: null, lng: null };
  assert.ok(dupScore(a, { ...a, source: 'realt24', price_usd: 900 }).score < DUP.suspect);
});

test('without a district on one side only a nearby point matches', () => {
  const a = { ...flat, text_hash: null };
  assert.ok(dupScore(a, { ...a, district_id: null, source: 'myijara' }).score >= DUP.suspect);
  assert.equal(dupScore({ ...a, lat: null, lng: null }, { ...a, lat: null, lng: null, district_id: null }).score, 0);
});

test('bestMatch picks the highest score and ignores weak ones', () => {
  const weak = { ...flat, text_hash: null, lat: null, lng: null, price_usd: 900, source: 'realt24', id: 1 };
  const strong = { ...flat, source: 'uybor', id: 2 };
  assert.equal(bestMatch(flat, [weak, strong])!.match.id, 2);
  assert.equal(bestMatch(flat, [weak]), null);
});

test('a shared phone alone is not enough: a realtor posts many flats', () => {
  const a = { ...flat, phone_hash: 'p1', text_hash: null, lat: null, lng: null, area: null, floor: null, floors: null };
  const r = dupScore(a, { ...a, source: 'joymee', price_usd: 700 });
  assert.ok(r.score < DUP.duplicate, String(r.score));
});

test('text matching a catalogue flat posted on the same site does not count', () => {
  const cat = { ...flat, source: null, sources: ['olx', 'telegram'] };
  assert.ok(!dupScore(flat, cat).reasons.includes('тот же текст'));
  assert.ok(dupScore({ ...flat, source: 'uybor' }, cat).reasons.includes('тот же текст'));
});

test('a match that waits for staff or was rejected can only make a suspect', () => {
  const m = bestMatch(flat, [{ ...flat, source: 'uybor', capped: true }])!;
  assert.ok(m.score < DUP.duplicate && m.score >= DUP.suspect, String(m.score));
});

test('Telegram: a $100 bed share is not offered as a duplicate of a $700 flat in the same district', async () => {
  process.env.INTERNAL_TOKEN ??= 'test-internal-token';
  const { bestSimilar } = await import('../src/ingest.ts');
  const post = { channel: '@bez_makler', message_id: 1, posted_at: '2026-12-10T10:00:00Z', text: 'Qizlarga sheriklik 2 xonali uy Yakkasaroy', photos: [],
    rooms: 2, area: null, floor: null, floors: null, price_usd: 100, district_id: 7, landmark: null, owner_kind: 'unknown' as const,
    commission_pct: null, phone: null, telegram: null, description: '' };
  const flat700 = { id: 620, phone_hash: null, rooms: 2, district_id: 7, area: null, floor: 6, floors: 12, price_usd: 700, description: 'Аренда Яккасарайский район', channels: ['@kvartira_dom_arenda'] };
  assert.equal(bestSimilar(post, null, [flat700]), null);
  // the same flat with the same price, area and floor is still suggested, with the real reasons
  const same = bestSimilar({ ...post, price_usd: 700, area: 60, floor: 6, floors: 12 }, null, [{ ...flat700, area: 61 }]);
  assert.equal(same?.id, 620);
  assert.ok(same!.score >= DUP.suspect);
  assert.ok(same!.reasons.includes('тот же этаж') && same!.reasons.includes('та же цена'));
});
