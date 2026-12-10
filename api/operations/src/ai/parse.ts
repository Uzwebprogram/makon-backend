import type { Pool } from 'pg';
import { callService } from '../../../lib/internal.ts';
import { type Ai, textKey } from './core.ts';

/**
 * AI reading of a free-text search / Radar request ("Yunusobodda oilaga, maktabga yaqin, 600$ gacha"), used by
 * listings /v1/search/parse only when the rules could not read the main fields. Structured output, cheap model,
 * low effort; answers cached for 7 days by normalised text (most requests repeat).
 */
export const PARSE_MODEL = process.env.AI_PARSE_MODEL || 'claude-haiku-5-5';
const PROMPT_VERSION = 'p1';

export type AiFilters = {
  district_ids: number[]; rooms: number[]; price_min: number | null; price_max: number | null;
  owners_only: boolean; household: 'family' | 'single' | 'couple' | 'students' | null; move_in: string | null; wishes: string | null;
};

const SCHEMA = {
  type: 'object',
  properties: {
    district_ids: { type: 'array', items: { type: 'integer' } },
    rooms: { type: 'array', items: { type: 'integer' } },
    price_min: { type: ['integer', 'null'] },
    price_max: { type: ['integer', 'null'] },
    owners_only: { type: 'boolean' },
    household: { type: 'string', enum: ['family', 'single', 'couple', 'students', 'none'] },
    move_in: { type: ['string', 'null'], description: 'YYYY-MM-DD' },
    wishes: { type: ['string', 'null'] },
  },
  required: ['district_ids', 'rooms', 'price_min', 'price_max', 'owners_only', 'household', 'move_in', 'wishes'],
  additionalProperties: false,
};

const RULES = `You turn a client's free-text request for a long-term rental flat in Tashkent (Uzbek latin/cyrillic, Russian or English) into search filters.
- district_ids: ids from the list when the text names a district or a place clearly inside it (metro station, mahalla, landmark). Empty if none. Never guess.
- rooms: acceptable room counts ("2-3 xonali" = [2,3], studio = [1]). Empty if not said.
- price_min / price_max: monthly rent in USD. "600$ gacha", "до 600" = price_max 600. Sums in UZS: divide by 12700 and round. Null if not said.
- owners_only: true only if the client wants no realtor ("egasidan", "без риелтора").
- household: family (oila, с детьми), couple, students, single (yolg'iz, один); none if not said.
- move_in: a date if the client says when (resolve relative to today's date given below), else null.
- wishes: other wishes in a few words in the client's language (near a school, new building, pets, furniture), else null.`;

let districtsCache: { at: number; text: string; ids: Set<number> } | null = null;

export async function parseRequest(d: { pool: Pool; ai: Ai; listingsUrl: string; token: string }, text: string): Promise<AiFilters | null> {
  const s = await d.ai.settings();
  if (!s.parse_on || !d.ai.available()) return null;
  const key = textKey(PROMPT_VERSION, text);
  const hit = await d.ai.cacheGet<AiFilters>('search_parse', key);
  if (hit) return hit;
  if (!(await d.ai.withinBudget())) return null;
  if (!districtsCache || Date.now() - districtsCache.at > 3600_000) {
    const rows = (await callService<{ items: { id: number; name_uz?: string; name_ru?: string; aliases?: string[]; active?: boolean }[] }>(d.listingsUrl, '/internal/v1/districts', { token: d.token })).items.filter(x => x.active !== false);
    districtsCache = { at: Date.now(), ids: new Set(rows.map(x => x.id)), text: rows.map(x => `${x.id}: ${[x.name_uz, x.name_ru, ...(x.aliases ?? []).slice(0, 6)].filter(Boolean).join(', ')}`).join('\n') };
  }
  try {
    const res = await d.ai.api().messages.create({
      model: PARSE_MODEL, max_tokens: 1024,
      system: [{ type: 'text', text: `${RULES}\n\nDistricts (id: names):\n${districtsCache.text}`, cache_control: { type: 'ephemeral' } }],
      output_config: { effort: 'low', format: { type: 'json_schema', schema: SCHEMA } },
      messages: [{ role: 'user', content: `Today: ${new Date().toISOString().slice(0, 10)}\nRequest: ${text.slice(0, 300)}` }],
    });
    await d.ai.record('search_parse', PARSE_MODEL, res.usage);
    if (res.stop_reason !== 'end_turn') return null;
    const raw = res.content.find(b => b.type === 'text');
    const data = JSON.parse(raw && raw.type === 'text' ? raw.text : '{}') as Partial<AiFilters>;
    const ints = (v: unknown, lo: number, hi: number) => (Array.isArray(v) ? [...new Set(v.map(Number).filter(n => Number.isInteger(n) && n >= lo && n <= hi))].sort((a, b) => a - b) : []);
    const money = (v: unknown) => (typeof v === 'number' && v >= 50 && v <= 100000 ? Math.round(v) : null);
    const out: AiFilters = {
      district_ids: ints(data.district_ids, 1, 1000).filter(id => districtsCache!.ids.has(id)),
      rooms: ints(data.rooms, 1, 6),
      price_min: money(data.price_min), price_max: money(data.price_max),
      owners_only: data.owners_only === true,
      household: ['family', 'single', 'couple', 'students'].includes(String(data.household)) ? data.household! : null,
      move_in: typeof data.move_in === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data.move_in) ? data.move_in : null,
      wishes: typeof data.wishes === 'string' && data.wishes.trim() ? data.wishes.trim().slice(0, 120) : null,
    };
    if (out.price_min && out.price_max && out.price_min > out.price_max) out.price_min = null;
    await d.ai.cachePut('search_parse', key, out, 7 * 86400);
    return out;
  } catch (err) {
    d.ai.onError('search_parse', err);
    return null;
  }
}
