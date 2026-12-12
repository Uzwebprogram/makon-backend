import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cardText, digestText, fill, offerText, sameOrigin, type Card } from '../src/messages.ts';

const card = (x: Partial<Card> = {}): Card => ({
  id: 7, rooms: 2, area: 54, floor: 5, floors: 9, price_usd: 550, district: { name: 'Юнусабад' }, landmark: 'Мегапланет',
  owner_kind: 'owner', commission_pct: null, photo: '/v1/img/abc', market: { delta_pct: -15 }, ...x,
});

test('digest text: count with the right Russian plural, cheapest price, below-market count', () => {
  const t = digestText('ru', [card(), card({ id: 8, price_usd: 420, district: { name: 'Чиланзар' }, market: { delta_pct: 0 } })], 2, 'seed');
  assert.match(t, /2 новые квартиры/);
  assert.match(t, /от \$420 в месяц/);
  assert.match(t, /1 квартира ниже рыночной цены/);
  assert.match(t, /Юнусабад, Чиланзар/);
  assert.match(digestText('ru', [card()], 5, 'x'), /5 новых квартир/);
  assert.match(digestText('ru', [card()], 21, 'x'), /21 новая квартира/);
});

test('same digest id gives the same wording (retries send the same text)', () => {
  assert.equal(digestText('ru', [card()], 3, 'id-1'), digestText('ru', [card()], 3, 'id-1'));
});

test('card text: key facts, realtor fee, no source anywhere', () => {
  const t = cardText(card(), 'ru');
  assert.match(t, /2-комнатная квартира/);
  assert.match(t, /Юнусабад, Мегапланет/);
  assert.match(t, /\$550 в месяц · на 15% ниже рынка/);
  assert.match(t, /54 м² · 5\/9 эт\./);
  assert.match(t, /От хозяина/);
  assert.match(cardText(card({ owner_kind: 'realtor', commission_pct: 50 }), 'ru'), /Риелтор, комиссия 50%/);
  assert.doesNotMatch(cardText(card({ owner_kind: 'unknown' }), 'ru'), /хозяина|Риелтор/);
  assert.doesNotMatch(t, /olx|joymee|t\.me|http/i);
});

test('broadcast links: only our own cabinet origin is accepted, not a look-alike prefix', () => {
  const cab = 'https://cabinet.makon.uz';
  assert.equal(sameOrigin('https://cabinet.makon.uz/', cab), true);
  assert.equal(sameOrigin('https://cabinet.makon.uz/listings?x=1', cab), true);
  assert.equal(sameOrigin('https://cabinet.makon.uz.evil.com/', cab), false);
  assert.equal(sameOrigin('https://cabinet.makon.uz@evil.com/', cab), false);
  assert.equal(sameOrigin('http://cabinet.makon.uz/', cab), false);
  assert.equal(sameOrigin('https://cabinet.makon.uz:8443/', cab), false);
  assert.equal(sameOrigin('javascript:alert(1)', cab), false);
  assert.equal(sameOrigin('not a url', cab), false);
  assert.equal(sameOrigin(undefined, cab), false);
  assert.equal(sameOrigin('https://cabinet.makon.uz/', ''), false);
});

test('agency notices are filled in the recipient language', () => {
  assert.equal(fill('agencyInvite', 'ru', { agency: 'Makon Realty' }), 'Агентство «Makon Realty» приглашает вас в команду Makon. Принять приглашение можно в кабинете.');
  assert.match(fill('agencyInvite', 'uz', { agency: 'X' }), /«X» agentligi/);
  assert.match(fill('agencyInvite', 'en', { agency: 'X' }), /The agency «X» invites you/);
  assert.match(fill('agencyJoined', 'ru', { name: 'Дилноза Юсупова' }), /^Дилноза Юсупова принял\(а\)/);
  assert.match(fill('agencyJoined', 'en', { name: ' ' }), /^An agent accepted/);
  assert.doesNotMatch(fill('agencyInvite', 'ru', {}), /\{/);
});

test('realtor offer: one flat gets the same card as Makon picks, marked as from a realtor', () => {
  const t = offerText('uz', [card({ owner_kind: 'realtor', commission_pct: 50 })], 'realtor_paid', '  Ertaga ko‘rsata olaman ');
  assert.match(t, /^🤝 Rieltor so‘rovingizga kvartira taklif qildi/);
  assert.ok(t.includes(cardText(card({ owner_kind: 'realtor', commission_pct: 50 }), 'uz')));
  assert.match(t, /💬 Ertaga ko‘rsata olaman\n/);
  assert.match(t, /«Qiziq»/);
});

test('several flats: one line each, the head counts them; an owner is named as the owner', () => {
  const t = offerText('ru', [card(), card({ id: 8, rooms: 3, price_usd: 420, district: { name: 'Чиланзар' } })], 'realtor_free');
  assert.match(t, /^🤝 Риелтор предложил 2 квартиры по вашему запросу/);
  assert.match(t, /от \$420 в месяц/);
  assert.match(t, /1\. 2-комнатная квартира · Юнусабад · \$550/);
  assert.match(t, /2\. 3-комнатная квартира · Чиланзар · \$420/);
  assert.doesNotMatch(t, /💬/);
  assert.match(offerText('en', [card()], 'owner'), /^🤝 An owner offered a flat/);
  assert.match(offerText('uz', [card(), card(), card()], 'realtor_paid'), /3 ta kvartira taklif qildi/);
});

test('a note alone still says who wrote it', () => {
  assert.match(offerText('ru', [], 'realtor_paid', 'Есть вариант'), /^🤝 Риелтор написал по вашему запросу\n\n💬 Есть вариант/);
});
