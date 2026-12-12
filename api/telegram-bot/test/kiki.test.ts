import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeTerms, encodeTerms, HEARD, K, LANGS, listingIdIn, looksLikeListing, looksLikeSearch, roomsFromTap, termsLine, verdict, welcomeText } from '../src/kiki.ts';

test('Radar terms survive a button (callback_data is at most 64 bytes)', () => {
  const t = { d: [11, 2, 5, 12], r: [4, 5, 6], max: 100000, min: 99999, o: true };
  const data = encodeTerms(t);
  assert.ok(Buffer.byteLength(data) <= 64, data);
  assert.deepEqual(decodeTerms(data), { ...t, r: [4, 5, 6] });
  assert.deepEqual(decodeTerms(encodeTerms({ d: [], r: [], max: 0, min: 0, o: false })), { d: [], r: [], max: 0, min: 0, o: false });
  assert.equal(decodeTerms('k:q:1:2:x:0:0'), null);
  assert.deepEqual(roomsFromTap(4), [4, 5, 6]);
  assert.deepEqual(roomsFromTap(0), []);
});

test('welcome fits a photo caption (1024) in every language, with and without numbers', () => {
  for (const l of LANGS) {
    const w = welcomeText(l, { active: 21345, new_24h: 1203 });
    assert.ok(w.length <= 1024, `${l}: ${w.length}`);
    assert.match(w, /21 345/);
    assert.doesNotMatch(welcomeText(l, null), /\{|undefined/);
  }
});

test('price verdict against the district market', () => {
  const m = { median_usd: 500, p25_usd: 450, p75_usd: 560 };
  assert.deepEqual(verdict(300, m), { kind: 'suspicious', pct: 40 });
  assert.deepEqual(verdict(430, m), { kind: 'cheap', pct: 14 });
  assert.equal(verdict(520, m).kind, 'fair');
  assert.deepEqual(verdict(600, m), { kind: 'high', pct: 20 });
});

test('what reads like a search, a listing or a question', () => {
  assert.ok(looksLikeSearch('двушка в Юнусабаде до 600$', { district_ids: [11], rooms: [2], price_max: 600 }));
  assert.ok(!looksLikeSearch('сколько стоит двушка в Юнусабаде?', { district_ids: [11], rooms: [2] }));
  assert.ok(!looksLikeSearch('Chilonzor', { district_ids: [2] }));
  assert.ok(looksLikeListing('Сдаётся 2-комнатная квартира, Чиланзар 9 квартал, 3/4 этаж, мебель, техника, 450$ в месяц, без детей, звоните +998 90 123 45 67', false));
  assert.ok(looksLikeListing('2 xonali 400$', true));
  assert.ok(!looksLikeListing('Salom', true));
  assert.ok(!looksLikeListing('Ищу двушку в Чиланзаре до 500$ для семьи с ребёнком, без риелторов, на долгий срок', false));
  assert.equal(listingIdIn('https://t.me/kalito_uz_bot/app?startapp=listing_42'), 42);
  assert.equal(listingIdIn('#1234'), 1234);
  assert.equal(listingIdIn('2 xonali 400$'), null);
});

test('terms line names the place, rooms and budget', () => {
  const name = (id: number) => (id === 2 ? 'Chilonzor' : null);
  assert.equal(termsLine('uz', { d: [2], r: [2], max: 500, min: 0, o: false }, name), 'Chilonzor · 2 xonali · $500 gacha');
  assert.equal(termsLine('ru', { d: [], r: [4, 5, 6], max: 0, min: 0, o: true }, name), 'Весь Ташкент · 4+ комн. · только хозяева');
});

test('every Kiki text and survey answer exists in all three languages', () => {
  for (const [k, v] of Object.entries(K)) for (const l of LANGS) assert.ok((v as Record<string, string>)[l]?.trim(), `${k}.${l}`);
  for (const h of HEARD) for (const l of LANGS) assert.ok(h.label[l], h.code);
  for (const h of HEARD) assert.ok(Buffer.byteLength(`k:h:${h.code}`) <= 64);
});
