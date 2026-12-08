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
