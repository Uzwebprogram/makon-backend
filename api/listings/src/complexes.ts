import type { Pool, PoolClient } from 'pg';
import { Fail } from '../../lib/errors.ts';
import { audit, csv, ok, staff, type Router } from '../../lib/http.ts';
import { bool, idParam, int, num, oneOf, only, qStr, reqStr, str, strList } from '../../lib/valid.ts';

/**
 * Новостройки и ЖК: a reference list staff maintain (by hand or CSV import). A listing gets complex_id when
 * the post text names the complex or one of its aliases; the admin can also relink all listings at once.
 */
const S = 'listings';
const STAGES = ['project', 'pit', 'building', 'done'] as const;
const FIELDS = ['name', 'developer', 'district_id', 'address', 'lat', 'lng', 'stage', 'completion', 'floors', 'flats_total', 'price_m2_usd', 'aliases', 'photo', 'website', 'source', 'partner', 'note', 'active'];

const norm = (s: string) => ' ' + s.toLowerCase().replace(/ё/g, 'е').replace(/[‘’ʻʼ`'"«»]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim() + ' ';

let cache: { at: number; items: { id: number; keys: string[] }[] } | null = null;
async function matchers(db: Pool | PoolClient) {
  if (cache && Date.now() - cache.at < 60_000) return cache.items;
  const rows = (await db.query(`SELECT id, name, aliases FROM listings.complex WHERE active`)).rows;
  const items = rows.map(r => ({ id: Number(r.id), keys: [r.name, ...(r.aliases ?? [])].map((k: string) => norm(k)).filter((k: string) => k.trim().length >= 4) }));
  cache = { at: Date.now(), items };
  return items;
}

/** The complex named in a post, if any (longest matching name wins). */
export async function findComplex(db: Pool | PoolClient, text: string): Promise<number | null> {
  const t = norm(text);
  let best: { id: number; len: number } | null = null;
  for (const m of await matchers(db)) for (const k of m.keys) if (t.includes(k) && (!best || k.length > best.len)) best = { id: m.id, len: k.length };
  return best?.id ?? null;
}

function values(b: Record<string, unknown>, partial: boolean) {
  return {
    name: partial ? str(b, 'name', { max: 120, optional: true }) : reqStr(b, 'name', { max: 120 }),
    developer: str(b, 'developer', { max: 120, optional: true }),
    district_id: int(b, 'district_id', { min: 1, max: 1000, optional: true }),
    address: str(b, 'address', { max: 200, optional: true }),
    lat: num(b, 'lat', { min: -90, max: 90, optional: true }), lng: num(b, 'lng', { min: -180, max: 180, optional: true }),
    stage: oneOf(b, 'stage', STAGES, true), completion: str(b, 'completion', { max: 40, optional: true }),
    floors: int(b, 'floors', { min: 1, max: 100, optional: true }), flats_total: int(b, 'flats_total', { min: 0, max: 100000, optional: true }),
    price_m2_usd: int(b, 'price_m2_usd', { min: 1, max: 100000, optional: true }),
    aliases: strList(b, 'aliases', { maxItems: 20, max: 80, optional: true }),
    photo: str(b, 'photo', { max: 500, optional: true }), website: str(b, 'website', { max: 300, optional: true }),
    source: oneOf(b, 'source', ['manual', 'partner', 'import'] as const, true), partner: bool(b, 'partner', true),
    note: str(b, 'note', { max: 1000, optional: true }), active: bool(b, 'active', true),
  };
}

const LIST_SQL = `SELECT c.*, d.name_ru AS district,
    (SELECT count(*)::int FROM listings.listing l WHERE l.complex_id = c.id AND l.status = 'active') AS active_listings,
    (SELECT round(percentile_cont(0.5) WITHIN GROUP (ORDER BY l.price_usd))::int FROM listings.listing l WHERE l.complex_id = c.id AND l.status = 'active' AND l.deal = 'rent') AS median_rent,
    (SELECT round(percentile_cont(0.5) WITHIN GROUP (ORDER BY l.price_usd / nullif(l.area, 0)))::int FROM listings.listing l WHERE l.complex_id = c.id AND l.status = 'active' AND l.deal = 'rent' AND l.area > 0) AS rent_per_m2
  FROM listings.complex c LEFT JOIN listings.district d ON d.id = c.district_id`;
const fix = (x: Record<string, any>) => ({ ...x, id: Number(x.id) });

export function registerComplexes(r: Router, pool: Pool) {
  r.get('/v1/admin/complexes', async c => {
    staff(c.who, ['MODERATOR', 'ANALYST']);
    const q = qStr(c.query, 'q', 80);
    const rows = (await pool.query(`${LIST_SQL} WHERE ($1::text IS NULL OR lower(c.name || ' ' || c.developer) LIKE '%' || lower($1) || '%') ORDER BY c.active DESC, active_listings DESC, c.name`, [q ?? null])).rows;
    const t = (await pool.query(`SELECT count(*)::int AS complexes, count(DISTINCT nullif(developer, ''))::int AS developers,
        count(*) FILTER (WHERE partner)::int AS partners,
        (SELECT count(*)::int FROM listings.listing WHERE complex_id IS NOT NULL AND status = 'active') AS linked_listings,
        round(percentile_cont(0.5) WITHIN GROUP (ORDER BY price_m2_usd))::int AS median_m2
      FROM listings.complex WHERE active`)).rows[0];
    const stages = Object.fromEntries((await pool.query(`SELECT stage, count(*)::int AS n FROM listings.complex WHERE active GROUP BY 1`)).rows.map(x => [x.stage, x.n]));
    return ok({ items: rows.map(fix), totals: t, stages });
  });

  r.get('/v1/admin/complexes/:id', async c => {
    staff(c.who, ['MODERATOR', 'ANALYST']);
    const id = idParam(c.params.id);
    const row = (await pool.query(`${LIST_SQL} WHERE c.id = $1`, [id])).rows[0];
    if (!row) throw new Fail('NOT_FOUND');
    const listings = (await pool.query(`SELECT id, rooms, area, floor, price_usd, owner_kind, status, first_seen_at FROM listings.listing WHERE complex_id = $1 ORDER BY first_seen_at DESC LIMIT 50`, [id])).rows;
    return ok({ ...fix(row), listings: listings.map(fix) });
  });

  /**
   * Complexes from a site parser (uysot.uz). Matched by name: a new name is added (source 'import'); a known one
   * only gets empty fields filled, and the price per m² refreshed when the entry itself came from an import.
   */
  r.post('/internal/v1/complexes/import', async c => {
    const b = await c.json();
    const items = Array.isArray(b.items) ? (b.items as Record<string, unknown>[]).slice(0, 200) : [];
    let created = 0, updated = 0, failed = 0;
    for (const it of items) {
      try {
        const v = values({ ...it, source: 'import' }, false);
        const row = (await pool.query(`INSERT INTO listings.complex (name, developer, district_id, address, lat, lng, stage, completion, price_m2_usd, aliases, photo, website, source, note)
            VALUES ($1, coalesce($2, ''), $3, $4, $5, $6, coalesce($7, 'building'), $8, $9, coalesce($10::text[], '{}'), $11, $12, 'import', $13)
          ON CONFLICT ((lower(name))) DO UPDATE SET
            developer = CASE WHEN complex.developer = '' THEN EXCLUDED.developer ELSE complex.developer END,
            district_id = coalesce(complex.district_id, EXCLUDED.district_id), address = coalesce(complex.address, EXCLUDED.address),
            lat = coalesce(complex.lat, EXCLUDED.lat), lng = coalesce(complex.lng, EXCLUDED.lng),
            photo = coalesce(complex.photo, EXCLUDED.photo), website = coalesce(complex.website, EXCLUDED.website),
            price_m2_usd = CASE WHEN complex.source = 'import' THEN coalesce(EXCLUDED.price_m2_usd, complex.price_m2_usd) ELSE coalesce(complex.price_m2_usd, EXCLUDED.price_m2_usd) END,
            updated_at = now()
          RETURNING (xmax = 0) AS inserted`,
          [v.name, v.developer ?? null, v.district_id ?? null, v.address ?? null, v.lat ?? null, v.lng ?? null, v.stage ?? null, v.completion ?? null,
            v.price_m2_usd ?? null, v.aliases ?? null, v.photo ?? null, v.website ?? null, v.note ?? null])).rows[0];
        if (row.inserted) created++; else updated++;
      } catch { failed++; }
    }
    cache = null;
    return ok({ created, updated, failed });
  });

  r.post('/v1/admin/complexes', async c => {
    staff(c.who, ['MODERATOR', 'ANALYST']);
    const b = await c.json();
    only(b, FIELDS);
    const v = values(b, false);
    const row = (await pool.query(`INSERT INTO listings.complex (name, developer, district_id, address, lat, lng, stage, completion, floors, flats_total, price_m2_usd, aliases, photo, website, source, partner, note, active)
      VALUES ($1, coalesce($2, ''), $3, $4, $5, $6, coalesce($7, 'building'), $8, $9, $10, $11, coalesce($12::text[], '{}'), $13, $14, coalesce($15, 'manual'), coalesce($16, false), $17, coalesce($18, true)) RETURNING id`,
      [v.name, v.developer ?? null, v.district_id ?? null, v.address ?? null, v.lat ?? null, v.lng ?? null, v.stage ?? null, v.completion ?? null, v.floors ?? null, v.flats_total ?? null,
        v.price_m2_usd ?? null, v.aliases ?? null, v.photo ?? null, v.website ?? null, v.source ?? null, v.partner ?? null, v.note ?? null, v.active ?? null])).rows[0];
    cache = null;
    await audit(pool, S, c, 'complex.create', 'complex', row.id, { name: v.name });
    return ok({ id: Number(row.id) }, 201);
  });

  r.patch('/v1/admin/complexes/:id', async c => {
    staff(c.who, ['MODERATOR', 'ANALYST']);
    const id = idParam(c.params.id);
    const b = await c.json();
    only(b, FIELDS);
    const v = values(b, true) as Record<string, unknown>;
    const keys = Object.keys(b).filter(k => FIELDS.includes(k));
    if (!keys.length) throw new Fail('VALIDATION_ERROR', { field: 'body' });
    const sets = keys.map((k, i) => `${k} = $${i + 2}`).join(', ');
    const row = (await pool.query(`UPDATE listings.complex SET ${sets}, updated_at = now() WHERE id = $1 RETURNING id`, [id, ...keys.map(k => v[k] ?? (k === 'developer' ? '' : k === 'aliases' ? [] : null))])).rows[0];
    if (!row) throw new Fail('NOT_FOUND');
    cache = null;
    await audit(pool, S, c, 'complex.edit', 'complex', id, b);
    return ok({ id });
  });

  /** CSV import (semicolon or comma separated, header row with column names as in the export). Upserts by name. */
  r.post('/v1/admin/complexes/import', async c => {
    staff(c.who, ['MODERATOR', 'ANALYST']);
    const b = await c.json();
    only(b, ['csv']);
    const text = reqStr(b, 'csv', { max: 2_000_000 });
    const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter(l => l.trim());
    if (lines.length < 2) throw new Fail('VALIDATION_ERROR', { field: 'csv', reason: 'empty' });
    const sep = lines[0].includes(';') ? ';' : ',';
    const split = (l: string) => { const out: string[] = []; let cur = '', q = false; for (const ch of l) { if (ch === '"') q = !q; else if (ch === sep && !q) { out.push(cur); cur = ''; } else cur += ch; } out.push(cur); return out.map(s => s.trim()); };
    const head = split(lines[0]).map(h => h.toLowerCase());
    const col = (row: string[], ...names: string[]) => { for (const n of names) { const i = head.indexOf(n); if (i >= 0 && row[i]) return row[i]; } return null; };
    const districts = (await pool.query(`SELECT id, name_ru, name_uz, slug FROM listings.district`)).rows.map(x => ({ id: x.id, ru: String(x.name_ru).toLowerCase(), uz: String(x.name_uz).toLowerCase(), slug: x.slug }));
    let created = 0, updated = 0;
    const errors: string[] = [];
    for (const [n, line] of lines.slice(1).entries()) {
      const row = split(line);
      const name = col(row, 'name', 'жк', 'название');
      if (!name) { errors.push(`строка ${n + 2}: нет названия`); continue; }
      const dName = col(row, 'district', 'район')?.toLowerCase();
      const d = dName ? districts.find(x => x.ru === dName || x.uz === dName || x.slug === dName) : undefined;
      const stageRaw = col(row, 'stage', 'стадия')?.toLowerCase() ?? '';
      const stage = ({ сдан: 'done', done: 'done', строится: 'building', building: 'building', котлован: 'pit', pit: 'pit', проект: 'project', project: 'project' } as Record<string, string>)[stageRaw] ?? 'building';
      const intOf = (s: string | null) => (s && /^\d+$/.test(s.replace(/\s/g, '')) ? Number(s.replace(/\s/g, '')) : null);
      const res = await pool.query(`INSERT INTO listings.complex (name, developer, district_id, address, stage, completion, floors, flats_total, price_m2_usd, aliases, website, source)
        VALUES ($1, coalesce($2, ''), $3, $4, $5, $6, $7, $8, $9, $10, $11, 'import')
        ON CONFLICT (lower(name)) DO UPDATE SET developer = coalesce(nullif(excluded.developer, ''), listings.complex.developer), district_id = coalesce(excluded.district_id, listings.complex.district_id),
          address = coalesce(excluded.address, listings.complex.address), stage = excluded.stage, completion = coalesce(excluded.completion, listings.complex.completion),
          floors = coalesce(excluded.floors, listings.complex.floors), flats_total = coalesce(excluded.flats_total, listings.complex.flats_total),
          price_m2_usd = coalesce(excluded.price_m2_usd, listings.complex.price_m2_usd), website = coalesce(excluded.website, listings.complex.website), updated_at = now()
        RETURNING (xmax = 0) AS inserted`,
        [name.slice(0, 120), col(row, 'developer', 'застройщик')?.slice(0, 120) ?? null, d?.id ?? null, col(row, 'address', 'адрес')?.slice(0, 200) ?? null, stage,
          col(row, 'completion', 'сдача')?.slice(0, 40) ?? null, intOf(col(row, 'floors', 'этажность')), intOf(col(row, 'flats_total', 'квартир')), intOf(col(row, 'price_m2_usd', '$/м²', 'цена м2')),
          (col(row, 'aliases', 'другие названия') ?? '').split(/[|,]/).map(s => s.trim()).filter(Boolean).slice(0, 20), col(row, 'website', 'сайт')?.slice(0, 300) ?? null]);
      if (res.rows[0].inserted) created++; else updated++;
    }
    cache = null;
    await audit(pool, S, c, 'complex.import', 'complex', 0, { created, updated, errors: errors.length });
    return ok({ created, updated, errors: errors.slice(0, 20) });
  });

  /** Re-runs name matching over all active listings (after adding complexes or aliases). */
  r.post('/v1/admin/complexes/relink', async c => {
    staff(c.who, ['MODERATOR', 'ANALYST']);
    cache = null;
    const rows = (await pool.query(`SELECT l.id, l.complex_id, l.description || ' ' || coalesce(l.landmark, '') || ' ' || coalesce((SELECT string_agg(p.text, ' ') FROM listings.post p WHERE p.listing_id = l.id), '') AS text
      FROM listings.listing l WHERE l.status = 'active'`)).rows;
    let linked = 0;
    for (const x of rows) {
      const id = await findComplex(pool, x.text);
      if (id !== (x.complex_id === null ? null : Number(x.complex_id))) { await pool.query(`UPDATE listings.listing SET complex_id = $2 WHERE id = $1`, [x.id, id]); if (id) linked++; }
    }
    await audit(pool, S, c, 'complex.relink', 'complex', 0, { checked: rows.length, linked });
    return ok({ checked: rows.length, linked });
  });

  r.get('/v1/admin/export/complexes.csv', async c => {
    staff(c.who, ['MODERATOR', 'ANALYST']);
    const rows = (await pool.query(`${LIST_SQL} ORDER BY c.name`)).rows.map(x => ({ ...x, aliases: (x.aliases ?? []).join(' | ') }));
    return csv('makon-complexes.csv', [['name', 'name'], ['developer', 'developer'], ['district', 'district'], ['address', 'address'], ['stage', 'stage', { done: 'сдан', building: 'строится', pit: 'котлован', project: 'проект' }], ['completion', 'completion'],
      ['floors', 'floors'], ['flats_total', 'flats_total'], ['price_m2_usd', 'price_m2_usd'], ['aliases', 'aliases'], ['website', 'website'],
      ['active_listings', 'active_listings'], ['median_rent', 'median_rent'], ['rent_per_m2', 'rent_per_m2']], rows);
  });
}
