import { SOURCES } from '../../lib/sources.ts';
import pg from 'pg';
import { integer, required, url } from '../../lib/env.ts';
import { clientPhoto } from '../../lib/imgtoken.ts';
import { Fail, type Lang } from '../../lib/errors.ts';
import { audit, auditList, csv, days, customer, noContent, ok, onShutdown, page, paging, Router, serve, staff, tx, type Ctx } from '../../lib/http.ts';
import { log } from '../../lib/log.ts';
import { callService } from '../../lib/internal.ts';
import { startDispatcher } from '../../lib/outbox.ts';
import { idParam, int, intList, num, oneOf, only, qInt, qOne, qStr, reqStr, str, strList, bool, uuidParam } from '../../lib/valid.ts';
import { assignAgents, maskContacts, registerAgents } from './agents.ts';
import { registerFollowups } from './followup.ts';
import { applyPriceCheck, registerPriceCheck } from './pricecheck.ts';
import { registerComplexes } from './complexes.ts';
import { registerRecheck } from './recheck.ts';
import { getSettings, queueCandidate, registerSelection } from './selection.ts';
import { registerCollections } from './collections.ts';
import { ingest, type IngestInput } from './ingest.ts';
import { GOOD_PCT, marketLabel, recompute, WARN_PCT } from './market.ts';
import { parseQuery, type District } from './parse.ts';
import { FRESH_DAYS, registerMine, startStaleWorker } from './mine.ts';
import { bump, registerCabinet } from './cabinet.ts';
import { registerPublicMap } from './publicmap.ts';

/**
 * Listings: the flat catalogue (feed, filters, card, price history, market price), favourites,
 * user reports, duplicates, districts, and the internal ingest endpoint used by the pipeline.
 */
const S = 'listings';
const pool = new pg.Pool({ connectionTimeoutMillis: 4000, max: 20 });
const internalToken = required('INTERNAL_TOKEN');
const radarUrl = url('RADAR_URL', '');
const operationsUrl = url('OPERATIONS_URL', '');
type AiFilters = { district_ids: number[]; rooms: number[]; price_min: number | null; price_max: number | null; owners_only: boolean; household: 'family' | 'single' | 'couple' | 'students' | null; move_in: string | null; wishes: string | null };
const accountsUrl = url('ACCOUNTS_URL', '');
const MOD = ['MODERATOR'];
const MOD_SUPPORT = ['MODERATOR', 'SUPPORT'];
const OWNER_KINDS = ['verified', 'owner', 'realtor', 'unknown'] as const;

let districtCache: { at: number; rows: (District & Record<string, any>)[] } | null = null;
async function districts() {
  if (districtCache && Date.now() - districtCache.at < 60_000) return districtCache.rows;
  const rows = (await pool.query(`SELECT * FROM listings.district ORDER BY id`)).rows;
  districtCache = { at: Date.now(), rows };
  return rows;
}
const dname = (d: Record<string, any> | undefined, lang: Lang) => d ? d['name_' + lang] : null;

const CARD_COLS = `l.id, l.status, l.deal, l.rooms, l.area, l.floor, l.floors, l.price_usd, l.district_id, l.landmark, l.owner_kind, l.commission_pct, l.lat, l.lng,
  l.photos, l.market_price_usd, l.market_delta_pct, l.market_sample, l.suspicious, l.shared, l.price_check, l.first_seen_at, l.last_seen_at,
  (SELECT count(DISTINCT p.channel) FROM listings.post p WHERE p.listing_id = l.id)::int AS channels`;

async function card(row: Record<string, any>, lang: Lang, fav: Set<number>) {
  const ds = await districts();
  const d = ds.find(x => x.id === row.district_id);
  return {
    id: Number(row.id), status: row.status, deal: row.deal, rooms: row.rooms, area: row.area === null ? null : Number(row.area),
    floor: row.floor, floors: row.floors, price_usd: row.price_usd,
    district: d ? { id: d.id, slug: d.slug, name: dname(d, lang) } : null, landmark: row.landmark,
    // Exact point when the pipeline geocoded one, else the district centre (posts rarely carry an address).
    geo: row.lat != null && row.lng != null ? { lat: Number(row.lat), lng: Number(row.lng), exact: true }
      : d?.lat != null && d?.lng != null ? { lat: Number(d.lat), lng: Number(d.lng), exact: false } : null,
    owner_kind: row.owner_kind, commission_pct: row.commission_pct,
    commission_usd: row.owner_kind === 'realtor' ? Math.round(row.price_usd * (row.commission_pct ?? 50) / 100) : 0,
    // Opaque proxy paths: clients must not learn which site or channel a flat came from.
    photo: clientPhoto(row.photos?.[0]), photos: (row.photos ?? []).map((p: string) => clientPhoto(p)),
    market: { delta_pct: row.market_delta_pct, price_usd: row.market_price_usd, sample: row.market_sample, label: marketLabel(row.market_delta_pct) },
    suspicious: row.suspicious, channels: row.channels,
    // room share: the price is per person (a bed or a room in a shared flat)
    shared: Boolean(row.shared), duplicates: Math.max(0, (row.channels ?? 1) - 1),
    first_seen_at: row.first_seen_at, is_favorite: fav.has(Number(row.id)),
  };
}
async function favSet(accountId: string | null, ids: number[]): Promise<Set<number>> {
  if (!accountId || !ids.length) return new Set();
  const rows = (await pool.query(`SELECT listing_id FROM listings.favorite WHERE account_id = $1 AND listing_id = ANY($2::bigint[])`, [accountId, ids])).rows;
  return new Set(rows.map(r => Number(r.listing_id)));
}

/** Feed filters shared by the client feed and radar previews. */
function feedFilter(q: URLSearchParams) {
  const rooms = qInt(q, 'rooms', 1, 6);
  const roomsList = q.get('rooms_in')?.split(',').filter(Boolean).map(Number);
  if (roomsList && roomsList.some(n => !Number.isInteger(n) || n < 0 || n > 10)) throw new Fail('VALIDATION_ERROR', { field: 'rooms_in' });
  const districtIds = q.get('district_in')?.split(',').filter(Boolean).map(Number);
  if (districtIds && districtIds.some(n => !Number.isInteger(n) || n < 1 || n > 1000)) throw new Fail('VALIDATION_ERROR', { field: 'district_in' });
  return {
    rooms, roomsList, districtIds,
    district: qStr(q, 'district', 40),
    priceMin: qInt(q, 'price_min', 0, 1_000_000), priceMax: qInt(q, 'price_max', 0, 1_000_000),
    floorMin: qInt(q, 'floor_min', -2, 100), floorMax: qInt(q, 'floor_max', -2, 100),
    areaMin: qInt(q, 'area_min', 0, 2000), areaMax: qInt(q, 'area_max', 0, 2000),
    notFirst: q.get('not_first') === '1', notLast: q.get('not_last') === '1', withPhoto: q.get('with_photo') === '1',
    ownersOnly: q.get('owners_only') === '1' || q.get('owners_only') === 'true',
    pick: qOne(q, 'pick', ['week'] as const),
    sort: qOne(q, 'sort', ['new', 'price_asc', 'price_desc', 'market'] as const) ?? 'new',
  };
}

const r = new Router();

// ---- client ---------------------------------------------------------------------------------
r.get('/v1/districts', async c => ok({ items: (await districts()).filter(d => d.active).map(d => ({ id: d.id, slug: d.slug, name: dname(d, c.lang), lat: d.lat, lng: d.lng })) }));

/** WHERE/ORDER of the client feed for a query string; collections reuse it. */
function feedSql(q: URLSearchParams) {
  const f = feedFilter(q);
  const where = [`l.status = 'active'`, `l.deal = 'rent'`];
  const args: unknown[] = [];
  const add = (sql: string, v: unknown) => { args.push(v); where.push(sql.replace('$?', '$' + args.length)); };
  if (f.rooms) add(f.rooms >= 3 && q.get('rooms_plus') !== '0' ? 'l.rooms >= $?' : 'l.rooms = $?', f.rooms);
  if (f.roomsList?.length) add('l.rooms = ANY($?::smallint[])', f.roomsList);
  if (f.districtIds?.length) add('l.district_id = ANY($?::smallint[])', f.districtIds);
  if (f.district) add('l.district_id = (SELECT id FROM listings.district WHERE slug = $?)', f.district);
  if (f.priceMin !== undefined) add('l.price_usd >= $?', f.priceMin);
  if (f.priceMax !== undefined) add('l.price_usd <= $?', f.priceMax);
  if (f.ownersOnly) where.push(`l.owner_kind IN ('verified', 'owner')`);
  if (f.floorMin !== undefined) add('l.floor >= $?', f.floorMin);
  if (f.floorMax !== undefined) add('l.floor <= $?', f.floorMax);
  if (f.areaMin !== undefined) add('l.area >= $?', f.areaMin);
  if (f.areaMax !== undefined) add('l.area <= $?', f.areaMax);
  if (f.notFirst) where.push('l.floor IS NOT NULL AND l.floor > 1');
  if (f.notLast) where.push('(l.floor IS NULL OR l.floors IS NULL OR l.floor < l.floors)');
  if (f.withPhoto) where.push(`cardinality(l.photos) > 0`);
  const complex = qInt(q, 'complex', 1, 1_000_000);
  if (complex) add('l.complex_id = $?', complex);
  if (f.pick === 'week') { add('l.market_delta_pct <= $?', GOOD_PCT); where.push(`l.owner_kind <> 'realtor'`, `l.suspicious = false`, `l.first_seen_at > now() - interval '14 days'`); }
  // TZ: listings posted in Kalito by owners/realtors rank above collected ones while the author keeps confirming them.
  const order = { new: `(l.author_id IS NOT NULL AND l.confirmed_at > now() - interval '${FRESH_DAYS} days') DESC, l.first_seen_at DESC, l.id DESC`, price_asc: 'l.price_usd ASC, l.id DESC', price_desc: 'l.price_usd DESC, l.id DESC', market: 'l.market_delta_pct ASC NULLS LAST, l.id DESC' }[f.pick === 'week' ? 'market' : f.sort];
  return { where: where.join(' AND '), args, order };
}
/**
 * District price map for the mini-app: per active district the number of flats and the median monthly price
 * under the same filters as the feed (rooms, budget, owners only...). Room shares (price per person) do not
 * move the median. Districts with no flats still come back (count 0) so the map can draw them empty.
 */
r.get('/v1/districts/prices', async c => {
  const q = new URLSearchParams(c.query);
  q.delete('district'); q.delete('district_in'); // the map shows every district at once
  const { where, args } = feedSql(q);
  const rows = (await pool.query(`SELECT l.district_id, count(*)::int AS count,
      round(percentile_cont(0.5) WITHIN GROUP (ORDER BY l.price_usd) FILTER (WHERE NOT l.shared))::int AS median_usd,
      min(l.price_usd) FILTER (WHERE NOT l.shared)::int AS min_usd, max(l.price_usd) FILTER (WHERE NOT l.shared)::int AS max_usd
    FROM listings.listing l WHERE ${where} AND l.district_id IS NOT NULL GROUP BY l.district_id`, args)).rows;
  const by = new Map(rows.map(x => [Number(x.district_id), x]));
  const items = (await districts()).filter(d => d.active).map(d => {
    const x = by.get(d.id);
    return { id: d.id, slug: d.slug, name: dname(d, c.lang), lat: d.lat == null ? null : Number(d.lat), lng: d.lng == null ? null : Number(d.lng),
      count: x?.count ?? 0, median_usd: x?.median_usd ?? null, min_usd: x?.min_usd ?? null, max_usd: x?.max_usd ?? null };
  });
  return ok({ items });
});

export async function countFeed(query: string): Promise<number> {
  const { where, args } = feedSql(new URLSearchParams(query));
  return Number((await pool.query(`SELECT count(*) FROM listings.listing l WHERE ${where}`, args)).rows[0].count);
}

r.get('/v1/listings', async c => {
  const { limit, offset } = paging(c.query, 20, 50);
  const { where, args, order } = feedSql(c.query);
  args.push(limit + 1, offset);
  const rows = (await pool.query(`SELECT ${CARD_COLS} FROM listings.listing l WHERE ${where} ORDER BY ${order} LIMIT $${args.length - 1} OFFSET $${args.length}`, args)).rows;
  const fav = await favSet(c.who.accountId, rows.map(x => Number(x.id)));
  const items = await Promise.all(rows.slice(0, limit).map(x => card(x, c.lang, fav)));
  return ok({ ...page(rows, limit, offset), items });
});

/**
 * Every flat of a feed query in one light response, for the map: no paging round trips and no per-row
 * channel counts. Same filters as /v1/listings; capped at 400, newest first.
 */
const PIN_COLS = `l.id, l.rooms, l.area, l.floor, l.floors, l.price_usd, l.district_id, l.landmark, l.owner_kind, l.lat, l.lng, l.photos[1] AS photo, l.shared`;
r.get('/v1/listings/pins', async c => {
  const { limit } = paging(c.query, 400, 400);
  const { where, args, order } = feedSql(c.query);
  args.push(limit);
  const rows = (await pool.query(`SELECT ${PIN_COLS} FROM listings.listing l WHERE ${where} ORDER BY ${order} LIMIT $${args.length}`, args)).rows;
  const ds = await districts();
  const items = rows.map(row => {
    const d = ds.find(x => x.id === row.district_id);
    return {
      id: Number(row.id), rooms: row.rooms, area: row.area === null ? null : Number(row.area), floor: row.floor, floors: row.floors,
      price_usd: row.price_usd, landmark: row.landmark, owner_kind: row.owner_kind, shared: Boolean(row.shared),
      district: d ? { id: d.id, slug: d.slug, name: dname(d, c.lang) } : null,
      geo: row.lat != null && row.lng != null ? { lat: Number(row.lat), lng: Number(row.lng), exact: true }
        : d?.lat != null && d?.lng != null ? { lat: Number(d.lat), lng: Number(d.lng), exact: false } : null,
      photo: clientPhoto(row.photo),
    };
  });
  return ok({ items, truncated: rows.length >= limit });
});

r.get('/v1/listings/:id', async c => {
  const id = idParam(c.params.id);
  const row = (await pool.query(`SELECT ${CARD_COLS}, l.description, l.agent_id, l.author_id, a.name AS agent_name, a.photo AS agent_photo,
      CASE WHEN a.id IS NOT NULL THEN true ELSE l.contact_tg IS NOT NULL OR l.contact_phone IS NOT NULL END AS has_contact
    FROM listings.listing l LEFT JOIN listings.agent a ON a.id = l.agent_id AND a.active WHERE l.id = $1 AND l.status <> 'archived'`, [id])).rows[0];
  const own = Boolean(row?.author_id && row.author_id === c.who.accountId);
  // Hidden listings stay visible only to their author (preview while on moderation).
  if (!row || (row.status === 'hidden' && !own)) throw new Fail('NOT_FOUND');
  if (!own) {
    await pool.query(`UPDATE listings.listing SET views = views + 1 WHERE id = $1`, [id]);
    if (row.author_id) await bump(pool, id, 'views');
  }
  // Clients never see where a listing was collected from (channel, site, link): only dates and prices.
  const posts = (await pool.query(`SELECT posted_at, price_usd, text FROM listings.post WHERE listing_id = $1 ORDER BY posted_at DESC LIMIT 20`, [id])).rows;
  const fav = await favSet(c.who.accountId, [id]);
  const revealed = c.who.accountId ? (await pool.query(`SELECT 1 FROM listings.contact_reveal WHERE account_id = $1 AND listing_id = $2`, [c.who.accountId, id])).rowCount : 0;
  return ok({
    ...(await card(row, c.lang, fav)),
    // A realtor's listing is handled by our realtor: their contacts in the text are masked.
    // Contacts in the text are shown only to the author and to a client who opened the contact (counted, capped
    // per day), so the catalogue can't be harvested for phone numbers by just reading listings.
    description: row.agent_name || !(own || revealed) ? maskContacts(row.description) : row.description, has_contact: row.has_contact, contact_revealed: Boolean(revealed),
    agent: row.agent_name ? { name: row.agent_name, photo: row.agent_photo } : null, own,
    history: posts.map(p => ({ posted_at: p.posted_at, price_usd: p.price_usd })),
    original_post: posts[0] ? (row.agent_name || !(own || revealed) ? maskContacts(posts[0].text) : posts[0].text) : null,
    thresholds: { good_pct: GOOD_PCT, warn_pct: WARN_PCT },
  });
});

/**
 * The contact a client gets for a listing: our realtor for realtor listings, the owner's own otherwise. With
 * `reveal` the opening is recorded (counted in stats). Null when the listing is gone.
 */
const REVEALS_PER_DAY = integer('CONTACT_REVEALS_PER_DAY', 40, 1, 100000);
async function contactOf(id: number, who: string, reveal: boolean, capped = false) {
  const row = (await pool.query(`SELECT l.contact_phone, l.contact_tg, l.owner_kind, a.name AS agent_name, a.phone AS agent_phone, a.telegram AS agent_tg
    FROM listings.listing l LEFT JOIN listings.agent a ON a.id = l.agent_id AND a.active WHERE l.id = $1 AND l.status = 'active'`, [id])).rows[0];
  if (!row) return null;
  if (reveal) {
    // A new contact counts against the daily cap: real clients open a handful, a scraper opens hundreds.
    const seen = (await pool.query(`SELECT 1 FROM listings.contact_reveal WHERE account_id = $1 AND listing_id = $2`, [who, id])).rowCount;
    if (!seen && capped) {
      const today = (await pool.query(`SELECT count(*)::int AS n FROM listings.contact_reveal WHERE account_id = $1 AND created_at > now() - interval '24 hours'`, [who])).rows[0].n as number;
      if (today >= REVEALS_PER_DAY) {
        log('warn', 'contact reveal cap reached', { account_id: who, listing_id: id, today });
        throw new Fail('RATE_LIMITED');
      }
    }
    const fresh = await pool.query(`INSERT INTO listings.contact_reveal (account_id, listing_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [who, id]);
    if (fresh.rowCount) await bump(pool, id, 'contacts');
  }
  // Realtor listings go through our realtor; an owner's listing gives the owner's own contact.
  if (row.agent_name) return { phone: row.agent_phone, telegram: row.agent_tg, owner_kind: row.owner_kind, name: row.agent_name };
  return { phone: row.contact_phone, telegram: row.contact_tg, owner_kind: row.owner_kind, name: null };
}
r.post('/v1/listings/:id/contact', async c => {
  const who = customer(c.who);
  const contact = await contactOf(idParam(c.params.id), who, true, true);
  if (!contact) throw new Fail('NOT_FOUND');
  return ok(contact);
});
// Radar auto offers: contacts of the offered listings once the client said «Интересно».
r.post('/internal/v1/listings/contacts', async c => {
  const b = await c.json();
  const ids = intList(b, 'ids', { min: 1, maxItems: 100 })!;
  const who = uuidParam(reqStr(b, 'account_id', { max: 40 }), 'account_id');
  const reveal = b.reveal === true;
  const items: Record<string, unknown>[] = [];
  for (const id of ids) {
    const contact = await contactOf(id, who, reveal);
    if (contact) items.push({ listing_id: id, ...contact });
  }
  return ok({ items });
});

r.post('/v1/listings/:id/reports', async c => {
  const who = customer(c.who);
  const id = idParam(c.params.id);
  const b = await c.json();
  only(b, ['kind', 'comment']);
  const kind = oneOf(b, 'kind', ['realtor', 'same', 'scam', 'rented', 'wrong', 'other'] as const)!;
  const comment = str(b, 'comment', { max: 500, optional: true });
  const exists = (await pool.query(`SELECT 1 FROM listings.listing WHERE id = $1`, [id])).rowCount;
  if (!exists) throw new Fail('NOT_FOUND');
  await pool.query(`INSERT INTO listings.report (listing_id, account_id, kind, comment) VALUES ($1,$2,$3,$4) ON CONFLICT (listing_id, account_id, kind) DO NOTHING`, [id, who, kind, comment ?? null]);
  return ok({ status: 'received' }, 201);
});

r.post('/v1/search/parse', async c => {
  const b = await c.json();
  only(b, ['text']);
  const text = reqStr(b, 'text', { max: 300 });
  const ds = await districts();
  const parsed = parseQuery(text, ds as District[]);
  // Rules first; Claude reads the request only when the rules missed a main field (district, rooms or budget)
  // in a text long enough to say more. It only fills what the rules left empty.
  let engine = 'rules-v1';
  let wishes: string | null = null;
  const missing = !parsed.district_ids?.length || !parsed.rooms?.length || (!parsed.price_max && !parsed.price_min);
  if (missing && text.trim().split(/\s+/).length >= 3 && operationsUrl) {
    try {
      const ai = (await callService<{ filters: AiFilters | null }>(operationsUrl, '/internal/v1/ai/parse', { token: internalToken, body: { text }, timeoutMs: 12_000 })).filters;
      if (ai) {
        engine = 'rules-v1+ai';
        if (!parsed.district_ids?.length && ai.district_ids.length) parsed.district_ids = ai.district_ids;
        if (!parsed.rooms?.length && ai.rooms.length) parsed.rooms = ai.rooms;
        if (!parsed.price_max && !parsed.price_min) { parsed.price_max = ai.price_max ?? undefined; parsed.price_min = ai.price_min ?? undefined; }
        if (!parsed.owners_only && ai.owners_only) parsed.owners_only = true;
        if (!parsed.household && ai.household) parsed.household = ai.household;
        if (!parsed.move_in && ai.move_in) parsed.move_in = ai.move_in;
        wishes = ai.wishes;
      }
    } catch (err) { log('warn', 'AI search parse failed, rules only', { error: String(err) }); }
  }
  for (const k of ['price_min', 'price_max'] as const) if (parsed[k] === undefined) delete parsed[k];
  const chips: string[] = [];
  for (const id of parsed.district_ids ?? []) chips.push(dname(ds.find(d => d.id === id), c.lang));
  if (parsed.rooms) chips.push(parsed.rooms.join('–') + { uz: ' xonali', ru: ' комн.', en: ' rooms' }[c.lang]);
  if (parsed.price_min) chips.push('≥ $' + parsed.price_min);
  if (parsed.price_max) chips.push('≤ $' + parsed.price_max);
  if (parsed.owners_only) chips.push({ uz: 'Faqat egasidan', ru: 'Только хозяева', en: 'Owners only' }[c.lang]);
  if (parsed.household) chips.push({ family: { uz: 'Oila', ru: 'Семья', en: 'Family' }, single: { uz: 'Yolg‘iz', ru: 'Один', en: 'Single' }, couple: { uz: 'Juftlik', ru: 'Пара', en: 'Couple' }, students: { uz: 'Talabalar', ru: 'Студенты', en: 'Students' } }[parsed.household][c.lang]);
  if (parsed.move_in) chips.push(parsed.move_in.slice(8) + '.' + parsed.move_in.slice(5, 7));
  if (wishes) chips.push(wishes);
  return ok({ filters: parsed, chips, engine, wishes });
});

r.get('/v1/me/favorites', async c => {
  const who = customer(c.who);
  const rows = (await pool.query(`SELECT ${CARD_COLS} FROM listings.favorite f JOIN listings.listing l ON l.id = f.listing_id
    WHERE f.account_id = $1 AND l.status = 'active' ORDER BY f.created_at DESC LIMIT 200`, [who])).rows;
  const fav = new Set(rows.map(x => Number(x.id)));
  return ok({ items: await Promise.all(rows.map(x => card(x, c.lang, fav))) });
});
r.put('/v1/me/favorites/:id', async c => {
  const who = customer(c.who);
  const id = idParam(c.params.id);
  const exists = (await pool.query(`SELECT 1 FROM listings.listing WHERE id = $1 AND status = 'active'`, [id])).rowCount;
  if (!exists) throw new Fail('NOT_FOUND');
  const fresh = await pool.query(`INSERT INTO listings.favorite (account_id, listing_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [who, id]);
  if (fresh.rowCount) await bump(pool, id, 'favorites');
  return noContent();
});
r.delete('/v1/me/favorites/:id', async c => {
  await pool.query(`DELETE FROM listings.favorite WHERE account_id = $1 AND listing_id = $2`, [customer(c.who), idParam(c.params.id)]);
  return noContent();
});

// ---- admin ----------------------------------------------------------------------------------
r.get('/v1/admin/listings', async c => {
  staff(c.who, MOD_SUPPORT);
  const { limit, offset } = paging(c.query, 25, 100);
  const where: string[] = ['true'];
  const args: unknown[] = [];
  const add = (sql: string, v: unknown) => { args.push(v); where.push(sql.replaceAll('$?', '$' + args.length)); };
  const q = qStr(c.query, 'q');
  if (q) /^\d+$/.test(q) ? add('l.id = $?::bigint', q) : add(`(l.description ILIKE '%' || $? || '%' OR l.landmark ILIKE '%' || $? || '%')`, q);
  const status = qOne(c.query, 'status', ['active', 'hidden', 'archived'] as const);
  if (status) add('l.status = $?', status);
  else if (!(q && /^\d+$/.test(q))) where.push(`l.status <> 'archived'`); // archived listings live in their own «Архив» tab
  const district = qInt(c.query, 'district_id', 1, 1000);
  if (district) add('l.district_id = $?', district);
  const kind = qOne(c.query, 'owner_kind', OWNER_KINDS);
  if (kind) add('l.owner_kind = $?', kind);
  const rooms = qInt(c.query, 'rooms', 0, 10);
  if (rooms !== undefined) add('l.rooms = $?', rooms);
  if (c.query.get('suspicious') === '1') where.push('l.suspicious');
  const priceCheck = qOne(c.query, 'price_check', ['pending', 'approved', 'rejected'] as const);
  if (priceCheck) add('l.price_check = $?', priceCheck);
  const moderation = qOne(c.query, 'moderation', ['pending', 'approved', 'rejected'] as const);
  if (moderation) add('l.moderation = $?', moderation);
  if (c.query.get('own') === '1') where.push('l.author_id IS NOT NULL');
  const source = qOne(c.query, 'source', SOURCES);
  if (source) add('EXISTS (SELECT 1 FROM listings.post p WHERE p.listing_id = l.id AND p.source = $?)', source);
  const totalArgs = [...args];
  args.push(limit + 1, offset);
  const rows = (await pool.query(`SELECT ${CARD_COLS}, l.views, l.hidden_reason, l.review_reasons, d.name_ru AS district_name, left(coalesce(l.description, ''), 200) AS text_preview,
      (SELECT count(*) FROM listings.report rp WHERE rp.listing_id = l.id AND rp.status = 'open')::int AS open_reports
    FROM listings.listing l LEFT JOIN listings.district d ON d.id = l.district_id
    WHERE ${where.join(' AND ')} ORDER BY l.first_seen_at DESC, l.id DESC LIMIT $${args.length - 1} OFFSET $${args.length}`, args)).rows;
  const total = Number((await pool.query(`SELECT count(*) FROM listings.listing l WHERE ${where.join(' AND ')}`, totalArgs)).rows[0].count);
  const counts = (await pool.query(`SELECT count(*) FILTER (WHERE price_check = 'pending')::int AS price_pending,
      count(*) FILTER (WHERE status = 'archived')::int AS archived FROM listings.listing`)).rows[0];
  return ok(page(rows.map(x => ({ ...x, id: Number(x.id), area: x.area === null ? null : Number(x.area) })), limit, offset, { total, price_pending: counts.price_pending, archived: counts.archived }));
});

r.get('/v1/admin/listings/:id', async c => {
  staff(c.who, MOD_SUPPORT);
  const id = idParam(c.params.id);
  const l = (await pool.query(`SELECT l.*, d.name_ru AS district_name, a.name AS agent_name, a.phone AS agent_phone FROM listings.listing l
    LEFT JOIN listings.district d ON d.id = l.district_id LEFT JOIN listings.agent a ON a.id = l.agent_id WHERE l.id = $1`, [id])).rows[0];
  if (!l) throw new Fail('NOT_FOUND');
  const posts = (await pool.query(`SELECT id, channel, message_id, posted_at, price_usd, text, url, source FROM listings.post WHERE listing_id = $1 ORDER BY posted_at DESC`, [id])).rows;
  const reports = (await pool.query(`SELECT id, kind, comment, status, created_at FROM listings.report WHERE listing_id = $1 ORDER BY created_at DESC`, [id])).rows;
  const dups = (await pool.query(`SELECT id, listing_a, listing_b, score, reason, status FROM listings.duplicate_candidate WHERE listing_a = $1 OR listing_b = $1`, [id])).rows;
  const stats = (await pool.query(`SELECT (SELECT count(*) FROM listings.favorite WHERE listing_id = $1)::int AS favorites,
    (SELECT count(*) FROM listings.contact_reveal WHERE listing_id = $1)::int AS contacts`, [id])).rows[0];
  const { phone_hash: _h, ...rest } = l;
  return ok({ ...rest, id: Number(l.id), area: l.area === null ? null : Number(l.area), market_label: marketLabel(l.market_delta_pct), posts, reports, duplicates: dups, ...stats });
});

r.patch('/v1/admin/listings/:id', async c => {
  staff(c.who, MOD);
  const id = idParam(c.params.id);
  const b = await c.json();
  const fields = ['rooms', 'area', 'floor', 'floors', 'price_usd', 'district_id', 'landmark', 'owner_kind', 'commission_pct', 'description', 'photos'];
  only(b, fields);
  const set: Record<string, unknown> = {};
  if ('rooms' in b) set.rooms = int(b, 'rooms', { min: 0, max: 10 });
  if ('area' in b) set.area = num(b, 'area', { min: 5, max: 2000, optional: true }) ?? null;
  if ('floor' in b) set.floor = int(b, 'floor', { min: -2, max: 100, optional: true }) ?? null;
  if ('floors' in b) set.floors = int(b, 'floors', { min: 1, max: 100, optional: true }) ?? null;
  if ('price_usd' in b) set.price_usd = int(b, 'price_usd', { min: 1, max: 1_000_000 });
  if ('district_id' in b) set.district_id = int(b, 'district_id', { min: 1, max: 1000 });
  if ('landmark' in b) set.landmark = str(b, 'landmark', { max: 200, optional: true }) ?? null;
  if ('owner_kind' in b) set.owner_kind = oneOf(b, 'owner_kind', OWNER_KINDS);
  if ('commission_pct' in b) set.commission_pct = int(b, 'commission_pct', { min: 0, max: 100, optional: true }) ?? null;
  if ('description' in b) set.description = str(b, 'description', { max: 4000, optional: true }) ?? '';
  if ('photos' in b) set.photos = strList(b, 'photos', { maxItems: 20, max: 500 });
  const keys = Object.keys(set);
  if (!keys.length) throw new Fail('VALIDATION_ERROR', { field: 'body', reason: 'empty' });
  return tx(pool, async db => {
    const before = (await db.query(`SELECT ${keys.join(', ')}, floor AS _floor, floors AS _floors FROM listings.listing WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!before) throw new Fail('NOT_FOUND');
    const floor = 'floor' in set ? set.floor : before._floor, floors = 'floors' in set ? set.floors : before._floors;
    if (floor !== null && floors !== null && Number(floor) > Number(floors)) throw new Fail('VALIDATION_ERROR', { field: 'floor', reason: 'above_floors' });
    delete before._floor; delete before._floors;
    await db.query(`UPDATE listings.listing SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1`, [id, ...keys.map(k => set[k])]);
    await recompute(db, id);
    if ('owner_kind' in set) await assignAgents(db, [id]);
    await audit(db, S, c, 'listing.edit', 'listing', id, { before, after: set });
    return ok({ id, ...set });
  });
});

const hide = (hidden: boolean) => async (c: Ctx) => {
  staff(c.who, MOD);
  const id = idParam(c.params.id);
  const b = hidden ? await c.json() : {};
  if (hidden) only(b, ['reason']);
  const reason = hidden ? reqStr(b, 'reason', { max: 300 }) : null;
  return tx(pool, async db => {
    const cur = (await db.query(`SELECT status, moderation FROM listings.listing WHERE id = $1 FOR UPDATE`, [id])).rows[0];
    if (!cur || cur.status === 'archived') throw new Fail('NOT_FOUND');
    // an own listing goes to the feed only through moderation («Одобрить»), never by «Вернуть в ленту»
    if (!hidden && cur.moderation && cur.moderation !== 'approved') throw new Fail('CONFLICT', { field: 'moderation', reason: cur.moderation });
    await db.query(`UPDATE listings.listing SET status = $2, hidden_reason = $3, updated_at = now() WHERE id = $1`, [id, hidden ? 'hidden' : 'active', reason]);
    await audit(db, S, c, hidden ? 'listing.hide' : 'listing.unhide', 'listing', id, { reason });
    return ok({ id, status: hidden ? 'hidden' : 'active' });
  });
};
r.post('/v1/admin/listings/:id/hide', hide(true));
r.post('/v1/admin/listings/:id/unhide', hide(false));

r.get('/v1/admin/reports', async c => {
  staff(c.who, MOD);
  const { limit, offset } = paging(c.query);
  const status = qOne(c.query, 'status', ['open', 'accepted', 'rejected'] as const) ?? 'open';
  const kind = qOne(c.query, 'kind', ['realtor', 'same', 'scam', 'rented', 'wrong', 'other'] as const);
  const rows = (await pool.query(`SELECT count(*) OVER()::int AS _total, rp.id, rp.listing_id, rp.kind, rp.comment, rp.status, rp.created_at, rp.account_id,
      l.rooms, l.price_usd, l.owner_kind, l.photos[1] AS photo, d.name_ru AS district_name,
      (SELECT count(*) FROM listings.report x WHERE x.listing_id = rp.listing_id AND x.kind = rp.kind)::int AS same_kind_count
    FROM listings.report rp JOIN listings.listing l ON l.id = rp.listing_id LEFT JOIN listings.district d ON d.id = l.district_id
    WHERE rp.status = $1 AND ($2::text IS NULL OR rp.kind = $2) ORDER BY rp.created_at DESC LIMIT $3 OFFSET $4`, [status, kind ?? null, limit + 1, offset])).rows;
  const counts = Object.fromEntries((await pool.query(`SELECT kind, count(*)::int AS n FROM listings.report WHERE status = 'open' GROUP BY 1`)).rows.map(x => [x.kind, x.n]));
  return ok(page(rows, limit, offset, { counts }));
});
r.post('/v1/admin/reports/:id/resolve', async c => {
  staff(c.who, MOD);
  const id = idParam(c.params.id);
  const b = await c.json();
  only(b, ['decision']);
  const decision = oneOf(b, 'decision', ['accept', 'reject'] as const)!;
  return tx(pool, async db => {
    const rp = (await db.query(`UPDATE listings.report SET status = $2, resolved_by = $3, resolved_at = now() WHERE id = $1 AND status = 'open' RETURNING listing_id, kind`,
      [id, decision === 'accept' ? 'accepted' : 'rejected', c.who.staffId])).rows[0];
    if (!rp) throw new Fail('CONFLICT');
    if (decision === 'accept') {
      if (rp.kind === 'realtor') {
        await db.query(`UPDATE listings.listing SET owner_kind = 'realtor', updated_at = now() WHERE id = $1`, [rp.listing_id]);
        await assignAgents(db, [Number(rp.listing_id)]);
      }
      if (rp.kind === 'scam') await db.query(`UPDATE listings.listing SET status = 'hidden', hidden_reason = 'scam report', updated_at = now() WHERE id = $1`, [rp.listing_id]);
      if (rp.kind === 'rented') await db.query(`UPDATE listings.listing SET status = 'archived', updated_at = now() WHERE id = $1`, [rp.listing_id]);
      // Same-kind reports on the listing are settled together.
      await db.query(`UPDATE listings.report SET status = 'accepted', resolved_by = $3, resolved_at = now() WHERE listing_id = $1 AND kind = $2 AND status = 'open'`, [rp.listing_id, rp.kind, c.who.staffId]);
    }
    await audit(db, S, c, 'report.' + decision, 'report', id, { listing_id: Number(rp.listing_id), kind: rp.kind });
    return ok({ id, decision });
  });
});

r.get('/v1/admin/duplicates', async c => {
  staff(c.who, MOD);
  const { limit, offset } = paging(c.query, 10, 50);
  const status = qOne(c.query, 'status', ['open', 'merged', 'distinct'] as const) ?? 'open';
  const rows = (await pool.query(`SELECT count(*) OVER()::int AS _total, dc.id, dc.score, dc.reason, dc.status, dc.created_at, row_to_json(a) AS a, row_to_json(b) AS b
    FROM listings.duplicate_candidate dc
    JOIN LATERAL (SELECT l.id, l.rooms, l.area, l.floor, l.floors, l.price_usd, l.landmark, l.owner_kind, l.photos[1] AS photo, l.first_seen_at, l.description, d.name_ru AS district_name,
      (SELECT channel FROM listings.post p WHERE p.listing_id = l.id ORDER BY posted_at LIMIT 1) AS channel FROM listings.listing l LEFT JOIN listings.district d ON d.id = l.district_id WHERE l.id = dc.listing_a) a ON true
    JOIN LATERAL (SELECT l.id, l.rooms, l.area, l.floor, l.floors, l.price_usd, l.landmark, l.owner_kind, l.photos[1] AS photo, l.first_seen_at, l.description, d.name_ru AS district_name,
      (SELECT channel FROM listings.post p WHERE p.listing_id = l.id ORDER BY posted_at LIMIT 1) AS channel FROM listings.listing l LEFT JOIN listings.district d ON d.id = l.district_id WHERE l.id = dc.listing_b) b ON true
    WHERE dc.status = $1 ORDER BY dc.score DESC, dc.id DESC LIMIT $2 OFFSET $3`, [status, limit + 1, offset])).rows;
  const open = Number((await pool.query(`SELECT count(*) FROM listings.duplicate_candidate WHERE status = 'open'`)).rows[0].count);
  return ok(page(rows, limit, offset, { open }));
});
r.post('/v1/admin/duplicates/:id/resolve', async c => {
  staff(c.who, MOD);
  const id = idParam(c.params.id);
  const b = await c.json();
  only(b, ['decision']);
  const decision = oneOf(b, 'decision', ['merge', 'distinct'] as const)!;
  return tx(pool, async db => {
    const dc = (await db.query(`SELECT listing_a, listing_b FROM listings.duplicate_candidate WHERE id = $1 AND status = 'open' FOR UPDATE`, [id])).rows[0];
    if (!dc) throw new Fail('CONFLICT');
    if (decision === 'merge') {
      // Keep the older card (a), move posts, favourites and reports of b onto it.
      await db.query(`UPDATE listings.post SET listing_id = $1 WHERE listing_id = $2`, [dc.listing_a, dc.listing_b]);
      await db.query(`INSERT INTO listings.favorite (account_id, listing_id, created_at) SELECT account_id, $1, created_at FROM listings.favorite WHERE listing_id = $2 ON CONFLICT DO NOTHING`, [dc.listing_a, dc.listing_b]);
      await db.query(`UPDATE listings.listing a SET last_seen_at = greatest(a.last_seen_at, b.last_seen_at), photos = CASE WHEN cardinality(a.photos) = 0 THEN b.photos ELSE a.photos END,
        phone_hash = coalesce(a.phone_hash, b.phone_hash), contact_phone = coalesce(a.contact_phone, b.contact_phone), updated_at = now()
        FROM listings.listing b WHERE a.id = $1 AND b.id = $2`, [dc.listing_a, dc.listing_b]);
      await db.query(`UPDATE listings.listing SET status = 'archived', hidden_reason = 'merged into ' || $1, updated_at = now() WHERE id = $2`, [dc.listing_a, dc.listing_b]);
    }
    await db.query(`UPDATE listings.duplicate_candidate SET status = $2, resolved_by = $3, resolved_at = now() WHERE id = $1`, [id, decision === 'merge' ? 'merged' : 'distinct', c.who.staffId]);
    await audit(db, S, c, 'duplicate.' + decision, 'duplicate', id, { a: Number(dc.listing_a), b: Number(dc.listing_b) });
    return ok({ id, decision });
  });
});

r.get('/v1/admin/districts', async c => {
  staff(c.who); // reference data: every staff role reads it (filters, collections); only ANALYST changes it
  const rows = (await pool.query(`SELECT d.*, (SELECT count(*) FROM listings.listing l WHERE l.district_id = d.id AND l.status = 'active')::int AS active_listings,
    (SELECT round(percentile_cont(0.5) WITHIN GROUP (ORDER BY price_usd)) FROM listings.listing l WHERE l.district_id = d.id AND l.status = 'active' AND l.rooms = 2) AS median_2k
    FROM listings.district d ORDER BY d.id`)).rows;
  return ok({ items: rows });
});
r.post('/v1/admin/districts', async c => {
  staff(c.who, ['ANALYST']);
  const b = await c.json();
  only(b, ['slug', 'name_uz', 'name_ru', 'name_en', 'aliases', 'lat', 'lng']);
  const row = (await pool.query(`INSERT INTO listings.district (id, slug, name_uz, name_ru, name_en, aliases, lat, lng)
    VALUES ((SELECT coalesce(max(id), 0) + 1 FROM listings.district), $1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [reqStr(b, 'slug', { max: 40, pattern: /^[a-z0-9-]+$/ }), reqStr(b, 'name_uz', { max: 60 }), reqStr(b, 'name_ru', { max: 60 }), reqStr(b, 'name_en', { max: 60 }),
      strList(b, 'aliases', { maxItems: 30, max: 60, optional: true }) ?? [], num(b, 'lat', { min: -90, max: 90, optional: true }) ?? null, num(b, 'lng', { min: -180, max: 180, optional: true }) ?? null])).rows[0];
  districtCache = null;
  await audit(pool, S, c, 'district.create', 'district', row.id, { slug: row.slug });
  return ok(row, 201);
});
r.patch('/v1/admin/districts/:id', async c => {
  staff(c.who, ['ANALYST']);
  const id = idParam(c.params.id);
  const b = await c.json();
  only(b, ['name_uz', 'name_ru', 'name_en', 'aliases', 'active']);
  const row = (await pool.query(`UPDATE listings.district SET name_uz = coalesce($2, name_uz), name_ru = coalesce($3, name_ru), name_en = coalesce($4, name_en),
      aliases = coalesce($5, aliases), active = coalesce($6, active) WHERE id = $1 RETURNING *`,
    [id, str(b, 'name_uz', { max: 60, optional: true }) ?? null, str(b, 'name_ru', { max: 60, optional: true }) ?? null, str(b, 'name_en', { max: 60, optional: true }) ?? null,
      strList(b, 'aliases', { maxItems: 30, max: 60, optional: true }) ?? null, bool(b, 'active', true) ?? null])).rows[0];
  if (!row) throw new Fail('NOT_FOUND');
  districtCache = null;
  await audit(pool, S, c, 'district.edit', 'district', id, b);
  return ok(row);
});

r.get('/v1/admin/stats/listings', async c => {
  staff(c.who);
  const t = (await pool.query(`SELECT
      count(*) FILTER (WHERE status = 'active')::int AS active,
      count(*) FILTER (WHERE status = 'hidden')::int AS hidden,
      count(*) FILTER (WHERE first_seen_at::date = current_date)::int AS new_today,
      count(*) FILTER (WHERE first_seen_at > now() - interval '7 days')::int AS new_7d,
      count(*) FILTER (WHERE suspicious AND status = 'active')::int AS suspicious,
      count(*) FILTER (WHERE owner_kind IN ('owner', 'verified') AND status = 'active')::int AS owners,
      count(*) FILTER (WHERE owner_kind = 'realtor' AND status = 'active')::int AS realtors,
      (SELECT count(*) FROM listings.post WHERE created_at > now() - interval '1 day')::int AS posts_24h,
      (SELECT count(*) FROM listings.report WHERE status = 'open')::int AS open_reports,
      (SELECT count(*) FROM listings.duplicate_candidate WHERE status = 'open')::int AS open_duplicates,
      (SELECT count(*) FROM listings.contact_reveal WHERE created_at > now() - interval '7 days')::int AS contacts_7d
    FROM listings.listing`)).rows[0];
  const daily = (await pool.query(`SELECT to_char(d, 'YYYY-MM-DD') AS day,
      (SELECT count(*)::int FROM listings.listing WHERE first_seen_at::date = d) AS listings,
      (SELECT count(*)::int FROM listings.post WHERE posted_at::date = d) AS posts
    FROM generate_series(current_date - 29, current_date, interval '1 day') AS d ORDER BY d`)).rows;
  const byDistrict = (await pool.query(`SELECT d.name_ru AS district, count(l.id)::int AS listings,
      round(percentile_cont(0.5) WITHIN GROUP (ORDER BY l.price_usd) FILTER (WHERE l.rooms = 1)) AS median_1k,
      round(percentile_cont(0.5) WITHIN GROUP (ORDER BY l.price_usd) FILTER (WHERE l.rooms = 2)) AS median_2k,
      round(percentile_cont(0.5) WITHIN GROUP (ORDER BY l.price_usd) FILTER (WHERE l.rooms = 3)) AS median_3k
    FROM listings.district d LEFT JOIN listings.listing l ON l.district_id = d.id AND l.status = 'active' GROUP BY d.id ORDER BY listings DESC`)).rows;
  const byChannel = (await pool.query(`SELECT channel, count(*)::int AS posts, count(DISTINCT listing_id)::int AS listings FROM listings.post
    WHERE posted_at > now() - interval '30 days' GROUP BY channel ORDER BY posts DESC LIMIT 20`)).rows;
  return ok({ ...t, daily, by_district: byDistrict, by_channel: byChannel });
});

r.get('/v1/admin/analytics/listings', async c => {
  staff(c.who, ['ANALYST', 'MARKETER', 'FINANCE']);
  const n = days(c.query);
  const daily = (await pool.query(`SELECT to_char(d, 'YYYY-MM-DD') AS day,
      (SELECT count(*)::int FROM listings.listing WHERE first_seen_at::date = d) AS listings,
      (SELECT count(*)::int FROM listings.post WHERE posted_at::date = d) AS posts,
      (SELECT count(*)::int FROM listings.contact_reveal WHERE created_at::date = d) AS contacts,
      (SELECT count(*)::int FROM listings.favorite WHERE created_at::date = d) AS favorites,
      (SELECT count(*)::int FROM listings.report WHERE created_at::date = d) AS reports,
      (SELECT round(percentile_cont(0.5) WITHIN GROUP (ORDER BY price_usd))::int FROM listings.listing WHERE first_seen_at::date = d AND deal = 'rent') AS median_price
    FROM generate_series(current_date - ($1::int - 1), current_date, interval '1 day') AS d ORDER BY d`, [n])).rows;
  const byRooms = (await pool.query(`SELECT rooms, count(*)::int AS listings, round(percentile_cont(0.5) WITHIN GROUP (ORDER BY price_usd))::int AS median_price,
      round(avg(area))::int AS avg_area FROM listings.listing WHERE status = 'active' GROUP BY rooms ORDER BY rooms`)).rows;
  const byOwner = (await pool.query(`SELECT owner_kind, count(*)::int AS listings FROM listings.listing WHERE status = 'active' GROUP BY 1 ORDER BY 2 DESC`)).rows;
  const byDistrict = (await pool.query(`SELECT d.name_ru AS district, count(l.id)::int AS listings,
      round(percentile_cont(0.5) WITHIN GROUP (ORDER BY l.price_usd))::int AS median_price,
      (SELECT count(*)::int FROM listings.contact_reveal r JOIN listings.listing x ON x.id = r.listing_id
        WHERE x.district_id = d.id AND r.created_at > now() - make_interval(days => $1)) AS contacts
    FROM listings.district d LEFT JOIN listings.listing l ON l.district_id = d.id AND l.status = 'active'
    GROUP BY d.id ORDER BY listings DESC`, [n])).rows;
  const top = (await pool.query(`SELECT l.id, l.rooms, l.price_usd, d.name_ru AS district, l.views,
      (SELECT count(*)::int FROM listings.contact_reveal r WHERE r.listing_id = l.id) AS contacts,
      (SELECT count(*)::int FROM listings.favorite f WHERE f.listing_id = l.id) AS favorites
    FROM listings.listing l LEFT JOIN listings.district d ON d.id = l.district_id
    WHERE l.status = 'active' ORDER BY contacts DESC, favorites DESC, l.views DESC LIMIT 10`)).rows;
  return ok({ days: n, daily, by_rooms: byRooms, by_owner: byOwner, by_district: byDistrict, top: top.map(x => ({ ...x, id: Number(x.id) })) });
});

r.get('/v1/admin/export/listings.csv', async c => {
  staff(c.who, ['ANALYST', 'MARKETER', 'FINANCE', 'MODERATOR']);
  const n = days(c.query, 90);
  const rows = (await pool.query(`SELECT l.id, l.status, l.rooms, l.area, l.floor, l.floors, l.price_usd, d.name_ru AS district, l.landmark, l.owner_kind,
      l.commission_pct, l.market_price_usd, l.market_delta_pct, l.suspicious, l.views,
      (SELECT count(*) FROM listings.post p WHERE p.listing_id = l.id) AS posts,
      (SELECT string_agg(DISTINCT p.channel, ' ') FROM listings.post p WHERE p.listing_id = l.id) AS channels,
      (SELECT count(*) FROM listings.contact_reveal r WHERE r.listing_id = l.id) AS contacts,
      (SELECT count(*) FROM listings.favorite f WHERE f.listing_id = l.id) AS favorites,
      l.first_seen_at, l.last_seen_at
    FROM listings.listing l LEFT JOIN listings.district d ON d.id = l.district_id
    WHERE l.first_seen_at > now() - make_interval(days => $1) ORDER BY l.id DESC LIMIT 50000`, [n])).rows;
  return csv(`makon-listings-${n}d.csv`, [['id', 'ID'], ['status', 'Статус', { active: 'Активно', hidden: 'Скрыто', archived: 'В архиве', pending: 'На проверке', rented: 'Сдано', draft: 'Черновик' }], ['rooms', 'Комнат', { 0: 'Студия' }], ['area', 'Площадь'], ['floor', 'Этаж'], ['floors', 'Этажность'],
    ['price_usd', 'Цена $'], ['district', 'Район'], ['landmark', 'Ориентир'], ['owner_kind', 'Кто сдаёт', { owner: 'Хозяин', verified: 'Хозяин (проверен)', realtor: 'Риелтор', unknown: 'Не ясно' }], ['commission_pct', 'Комиссия %'],
    ['market_price_usd', 'Рынок $'], ['market_delta_pct', 'От рынка %'], ['suspicious', 'Подозрительное'], ['views', 'Просмотры'], ['posts', 'Постов'],
    ['channels', 'Каналы'], ['contacts', 'Открытий контакта'], ['favorites', 'В избранном'], ['first_seen_at', 'Появилось'], ['last_seen_at', 'Последний пост']], rows);
});

registerComplexes(r, pool);
registerAgents(r, pool);
registerPriceCheck(r, pool);
registerFollowups(r, pool, { card, cardCols: CARD_COLS });
// The bot's welcome: how many flats clients can see now and how many came in the last 24 hours.
r.post('/internal/v1/stats/public', async () => {
  const { where, args } = feedSql(new URLSearchParams());
  const row = (await pool.query(`SELECT count(*)::int AS active, count(*) FILTER (WHERE l.first_seen_at > now() - interval '24 hours')::int AS new_24h
    FROM listings.listing l WHERE ${where}`, args)).rows[0];
  return ok({ active: row.active, new_24h: row.new_24h });
});
registerRecheck(r, pool);
registerSelection(r, pool);
registerCollections(r, pool, countFeed);
registerPublicMap(r, pool);
// cabinet first: its /v1/me/listings/stats must win over mine's /v1/me/listings/:id
registerCabinet(r, pool, { card, accountsUrl, internalToken });
registerMine(r, pool, { card, accountsUrl, internalToken });

r.get('/v1/admin/audit/listings', auditList(pool, S));

// ---- internal -------------------------------------------------------------------------------
r.post('/internal/v1/ingest', async c => {
  const b = await c.json();
  const x: IngestInput = {
    source: oneOf(b, 'source', SOURCES, true) ?? 'telegram',
    channel: '',
    message_id: int(b, 'message_id', { min: 1 })!,
    posted_at: reqStr(b, 'posted_at', { max: 40 }),
    text: reqStr(b, 'text', { max: 8000 }),
    photos: strList(b, 'photos', { maxItems: 20, max: 500, optional: true }) ?? [],
    rooms: int(b, 'rooms', { min: 0, max: 10 })!,
    area: num(b, 'area', { min: 5, max: 2000, optional: true }) ?? null,
    floor: int(b, 'floor', { min: -2, max: 100, optional: true }) ?? null,
    floors: int(b, 'floors', { min: 1, max: 100, optional: true }) ?? null,
    price_usd: int(b, 'price_usd', { min: 1, max: 1_000_000 })!,
    district_id: int(b, 'district_id', { min: 1, max: 1000, optional: true }) ?? null,
    landmark: str(b, 'landmark', { max: 200, optional: true }) ?? null,
    owner_kind: oneOf(b, 'owner_kind', ['owner', 'realtor', 'unknown'] as const, true) ?? 'unknown',
    commission_pct: int(b, 'commission_pct', { min: 0, max: 100, optional: true }) ?? null,
    phone: str(b, 'phone', { max: 20, optional: true }) ?? null,
    telegram: str(b, 'telegram', { max: 64, optional: true }) ?? null,
    description: str(b, 'description', { max: 4000, optional: true }) ?? '',
    url: str(b, 'url', { max: 500, optional: true, pattern: /^https:\/\/[^\s]+$/ }) ?? null,
    lat: num(b, 'lat', { min: 40.9, max: 41.6, optional: true }) ?? null,
    lng: num(b, 'lng', { min: 68.9, max: 69.8, optional: true }) ?? null,
    deal: oneOf(b, 'deal', ['rent', 'sale'] as const, true) ?? 'rent',
  };
  // Telegram posts carry the channel handle; site ads carry the site host (olx.uz, joymee.uz).
  x.channel = x.source === 'telegram'
    ? reqStr(b, 'channel', { max: 64, pattern: /^@?[A-Za-z0-9_]{3,64}$/ }).replace(/^@?/, '@')
    : reqStr(b, 'channel', { max: 64, pattern: /^[a-z0-9.-]+\.[a-z]{2,}$/ });
  if (Number.isNaN(Date.parse(x.posted_at))) throw new Fail('VALIDATION_ERROR', { field: 'posted_at' });
  const views = int(b, 'views', { min: 0, max: 100_000_000, optional: true }) ?? null;
  // Site ads wait for the selection pass (only the best reach the catalogue); Telegram posts go straight in.
  if (x.source !== 'telegram' && (await getSettings(pool)).enabled) return ok(await tx(pool, db => queueCandidate(db, x, views)));
  return ok(await tx(pool, db => ingest(db, x)));
});
r.get('/internal/v1/districts', async () => ok({ items: await districts() }));
r.post('/internal/v1/listings/lookup', async c => {
  const b = await c.json();
  const ids = intList(b, 'ids', { min: 1, maxItems: 200 })!;
  // author_id: only that account's own listings (not deleted) come back, e.g. for a radar offer
  const author = b.author_id === undefined ? null : uuidParam(reqStr(b, 'author_id', { max: 40 }), 'author_id');
  const rows = (await pool.query(`SELECT ${CARD_COLS}, l.description, l.author_id IS NULL AS collected FROM listings.listing l WHERE l.id = ANY($1::bigint[])
    AND ($2::uuid IS NULL OR (l.author_id = $2 AND l.hidden_reason IS DISTINCT FROM 'deleted'))`, [ids, author])).rows;
  // with_text (Radar scoring): the listing text, contacts masked, and whether it was collected (parsers, channels) or posted in the app
  const withText = b.with_text === true;
  return ok({ items: await Promise.all(rows.map(async x => ({
    ...await card(x, c.lang, new Set()),
    ...(withText ? { description: maskContacts(x.description ?? null), collected: x.collected } : {}),
  }))) });
});

// AI advisor: typical monthly rent per district and room count (active rentals seen in 60 days, no room shares,
// no listings held as suspicious). The same pool as «Обычная цена».
r.post('/internal/v1/market/summary', async c => {
  const b = await c.json();
  const rooms = intList(b, 'rooms', { min: 1, max: 10, maxItems: 10, optional: true }) ?? [];
  const ids = intList(b, 'district_ids', { min: 1, max: 1000, maxItems: 50, optional: true }) ?? [];
  const rows = (await pool.query(`SELECT l.district_id, least(l.rooms, 4) AS rooms, count(*)::int AS listings,
      round(percentile_cont(0.5) WITHIN GROUP (ORDER BY l.price_usd))::int AS median_usd,
      round(percentile_cont(0.25) WITHIN GROUP (ORDER BY l.price_usd))::int AS p25_usd,
      round(percentile_cont(0.75) WITHIN GROUP (ORDER BY l.price_usd))::int AS p75_usd
    FROM listings.listing l
    WHERE l.status = 'active' AND l.deal = 'rent' AND NOT l.shared AND NOT l.suspicious AND l.district_id IS NOT NULL
      AND l.last_seen_at > now() - interval '60 days'
      AND (cardinality($1::int[]) = 0 OR least(l.rooms, 4) = ANY($1::int[])) AND (cardinality($2::int[]) = 0 OR l.district_id = ANY($2::int[]))
    GROUP BY 1, 2 HAVING count(*) >= 3 ORDER BY 1, 2 LIMIT 200`, [rooms.map(n => Math.min(n, 4)), ids])).rows;
  const ds = await districts();
  return ok({ items: rows.map(x => ({ ...x, district: dname(ds.find(d => d.id === x.district_id), c.lang) })) });
});

// Radar backfill: flats already in the feed that fit a new (or edited) Radar, newest first. Same shape as
// listing.created, and only what clients can see (active, not a room share, not waiting for review).
r.post('/internal/v1/listings/recent', async c => {
  const b = await c.json();
  const rooms = intList(b, 'rooms', { min: 1, max: 10, maxItems: 10, optional: true }) ?? [];
  const districts = intList(b, 'district_ids', { min: 1, max: 1000, maxItems: 50, optional: true }) ?? [];
  const deal = b.deal === 'sale' ? 'sale' : 'rent';
  const num = (k: string) => (typeof b[k] === 'number' && Number.isFinite(b[k]) ? b[k] : null);
  const daysBack = Math.min(Math.max(Number(b.days) || 7, 1), 30);
  const limit = Math.min(Math.max(Number(b.limit) || 30, 1), 50);
  const rows = (await pool.query(`SELECT l.id, l.deal, l.rooms, l.area, l.floor, l.price_usd, l.district_id, d.slug AS district, l.owner_kind, l.market_delta_pct, l.photos[1] AS photo
    FROM listings.listing l LEFT JOIN listings.district d ON d.id = l.district_id
    WHERE l.status = 'active' AND NOT l.shared AND NOT l.suspicious AND l.price_check IS DISTINCT FROM 'pending' AND l.deal = $1
      AND l.last_seen_at > now() - make_interval(days => $2)
      AND (cardinality($3::int[]) = 0 OR l.rooms = ANY($3::int[]) OR (l.rooms >= 3 AND 3 = ANY($3::int[]) AND NOT (4 = ANY($3::int[]))))
      AND (cardinality($4::int[]) = 0 OR l.district_id = ANY($4::int[]))
      AND ($5::int IS NULL OR l.price_usd >= $5) AND ($6::int IS NULL OR l.price_usd <= $6)
      AND (NOT $7 OR l.owner_kind IN ('owner', 'verified'))
    ORDER BY l.last_seen_at DESC LIMIT $8`,
    [deal, daysBack, rooms, districts, num('price_min'), num('price_max'), b.owners_only === true, limit])).rows;
  return ok({ items: rows.map(x => ({ ...x, id: Number(x.id), area: x.area === null ? null : Number(x.area) })) });
});

const server = serve({ port: integer('PORT', 3200, 1, 65535), router: r, internalToken, ready: () => pool.query('SELECT 1') });
const stopOutbox = startDispatcher(pool, S, async ev => {
  await callService(radarUrl, '/internal/v1/events', { token: internalToken, body: { id: ev.id, topic: ev.topic, payload: ev.payload } });
});
// Market prices drift as listings come and go: refresh all once an hour.
const hourly = setInterval(() => { recompute(pool).then(() => applyPriceCheck(pool)).catch(() => {}); }, 3600_000);
// once at start: mark room shares and hold back suspiciously cheap listings collected before the price check existed
recompute(pool).then(() => applyPriceCheck(pool)).then(n => n && log('info', 'price check: listings held for a moderator', { count: n })).catch(err => log('warn', 'price check failed', { error: String(err) }));
const stopStale = startStaleWorker(pool);
onShutdown(server, async () => { stopOutbox(); stopStale(); clearInterval(hourly); await pool.end(); });
