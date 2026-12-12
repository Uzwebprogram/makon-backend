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
  assert.equal(fill('agencyInvite', 'ru', { agency: 'Kalito Realty' }), 'Агентство «Kalito Realty» приглашает вас в команду Kalito. Принять приглашение можно в кабинете.');
  assert.match(fill('agencyInvite', 'uz', { agency: 'X' }), /«X» agentligi/);
  assert.match(fill('agencyInvite', 'en', { agency: 'X' }), /The agency «X» invites you/);
  assert.match(fill('agencyJoined', 'ru', { name: 'Дилноза Юсупова' }), /^Дилноза Юсупова принял\(а\)/);
  assert.match(fill('agencyJoined', 'en', { name: ' ' }), /^An agent accepted/);
  assert.doesNotMatch(fill('agencyInvite', 'ru', {}), /\{/);
});

test('realtor offer: one flat gets the same card as Kalito picks, marked as from a realtor', () => {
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

test('post signature: a link that opens this flat, then @channel and @bot; offsets are UTF-16', async () => {
  const { footerConfig, withFooter } = await import('../src/messages.ts');
  const f = footerConfig({ appLink: 'https://t.me/makon_bot/app/', channel: '@makon_uz' });
  assert.deepEqual(f, { appLink: 'https://t.me/makon_bot/app', bot: 'makon_bot', channel: 'makon_uz' });
  const body = cardText(card(), 'ru');
  const r = withFooter(body, 'ru', f, 'listing/7');
  assert.ok(r.text.startsWith(body + '\n\n👉 '));
  assert.ok(r.text.endsWith('Открыть в Kalito · @makon_uz · @makon_bot'));
  assert.equal(r.entities.length, 1);
  const e = r.entities[0];
  assert.equal(e.url, 'https://t.me/makon_bot/app?startapp=listing_7');
  assert.equal(r.text.slice(e.offset, e.offset + e.length), 'Открыть в Kalito');
  // the general signature (digest, offers) opens the app itself
  const g = withFooter('x', 'uz', f);
  assert.equal(g.entities[0].url, 'https://t.me/makon_bot/app');
  assert.equal(g.text.slice(g.entities[0].offset, g.entities[0].offset + g.entities[0].length), 'Toshkentdagi ijara kvartiralari Kalitoda');
});

test('post signature: bot name from its own setting, bad values dropped, nothing set means no signature', async () => {
  const { footerConfig, withFooter } = await import('../src/messages.ts');
  assert.deepEqual(footerConfig({ appLink: 'https://t.me/old_bot/app', bot: 'new_name_bot' }).bot, 'new_name_bot');
  assert.deepEqual(footerConfig({ appLink: 'https://evil.example/x/y', bot: 'a b', channel: 'https://t.me/makon_uz' }), { appLink: '', bot: '', channel: 'makon_uz' });
  const none = footerConfig({});
  assert.deepEqual(withFooter('text', 'ru', none, 'listing/1'), { text: 'text', entities: [] });
  const onlyBot = withFooter('text', 'en', footerConfig({ bot: 'makon_bot' }), 'listing/1');
  assert.deepEqual(onlyBot, { text: 'text\n\n👉 @makon_bot', entities: [] });
});
