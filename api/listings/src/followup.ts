import type { Pool } from 'pg';
import type { Lang } from '../../lib/errors.ts';
import { ok, staff, type Router } from '../../lib/http.ts';
import { int, oneOf, uuidParam } from '../../lib/valid.ts';

/**
 * Kiki's after-call question. The day after a client opens a flat's contact, the bot asks once «How did the call
 * go?». The answers go where they are useful:
 *  - «a realtor, asked for a fee» on a flat marked as the owner's  -> a «realtor» report for moderators;
 *  - «already let»                                                  -> a «rented» report, so the flat is checked;
 *  - everything is kept for the admin statistics (who answers what, by how the flat was marked).
 * The bot (telegram-bot) polls `due` and sends; this service only picks and records.
 */
export const ANSWERS = ['owner', 'fee', 'taken', 'no_answer', 'not_yet'] as const;
type Card = (row: Record<string, any>, lang: Lang, fav: Set<number>) => Promise<Record<string, unknown>>;

export function registerFollowups(r: Router, pool: Pool, o: { card: Card; cardCols: string }) {
  // Contacts opened 20 to 48 hours ago and not asked about yet: at most one question per person per call
  // (their latest contact), marked as sent in the same statement so two pollers never ask twice.
  r.post('/internal/v1/followups/due', async c => {
    const b = await c.json();
    const limit = int(b, 'limit', { min: 1, max: 100, optional: true }) ?? 30;
    const rows = (await pool.query(`WITH pick AS (
        SELECT DISTINCT ON (cr.account_id) cr.account_id, cr.listing_id, cr.created_at FROM listings.contact_reveal cr
        WHERE cr.followup_sent_at IS NULL AND cr.created_at BETWEEN now() - interval '48 hours' AND now() - interval '20 hours'
          AND NOT EXISTS (SELECT 1 FROM listings.contact_reveal x WHERE x.account_id = cr.account_id AND x.followup_sent_at > now() - interval '20 hours')
        ORDER BY cr.account_id, cr.created_at DESC LIMIT $1)
      UPDATE listings.contact_reveal cr SET followup_sent_at = now() FROM pick
      WHERE cr.account_id = pick.account_id AND cr.listing_id = pick.listing_id RETURNING cr.account_id, cr.listing_id, cr.created_at`, [limit])).rows;
    if (!rows.length) return ok({ items: [] });
    // the other contacts of the same people in that window are not asked about separately
    await pool.query(`UPDATE listings.contact_reveal SET followup_sent_at = now() WHERE followup_sent_at IS NULL AND account_id = ANY($1::uuid[])
      AND created_at < now() - interval '20 hours'`, [rows.map(x => x.account_id)]);
    const ids = rows.map(x => Number(x.listing_id));
    const listings = new Map((await pool.query(`SELECT ${o.cardCols} FROM listings.listing l WHERE l.id = ANY($1::bigint[])`, [ids])).rows.map(x => [Number(x.id), x]));
    const items = [];
    for (const x of rows) {
      const l = listings.get(Number(x.listing_id));
      if (!l) continue;
      items.push({ account_id: x.account_id, listing_id: Number(x.listing_id), opened_at: x.created_at, card: await o.card(l, c.lang, new Set()) });
    }
    return ok({ items });
  });

  r.post('/internal/v1/followups/answer', async c => {
    const b = await c.json();
    const who = uuidParam(String(b.account_id ?? ''), 'account_id');
    const listingId = int(b, 'listing_id', { min: 1 })!;
    const answer = oneOf(b, 'answer', ANSWERS)!;
    const row = (await pool.query(`UPDATE listings.contact_reveal SET followup_answer = $3, followup_answered_at = now()
      WHERE account_id = $1 AND listing_id = $2 RETURNING listing_id`, [who, listingId, answer])).rows[0];
    if (!row) return ok({ status: 'unknown' });
    const l = (await pool.query(`SELECT owner_kind, status FROM listings.listing WHERE id = $1`, [listingId])).rows[0];
    let report: string | null = null;
    if (answer === 'fee' && l && l.owner_kind !== 'realtor') report = 'realtor';
    if (answer === 'taken' && l?.status === 'active') report = 'rented';
    if (report) {
      await pool.query(`INSERT INTO listings.report (listing_id, account_id, kind, comment) VALUES ($1, $2, $3, $4)
        ON CONFLICT (listing_id, account_id, kind) DO NOTHING`,
        [listingId, who, report, report === 'realtor' ? 'Kiki: после звонка клиент сказал, что просили комиссию' : 'Kiki: после звонка клиент сказал, что квартира уже сдана']);
    }
    return ok({ status: 'saved', report });
  });

  // Admin: what clients answer after calling, split by how the flat was marked.
  r.get('/v1/admin/stats/followups', async c => {
    staff(c.who);
    const rows = (await pool.query(`SELECT cr.followup_answer AS answer, l.owner_kind, count(*)::int AS n
      FROM listings.contact_reveal cr JOIN listings.listing l ON l.id = cr.listing_id
      WHERE cr.followup_answered_at > now() - interval '30 days' GROUP BY 1, 2 ORDER BY 1, 2`)).rows;
    const t = (await pool.query(`SELECT count(*) FILTER (WHERE followup_sent_at > now() - interval '30 days' AND followup_sent_at > created_at)::int AS asked,
        count(*) FILTER (WHERE followup_answered_at > now() - interval '30 days')::int AS answered FROM listings.contact_reveal`)).rows[0];
    return ok({ asked: t.asked, answered: t.answered, items: rows });
  });
}
