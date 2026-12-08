// Demo sources and pipeline runs for local development. Idempotent.
import pg from 'pg';

const pool = new pg.Pool();
const SOURCES = [
  ['@uylar_toshkent', 'Uylar Toshkent', 'uz'], ['@arenda_tashkent', 'Аренда Ташкент', 'ru'], ['@kvartira_chilonzor', 'Kvartira Chilonzor', 'mixed'],
  ['@toshkent_uylar', 'Toshkent uylar', 'uz'], ['@arzon_kvartira', 'Arzon kvartira', 'mixed'], ['@kvartira_uz', 'Kvartira UZ', 'ru'],
];
for (const [handle, title, lang] of SOURCES) {
  await pool.query(`INSERT INTO operations.source (handle, title, lang, added_by) VALUES ($1, $2, $3, 'seed') ON CONFLICT (handle) DO NOTHING`, [handle, title, lang]);
}
const has = Number((await pool.query(`SELECT count(*) FROM operations.pipeline_run`)).rows[0].count);
if (!has) {
  const ids = (await pool.query(`SELECT id FROM operations.source ORDER BY id`)).rows.map(r => Number(r.id));
  for (let h = 48; h >= 1; h -= 2) {
    for (const id of ids) {
      const posts = 3 + ((id * 7 + h) % 9);
      const skipped = Math.floor(posts * 0.3);
      const created = Math.max(0, posts - skipped - ((id + h) % 3));
      await pool.query(`INSERT INTO operations.pipeline_run (source_id, started_at, finished_at, posts_in, skipped, listings_created, reposts, errors, status)
        VALUES ($1, now() - make_interval(hours => $2), now() - make_interval(hours => $2) + interval '40 seconds', $3, $4, $5, $6, $7, $8)`,
        [id, h, posts, skipped, created, posts - skipped - created, h % 17 === 0 ? 1 : 0, h % 17 === 0 ? 'partial' : 'ok']);
    }
  }
}
await pool.query(`INSERT INTO operations.ticket (account_id, topic, subject) SELECT '00000000-0000-7000-8000-000000000001', 'listing', 'Квартира уже сдана, а объявление висит'
  WHERE NOT EXISTS (SELECT 1 FROM operations.ticket)`);
await pool.query(`INSERT INTO operations.ticket_message (ticket_id, author, author_id, body) SELECT t.id, 'client', t.account_id::text, 'Позвонил по объявлению в Юнусабаде, хозяин сказал что уже сдал.'
  FROM operations.ticket t WHERE NOT EXISTS (SELECT 1 FROM operations.ticket_message)`);
console.log(JSON.stringify({ level: 'info', msg: 'seeded operations' }));
await pool.end();
