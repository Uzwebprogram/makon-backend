import type { Pool, PoolClient } from 'pg';
import { integer } from '../../lib/env.ts';

/**
 * "Обычная цена": median monthly price of active flats with the same rooms in the same district over
 * the last 60 days. delta = price vs median, in %. Below WARN it is flagged as suspicious (likely scam).
 */
export const GOOD_PCT = -integer('MARKET_GOOD_PCT', 10, 1, 90);
export const WARN_PCT = -integer('MARKET_WARN_PCT', 30, 1, 95);
const MIN_SAMPLE = integer('MARKET_MIN_SAMPLE', 3, 1, 1000);

export function marketLabel(delta: number | null): 'good' | 'even' | 'warn' | null {
  if (delta === null || delta === undefined) return null;
  if (delta <= WARN_PCT) return 'warn';
  if (delta <= GOOD_PCT) return 'good';
  return 'even';
}

export async function recompute(db: PoolClient | Pool, listingId?: number): Promise<number> {
  const r = await db.query(
    `WITH m AS (
       SELECT l.id, l.price_usd,
         (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY o.price_usd) FROM listings.listing o
           WHERE o.status = 'active' AND o.deal = l.deal AND o.district_id = l.district_id AND o.rooms = l.rooms AND o.id <> l.id AND NOT o.shared
             AND o.last_seen_at > now() - interval '60 days') AS median,
         (SELECT count(*) FROM listings.listing o
           WHERE o.status = 'active' AND o.deal = l.deal AND o.district_id = l.district_id AND o.rooms = l.rooms AND o.id <> l.id AND NOT o.shared
             AND o.last_seen_at > now() - interval '60 days') AS sample
       FROM listings.listing l WHERE ($1::bigint IS NULL OR l.id = $1) AND l.status <> 'archived')
     UPDATE listings.listing l SET
       market_sample = m.sample,
       market_price_usd = CASE WHEN m.sample >= $2 THEN round(m.median) END,
       market_delta_pct = CASE WHEN m.sample >= $2 AND m.median > 0 THEN round((l.price_usd - m.median) / m.median * 100) END,
       -- room shares (price per person) and listings a moderator published are not "suspicious"
       suspicious = (m.sample >= $2 AND m.median > 0 AND (l.price_usd - m.median) / m.median * 100 <= $3)
         AND NOT l.shared AND l.price_check IS DISTINCT FROM 'approved'
     FROM m WHERE m.id = l.id`, [listingId ?? null, MIN_SAMPLE, WARN_PCT]);
  return r.rowCount ?? 0;
}
