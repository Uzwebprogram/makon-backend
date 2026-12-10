import type { Source } from '../../lib/sources.ts';
import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { enqueue } from '../../lib/outbox.ts';
import { applyPriceCheck } from './pricecheck.ts';
import { assignAgents } from './agents.ts';
import { findComplex } from './complexes.ts';
import { recompute } from './market.ts';

/**
 * Turns one parsed channel post into a listing. Rules (see docs/ARCHITECTURE.md, "Повторы"):
 * 1. Same (channel, message_id) again: update the post, nothing else (idempotent re-delivery).
 * 2. Same phone + same rooms + same district + area within 3 m² (+ same floor when known): a repost,
 *    attach the post to the existing listing and refresh price and last_seen.
 * 3. Same rooms/district/floor/area but no phone match: a new listing plus a duplicate candidate for moderators.
 * 4. A phone that appears on 3+ different active listings is treated as a realtor.
 */
export type IngestInput = {
  channel: string; message_id: number; posted_at: string; text: string; photos: string[];
  rooms: number; area: number | null; floor: number | null; floors: number | null; price_usd: number;
  district_id: number | null; landmark: string | null; owner_kind: 'owner' | 'realtor' | 'unknown';
  commission_pct: number | null; phone: string | null; telegram: string | null; description: string;
  /** Where the post came from: a Telegram channel or a site parser (channel then holds the site host). */
  source?: Source; url?: string | null; lat?: number | null; lng?: number | null; deal?: 'rent' | 'sale';
};

export const phoneHash = (phone: string | null) => {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, '').slice(-9);
  return digits.length === 9 ? createHash('sha256').update('makon:' + digits).digest('hex').slice(0, 32) : null;
};

export async function ingest(db: PoolClient, x: IngestInput): Promise<{ listing_id: number; outcome: 'updated_post' | 'repost' | 'created'; duplicate_of: number | null }> {
  const src = x.source ?? 'telegram';
  const existing = (await db.query(`SELECT listing_id FROM listings.post WHERE channel = $1 AND message_id = $2`, [x.channel, x.message_id])).rows[0];
  if (existing) {
    const id = Number(existing.listing_id);
    await db.query(`UPDATE listings.post SET text = $3, price_usd = $4, url = coalesce($5, url) WHERE channel = $1 AND message_id = $2`,
      [x.channel, x.message_id, x.text, x.price_usd, x.url ?? null]);
    if (src !== 'telegram') {
      // A site ad seen again: it is still online, so refresh the price, photos and "last seen".
      await db.query(`UPDATE listings.listing SET price_usd = $2, last_seen_at = greatest(last_seen_at, $3::timestamptz, now()), updated_at = now(),
        photos = CASE WHEN cardinality(photos) = 0 THEN $4 ELSE photos END, lat = coalesce(lat, $5), lng = coalesce(lng, $6),
        status = CASE WHEN status = 'archived' THEN 'active' ELSE status END WHERE id = $1`,
        [id, x.price_usd, x.posted_at, x.photos, x.lat ?? null, x.lng ?? null]);
      await recompute(db, id);
    }
    return { listing_id: id, outcome: 'updated_post', duplicate_of: null };
  }
  const hash = phoneHash(x.phone);
  const similar = (await db.query(
    `SELECT id, phone_hash FROM listings.listing
     WHERE status = 'active' AND rooms = $1 AND district_id IS NOT DISTINCT FROM $2
       AND ($3::numeric IS NULL OR area IS NULL OR abs(area - $3) <= 3)
       AND ($4::smallint IS NULL OR floor IS NULL OR floor = $4)
       AND last_seen_at > now() - interval '45 days'
     ORDER BY (phone_hash = $5) DESC NULLS LAST, last_seen_at DESC LIMIT 5`,
    [x.rooms, x.district_id, x.area, x.floor, hash])).rows;
  const same = hash ? similar.find(s => s.phone_hash === hash) : undefined;

  if (same) {
    const id = Number(same.id);
    await db.query(`INSERT INTO listings.post (listing_id, channel, message_id, posted_at, text, price_usd, url, source) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id, x.channel, x.message_id, x.posted_at, x.text, x.price_usd, x.url ?? null, src]);
    await db.query(`UPDATE listings.listing SET price_usd = CASE WHEN $3::timestamptz >= last_seen_at THEN $2 ELSE price_usd END,
      last_seen_at = greatest(last_seen_at, $3::timestamptz), first_seen_at = least(first_seen_at, $3::timestamptz), updated_at = now(),
      photos = CASE WHEN cardinality(photos) = 0 THEN $4 ELSE photos END WHERE id = $1`, [id, x.price_usd, x.posted_at, x.photos]);
    await recompute(db, id);
    await applyPriceCheck(db, [id]);
    return { listing_id: id, outcome: 'repost', duplicate_of: null };
  }

  let ownerKind: string = x.owner_kind;
  if (hash) {
    const n = Number((await db.query(`SELECT count(*) FROM listings.listing WHERE phone_hash = $1 AND status = 'active'`, [hash])).rows[0].count);
    if (n >= 2) ownerKind = 'realtor';
  }
  const row = (await db.query(
    `INSERT INTO listings.listing (rooms, area, floor, floors, price_usd, district_id, landmark, owner_kind, commission_pct, description,
       photos, contact_phone, contact_tg, phone_hash, first_seen_at, last_seen_at, complex_id, deal, lat, lng)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$15,$16,$17,$18,$19) RETURNING id`,
    [x.rooms, x.area, x.floor, x.floors, x.price_usd, x.district_id, x.landmark, ownerKind, x.commission_pct, x.description,
      x.photos, x.phone, x.telegram, hash, x.posted_at, await findComplex(db, x.text + ' ' + (x.landmark ?? '')), x.deal ?? 'rent', x.lat ?? null, x.lng ?? null])).rows[0];
  const id = Number(row.id);
  await db.query(`INSERT INTO listings.post (listing_id, channel, message_id, posted_at, text, price_usd, url, source) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [id, x.channel, x.message_id, x.posted_at, x.text, x.price_usd, x.url ?? null, src]);
  let duplicateOf: number | null = null;
  if (similar.length) {
    duplicateOf = Number(similar[0].id);
    const [a, b] = duplicateOf < id ? [duplicateOf, id] : [id, duplicateOf];
    await db.query(`INSERT INTO listings.duplicate_candidate (listing_a, listing_b, score, reason) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
      [a, b, 0.7, 'rooms+district+area+floor']);
  }
  await recompute(db, id);
  if (ownerKind === 'realtor') await assignAgents(db, [id]);
  await applyPriceCheck(db, [id]);
  const snap = (await db.query(
    `SELECT l.id, l.deal, l.rooms, l.area, l.floor, l.price_usd, l.district_id, d.slug AS district, l.owner_kind, l.market_delta_pct, l.suspicious, l.shared, l.status, l.photos[1] AS photo
     FROM listings.listing l LEFT JOIN listings.district d ON d.id = l.district_id WHERE l.id = $1`, [id])).rows[0];
  // Radar gets only what clients can see: not held for a price check, not a room share priced per person
  const { shared, status, ...pub } = snap;
  if (!snap.suspicious && !shared && status === 'active') await enqueue(db, 'listings', 'listing.created', { ...pub, id, area: pub.area === null ? null : Number(pub.area) });
  return { listing_id: id, outcome: 'created', duplicate_of: duplicateOf };
}
