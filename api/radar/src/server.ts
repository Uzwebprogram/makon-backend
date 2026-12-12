import pg from 'pg';
import { integer, required, url } from '../../lib/env.ts';
import { Fail } from '../../lib/errors.ts';
import { audit, auditList, csv, days, customer, ok, onShutdown, page, paging, Router, serve, staff, tx, type Ctx } from '../../lib/http.ts';
import { uuidv7 } from '../../lib/ids.ts';
import { callService } from '../../lib/internal.ts';
import { log } from '../../lib/log.ts';
import { enqueue, firstTime, startDispatcher } from '../../lib/outbox.ts';
import { bool, date, int, intList, oneOf, only, qOne, str, uuidParam } from '../../lib/valid.ts';
import { AUTO, parseQuiet, startDigest } from './digest.ts';
import { backfillRequest, matchListing, type ListingSnapshot } from './matching.ts';
import { offerInput, planBatch } from './offers.ts';

/**
 * Radar: saved searches, matches pushed to Telegram, and counter-offers from owners and realtors
 * with daily quotas per request. Consumes listing.created from Listings; sends through the bot.
 */
const S = 'radar';
const pool = new pg.Pool({ connectionTimeoutMillis: 4000, max: 10 });
const internalToken = required('INTERNAL_TOKEN');
const accountsUrl = url('ACCOUNTS_URL', '');
const listingsUrl = url('LISTINGS_URL', '');
const botUrl = url('TELEGRAM_BOT_URL', '');
const MAX_ACTIVE = integer('RADAR_MAX_ACTIVE_REQUESTS', 3, 1, 20);
export const QUOTA = {
  owner: integer('QUOTA_OWNER_PER_DAY', 5, 0, 100),
  realtor_paid: integer('QUOTA_REALTOR_PAID_PER_DAY', 10, 0, 100),
  realtor_free: integer('QUOTA_REALTOR_FREE_PER_DAY', 5, 0, 100),
} as const;
type FromKind = keyof typeof QUOTA;
const HOUSEHOLD = ['family', 'single', 'couple', 'students'] as const;

const view = (r: Record<string, any>) => ({
  id: r.id, deal: r.deal, district_ids: r.district_ids, rooms: r.rooms, price_min: r.price_min, price_max: r.price_max,
  move_in: r.move_in ? new Date(r.move_in).toISOString().slice(0, 10) : null, household: r.household,
  show_realtors: !r.owners_only, raw_text: r.raw_text, status: r.status, created_at: r.created_at,
  matches_total: r.matches_total ?? undefined, matches_today: r.matches_today ?? undefined, offers_pending: r.offers_pending ?? undefined,
});
const REQ_COLS = `r.*,
  (SELECT count(*) FROM radar.match m WHERE m.request_id = r.id)::int AS matches_total,
  (SELECT count(*) FROM radar.match m WHERE m.request_id = r.id AND m.created_at::date = current_date)::int AS matches_today,
  (SELECT count(*) FROM radar.offer o WHERE o.request_id = r.id AND o.status IN ('new', 'seen'))::int AS offers_pending`;

async function quotaUsage(requestId: string) {
  const rows = (await pool.query(`SELECT from_kind, count(*)::int AS n FROM radar.offer WHERE request_id = $1 AND created_at::date = current_date GROUP BY 1`, [requestId])).rows;
  const used = Object.fromEntries(rows.map(x => [x.from_kind, x.n]));
  return (Object.keys(QUOTA) as FromKind[]).reduce((a, k) => ({ ...a, [k]: { used: used[k] ?? 0, limit: QUOTA[k] } }), {} as Record<FromKind, { used: number; limit: number }>);
}

function requestInput(b: Record<string, unknown>, partial: boolean) {
  only(b, ['district_ids', 'rooms', 'price_min', 'price_max', 'move_in', 'household', 'show_realtors', 'raw_text', 'status']);
  const x = {
    district_ids: intList(b, 'district_ids', { min: 1, max: 1000, maxItems: 12, optional: true }),
    rooms: intList(b, 'rooms', { min: 0, max: 10, maxItems: 6, optional: true }),
    price_min: int(b, 'price_min', { min: 0, max: 1_000_000, optional: true }),
    price_max: int(b, 'price_max', { min: 1, max: 1_000_000, optional: true }),
    move_in: date(b, 'move_in', true),
    household: oneOf(b, 'household', HOUSEHOLD, true),
    show_realtors: bool(b, 'show_realtors', true),
    raw_text: str(b, 'raw_text', { max: 300, optional: true }),
    status: oneOf(b, 'status', ['active', 'paused'] as const, true),
  };
  if (!partial && !x.district_ids?.length && !x.rooms?.length && !x.price_max) throw new Fail('VALIDATION_ERROR', { field: 'body', reason: 'empty_request' });
  if (x.price_min !== undefined && x.price_max !== undefined && x.price_min > x.price_max) throw new Fail('VALIDATION_ERROR', { field: 'price_min' });
  return x;
}

async function ownRequest(accountId: string, id: string) {
  const r = (await pool.query(`SELECT ${REQ_COLS} FROM radar.request r WHERE r.id = $1 AND r.account_id = $2`, [id, accountId])).rows[0];
  if (!r) throw new Fail('NOT_FOUND');
  return r;
}

async function lookupAccounts(ids: string[]): Promise<Map<string, Record<string, any>>> {
  if (!ids.length) return new Map();
  try {
    const res = await callService<{ items: Record<string, any>[] }>(accountsUrl, '/internal/v1/accounts/lookup', { token: internalToken, body: { ids: [...new Set(ids)] } });
    return new Map(res.items.map(a => [a.id, a]));
  } catch { return new Map(); }
}

/** Contacts of listings (owner's or our realtor's) by listing id; `reveal` records the opening. Empty if listings is down. */
async function listingContactMap(accountId: string, ids: number[], reveal: boolean): Promise<Map<number, Record<string, any>>> {
  if (!ids.length) return new Map();
  try {
    const res = await callService<{ items: Record<string, any>[] }>(listingsUrl, '/internal/v1/listings/contacts', { token: internalToken, body: { account_id: accountId, ids, reveal } });
    return new Map(res.items.map(x => [Number(x.listing_id), x]));
  } catch { return new Map(); }
}

const r = new Router();

// ---- client: requests -----------------------------------------------------------------------
r.get('/v1/me/radar/summary', async c => {
  const who = customer(c.who);
  const reqs = (await pool.query(`SELECT ${REQ_COLS} FROM radar.request r WHERE r.account_id = $1 AND r.status <> 'closed' ORDER BY (r.status = 'active') DESC, r.created_at DESC`, [who])).rows;
  const pending = Number((await pool.query(`SELECT count(*) FROM radar.offer o JOIN radar.request r ON r.id = o.request_id WHERE r.account_id = $1 AND o.status IN ('new', 'seen')`, [who])).rows[0].count);
  return ok({
    request: reqs[0] ? view(reqs[0]) : null,
    requests_active: reqs.filter(x => x.status === 'active').length,
    new_matches_today: reqs.reduce((s, x) => s + x.matches_today, 0),
    pending_offers: pending,
  });
});
r.get('/v1/me/requests', async c => {
  const who = customer(c.who);
  const rows = (await pool.query(`SELECT ${REQ_COLS} FROM radar.request r WHERE r.account_id = $1 AND r.status <> 'closed' ORDER BY r.created_at DESC`, [who])).rows;
  return ok({ items: rows.map(view), max_active: MAX_ACTIVE });
});
r.post('/v1/me/requests', async c => ok(await createRequest(customer(c.who), requestInput(await c.json(), false)), 201));
// The bot (Kiki) turns a Radar on for a person from three taps or a line of text: same rules and limit as the app.
r.post('/internal/v1/requests', async c => {
  const b = await c.json();
  const who = uuidParam(String(b.account_id ?? ''), 'account_id');
  const { account_id: _, ...rest } = b;
  return ok(await createRequest(who, requestInput(rest, false)), 201);
});

async function createRequest(who: string, x: ReturnType<typeof requestInput>) {
  const id = uuidv7();
  return tx(pool, async db => {
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['radar:' + who]);
    const n = Number((await db.query(`SELECT count(*) FROM radar.request WHERE account_id = $1 AND status = 'active'`, [who])).rows[0].count);
    if (n >= MAX_ACTIVE) throw new Fail('REQUEST_LIMIT_REACHED', { max: MAX_ACTIVE });
    await db.query(`INSERT INTO radar.request (id, account_id, district_ids, rooms, price_min, price_max, move_in, household, owners_only, raw_text)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [id, who, x.district_ids ?? [], x.rooms ?? [], x.price_min ?? null, x.price_max ?? null, x.move_in ?? null, x.household ?? null, x.show_realtors === false, x.raw_text ?? null]);
    const row = (await db.query(`SELECT ${REQ_COLS} FROM radar.request r WHERE r.id = $1`, [id])).rows[0];
    return view(row);
  }).finally(() => backfill(id));
}

/** Flats already in the feed for a new, edited or re-enabled Radar; runs after the reply, failures only logged. */
function backfill(requestId: string) {
  setTimeout(() => {
    backfillRequest(pool, listingsUrl, internalToken, requestId)
      .then(n => log('info', 'radar backfill', { request_id: requestId, matches: n }))
      .catch(err => log('warn', 'radar backfill failed', { request_id: requestId, error: String(err) }));
  }, 200);
}
r.patch('/v1/me/requests/:id', async c => {
  const who = customer(c.who);
  const id = uuidParam(c.params.id);
  const cur = await ownRequest(who, id);
  if (cur.status === 'closed') throw new Fail('CONFLICT');
  const body = await c.json();
  const x = requestInput(body, true);
  /** A key sent as null clears that field (the manual form can remove a budget, move-in date or household). */
  const has = (k: string) => Object.prototype.hasOwnProperty.call(body, k);
  if (x.status === 'active' && cur.status !== 'active') {
    const n = Number((await pool.query(`SELECT count(*) FROM radar.request WHERE account_id = $1 AND status = 'active'`, [who])).rows[0].count);
    if (n >= MAX_ACTIVE) throw new Fail('REQUEST_LIMIT_REACHED', { max: MAX_ACTIVE });
  }
  await pool.query(`UPDATE radar.request SET district_ids = coalesce($2, district_ids), rooms = coalesce($3, rooms), price_min = CASE WHEN $11 THEN $4 ELSE price_min END,
      price_max = CASE WHEN $12 THEN $5 ELSE price_max END, move_in = CASE WHEN $13 THEN $6::date ELSE move_in END, household = CASE WHEN $14 THEN $7 ELSE household END,
      owners_only = coalesce($8, owners_only), raw_text = coalesce($9, raw_text), status = coalesce($10, status), updated_at = now() WHERE id = $1`,
    [id, x.district_ids ?? null, x.rooms ?? null, x.price_min ?? null, x.price_max ?? null, x.move_in ?? null, x.household ?? null,
      x.show_realtors === undefined ? null : !x.show_realtors, x.raw_text ?? null, x.status ?? null, has('price_min'), has('price_max'), has('move_in'), has('household')]);
  backfill(id);
  return ok(view(await ownRequest(who, id)));
});
r.post('/v1/me/requests/:id/close', async c => {
  const who = customer(c.who);
  const id = uuidParam(c.params.id);
  const b = await c.json();
  only(b, ['reason']);
  const reason = oneOf(b, 'reason', ['found_here', 'found_elsewhere', 'not_needed', 'other'] as const)!;
  const u = await pool.query(`UPDATE radar.request SET status = 'closed', close_reason = $3, updated_at = now() WHERE id = $1 AND account_id = $2 AND status <> 'closed'`, [id, who, reason]);
  if (!u.rowCount) throw new Fail('NOT_FOUND');
  return ok({ id, status: 'closed' });
});
r.get('/v1/me/requests/:id/matches', async c => {
  const who = customer(c.who);
  const id = uuidParam(c.params.id);
  await ownRequest(who, id);
  const { limit, offset } = paging(c.query);
  const rows = (await pool.query(`SELECT listing_id, snapshot, created_at, seen_at FROM radar.match WHERE request_id = $1 ORDER BY created_at DESC LIMIT $2 OFFSET $3`, [id, limit + 1, offset])).rows;
  await pool.query(`UPDATE radar.match SET seen_at = now() WHERE request_id = $1 AND seen_at IS NULL`, [id]);
  return ok(page(rows.map(m => ({ ...m, listing_id: Number(m.listing_id) })), limit, offset));
});

// ---- client: offers received ----------------------------------------------------------------
r.get('/v1/me/offers', async c => {
  const who = customer(c.who);
  const tab = qOne(c.query, 'tab', ['new', 'done'] as const) ?? 'new';
  const rows = (await pool.query(`SELECT o.* FROM radar.offer o JOIN radar.request r ON r.id = o.request_id
    WHERE r.account_id = $1 AND (CASE WHEN $2 = 'new' THEN o.status IN ('new', 'seen') ELSE o.status IN ('open', 'declined') END)
    ORDER BY o.created_at DESC LIMIT 100`, [who, tab])).rows;
  const people = await lookupAccounts(rows.map(o => o.from_account_id).filter(Boolean));
  // Kalito's own offers (collected listings): the contact is the listing's (owner, or our realtor)
  const autoOpen = rows.filter(o => o.from_kind === 'makon' && o.status === 'open' && o.listing_id !== null).map(o => Number(o.listing_id));
  const listingContacts = await listingContactMap(who, autoOpen, false);
  const active = (await pool.query(`SELECT id FROM radar.request WHERE account_id = $1 AND status = 'active' ORDER BY created_at DESC LIMIT 1`, [who])).rows[0];
  const pendingN = Number((await pool.query(`SELECT count(*) FROM radar.offer o JOIN radar.request r ON r.id = o.request_id WHERE r.account_id = $1 AND o.status IN ('new','seen')`, [who])).rows[0].count);
  return ok({
    items: rows.map(o => {
      if (o.from_kind === 'makon') {
        const lc = listingContacts.get(Number(o.listing_id));
        return {
          id: o.id, request_id: o.request_id, from_kind: o.from_kind, status: o.status, message: o.message, created_at: o.created_at,
          listing_id: o.listing_id === null ? null : Number(o.listing_id), listing: o.listing_snapshot, score: o.score,
          from: { name: 'Kalito', agency: null, rating: null, verified: true },
          contact: o.status === 'open' && lc ? { telegram: lc.telegram ? '@' + String(lc.telegram).replace(/^@/, '') : null, phone: lc.phone ?? null, name: lc.name ?? null } : null,
        };
      }
      const p = people.get(o.from_account_id) ?? {};
      return {
        id: o.id, request_id: o.request_id, from_kind: o.from_kind, status: o.status, message: o.message, created_at: o.created_at,
        listing_id: o.listing_id === null ? null : Number(o.listing_id), listing: o.listing_snapshot,
        from: { name: [p.first_name, p.last_name].filter(Boolean).join(' ') || null, agency: p.agency ?? null, rating: p.rating === null || p.rating === undefined ? null : Number(p.rating), verified: p.verification === 'verified' },
        // Contacts are visible to both sides only after the client said "Интересно".
        contact: o.status === 'open' ? { telegram: p.username ? '@' + p.username : null, phone: p.phone ?? null } : null,
      };
    }),
    pending: pendingN,
    quota: active ? await quotaUsage(active.id) : null,
  });
});
const offerOwnedBy = async (who: string, id: string) => {
  const o = (await pool.query(`SELECT o.*, r.account_id FROM radar.offer o JOIN radar.request r ON r.id = o.request_id WHERE o.id = $1`, [id])).rows[0];
  if (!o || o.account_id !== who) throw new Fail('NOT_FOUND');
  return o;
};
r.post('/v1/me/offers/:id/view', async c => {
  const who = customer(c.who);
  const id = uuidParam(c.params.id);
  await offerOwnedBy(who, id);
  await pool.query(`UPDATE radar.offer SET status = 'seen', updated_at = now() WHERE id = $1 AND status = 'new'`, [id]);
  return ok({ id });
});
r.post('/v1/me/offers/:id/respond', async c => {
  const who = customer(c.who);
  const id = uuidParam(c.params.id);
  const b = await c.json();
  only(b, ['decision']);
  const decision = oneOf(b, 'decision', ['interested', 'decline'] as const)!;
  return tx(pool, async db => {
    const o = (await db.query(`SELECT o.id, o.status, o.from_account_id, o.from_kind, o.listing_id, o.listing_snapshot, r.account_id FROM radar.offer o JOIN radar.request r ON r.id = o.request_id WHERE o.id = $1 FOR UPDATE OF o`, [id])).rows[0];
    if (!o || o.account_id !== who) throw new Fail('NOT_FOUND');
    const status = decision === 'interested' ? 'open' : 'declined';
    // a double tap sends the same answer twice: the second one just confirms it instead of a «conflict» error
    if (o.status === status) return ok({ id, status });
    if (!['new', 'seen'].includes(o.status)) throw new Fail('CONFLICT');
    await db.query(`UPDATE radar.offer SET status = $2, updated_at = now() WHERE id = $1`, [id, status]);
    // Kalito's own offer: «Интересно» opens the listing's contact (recorded like a contact opening in the app)
    if (status === 'open' && o.from_kind === 'makon') {
      await listingContactMap(who, o.listing_id === null ? [] : [Number(o.listing_id)], true);
      return ok({ id, status });
    }
    if (status === 'open' && o.from_account_id) await enqueue(db, S, 'notify.offer_accepted', { account_id: o.from_account_id, offer_id: id, listing: o.listing_snapshot });
    return ok({ id, status });
  });
});

// ---- owners and realtors: answer requests ---------------------------------------------------
r.get('/v1/requests/feed', async c => {
  const who = customer(c.who);
  const isRealtor = c.who.accountKind === 'realtor';
  const { limit, offset } = paging(c.query);
  const rows = (await pool.query(`SELECT r.id, r.deal, r.district_ids, r.rooms, r.price_min, r.price_max, r.move_in, r.household, r.owners_only, r.created_at,
      (SELECT count(*) FROM radar.offer o WHERE o.request_id = r.id)::int AS offers,
      (SELECT array_agg(o.listing_id) FILTER (WHERE o.listing_id IS NOT NULL) FROM radar.offer o WHERE o.request_id = r.id AND o.from_account_id = $1) AS my_listing_ids,
      EXISTS (SELECT 1 FROM radar.offer o WHERE o.request_id = r.id AND o.from_account_id = $1) AS offered
    FROM radar.request r WHERE r.status = 'active' AND r.account_id <> $1 AND ($2 = false OR r.owners_only = false)
    ORDER BY r.created_at DESC LIMIT $3 OFFSET $4`, [who, isRealtor, limit + 1, offset])).rows;
  // Only the request parameters are shown; the client's name and number stay hidden.
  return ok(page(rows.map(x => ({ ...x, my_listing_ids: (x.my_listing_ids ?? []).map(Number), move_in: x.move_in ? new Date(x.move_in).toISOString().slice(0, 10) : null })), limit, offset));
});
r.post('/v1/requests/:id/offers', async c => {
  const who = customer(c.who);
  const id = uuidParam(c.params.id);
  // one flat (listing_id), several (listing_ids, up to OFFER_BATCH_MAX) or a message alone
  const { listingIds, message } = offerInput(await c.json());
  let kind: FromKind = 'owner';
  let limit: number = QUOTA.owner;
  if (c.who.accountKind === 'realtor') {
    const me = (await lookupAccounts([who])).get(who);
    kind = me?.plan && me.plan !== 'free' ? 'realtor_paid' : 'realtor_free';
    // the tariff's own limit (Деньги → Тарифы) wins over the env default
    limit = typeof me?.offers_per_day === 'number' ? me.offers_per_day : QUOTA[kind];
  }
  const snapshots = new Map<number, Record<string, unknown>>();
  if (listingIds.length) {
    // only one's own listings can be offered: listings returns them only when the sender is their author
    const res = await callService<{ items: Record<string, unknown>[] }>(listingsUrl, '/internal/v1/listings/lookup', { token: internalToken, requestId: c.requestId, body: { ids: listingIds, author_id: who } });
    for (const x of res.items) snapshots.set(Number(x.id), x);
    if (listingIds.some(l => !snapshots.has(l))) throw new Fail('FORBIDDEN', { field: 'listing_id', reason: 'not_own_listing' });
  }
  return tx(pool, async db => {
    const req = (await db.query(`SELECT id, account_id, owners_only, status FROM radar.request WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!req || req.status !== 'active' || req.account_id === who) throw new Fail('NOT_FOUND');
    if (kind !== 'owner' && req.owners_only) throw new Fail('FORBIDDEN', { reason: 'owners_only' });
    const used = Number((await db.query(`SELECT count(*) FROM radar.offer WHERE request_id = $1 AND from_kind = $2 AND created_at::date = current_date`, [id, kind])).rows[0].count);
    const already = listingIds.length ? (await db.query(`SELECT listing_id FROM radar.offer WHERE request_id = $1 AND from_account_id = $2 AND listing_id = ANY($3::bigint[])`,
      [id, who, listingIds])).rows.map(x => Number(x.listing_id)) : [];
    const { send, skipped } = planBatch(listingIds, already, used, limit, kind);
    // each flat is its own offer (the client answers each one, like Kalito's own picks); a bare message is one offer
    const ids: string[] = [];
    for (const listingId of send.length ? send : [null]) {
      const offerId = uuidv7();
      await db.query(`INSERT INTO radar.offer (id, request_id, from_account_id, from_kind, listing_id, listing_snapshot, message) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [offerId, id, who, kind, listingId, listingId === null ? null : snapshots.get(listingId), message ?? null]);
      ids.push(offerId);
    }
    const cards = send.map(l => snapshots.get(l)!);
    // one Telegram post for the whole batch: the flats in the same format as Kalito's own picks, marked as the sender's
    await enqueue(db, S, 'notify.offer', { account_id: req.account_id, offer_id: ids[0], offer_ids: ids, request_id: id, from_kind: kind, listing: cards[0] ?? null, listings: cards, message: message ?? null });
    return ok({ id: ids[0], ids, status: 'new', from_kind: kind, count: ids.length, skipped }, 201);
  });
});
r.get('/v1/me/sent-offers', async c => {
  const who = customer(c.who);
  const status = qOne(c.query, 'status', ['new', 'seen', 'open', 'declined'] as const);
  const rows = (await pool.query(`SELECT o.id, o.request_id, o.from_kind, o.listing_id, o.listing_snapshot, o.message, o.status, o.created_at, o.updated_at,
      r.account_id AS client_id, r.deal, r.district_ids, r.rooms, r.price_min, r.price_max, r.move_in, r.household, r.status AS request_status
    FROM radar.offer o JOIN radar.request r ON r.id = o.request_id
    WHERE o.from_account_id = $1 AND ($2::text IS NULL OR o.status = $2) ORDER BY o.created_at DESC LIMIT 200`, [who, status ?? null])).rows;
  // The client's contact is shown only after they answered «Интересно» (TZ: contacts open on both sides).
  // one batch lookup for every client with an open offer (shown without contact if accounts does not answer)
  const people = await lookupAccounts(rows.filter(x => x.status === 'open').map(x => x.client_id as string));
  const contacts = new Map([...people].map(([id, a]) => [id, { telegram: a.username ? '@' + a.username : null, phone: a.contact_phone ?? null, name: a.first_name || null }]));
  const counts = Object.fromEntries((await pool.query(`SELECT status, count(*)::int AS n FROM radar.offer WHERE from_account_id = $1 GROUP BY 1`, [who])).rows.map(x => [x.status, x.n]));
  return ok({
    counts,
    items: rows.map(x => ({
      id: x.id, request_id: x.request_id, from_kind: x.from_kind, status: x.status, message: x.message, created_at: x.created_at, updated_at: x.updated_at,
      listing_id: x.listing_id === null ? null : Number(x.listing_id), listing: x.listing_snapshot,
      request: { deal: x.deal, district_ids: x.district_ids, rooms: x.rooms, price_min: x.price_min, price_max: x.price_max, status: x.request_status,
        move_in: x.move_in ? new Date(x.move_in).toISOString().slice(0, 10) : null, household: x.household },
      contact: x.status === 'open' ? contacts.get(x.client_id) ?? null : null,
    })),
  });
});

// ---- admin ----------------------------------------------------------------------------------
const ADMIN_ROLES = ['MODERATOR', 'SUPPORT', 'MARKETER'];
r.get('/v1/admin/requests', async c => {
  staff(c.who, ADMIN_ROLES);
  const { limit, offset } = paging(c.query, 25);
  const status = qOne(c.query, 'status', ['active', 'paused', 'closed'] as const);
  const rows = (await pool.query(`SELECT count(*) OVER()::int AS _total, ${REQ_COLS},
      (SELECT count(*) FROM radar.offer o WHERE o.request_id = r.id)::int AS offers_total,
      (SELECT count(*) FROM radar.offer o WHERE o.request_id = r.id AND o.status = 'open')::int AS offers_open
    FROM radar.request r WHERE ($1::text IS NULL OR r.status = $1) ORDER BY r.created_at DESC LIMIT $2 OFFSET $3`, [status ?? null, limit + 1, offset])).rows;
  const counts = Object.fromEntries((await pool.query(`SELECT status, count(*)::int AS n FROM radar.request GROUP BY 1`)).rows.map(x => [x.status, x.n]));
  return ok(page(rows.map(x => ({ ...view(x), account_id: x.account_id, offers_total: x.offers_total, offers_open: x.offers_open, close_reason: x.close_reason, _total: x._total })), limit, offset, { counts }));
});
r.get('/v1/admin/requests/:id', async c => {
  staff(c.who, ADMIN_ROLES);
  const id = uuidParam(c.params.id);
  const x = (await pool.query(`SELECT ${REQ_COLS} FROM radar.request r WHERE r.id = $1`, [id])).rows[0];
  if (!x) throw new Fail('NOT_FOUND');
  const offers = (await pool.query(`SELECT * FROM radar.offer WHERE request_id = $1 ORDER BY created_at DESC`, [id])).rows;
  const matches = (await pool.query(`SELECT listing_id, snapshot, created_at, notified_at, seen_at FROM radar.match WHERE request_id = $1 ORDER BY created_at DESC LIMIT 50`, [id])).rows;
  const people = await lookupAccounts([x.account_id, ...offers.map(o => o.from_account_id).filter(Boolean)]);
  const name = (aid: string) => { const p = people.get(aid); return p ? [p.first_name, p.last_name].filter(Boolean).join(' ') : null; };
  return ok({
    ...view(x), account_id: x.account_id, client_name: name(x.account_id), close_reason: x.close_reason,
    quota: await quotaUsage(id),
    offers: offers.map(o => ({ ...o, listing_id: o.listing_id === null ? null : Number(o.listing_id), from_name: o.from_kind === 'makon' ? 'Kalito (авто)' : name(o.from_account_id) })),
    matches: matches.map(m => ({ ...m, listing_id: Number(m.listing_id) })),
  });
});
r.patch('/v1/admin/requests/:id', async c => {
  staff(c.who, ['MODERATOR', 'SUPPORT']);
  const id = uuidParam(c.params.id);
  const b = await c.json();
  only(b, ['status']);
  const status = oneOf(b, 'status', ['active', 'paused', 'closed'] as const)!;
  return tx(pool, async db => {
    const u = await db.query(`UPDATE radar.request SET status = $2, close_reason = CASE WHEN $2 = 'closed' THEN 'staff' ELSE close_reason END, updated_at = now() WHERE id = $1`, [id, status]);
    if (!u.rowCount) throw new Fail('NOT_FOUND');
    await audit(db, S, c, 'request.status', 'request', id, { status });
    return ok({ id, status });
  });
});
r.get('/v1/admin/radar/stats', async c => {
  staff(c.who, ['MARKETER', 'SUPPORT', 'ANALYST']);
  const t = (await pool.query(`SELECT
      (SELECT count(*) FROM radar.request WHERE status = 'active')::int AS active_requests,
      (SELECT count(DISTINCT account_id) FROM radar.request WHERE status = 'active')::int AS subscribers,
      (SELECT count(*) FROM radar.match WHERE created_at > now() - interval '1 day')::int AS matches_24h,
      (SELECT count(*) FROM radar.offer WHERE created_at > now() - interval '1 day')::int AS offers_24h,
      (SELECT count(*) FROM radar.offer WHERE from_kind = 'makon' AND created_at > now() - interval '1 day')::int AS auto_offers_24h,
      (SELECT count(*) FROM radar.offer WHERE status = 'open' AND updated_at > now() - interval '7 days')::int AS contacts_opened_7d,
      (SELECT count(*) FROM radar.request WHERE close_reason = 'found_here')::int AS found_here,
      (SELECT count(*) FROM radar.outbox WHERE topic LIKE 'notify.%' AND sent_at > now() - interval '1 day')::int AS sent_24h,
      (SELECT count(*) FROM radar.outbox WHERE topic LIKE 'notify.%' AND sent_at IS NULL)::int AS pending,
      (SELECT count(*) FROM radar.outbox WHERE topic LIKE 'notify.%' AND sent_at IS NULL AND attempts >= 3)::int AS failing`)).rows[0];
  const offersByStatus = Object.fromEntries((await pool.query(`SELECT status, count(*)::int AS n FROM radar.offer GROUP BY 1`)).rows.map(x => [x.status, x.n]));
  // Robot («Подбор Kalito») apart from people (owners, realtors, agents)
  const bySource = { makon: { total: 0, total_24h: 0, by_status: {} as Record<string, number> }, people: { total: 0, total_24h: 0, by_status: {} as Record<string, number> } };
  for (const x of (await pool.query(`SELECT CASE WHEN from_kind = 'makon' THEN 'makon' ELSE 'people' END AS src, status, count(*)::int AS n,
      count(*) FILTER (WHERE created_at > now() - interval '1 day')::int AS n24 FROM radar.offer GROUP BY 1, 2`)).rows) {
    const b = bySource[x.src as 'makon' | 'people'];
    b.by_status[x.status] = x.n; b.total += x.n; b.total_24h += x.n24;
  }
  const now5 = new Date(Date.now() + 5 * 3600_000);
  const nextRun = new Date(Date.UTC(now5.getUTCFullYear(), now5.getUTCMonth(), now5.getUTCDate(), now5.getUTCHours() + 1) - 5 * 3600_000).toISOString();
  const demand = (await pool.query(`SELECT d AS district_id, count(*)::int AS requests FROM radar.request, unnest(district_ids) AS d WHERE status = 'active' GROUP BY d ORDER BY requests DESC`)).rows;
  return ok({ ...t, offers_by_status: offersByStatus, offers_by_source: bySource, auto: { ...AUTO, next_run_at: nextRun }, demand_by_district: demand, quota: QUOTA });
});
// Recent offers, robot or people, with the request they answer (admin «Радар» → «Последние предложения»)
r.get('/v1/admin/radar/offers', async c => {
  staff(c.who, ['MARKETER', 'SUPPORT', 'ANALYST', 'MODERATOR']);
  const source = qOne(c.query, 'source', ['makon', 'people'] as const) ?? 'makon';
  const { limit, offset } = paging(c.query);
  const rows = (await pool.query(`SELECT o.id, o.request_id, o.from_kind, o.from_account_id, o.listing_id, o.listing_snapshot, o.message, o.status, o.score, o.created_at, o.updated_at,
      r.account_id AS client_id, r.district_ids, r.rooms, r.price_min, r.price_max, r.raw_text
    FROM radar.offer o JOIN radar.request r ON r.id = o.request_id
    WHERE (o.from_kind = 'makon') = ($1 = 'makon') ORDER BY o.created_at DESC LIMIT $2 OFFSET $3`, [source, limit + 1, offset])).rows;
  const people = await lookupAccounts([...rows.map(o => o.client_id), ...rows.map(o => o.from_account_id).filter(Boolean)]);
  const name = (id: string | null) => { const p = id ? people.get(id) : null; return p ? [p.first_name, p.last_name].filter(Boolean).join(' ') || (p.username ? '@' + p.username : null) : null; };
  return ok(page(rows.map(o => ({
    id: o.id, request_id: o.request_id, from_kind: o.from_kind, from_name: o.from_kind === 'makon' ? 'Подбор Kalito' : name(o.from_account_id),
    client_id: o.client_id, client_name: name(o.client_id), listing_id: o.listing_id === null ? null : Number(o.listing_id), listing: o.listing_snapshot,
    message: o.message, status: o.status, score: o.score, created_at: o.created_at, updated_at: o.updated_at,
    request: { district_ids: o.district_ids, rooms: o.rooms, price_min: o.price_min, price_max: o.price_max, raw_text: o.raw_text },
  })), limit, offset));
});
r.get('/v1/admin/analytics/radar', async c => {
  staff(c.who, ['ANALYST', 'MARKETER', 'FINANCE']);
  const n = days(c.query);
  const daily = (await pool.query(`SELECT to_char(d, 'YYYY-MM-DD') AS day,
      (SELECT count(*)::int FROM radar.request WHERE created_at::date = d) AS requests,
      (SELECT count(*)::int FROM radar.match WHERE created_at::date = d) AS matches,
      (SELECT count(*)::int FROM radar.offer WHERE created_at::date = d) AS offers,
      (SELECT count(*)::int FROM radar.outbox WHERE topic LIKE 'notify.%' AND sent_at::date = d) AS notifications,
      (SELECT count(*)::int FROM radar.request WHERE close_reason = 'found_here' AND updated_at::date = d) AS found_here
    FROM generate_series(current_date - ($1::int - 1), current_date, interval '1 day') AS d ORDER BY d`, [n])).rows;
  const funnel = (await pool.query(`SELECT count(*)::int AS requests,
      count(*) FILTER (WHERE EXISTS (SELECT 1 FROM radar.match m WHERE m.request_id = r.id))::int AS with_matches,
      count(*) FILTER (WHERE EXISTS (SELECT 1 FROM radar.offer o WHERE o.request_id = r.id))::int AS with_offers,
      count(*) FILTER (WHERE EXISTS (SELECT 1 FROM radar.offer o WHERE o.request_id = r.id AND o.status = 'open'))::int AS contact_opened,
      count(*) FILTER (WHERE r.close_reason = 'found_here')::int AS found_here
    FROM radar.request r WHERE r.created_at > now() - make_interval(days => $1)`, [n])).rows[0];
  const closeReasons = (await pool.query(`SELECT coalesce(close_reason, 'other') AS reason, count(*)::int AS requests FROM radar.request
    WHERE status = 'closed' AND updated_at > now() - make_interval(days => $1) GROUP BY 1 ORDER BY 2 DESC`, [n])).rows;
  return ok({ days: n, daily, funnel, close_reasons: closeReasons });
});

r.get('/v1/admin/export/requests.csv', async c => {
  staff(c.who, ['ANALYST', 'MARKETER', 'FINANCE', 'SUPPORT', 'MODERATOR']);
  const n = days(c.query, 90);
  const rows = (await pool.query(`SELECT r.id, r.account_id, r.deal, r.district_ids, r.rooms, r.price_min, r.price_max, r.move_in, r.household, r.owners_only,
      r.raw_text, r.status, r.close_reason, r.created_at,
      (SELECT count(*) FROM radar.match m WHERE m.request_id = r.id) AS matches,
      (SELECT count(*) FROM radar.offer o WHERE o.request_id = r.id) AS offers
    FROM radar.request r WHERE r.created_at > now() - make_interval(days => $1) ORDER BY r.created_at DESC LIMIT 100000`, [n])).rows;
  return csv(`makon-requests-${n}d.csv`, [['id', 'ID'], ['account_id', 'Клиент'], ['deal', 'Сделка'], ['district_ids', 'Районы (id)'], ['rooms', 'Комнаты'],
    ['price_min', 'Цена от'], ['price_max', 'Цена до'], ['move_in', 'Заезд'], ['household', 'Кто живёт'], ['owners_only', 'Только хозяева'],
    ['raw_text', 'Текст запроса'], ['status', 'Статус'], ['close_reason', 'Причина закрытия'], ['created_at', 'Создана'], ['matches', 'Совпадений'], ['offers', 'Предложений']], rows);
});

r.get('/v1/admin/audit/radar', auditList(pool, S));

// ---- internal -------------------------------------------------------------------------------
r.post('/internal/v1/events', async (c: Ctx) => {
  const b = await c.json();
  const id = uuidParam(String(b.id ?? ''));
  if (b.topic !== 'listing.created' || !b.payload || typeof b.payload !== 'object') return ok({ ignored: true });
  const n = await tx(pool, async db => (await firstTime(db, S, id)) ? matchListing(db, b.payload as ListingSnapshot) : 0);
  return ok({ matched: n });
});

// The bot's "Смотреть" button: the flats of one digest, only for the Telegram user it was sent to.
r.get('/internal/v1/digests/:id', async (c: Ctx) => {
  const id = uuidParam(c.params.id);
  const tgId = Number(c.query.get('telegram_id'));
  const row = (await pool.query(`UPDATE radar.digest SET opened_at = coalesce(opened_at, now()) WHERE id = $1 AND telegram_id = $2 RETURNING total, listings`, [id, tgId])).rows[0];
  if (!row) throw new Fail('NOT_FOUND');
  // ?index=N: one flat of the digest («Смотреть» / «Следующая»), with all its photos from Listings
  if (c.query.has('index')) {
    const list = (row.listings ?? []) as { id: number }[];
    const index = Math.max(0, Math.min(Number(c.query.get('index')) || 0, list.length - 1));
    const base = list[index];
    if (!base) throw new Fail('NOT_FOUND');
    let photos: string[] = [];
    try {
      const res = await callService<{ items: { id: number; photos?: string[]; status?: string }[] }>(listingsUrl, '/internal/v1/listings/lookup', { token: internalToken, body: { ids: [base.id] } });
      photos = (res.items[0]?.photos ?? []).filter(Boolean).slice(0, 10);
    } catch { /* the digest's own first photo is enough */ }
    return ok({ total: row.total, count: list.length, index, listing: { ...base, photos } });
  }
  return ok({ total: row.total, listings: row.listings });
});

const server = serve({ port: integer('PORT', 3300, 1, 65535), router: r, internalToken, ready: () => pool.query('SELECT 1') });

// Deliver notifications: respect each client's notify mode ("Каждый час" / "Утром и вечером" / off).
const stopOutbox = startDispatcher(pool, S, async ev => {
  if (ev.topic === 'notify.match') return; // older single-match events: matches now go out in the hourly digest
  const p = ev.payload as Record<string, any>;
  const acc = await callService<{ telegram_id: number; lang: string; notify_mode: string; status: string }>(accountsUrl, `/internal/v1/accounts/${p.account_id}`, { token: internalToken });
  if (acc.status !== 'active' || acc.notify_mode === 'off') { log('info', 'notification skipped', { topic: ev.topic, account_id: p.account_id, status: acc.status, notify_mode: acc.notify_mode }); return; }
  await callService(botUrl, '/internal/v1/send', { token: internalToken, timeoutMs: 60_000, body: { event_id: ev.id, telegram_id: acc.telegram_id, lang: acc.lang, kind: ev.topic.slice(7), data: p } });
});

// once at start: Radars that never got a single match (created before backfill existed, or nothing new came since)
pool.query(`SELECT r.id FROM radar.request r WHERE r.status = 'active' AND NOT EXISTS (SELECT 1 FROM radar.match m WHERE m.request_id = r.id)`)
  .then(res => { for (const x of res.rows) backfill(x.id); }).catch(err => log('warn', 'radar backfill scan failed', { error: String(err) }));

const stopDigest = startDigest({ pool, accountsUrl, listingsUrl, internalToken, quiet: parseQuiet(process.env.RADAR_QUIET_HOURS) });
onShutdown(server, async () => { stopOutbox(); stopDigest(); await pool.end(); });
