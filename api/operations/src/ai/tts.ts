import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { log } from '../../../lib/log.ts';
import type { Ai } from './core.ts';
import { prepare, verbalize } from './speech.ts';

/**
 * Makonchik's voice: Azure AI Speech neural voices (natural Uzbek and Russian), called over REST.
 * Env: AZURE_SPEECH_KEY + AZURE_SPEECH_REGION (e.g. northeurope); voices TTS_VOICE_UZ / _RU / _EN, TTS_PITCH / TTS_RATE; TTS=off.
 * Text is normalised for speech first (speech.ts: numbers, %, prices, dates and symbols become words in Uzbek).
 * Speech is cut into short phrases (segments()), each synthesised once and kept in operations.tts_cache; answers are
 * glued from cached phrases, fixed lines are made once at start-up (warm()), flat-specific phrases go with the listing. Paid calls go into the AI ledger (feature «tts») and count towards the daily AI budget.
 * Without a key the endpoint answers { audio: null } and the mini-app falls back to the phone's own voice.
 */
export type { Lang } from './speech.ts';
import type { Lang } from './speech.ts';

const VOICES: Record<Lang, string> = {
  // Makonchik is a boy robot: male voices, lifted a little (pitch/rate below) and given a light metallic tone in the app.
  // English uses Davis, which has Azure's emotion styles (cheerful, friendly); the Uzbek and Russian neural voices have none.
  uz: process.env.TTS_VOICE_UZ || 'uz-UZ-SardorNeural',
  ru: process.env.TTS_VOICE_RU || 'ru-RU-DmitryNeural',
  en: process.env.TTS_VOICE_EN || 'en-US-DavisNeural',
};
/**
 * Voices that take <mstts:express-as> styles, and the style each mood uses. Uzbek (Sardor, Madina) and Russian
 * (Dmitry, Svetlana, Dariya) neural voices have no styles in Azure: their emotion comes from pitch, rate and volume only.
 */
const STYLED = new Set(['en-US-DavisNeural', 'en-US-GuyNeural', 'en-US-JasonNeural', 'en-US-TonyNeural', 'en-US-JennyNeural', 'en-US-AriaNeural', 'en-US-SaraNeural', 'en-US-NancyNeural']);
const STYLE: Record<Mood, { style: string; degree: string }> = { joy: { style: 'cheerful', degree: '1.3' }, warm: { style: 'friendly', degree: '1.4' }, ask: { style: 'friendly', degree: '1.2' }, calm: { style: 'friendly', degree: '1' } };
export const styled = (voice: string) => STYLED.has(voice);
const LOCALE: Record<Lang, string> = { uz: 'uz-UZ', ru: 'ru-RU', en: 'en-US' };
const FORMAT = 'audio-24khz-48kbitrate-mono-mp3';
// a small lift keeps the boy-robot character; more than ~+8% makes a neural voice sound strained and foreign
const PITCH = process.env.TTS_PITCH || '+5%';
const RATE = process.env.TTS_RATE || '+2%';
/** Azure neural TTS list price: $15 per million characters after the free 0.5M a month (TTS_FREE_CHARS; on the Free F0 tier Azure stops at that limit). */
export const TTS_USD_PER_CHAR = 15 / 1e6;
export const TTS_FREE_CHARS = Number(process.env.TTS_FREE_CHARS ?? 500_000);
export const TTS_MODEL = 'azure-neural-tts';
const PER_USER_DAILY = Number(process.env.TTS_PER_USER_DAILY) || 120; // answers needing new phrases, per person per day

export const ttsKey = (voice: string, text: string) => createHash('sha256').update(`seg2\u0001${voice}\u0001${FORMAT}\u0001${PITCH}\u0001${RATE}\u0001${text}`).digest('hex').slice(0, 40);

const pct = (v: string) => Number(v.replace('%', '')) || 0;
const sign = (n: number) => `${n >= 0 ? '+' : ''}${n}%`;
const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

export type Mood = 'joy' | 'warm' | 'ask' | 'calm';
const TAG = /^\[(joy|warm|ask|calm)\]\s*/;
/**
 * The robot's "emotions": each sentence gets its own tone. An exclamation («Salom!», «Mana bu sizga to‘g‘ri keladi!»)
 * is brighter and a little quicker, a question warmly lifted, the explanations calm and friendly; short pauses go
 * between sentences. Base pitch/rate come from TTS_PITCH / TTS_RATE; voices with styles also get cheerful / friendly.
 * A sentence ends at . ! ? … followed by a space, so «1.5», «21.12.2026» and «m.» inside a phrase do not cut it.
 */
export function moods(text: string): { s: string; mood: Mood }[] {
  // the advisor's spoken answers lead each sentence with a mood tag ([joy] [warm] [ask] [calm]); it wins over punctuation
  const parts = text.split(/(?<=[.!?…])\s+|\s+(?=\[(?:joy|warm|ask|calm)\])/).map(x => x.trim()).filter(Boolean);
  if (!parts.length) parts.push(text);
  return parts.map(p => {
    const tag = p.match(TAG)?.[1] as Mood | undefined;
    const s = p.replace(TAG, '').trim();
    return { s, mood: tag ?? (/!\s*$/.test(s) ? 'joy' : /\?\s*$/.test(s) ? 'ask' : 'calm') };
  }).filter(x => x.s);
}
/** Text the advisor wrote for speech (mood tags): unique to one answer, so it is cut by sentence only (fewer Azure calls). */
export const tagged = (text: string) => /\[(?:joy|warm|ask|calm)\]/.test(text);
const TONE = { joy: { p: 6, r: 5, v: 'loud' }, warm: { p: 3, r: -1, v: 'medium' }, ask: { p: 4, r: 1, v: 'medium' }, calm: { p: 0, r: -2, v: 'medium' } } as const;

/** A piece of speech: a phrase (cached on its own) or a pause between phrases. */
export type Seg = { kind: 'say'; text: string; mood: Mood } | { kind: 'pause'; ms: number };
const PAUSE_SENTENCE = 260, PAUSE_COMMA = 120;

/**
 * Splits what the robot says into short reusable phrases: sentences, then commas and colons. «2 xonali»,
 * «siz qidirgandek», «oyiga 550 dollar» or «Narx bozor darajasida» are then the same phrase in every listing, so
 * each is synthesised (and paid) once and later answers are glued from the cache. Only the last phrase of an
 * exclamation or a question keeps its «!» / «?», which is where the voice rises.
 */
export function segments(text: string): Seg[] {
  const out: Seg[] = [];
  const whole = tagged(text);
  for (const { s, mood } of moods(text)) {
    const end = /!\s*$/.test(s) ? '!' : /\?\s*$/.test(s) ? '?' : mood === 'joy' ? '!' : mood === 'ask' ? '?' : '';
    const bits = (whole ? [s] : s.split(/\s*[,:;]\s+|\s+[—–]\s+/)).map(b => b.replace(/[.!?…,:;]+$/g, '').trim()).filter(Boolean);
    bits.forEach((b, i) => {
      if (out.length) out.push({ kind: 'pause', ms: i === 0 ? PAUSE_SENTENCE : PAUSE_COMMA });
      out.push({ kind: 'say', text: i === bits.length - 1 ? b + end : b, mood });
    });
  }
  return out;
}

export function ssml(text: string, lang: Lang, voice: string, mood: Mood = 'calm'): string {
  const t = TONE[mood];
  const body = `<prosody pitch="${sign(pct(PITCH) + t.p)}" rate="${sign(pct(RATE) + t.r)}" volume="${t.v}">${esc(text)}</prosody>`;
  const inner = styled(voice) ? `<mstts:express-as style="${STYLE[mood].style}" styledegree="${STYLE[mood].degree}">${body}</mstts:express-as>` : body;
  return `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="${LOCALE[lang]}"><voice name="${voice}">`
    + `${inner}</voice></speak>`;
}
/** The words the voice is given for a phrase (numbers, %, prices… as words) and the cache key of its audio. */
export const spoken = (g: Seg, lang: Lang) => (g.kind === 'pause' ? `<pause ${g.ms}>` : verbalize(g.text, lang));
export const segKey = (g: Seg, lang: Lang, voice: string) => (g.kind === 'pause' ? ttsKey(voice, spoken(g, lang)) : ttsKey(voice, `${g.mood}\u0001${spoken(g, lang)}`));
const pauseSsml = (lang: Lang, voice: string, ms: number) =>
  `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${LOCALE[lang]}"><voice name="${voice}"><break time="${ms}ms"/></voice></speak>`;
/** Phrases that mention a particular flat: a number or a place name. They are tied to the listing and go when it does. */
export const specific = (text: string) => /\d/.test(text) || /^[\p{Lu}]/u.test(text) && !/^(Salom|Sizga|Tanlang|Привет|Помогу|Что|Hi|Mana|Yana|Narx|Egasining|Tekshirilgan|Komissiyasiz|Yangi|Hozircha|Yordam|Nimani|Studiya|Вот|А ещё|Цена|Сдаёт|Проверенный|Без|Новое|Пока|Нужна|Выберите|Студия|This|And|Market|Let|Verified|No|New|Need|Pick|A studio)\b/u.test(text);

/**
 * The robot's fixed lines, synthesised once at start-up and kept for good (pinned): they never cost again.
 * Texts as the mini-app sends them (src/i18n.ts rb* keys after forSpeech); any phrase they split into is pinned.
 */
export const FIXED: Record<Lang, string[]> = {
  uz: ['Salom, men Makonchikman! Sizga uy topishda yordam beraman. Nimani ko‘rsatay? Tanlang, xaritada olib boraman.', 'Mana bu sizga to‘g‘ri keladi!', 'Yana mana bu variant!',
    'Hozircha to‘liq mos keladigan kvartira yo‘q.', 'Narx bozor darajasida, ortiqcha to‘lovsiz.', 'Egasining o‘zi ijaraga beradi: vositachisiz.',
    'Tekshirilgan egasi.', 'Komissiyasiz.', 'Yangi: bugun chiqdi.', 'Studiya, siz qidirgandek.', '1 xonali, siz qidirgandek.', '2 xonali, siz qidirgandek.',
    '3 xonali, siz qidirgandek.', '4 xonali, siz qidirgandek.', '1 xonali kvartira.', '2 xonali kvartira.', '3 xonali kvartira.', '4 xonali kvartira.', 'birinchi ham, oxirgi ham emas.', 'keng.'],
  ru: ['Привет, я Макончик! Помогу найти квартиру. Что показать? Выберите, и я отведу вас на карте.', 'Вот это вам подойдёт!', 'А ещё вот этот вариант!',
    'Пока нет квартир, которые подходят полностью.', 'Цена по рынку, без переплаты.', 'Сдаёт сам хозяин: без посредников.',
    'Проверенный хозяин.', 'Без комиссии.', 'Новое: появилось сегодня.', 'Студия, как вы ищете.', '1 комн., как вы ищете.', '2 комн., как вы ищете.', '3 комн., как вы ищете.'],
  en: [],
};

export class Tts {
  private pool: Pool;
  private ai: Ai;
  private used = new Map<string, number>();
  private usedDay = '';
  private failedUntil = 0;
  constructor(pool: Pool, ai: Ai) { this.pool = pool; this.ai = ai; }

  get configured(): boolean {
    return Boolean(process.env.AZURE_SPEECH_KEY && process.env.AZURE_SPEECH_REGION) && (process.env.TTS ?? 'on').toLowerCase() !== 'off';
  }

  /**
   * The robot's words as one mp3 (base64), glued from cached phrases; only phrases never heard before go to Azure.
   * null when a missing phrase cannot be made (not configured, over budget or the person's daily limit, Azure failing):
   * the app then uses the phone's voice. `listingId` ties the flat-specific phrases to that listing.
   */
  async speak(subject: string, text: string, lang: Lang, listingId: number | null = null): Promise<{ audio: string | null; mime: string; cached: boolean }> {
    const none = { audio: null, mime: 'audio/mpeg', cached: false };
    const voice = VOICES[lang];
    const segs = segments(prepare(text, lang)).slice(0, 40);
    const keyOf = (g: Seg) => segKey(g, lang, voice);
    const keys = [...new Set(segs.map(keyOf))];
    const have = new Map<string, Buffer>((await this.pool.query(`UPDATE operations.tts_cache SET hits = hits + 1, used_at = now() WHERE key = ANY($1::text[]) RETURNING key, audio`, [keys])).rows
      .map(r => [r.key as string, r.audio as Buffer]));
    const missing = segs.filter((g, i) => !have.has(keyOf(g)) && segs.findIndex(x => keyOf(x) === keyOf(g)) === i);
    if (missing.length) {
      if (!this.configured || Date.now() < this.failedUntil || !(await this.ai.withinBudget())) return none;
      const day = new Date().toISOString().slice(0, 10);
      if (day !== this.usedDay) { this.used.clear(); this.usedDay = day; }
      const n = this.used.get(subject) ?? 0;
      if (n >= PER_USER_DAILY) return none;
      this.used.set(subject, n + 1);
      // a few at a time: the Free tier allows about 20 requests a minute
      for (let i = 0; i < missing.length; i += 3) {
        const made = await Promise.all(missing.slice(i, i + 3).map(g => this.make(g, lang, voice, keyOf(g), false)));
        if (made.some(b => !b)) return none;
        missing.slice(i, i + 3).forEach((g, k) => have.set(keyOf(g), made[k]!));
      }
    }
    if (listingId) {
      const own = segs.filter(g => g.kind === 'say' && specific(g.text)).map(keyOf);
      if (own.length) await this.pool.query(`INSERT INTO operations.tts_listing (key, listing_id) SELECT unnest($1::text[]), $2 ON CONFLICT DO NOTHING`, [[...new Set(own)], listingId]).catch(() => {});
    }
    const hits = keys.length - missing.length;
    if (hits) await this.pool.query(`INSERT INTO operations.ai_usage (day, feature, model, cache_hits) VALUES (current_date, 'tts', 'cache', $1)
      ON CONFLICT (day, feature, model) DO UPDATE SET cache_hits = ai_usage.cache_hits + excluded.cache_hits`, [hits]).catch(() => {});
    return { audio: Buffer.concat(segs.map(g => have.get(keyOf(g))!)).toString('base64'), mime: 'audio/mpeg', cached: missing.length === 0 };
  }

  /** Synthesises one phrase (or pause) with Azure, stores it and books the characters. */
  private async make(g: Seg, lang: Lang, voice: string, key: string, pinned: boolean): Promise<Buffer | null> {
    const region = process.env.AZURE_SPEECH_REGION!.trim();
    const words = spoken(g, lang);
    const body = g.kind === 'pause' ? pauseSsml(lang, voice, g.ms) : ssml(words, lang, voice, g.mood);
    const chars = g.kind === 'pause' ? 0 : words.length;
    let res: Response;
    try {
      res = await fetch(`https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`, {
        method: 'POST',
        headers: { 'Ocp-Apim-Subscription-Key': process.env.AZURE_SPEECH_KEY!.trim(), 'Content-Type': 'application/ssml+xml', 'X-Microsoft-OutputFormat': FORMAT, 'User-Agent': 'makon-tts' },
        body, signal: AbortSignal.timeout(12_000),
      });
    } catch (err) {
      log('warn', 'tts: Azure unreachable', { error: String(err) });
      return null;
    }
    if (!res.ok) {
      // a wrong key or region: stop calling for 10 minutes instead of failing every sentence
      if (res.status === 401 || res.status === 403 || res.status === 404) this.failedUntil = Date.now() + 10 * 60_000;
      log('warn', 'tts: Azure error', { status: res.status, error: (await res.text().catch(() => '')).slice(0, 200) });
      return null;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    await this.pool.query(`INSERT INTO operations.tts_cache (key, voice, mime, audio, chars, pinned, text) VALUES ($1, $2, 'audio/mpeg', $3, $4, $5, $6)
      ON CONFLICT (key) DO UPDATE SET pinned = tts_cache.pinned OR excluded.pinned`, [key, voice, buf, chars, pinned, words]).catch(() => {});
    await this.pool.query(`INSERT INTO operations.ai_usage (day, feature, model, calls, input_tokens, cost_usd) VALUES (current_date, 'tts', $1, 1, $2, $3)
      ON CONFLICT (day, feature, model) DO UPDATE SET calls = ai_usage.calls + 1, input_tokens = ai_usage.input_tokens + excluded.input_tokens, cost_usd = ai_usage.cost_usd + excluded.cost_usd`,
    [TTS_MODEL, chars, billable(await this.monthChars(), chars) * TTS_USD_PER_CHAR]).catch(err => log('warn', 'tts usage not recorded', { error: String(err) }));
    return buf;
  }

  /** Makes the fixed lines (and both pauses) once and pins them; slow on purpose so the Free tier's rate limit is never hit. */
  async warm(): Promise<number> {
    if (!this.configured) return 0;
    let made = 0;
    for (const lang of ['uz', 'ru'] as Lang[]) {
      const voice = VOICES[lang];
      const segs: Seg[] = [{ kind: 'pause', ms: PAUSE_SENTENCE }, { kind: 'pause', ms: PAUSE_COMMA }, ...FIXED[lang].flatMap(t => segments(prepare(t, lang))).filter(g => g.kind === 'say')];
      for (const g of segs) {
        const key = segKey(g, lang, voice);
        const r = await this.pool.query(`UPDATE operations.tts_cache SET pinned = true WHERE key = $1`, [key]);
        if (r.rowCount) continue;
        if (Date.now() < this.failedUntil || !(await this.make(g, lang, voice, key, true))) return made;
        made++;
        await new Promise(res => setTimeout(res, 3500));
      }
    }
    return made;
  }

  /** Characters sent to Azure since the 1st of this month (UTC), before this call. */
  async monthChars(): Promise<number> {
    const row = (await this.pool.query(`SELECT coalesce(sum(input_tokens), 0)::bigint AS n FROM operations.ai_usage
      WHERE feature = 'tts' AND model = $1 AND day >= date_trunc('month', current_date)`, [TTS_MODEL]).catch(() => ({ rows: [{ n: 0 }] }))).rows[0];
    return Number(row.n);
  }

  /** For the admin «AI spend» page: this month's characters, the free allowance left and what it cost. */
  async usage(): Promise<{ configured: boolean; region: string | null; voices: Record<Lang, string>; pitch: string; rate: string;
    month_chars: number; free_chars: number; free_left: number; month_usd: number; month_calls: number; month_cache_hits: number; cached_sentences: number; pinned: number; failing: boolean }> {
    const m = (await this.pool.query(`SELECT coalesce(sum(input_tokens) FILTER (WHERE model = $1), 0)::bigint AS chars, coalesce(sum(calls) FILTER (WHERE model = $1), 0)::int AS calls,
        coalesce(sum(cache_hits), 0)::int AS hits
      FROM operations.ai_usage WHERE feature = 'tts' AND day >= date_trunc('month', current_date)`, [TTS_MODEL])).rows[0];
    const c = (await this.pool.query(`SELECT count(*)::int AS n, count(*) FILTER (WHERE pinned)::int AS pinned FROM operations.tts_cache`)).rows[0];
    const chars = Number(m.chars);
    return {
      configured: this.configured, region: process.env.AZURE_SPEECH_REGION?.trim() || null, voices: VOICES, pitch: PITCH, rate: RATE,
      // paid = only what went past the free allowance this month
      month_chars: chars, free_chars: TTS_FREE_CHARS, free_left: Math.max(0, TTS_FREE_CHARS - chars), month_usd: billable(0, chars) * TTS_USD_PER_CHAR,
      month_calls: Number(m.calls), month_cache_hits: Number(m.hits), cached_sentences: Number(c.n), pinned: Number(c.pinned), failing: Date.now() < this.failedUntil,
    };
  }

  /**
   * Housekeeping: phrases of listings that are no longer active (archived, hidden, deleted) are removed, unless
   * another active listing still uses them; unpinned phrases nobody played for 60 days go too.
   */
  async cleanup(listingsActive?: (ids: number[]) => Promise<Set<number>>): Promise<void> {
    if (listingsActive) {
      const ids = (await this.pool.query(`SELECT DISTINCT listing_id FROM operations.tts_listing`)).rows.map(r => Number(r.listing_id));
      const dead: number[] = [];
      for (let i = 0; i < ids.length; i += 200) {
        const chunk = ids.slice(i, i + 200);
        const alive = await listingsActive(chunk).catch(() => null);
        if (!alive) return; // listings service unreachable: try again next time rather than delete live phrases
        dead.push(...chunk.filter(id => !alive.has(id)));
      }
      if (dead.length) {
        // only phrases that belonged to those flats are candidates; general phrases («siz qidirgandek») are never linked
        const keys = (await this.pool.query(`DELETE FROM operations.tts_listing WHERE listing_id = ANY($1::bigint[]) RETURNING key`, [dead])).rows.map(r => r.key as string);
        const gone = await this.pool.query(`DELETE FROM operations.tts_cache c WHERE c.key = ANY($1::text[]) AND NOT c.pinned
          AND NOT EXISTS (SELECT 1 FROM operations.tts_listing t WHERE t.key = c.key)`, [[...new Set(keys)]]);
        log('info', 'tts: phrases of inactive listings removed', { listings: dead.length, phrases: gone.rowCount ?? 0 });
      }
    }
    await this.pool.query(`DELETE FROM operations.tts_cache WHERE NOT pinned AND used_at < now() - interval '60 days'`);
  }
}

/** Characters of this call that are paid: whatever goes past the free monthly allowance. */
export function billable(usedBefore: number, chars: number, free = TTS_FREE_CHARS): number {
  return Math.max(0, usedBefore + chars - Math.max(free, usedBefore));
}
