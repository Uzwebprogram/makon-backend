import pg from 'pg';
import { integer, optional, required } from '../../lib/env.ts';
import { Fail } from '../../lib/errors.ts';
import { audit, auditList, csv, days, customer, ok, onShutdown, page, paging, Router, serve, staff, tx } from '../../lib/http.ts';
import { callService } from '../../lib/internal.ts';
import { log } from '../../lib/log.ts';
import { idParam, int, oneOf, only, qOne, qStr, reqStr, str } from '../../lib/valid.ts';
import { registerAi } from './ai/routes.ts';
import { registerParsers } from './parsers.ts';
import { checkSetting } from './settings.ts';

/**
 * Operations: data sources (Telegram channels), pipeline run log, tunable settings, bot/app texts,
 * and support tickets.
 */
const S = 'operations';
const pool = new pg.Pool({ connectionTimeoutMillis: 4000, max: 10 });
const INTERNAL_TOKEN = required('INTERNAL_TOKEN');
const ACCOUNTS_URL = optional('ACCOUNTS_URL').replace(/\/+$/, '');
const BOT_URL = optional('TELEGRAM_BOT_URL').replace(/\/+$/, '');
const LISTINGS_URL = optional('LISTINGS_URL').replace(/\/+$/, '');
const SETTING_KEYS = ['market', 'quota', 'radar', 'privacy', 'ai'] as const;
const r = new Router();

// ---- sources --------------------------------------------------------------------------------
const SOURCE_COLS = `s.*, (SELECT row_to_json(x) FROM (SELECT started_at, status, posts_in, listings_created, reposts, errors FROM operations.pipeline_run pr
  WHERE pr.source_id = s.id ORDER BY started_at DESC LIMIT 1) x) AS last_run,
  (SELECT coalesce(sum(posts_in), 0)::int FROM operations.pipeline_run pr WHERE pr.source_id = s.id AND pr.started_at > now() - interval '7 days') AS posts_7d,
  (SELECT coalesce(sum(listings_created), 0)::int FROM operations.pipeline_run pr WHERE pr.source_id = s.id AND pr.started_at > now() - interval '7 days') AS listings_7d,
  (SELECT coalesce(sum(skipped), 0)::int FROM operations.pipeline_run pr WHERE pr.source_id = s.id AND pr.started_at > now() - interval '7 days') AS skipped_7d`;
r.get('/v1/admin/sources', async c => {
  staff(c.who, ['ANALYST']);
  const status = qOne(c.query, 'status', ['active', 'paused', 'removed'] as const);
  const rows = (await pool.query(`SELECT ${SOURCE_COLS} FROM operations.source s WHERE ($1::text IS NULL OR s.status = $1) AND ($1 IS NOT NULL OR s.status <> 'removed') ORDER BY s.id`, [status ?? null])).rows;
  return ok({ items: rows.map(x => ({ ...x, id: Number(x.id), last_message_id: Number(x.last_message_id) })) });
});
r.get('/v1/admin/sources/:id', async c => {
  staff(c.who, ['ANALYST']);
  const id = idParam(c.params.id);
  const s = (await pool.query(`SELECT ${SOURCE_COLS} FROM operations.source s WHERE s.id = $1`, [id])).rows[0];
  if (!s) throw new Fail('NOT_FOUND');
  const runs = (await pool.query(`SELECT * FROM operations.pipeline_run WHERE source_id = $1 ORDER BY started_at DESC LIMIT 30`, [id])).rows;
  return ok({ ...s, id: Number(s.id), runs });
});
r.post('/v1/admin/sources', async c => {
  staff(c.who, ['ANALYST']);
  const b = await c.json();
  only(b, ['handle', 'title', 'lang', 'poll_minutes', 'note']);
  const handle = reqStr(b, 'handle', { max: 64, pattern: /^@?[A-Za-z0-9_]{5,64}$/ }).replace(/^@?/, '@').toLowerCase();
  return tx(pool, async db => {
    const row = (await db.query(`INSERT INTO operations.source (handle, title, lang, poll_minutes, note, added_by) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (handle) DO UPDATE SET status = 'active' WHERE operations.source.status = 'removed' RETURNING *`,
      [handle, str(b, 'title', { max: 120, optional: true }) ?? '', oneOf(b, 'lang', ['uz', 'ru', 'mixed'] as const, true) ?? 'mixed',
        int(b, 'poll_minutes', { min: 1, max: 1440, optional: true }) ?? 15, str(b, 'note', { max: 500, optional: true }) ?? null, c.who.staffId])).rows[0];
    if (!row) throw new Fail('ALREADY_EXISTS', { field: 'handle' });
    await audit(db, S, c, 'source.add', 'source', row.id, { handle });
    return ok({ ...row, id: Number(row.id) }, 201);
  });
});
r.patch('/v1/admin/sources/:id', async c => {
  staff(c.who, ['ANALYST']);
  const id = idParam(c.params.id);
  const b = await c.json();
  only(b, ['status', 'title', 'lang', 'poll_minutes', 'note']);
  return tx(pool, async db => {
    const row = (await db.query(`UPDATE operations.source SET status = coalesce($2, status), title = coalesce($3, title), lang = coalesce($4, lang),
        poll_minutes = coalesce($5, poll_minutes), note = coalesce($6, note) WHERE id = $1 RETURNING *`,
      [id, oneOf(b, 'status', ['active', 'paused', 'removed'] as const, true) ?? null, str(b, 'title', { max: 120, optional: true }) ?? null,
        oneOf(b, 'lang', ['uz', 'ru', 'mixed'] as const, true) ?? null, int(b, 'poll_minutes', { min: 1, max: 1440, optional: true }) ?? null,
        str(b, 'note', { max: 500, optional: true }) ?? null])).rows[0];
    if (!row) throw new Fail('NOT_FOUND');
    await audit(db, S, c, 'source.edit', 'source', id, b);
    return ok({ ...row, id: Number(row.id) });
  });
});

r.get('/v1/admin/pipeline/runs', async c => {
  staff(c.who, ['ANALYST']);
  const { limit, offset } = paging(c.query, 30);
  const rows = (await pool.query(`SELECT count(*) OVER()::int AS _total, pr.*, s.handle FROM operations.pipeline_run pr LEFT JOIN operations.source s ON s.id = pr.source_id
    ORDER BY pr.started_at DESC LIMIT $1 OFFSET $2`, [limit + 1, offset])).rows;
  const day = (await pool.query(`SELECT coalesce(sum(posts_in),0)::int AS posts, coalesce(sum(skipped),0)::int AS skipped, coalesce(sum(listings_created),0)::int AS created,
    coalesce(sum(reposts),0)::int AS reposts, coalesce(sum(errors),0)::int AS errors, count(*) FILTER (WHERE status = 'failed')::int AS failed_runs
    FROM operations.pipeline_run WHERE started_at > now() - interval '1 day'`)).rows[0];
  return ok(page(rows, limit, offset, { last_24h: day }));
});

// ---- settings and content -------------------------------------------------------------------
r.get('/v1/admin/settings', async c => {
  staff(c.who);
  const rows = (await pool.query(`SELECT key, value, updated_by, updated_at FROM operations.setting ORDER BY key`)).rows;
  return ok({ items: rows });
});
r.put('/v1/admin/settings/:key', async c => {
  staff(c.who, ['ADMIN']);
  const key = c.params.key;
  if (!(SETTING_KEYS as readonly string[]).includes(key)) throw new Fail('NOT_FOUND');
  const b = await c.json();
  only(b, ['value']);
  const v = checkSetting(key, b.value);
  return tx(pool, async db => {
    const before = (await db.query(`SELECT value FROM operations.setting WHERE key = $1 FOR UPDATE`, [key])).rows[0]?.value;
    await db.query(`INSERT INTO operations.setting (key, value, updated_by, updated_at) VALUES ($1, $2, $3, now())
      ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = now()`, [key, v, c.who.staffName ?? c.who.staffId]);
    await audit(db, S, c, 'setting.update', 'setting', key, { before, after: v });
    return ok({ key, value: v });
  });
});
r.get('/v1/content/:key', async c => {
  const rows = (await pool.query(`SELECT lang, text FROM operations.content WHERE key = $1`, [c.params.key])).rows;
  if (!rows.length) throw new Fail('NOT_FOUND');
  const pick = rows.find(x => x.lang === c.lang) ?? rows.find(x => x.lang === 'ru') ?? rows[0];
  return ok({ key: c.params.key, lang: pick.lang, text: pick.text });
});
r.get('/v1/admin/content', async c => {
  staff(c.who, ['MARKETER', 'SUPPORT']);
  const rows = (await pool.query(`SELECT key, lang, text, updated_by, updated_at FROM operations.content ORDER BY key, lang`)).rows;
  const grouped: Record<string, Record<string, unknown>> = {};
  for (const x of rows) (grouped[x.key] ??= { key: x.key })[x.lang] = x.text;
  return ok({ items: Object.values(grouped) });
});
r.put('/v1/admin/content/:key', async c => {
  staff(c.who, ['MARKETER', 'SUPPORT']);
  const key = c.params.key;
  if (!/^[a-z0-9_.]{3,60}$/.test(key)) throw new Fail('VALIDATION_ERROR', { field: 'key' });
  const b = await c.json();
  only(b, ['uz', 'ru', 'en']);
  return tx(pool, async db => {
    for (const lang of ['uz', 'ru', 'en'] as const) {
      const text = str(b, lang, { max: 4000, optional: true });
      if (text) await db.query(`INSERT INTO operations.content (key, lang, text, updated_by) VALUES ($1,$2,$3,$4)
        ON CONFLICT (key, lang) DO UPDATE SET text = excluded.text, updated_by = excluded.updated_by, updated_at = now()`, [key, lang, text, c.who.staffName ?? c.who.staffId]);
    }
    await audit(db, S, c, 'content.update', 'content', key);
    return ok({ key });
  });
});

// ---- support tickets ------------------------------------------------------------------------
r.post('/v1/me/tickets', async c => {
  const who = customer(c.who);
  const b = await c.json();
  only(b, ['topic', 'subject', 'body']);
  return tx(pool, async db => {
    const t = (await db.query(`INSERT INTO operations.ticket (account_id, topic, subject) VALUES ($1,$2,$3) RETURNING id, status, created_at`,
      [who, oneOf(b, 'topic', ['listing', 'payment', 'bug', 'realtor', 'other'] as const)!, reqStr(b, 'subject', { max: 120 })])).rows[0];
    await db.query(`INSERT INTO operations.ticket_message (ticket_id, author, author_id, body) VALUES ($1, 'client', $2, $3)`, [t.id, who, reqStr(b, 'body', { max: 4000 })]);
    return ok({ ...t, id: Number(t.id) }, 201);
  });
});
r.get('/v1/me/tickets', async c => {
  const who = customer(c.who);
  const rows = (await pool.query(`SELECT id, topic, subject, status, created_at, updated_at FROM operations.ticket WHERE account_id = $1 ORDER BY updated_at DESC LIMIT 50`, [who])).rows;
  return ok({ items: rows });
});
r.get('/v1/admin/tickets', async c => {
  staff(c.who, ['SUPPORT']);
  const { limit, offset } = paging(c.query);
  const status = qOne(c.query, 'status', ['open', 'waiting', 'closed'] as const);
  const q = qStr(c.query, 'q');
  const rows = (await pool.query(`SELECT count(*) OVER()::int AS _total, t.*, (SELECT body FROM operations.ticket_message m WHERE m.ticket_id = t.id ORDER BY id DESC LIMIT 1) AS last_message,
      (SELECT count(*) FROM operations.ticket_message m WHERE m.ticket_id = t.id)::int AS messages
    FROM operations.ticket t WHERE ($1::text IS NULL OR t.status = $1) AND ($2::text IS NULL OR t.subject ILIKE '%' || $2 || '%')
    ORDER BY t.updated_at DESC LIMIT $3 OFFSET $4`, [status ?? null, q ?? null, limit + 1, offset])).rows;
  const counts = Object.fromEntries((await pool.query(`SELECT status, count(*)::int AS n FROM operations.ticket GROUP BY 1`)).rows.map(x => [x.status, x.n]));
  return ok(page(rows, limit, offset, { counts }));
});
r.get('/v1/admin/tickets/:id', async c => {
  staff(c.who, ['SUPPORT']);
  const id = idParam(c.params.id);
  const t = (await pool.query(`SELECT * FROM operations.ticket WHERE id = $1`, [id])).rows[0];
  if (!t) throw new Fail('NOT_FOUND');
  const messages = (await pool.query(`SELECT id, author, author_id, body, created_at FROM operations.ticket_message WHERE ticket_id = $1 ORDER BY id`, [id])).rows;
  return ok({ ...t, messages });
});
r.post('/v1/admin/tickets/:id/reply', async c => {
  staff(c.who, ['SUPPORT']);
  const id = idParam(c.params.id);
  const b = await c.json();
  only(b, ['body', 'close']);
  const body = reqStr(b, 'body', { max: 4000 });
  return tx(pool, async db => {
    const u = await db.query(`UPDATE operations.ticket SET status = CASE WHEN $2 THEN 'closed' ELSE 'waiting' END, assignee = coalesce(assignee, $3), updated_at = now() WHERE id = $1`,
      [id, b.close === true, c.who.staffName ?? c.who.staffId]);
    if (!u.rowCount) throw new Fail('NOT_FOUND');
    await db.query(`INSERT INTO operations.ticket_message (ticket_id, author, author_id, body) VALUES ($1, 'staff', $2, $3)`, [id, c.who.staffId, body]);
    await audit(db, S, c, 'ticket.reply', 'ticket', id, { close: b.close === true });
    return id;
  }).then(async () => ok({ id, delivered: await deliverReply(id, body) }));
});

/** The client gets the answer in Telegram. The reply stays saved even when the bot is down: delivered says whether it went out. */
async function deliverReply(ticketId: number, body: string): Promise<boolean> {
  try {
    const t = (await pool.query(`SELECT account_id, subject FROM operations.ticket WHERE id = $1`, [ticketId])).rows[0];
    if (!t || !ACCOUNTS_URL || !BOT_URL) return false;
    const acc = await callService<{ telegram_id: number; lang: string }>(ACCOUNTS_URL, `/internal/v1/accounts/${t.account_id}`, { token: INTERNAL_TOKEN });
    const head = { uz: 'Qo‘llab-quvvatlash javobi', ru: 'Ответ поддержки', en: 'Support reply' }[acc.lang as 'uz' | 'ru' | 'en'] ?? 'Ответ поддержки';
    const res = await callService<{ status: string }>(BOT_URL, '/internal/v1/broadcast', {
      token: INTERNAL_TOKEN, body: { telegram_id: acc.telegram_id, text: `${head} · «${t.subject}»\n\n${body}`.slice(0, 4000) },
    });
    return res.status === 'sent';
  } catch (err) {
    log('warn', 'ticket reply not delivered', { ticket: ticketId, error: String(err) });
    return false;
  }
}
r.patch('/v1/admin/tickets/:id', async c => {
  staff(c.who, ['SUPPORT']);
  const id = idParam(c.params.id);
  const b = await c.json();
  only(b, ['status']);
  const status = oneOf(b, 'status', ['open', 'waiting', 'closed'] as const)!;
  const u = await pool.query(`UPDATE operations.ticket SET status = $2, updated_at = now() WHERE id = $1`, [id, status]);
  if (!u.rowCount) throw new Fail('NOT_FOUND');
  await audit(pool, S, c, 'ticket.status', 'ticket', id, { status });
  return ok({ id, status });
});

r.get('/v1/admin/analytics/pipeline', async c => {
  staff(c.who, ['ANALYST']);
  const n = days(c.query);
  const daily = (await pool.query(`SELECT to_char(d, 'YYYY-MM-DD') AS day,
      coalesce(sum(r.posts_in), 0)::int AS posts_in, coalesce(sum(r.skipped), 0)::int AS skipped,
      coalesce(sum(r.listings_created), 0)::int AS created, coalesce(sum(r.reposts), 0)::int AS reposts, coalesce(sum(r.errors), 0)::int AS errors
    FROM generate_series(current_date - ($1::int - 1), current_date, interval '1 day') AS d
    LEFT JOIN operations.pipeline_run r ON r.started_at::date = d GROUP BY d ORDER BY d`, [n])).rows;
  const bySource = (await pool.query(`SELECT s.id, s.handle, s.title, s.status, s.last_polled_at,
      coalesce(sum(r.posts_in), 0)::int AS posts_in, coalesce(sum(r.skipped), 0)::int AS skipped,
      coalesce(sum(r.listings_created), 0)::int AS created, coalesce(sum(r.reposts), 0)::int AS reposts, coalesce(sum(r.errors), 0)::int AS errors,
      count(r.id) FILTER (WHERE r.status = 'failed')::int AS failed_runs,
      (SELECT error_sample FROM operations.pipeline_run x WHERE x.source_id = s.id AND x.error_sample IS NOT NULL ORDER BY x.started_at DESC LIMIT 1) AS last_error
    FROM operations.source s LEFT JOIN operations.pipeline_run r ON r.source_id = s.id AND r.started_at > now() - make_interval(days => $1)
    WHERE s.status <> 'removed' GROUP BY s.id ORDER BY posts_in DESC`, [n])).rows;
  return ok({ days: n, daily, by_source: bySource.map(x => ({ ...x, id: Number(x.id) })) });
});

r.get('/v1/admin/export/pipeline-runs.csv', async c => {
  staff(c.who, ['ANALYST']);
  const n = days(c.query, 30);
  const rows = (await pool.query(`SELECT r.id, s.handle, r.started_at, r.finished_at, r.posts_in, r.skipped, r.listings_created, r.reposts, r.errors, r.status, r.error_sample
    FROM operations.pipeline_run r LEFT JOIN operations.source s ON s.id = r.source_id
    WHERE r.started_at > now() - make_interval(days => $1) ORDER BY r.started_at DESC LIMIT 100000`, [n])).rows;
  return csv(`makon-pipeline-runs-${n}d.csv`, [['id', 'ID'], ['handle', 'Канал'], ['started_at', 'Начало', 'datetime'], ['finished_at', 'Конец', 'datetime'], ['posts_in', 'Постов'],
    ['skipped', 'Пропущено'], ['listings_created', 'Новых карточек'], ['reposts', 'Повторов'], ['errors', 'Ошибок'],
    ['status', 'Статус', { ok: 'OK', partial: 'Частично', failed: 'Ошибка', running: 'Идёт' }], ['error_sample', 'Ошибка']], rows);
});

r.get('/v1/admin/audit/operations', auditList(pool, S));
registerParsers(r, pool);
const ai = registerAi(r, pool, { listingsUrl: LISTINGS_URL, token: INTERNAL_TOKEN });
const aiCleanup = setInterval(() => { ai.cleanup().catch(() => {}); }, 3600_000);

// ---- internal (pipeline) --------------------------------------------------------------------
/** {reason: count} from the pipeline: short keys, small counts, at most 20 reasons. */
function skipReasons(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'object' || Array.isArray(v)) throw new Fail('VALIDATION_ERROR', { field: 'skip_reasons', reason: 'object' });
  const out: Record<string, number> = {};
  for (const [k, n] of Object.entries(v as Record<string, unknown>).slice(0, 20)) {
    if (!/^[a-z_]{1,40}$/.test(k) || !Number.isInteger(n) || (n as number) < 0 || (n as number) > 100000) throw new Fail('VALIDATION_ERROR', { field: 'skip_reasons', reason: 'invalid' });
    out[k] = n as number;
  }
  return JSON.stringify(out);
}
r.get('/internal/v1/sources', async () => {
  const rows = (await pool.query(`SELECT id, handle, title, lang, poll_minutes, last_message_id, last_polled_at FROM operations.source WHERE status = 'active' ORDER BY id`)).rows;
  return ok({ items: rows.map(x => ({ ...x, id: Number(x.id), last_message_id: Number(x.last_message_id) })) });
});
r.post('/internal/v1/pipeline-runs', async c => {
  const b = await c.json();
  only(b, ['source_id', 'started_at', 'posts_in', 'skipped', 'listings_created', 'reposts', 'errors', 'status', 'error_sample', 'last_message_id', 'skip_reasons']);
  const reasons = skipReasons(b.skip_reasons);
  const sourceId = int(b, 'source_id', { min: 1, optional: true }) ?? null;
  const row = (await pool.query(`INSERT INTO operations.pipeline_run (source_id, started_at, finished_at, posts_in, skipped, listings_created, reposts, errors, status, error_sample, skip_reasons)
    VALUES ($1, coalesce($2::timestamptz, now()), now(), $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
    [sourceId, str(b, 'started_at', { max: 40, optional: true }) ?? null, int(b, 'posts_in', { min: 0 }), int(b, 'skipped', { min: 0, optional: true }) ?? 0,
      int(b, 'listings_created', { min: 0, optional: true }) ?? 0, int(b, 'reposts', { min: 0, optional: true }) ?? 0, int(b, 'errors', { min: 0, optional: true }) ?? 0,
      oneOf(b, 'status', ['ok', 'partial', 'failed'] as const)!, str(b, 'error_sample', { max: 1000, optional: true }) ?? null, reasons])).rows[0];
  const last = int(b, 'last_message_id', { min: 0, optional: true });
  if (sourceId) await pool.query(`UPDATE operations.source SET last_polled_at = now(), last_message_id = greatest(last_message_id, coalesce($2, 0)) WHERE id = $1`, [sourceId, last ?? null]);
  return ok({ id: Number(row.id) }, 201);
});
r.get('/internal/v1/content/:key', async c => {
  const rows = (await pool.query(`SELECT lang, text FROM operations.content WHERE key = $1`, [c.params.key])).rows;
  return ok({ items: rows });
});

const server = serve({ port: integer('PORT', 3400, 1, 65535), router: r, internalToken: INTERNAL_TOKEN, ready: () => pool.query('SELECT 1') });
onShutdown(server, () => { clearInterval(aiCleanup); return pool.end(); });
