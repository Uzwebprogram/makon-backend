import { createHash } from 'node:crypto';
import type { Pool } from 'pg';
import { log } from '../../../lib/log.ts';
import type { Ai } from './core.ts';

/**
 * Makonchik's voice: Azure AI Speech neural voices (natural Uzbek and Russian), called over REST.
 * Env: AZURE_SPEECH_KEY + AZURE_SPEECH_REGION (e.g. northeurope); voices TTS_VOICE_UZ / _RU / _EN, TTS_PITCH / TTS_RATE; TTS=off.
 * Every distinct sentence is synthesised once and kept in operations.tts_cache, so the robot's repeated phrases cost
 * nothing after the first time. Paid calls go into the AI ledger (feature «tts») and count towards the daily AI budget.
 * Without a key the endpoint answers { audio: null } and the mini-app falls back to the phone's own voice.
 */
export type Lang = 'uz' | 'ru' | 'en';

const VOICES: Record<Lang, string> = {
  // Makonchik is a boy robot: male voices, lifted a little (pitch/rate below) and given a light metallic tone in the app
  uz: process.env.TTS_VOICE_UZ || 'uz-UZ-SardorNeural',
  ru: process.env.TTS_VOICE_RU || 'ru-RU-DmitryNeural',
  en: process.env.TTS_VOICE_EN || 'en-US-AndrewNeural',
};
const LOCALE: Record<Lang, string> = { uz: 'uz-UZ', ru: 'ru-RU', en: 'en-US' };
const FORMAT = 'audio-24khz-48kbitrate-mono-mp3';
const PITCH = process.env.TTS_PITCH || '+12%';
const RATE = process.env.TTS_RATE || '+6%';
/** Azure neural TTS list price: $15 per million characters after the free 0.5M a month (TTS_FREE_CHARS; on the Free F0 tier Azure stops at that limit). */
export const TTS_USD_PER_CHAR = 15 / 1e6;
export const TTS_FREE_CHARS = Number(process.env.TTS_FREE_CHARS ?? 500_000);
export const TTS_MODEL = 'azure-neural-tts';
const PER_USER_DAILY = Number(process.env.TTS_PER_USER_DAILY) || 120; // new (uncached) sentences per person per day

export const ttsKey = (voice: string, text: string) => createHash('sha256').update(`emo1\u0001${voice}\u0001${FORMAT}\u0001${PITCH}\u0001${RATE}\u0001${text}`).digest('hex').slice(0, 40);

const pct = (v: string) => Number(v.replace('%', '')) || 0;
const sign = (n: number) => `${n >= 0 ? '+' : ''}${n}%`;
const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

/**
 * The robot's "emotions": the selected voices have no Azure emotion styles, so each sentence gets its own tone.
 * An exclamation («Mana bu sizga to‘g‘ri keladi!») is lifted and quicker, a question a little lifted, the
 * explanations calmer; short pauses go between sentences. Base pitch/rate come from TTS_PITCH / TTS_RATE.
 */
export function moods(text: string): { s: string; mood: 'joy' | 'ask' | 'calm' }[] {
  const parts = text.match(/[^.!?…]+[.!?…]*/g)?.map(x => x.trim()).filter(Boolean) ?? [text];
  return parts.map(s => ({ s, mood: /!\s*$/.test(s) ? 'joy' : /\?\s*$/.test(s) ? 'ask' : 'calm' }));
}
const TONE = { joy: { p: 10, r: 8, v: 'loud' }, ask: { p: 6, r: 2, v: 'medium' }, calm: { p: -2, r: -3, v: 'medium' } } as const;

export function ssml(text: string, lang: Lang, voice: string): string {
  const body = moods(text).map(({ s, mood }) => {
    const t = TONE[mood];
    return `<prosody pitch="${sign(pct(PITCH) + t.p)}" rate="${sign(pct(RATE) + t.r)}" volume="${t.v}">${esc(s)}</prosody>`;
  }).join('<break time="280ms"/>');
  return `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${LOCALE[lang]}"><voice name="${voice}">${body}</voice></speak>`;
}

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

  /** mp3 as base64, or null when there is no voice (not configured, over budget or limit, Azure failing). */
  async speak(subject: string, text: string, lang: Lang): Promise<{ audio: string | null; mime: string; cached: boolean }> {
    const none = { audio: null, mime: 'audio/mpeg', cached: false };
    const voice = VOICES[lang];
    const key = ttsKey(voice, text);
    const hit = (await this.pool.query(`UPDATE operations.tts_cache SET hits = hits + 1, used_at = now() WHERE key = $1 RETURNING mime, encode(audio, 'base64') AS audio`, [key])).rows[0];
    if (hit) {
      await this.pool.query(`INSERT INTO operations.ai_usage (day, feature, model, cache_hits) VALUES (current_date, 'tts', 'cache', 1)
        ON CONFLICT (day, feature, model) DO UPDATE SET cache_hits = ai_usage.cache_hits + 1`).catch(() => {});
      return { audio: String(hit.audio).replace(/\s+/g, ''), mime: hit.mime, cached: true };
    }
    if (!this.configured || Date.now() < this.failedUntil || !(await this.ai.withinBudget())) return none;
    const day = new Date().toISOString().slice(0, 10);
    if (day !== this.usedDay) { this.used.clear(); this.usedDay = day; }
    const n = this.used.get(subject) ?? 0;
    if (n >= PER_USER_DAILY) return none;
    this.used.set(subject, n + 1);

    const region = process.env.AZURE_SPEECH_REGION!.trim();
    let res: Response;
    try {
      res = await fetch(`https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`, {
        method: 'POST',
        headers: { 'Ocp-Apim-Subscription-Key': process.env.AZURE_SPEECH_KEY!.trim(), 'Content-Type': 'application/ssml+xml', 'X-Microsoft-OutputFormat': FORMAT, 'User-Agent': 'makon-tts' },
        body: ssml(text, lang, voice),
        signal: AbortSignal.timeout(12_000),
      });
    } catch (err) {
      log('warn', 'tts: Azure unreachable', { error: String(err) });
      return none;
    }
    if (!res.ok) {
      // a wrong key or region: stop calling for 10 minutes instead of failing every sentence
      if (res.status === 401 || res.status === 403 || res.status === 404) this.failedUntil = Date.now() + 10 * 60_000;
      log('warn', 'tts: Azure error', { status: res.status, error: (await res.text().catch(() => '')).slice(0, 200) });
      return none;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    await this.pool.query(`INSERT INTO operations.tts_cache (key, voice, mime, audio, chars) VALUES ($1, $2, 'audio/mpeg', $3, $4) ON CONFLICT (key) DO NOTHING`, [key, voice, buf, text.length]).catch(() => {});
    await this.pool.query(`INSERT INTO operations.ai_usage (day, feature, model, calls, input_tokens, cost_usd) VALUES (current_date, 'tts', $1, 1, $2, $3)
      ON CONFLICT (day, feature, model) DO UPDATE SET calls = ai_usage.calls + 1, input_tokens = ai_usage.input_tokens + excluded.input_tokens, cost_usd = ai_usage.cost_usd + excluded.cost_usd`,
    [TTS_MODEL, text.length, billable(await this.monthChars(), text.length) * TTS_USD_PER_CHAR]).catch(err => log('warn', 'tts usage not recorded', { error: String(err) }));
    return { audio: buf.toString('base64'), mime: 'audio/mpeg', cached: false };
  }

  /** Characters sent to Azure since the 1st of this month (UTC), before this call. */
  async monthChars(): Promise<number> {
    const row = (await this.pool.query(`SELECT coalesce(sum(input_tokens), 0)::bigint AS n FROM operations.ai_usage
      WHERE feature = 'tts' AND model = $1 AND day >= date_trunc('month', current_date)`, [TTS_MODEL]).catch(() => ({ rows: [{ n: 0 }] }))).rows[0];
    return Number(row.n);
  }

  /** For the admin «AI spend» page: this month's characters, the free allowance left and what it cost. */
  async usage(): Promise<{ configured: boolean; region: string | null; voices: Record<Lang, string>; pitch: string; rate: string;
    month_chars: number; free_chars: number; free_left: number; month_usd: number; month_calls: number; month_cache_hits: number; cached_sentences: number; failing: boolean }> {
    const m = (await this.pool.query(`SELECT coalesce(sum(input_tokens) FILTER (WHERE model = $1), 0)::bigint AS chars, coalesce(sum(calls) FILTER (WHERE model = $1), 0)::int AS calls,
        coalesce(sum(cache_hits), 0)::int AS hits, coalesce(sum(cost_usd), 0)::float AS usd
      FROM operations.ai_usage WHERE feature = 'tts' AND day >= date_trunc('month', current_date)`, [TTS_MODEL])).rows[0];
    const cached = Number((await this.pool.query(`SELECT count(*)::int AS n FROM operations.tts_cache`)).rows[0].n);
    const chars = Number(m.chars);
    return {
      configured: this.configured, region: process.env.AZURE_SPEECH_REGION?.trim() || null, voices: VOICES, pitch: PITCH, rate: RATE,
      month_chars: chars, free_chars: TTS_FREE_CHARS, free_left: Math.max(0, TTS_FREE_CHARS - chars), month_usd: Number(m.usd),
      month_calls: Number(m.calls), month_cache_hits: Number(m.hits), cached_sentences: cached, failing: Date.now() < this.failedUntil,
    };
  }

  async cleanup(): Promise<void> {
    await this.pool.query(`DELETE FROM operations.tts_cache WHERE used_at < now() - interval '60 days'`);
  }
}

/** Characters of this call that are paid: whatever goes past the free monthly allowance. */
export function billable(usedBefore: number, chars: number, free = TTS_FREE_CHARS): number {
  return Math.max(0, usedBefore + chars - Math.max(free, usedBefore));
}
