import type { Pool, PoolClient } from 'pg';
import { audit, ok, staff, tx, type Router } from '../../lib/http.ts';
import { Fail } from '../../lib/errors.ts';
import { enqueue } from '../../lib/outbox.ts';
import { idParam, oneOf, only, str } from '../../lib/valid.ts';

/**
 * Price check for collected listings (Telegram channels, sites).
 *
 * A flat far below the usual price is either a scam, a typo, or a room share priced per person
 * ("1 ta qiz olinadi", "ищем соседку"). Room shares are legitimate: they are marked `shared`
 * (shown as «Подселение, цена за место»), kept out of the market price and published. Every other
 * suspiciously cheap listing is held back: hidden from clients, with price_check = 'pending', until a
 * moderator publishes or rejects it (admin «Объявления» → «Не опубликованы для клиентов»).
 */

const L = `a-zа-яёўқғҳ'ʻ’\``; // letters that may follow a stem (Latin and Cyrillic Uzbek, Russian)
const SHARED: RegExp[] = [
  // "1 ta qiz olinadi", "bitta o'g'il bola kerak", "1 нафар қиз олинади", "qiz bola uchun"
  new RegExp(`(qiz|қиз|киз|yigit|йигит|o['ʻ’\`]?g['ʻ’\`]?il|ўғил|угил)[${L}]*\\s*(bola[${L}]*\\s*|бола[${L}]*\\s*)?(olinadi|олинади|kerak|керак|uchun|учун|qabul|қабул)`, 'i'),
  // "QIZLARGA IJARA", "yigitlarga"
  /(qizlar|қизлар|кизлар|yigitlar|йигитлар|o['ʻ’`]?g['ʻ’`]?il\s*bolalar)(ga|га)/i,
  /sherik|шерик|kvartirant|квартирант|joy\s+bor|жой\s+бор|bo['ʻ’`]?sh\s+joy|бўш\s+жой|kishi\s+boshiga|киши\s+бошига/i,
  /подсел|койко|соседк|ищу\s+соседа|ищем\s+соседа|место\s+для\s+(девушк|парн|студент)|(нужна|нужен|нужны)\s+(одна\s+|один\s+)?(девушк|парн)|за\s+(одно\s+)?место|с\s+человека|с\s+одного\s+человека/i,
];
export const isShared = (text: string | null | undefined): boolean => Boolean(text) && SHARED.some(r => r.test(text!));

/** Marks room shares and holds back suspiciously cheap collected listings. Returns how many were held. */
export async function applyPriceCheck(db: Pool | PoolClient, ids?: number[]): Promise<number> {
  const scope = ids ? 'AND l.id = ANY($1::bigint[])' : '';
  const args = ids ? [ids] : [];
  // room shares: looked for in the listing text and every post of it
  const rows = (await db.query(`SELECT l.id, coalesce(l.description, '') || ' ' || coalesce(l.landmark, '') || ' ' ||
      coalesce((SELECT string_agg(p.text, ' ') FROM listings.post p WHERE p.listing_id = l.id), '') AS text
    FROM listings.listing l WHERE l.author_id IS NULL AND NOT l.shared AND l.shared_checked_at IS NULL AND l.status <> 'archived' ${scope}`, args)).rows;
  const shared = rows.filter(r => isShared(r.text)).map(r => Number(r.id));
  if (rows.length) await db.query(`UPDATE listings.listing SET shared_checked_at = now(), shared = (id = ANY($2::bigint[])), suspicious = CASE WHEN id = ANY($2::bigint[]) THEN false ELSE suspicious END
    WHERE id = ANY($1::bigint[])`, [rows.map(r => Number(r.id)), shared]);
  const held = await db.query(`UPDATE listings.listing l SET price_check = 'pending', status = 'hidden', hidden_reason = 'price_check', updated_at = now()
    WHERE l.author_id IS NULL AND l.suspicious AND NOT l.shared AND l.price_check IS NULL AND l.status = 'active' ${scope}`, args);
  return held.rowCount ?? 0;
}

export function registerPriceCheck(r: Router, pool: Pool) {
  // Публиковать или нет: a moderator's call on a held listing. Publishing also lets Radar match it.
  r.post('/v1/admin/listings/:id/price-check', async c => {
    staff(c.who, ['MODERATOR']);
    const id = idParam(c.params.id);
    const b = await c.json();
    only(b, ['decision', 'note']);
    const decision = oneOf(b, 'decision', ['publish', 'reject'] as const)!;
    const note = str(b, 'note', { max: 300, optional: true }) ?? null;
    return tx(pool, async db => {
      const cur = (await db.query(`SELECT price_check FROM listings.listing WHERE id = $1 AND author_id IS NULL FOR UPDATE`, [id])).rows[0];
      if (!cur) throw new Fail('NOT_FOUND');
      if (decision === 'publish') {
        await db.query(`UPDATE listings.listing SET price_check = 'approved', suspicious = false, status = 'active', hidden_reason = NULL, updated_at = now() WHERE id = $1`, [id]);
        const snap = (await db.query(`SELECT l.id, l.deal, l.rooms, l.area, l.floor, l.price_usd, l.district_id, d.slug AS district, l.owner_kind, l.market_delta_pct, l.photos[1] AS photo
          FROM listings.listing l LEFT JOIN listings.district d ON d.id = l.district_id WHERE l.id = $1`, [id])).rows[0];
        if (cur.price_check !== 'approved') await enqueue(db, 'listings', 'listing.created', { ...snap, id, area: snap.area === null ? null : Number(snap.area) });
      } else {
        await db.query(`UPDATE listings.listing SET price_check = 'rejected', status = 'hidden', hidden_reason = 'price_rejected', updated_at = now() WHERE id = $1`, [id]);
      }
      await audit(db, 'listings', c, 'listing.price_check', 'listing', id, { decision, note });
      return ok({ id, price_check: decision === 'publish' ? 'approved' : 'rejected' });
    });
  });
}
