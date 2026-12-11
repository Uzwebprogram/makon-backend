import type { Pool } from 'pg';
import { Fail } from '../../../lib/errors.ts';
import { callService } from '../../../lib/internal.ts';
import { log } from '../../../lib/log.ts';
import { customer, days, ok, type Router, staff } from '../../../lib/http.ts';
import { int, oneOf, only, reqStr, str } from '../../../lib/valid.ts';
import { ADVISOR_MODEL, ask, reset } from './advisor.ts';
import { Ai } from './core.ts';
import { PARSE_MODEL, parseRequest } from './parse.ts';
import { Tts } from './tts.ts';

/** AI endpoints: advisor (bot + mini-app), search parsing, the shared ledger for Python, and the admin spend page. */
export function registerAi(r: Router, pool: Pool, o: { listingsUrl: string; token: string }): Ai {
  const ai = new Ai(pool);
  const deps = { pool, ai, listingsUrl: o.listingsUrl, token: o.token };
  const LANGS = ['uz', 'ru', 'en'] as const;

  // ---- Makonchik's voice: the robot's words read aloud (cached per sentence) ----
  const tts = new Tts(pool, ai);
  r.post('/v1/me/ai/tts', async c => {
    const who = customer(c.who);
    const b = await c.json();
    only(b, ['text', 'lang', 'listing_id']);
    const text = reqStr(b, 'text', { max: 600 }).replace(/\s+/g, ' ').trim();
    return ok(await tts.speak('acc:' + who, text, oneOf(b, 'lang', LANGS, true) ?? c.lang, int(b, 'listing_id', { min: 1, optional: true }) ?? null));
  });
  // a flat's phrases (its price, its street) go when the flat is archived, hidden or deleted
  const listingsActive = async (ids: number[]) => new Set((await callService<{ items: { id: number; status?: string }[] }>(o.listingsUrl, '/internal/v1/listings/lookup',
    { method: 'POST', token: o.token, body: { ids } })).items.filter(x => (x.status ?? 'active') === 'active').map(x => Number(x.id)));
  setInterval(() => { tts.cleanup(listingsActive).catch(err => log('warn', 'tts cleanup failed', { error: String(err) })); }, 3600_000).unref();
  // the robot's fixed lines are made once and kept: later answers reuse them for free
  setTimeout(() => { tts.warm().then(n => n && log('info', 'tts: fixed lines made', { made: n })).catch(() => {}); }, 20_000).unref();


  // ---- advisor ----
  // bot: subject tg:<telegram id>
  r.post('/internal/v1/ai/advisor', async c => {
    const b = await c.json();
    only(b, ['subject', 'lang', 'text', 'listing_id', 'channel']);
    return ok(await ask(deps, {
      subject: reqStr(b, 'subject', { max: 60, pattern: /^(tg|acc):[0-9a-f-]{1,40}$/ }),
      lang: oneOf(b, 'lang', LANGS, true) ?? c.lang, text: reqStr(b, 'text', { max: 2000 }),
      listingId: int(b, 'listing_id', { min: 1, optional: true }) ?? null, channel: oneOf(b, 'channel', ['bot', 'app'] as const, true) ?? 'bot',
    }));
  });
  r.post('/internal/v1/ai/advisor/reset', async c => {
    const b = await c.json();
    await reset(pool, reqStr(b, 'subject', { max: 60, pattern: /^(tg|acc):[0-9a-f-]{1,40}$/ }));
    return ok({ reset: true });
  });
  // mini-app robot: subject acc:<account id>
  r.get('/v1/me/ai/advisor', async c => {
    const who = customer(c.who);
    const s = await ai.settings();
    const used = Number((await pool.query(`SELECT messages FROM operations.ai_user_day WHERE subject = $1 AND day = current_date`, ['acc:' + who])).rows[0]?.messages ?? 0);
    return ok({ enabled: Boolean(s.advisor_on) && ai.available(), per_user_daily: s.per_user_daily, remaining: Math.max(0, s.per_user_daily - used) });
  });
  r.post('/v1/me/ai/advisor', async c => {
    const who = customer(c.who);
    const b = await c.json();
    only(b, ['text', 'listing_id']);
    return ok(await ask(deps, { subject: 'acc:' + who, lang: c.lang, text: reqStr(b, 'text', { max: 1000 }), listingId: int(b, 'listing_id', { min: 1, optional: true }) ?? null, channel: 'app' }));
  });
  r.post('/v1/me/ai/advisor/reset', async c => {
    await reset(pool, 'acc:' + customer(c.who));
    return ok({ reset: true });
  });

  // ---- search / Radar request parsing (called by listings when the rules fall short) ----
  r.post('/internal/v1/ai/parse', async c => {
    const b = await c.json();
    return ok({ filters: await parseRequest(deps, reqStr(b, 'text', { max: 300 })), model: PARSE_MODEL });
  });

  // ---- shared ledger for the Python pipeline (post extraction) ----
  // gate: a cached answer for this input, or whether a new call is allowed (switches + daily budget)
  r.post('/internal/v1/ai/gate', async c => {
    const b = await c.json();
    const feature = reqStr(b, 'feature', { max: 32, pattern: /^[a-z_]{1,32}$/ });
    const key = str(b, 'key', { max: 80, pattern: /^[a-zA-Z0-9_-]+$/, optional: true });
    const hit = key ? await ai.cacheGet(feature, key) : null;
    if (hit) return ok({ hit, allowed: true });
    return ok({ hit: null, allowed: await ai.withinBudget() });
  });
  r.post('/internal/v1/ai/record', async c => {
    const b = await c.json();
    only(b, ['feature', 'model', 'usage', 'key', 'value', 'ttl_seconds']);
    const feature = reqStr(b, 'feature', { max: 32, pattern: /^[a-z_]{1,32}$/ });
    const model = reqStr(b, 'model', { max: 60, pattern: /^[a-z0-9.-]+$/ });
    const u = (b.usage && typeof b.usage === 'object' ? b.usage : {}) as Record<string, unknown>;
    const n = (k: string) => { const v = Number(u[k]); return Number.isFinite(v) && v >= 0 && v < 1e8 ? Math.round(v) : 0; };
    const usd = await ai.record(feature, model, { input_tokens: n('input_tokens'), output_tokens: n('output_tokens'), cache_read_input_tokens: n('cache_read_input_tokens'), cache_creation_input_tokens: n('cache_creation_input_tokens') });
    const key = str(b, 'key', { max: 80, pattern: /^[a-zA-Z0-9_-]+$/, optional: true });
    if (key && b.value !== undefined) {
      if (JSON.stringify(b.value).length > 20_000) throw new Fail('VALIDATION_ERROR', { field: 'value', reason: 'too_large' });
      await ai.cachePut(feature, key, b.value, int(b, 'ttl_seconds', { min: 60, max: 90 * 86400, optional: true }) ?? 30 * 86400);
    }
    return ok({ cost_usd: usd });
  });

  // ---- admin: AI spend ----
  r.get('/v1/admin/ai/usage', async c => {
    staff(c.who, ['ANALYST', 'FINANCE']);
    const n = days(c.query, 30);
    const rows = (await pool.query(`SELECT day::text, feature, model, calls, cache_hits, input_tokens::float, output_tokens::float, cache_read_tokens::float,
        cache_write_tokens::float, cost_usd::float FROM operations.ai_usage WHERE day > current_date - $1::int ORDER BY day, feature, model`, [n])).rows;
    const month = (await pool.query(`SELECT feature, sum(calls)::int AS calls, sum(cache_hits)::int AS cache_hits, sum(cost_usd)::float AS cost_usd
      FROM operations.ai_usage WHERE day >= date_trunc('month', current_date) GROUP BY feature ORDER BY feature`)).rows;
    const advisor = (await pool.query(`SELECT count(*)::int AS people, coalesce(sum(messages), 0)::int AS messages FROM operations.ai_user_day WHERE day = current_date`)).rows[0];
    const s = await ai.settings();
    const spent = await ai.spentToday();
    return ok({
      days: rows, month, advisor_today: advisor, settings: s, tts: await tts.usage(),
      budget: { daily_usd: s.daily_budget_usd, spent_today_usd: spent, month_usd: month.reduce((a, x) => a + Number(x.cost_usd), 0) },
      status: { tts: tts.configured, key: ai.hasKey, available: ai.available(), disabled_reason: ai.disabledReason, advisor_model: ADVISOR_MODEL, parse_model: PARSE_MODEL },
    });
  });

  return ai;
}
