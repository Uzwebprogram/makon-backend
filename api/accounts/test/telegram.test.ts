import assert from 'node:assert/strict';
import { test } from 'node:test';
import { signInitData, verifyInitData } from '../src/telegram.ts';

const BOT = '123456:TEST-token';
const user = { id: 777, first_name: 'Jasur', username: 'jasur', language_code: 'uz' };

test('accepts init data signed with the bot token', () => {
  const v = verifyInitData(signInitData(user, BOT), BOT, 86400);
  assert.equal(v?.user.id, 777);
  assert.equal(v?.user.language_code, 'uz');
});

test('rejects another bot token, tampering and old auth_date', () => {
  const data = signInitData(user, BOT);
  assert.equal(verifyInitData(data, '999:OTHER', 86400), null);
  assert.equal(verifyInitData(data.replace('Jasur', 'Admin'), BOT, 86400), null);
  const old = signInitData(user, BOT, Math.floor(Date.now() / 1000) - 2 * 86400);
  assert.equal(verifyInitData(old, BOT, 86400), null);
  assert.equal(verifyInitData('', BOT, 86400), null);
  assert.equal(verifyInitData(data, '', 86400), null);
});

import { createHmac } from 'node:crypto';
import { normalizePhone, verifyContact } from '../src/telegram.ts';

function signContact(contact: Record<string, unknown>, bot: string, authDate = Math.floor(Date.now() / 1000)) {
  const p = new URLSearchParams({ contact: JSON.stringify(contact), auth_date: String(authDate) });
  const check = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(bot).digest();
  p.set('hash', createHmac('sha256', secret).update(check).digest('hex'));
  return p.toString();
}

test('verifies a shared contact and normalises the phone', () => {
  const raw = signContact({ user_id: 777, phone_number: '998901234567', first_name: 'Jasur' }, BOT);
  assert.deepEqual(verifyContact(raw, BOT, 600), { userId: 777, phone: '+998901234567' });
  assert.equal(verifyContact(raw, '999:OTHER', 600), null);
  assert.equal(verifyContact(raw.replace('777', '778'), BOT, 600), null);
  assert.equal(verifyContact(signContact({ user_id: 777, phone_number: '998901234567' }, BOT, Math.floor(Date.now() / 1000) - 3600), BOT, 600), null);
});

test('normalizePhone keeps only Uzbek numbers', () => {
  assert.equal(normalizePhone('+998 (90) 123-45-67'), '+998901234567');
  assert.equal(normalizePhone('901234567'), '+998901234567');
  assert.equal(normalizePhone('+7 999 123 45 67'), null);
  assert.equal(normalizePhone(null), null);
});
