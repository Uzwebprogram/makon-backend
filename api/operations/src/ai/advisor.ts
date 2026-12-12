import type Anthropic from '@anthropic-ai/sdk';
import type { Pool } from 'pg';
import type { Lang } from '../../../lib/errors.ts';
import { callService } from '../../../lib/internal.ts';
import { log } from '../../../lib/log.ts';
import { type Ai, textKey } from './core.ts';

/**
 * AI advisor ("Kalito maslahatchisi"): a client writes in plain words to the bot or to the robot in the mini-app,
 * Claude answers from OUR catalogue and market prices only, through three tools (search, market prices, one
 * listing). Listings it may show are only ids our tools returned in this turn: it cannot invent a flat.
 *
 * Cost controls: cheap model (AI_ADVISOR_MODEL, default claude-haiku-5-5) at low effort, the static part of the
 * prompt (tools + rules + district list) is prompt-cached, identical first questions are answered from cache for
 * 20 minutes, a per-person daily limit and the global daily budget.
 */
export const ADVISOR_MODEL = process.env.AI_ADVISOR_MODEL || 'claude-haiku-5-5';
const MAX_ROUNDS = 4;
const HISTORY_TURNS = 6; // plain-text turns kept for follow-up questions ("bu qimmatmi?")
const HISTORY_MINUTES = 30;
const CACHE_SECONDS = 20 * 60;

export type AdvisorCard = Record<string, any> & { id: number };
export type AdvisorReply = {
  status: 'ok' | 'limit' | 'off' | 'busy' | 'error';
  text: string;
  listings: AdvisorCard[];
  remaining: number | null;
  cached?: boolean;
  /** Mini-app only: the answer written to be said aloud, each sentence led by a mood tag ([joy] [warm] [ask] [calm]) for the robot's voice. */
  speech?: string;
};
export type AdvisorAsk = { subject: string; lang: Lang; text: string; listingId?: number | null; channel: 'bot' | 'app' };

type Deps = { pool: Pool; ai: Ai; listingsUrl: string; token: string };
type District = { id: number; slug: string; name_ru?: string; name_uz?: string; aliases?: string[]; active?: boolean };

const FALLBACK: Record<AdvisorReply['status'], Record<Lang, string>> = {
  ok: { uz: '', ru: '', en: '' },
  limit: {
    uz: 'Bugungi savollar limiti tugadi (kuniga {n} ta). Ertaga yana yozing, hozircha ilovada filtrlar va Radar orqali qidirishingiz mumkin.',
    ru: 'Лимит вопросов на сегодня исчерпан ({n} в день). Напишите завтра, а пока можно искать в приложении через фильтры и Радар.',
    en: 'You have used today\'s questions ({n} a day). Write again tomorrow; meanwhile use filters and Radar in the app.',
  },
  off: {
    uz: 'Maslahatchi hozir o‘chirilgan. Ilovada filtrlar va Radar orqali qidirib ko‘ring.',
    ru: 'Консультант сейчас выключен. Попробуйте поиск с фильтрами и Радар в приложении.',
    en: 'The advisor is off right now. Try filters and Radar in the app.',
  },
  busy: {
    uz: 'Maslahatchi bugun juda band. Birozdan keyin yozing yoki ilovada qidiring.',
    ru: 'Консультант сегодня перегружен. Напишите чуть позже или поищите в приложении.',
    en: 'The advisor is overloaded today. Try later or search in the app.',
  },
  error: {
    uz: 'Javob bera olmadim, texnik xato. Birozdan keyin qayta urinib ko‘ring.',
    ru: 'Не получилось ответить, техническая ошибка. Попробуйте чуть позже.',
    en: 'Could not answer due to a technical error. Please try again shortly.',
  },
};

const RULES = `You are the Kalito advisor: a friendly assistant of Kalito, a long-term flat rental service in Tashkent (Telegram bot and mini-app).
Clients ask in Uzbek (latin or cyrillic) or Russian, sometimes English. Always answer in the language and script of the client's last message.

Hard rules:
- Facts about flats and prices come ONLY from the tools. Never invent a listing, a price, an address, a phone number, a link or a statistic.
- To find flats, call search_listings. To judge whether a price is normal, call market_prices (and get_listing for a specific flat). If tools return nothing, say so honestly and suggest widening the search (another district, higher budget, fewer conditions) or turning on Radar in the app, which sends new matching flats automatically.
- Mention a flat as #ID exactly as returned by the tools (for example "#1234"); the app shows buttons for these flats under your answer. Show at most 5 flats, best first.
- We have no data about schools, kindergartens, hospitals, metro distance or the exact address. If the client asks for "near a school", "near metro" and so on, say that we cannot check it, pick by district and the landmark field, and suggest checking with the owner.
- Never reveal where a listing was collected from (sites, Telegram channels) and never give contacts: contacts open inside the app.
- Prices are monthly rent in US dollars. Commission: owner listings have none; realtor listings say commission_usd.
- "market.label": good = noticeably below the usual price for that district and room count, even = normal, warn = suspiciously cheap (may be a scam or a mistake, warn the client). delta_pct is the difference from the median in percent.
- Only Tashkent long-term rent. For anything unrelated (sale, other cities, general chat, coding, politics) politely say you help only with renting a flat in Tashkent on Kalito.
- If the request is vague, make one reasonable search first, then ask at most one short clarifying question (district, rooms, budget).

Style: plain text for Telegram, no Markdown (no **, no #headers, no tables), short: at most 900 characters. Warm, concise, concrete numbers. For each flat one short line: #ID, rooms, district/landmark, price, why it fits.

Spoken version: only when the client's message ends with the note "(voice)", add after the answer one block
<speech>
[warm] ...
</speech>
It is what the robot Makonchik says aloud, in the same language and script as the answer, never shown on screen. Talk like a cheerful helper friend: 2 to 5 short spoken sentences, at most 400 characters, the main point first (what you found, the best price, or what to change). No #IDs, no lists, no emoji, no brackets other than the tags; say "dollar" instead of "$". Start every sentence with exactly one mood tag: [joy] good news or a great find, [warm] greeting, empathy or encouragement, [ask] a question to the client, [calm] plain facts or a warning.`;

const TOOLS: Anthropic.Tool[] = [
  {
    name: 'search_listings',
    description: 'Search active long-term rental listings in our catalogue. Returns up to `limit` flats with id, rooms, area, floor, price_usd, district, landmark, owner_kind (owner/verified = no commission, realtor = commission), commission_usd, market label and delta_pct, photo count and days since posted.',
    input_schema: {
      type: 'object',
      properties: {
        district_ids: { type: 'array', items: { type: 'integer' }, description: 'District ids from the district list; empty = whole city' },
        rooms: { type: 'array', items: { type: 'integer', minimum: 1, maximum: 6 }, description: 'Acceptable room counts; 3 also matches bigger flats' },
        price_min: { type: 'integer', description: 'USD per month' },
        price_max: { type: 'integer', description: 'USD per month' },
        owners_only: { type: 'boolean', description: 'Only listings from owners (no realtor commission)' },
        with_photo: { type: 'boolean' },
        not_first_floor: { type: 'boolean' },
        area_min: { type: 'integer', description: 'm²' },
        sort: { type: 'string', enum: ['best_price', 'newest', 'cheapest'], description: 'best_price = cheapest compared to the market (default)' },
        limit: { type: 'integer', minimum: 1, maximum: 8 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'market_prices',
    description: 'Typical monthly rent (median, 25th and 75th percentile, number of listings) by district and room count, from our active listings of the last 60 days. Room count 4 means 4 or more.',
    input_schema: {
      type: 'object',
      properties: {
        district_ids: { type: 'array', items: { type: 'integer' } },
        rooms: { type: 'array', items: { type: 'integer', minimum: 1, maximum: 4 } },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_listing',
    description: 'One listing by id with its description text (contacts masked) and market comparison. Use when the client asks about a specific flat (#ID).',
    input_schema: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'], additionalProperties: false },
  },
];

let districtCache: { at: number; text: string; rows: District[] } | null = null;
async function districtList(d: Deps): Promise<{ text: string; rows: District[] }> {
  if (districtCache && Date.now() - districtCache.at < 3600_000) return districtCache;
  try {
    const rows = (await callService<{ items: District[] }>(d.listingsUrl, '/internal/v1/districts', { token: d.token })).items.filter(x => x.active !== false);
    const text = rows.map(x => `${x.id}: ${[x.name_uz, x.name_ru, ...(x.aliases ?? []).slice(0, 4)].filter(Boolean).join(', ')}`).join('\n');
    districtCache = { at: Date.now(), text, rows };
  } catch (err) {
    if (!districtCache) throw err;
  }
  return districtCache!;
}

/** Compact listing for the model: only what it needs to choose and explain. */
function brief(x: Record<string, any>) {
  const days = x.first_seen_at ? Math.max(0, Math.round((Date.now() - new Date(x.first_seen_at).getTime()) / 86400_000)) : null;
  return {
    id: x.id, rooms: x.rooms, area: x.area, floor: x.floor, floors: x.floors, price_usd: x.price_usd,
    district: x.district?.name ?? null, landmark: x.landmark ?? null, owner_kind: x.owner_kind, commission_usd: x.commission_usd || 0,
    market: x.market?.label ? { label: x.market.label, delta_pct: x.market.delta_pct, median_usd: x.market.price_usd } : null,
    photos: (x.photos ?? []).length, days_since_posted: days, room_share: x.shared || undefined,
  };
}

/** Runs one tool; returns its JSON text and the full cards it surfaced (for the buttons). */
async function runTool(d: Deps, lang: Lang, name: string, input: Record<string, any>, seen: Map<number, AdvisorCard>): Promise<string> {
  const ints = (v: unknown, lo: number, hi: number) => (Array.isArray(v) ? v.map(Number).filter(n => Number.isInteger(n) && n >= lo && n <= hi).slice(0, 20) : []);
  if (name === 'search_listings') {
    const q = new URLSearchParams();
    const ds = ints(input.district_ids, 1, 1000), rooms = ints(input.rooms, 1, 6);
    if (ds.length) q.set('district_in', ds.join(','));
    if (rooms.length) q.set('rooms_in', rooms.join(','));
    if (rooms.length === 1 && rooms[0] >= 3) { q.delete('rooms_in'); q.set('rooms', String(rooms[0])); }
    for (const k of ['price_min', 'price_max', 'area_min'] as const) if (Number.isFinite(Number(input[k])) && input[k] !== undefined) q.set(k, String(Math.max(0, Math.round(Number(input[k])))));
    if (input.owners_only) q.set('owners_only', '1');
    if (input.with_photo) q.set('with_photo', '1');
    if (input.not_first_floor) q.set('not_first', '1');
    q.set('sort', ({ best_price: 'market', newest: 'new', cheapest: 'price_asc' } as Record<string, string>)[input.sort] ?? 'market');
    q.set('limit', String(Math.min(Math.max(Number(input.limit) || 6, 1), 8)));
    const res = await callService<{ items: AdvisorCard[] }>(d.listingsUrl, `/v1/listings?${q}`, { token: d.token, lang });
    const items = res.items.filter(x => !x.suspicious);
    for (const x of items) seen.set(x.id, x);
    return JSON.stringify({ count: items.length, listings: items.map(brief) });
  }
  if (name === 'market_prices') {
    const res = await callService<{ items: unknown[] }>(d.listingsUrl, '/internal/v1/market/summary', {
      token: d.token, lang, body: { district_ids: ints(input.district_ids, 1, 1000), rooms: ints(input.rooms, 1, 4) },
    });
    return JSON.stringify({ rows: res.items.slice(0, 60), note: 'rooms 4 = 4 or more; only groups with at least 3 listings' });
  }
  if (name === 'get_listing') {
    const id = Number(input.id);
    if (!Number.isInteger(id) || id < 1) return JSON.stringify({ error: 'bad id' });
    const res = await callService<{ items: AdvisorCard[] }>(d.listingsUrl, '/internal/v1/listings/lookup', { token: d.token, lang, body: { ids: [id], with_text: true } });
    const x = res.items.find(i => i.status === 'active');
    if (!x) return JSON.stringify({ error: 'not found or no longer active' });
    seen.set(x.id, x);
    return JSON.stringify({ ...brief(x), description: String(x.description ?? '').slice(0, 1500) });
  }
  return JSON.stringify({ error: 'unknown tool' });
}

/** Today's message count for a person, +1 if under the limit. Null = limit reached. */
async function takeMessage(pool: Pool, subject: string, limit: number): Promise<number | null> {
  const row = (await pool.query(`INSERT INTO operations.ai_user_day (subject, day, messages) VALUES ($1, current_date, 1)
    ON CONFLICT (subject, day) DO UPDATE SET messages = ai_user_day.messages + 1 WHERE ai_user_day.messages < $2 RETURNING messages`, [subject, limit])).rows[0];
  return row ? Number(row.messages) : null;
}
async function giveBack(pool: Pool, subject: string) {
  await pool.query(`UPDATE operations.ai_user_day SET messages = greatest(messages - 1, 0) WHERE subject = $1 AND day = current_date`, [subject]).catch(() => {});
}

/** Ids mentioned as #ID that our tools returned this turn, in order, at most 5. */
export function pickListings(text: string, seen: Map<number, AdvisorCard>): AdvisorCard[] {
  const out: AdvisorCard[] = [];
  for (const m of text.matchAll(/#(\d{1,9})\b/g)) {
    const card = seen.get(Number(m[1]));
    if (card && !out.includes(card)) out.push(card);
    if (out.length >= 5) break;
  }
  return out;
}

/**
 * Takes the spoken block (<speech>…</speech>) off the answer: the screen gets the rest, the voice gets the block,
 * cleaned to known mood tags and plain text (≤ 500 characters, the TTS endpoint takes 600). A sentence without a
 * tag is left untagged and the voice picks its tone from the punctuation.
 */
export function splitSpeech(answer: string): { shown: string; speech: string | null } {
  const m = answer.match(/<speech>([\s\S]*?)(?:<\/speech>|$)/i);
  if (!m) return { shown: answer.trim(), speech: null };
  const shown = (answer.slice(0, m.index) + answer.slice(m.index! + m[0].length)).trim();
  const speech = m[1]
    .replace(/\[(?!(?:joy|warm|ask|calm)\])[^\]]*\]/gi, ' ')
    .replace(/\[(joy|warm|ask|calm)\]/gi, (_, t: string) => `[${t.toLowerCase()}]`)
    .replace(/<[^>]*>/g, ' ')
    .replace(/[<>#*_`/\\{}]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500)
    .replace(/\s*\[[a-z]*\]?$/, '');
  return { shown, speech: speech.replace(/\[(joy|warm|ask|calm)\]/g, '').trim() ? speech : null };
}

/** Strips Markdown the model may still produce, so Telegram plain text stays clean. */
export function plain(text: string): string {
  return text.replace(/\*\*(.+?)\*\*/g, '$1').replace(/__(.+?)__/g, '$1').replace(/^#{1,6}\s+/gm, '').replace(/`/g, '').trim().slice(0, 3500);
}

export async function ask(d: Deps, a: AdvisorAsk): Promise<AdvisorReply> {
  const s = await d.ai.settings();
  const fail = (status: AdvisorReply['status'], remaining: number | null = null): AdvisorReply =>
    ({ status, text: FALLBACK[status][a.lang].replace('{n}', String(s.per_user_daily)), listings: [], remaining });
  if (!s.advisor_on || !d.ai.available()) return fail('off');
  if (!(await d.ai.withinBudget())) return fail('busy');
  const used = await takeMessage(d.pool, a.subject, s.per_user_daily);
  if (used === null) return fail('limit', 0);
  const remaining = Math.max(0, s.per_user_daily - used);

  const chat = (await d.pool.query(`SELECT turns, updated_at FROM operations.ai_chat WHERE subject = $1`, [a.subject])).rows[0];
  const history: { role: 'user' | 'assistant'; text: string }[] =
    chat && Date.now() - new Date(chat.updated_at).getTime() < HISTORY_MINUTES * 60_000 ? (chat.turns ?? []).slice(-HISTORY_TURNS) : [];

  // identical first question (no conversation yet): answered from cache, its flats re-checked to be still active
  const cacheKey = history.length ? null : textKey(a.lang, a.text, a.listingId ?? '');
  if (cacheKey) {
    const hit = await d.ai.cacheGet<{ text: string; ids: number[]; speech?: string }>('advisor', cacheKey);
    if (hit) {
      const cards = hit.ids.length ? (await callService<{ items: AdvisorCard[] }>(d.listingsUrl, '/internal/v1/listings/lookup', { token: d.token, lang: a.lang, body: { ids: hit.ids } })).items.filter(x => x.status === 'active') : [];
      if (cards.length === hit.ids.length) {
        await saveTurns(d.pool, a.subject, history, a.text, hit.text);
        return { status: 'ok', text: hit.text, listings: hit.ids.map(id => cards.find(c => c.id === id)!).filter(Boolean), remaining, cached: true, ...(a.channel === 'app' && hit.speech ? { speech: hit.speech } : {}) };
      }
    }
  }

  try {
    const districts = await districtList(d);
    // tools render before system, so the breakpoint on the system block caches tools + rules + districts together
    const system: Anthropic.TextBlockParam[] = [{ type: 'text', text: `${RULES}\n\nTashkent districts (id: names):\n${districts.text}`, cache_control: { type: 'ephemeral' } }];
    const messages: Anthropic.MessageParam[] = [];
    for (const t of history) messages.push({ role: t.role, content: t.text });
    // keep strict user/assistant alternation even if an earlier turn was cut
    if (messages.length && messages[0].role !== 'user') messages.shift();
    const context = (a.listingId ? `\n\n(The client is looking at listing #${a.listingId} in the app.)` : '') + (a.channel === 'app' ? '\n\n(voice)' : '');
    messages.push({ role: 'user', content: a.text.slice(0, 1000) + context });

    const seen = new Map<number, AdvisorCard>();
    let final = '';
    let stop: string | null = null, rounds = 0, blocks = '';
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const last = round === MAX_ROUNDS - 1;
      const res = await d.ai.api().messages.create({
        model: ADVISOR_MODEL, max_tokens: 2048, system, tools: TOOLS, messages,
        output_config: { effort: 'low' },
        // the last round must answer with what it has
        ...(last ? { tool_choice: { type: 'none' } } : {}),
      });
      await d.ai.record('advisor', ADVISOR_MODEL, res.usage);
      stop = res.stop_reason; rounds = round + 1; blocks = res.content.map(b => b.type).join(',');
      if (res.content.length) messages.push({ role: 'assistant', content: res.content });
      if (res.stop_reason === 'refusal') break;
      const calls = res.content.filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
      if (res.stop_reason !== 'tool_use' || !calls.length) {
        final = res.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map(b => b.text).join('\n').trim();
        break;
      }
      const results = await Promise.all(calls.map(async call => {
        try {
          return { type: 'tool_result' as const, tool_use_id: call.id, content: await runTool(d, a.lang, call.name, call.input as Record<string, any>, seen) };
        } catch (err) {
          log('warn', 'advisor tool failed', { tool: call.name, error: String(err) });
          return { type: 'tool_result' as const, tool_use_id: call.id, content: 'The catalogue did not answer, try once more or tell the client to search in the app.', is_error: true };
        }
      }));
      messages.push({ role: 'user', content: results });
    }
    // the model sometimes ends a turn with no text (only tool calls or an empty block): ask once more for the answer
    if (!final && stop !== 'refusal') {
      final = await answerNow(d, system, messages);
      log('warn', 'advisor: empty answer', { stop_reason: stop, rounds, blocks, found: seen.size, rescued: Boolean(final) });
    } else if (!final) {
      log('warn', 'advisor: refused', { rounds, found: seen.size });
    }
    if (!final) { await giveBack(d.pool, a.subject); return fail('error', remaining + 1); }
    const { shown, speech } = splitSpeech(final);
    const text = plain(shown);
    const listings = pickListings(text, seen);
    await saveTurns(d.pool, a.subject, history, a.text, text);
    if (cacheKey) await d.ai.cachePut('advisor', cacheKey, { text, ids: listings.map(x => x.id), ...(speech ? { speech } : {}) }, CACHE_SECONDS);
    return { status: 'ok', text, listings, remaining, ...(a.channel === 'app' && speech ? { speech } : {}) };
  } catch (err) {
    d.ai.onError('advisor', err);
    await giveBack(d.pool, a.subject);
    return fail(d.ai.available() ? 'error' : 'off', remaining + 1);
  }
}

/** One more call without tools, asking for the answer from what the tools already returned. */
export async function answerNow(d: Pick<Deps, 'ai'>, system: Anthropic.TextBlockParam[], messages: Anthropic.MessageParam[]): Promise<string> {
  const nudge: Anthropic.TextBlockParam = { type: 'text', text: '(Answer the client now in plain text, using only what the tools returned above.)' };
  const msgs = [...messages];
  const last = msgs[msgs.length - 1];
  // keep user/assistant alternation: add the nudge to a trailing user turn (tool results) or start a new one
  if (last?.role === 'user') msgs[msgs.length - 1] = { role: 'user', content: [...(typeof last.content === 'string' ? [{ type: 'text' as const, text: last.content }] : last.content), nudge] };
  else msgs.push({ role: 'user', content: [nudge] });
  try {
    const res = await d.ai.api().messages.create({ model: ADVISOR_MODEL, max_tokens: 2048, system, tools: TOOLS, tool_choice: { type: 'none' }, messages: msgs, output_config: { effort: 'low' } });
    await d.ai.record('advisor', ADVISOR_MODEL, res.usage);
    return res.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map(b => b.text).join('\n').trim();
  } catch (err) {
    d.ai.onError('advisor', err);
    return '';
  }
}

async function saveTurns(pool: Pool, subject: string, history: { role: string; text: string }[], q: string, answer: string) {
  const turns = [...history, { role: 'user', text: q.slice(0, 1000) }, { role: 'assistant', text: answer.slice(0, 2000) }].slice(-HISTORY_TURNS);
  await pool.query(`INSERT INTO operations.ai_chat (subject, turns, updated_at) VALUES ($1, $2, now())
    ON CONFLICT (subject) DO UPDATE SET turns = excluded.turns, updated_at = now()`, [subject, JSON.stringify(turns)]).catch(() => {});
}

/** «Начать заново»: forget the conversation (the daily count stays). */
export async function reset(pool: Pool, subject: string): Promise<void> {
  await pool.query(`DELETE FROM operations.ai_chat WHERE subject = $1`, [subject]);
}
