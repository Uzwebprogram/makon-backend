import type { Pool, PoolClient } from 'pg';
import { Fail } from '../../lib/errors.ts';
import { audit, ok, page, paging, staff, tx, type Router } from '../../lib/http.ts';
import { bool, idParam, int, only, qOne } from '../../lib/valid.ts';
import { ingest, phoneHash, type IngestInput } from './ingest.ts';

/**
 * Отбор лучших. Site ads (OLX, joymee, johny) are not written to the catalogue straight away: they wait as
 * candidates. A selection pass (after every parser run, or from the admin panel):
 *  1. prices each candidate against the market: the median of active flats plus waiting candidates with the
 *     same rooms in the same district, from all sites together (city-wide by rooms when the district is thin);
 *  2. scores it 0–100: price vs market (40), completeness: photos, phone, point, area, floor (40),
 *     views on the site (10, neutral when the site shows none), freshness (5), posted by the owner (5);
 *  3. goes from the best score down: a flat already in the catalogue or already taken in this pass is a
 *     duplicate (only its ad id is kept, no data); too expensive, suspiciously cheap, without photos or below
 *     the minimum score is rejected (kept 14 days, looked at again when its price changes); the rest is
 *     published through the normal ingest.
 */
const S = 'listings';
const VIEW = ['ANALYST', 'MODERATOR'];
const SITES = ['olx', 'joymee', 'johny'] as const;
type Site = typeof SITES[number];
type Db = Pool | PoolClient;

export type Settings = { enabled: boolean; min_score: number; max_over_pct: number; max_under_pct: number; min_photos: number };
export async function getSettings(db: Db): Promise<Settings> {
  const r = (await db.query(`SELECT enabled, min_score, max_over_pct, max_under_pct, min_photos FROM listings.selection_settings WHERE id = 1`)).rows[0];
  return r ?? { enabled: true, min_score: 45, max_over_pct: 25, max_under_pct: 55, min_photos: 1 };
}

export type Scored = { score: number; delta: number | null; market: number | null; reason: string | null };
export type ScoreInput = {
  price_usd: number; photos: number; phone: boolean; point: boolean; area: number | null; floor: number | null;
  views: number | null; owner_kind: string | null; posted_at: string | Date | null;
};

const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));

/** Pure scoring, so the rules are easy to test and to explain in the admin panel. */
export function scoreCandidate(c: ScoreInput, market: { median: number; sample: number } | null, s: Settings, now = new Date()): Scored {
  const median = market && market.sample >= 3 && market.median > 0 ? market.median : null;
  const delta = median ? Math.round((c.price_usd - median) / median * 100) : null;
  let score = delta === null ? 15 : 40 * clamp((25 - delta) / 50, 0, 1);
  score += c.photos >= 5 ? 15 : c.photos >= 3 ? 10 : c.photos >= 1 ? 5 : 0;
  score += (c.phone ? 10 : 0) + (c.point ? 5 : 0) + (c.area ? 5 : 0) + (c.floor !== null && c.floor !== undefined ? 5 : 0);
  score += c.views === null || c.views === undefined ? 5 : Math.min(10, Math.round(3 * Math.log2(1 + Math.max(0, c.views))));
  const posted = c.posted_at ? new Date(c.posted_at).getTime() : NaN;
  const ageDays = Number.isNaN(posted) ? 99 : (now.getTime() - posted) / 86_400_000;
  score += ageDays <= 2 ? 5 : ageDays <= 7 ? 3 : 0;
  score += c.owner_kind === 'owner' ? 5 : 0;
  score = Math.round(clamp(score, 0, 100));
  let reason: string | null = null;
  if (c.photos < s.min_photos) reason = c.photos === 0 ? 'нет фото' : `мало фото (${c.photos})`;
  else if (delta !== null && delta > s.max_over_pct) reason = `дороже рынка на ${delta}%`;
  else if (delta !== null && delta < -s.max_under_pct) reason = `подозрительно дёшево (${delta}%)`;
  else if (score < s.min_score) reason = `низкий балл (${score} < ${s.min_score})`;
  return { score, delta, market: median ? Math.round(median) : null, reason };
}

/**
 * A site ad from a parser. Already in the catalogue: refreshed through ingest (price, last seen).
 * Otherwise it waits as a candidate. Returns 'queued' or the ingest outcome.
 */
export async function queueCandidate(db: PoolClient, x: IngestInput, views: number | null) {
  const src = x.source as Site;
  const posted = (await db.query(`SELECT 1 FROM listings.post WHERE channel = $1 AND message_id = $2`, [x.channel, x.message_id])).rowCount;
  if (posted) {
    await db.query(`UPDATE listings.candidate SET views = coalesce($3, views), price_usd = $4, updated_at = now() WHERE source = $1 AND message_id = $2`,
      [src, x.message_id, views, x.price_usd]);
    return { ...(await ingest(db, x)), queued: false };
  }
  await db.query(`INSERT INTO listings.candidate (source, message_id, url, payload, views, rooms, district_id, area, floor, price_usd, phone_hash, photos, owner_kind, posted_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
    ON CONFLICT (source, message_id) DO UPDATE SET
      views = coalesce(EXCLUDED.views, candidate.views), price_usd = EXCLUDED.price_usd, updated_at = now(),
      -- a duplicate keeps no data; a rejected ad is looked at again when its price changes
      payload = CASE WHEN candidate.status = 'duplicate' THEN NULL ELSE EXCLUDED.payload END,
      url = CASE WHEN candidate.status = 'duplicate' THEN NULL ELSE EXCLUDED.url END,
      photos = EXCLUDED.photos, posted_at = EXCLUDED.posted_at,
      status = CASE WHEN candidate.status = 'rejected' AND candidate.price_usd IS DISTINCT FROM EXCLUDED.price_usd THEN 'pending' ELSE candidate.status END`,
    [src, x.message_id, x.url ?? null, JSON.stringify(x), views, x.rooms, x.district_id, x.area, x.floor, x.price_usd, phoneHash(x.phone),
      x.photos.length, x.owner_kind, x.posted_at]);
  return { listing_id: null, outcome: 'queued' as const, duplicate_of: null, queued: true };
}

type Cand = {
  id: number; source: Site; message_id: number; payload: IngestInput; views: number | null; rooms: number; district_id: number | null;
  area: number | null; floor: number | null; price_usd: number; phone_hash: string | null; photos: number; owner_kind: string | null; posted_at: string | null;
};
type Kept = { id: number | null; listing_id: number | null; rooms: number; district_id: number | null; area: number | null; floor: number | null; price_usd: number; phone_hash: string | null };

/** Same flat: same rooms and district, area within 3 m² and same floor when both known, and same phone or price within 10 %. */
export function sameFlat(a: Omit<Kept, 'id' | 'listing_id'>, b: Omit<Kept, 'id' | 'listing_id'>): boolean {
  if (a.rooms !== b.rooms || a.district_id === null || a.district_id !== b.district_id) return false;
  if (a.area !== null && b.area !== null && Math.abs(Number(a.area) - Number(b.area)) > 3) return false;
  if (a.floor !== null && b.floor !== null && a.floor !== b.floor) return false;
  if (a.phone_hash && b.phone_hash && a.phone_hash === b.phone_hash) return true;
  return Math.abs(a.price_usd - b.price_usd) <= Math.max(a.price_usd, b.price_usd) * 0.1;
}

export async function runSelection(db: PoolClient): Promise<{ published: number; duplicates: number; rejected: number; pending: number }> {
  const s = await getSettings(db);
  const pending = (await db.query(`SELECT * FROM listings.candidate WHERE status = 'pending' AND payload IS NOT NULL ORDER BY id FOR UPDATE SKIP LOCKED`)).rows
    .map(r => ({ ...r, id: Number(r.id), message_id: Number(r.message_id), area: r.area === null ? null : Number(r.area) })) as Cand[];
  const out = { published: 0, duplicates: 0, rejected: 0, pending: 0 };
  if (!pending.length) return out;

  // market: active catalogue + waiting candidates, all sites together
  const mk = (await db.query(`WITH p AS (
      SELECT rooms, district_id, price_usd FROM listings.listing WHERE status = 'active' AND deal = 'rent' AND last_seen_at > now() - interval '60 days'
      UNION ALL SELECT rooms, district_id, price_usd FROM listings.candidate WHERE status = 'pending' AND payload IS NOT NULL)
    SELECT rooms, district_id, GROUPING(district_id) AS whole_city, percentile_cont(0.5) WITHIN GROUP (ORDER BY price_usd) AS median, count(*)::int AS sample
    FROM p GROUP BY GROUPING SETS ((rooms, district_id), (rooms))`)).rows;
  const byDistrict = new Map<string, { median: number; sample: number }>();
  const byRooms = new Map<number, { median: number; sample: number }>();
  for (const m of mk) {
    const v = { median: Number(m.median), sample: m.sample };
    if (Number(m.whole_city) === 1) byRooms.set(m.rooms, v); else if (m.district_id !== null) byDistrict.set(`${m.rooms}:${m.district_id}`, v);
  }
  const marketFor = (c: Cand) => {
    const d = c.district_id !== null ? byDistrict.get(`${c.rooms}:${c.district_id}`) : undefined;
    return d && d.sample >= 3 ? d : byRooms.get(c.rooms) ?? null;
  };

  const scored = pending.map(c => ({
    c, sc: scoreCandidate({
      price_usd: c.price_usd, photos: c.photos, phone: Boolean(c.phone_hash), point: Boolean(c.payload.lat && c.payload.lng),
      area: c.area, floor: c.floor, views: c.views, owner_kind: c.owner_kind, posted_at: c.posted_at,
    }, marketFor(c), s),
  })).sort((a, b) => b.sc.score - a.sc.score || a.c.id - b.c.id);

  // flats already taken: published or rejected candidates (kept data) — the catalogue is checked per ad below
  const kept: Kept[] = (await db.query(`SELECT id, listing_id, rooms, district_id, area, floor, price_usd, phone_hash FROM listings.candidate
      WHERE status IN ('published', 'rejected') AND payload IS NOT NULL AND updated_at > now() - interval '60 days'`)).rows
    .map(r => ({ ...r, id: Number(r.id), listing_id: r.listing_id === null ? null : Number(r.listing_id), area: r.area === null ? null : Number(r.area) }));

  for (const { c, sc } of scored) {
    let dupOf: Kept | undefined = kept.find(k => sameFlat(k, c));
    if (!dupOf && c.district_id !== null) {
      const l = (await db.query(`SELECT id, rooms, district_id, area, floor, price_usd, phone_hash FROM listings.listing
          WHERE status = 'active' AND rooms = $1 AND district_id = $2 AND ($3::numeric IS NULL OR area IS NULL OR abs(area - $3) <= 3)
            AND ($4::smallint IS NULL OR floor IS NULL OR floor = $4) AND (phone_hash = $5 OR abs(price_usd - $6) <= $6 * 0.1)
          ORDER BY (phone_hash = $5) DESC NULLS LAST, last_seen_at DESC LIMIT 1`,
        [c.rooms, c.district_id, c.area, c.floor, c.phone_hash, c.price_usd])).rows[0];
      if (l) dupOf = { id: null, listing_id: Number(l.id), rooms: l.rooms, district_id: l.district_id, area: l.area === null ? null : Number(l.area), floor: l.floor, price_usd: l.price_usd, phone_hash: l.phone_hash };
    }
    if (dupOf) {
      const reason = dupOf.listing_id ? `дубль объявления #${dupOf.listing_id}` : 'дубль другого объявления';
      await db.query(`UPDATE listings.candidate SET status = 'duplicate', payload = NULL, url = NULL, phone_hash = NULL, score = $2, reason = $3,
          dup_of = $4, listing_id = $5, decided_at = now(), updated_at = now() WHERE id = $1`, [c.id, sc.score, reason, dupOf.id, dupOf.listing_id]);
      await db.query(`UPDATE listings.candidate SET dup_count = dup_count + 1,
          dup_sources = CASE WHEN $1::text = ANY(dup_sources) THEN dup_sources ELSE array_append(dup_sources, $1::text) END
        WHERE ($2::bigint IS NOT NULL AND id = $2) OR ($2::bigint IS NULL AND listing_id = $3 AND status = 'published')`, [c.source, dupOf.id, dupOf.listing_id]);
      out.duplicates++;
      continue;
    }
    if (sc.reason) {
      await db.query(`UPDATE listings.candidate SET status = 'rejected', score = $2, delta_pct = $3, market_usd = $4, reason = $5, decided_at = now(), updated_at = now() WHERE id = $1`,
        [c.id, sc.score, sc.delta, sc.market, sc.reason]);
      kept.push({ id: c.id, listing_id: null, rooms: c.rooms, district_id: c.district_id, area: c.area, floor: c.floor, price_usd: c.price_usd, phone_hash: c.phone_hash });
      out.rejected++;
      continue;
    }
    const res = await ingest(db, c.payload);
    await db.query(`UPDATE listings.candidate SET status = 'published', score = $2, delta_pct = $3, market_usd = $4, reason = NULL, listing_id = $5, decided_at = now(), updated_at = now() WHERE id = $1`,
      [c.id, sc.score, sc.delta, sc.market, res.listing_id]);
    kept.push({ id: c.id, listing_id: res.listing_id, rooms: c.rooms, district_id: c.district_id, area: c.area, floor: c.floor, price_usd: c.price_usd, phone_hash: c.phone_hash });
    out.published++;
  }
  await db.query(`DELETE FROM listings.candidate WHERE (status = 'rejected' AND updated_at < now() - interval '14 days') OR (status = 'duplicate' AND updated_at < now() - interval '60 days')`);
  return out;
}

const CAND_COLS = `c.id, c.source, c.message_id, c.url, c.status, c.score, c.delta_pct, c.market_usd, c.reason, c.price_usd, c.rooms, c.district_id, d.name_ru AS district_name,
  c.area, c.floor, c.photos, c.views, c.owner_kind, c.dup_count, c.dup_sources, c.listing_id, c.dup_of, c.posted_at, c.decided_at, c.created_at,
  c.payload->'photos'->>0 AS photo, left(c.payload->>'description', 160) AS snippet`;

export function registerSelection(r: Router, pool: Pool) {
  r.get('/v1/admin/selection', async c => {
    staff(c.who, VIEW);
    const settings = await getSettings(pool);
    const counts = (await pool.query(`SELECT source, status, count(*)::int AS n FROM listings.candidate WHERE created_at > now() - interval '30 days' GROUP BY 1, 2`)).rows;
    // price comparison by site: median rent per room count, ads seen in the last 30 days (duplicates included: they keep only the numbers)
    const compare = (await pool.query(`SELECT source, least(rooms, 5)::int AS rooms, percentile_cont(0.5) WITHIN GROUP (ORDER BY price_usd)::int AS median, count(*)::int AS n,
        round(avg(views))::int AS avg_views
      FROM listings.candidate WHERE price_usd IS NOT NULL AND rooms IS NOT NULL AND created_at > now() - interval '30 days' GROUP BY 1, 2 ORDER BY 2, 1`)).rows;
    const best = (await pool.query(`SELECT ${CAND_COLS} FROM listings.candidate c LEFT JOIN listings.district d ON d.id = c.district_id
      WHERE c.status = 'published' AND c.decided_at > now() - interval '7 days' ORDER BY c.score DESC NULLS LAST, c.views DESC NULLS LAST LIMIT 8`)).rows;
    const reasons = (await pool.query(`SELECT regexp_replace(reason, '\\s*[(0-9#-].*$', '') AS reason, count(*)::int AS n FROM listings.candidate
      WHERE status = 'rejected' GROUP BY 1 ORDER BY 2 DESC LIMIT 8`)).rows;
    return ok({ settings, counts, compare, best: best.map(n), reasons });
  });

  r.get('/v1/admin/selection/candidates', async c => {
    staff(c.who, VIEW);
    const { limit, offset } = paging(c.query, 30, 100);
    const status = qOne(c.query, 'status', ['pending', 'published', 'duplicate', 'rejected'] as const) ?? null;
    const source = qOne(c.query, 'source', SITES) ?? null;
    const rows = (await pool.query(`SELECT count(*) OVER()::int AS _total, ${CAND_COLS} FROM listings.candidate c LEFT JOIN listings.district d ON d.id = c.district_id
      WHERE ($1::text IS NULL OR c.status = $1) AND ($2::text IS NULL OR c.source = $2)
      ORDER BY coalesce(c.decided_at, c.created_at) DESC, c.id DESC LIMIT $3 OFFSET $4`, [status, source, limit + 1, offset])).rows;
    return ok(page(rows.map(n), limit, offset));
  });

  r.patch('/v1/admin/selection/settings', async c => {
    staff(c.who, VIEW);
    const b = await c.json();
    only(b, ['enabled', 'min_score', 'max_over_pct', 'max_under_pct', 'min_photos']);
    const set: Record<string, unknown> = {};
    if ('enabled' in b) set.enabled = bool(b, 'enabled');
    if ('min_score' in b) set.min_score = int(b, 'min_score', { min: 0, max: 100 });
    if ('max_over_pct' in b) set.max_over_pct = int(b, 'max_over_pct', { min: 0, max: 300 });
    if ('max_under_pct' in b) set.max_under_pct = int(b, 'max_under_pct', { min: 10, max: 95 });
    if ('min_photos' in b) set.min_photos = int(b, 'min_photos', { min: 0, max: 10 });
    const keys = Object.keys(set);
    if (!keys.length) throw new Fail('VALIDATION_ERROR', { field: 'body', reason: 'empty' });
    return tx(pool, async db => {
      await db.query(`UPDATE listings.selection_settings SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now(), updated_by = $1 WHERE id = 1`,
        [c.who.staffName ?? c.who.staffId ?? null, ...keys.map(k => set[k])]);
      await audit(db, S, c, 'selection.settings', 'selection', 1, set);
      return ok(await getSettings(db));
    });
  });

  /** Runs a pass now; with recheck, rejected ads are looked at again under the current settings. */
  r.post('/v1/admin/selection/run', async c => {
    staff(c.who, VIEW);
    const b = await c.json();
    only(b, ['recheck']);
    const recheck = 'recheck' in b ? bool(b, 'recheck') : false;
    return tx(pool, async db => {
      if (recheck) await db.query(`UPDATE listings.candidate SET status = 'pending' WHERE status = 'rejected' AND payload IS NOT NULL`);
      const res = await runSelection(db);
      await audit(db, S, c, 'selection.run', 'selection', 1, { ...res, recheck });
      return ok(res);
    });
  });

  /** Staff override: publish a rejected ad anyway. */
  r.post('/v1/admin/selection/candidates/:id/publish', async c => {
    staff(c.who, ['MODERATOR']);
    const id = idParam(c.params.id);
    return tx(pool, async db => {
      const row = (await db.query(`SELECT payload, status FROM listings.candidate WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (!row) throw new Fail('NOT_FOUND');
      if (row.status !== 'rejected' || !row.payload) throw new Fail('CONFLICT');
      const res = await ingest(db, row.payload as IngestInput);
      await db.query(`UPDATE listings.candidate SET status = 'published', listing_id = $2, reason = 'опубликовано вручную', decided_at = now(), updated_at = now() WHERE id = $1`, [id, res.listing_id]);
      await audit(db, S, c, 'selection.publish', 'candidate', id, { listing_id: res.listing_id });
      return ok({ id, listing_id: res.listing_id });
    });
  });

  r.post('/internal/v1/candidates/select', async () => ok(await tx(pool, db => runSelection(db))));
}

const n = (x: Record<string, any>) => ({ ...x, id: Number(x.id), message_id: Number(x.message_id), area: x.area === null ? null : Number(x.area),
  listing_id: x.listing_id === null ? null : Number(x.listing_id), dup_of: x.dup_of === null ? null : Number(x.dup_of) });
