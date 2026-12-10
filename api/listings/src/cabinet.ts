import type { Pool, PoolClient } from 'pg';
import { Fail, type Lang } from '../../lib/errors.ts';
import { customer, days, ok, type Router } from '../../lib/http.ts';
import { callService } from '../../lib/internal.ts';
import { qOne } from '../../lib/valid.ts';
import { UUID } from '../../lib/ids.ts';
import { FRESH_DAYS } from './mine.ts';

/**
 * Кабинет риелтора/агентства: statistics of own listings by day, and for an agency owner the team's
 * listings and numbers. Listings themselves are managed through /v1/me/listings (mine.ts).
 */
type Card = (row: Record<string, any>, lang: Lang, fav: Set<number>) => Promise<Record<string, unknown>>;
type Team = { agency: { id: string; name: string } | null; role: 'owner' | 'agent' | null; members: { id: string; name: string }[] };

/** Counts a view, a contact open or a favourite of an own listing (collected listings are not tracked by day). */
export async function bump(db: Pool | PoolClient, listingId: number, what: 'views' | 'contacts' | 'favorites'): Promise<void> {
  await db.query(`INSERT INTO listings.listing_day (listing_id, ${what}) SELECT id, 1 FROM listings.listing WHERE id = $1 AND author_id IS NOT NULL
    ON CONFLICT (listing_id, day) DO UPDATE SET ${what} = listings.listing_day.${what} + 1`, [listingId]);
}

/** Deleted listings stay as rows (history) but count nowhere. */
const LIVE = `l.hidden_reason IS DISTINCT FROM 'deleted'`;
const LIVE_X = `x.hidden_reason IS DISTINCT FROM 'deleted'`;

/** Totals and a per-day series for the listings of the given authors. */
async function stats(db: Pool, authors: string[], n: number) {
  const t = (await db.query(`SELECT count(*) FILTER (WHERE l.status = 'active')::int AS active,
      count(*) FILTER (WHERE l.moderation = 'pending' AND l.status <> 'archived')::int AS pending,
      count(*) FILTER (WHERE l.moderation = 'rejected' AND l.status = 'hidden')::int AS rejected,
      count(*) FILTER (WHERE l.status = 'hidden' AND l.hidden_reason = 'stale')::int AS stale,
      count(*) FILTER (WHERE l.status = 'archived' AND l.hidden_reason = 'rented')::int AS rented,
      count(*) FILTER (WHERE l.status = 'active' AND (l.confirmed_at IS NULL OR l.confirmed_at < now() - make_interval(days => $2)))::int AS needs_confirm,
      coalesce(sum(l.views), 0)::int AS views,
      (SELECT count(*) FROM listings.favorite f JOIN listings.listing x ON x.id = f.listing_id WHERE x.author_id = ANY($1::uuid[]) AND ${LIVE_X})::int AS favorites,
      (SELECT count(*) FROM listings.contact_reveal r JOIN listings.listing x ON x.id = r.listing_id WHERE x.author_id = ANY($1::uuid[]) AND ${LIVE_X})::int AS contacts
    FROM listings.listing l WHERE l.author_id = ANY($1::uuid[]) AND ${LIVE}`, [authors, FRESH_DAYS])).rows[0];
  const daily = (await db.query(`SELECT to_char(g.d, 'YYYY-MM-DD') AS day, coalesce(sum(x.views), 0)::int AS views,
      coalesce(sum(x.contacts), 0)::int AS contacts, coalesce(sum(x.favorites), 0)::int AS favorites
    FROM generate_series(current_date - ($2::int - 1), current_date, interval '1 day') AS g(d)
    LEFT JOIN listings.listing_day x ON x.day = g.d::date AND x.listing_id IN (SELECT id FROM listings.listing x WHERE author_id = ANY($1::uuid[]) AND ${LIVE_X})
    GROUP BY g.d ORDER BY g.d`, [authors, n])).rows;
  const top = (await db.query(`SELECT l.id, l.rooms, l.price_usd, l.deal, l.photos[1] AS photo, l.views,
      (SELECT coalesce(sum(contacts), 0) FROM listings.listing_day x WHERE x.listing_id = l.id AND x.day > current_date - $2::int)::int AS contacts_period,
      (SELECT coalesce(sum(views), 0) FROM listings.listing_day x WHERE x.listing_id = l.id AND x.day > current_date - $2::int)::int AS views_period
    FROM listings.listing l WHERE l.author_id = ANY($1::uuid[]) AND l.status = 'active' ORDER BY views_period DESC, l.views DESC LIMIT 5`, [authors, n])).rows;
  return { totals: t, daily, top: top.map(x => ({ ...x, id: Number(x.id) })) };
}

export function registerCabinet(r: Router, pool: Pool, o: { card: Card; accountsUrl: string; internalToken: string }) {
  const team = (who: string, requestId: string) => callService<Team>(o.accountsUrl, `/internal/v1/agency-team/${who}`, { token: o.internalToken, requestId });
  const ownerTeam = async (who: string, requestId: string) => {
    const t = await team(who, requestId);
    if (!t.agency) throw new Fail('NOT_FOUND');
    if (t.role !== 'owner') throw new Fail('FORBIDDEN', { reason: 'agency_owner_only' });
    return t;
  };

  r.get('/v1/me/listings/stats', async c => {
    const who = customer(c.who);
    const n = days(c.query, 30);
    return ok({ days: n, ...(await stats(pool, [who], n)) });
  });

  /** The agency owner's view of the team: every agent's listings, filterable by agent and state. */
  r.get('/v1/agency/listings', async c => {
    const who = customer(c.who);
    const t = await ownerTeam(who, c.requestId);
    const member = c.query.get('member');
    if (member && (!UUID.test(member) || !t.members.some(m => m.id === member))) throw new Fail('VALIDATION_ERROR', { field: 'member' });
    const state = qOne(c.query, 'state', ['active', 'pending', 'hidden', 'archived'] as const);
    const ids = member ? [member] : t.members.map(m => m.id);
    const rows = (await pool.query(`SELECT l.*, 0 AS channels,
        (SELECT count(*) FROM listings.favorite f WHERE f.listing_id = l.id)::int AS favorites,
        (SELECT count(*) FROM listings.contact_reveal cr WHERE cr.listing_id = l.id)::int AS contacts
      FROM listings.listing l WHERE l.author_id = ANY($1::uuid[]) AND ${LIVE}
        AND ($2::text IS NULL OR ($2 = 'pending' AND l.moderation = 'pending' AND l.status <> 'archived') OR ($2 <> 'pending' AND l.status = $2))
      ORDER BY (l.status = 'archived'), l.created_at DESC LIMIT 300`, [ids, state ?? null])).rows;
    const names = new Map(t.members.map(m => [m.id, m.name]));
    const items = await Promise.all(rows.map(async x => ({
      ...(await o.card(x, c.lang, new Set())), author: { id: x.author_id, name: names.get(x.author_id) ?? '' },
      moderation: x.moderation, views: x.views, favorites: x.favorites, contacts: x.contacts, confirmed_at: x.confirmed_at, created_at: x.created_at,
      hidden_reason: x.status === 'hidden' || x.status === 'archived' ? x.hidden_reason : null,
    })));
    return ok({ agency: t.agency, items });
  });

  r.get('/v1/agency/stats', async c => {
    const who = customer(c.who);
    const t = await ownerTeam(who, c.requestId);
    const n = days(c.query, 30);
    const ids = t.members.map(m => m.id);
    const per = (await pool.query(`SELECT l.author_id, count(*) FILTER (WHERE l.status = 'active')::int AS active,
        count(*) FILTER (WHERE l.moderation = 'pending' AND l.status <> 'archived')::int AS pending,
        count(*) FILTER (WHERE l.status = 'archived' AND l.hidden_reason = 'rented')::int AS rented,
        coalesce(sum(l.views), 0)::int AS views,
        (SELECT count(*) FROM listings.contact_reveal r JOIN listings.listing x ON x.id = r.listing_id WHERE x.author_id = l.author_id AND ${LIVE_X})::int AS contacts
      FROM listings.listing l WHERE l.author_id = ANY($1::uuid[]) AND ${LIVE} GROUP BY l.author_id`, [ids])).rows;
    const by = new Map(per.map(x => [x.author_id, x]));
    return ok({
      days: n, agency: t.agency, ...(await stats(pool, ids, n)),
      members: t.members.map(m => ({ id: m.id, name: m.name, active: 0, pending: 0, rented: 0, views: 0, contacts: 0, ...(by.get(m.id) ?? {}), author_id: undefined })),
    });
  });
}
