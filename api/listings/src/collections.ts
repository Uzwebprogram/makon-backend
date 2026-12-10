import { clientPhoto } from '../../lib/imgtoken.ts';
import type { Pool } from 'pg';
import { Fail, type Lang } from '../../lib/errors.ts';
import { audit, ok, staff, tx, type Router } from '../../lib/http.ts';
import { bool, idParam, int, oneOf, only, qOne, reqStr, str, strList } from '../../lib/valid.ts';

/**
 * Подборки и баннеры. A collection is a saved feed query ("district_in=3&rooms_in=2&price_max=600"), so the
 * mini-app opens it with the normal feed and it never goes stale. Banners sit on top of the feed (or map,
 * radar); one can target a variant of an A/B experiment, and its views and clicks are counted per day.
 */
const S = 'listings';
const K = ['MARKETER'];
const QUERY_KEYS = new Set(['rooms', 'rooms_in', 'rooms_plus', 'district', 'district_in', 'price_min', 'price_max', 'owners_only', 'pick', 'sort', 'complex']);

function cleanQuery(raw: string | undefined): string {
  const q = new URLSearchParams((raw ?? '').replace(/^\?/, ''));
  for (const k of [...q.keys()]) if (!QUERY_KEYS.has(k)) throw new Fail('VALIDATION_ERROR', { field: 'query', reason: 'unknown_key', key: k });
  return q.toString();
}
const t = (row: Record<string, any>, f: string, lang: Lang) => row[`${f}_${lang}`] || row[`${f}_ru`] || null;

function collectionValues(b: Record<string, unknown>, partial: boolean) {
  return {
    slug: partial ? str(b, 'slug', { max: 60, optional: true, pattern: /^[a-z0-9-]{2,60}$/ }) : reqStr(b, 'slug', { max: 60, pattern: /^[a-z0-9-]{2,60}$/ }),
    title_ru: partial ? str(b, 'title_ru', { max: 80, optional: true }) : reqStr(b, 'title_ru', { max: 80 }),
    title_uz: str(b, 'title_uz', { max: 80, optional: true }), title_en: str(b, 'title_en', { max: 80, optional: true }),
    subtitle_ru: str(b, 'subtitle_ru', { max: 160, optional: true }), subtitle_uz: str(b, 'subtitle_uz', { max: 160, optional: true }), subtitle_en: str(b, 'subtitle_en', { max: 160, optional: true }),
    query: b.query === undefined ? undefined : cleanQuery(str(b, 'query', { max: 500, optional: true })),
    cover: str(b, 'cover', { max: 500, optional: true, pattern: /^https:\/\// }),
    sort: int(b, 'sort', { min: 0, max: 1000, optional: true }), active: bool(b, 'active', true),
  };
}
function bannerValues(b: Record<string, unknown>, partial: boolean) {
  return {
    title_ru: partial ? str(b, 'title_ru', { max: 80, optional: true }) : reqStr(b, 'title_ru', { max: 80 }),
    title_uz: str(b, 'title_uz', { max: 80, optional: true }), title_en: str(b, 'title_en', { max: 80, optional: true }),
    text_ru: str(b, 'text_ru', { max: 200, optional: true }), text_uz: str(b, 'text_uz', { max: 200, optional: true }), text_en: str(b, 'text_en', { max: 200, optional: true }),
    image: str(b, 'image', { max: 500, optional: true, pattern: /^https:\/\// }),
    action: oneOf(b, 'action', ['none', 'collection', 'path', 'url'] as const, true),
    target: str(b, 'target', { max: 300, optional: true }),
    placement: oneOf(b, 'placement', ['feed', 'map', 'radar'] as const, true),
    langs: strList(b, 'langs', { maxItems: 3, optional: true })?.filter(x => ['uz', 'ru', 'en'].includes(x)),
    starts_at: str(b, 'starts_at', { max: 40, optional: true }), ends_at: str(b, 'ends_at', { max: 40, optional: true }),
    experiment: str(b, 'experiment', { max: 40, optional: true, pattern: /^[a-z0-9_]*$/ }), variant: str(b, 'variant', { max: 20, optional: true, pattern: /^[a-z0-9_]*$/ }),
    sort: int(b, 'sort', { min: 0, max: 1000, optional: true }), active: bool(b, 'active', true),
  };
}
const COLL_FIELDS = ['slug', 'title_ru', 'title_uz', 'title_en', 'subtitle_ru', 'subtitle_uz', 'subtitle_en', 'query', 'cover', 'sort', 'active'];
const BANNER_FIELDS = ['title_ru', 'title_uz', 'title_en', 'text_ru', 'text_uz', 'text_en', 'image', 'action', 'target', 'placement', 'langs', 'starts_at', 'ends_at', 'experiment', 'variant', 'sort', 'active'];
const NULLABLE = new Set(['title_uz', 'title_en', 'subtitle_ru', 'subtitle_uz', 'subtitle_en', 'cover', 'text_ru', 'text_uz', 'text_en', 'image', 'target', 'starts_at', 'ends_at', 'experiment', 'variant']);

/** UPDATE ... SET for the fields present in the body; empty strings clear nullable columns. */
function setClause(b: Record<string, unknown>, v: Record<string, unknown>, fields: string[]) {
  const sets: string[] = [], args: unknown[] = [];
  for (const f of fields) {
    if (!(f in b)) continue;
    let val = v[f];
    if (NULLABLE.has(f) && (val === '' || val === undefined || b[f] === null)) val = null;
    if (val === undefined) continue;
    args.push(f === 'langs' ? val : val);
    sets.push(`${f} = $${args.length}`);
  }
  return { sets, args };
}

function checkBanner(v: ReturnType<typeof bannerValues>) {
  if (v.action && v.action !== 'none' && !v.target) throw new Fail('VALIDATION_ERROR', { field: 'target', reason: 'required' });
  if (v.action === 'url' && v.target && !/^https:\/\//.test(v.target)) throw new Fail('VALIDATION_ERROR', { field: 'target', reason: 'https' });
  if (v.action === 'path' && v.target && !/^[a-z0-9/_-]+$/.test(v.target)) throw new Fail('VALIDATION_ERROR', { field: 'target' });
  for (const f of ['starts_at', 'ends_at'] as const) if (v[f] && Number.isNaN(Date.parse(v[f]!))) throw new Fail('VALIDATION_ERROR', { field: f });
  if (v.starts_at && v.ends_at && Date.parse(v.ends_at) < Date.parse(v.starts_at)) throw new Fail('VALIDATION_ERROR', { field: 'ends_at', reason: 'before_start' });
  if (Boolean(v.experiment) !== Boolean(v.variant) && (v.experiment !== undefined || v.variant !== undefined)) throw new Fail('VALIDATION_ERROR', { field: 'variant', reason: 'experiment_and_variant_together' });
}

export function registerCollections(r: Router, pool: Pool, countFeed: (query: string) => Promise<number>) {
  // mini-app ---------------------------------------------------------------------------------------
  r.get('/v1/collections', async c => {
    const rows = (await pool.query(`SELECT * FROM listings.collection WHERE active ORDER BY sort, id`)).rows;
    const items = await Promise.all(rows.map(async x => ({
      id: Number(x.id), slug: x.slug, title: t(x, 'title', c.lang), subtitle: t(x, 'subtitle', c.lang), query: x.query, cover: clientPhoto(x.cover), count: await countFeed(x.query),
    })));
    return ok({ items: items.filter(x => x.count > 0) });
  });
  r.post('/v1/collections/:slug/open', async c => {
    await pool.query(`UPDATE listings.collection SET opens = opens + 1 WHERE slug = $1`, [c.params.slug]);
    return ok({ ok: true });
  });

  r.get('/v1/banners', async c => {
    const placement = qOne(c.query, 'placement', ['feed', 'map', 'radar'] as const) ?? 'feed';
    const rows = (await pool.query(`SELECT b.*, col.slug AS collection_slug, col.query AS collection_query FROM listings.banner b
      LEFT JOIN listings.collection col ON b.action = 'collection' AND col.slug = b.target
      WHERE b.active AND b.placement = $1 AND $2 = ANY(b.langs) AND (b.starts_at IS NULL OR b.starts_at <= now()) AND (b.ends_at IS NULL OR b.ends_at > now())
      ORDER BY b.sort, b.id DESC LIMIT 10`, [placement, c.lang])).rows;
    return ok({
      items: rows.map(x => ({
        id: Number(x.id), title: t(x, 'title', c.lang), text: t(x, 'text', c.lang), image: clientPhoto(x.image), action: x.action, target: x.target,
        collection: x.collection_slug ? { slug: x.collection_slug, query: x.collection_query, title: null } : null,
        experiment: x.experiment, variant: x.variant,
      })),
    });
  });
  for (const kind of ['view', 'click'] as const) {
    r.post(`/v1/banners/:id/${kind}`, async c => {
      const id = idParam(c.params.id);
      await pool.query(`INSERT INTO listings.banner_stat (banner_id, ${kind}s) SELECT id, 1 FROM listings.banner WHERE id = $1
        ON CONFLICT (banner_id, day) DO UPDATE SET ${kind}s = listings.banner_stat.${kind}s + 1`, [id]);
      return ok({ ok: true });
    });
  }

  // admin: collections -----------------------------------------------------------------------------
  r.get('/v1/admin/collections', async c => {
    staff(c.who, K.concat('ANALYST', 'MODERATOR'));
    const rows = (await pool.query(`SELECT * FROM listings.collection ORDER BY sort, id`)).rows;
    return ok({ items: await Promise.all(rows.map(async x => ({ ...x, id: Number(x.id), count: await countFeed(x.query) }))) });
  });
  r.post('/v1/admin/collections/preview', async c => {
    staff(c.who, K);
    const b = await c.json();
    return ok({ count: await countFeed(cleanQuery(str(b, 'query', { max: 500, optional: true }))) });
  });
  r.post('/v1/admin/collections', async c => {
    staff(c.who, K);
    const b = await c.json();
    only(b, COLL_FIELDS);
    const v = collectionValues(b, false);
    return tx(pool, async db => {
      const row = (await db.query(`INSERT INTO listings.collection (slug, title_ru, title_uz, title_en, subtitle_ru, subtitle_uz, subtitle_en, query, cover, sort, active, created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,coalesce($8,''),$9,coalesce($10,0),coalesce($11,true),$12) ON CONFLICT (slug) DO NOTHING RETURNING id`,
        [v.slug, v.title_ru, v.title_uz || null, v.title_en || null, v.subtitle_ru || null, v.subtitle_uz || null, v.subtitle_en || null, v.query ?? null, v.cover || null, v.sort ?? null, v.active ?? null, c.who.staffId])).rows[0];
      if (!row) throw new Fail('ALREADY_EXISTS');
      await audit(db, S, c, 'collection.create', 'collection', row.id, { slug: v.slug, query: v.query });
      return ok({ id: Number(row.id) }, 201);
    });
  });
  r.patch('/v1/admin/collections/:id', async c => {
    staff(c.who, K);
    const id = idParam(c.params.id);
    const b = await c.json();
    only(b, COLL_FIELDS);
    const v = collectionValues(b, true);
    const { sets, args } = setClause(b, v, COLL_FIELDS);
    if (!sets.length) return ok({ id });
    return tx(pool, async db => {
      args.push(id);
      const u = await db.query(`UPDATE listings.collection SET ${sets.join(', ')}, updated_at = now() WHERE id = $${args.length}`, args);
      if (!u.rowCount) throw new Fail('NOT_FOUND');
      await audit(db, S, c, 'collection.update', 'collection', id, { fields: Object.keys(b) });
      return ok({ id });
    });
  });

  // admin: banners ---------------------------------------------------------------------------------
  r.get('/v1/admin/banners', async c => {
    staff(c.who, K.concat('ANALYST'));
    const rows = (await pool.query(`SELECT b.*, coalesce(sum(s.views), 0)::int AS views, coalesce(sum(s.clicks), 0)::int AS clicks,
        coalesce(sum(s.views) FILTER (WHERE s.day > current_date - 7), 0)::int AS views_7d, coalesce(sum(s.clicks) FILTER (WHERE s.day > current_date - 7), 0)::int AS clicks_7d
      FROM listings.banner b LEFT JOIN listings.banner_stat s ON s.banner_id = b.id GROUP BY b.id ORDER BY b.active DESC, b.sort, b.id DESC`)).rows;
    const daily = (await pool.query(`SELECT to_char(d, 'YYYY-MM-DD') AS day, coalesce(sum(s.views), 0)::int AS views, coalesce(sum(s.clicks), 0)::int AS clicks
      FROM (SELECT generate_series(current_date - 29, current_date, interval '1 day')::date AS d) g LEFT JOIN listings.banner_stat s ON s.day = g.d GROUP BY g.d ORDER BY g.d`)).rows;
    return ok({ items: rows.map(x => ({ ...x, id: Number(x.id), ctr: x.views ? Math.round(x.clicks / x.views * 1000) / 10 : null })), daily });
  });
  r.post('/v1/admin/banners', async c => {
    staff(c.who, K);
    const b = await c.json();
    only(b, BANNER_FIELDS);
    const v = bannerValues(b, false);
    checkBanner(v);
    return tx(pool, async db => {
      const row = (await db.query(`INSERT INTO listings.banner (title_ru, title_uz, title_en, text_ru, text_uz, text_en, image, action, target, placement, langs, starts_at, ends_at, experiment, variant, sort, active, created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,coalesce($8,'none'),$9,coalesce($10,'feed'),coalesce($11,'{uz,ru,en}'::text[]),$12,$13,$14,$15,coalesce($16,0),coalesce($17,true),$18) RETURNING id`,
        [v.title_ru, v.title_uz || null, v.title_en || null, v.text_ru || null, v.text_uz || null, v.text_en || null, v.image || null, v.action ?? null, v.target || null, v.placement ?? null,
          v.langs?.length ? v.langs : null, v.starts_at || null, v.ends_at || null, v.experiment || null, v.variant || null, v.sort ?? null, v.active ?? null, c.who.staffId])).rows[0];
      await audit(db, S, c, 'banner.create', 'banner', row.id, { title: v.title_ru });
      return ok({ id: Number(row.id) }, 201);
    });
  });
  r.patch('/v1/admin/banners/:id', async c => {
    staff(c.who, K);
    const id = idParam(c.params.id);
    const b = await c.json();
    only(b, BANNER_FIELDS);
    const v = bannerValues(b, true);
    checkBanner(v);
    const { sets, args } = setClause(b, v, BANNER_FIELDS);
    if (!sets.length) return ok({ id });
    return tx(pool, async db => {
      args.push(id);
      const u = await db.query(`UPDATE listings.banner SET ${sets.join(', ')} WHERE id = $${args.length}`, args);
      if (!u.rowCount) throw new Fail('NOT_FOUND');
      await audit(db, S, c, 'banner.update', 'banner', id, { fields: Object.keys(b) });
      return ok({ id });
    });
  });
}
