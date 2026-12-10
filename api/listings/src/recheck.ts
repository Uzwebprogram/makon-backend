import type { Pool, PoolClient } from 'pg';
import { Fail } from '../../lib/errors.ts';
import { ok, tx, type Router } from '../../lib/http.ts';
import { int, qInt, reqStr } from '../../lib/valid.ts';

/**
 * Nightly check of collected listings against their source (the worker in ai/pipeline/pipeline/parsers/recheck.py).
 * The worker lists the listings still in the catalogue with every post they came from, opens each post where the
 * source allows it and reports the posts that are gone (ad removed on the site, Telegram post deleted).
 * A listing is archived ('source_removed') only when every one of its posts is gone: a flat still posted in
 * another channel or site stays. When the same ad shows up again on its site, ingest makes it active again.
 */
export type RecheckListing = { id: number; last_seen_at: string; posts: { source: string; channel: string; message_id: number; url: string | null }[] };

export async function listForRecheck(db: Pool | PoolClient, after: number, limit: number): Promise<RecheckListing[]> {
  const rows = (await db.query(`SELECT l.id, l.last_seen_at,
      json_agg(json_build_object('source', p.source, 'channel', p.channel, 'message_id', p.message_id, 'url', p.url) ORDER BY p.id) AS posts
    FROM listings.listing l JOIN listings.post p ON p.listing_id = l.id AND p.gone_at IS NULL
    WHERE l.id > $1 AND l.author_id IS NULL AND l.status IN ('active', 'hidden') AND l.hidden_reason IS DISTINCT FROM 'deleted'
    GROUP BY l.id ORDER BY l.id LIMIT $2`, [after, limit])).rows;
  return rows.map(r => ({ id: Number(r.id), last_seen_at: new Date(r.last_seen_at).toISOString(),
    posts: r.posts.map((p: Record<string, unknown>) => ({ ...p, message_id: Number(p.message_id) })) }));
}

/** Marks the given posts gone; archives the listing when none of its posts is left. Returns whether it was archived. */
export async function markGone(db: PoolClient, listingId: number, posts: { channel: string; message_id: number }[]): Promise<{ archived: boolean }> {
  for (const p of posts) {
    await db.query(`UPDATE listings.post SET gone_at = coalesce(gone_at, now()) WHERE listing_id = $1 AND channel = $2 AND message_id = $3`, [listingId, p.channel, p.message_id]);
  }
  const left = Number((await db.query(`SELECT count(*) FROM listings.post WHERE listing_id = $1 AND gone_at IS NULL`, [listingId])).rows[0].count);
  if (left > 0) return { archived: false };
  const row = (await db.query(`UPDATE listings.listing SET status = 'archived', hidden_reason = 'source_removed', updated_at = now()
    WHERE id = $1 AND author_id IS NULL AND status IN ('active', 'hidden') RETURNING id`, [listingId])).rows[0];
  return { archived: Boolean(row) };
}

export function registerRecheck(r: Router, pool: Pool): void {
  r.get('/internal/v1/recheck/listings', async c => {
    const after = qInt(c.query, 'after', 0, 1e12) ?? 0;
    const limit = qInt(c.query, 'limit', 1, 500) ?? 200;
    return ok({ items: await listForRecheck(pool, after, limit) });
  });

  r.post('/internal/v1/recheck/gone', async c => {
    const b = await c.json();
    const listingId = int(b, 'listing_id', { min: 1 })!;
    if (!Array.isArray(b.posts) || !b.posts.length || b.posts.length > 50) throw new Fail('VALIDATION_ERROR', { field: 'posts' });
    const posts = (b.posts as Record<string, unknown>[]).map(p => ({ channel: reqStr(p, 'channel', { max: 64 }), message_id: int(p, 'message_id', { min: 1 })! }));
    return ok(await tx(pool, db => markGone(db, listingId, posts)));
  });
}
