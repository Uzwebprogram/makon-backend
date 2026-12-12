import assert from 'node:assert/strict';
import { test } from 'node:test';
import { offerNote, scoreCard, type Req, type ScoredCard } from '../src/score.ts';

const req = (x: Partial<Req> = {}): Req => ({ rooms: [2], price_min: null, price_max: 600, owners_only: false, household: null, raw_text: null, ...x });
const card = (x: Partial<ScoredCard> = {}): ScoredCard => ({ id: 1, rooms: 2, price_usd: 500, owner_kind: 'owner', photo: '/p', market: { delta_pct: 0 }, description: '', ...x });

test('cheap owner flat with photos beats an overpriced realtor flat without photos', () => {
  const good = scoreCard(req(), card({ market: { delta_pct: -18 }, price_usd: 450 }));
  const bad = scoreCard(req(), card({ owner_kind: 'realtor', photo: null, market: { delta_pct: 22 } }));
  assert.ok(good.score >= 80, String(good.score));
  assert.ok(bad.score < 40, String(bad.score));
  assert.deepEqual(good.reasons.slice(0, 3), ['на 18% ниже рынка', 'дешевле вашего бюджета', 'от хозяина, без комиссии']);
});

test('reads the client\'s wishes against the listing text (ru and uz)', () => {
  const r = req({ raw_text: 'с мебелью и кондиционером, рядом метро' });
  const yes = scoreCard(r, card({ description: 'Квартира с мебелью, кондиционер, 5 минут до метро' }));
  const no = scoreCard(r, card({ description: 'Квартира без мебели' }));
  assert.ok(yes.reasons.includes('с мебелью') && yes.reasons.includes('есть кондиционер'));
  assert.ok(yes.score > no.score + 30);
  assert.ok(scoreCard(req({ raw_text: 'jihozli kvartira' }), card({ description: 'Hamma jihozlari bor' })).reasons.includes('с мебелью'));
});

test('hard noes: pets, kids, who may live there', () => {
  assert.equal(scoreCard(req({ raw_text: 'у нас собака' }), card({ description: 'Животные нельзя' })).blocked, 'pets');
  assert.equal(scoreCard(req({ household: 'students' }), card({ description: 'Студентам не сдаём' })).blocked, 'household');
  assert.equal(scoreCard(req({ household: 'family' }), card({ description: 'Только для девушек' })).blocked, 'household');
  assert.equal(scoreCard(req({ household: 'family' }), card({ description: 'Семейным' })).blocked, null);
});

test('offer note', () => {
  assert.equal(offerNote({ score: 80, reasons: ['на 18% ниже рынка', 'с мебелью'], blocked: null }), 'Подобрано Kalito по вашему Радару: на 18% ниже рынка, с мебелью.');
});
