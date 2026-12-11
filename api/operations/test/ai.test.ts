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
  assert.match(x, /<voice name="uz-UZ-SardorNeural">/);
  assert.match(x, /2 xonali &lt;yangi&gt; &amp; &quot;arzon&quot;/);
  assert.match(ssml('Mana bu!', 'uz', 'v', 'joy'), /pitch="\+22%" rate="\+14%" volume="loud">Mana bu!/);
  assert.equal(ttsKey('a', 'salom'), ttsKey('a', 'salom'));
  assert.notEqual(ttsKey('a', 'salom'), ttsKey('b', 'salom'));
});

test('tts: speech is cut into reusable phrases; only the last phrase keeps ! or ?', async () => {
  const { segments } = await import('../src/ai/tts.ts');
  const g = segments('Mana bu sizga to‘g‘ri keladi! 2 xonali, siz qidirgandek. Oyiga 550 dollar: Yunusobod — metro yonida.');
  const say = g.filter(x => x.kind === 'say').map(x => (x as { text: string }).text);
  assert.deepEqual(say, ['Mana bu sizga to‘g‘ri keladi!', '2 xonali', 'siz qidirgandek', 'Oyiga 550 dollar', 'Yunusobod', 'metro yonida']);
  const pauses = g.filter(x => x.kind === 'pause').map(x => (x as { ms: number }).ms);
  assert.deepEqual(pauses, [260, 120, 260, 120, 120]);
  // the same phrase in another flat's sentence is the same cache entry
  const other = segments('3 xonali kvartira. 2 xonali, siz qidirgandek.').filter(x => x.kind === 'say').map(x => (x as { text: string }).text);
  assert.ok(other.includes('siz qidirgandek'));
});

test('tts: phrases naming a flat (numbers, places) are tied to the listing, general ones are shared', async () => {
  const { specific, FIXED, segments } = await import('../src/ai/tts.ts');
  assert.equal(specific('Oyiga 550 dollar'), true);
  assert.equal(specific('Yunusobod'), true);
  assert.equal(specific('siz qidirgandek'), false);
  assert.equal(specific('Narx bozor darajasida'), false);
  assert.equal(specific('Mana bu sizga to‘g‘ri keladi!'), false);
  // fixed lines are made once at start-up: none of their phrases may be flat-specific, apart from the room counts (pinned, so never removed)
  for (const line of FIXED.uz) for (const g of segments(line)) if (g.kind === 'say' && !/^\d xonali/.test(g.text)) assert.equal(specific(g.text), false, g.text);
});

test('tts: only characters past the free monthly allowance are paid', async () => {
  const { billable } = await import('../src/ai/tts.ts');
  assert.equal(billable(0, 100, 500_000), 0);
  assert.equal(billable(499_950, 100, 500_000), 50);
  assert.equal(billable(600_000, 100, 500_000), 100);
});
