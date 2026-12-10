import type { Pool } from 'pg';
import { uuidv7 } from '../../lib/ids.ts';
import { callService } from '../../lib/internal.ts';
import { log } from '../../lib/log.ts';
import { enqueue } from '../../lib/outbox.ts';
import { tx } from '../../lib/http.ts';

/**
 * Radar digest. Matches are collected and sent at most once an hour as ONE Telegram post per client: an album
 * with one photo per flat and a short text under it. Its "Смотреть" button then sends the flats one by one.
 *
 * Schedule (Tashkent time, UTC+5):
 *  - notify mode "now" (shown as "Каждый час"): at the start of every hour, outside the quiet hours;
 *  - notify mode "digest" ("Утром и вечером"): at 09:00 and 19:00;
 *  - notify mode "off": matches are dropped from the queue, nothing is sent.
 * Quiet hours (default 23:00-08:00) only delay: what piles up at night goes out at 08:00.
 */
export const ALBUM_MAX = 10; // Telegram allows 2-10 photos in one album
const TZ_OFFSET_H = 5;

export type DigestCard = {
  id: number; status?: string; rooms: number; area: number | null; floor: number | null; floors: number | null; price_usd: number;
  district: { name: string | null } | null; landmark: string | null; owner_kind: string; commission_pct: number | null;
  photo: string | null; market: { delta_pct: number | null } | null; suspicious?: boolean;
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
/** Whether a client with this notify mode gets a digest in this hour. */
export function dueFor(mode: string, hour: number, quiet: [number, number] | null): boolean {
  if (mode === 'digest') return hour === 9 || hour === 19;
  if (mode === 'now') return !isQuiet(hour, quiet);
  return false;
}
/** Cards worth sending: still active, not flagged; best price first (furthest below market), then newest. */
export function pickCards(cards: DigestCard[], order: number[]): DigestCard[] {
  const pos = new Map(order.map((id, i) => [id, i]));
  return cards.filter(c => (c.status ?? 'active') === 'active' && !c.suspicious)
    .sort((a, b) => (a.market?.delta_pct ?? 0) - (b.market?.delta_pct ?? 0) || (pos.get(a.id) ?? 0) - (pos.get(b.id) ?? 0));
}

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
  const pending = (await pool.query(`SELECT r.account_id, array_agg(m.listing_id ORDER BY m.created_at DESC) AS ids
    FROM radar.match m JOIN radar.request r ON r.id = m.request_id
    WHERE m.notified_at IS NULL AND m.created_at > now() - interval '2 days'
      AND NOT EXISTS (SELECT 1 FROM radar.digest g WHERE g.account_id = r.account_id AND g.created_at > now() - interval '50 minutes')
    GROUP BY r.account_id LIMIT 5000`)).rows as { account_id: string; ids: string[] }[];
  let sent = 0;
  for (const p of pending) {
    try {
      const acc = await callService<{ telegram_id: number; lang: string; notify_mode: string; status: string }>(d.accountsUrl, `/internal/v1/accounts/${p.account_id}`, { token: d.internalToken });
      const drop = acc.status !== 'active' || acc.notify_mode === 'off';
      if (!drop && !dueFor(acc.notify_mode, hour, d.quiet)) { log('info', 'digest waits for its hour', { account_id: p.account_id, notify_mode: acc.notify_mode, hour }); continue; }
      const ids = [...new Set(p.ids.map(Number))].slice(0, 50);
      if (drop) log('info', 'digest dropped', { account_id: p.account_id, status: acc.status, notify_mode: acc.notify_mode, matches: p.ids.length });
      const cards = drop ? [] : pickCards((await callService<{ items: DigestCard[] }>(d.listingsUrl, '/internal/v1/listings/lookup', { token: d.internalToken, body: { ids }, lang: acc.lang })).items, ids);
      await tx(pool, async db => {
        if (cards.length) {
          const id = uuidv7();
          const shown = cards.slice(0, ALBUM_MAX);
          await db.query(`INSERT INTO radar.digest (id, account_id, telegram_id, total, listings) VALUES ($1,$2,$3,$4,$5)`,
            [id, p.account_id, acc.telegram_id, cards.length, JSON.stringify(shown)]);
          await enqueue(db, 'radar', 'notify.digest', { account_id: p.account_id, digest_id: id, count: cards.length, listings: shown });
          sent++;
          log('info', 'digest queued', { account_id: p.account_id, digest_id: id, matches: p.ids.length, active: cards.length });
        }
        if (!cards.length && !drop) log('info', 'digest empty: matched flats no longer active', { account_id: p.account_id, matches: p.ids.length });
        await db.query(`UPDATE radar.match m SET notified_at = now() FROM radar.request r
          WHERE r.id = m.request_id AND r.account_id = $1 AND m.notified_at IS NULL AND m.listing_id = ANY($2::bigint[])`, [p.account_id, p.ids]);
      });
    } catch (err) { log('warn', 'digest for account failed', { account_id: p.account_id, error: String(err) }); }
  }
  if (sent) log('info', 'radar digests queued', { count: sent, hour });
  return sent;
}
