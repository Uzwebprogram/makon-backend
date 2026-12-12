import type { Pool } from 'pg';
import { uuidv7 } from '../../lib/ids.ts';
import { callService } from '../../lib/internal.ts';
import { log } from '../../lib/log.ts';
import { enqueue } from '../../lib/outbox.ts';
import { tx } from '../../lib/http.ts';
import { offerNote, scoreCard, type Req, type Score } from './score.ts';

/**
 * Radar digest. Matches are collected and sent at most once an hour as ONE Telegram post per client: an album
 * with one photo per flat and a short text under it. Its "Смотреть" button then sends the flats one by one.
 *
 * Schedule (Tashkent time, UTC+5):
 *  - notify mode "now" (shown as "Каждый час"): at the start of every hour, outside the quiet hours;
 *  - notify mode "digest" ("Утром и вечером"): at 09:00 and 19:00;
 *  - notify mode "off": hourly too, but no post: auto offers only appear in «Предложения».
 * Each hour the best collected flats also become offers from Kalito (see plan() and score.ts).
 * Quiet hours (default 23:00-08:00) only delay: what piles up at night goes out at 08:00.
 */
export const ALBUM_MAX = 10; // Telegram allows 2-10 photos in one album
const TZ_OFFSET_H = 5;

export type DigestCard = {
  id: number; status?: string; rooms: number; area: number | null; floor: number | null; floors: number | null; price_usd: number;
  district: { name: string | null } | null; landmark: string | null; owner_kind: string; commission_pct: number | null;
  photo: string | null; market: { delta_pct: number | null } | null; suspicious?: boolean;
  first_seen_at?: string | null; description?: string | null; collected?: boolean;
};

export function parseQuiet(raw: string | undefined): [number, number] | null {
  const m = /^(\d{1,2})-(\d{1,2})$/.exec((raw ?? '23-8').trim());
  if (!m) return null;
  const a = Number(m[1]), b = Number(m[2]);
  return a === b || a > 23 || b > 23 ? null : [a, b];
}
export function isQuiet(hour: number, q: [number, number] | null): boolean {
  if (!q) return false;
  const [from, to] = q;
  return from < to ? hour >= from && hour < to : hour >= from || hour < to;
}
/** Local Tashkent hour and an id for the current hour, so each hour runs once. */
export function localSlot(nowMs: number): { hour: number; slot: string } {
  const d = new Date(nowMs + TZ_OFFSET_H * 3600_000);
  return { hour: d.getUTCHours(), slot: d.toISOString().slice(0, 13) };
}
/** Whether a client's matches are worked in this hour (offers made, post sent unless notifications are off). */
export function dueFor(mode: string, hour: number, quiet: [number, number] | null): boolean {
  return mode === 'digest' ? hour === 9 || hour === 19 : !isQuiet(hour, quiet);
}
export const AUTO = {
  perDay: Number(process.env.RADAR_AUTO_OFFERS_PER_DAY ?? 10),
  minScore: Number(process.env.RADAR_AUTO_OFFER_MIN_SCORE ?? 60),
};

/**
 * One client's hour: scores every matched flat against the request it matched, turns the best collected ones
 * into offers from Kalito (daily limit per request), and picks the flats for the album, best first.
 */
export function plan(
  reqs: Map<string, Req>, pairs: { request_id: string; listing_id: number; old?: boolean }[], cards: DigestCard[],
  offered: Set<string>, usedToday: Map<string, number>, nowMs = Date.now(),
): { offers: { request_id: string; card: DigestCard; score: number; note: string }[]; album: DigestCard[] } {
  const byId = new Map(cards.map(c => [c.id, c]));
  const scored: { request_id: string; card: DigestCard; sc: Score; old: boolean }[] = [];
  for (const p of pairs) {
    const card = byId.get(p.listing_id);
    const req = reqs.get(p.request_id);
    if (!card || !req || (card.status ?? 'active') !== 'active' || card.suspicious) continue;
    const sc = scoreCard(req, card, nowMs);
    if (!sc.blocked) scored.push({ request_id: p.request_id, card, sc, old: Boolean(p.old) });
  }
  scored.sort((a, b) => b.sc.score - a.sc.score || b.card.id - a.card.id);
  const offers: { request_id: string; card: DigestCard; score: number; note: string }[] = [];
  const used = new Map(usedToday);
  for (const x of scored) {
    if (!x.card.collected || x.sc.score < AUTO.minScore || offered.has(`${x.request_id}:${x.card.id}`)) continue;
    const n = used.get(x.request_id) ?? 0;
    if (n >= AUTO.perDay) continue;
    used.set(x.request_id, n + 1);
    offered.add(`${x.request_id}:${x.card.id}`);
    offers.push({ request_id: x.request_id, card: x.card, score: x.sc.score, note: offerNote(x.sc) });
  }
  const seen = new Set<number>();
  const album: DigestCard[] = [];
  // flats already announced in an earlier post can still become offers, but are not posted again
  for (const x of scored) if (!x.old && !seen.has(x.card.id)) { seen.add(x.card.id); album.push(x.card); }
  return { offers, album };
}
/** What clients and Telegram get of a card: no listing text, no internal flags. */
const publicCard = ({ description: _d, collected: _c, suspicious: _s, ...rest }: DigestCard) => rest;

type Deps = { pool: Pool; accountsUrl: string; listingsUrl: string; internalToken: string; quiet: [number, number] | null };

/** One pass: called every minute, does work only in the first tick of each local hour. */
export function startDigest(d: Deps): () => void {
  let lastSlot = '';
  let busy = false;
  const tick = async () => {
    const { hour, slot } = localSlot(Date.now());
    if (slot === lastSlot || busy) return;
    lastSlot = slot;
    busy = true;
    try { await runDigest(d, hour); } catch (err) { log('warn', 'digest failed', { error: String(err) }); } finally { busy = false; }
  };
  const timer = setInterval(tick, 60_000);
  setTimeout(tick, 5000);
  return () => clearInterval(timer);
}

export async function runDigest(d: Deps, hour: number): Promise<number> {
  const { pool } = d;
  const rows = (await pool.query(`SELECT r.account_id, m.request_id, m.listing_id
    FROM radar.match m JOIN radar.request r ON r.id = m.request_id
    WHERE m.notified_at IS NULL AND m.created_at > now() - interval '2 days' AND r.status = 'active'
      AND NOT EXISTS (SELECT 1 FROM radar.digest g WHERE g.account_id = r.account_id AND g.created_at > now() - interval '50 minutes')
    ORDER BY m.created_at DESC LIMIT 20000`)).rows as { account_id: string; request_id: string; listing_id: string; old?: boolean }[];
  // Matches of the last day that were already posted but never offered (e.g. from before auto offers existed,
  // or over the daily limit then): they may still become offers, without a second post.
  const earlier = (await pool.query(`SELECT r.account_id, m.request_id, m.listing_id, true AS old
    FROM radar.match m JOIN radar.request r ON r.id = m.request_id
    WHERE m.notified_at IS NOT NULL AND m.created_at > now() - interval '1 day' AND r.status = 'active'
      AND NOT EXISTS (SELECT 1 FROM radar.offer o WHERE o.request_id = m.request_id AND o.listing_id = m.listing_id)
      AND NOT EXISTS (SELECT 1 FROM radar.digest g WHERE g.account_id = r.account_id AND g.created_at > now() - interval '50 minutes')
    ORDER BY m.created_at DESC LIMIT 5000`)).rows;
  const byAccount = new Map<string, { request_id: string; listing_id: number; old?: boolean }[]>();
  for (const x of [...rows, ...earlier]) {
    const list = byAccount.get(x.account_id) ?? [];
    list.push({ request_id: x.request_id, listing_id: Number(x.listing_id), old: Boolean(x.old) });
    byAccount.set(x.account_id, list);
  }
  let sent = 0;
  for (const [accountId, pairs] of byAccount) {
    try {
      const acc = await callService<{ telegram_id: number; lang: string; notify_mode: string; status: string }>(d.accountsUrl, `/internal/v1/accounts/${accountId}`, { token: d.internalToken });
      const blocked = acc.status !== 'active';
      // offers are made on the client's schedule; with notifications off they only appear in the app
      const due = dueFor(acc.notify_mode, hour, d.quiet);
      if (!blocked && !due) { log('info', 'digest waits for its hour', { account_id: accountId, notify_mode: acc.notify_mode, hour }); continue; }
      const ids = [...new Set(pairs.map(p => p.listing_id))].slice(0, 200);
      const reqIds = [...new Set(pairs.map(p => p.request_id))];
      let offers: ReturnType<typeof plan>['offers'] = [];
      let album: DigestCard[] = [];
      if (!blocked) {
        const cards = (await callService<{ items: DigestCard[] }>(d.listingsUrl, '/internal/v1/listings/lookup', { token: d.internalToken, body: { ids, with_text: true }, lang: acc.lang })).items;
        const reqs = new Map((await pool.query(`SELECT id, rooms, price_min, price_max, owners_only, household, raw_text FROM radar.request WHERE id = ANY($1::uuid[])`, [reqIds])).rows
          .map(r => [r.id as string, r as Req]));
        const offered = new Set((await pool.query(`SELECT request_id, listing_id FROM radar.offer WHERE request_id = ANY($1::uuid[]) AND listing_id = ANY($2::bigint[])`, [reqIds, ids])).rows
          .map(r => `${r.request_id}:${r.listing_id}`));
        const usedToday = new Map((await pool.query(`SELECT request_id, count(*)::int AS n FROM radar.offer WHERE request_id = ANY($1::uuid[]) AND from_kind = 'makon' AND created_at > now() - interval '1 day' GROUP BY 1`, [reqIds])).rows
          .map(r => [r.request_id as string, r.n as number]));
        ({ offers, album } = plan(reqs, pairs, cards, offered, usedToday));
      }
      const notify = !blocked && acc.notify_mode !== 'off' && album.length > 0;
      await tx(pool, async db => {
        for (const o of offers) {
          await db.query(`INSERT INTO radar.offer (id, request_id, from_account_id, from_kind, listing_id, listing_snapshot, message, score)
            VALUES ($1,$2,NULL,'makon',$3,$4,$5,$6) ON CONFLICT DO NOTHING`, [uuidv7(), o.request_id, o.card.id, JSON.stringify(publicCard(o.card)), o.note, o.score]);
        }
        if (notify) {
          const id = uuidv7();
          const shown = album.slice(0, ALBUM_MAX).map(publicCard);
          await db.query(`INSERT INTO radar.digest (id, account_id, telegram_id, total, listings) VALUES ($1,$2,$3,$4,$5)`,
            [id, accountId, acc.telegram_id, album.length, JSON.stringify(shown)]);
          await enqueue(db, 'radar', 'notify.digest', { account_id: accountId, digest_id: id, count: album.length, offers: offers.length, listings: shown });
          sent++;
        }
        const fresh = pairs.filter(p => !p.old);
        if (fresh.length) await db.query(`UPDATE radar.match SET notified_at = now() WHERE request_id = ANY($1::uuid[]) AND listing_id = ANY($2::bigint[]) AND notified_at IS NULL`,
          [reqIds, fresh.map(p => p.listing_id)]);
      });
      log('info', 'radar hour done', { account_id: accountId, notify_mode: acc.notify_mode, status: acc.status, matches: pairs.filter(p => !p.old).length, earlier: pairs.filter(p => p.old).length, album: album.length, offers: offers.length, notified: notify });
    } catch (err) { log('warn', 'digest for account failed', { account_id: accountId, error: String(err) }); }
  }
  if (sent) log('info', 'radar digests queued', { count: sent, hour });
  return sent;
}
