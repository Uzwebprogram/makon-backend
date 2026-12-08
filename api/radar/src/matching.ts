import type { PoolClient } from 'pg';
import { enqueue } from '../../lib/outbox.ts';

export type ListingSnapshot = {
  id: number; deal: string; rooms: number; area: number | null; floor: number | null; price_usd: number; district_id: number | null;
  district: string | null; owner_kind: string; market_delta_pct: number | null; photo: string | null;
};

/** Finds active requests that a new listing satisfies, stores matches and queues one Telegram message per request. */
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
     RETURNING request_id, (SELECT account_id FROM radar.request WHERE id = request_id) AS account_id`,
    [l.id, l, l.deal, l.rooms, l.district_id, l.price_usd, l.owner_kind])).rows;
  for (const m of rows) await enqueue(db, 'radar', 'notify.match', { account_id: m.account_id, request_id: m.request_id, listing: l });
  return rows.length;
}
