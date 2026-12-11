import type { Pool } from 'pg';
import { Fail } from '../../lib/errors.ts';
import { audit, days, ok, page, paging, staff, tx, type Router } from '../../lib/http.ts';
import { idParam, int, oneOf, only, qInt, qOne, str } from '../../lib/valid.ts';

/**
 * Парсеры сайтов (OLX.uz, joymee.uz, top.johny.uz, uysot.uz, ...) and the nightly «Проверка» of collected listings. Staff see every parser, its schedule and run history, start a run
 * now, stop a running one, pause it, and open a run to see each ad it handled with a link to the source.
 * The Python worker (ai/pipeline/pipeline/parsers) polls /internal/v1/parsers and reports progress here.
 */
const S = 'operations';
const A = ['ANALYST'];
/** A run whose worker has not reported for this long is considered dead (container restart, crash). */
const STALE = `interval '10 minutes'`;
const OUTCOMES = ['created', 'repost', 'updated', 'skipped', 'failed', 'queued', 'removed'] as const;
const RUN_STATUS = ['running', 'ok', 'partial', 'failed', 'stopped'] as const;
const COUNTERS = ['pages', 'requests', 'found', 'created', 'reposts', 'updated', 'skipped', 'failed', 'queued', 'published', 'duplicates', 'rejected', 'removed'] as const;

const n = (x: Record<string, unknown>) => ({ ...x, id: Number(x.id), ...(x.parser_id ? { parser_id: Number(x.parser_id) } : {}) });

async function reapStale(pool: Pool) {
  // A run whose worker stopped reporting was cut off by a server restart (deploy), not by the site:
  // mark it 'stopped', so one deploy does not paint a healthy parser «С ошибками» for a day.
  await pool.query(`UPDATE operations.parser_run SET status = 'stopped', finished_at = heartbeat_at,
      error_sample = coalesce(error_sample, 'Прерван: сервер парсеров перезапускался')
    WHERE status = 'running' AND heartbeat_at < now() - ${STALE}`);
}

const PARSER_COLS = `p.*,
  CASE WHEN p.status = 'active' THEN coalesce(p.last_run_at + make_interval(mins => p.interval_minutes), now()) END AS next_run_at,
  (SELECT row_to_json(x) FROM (SELECT * FROM operations.parser_run r WHERE r.parser_id = p.id ORDER BY started_at DESC LIMIT 1) x) AS last_run,
  (SELECT row_to_json(x) FROM (SELECT coalesce(sum(found),0)::int AS found, coalesce(sum(created),0)::int AS created, coalesce(sum(reposts),0)::int AS reposts,
     coalesce(sum(updated),0)::int AS updated, coalesce(sum(skipped),0)::int AS skipped, coalesce(sum(failed),0)::int AS failed, count(*)::int AS runs,
     coalesce(sum(queued),0)::int AS queued, coalesce(sum(published),0)::int AS published, coalesce(sum(duplicates),0)::int AS duplicates, coalesce(sum(rejected),0)::int AS rejected, coalesce(sum(removed),0)::int AS removed,
     count(*) FILTER (WHERE status = 'failed')::int AS failed_runs
   FROM operations.parser_run r WHERE r.parser_id = p.id AND r.started_at > now() - interval '1 day') x) AS day,
  (SELECT row_to_json(x) FROM (SELECT coalesce(sum(found),0)::int AS found, coalesce(sum(created),0)::int AS created, coalesce(sum(reposts),0)::int AS reposts,
     coalesce(sum(updated),0)::int AS updated, coalesce(sum(skipped),0)::int AS skipped, coalesce(sum(failed),0)::int AS failed, count(*)::int AS runs,
     coalesce(sum(queued),0)::int AS queued, coalesce(sum(published),0)::int AS published, coalesce(sum(duplicates),0)::int AS duplicates, coalesce(sum(rejected),0)::int AS rejected, coalesce(sum(removed),0)::int AS removed,
     count(*) FILTER (WHERE status = 'failed')::int AS failed_runs
   FROM operations.parser_run r WHERE r.parser_id = p.id AND r.started_at > now() - interval '7 days') x) AS week,
  (SELECT coalesce(sum(r.created + r.published), 0)::int FROM operations.parser_run r WHERE r.parser_id = p.id) AS created_total`;

export function registerParsers(r: Router, pool: Pool): void {
  // ---- staff -----------------------------------------------------------------------------------
  r.get('/v1/admin/parsers', async c => {
    staff(c.who, A);
    await reapStale(pool);
    const rows = (await pool.query(`SELECT ${PARSER_COLS} FROM operations.parser p ORDER BY p.id`)).rows;
    const daily = (await pool.query(`SELECT to_char(d, 'YYYY-MM-DD') AS day, p.site,
        coalesce(sum(r.created + r.published), 0)::int AS created, coalesce(sum(r.updated + r.reposts), 0)::int AS updated,
        coalesce(sum(r.skipped), 0)::int AS skipped, coalesce(sum(r.failed), 0)::int AS failed
      FROM generate_series(current_date - 13, current_date, interval '1 day') AS d CROSS JOIN operations.parser p
      LEFT JOIN operations.parser_run r ON r.parser_id = p.id AND r.started_at::date = d
      GROUP BY d, p.site ORDER BY d`)).rows;
    return ok({ items: rows.map(n), daily });
  });

  r.get('/v1/admin/parsers/runs', async c => {
    staff(c.who, A);
    await reapStale(pool);
    const { limit, offset } = paging(c.query, 30);
    const parserId = qInt(c.query, 'parser_id', 1, 1e9) ?? null;
    const status = qOne(c.query, 'status', RUN_STATUS) ?? null;
    const rows = (await pool.query(`SELECT count(*) OVER()::int AS _total, r.*, p.site, p.title FROM operations.parser_run r JOIN operations.parser p ON p.id = r.parser_id
      WHERE ($1::bigint IS NULL OR r.parser_id = $1) AND ($2::text IS NULL OR r.status = $2)
      ORDER BY r.started_at DESC LIMIT $3 OFFSET $4`, [parserId, status, limit + 1, offset])).rows;
    return ok(page(rows.map(n), limit, offset));
  });

  r.get('/v1/admin/parsers/runs/:id', async c => {
    staff(c.who, A);
    const id = idParam(c.params.id);
    const run = (await pool.query(`SELECT r.*, p.site, p.title FROM operations.parser_run r JOIN operations.parser p ON p.id = r.parser_id WHERE r.id = $1`, [id])).rows[0];
    if (!run) throw new Fail('NOT_FOUND');
    const outcome = qOne(c.query, 'outcome', OUTCOMES) ?? null;
    const { limit, offset } = paging(c.query, 50, 200);
    const items = (await pool.query(`SELECT count(*) OVER()::int AS _total, * FROM operations.parser_item WHERE run_id = $1 AND ($2::text IS NULL OR outcome = $2) ORDER BY id LIMIT $3 OFFSET $4`,
      [id, outcome, limit + 1, offset])).rows;
    const counts = Object.fromEntries((await pool.query(`SELECT outcome, count(*)::int AS n FROM operations.parser_item WHERE run_id = $1 GROUP BY outcome`, [id])).rows.map(x => [x.outcome, x.n]));
    const reasons = (await pool.query(`SELECT reason, count(*)::int AS n FROM operations.parser_item WHERE run_id = $1 AND reason IS NOT NULL GROUP BY reason ORDER BY n DESC LIMIT 12`, [id])).rows;
    return ok({ ...n(run), items: page(items.map(x => ({ ...x, id: Number(x.id), run_id: Number(x.run_id), listing_id: x.listing_id === null ? null : Number(x.listing_id) })), limit, offset), counts, reasons });
  });

  r.get('/v1/admin/parsers/:id', async c => {
    staff(c.who, A);
    await reapStale(pool);
    const id = idParam(c.params.id);
    const p = (await pool.query(`SELECT ${PARSER_COLS} FROM operations.parser p WHERE p.id = $1`, [id])).rows[0];
    if (!p) throw new Fail('NOT_FOUND');
    const d = days(c.query, 14);
    const daily = (await pool.query(`SELECT to_char(d, 'YYYY-MM-DD') AS day, coalesce(sum(r.found), 0)::int AS found, coalesce(sum(r.created + r.published), 0)::int AS created,
        coalesce(sum(r.updated + r.reposts), 0)::int AS updated, coalesce(sum(r.skipped), 0)::int AS skipped, coalesce(sum(r.failed), 0)::int AS failed
      FROM generate_series(current_date - ($2::int - 1), current_date, interval '1 day') AS d
      LEFT JOIN operations.parser_run r ON r.parser_id = $1 AND r.started_at::date = d GROUP BY d ORDER BY d`, [id, d])).rows;
    const reasons = (await pool.query(`SELECT i.reason, count(*)::int AS n FROM operations.parser_item i JOIN operations.parser_run r ON r.id = i.run_id
      WHERE r.parser_id = $1 AND i.reason IS NOT NULL AND i.created_at > now() - interval '7 days' GROUP BY i.reason ORDER BY n DESC LIMIT 10`, [id])).rows;
    return ok({ ...n(p), daily, reasons });
  });

  r.patch('/v1/admin/parsers/:id', async c => {
    staff(c.who, A);
    const id = idParam(c.params.id);
    const b = await c.json();
    only(b, ['status', 'interval_minutes', 'max_pages', 'delay_ms']);
    return tx(pool, async db => {
      const row = (await db.query(`UPDATE operations.parser SET status = coalesce($2, status), interval_minutes = coalesce($3, interval_minutes),
          max_pages = coalesce($4, max_pages), delay_ms = coalesce($5, delay_ms), updated_at = now() WHERE id = $1 RETURNING *`,
        [id, oneOf(b, 'status', ['active', 'paused'] as const, true) ?? null, int(b, 'interval_minutes', { min: 10, max: 1440, optional: true }) ?? null,
          int(b, 'max_pages', { min: 1, max: 20, optional: true }) ?? null, int(b, 'delay_ms', { min: 1000, max: 30000, optional: true }) ?? null])).rows[0];
      if (!row) throw new Fail('NOT_FOUND');
      await audit(db, S, c, 'parser.edit', 'parser', id, b);
      return ok(n(row));
    });
  });

  r.post('/v1/admin/parsers/:id/run', async c => {
    staff(c.who, A);
    const id = idParam(c.params.id);
    return tx(pool, async db => {
      const running = (await db.query(`SELECT 1 FROM operations.parser_run WHERE parser_id = $1 AND status = 'running' AND heartbeat_at > now() - ${STALE}`, [id])).rowCount;
      if (running) throw new Fail('CONFLICT', { reason: 'already_running' });
      const row = (await db.query(`UPDATE operations.parser SET run_requested_at = now(), run_requested_by = $2, stop_requested_at = NULL WHERE id = $1 RETURNING id`, [id, c.who.staffName ?? c.who.staffId])).rows[0];
      if (!row) throw new Fail('NOT_FOUND');
      await audit(db, S, c, 'parser.run', 'parser', id);
      return ok({ requested: true }, 202);
    });
  });

  r.post('/v1/admin/parsers/:id/stop', async c => {
    staff(c.who, A);
    const id = idParam(c.params.id);
    return tx(pool, async db => {
      const row = (await db.query(`UPDATE operations.parser SET stop_requested_at = now(), run_requested_at = NULL WHERE id = $1 RETURNING id`, [id])).rows[0];
      if (!row) throw new Fail('NOT_FOUND');
      await audit(db, S, c, 'parser.stop', 'parser', id);
      return ok({ requested: true }, 202);
    });
  });

  // ---- internal (Python worker) ------------------------------------------------------------------
  r.get('/internal/v1/parsers', async () => {
    await reapStale(pool);
    const rows = (await pool.query(`SELECT p.id, p.site, p.base_url, p.config, p.status, p.interval_minutes, p.max_pages, p.delay_ms, p.state,
        p.last_run_at, p.run_requested_at, p.stop_requested_at,
        (p.status = 'active' AND (p.last_run_at IS NULL OR p.last_run_at + make_interval(mins => p.interval_minutes) <= now())) OR p.run_requested_at IS NOT NULL AS due,
        EXISTS (SELECT 1 FROM operations.parser_run r WHERE r.parser_id = p.id AND r.status = 'running') AS running
      FROM operations.parser p ORDER BY p.id`)).rows;
    return ok({ items: rows.map(n) });
  });

  r.post('/internal/v1/parsers/:id/runs', async c => {
    const id = idParam(c.params.id);
    return tx(pool, async db => {
      const p = (await db.query(`SELECT * FROM operations.parser WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (!p) throw new Fail('NOT_FOUND');
      const running = (await db.query(`SELECT 1 FROM operations.parser_run WHERE parser_id = $1 AND status = 'running' AND heartbeat_at > now() - ${STALE}`, [id])).rowCount;
      if (running) throw new Fail('CONFLICT', { reason: 'already_running' });
      const manual = p.run_requested_at !== null;
      const row = (await db.query(`INSERT INTO operations.parser_run (parser_id, trigger, started_by) VALUES ($1, $2, $3) RETURNING id`,
        [id, manual ? 'manual' : 'schedule', manual ? p.run_requested_by : null])).rows[0];
      await db.query(`UPDATE operations.parser SET run_requested_at = NULL, run_requested_by = NULL, stop_requested_at = NULL, last_run_at = now() WHERE id = $1`, [id]);
      return ok({ id: Number(row.id), trigger: manual ? 'manual' : 'schedule' }, 201);
    });
  });

  /** Progress of a running run: absolute counters, new item rows and errors. Answers whether staff asked to stop. */
  r.post('/internal/v1/parser-runs/:id/progress', async c => {
    const id = idParam(c.params.id);
    const b = await c.json();
    return tx(pool, async db => {
      const run = (await db.query(`SELECT r.id, r.parser_id, r.status, p.stop_requested_at FROM operations.parser_run r JOIN operations.parser p ON p.id = r.parser_id WHERE r.id = $1`, [id])).rows[0];
      if (!run) throw new Fail('NOT_FOUND');
      await saveProgress(db, id, b);
      return ok({ stop: run.stop_requested_at !== null || run.status !== 'running' });
    });
  });

  r.post('/internal/v1/parser-runs/:id/finish', async c => {
    const id = idParam(c.params.id);
    const b = await c.json();
    return tx(pool, async db => {
      const run = (await db.query(`SELECT parser_id FROM operations.parser_run WHERE id = $1`, [id])).rows[0];
      if (!run) throw new Fail('NOT_FOUND');
      await saveProgress(db, id, b);
      const status = oneOf(b, 'status', ['ok', 'partial', 'failed', 'stopped'] as const)!;
      await db.query(`UPDATE operations.parser_run SET status = $2, finished_at = now(), error_sample = coalesce($3, error_sample) WHERE id = $1`,
        [id, status, str(b, 'error_sample', { max: 1000, optional: true }) ?? null]);
      const state = b.state && typeof b.state === 'object' && !Array.isArray(b.state) ? JSON.stringify(b.state).slice(0, 4000) : null;
      await db.query(`UPDATE operations.parser SET stop_requested_at = NULL, state = coalesce($2::jsonb, state), updated_at = now() WHERE id = $1`, [run.parser_id, state]);
      await db.query(`DELETE FROM operations.parser_item WHERE created_at < now() - interval '30 days'`);
      return ok({ id });
    });
  });
}

type Db = { query: Pool['query'] };

async function saveProgress(db: Db, id: number, b: Record<string, unknown>) {
  const sets: string[] = [];
  const args: unknown[] = [id];
  for (const k of COUNTERS) {
    const v = int(b, k, { min: 0, max: 1e7, optional: true });
    if (v !== undefined) { args.push(v); sets.push(`${k} = $${args.length}`); }
  }
  const errs = Array.isArray(b.errors) ? b.errors.filter((e): e is string => typeof e === 'string').slice(0, 20).map(e => e.slice(0, 500)) : [];
  if (errs.length) {
    args.push(JSON.stringify(errs));
    sets.push(`errors = (SELECT coalesce(jsonb_agg(e), '[]') FROM (SELECT e FROM jsonb_array_elements(errors || $${args.length}::jsonb) e LIMIT 50) x)`);
    args.push(errs[0]);
    sets.push(`error_sample = coalesce(error_sample, $${args.length})`);
  }
  await db.query(`UPDATE operations.parser_run SET heartbeat_at = now()${sets.map(s => ', ' + s).join('')} WHERE id = $1`, args);

  const items = Array.isArray(b.items) ? b.items.slice(0, 500) : [];
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const x = raw as Record<string, unknown>;
    const outcome = oneOf(x, 'outcome', OUTCOMES)!;
    await db.query(`INSERT INTO operations.parser_item (run_id, external_id, url, title, outcome, reason, listing_id, price_usd, rooms, district_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [id, str(x, 'external_id', { max: 64 }), str(x, 'url', { max: 500, optional: true }) ?? null, (typeof x.title === 'string' ? x.title.slice(0, 200) : null) || null,
        outcome, str(x, 'reason', { max: 300, optional: true }) ?? null, int(x, 'listing_id', { min: 1, optional: true }) ?? null,
        int(x, 'price_usd', { min: 0, max: 10_000_000, optional: true }) ?? null, int(x, 'rooms', { min: 0, max: 50, optional: true }) ?? null,
        int(x, 'district_id', { min: 1, max: 1000, optional: true }) ?? null]);
  }
}
