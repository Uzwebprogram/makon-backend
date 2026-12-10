import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isShared } from '../src/pricecheck.ts';

test('room shares priced per person are recognised (uz latin, uz cyrillic, ru)', () => {
  for (const t of [
    '1 ta qiz olinadi, Chilonzor metrosiga yaqin', '1 ta o\'g\'il bola olinadi', 'Bitta qiz bola kerak', 'SI OLDIDA QIZLARGA IJARA!',
    'Yigitlarga ijara 80$', '1 нафар қиз олинади', 'Қизлар учун жой бор', 'Kvartirant kerak', 'Sherik kerak, 2 xonali',
    'Ищем соседку в 2-комнатную', 'Нужна девушка на подселение', 'Койко-место 60$', 'Цена за место 70$',
  ]) assert.equal(isShared(t), true, t);
});

test('ordinary flats are not room shares', () => {
  for (const t of [
    'Сдаётся 3-комнатная квартира семье, 450$', '2 xonali kvartira ijaraga beriladi, oilaga', 'Chilonzor 9 kvartal, 3/4/5, remont zo\'r',
    'Talabalarga ham beriladi', 'Без животных, только семье', '',
  ]) assert.equal(isShared(t), false, t);
});
