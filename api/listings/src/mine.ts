import type { Pool, PoolClient } from 'pg';
import { Fail, type Lang } from '../../lib/errors.ts';
import { audit, customer, ok, page, paging, staff, tx, type Ctx, type Router } from '../../lib/http.ts';
import { callService } from '../../lib/internal.ts';
import { enqueue } from '../../lib/outbox.ts';
import { idParam, int, num, oneOf, only, qOne, reqStr, str, strList } from '../../lib/valid.ts';
import { phoneHash } from './ingest.ts';
import { pinFields } from './pin.ts';
import { recompute } from './market.ts';

/**
 * «Свои объявления» (TZ): a registered owner or realtor posts a flat from the mini-app.
 * - The author must have a confirmed phone (accounts /v1/me/register); the listing carries that phone.
 * - A new or edited listing is hidden until a moderator approves it.
 * - Own listings rank above collected ones while fresh: the author confirms «ещё актуально» every 3 days.
 *   Without a confirmation for STALE_DAYS the listing is hidden until the author confirms again.
 */
const S = 'listings';
export const FRESH_DAYS = 3;
const STALE_DAYS = 10;
const OWNER_LIMIT = 3;
const REALTOR_LIMIT = 50;
const UPLOAD = /^\/v1\/img\/u\/[a-f0-9]{32}$/;
const MOD = ['MODERATOR'];

type Card = (row: Record<string, any>, lang: Lang, fav: Set<number>) => Promise<Record<string, unknown>>;
type Author = { id: string; kind: string; status: string; phone: string | null; username: string | null };

const FIELDS = ['deal', 'rooms', 'area', 'floor', 'floors', 'price_usd', 'district_id', 'landmark', 'commission_pct', 'description', 'photos', 'lat', 'lng'];

function fields(b: Record<string, unknown>, partial: boolean, realtor: boolean) {
  only(b, FIELDS);
  const out: Record<string, unknown> = {};
  const has = (k: string) => !partial || k in b;
  if (has('deal')) out.deal = oneOf(b, 'deal', ['rent', 'sale'] as const, true) ?? 'rent';
  if (has('rooms')) out.rooms = int(b, 'rooms', { min: 0, max: 10 });
  if (has('area')) out.area = num(b, 'area', { min: 5, max: 2000, optional: true }) ?? null;
  if (has('floor')) out.floor = int(b, 'floor', { min: -2, max: 100, optional: true }) ?? null;
  if (has('floors')) out.floors = int(b, 'floors', { min: 1, max: 100, optional: true }) ?? null;
  if (has('price_usd')) out.price_usd = int(b, 'price_usd', { min: 1, max: 1_000_000 });
  if (has('district_id')) out.district_id = int(b, 'district_id', { min: 1, max: 1000 });
  if (has('landmark')) out.landmark = str(b, 'landmark', { max: 200, optional: true })?.trim() || null;
  if (has('commission_pct')) out.commission_pct = realtor ? int(b, 'commission_pct', { min: 0, max: 100, optional: true }) ?? 50 : null;
  if (has('description')) out.description = str(b, 'description', { max: 4000, optional: true })?.trim() ?? '';
  // Only photos uploaded through the gateway (POST /v1/me/photos): no links to outside sites.
  if (has('photos')) out.photos = strList(b, 'photos', { maxItems: 10, max: 60, optional: true, pattern: UPLOAD }) ?? [];
  // the exact point the author picked on the map (cards then show the flat there, not at the district centre)
  Object.assign(out, pinFields(b, partial));
  if (out.floor != null && out.floors != null && (out.floor as number) > (out.floors as number)) throw new Fail('VALIDATION_ERROR', { field: 'floor' });
  return out;
}

export function registerMine(r: Router, pool: Pool, o: { card: Card; accountsUrl: string; internalToken: string }) {
  const author = async (c: Ctx): Promise<Author> => {
    const id = customer(c.who);
    const a = await callService<Author>(o.accountsUrl, `/internal/v1/accounts/${id}`, { token: o.internalToken, requestId: c.requestId });
    if (a.status === 'blocked') throw new Fail('ACCOUNT_BLOCKED');
    if (!a.phone || (a.kind !== 'owner' && a.kind !== 'realtor')) throw new Fail('REGISTRATION_REQUIRED');
    return a;
  };

  const view = async (x: Record<string, any>, lang: Lang) => ({
    ...(await o.card(x, lang, new Set())),
    description: x.description, moderation: x.moderation, moderation_note: x.moderation === 'rejected' ? x.moderation_note : null,
    // why it is not in the feed: 'stale', 'rejected', a moderator's reason or a report ('scam report') while hidden;
    // 'rented' («Сдано») or 'merged into …' once archived
    hidden_reason: x.status === 'hidden' || x.status === 'archived' ? x.hidden_reason : null,
    views: x.views, favorites: x.favorites, contacts: x.contacts, confirmed_at: x.confirmed_at, created_at: x.created_at,
    needs_confirm: x.status === 'active' && (!x.confirmed_at || Date.now() - new Date(x.confirmed_at).getTime() > FRESH_DAYS * 86400_000),
  });
  /** Own listings, live first; deleted ones never. limit + 1 rows are fetched so the caller can tell whether more follow. */
  const mine = async (db: Pool | PoolClient, who: string, lang: Lang, id?: number, limit = 100, offset = 0) => {
    const rows = (await db.query(`SELECT l.*, (SELECT count(DISTINCT p.channel) FROM listings.post p WHERE p.listing_id = l.id)::int AS channels,
        (SELECT count(*) FROM listings.favorite f WHERE f.listing_id = l.id)::int AS favorites,
        (SELECT count(*) FROM listings.contact_reveal cr WHERE cr.listing_id = l.id)::int AS contacts
      FROM listings.listing l WHERE l.author_id = $1 AND l.hidden_reason IS DISTINCT FROM 'deleted' AND ($2::bigint IS NULL OR l.id = $2)
      ORDER BY (l.status = 'archived'), l.created_at DESC, l.id DESC LIMIT $3 OFFSET $4`, [who, id ?? null, limit, offset])).rows;
    return Promise.all(rows.map(x => view(x, lang)));
  };
  const one = async (db: Pool | PoolClient, who: string, lang: Lang, id: number) => {
    const [x] = await mine(db, who, lang, id);
    if (!x) throw new Fail('NOT_FOUND');
    return x;
  };

  /** ?limit= (1..100, default 100), ?cursor= or ?page=: the usual page shape (items, next_cursor, …). */
  r.get('/v1/me/listings', async c => {
    const { limit, offset } = paging(c.query, 100, 100);
    return ok(page(await mine(pool, customer(c.who), c.lang, undefined, limit + 1, offset), limit, offset));
  });
  /** One own listing in any state but deleted (the cabinet's edit and detail screens). */
  r.get('/v1/me/listings/:id', async c => ok(await one(pool, customer(c.who), c.lang, idParam(c.params.id))));

  r.post('/v1/me/listings', async c => {
    const a = await author(c);
    const b = await c.json();
    const realtor = a.kind === 'realtor';
    const f = fields(b, false, realtor);
    return tx(pool, async db => {
      const n = Number((await db.query(`SELECT count(*) FROM listings.listing WHERE author_id = $1 AND status <> 'archived'`, [a.id])).rows[0].count);
      if (n >= (realtor ? REALTOR_LIMIT : OWNER_LIMIT)) throw new Fail('REQUEST_LIMIT_REACHED', { limit: realtor ? REALTOR_LIMIT : OWNER_LIMIT, realtor });
      const id = Number((await db.query(`INSERT INTO listings.listing (status, deal, rooms, area, floor, floors, price_usd, district_id, landmark, owner_kind, commission_pct,
          description, photos, contact_phone, contact_tg, phone_hash, author_id, moderation, confirmed_at, lat, lng)
        VALUES ('hidden', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, 'pending', now(), $17, $18) RETURNING id`,
        [f.deal, f.rooms, f.area, f.floor, f.floors, f.price_usd, f.district_id, f.landmark, realtor ? 'realtor' : 'verified', f.commission_pct,
          f.description, f.photos, a.phone, a.username, phoneHash(a.phone), a.id, f.lat, f.lng])).rows[0].id);
      await recompute(db, id);
      await audit(db, S, c, 'listing.own_create', 'listing', id, { kind: a.kind });
      return ok(await one(db, a.id, c.lang, id), 201);
    });
  });

  r.patch('/v1/me/listings/:id', async c => {
    const a = await author(c);
    const id = idParam(c.params.id);
    const f = fields(await c.json(), true, a.kind === 'realtor');
    const keys = Object.keys(f);
    if (!keys.length) throw new Fail('VALIDATION_ERROR', { field: 'body', reason: 'empty' });
    return tx(pool, async db => {
      const cur = (await db.query(`SELECT status FROM listings.listing WHERE id = $1 AND author_id = $2 FOR UPDATE`, [id, a.id])).rows[0];
      if (!cur) throw new Fail('NOT_FOUND');
      if (cur.status === 'archived') throw new Fail('CONFLICT');
      // Any change goes back to moderation.
      await db.query(`UPDATE listings.listing SET ${keys.map((k, i) => `${k} = $${i + 3}`).join(', ')}, status = 'hidden', moderation = 'pending', moderation_note = NULL,
        hidden_reason = NULL, updated_at = now() WHERE id = $1 AND author_id = $2`, [id, a.id, ...keys.map(k => f[k])]);
      await recompute(db, id);
      await audit(db, S, c, 'listing.own_edit', 'listing', id, { after: f });
      return ok(await one(db, a.id, c.lang, id));
    });
  });

  /** «Ещё актуально»: keeps the listing on top; brings back one hidden for not being confirmed. */
  r.post('/v1/me/listings/:id/confirm', async c => {
    const who = customer(c.who);
    const id = idParam(c.params.id);
    const u = await pool.query(`UPDATE listings.listing SET confirmed_at = now(), last_seen_at = now(), updated_at = now(),
        status = CASE WHEN status = 'hidden' AND hidden_reason = 'stale' THEN 'active' ELSE status END,
        hidden_reason = CASE WHEN status = 'hidden' AND hidden_reason = 'stale' THEN NULL ELSE hidden_reason END
      WHERE id = $1 AND author_id = $2 AND status <> 'archived' RETURNING id`, [id, who]);
    if (!u.rowCount) throw new Fail('NOT_FOUND');
    return ok(await one(pool, who, c.lang, id));
  });

  /** «Сдано»: the flat is taken; the listing leaves the feed. */
  r.post('/v1/me/listings/:id/rented', async c => {
    const who = customer(c.who);
    const id = idParam(c.params.id);
    return tx(pool, async db => {
      const u = await db.query(`UPDATE listings.listing SET status = 'archived', hidden_reason = 'rented', updated_at = now() WHERE id = $1 AND author_id = $2 AND status <> 'archived' RETURNING id`, [id, who]);
      if (!u.rowCount) throw new Fail('NOT_FOUND');
      await audit(db, S, c, 'listing.own_rented', 'listing', id, {});
      return ok(await one(db, who, c.lang, id));
    });
  });

  /** «Обновить все»: confirms every live own listing at once (кабинет). */
  r.post('/v1/me/listings/confirm-all', async c => {
    const who = customer(c.who);
    const u = await pool.query(`UPDATE listings.listing SET confirmed_at = now(), last_seen_at = now(), updated_at = now(),
        status = CASE WHEN status = 'hidden' AND hidden_reason = 'stale' THEN 'active' ELSE status END,
        hidden_reason = CASE WHEN status = 'hidden' AND hidden_reason = 'stale' THEN NULL ELSE hidden_reason END
      WHERE author_id = $1 AND status <> 'archived' AND (status = 'active' OR hidden_reason = 'stale') RETURNING id`, [who]);
    return ok({ confirmed: u.rowCount, items: await mine(pool, who, c.lang) });
  });

  /**
   * «Удалить»: the listing leaves the feed and the author's list for good. Rows stay (favourites, contact
   * history and radar offers point at them), only marked as deleted.
   */
  r.delete('/v1/me/listings/:id', async c => {
    const who = customer(c.who);
    const id = idParam(c.params.id);
    return tx(pool, async db => {
      const u = await db.query(`UPDATE listings.listing SET status = 'archived', hidden_reason = 'deleted', moderation = CASE WHEN moderation = 'pending' THEN NULL ELSE moderation END, updated_at = now()
        WHERE id = $1 AND author_id = $2 AND hidden_reason IS DISTINCT FROM 'deleted' RETURNING id`, [id, who]);
      if (!u.rowCount) throw new Fail('NOT_FOUND');
      await audit(db, S, c, 'listing.own_delete', 'listing', id, {});
      return ok({ id, deleted: true });
    });
  });

  /** Put a rented listing up again: back through moderation. */
  r.post('/v1/me/listings/:id/restore', async c => {
    const a = await author(c);
    const id = idParam(c.params.id);
    return tx(pool, async db => {
      const n = Number((await db.query(`SELECT count(*) FROM listings.listing WHERE author_id = $1 AND status <> 'archived'`, [a.id])).rows[0].count);
      if (n >= (a.kind === 'realtor' ? REALTOR_LIMIT : OWNER_LIMIT)) throw new Fail('REQUEST_LIMIT_REACHED', { realtor: a.kind === 'realtor' });
      const u = await db.query(`UPDATE listings.listing SET status = 'hidden', moderation = 'pending', moderation_note = NULL, hidden_reason = NULL, confirmed_at = now(), updated_at = now()
        WHERE id = $1 AND author_id = $2 AND status = 'archived' AND hidden_reason IS DISTINCT FROM 'deleted' RETURNING id`, [id, a.id]);
      if (!u.rowCount) throw new Fail('NOT_FOUND');
      return ok(await one(db, a.id, c.lang, id));
    });
  });

  // ---- admin: moderation queue -------------------------------------------------------------------
  r.get('/v1/admin/moderation', async c => {
    staff(c.who, MOD);
    const state = qOne(c.query, 'state', ['pending', 'approved', 'rejected'] as const) ?? 'pending';
    const rows = (await pool.query(`SELECT l.*, d.name_ru AS district_name, 0 AS channels FROM listings.listing l LEFT JOIN listings.district d ON d.id = l.district_id
      WHERE l.moderation = $1 ORDER BY l.updated_at ${state === 'pending' ? 'ASC' : 'DESC'} LIMIT 200`, [state])).rows;
    const items = await Promise.all(rows.map(async x => ({
      ...(await o.card(x, 'ru', new Set())), status: x.status, description: x.description, author_id: x.author_id, contact_phone: x.contact_phone,
      contact_tg: x.contact_tg, moderation: x.moderation, moderation_note: x.moderation_note, created_at: x.created_at, updated_at: x.updated_at,
    })));
    const pending = Number((await pool.query(`SELECT count(*) FROM listings.listing WHERE moderation = 'pending'`)).rows[0].count);
    return ok({ items, pending });
  });

  r.post('/v1/admin/listings/:id/moderate', async c => {
    staff(c.who, MOD);
    const id = idParam(c.params.id);
    const b = await c.json();
    only(b, ['decision', 'note']);
    const decision = oneOf(b, 'decision', ['approve', 'reject'] as const)!;
    const note = decision === 'reject' ? reqStr(b, 'note', { max: 300 }) : str(b, 'note', { max: 300, optional: true }) ?? null;
    return tx(pool, async db => {
      const cur = (await db.query(`SELECT moderation, status, first_seen_at = created_at AS first FROM listings.listing WHERE id = $1 AND author_id IS NOT NULL FOR UPDATE`, [id])).rows[0];
      if (!cur) throw new Fail('NOT_FOUND');
      if (cur.status === 'archived') throw new Fail('CONFLICT');
      if (decision === 'approve') {
        await db.query(`UPDATE listings.listing SET moderation = 'approved', moderation_note = $2, status = 'active', hidden_reason = NULL,
          first_seen_at = CASE WHEN $3 THEN now() ELSE first_seen_at END, confirmed_at = now(), last_seen_at = now(), updated_at = now() WHERE id = $1`,
          [id, note, cur.first]);
        const snap = (await db.query(`SELECT l.id, l.deal, l.rooms, l.area, l.floor, l.price_usd, l.district_id, d.slug AS district, l.owner_kind, l.market_delta_pct, l.suspicious, l.photos[1] AS photo
          FROM listings.listing l LEFT JOIN listings.district d ON d.id = l.district_id WHERE l.id = $1`, [id])).rows[0];
        // Radar matches own listings too (once, on the first approval): requests that fit get notified.
        if (cur.first) await enqueue(db, S, 'listing.created', { ...snap, id, area: snap.area === null ? null : Number(snap.area) });
      } else {
        await db.query(`UPDATE listings.listing SET moderation = 'rejected', moderation_note = $2, status = 'hidden', hidden_reason = 'rejected', updated_at = now() WHERE id = $1`, [id, note]);
      }
      await audit(db, S, c, 'listing.moderate', 'listing', id, { decision, note });
      return ok({ id, moderation: decision === 'approve' ? 'approved' : 'rejected' });
    });
  });

  // ---- internal --------------------------------------------------------------------------------
  /** How many different flats a phone number advertised in the last 30 days (TZ: 3+ means realtor). */
  r.post('/internal/v1/phone-stats', async c => {
    const b = await c.json();
    const hash = phoneHash(reqStr(b, 'phone', { max: 20 }));
    if (!hash) return ok({ listings: 0 });
    const n = Number((await pool.query(`SELECT count(*) FROM listings.listing WHERE phone_hash = $1 AND last_seen_at > now() - interval '30 days'`, [hash])).rows[0].count);
    return ok({ listings: n });
  });
}

/** Hides own listings nobody confirmed for STALE_DAYS; the author's «Ещё актуально» brings them back. */
export function startStaleWorker(pool: Pool): () => void {
  const run = () => pool.query(`UPDATE listings.listing SET status = 'hidden', hidden_reason = 'stale', updated_at = now()
    WHERE author_id IS NOT NULL AND status = 'active' AND confirmed_at < now() - make_interval(days => $1)`, [STALE_DAYS]).catch(() => {});
  const t = setInterval(run, 3600_000);
  run();
  return () => clearInterval(t);
}
