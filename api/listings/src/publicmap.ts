import type { Pool } from 'pg';
import { integer } from '../../lib/env.ts';
import { Fail } from '../../lib/errors.ts';
import { ok, type Router } from '../../lib/http.ts';

/**
 * Public price map (the marketing site, no sign-in): Tashkent cut into ~700 m hexagons, each with the median
 * monthly rent of the flats inside it. Only aggregates ever leave here: no listing, no address, no contact, no
 * exact point. A hexagon is shown only when at least PUBLIC_MAP_MIN_FLATS flats fall in it, so a number is never
 * one person's flat and is steady enough to quote. Districts get the same treatment, as the fallback the site
 * paints where hexagons do not have enough flats yet (most collected posts carry only a district, no point).
 *
 * The grid is shared with the site (makon-mini-app site/src/grid.ts): pointy-top hexagons of radius R_KM around
 * (LAT0, LNG0) in a local km plane, axial coordinates (q, r). Changing any of these constants needs both sides.
 */
export const GRID = { lat0: 41.3, lng0: 69.27, r_km: 0.4 } as const;
const KX = Math.cos((GRID.lat0 * Math.PI) / 180) * 111.32; // km per degree of longitude
const KY = 110.57; // km per degree of latitude
const W = Math.sqrt(3) * GRID.r_km; // width of a hexagon, flat side to flat side: ~693 m

export const MIN_FLATS = integer('PUBLIC_MAP_MIN_FLATS', 5, 3, 1000);
const CACHE_MS = integer('PUBLIC_MAP_CACHE_SECONDS', 600, 10, 86400) * 1000;
// Tashkent and the ring around it; anything outside is a geocoding slip.
const BOX = { s: 41.15, n: 41.48, w: 69.05, e: 69.5 };

/** Hexagon (q, r) holding a point. */
export function hexOf(lat: number, lng: number): [number, number] {
  const x = (lng - GRID.lng0) * KX, y = (lat - GRID.lat0) * KY;
  const fq = (x * Math.sqrt(3) / 3 - y / 3) / GRID.r_km, fr = (y * 2 / 3) / GRID.r_km;
  // cube rounding
  const fs = -fq - fr;
  let q = Math.round(fq), r = Math.round(fr);
  const s = Math.round(fs);
  const dq = Math.abs(q - fq), dr = Math.abs(r - fr), ds = Math.abs(s - fs);
  if (dq > dr && dq > ds) q = -r - s;
  else if (dr > ds) r = -q - s;
  return [q + 0, r + 0]; // + 0 turns -0 into 0
}

/** Centre of hexagon (q, r) as [lat, lng]. */
export function hexCentre(q: number, r: number): [number, number] {
  const x = W * (q + r / 2), y = 1.5 * GRID.r_km * r;
  return [GRID.lat0 + y / KY, GRID.lng0 + x / KX];
}

export function quantile(sorted: number[], p: number): number {
  if (!sorted.length) return NaN;
  const i = (sorted.length - 1) * p, lo = Math.floor(i), hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}

export type Flat = { price: number; rooms: number | null; owner: boolean; district: number | null; lat: number | null; lng: number | null };
export type Filter = { rooms: 0 | 1 | 2 | 3 | 4; owners: boolean };

/** Hexagon and district medians for one filter; groups under the minimum are left out. */
export function aggregate(flats: Flat[], f: Filter, min = MIN_FLATS) {
  const pick = flats.filter(x => (f.rooms === 0 || (f.rooms === 4 ? (x.rooms ?? 0) >= 4 : x.rooms === f.rooms)) && (!f.owners || x.owner));
  const hexes = new Map<string, number[]>();
  const districts = new Map<number, number[]>();
  for (const x of pick) {
    if (x.district != null) (districts.get(x.district) ?? districts.set(x.district, []).get(x.district)!).push(x.price);
    if (x.lat == null || x.lng == null || x.lat < BOX.s || x.lat > BOX.n || x.lng < BOX.w || x.lng > BOX.e) continue;
    const k = hexOf(x.lat, x.lng).join(',');
    (hexes.get(k) ?? hexes.set(k, []).get(k)!).push(x.price);
  }
  const stats = (prices: number[]) => {
    const s = [...prices].sort((a, b) => a - b);
    return { count: s.length, median_usd: Math.round(quantile(s, 0.5)), p25_usd: Math.round(quantile(s, 0.25)), p75_usd: Math.round(quantile(s, 0.75)) };
  };
  const cells = [...hexes].filter(([, p]) => p.length >= min).map(([k, p]) => {
    const [q, r] = k.split(',').map(Number);
    const [lat, lng] = hexCentre(q, r);
    return { q, r, lat: +lat.toFixed(5), lng: +lng.toFixed(5), ...stats(p) };
  }).sort((a, b) => a.r - b.r || a.q - b.q);
  const byDistrict = [...districts].filter(([, p]) => p.length >= min).map(([id, p]) => ({ id, ...stats(p) }));
  const all = pick.map(x => x.price).sort((a, b) => a - b);
  return { total: pick.length, city: all.length >= min ? stats(all) : null, cells, districts: byDistrict };
}

export function parseFilter(q: URLSearchParams): Filter {
  const rooms = q.get('rooms') ?? '0';
  if (!/^[0-4]$/.test(rooms)) throw new Fail('VALIDATION_ERROR', { field: 'rooms' });
  const owners = q.get('owners') ?? '0';
  if (owners !== '0' && owners !== '1') throw new Fail('VALIDATION_ERROR', { field: 'owners' });
  return { rooms: Number(rooms) as Filter['rooms'], owners: owners === '1' };
}

export function registerPublicMap(r: Router, pool: Pool): void {
  type Data = { at: number; rows: Flat[]; districts: Record<string, unknown>[] };
  let flats: Data | null = null;
  let loading: Promise<Data> | null = null;
  const results = new Map<string, { at: number; body: unknown }>();

  const load = async (): Promise<Data> => {
    if (flats && Date.now() - flats.at < CACHE_MS) return flats;
    loading ??= (async () => {
      // Whole flats for rent that a person would actually rent: room shares (price per bed), flats flagged as
      // suspicious and absurd prices stay out. A flat without its own point borrows its complex's point.
      const rows = (await pool.query(`SELECT l.price_usd, l.rooms, l.owner_kind IN ('verified', 'owner') AS owner, l.district_id,
          coalesce(l.lat, c.lat) AS lat, coalesce(l.lng, c.lng) AS lng
        FROM listings.listing l LEFT JOIN listings.complex c ON c.id = l.complex_id
        WHERE l.status = 'active' AND l.deal = 'rent' AND NOT l.shared AND NOT l.suspicious AND l.price_usd BETWEEN 80 AND 20000`)).rows;
      const ds = (await pool.query(`SELECT id, slug, name_ru, name_uz, name_en FROM listings.district WHERE active ORDER BY id`)).rows;
      const next: Data = {
        at: Date.now(), districts: ds,
        rows: rows.map(x => ({ price: Number(x.price_usd), rooms: x.rooms, owner: Boolean(x.owner), district: x.district_id,
          lat: x.lat == null ? null : Number(x.lat), lng: x.lng == null ? null : Number(x.lng) })),
      };
      flats = next;
      results.clear();
      return next;
    })().finally(() => { loading = null; });
    return loading;
  };

  r.get('/v1/public/hex-prices', async c => {
    const f = parseFilter(new URLSearchParams(c.query));
    const data = await load();
    const key = `${f.rooms}:${f.owners ? 1 : 0}`;
    let hit = results.get(key);
    if (!hit || hit.at !== data.at) {
      const agg = aggregate(data.rows, f);
      hit = {
        at: data.at,
        body: {
          updated_at: new Date(data.at).toISOString(), grid: GRID, min_flats: MIN_FLATS, filter: f,
          total: agg.total, city: agg.city, cells: agg.cells,
          // every active district (the site names the empty ones too); figures only where there are enough flats
          districts: data.districts.map(n => {
            const d = agg.districts.find(x => x.id === Number(n.id));
            return { id: Number(n.id), slug: n.slug, name: { ru: n.name_ru, uz: n.name_uz, en: n.name_en },
              count: d?.count ?? null, median_usd: d?.median_usd ?? null, p25_usd: d?.p25_usd ?? null, p75_usd: d?.p75_usd ?? null };
          }),
        },
      };
      results.set(key, hit);
    }
    const age = Math.floor((Date.now() - data.at) / 1000);
    return { ...ok(hit.body), headers: { 'Cache-Control': `public, max-age=${Math.max(30, Math.floor(CACHE_MS / 1000) - age)}` } };
  });
}
