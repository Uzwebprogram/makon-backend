import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pickListings, plain } from '../src/ai/advisor.ts';
import { costUsd, textKey } from '../src/ai/core.ts';

test('cost: Haiku 5.5 prices, cache reads 0.1x, cache writes 1.25x', () => {
  const usd = costUsd('claude-haiku-5-5', { input_tokens: 1_000_000, output_tokens: 1_000_000, cache_read_input_tokens: 1_000_000, cache_creation_input_tokens: 1_000_000 });
  assert.equal(Math.round(usd * 1000) / 1000, 0.1 + 0.5 + 0.01 + 0.125);
});

test('cache key ignores case, spacing, punctuation and phone numbers', () => {
  assert.equal(textKey('ru', 'Двушка в Юнусабаде, до 600$!'), textKey('ru', 'двушка  в юнусабаде до 600$'));
  assert.equal(textKey('x', 'tel +998 90 123-45-67 kvartira'), textKey('x', 'tel +998901234500 kvartira'));
  assert.notEqual(textKey('ru', 'до 600$'), textKey('uz', 'до 600$'));
});

test('advisor shows only flats our tools returned, in the order named, at most 5', () => {
  const seen = new Map([1, 2, 3, 4, 5, 6, 7].map(id => [id, { id }]));
  assert.deepEqual(pickListings('Eng yaxshisi #3, keyin #1. #999 yo‘q, yana #3', seen).map(x => x.id), [3, 1]);
  assert.equal(pickListings('#1 #2 #3 #4 #5 #6 #7', seen).length, 5);
});

test('markdown is stripped for Telegram plain text', () => {
  assert.equal(plain('## Natija\n**#12** — 2 xonali `600$`'), 'Natija\n#12 — 2 xonali 600$');
});

test('tts: SSML escapes the text and names the voice; the cache key depends on voice and text', async () => {
  const { ssml, ttsKey } = await import('../src/ai/tts.ts');
  const x = ssml('2 xonali <yangi> & "arzon"', 'uz', 'uz-UZ-SardorNeural');
  assert.match(x, /xml:lang="uz-UZ"/);
  assert.match(x, /<voice name="uz-UZ-SardorNeural">/);
  assert.match(x, /2 xonali &lt;yangi&gt; &amp; &quot;arzon&quot;/);
  const y = ssml('Mana bu sizga to‘g‘ri keladi! Narx bozor darajasida. Yana?', 'uz', 'v');
  assert.equal((y.match(/<prosody/g) ?? []).length, 3);
  assert.equal((y.match(/<break/g) ?? []).length, 2);
  assert.match(y, /pitch="\+22%" rate="\+14%" volume="loud">Mana bu/);
  assert.equal(ttsKey('a', 'salom'), ttsKey('a', 'salom'));
  assert.notEqual(ttsKey('a', 'salom'), ttsKey('b', 'salom'));
});

test('tts: only characters past the free monthly allowance are paid', async () => {
  const { billable } = await import('../src/ai/tts.ts');
  assert.equal(billable(0, 100, 500_000), 0);
  assert.equal(billable(499_950, 100, 500_000), 50);
  assert.equal(billable(600_000, 100, 500_000), 100);
});
