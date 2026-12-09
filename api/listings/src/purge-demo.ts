// Removes the demo catalogue written by seed.ts (posts of the fake demo channels and their listings).
// Run once on installs that were started with demo data. Idempotent.
import pg from 'pg';
import { tx } from '../../lib/http.ts';
import { recompute } from './market.ts';

const DEMO_CHANNELS = ['@uylar_toshkent', '@arenda_tashkent', '@kvartira_chilonzor', '@toshkent_uylar', '@arzon_kvartira', '@kvartira_uz'];
const pool = new pg.Pool();
await tx(pool, async db => {
  const ids = (await db.query(`SELECT DISTINCT listing_id FROM listings.post WHERE channel = ANY($1)`, [DEMO_CHANNELS])).rows.map(r => Number(r.listing_id));
  if (ids.length) {
    for (const t of ['contact_reveal', 'favorite', 'report', 'post']) await db.query(`DELETE FROM listings.${t} WHERE listing_id = ANY($1)`, [ids]);
    await db.query(`DELETE FROM listings.duplicate_candidate WHERE listing_a = ANY($1) OR listing_b = ANY($1)`, [ids]);
    await db.query(`DELETE FROM listings.listing WHERE id = ANY($1)`, [ids]);
    await recompute(db);
  }
  console.log(JSON.stringify({ level: 'info', msg: 'demo listings removed', listings: ids.length }));
});
await pool.end();
