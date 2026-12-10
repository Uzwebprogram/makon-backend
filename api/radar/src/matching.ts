import type { Pool, PoolClient } from 'pg';
import { callService } from '../../lib/internal.ts';

export type ListingSnapshot = {
  id: number; deal: string; rooms: number; area: number | null; floor: number | null; price_usd: number; district_id: number | null;
  district: string | null; owner_kind: string; market_delta_pct: number | null; photo: string | null;
};

/**
 * Finds active requests that a new listing satisfies and stores the matches. Nothing is sent here: the hourly
 * digest in server.ts collects unsent matches into one album post per client.
 */
export async function matchListing(db: PoolClient, l: ListingSnapshot): Promise<number> {
  const rows = (await db.query(
    `INSERT INTO radar.match (request_id, listing_id, snapshot)
     SELECT r.id, $1, $2 FROM radar.request r
     WHERE r.status = 'active' AND r.deal = $3
       AND (cardinality(r.rooms) = 0 OR $4 = ANY(r.rooms) OR ($4 >= 3 AND 3 = ANY(r.rooms) AND NOT (4 = ANY(r.rooms))))
       AND (cardinality(r.district_ids) = 0 OR $5::smallint = ANY(r.district_ids))
       AND (r.price_max IS NULL OR $6 <= r.price_max)
       AND (r.price_min IS NULL OR $6 >= r.price_min)
       AND (NOT r.owners_only OR $7 IN ('owner', 'verified'))
     ON CONFLICT DO NOTHING
     RETURNING request_id`,
    [l.id, l, l.deal, l.rooms, l.district_id, l.price_usd, l.owner_kind])).rows;
  return rows.length;
}

/**
 * Backfill: a new or edited Radar would otherwise wait for flats posted after it. Asks Listings for flats
 * already in the feed that fit (last 7 days) and stores them as matches of this request only, so the next
 * hourly post carries them. Returns how many new matches were stored.
 */
export async function backfillRequest(db: Pool, listingsUrl: string, token: string, requestId: string): Promise<number> {
  const r = (await db.query(`SELECT id, deal, rooms, district_ids, price_min, price_max, owners_only FROM radar.request WHERE id = $1 AND status = 'active'`, [requestId])).rows[0];
  if (!r || !listingsUrl) return 0;
  const res = await callService<{ items: ListingSnapshot[] }>(listingsUrl, '/internal/v1/listings/recent', { token, body: {
    deal: r.deal, rooms: r.rooms, district_ids: r.district_ids, price_min: r.price_min, price_max: r.price_max, owners_only: r.owners_only, days: 7, limit: 30,
  } });
  let n = 0;
  for (const l of res.items) {
    const ins = await db.query(`INSERT INTO radar.match (request_id, listing_id, snapshot) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [requestId, l.id, l]);
    n += ins.rowCount ?? 0;
  }
  return n;
}
