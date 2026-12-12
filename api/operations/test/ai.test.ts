import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pickListings, plain, splitSpeech } from '../src/ai/advisor.ts';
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
  assert.match(ssml('Mana bu!', 'uz', 'v', 'joy'), /pitch="\+11%" rate="\+7%" volume="loud">Mana bu!/);
  // Uzbek and Russian voices have no Azure styles: prosody only; English Davis gets cheerful / friendly
  assert.doesNotMatch(ssml('Salom!', 'uz', 'uz-UZ-SardorNeural', 'joy'), /express-as/);
  assert.match(ssml('Hi!', 'en', 'en-US-DavisNeural', 'joy'), /<mstts:express-as style="cheerful" styledegree="1.3">/);
  assert.match(ssml('Which one?', 'en', 'en-US-DavisNeural', 'ask'), /style="friendly"/);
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

const say = (text: string, lang: 'uz' | 'ru' | 'en') => import('../src/ai/tts.ts').then(({ segments }) => import('../src/ai/speech.ts').then(({ prepare, verbalize }) =>
  segments(prepare(text, lang)).filter(g => g.kind === 'say').map(g => verbalize((g as { text: string }).text, lang))));

test('speech: Uzbek numbers, ordinals and decimals are read as words', async () => {
  const { uzNumber, uzOrdinal } = await import('../src/ai/speech.ts');
  assert.equal(uzNumber(0), 'nol');
  assert.equal(uzNumber(15), 'o‘n besh');
  assert.equal(uzNumber(100), 'yuz');
  assert.equal(uzNumber(550), 'besh yuz ellik');
  assert.equal(uzNumber(1001), 'ming bir');
  assert.equal(uzNumber(1_200_000), 'bir million ikki yuz ming');
  assert.equal(uzNumber(2026), 'ikki ming yigirma olti');
  assert.equal(uzOrdinal(1), 'birinchi');
  assert.equal(uzOrdinal(2), 'ikkinchi');
  assert.equal(uzOrdinal(21), 'yigirma birinchi');
  assert.equal(uzOrdinal(40), 'qirqinchi');
});

test('speech: Uzbek percents, prices, units, floors, ranges and dates are said, not skipped', async () => {
  assert.deepEqual(await say('Atrofdagi o‘xshash kvartiralardan 15% arzon.', 'uz'), ['Atrofdagi oʻxshash kvartiralardan oʻn besh foiz arzon']);
  assert.deepEqual(await say('Oyiga 550 dollar, 700 dollar gacha byudjetga sig‘adi.', 'uz'), ['Oyiga besh yuz ellik dollar', 'yetti yuz dollar gacha byudjetga sigʻadi']);
  assert.deepEqual(await say('2 xonaga 75 m², keng.', 'uz'), ['ikki xonaga yetmish besh kvadrat metr', 'keng']);
  assert.deepEqual(await say('7/9 qavat: birinchi ham, oxirgi ham emas.', 'uz'), ['toʻqqiz qavatli uyning yettinchi qavati', 'birinchi ham', 'oxirgi ham emas']);
  assert.deepEqual(await say('Narxi 1 200 000 so‘m, ya’ni taxminan $95.', 'uz'), ['Narxi bir million ikki yuz ming soʻm', 'yaʼni taxminan toʻqson besh dollar']);
  assert.deepEqual(await say('500-700$ oralig‘ida 3-4 xonali', 'uz'), ['besh yuzdan yetti yuzgacha dollar oraligʻida uch-toʻrt xonali']);
  assert.deepEqual(await say('Narx 1,5 mln so‘m 🏠 **zo‘r**', 'uz'), ['Narx bir yarim million soʻm zoʻr']);
  assert.deepEqual(await say('Ko‘rish 21.12.2026 soat 14:30 da', 'uz'), ['Koʻrish yigirma birinchi dekabr ikki ming yigirma oltinchi yil soat oʻn toʻrt oʻttiz da']);
  assert.deepEqual(await say('tel +998 90 123 45 07', 'uz'), ['tel plyus toʻqqiz yuz toʻqson sakkiz, toʻqson, yuz yigirma uch, qirq besh, nol yetti']);
  assert.deepEqual(await say('m. Chilonzor yonida, 12 ta rasm, 0,5 km', 'uz'), ['metro Chilonzor yonida', 'oʻn ikkita rasm', 'yarim kilometr']);
});

test('speech: Cyrillic in Uzbek text is transliterated and o‘/g‘ use the Uzbek letter ʻ', async () => {
  const { uzApostrophes } = await import('../src/ai/speech.ts');
  assert.equal(uzApostrophes("o'zbek g‘isht to`g'ri ma’lum"), 'oʻzbek gʻisht toʻgʻri maʼlum');
  assert.deepEqual(await say('Чиланзар, ул. Бунёдкор 12', 'uz'), ['Chilanzar', 'Bunyodkor koʻchasi oʻn ikki']);
});

test('speech: a decimal or date does not cut the sentence; Russian and English keep their own number reading', async () => {
  const { segments } = await import('../src/ai/tts.ts');
  assert.equal(segments('Narx 1.5 mln. Ko‘rish 21.12.2026 kuni.').filter(g => g.kind === 'say').length, 2);
  assert.deepEqual(await say('На 15% дешевле, 75 м²', 'ru'), ['На 15% дешевле', '75 квадратных метров']);
  assert.deepEqual(await say('**Great** price 🎉, 15% cheaper', 'en'), ['Great price', '15% cheaper']);
});

test('tts: the cache key follows the spoken words, so «15%» and «15 foiz» share one audio', async () => {
  const { segKey } = await import('../src/ai/tts.ts');
  const a = segKey({ kind: 'say', text: '15% arzon', mood: 'calm' }, 'uz', 'v');
  assert.equal(a, segKey({ kind: 'say', text: 'o‘n besh foiz arzon', mood: 'calm' }, 'uz', 'v'));
  assert.notEqual(a, segKey({ kind: 'say', text: '15% arzon', mood: 'joy' }, 'uz', 'v'));
});

test('advisor: an empty answer is asked for once more, keeping user/assistant alternation', async () => {
  const { answerNow } = await import('../src/ai/advisor.ts');
  const calls: any[] = [];
  const ai: any = {
    api: () => ({ messages: { create: async (req: any) => { calls.push(req); return { content: [{ type: 'text', text: '#12 arzonroq, 450$' }], usage: {} }; } } }),
    record: async () => {}, onError: () => {},
  };
  const afterTools: any[] = [
    { role: 'user', content: 'Shunga o‘xshash, arzonroqlarini ko‘rsat' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'search_listings', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: '{}' }] },
  ];
  assert.equal(await answerNow({ ai }, [], afterTools), '#12 arzonroq, 450$');
  assert.deepEqual(calls[0].tool_choice, { type: 'none' });
  const sent = calls[0].messages;
  assert.equal(sent.length, 3);
  assert.equal(sent[2].content.length, 2); // tool result + nudge in the same user turn
  assert.equal(afterTools[2].content.length, 1); // the caller's history is not changed

  await answerNow({ ai }, [], [{ role: 'user', content: 'salom' }, { role: 'assistant', content: [{ type: 'text', text: 'x' }] }]);
  assert.equal(calls[1].messages.at(-1).role, 'user');

  const broken: any = { ...ai, api: () => ({ messages: { create: async () => { throw new Error('down'); } } }) };
  assert.equal(await answerNow({ ai: broken }, [], afterTools), '');
});

test('advisor: the spoken block is taken off the answer and cleaned to known mood tags', () => {
  const r = splitSpeech('Topdim: #12, 2 xonali, 550$.\n<speech>\n[joy] Zo‘r variant topdim! [WARM] Sizga yoqadi deb o‘ylayman. [shout] <b>Oyiga</b> 550 dollar. [ask] Ko‘ramizmi?\n</speech>');
  assert.equal(r.shown, 'Topdim: #12, 2 xonali, 550$.');
  assert.equal(r.speech, '[joy] Zo‘r variant topdim! [warm] Sizga yoqadi deb o‘ylayman. Oyiga 550 dollar. [ask] Ko‘ramizmi?');
  assert.deepEqual(splitSpeech('Faqat matn.'), { shown: 'Faqat matn.', speech: null });
  // a cut-off block still comes off the screen text; an empty one gives no speech
  assert.equal(splitSpeech('Javob. <speech>[joy] Zo‘r').shown, 'Javob.');
  assert.equal(splitSpeech('Javob. <speech>[joy] </speech>').speech, null);
  assert.ok(splitSpeech('x <speech>[calm] ' + 'a'.repeat(900) + '</speech>').speech!.length <= 500);
});

test('tts: mood tags set each sentence\'s tone and keep a spoken answer in whole sentences', async () => {
  const { moods, segments, ssml } = await import('../src/ai/tts.ts');
  assert.deepEqual(moods('[warm] Salom do‘stim. [joy] Zo‘r variant topdim, metro yonida! [ask] Ko‘ramizmi?').map(x => x.mood), ['warm', 'joy', 'ask']);
  const say = segments('[warm] Salom do‘stim. [joy] Zo‘r variant topdim, metro yonida!').filter(g => g.kind === 'say');
  assert.deepEqual(say.map(g => [(g as { text: string }).text, (g as { mood: string }).mood]), [['Salom do‘stim', 'warm'], ['Zo‘r variant topdim, metro yonida!', 'joy']]);
  // untagged text is still cut at commas for the shared phrase cache
  assert.equal(segments('2 xonali, siz qidirgandek.').filter(g => g.kind === 'say').length, 2);
  assert.match(ssml('Salom', 'uz', 'uz-UZ-SardorNeural', 'warm'), /pitch="\+8%" rate="\+1%" volume="medium"/);
  assert.match(ssml('Hello', 'en', 'en-US-DavisNeural', 'warm'), /style="friendly" styledegree="1.4"/);
});
