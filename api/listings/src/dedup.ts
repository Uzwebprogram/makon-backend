/**
 * Is it the same flat? The same flat is often posted on several sites (by the owner and by two or three
 * realtors), with slightly different numbers. Instead of one yes/no rule, every pair gets a score built from
 * evidence, and the reasons are kept so staff can see why two ads were matched.
 *
 *  - hard mismatches end the comparison: different rooms, district, floor or building height, area more than
 *    DUP.maxAreaDiff m² apart, points more than DUP.maxKm apart;
 *  - evidence adds up: same phone, same text on another site (simhash), nearby point, close area, same floor
 *    and building height, close price; a price far apart counts against.
 *
 * score >= DUP.duplicate: duplicate (dropped automatically); >= DUP.suspect: waits for staff; below: different.
 */
export const DUP = {
  duplicate: 0.6,
  suspect: 0.3,
  maxAreaDiff: 5,
  maxKm: 3,
  minTokens: 8,
} as const;

export type FlatKey = {
  rooms: number | null; district_id: number | null; area: number | null; floor: number | null; floors: number | null;
  price_usd: number | null; phone_hash: string | null; lat: number | null; lng: number | null;
  text_hash: bigint | null; source: string | null;
  /** A catalogue flat: every site/channel it was posted on (the same-site rule for texts checks these). */
  sources?: string[] | null;
};
export type DupResult = { score: number; reasons: string[] };

const NO: DupResult = { score: 0, reasons: [] };
const known = (v: unknown): v is number => v !== null && v !== undefined && !Number.isNaN(Number(v));

/** Distance in km between two points (haversine). */
export function km(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const r = (d: number) => d * Math.PI / 180;
  const x = Math.sin(r(bLat - aLat) / 2) ** 2 + Math.cos(r(aLat)) * Math.cos(r(bLat)) * Math.sin(r(bLng - aLng) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(x)));
}

const words = (text: string) => text.toLowerCase()
  .replace(/\+?998[\d\s()-]{9,}/g, ' ') // phones differ between the owner's and a realtor's copy
  .replace(/https?:\/\/\S+|@\w+/g, ' ')
  .split(/[^\p{L}\p{N}]+/u).filter(w => w.length > 1);

function fnv64(s: string): bigint {
  let h = 0xcbf29ce484222325n;
  for (const ch of Buffer.from(s, 'utf8')) { h ^= BigInt(ch); h = (h * 0x100000001b3n) & 0xffffffffffffffffn; }
  return h;
}

/** 64-bit simhash of word pairs, as a signed bigint (fits a Postgres bigint); null for texts too short to compare. */
export function simhash(text: string | null | undefined): bigint | null {
  const w = words(text ?? '');
  if (w.length < DUP.minTokens) return null;
  const v = new Array<number>(64).fill(0);
  for (let i = 0; i + 1 < w.length; i++) {
    const h = fnv64(w[i] + ' ' + w[i + 1]);
    for (let b = 0; b < 64; b++) v[b] += (h >> BigInt(b)) & 1n ? 1 : -1;
  }
  let out = 0n;
  for (let b = 0; b < 64; b++) if (v[b] > 0) out |= 1n << BigInt(b);
  return BigInt.asIntN(64, out);
}

export function hamming(a: bigint, b: bigint): number {
  let x = BigInt.asUintN(64, a ^ b), n = 0;
  while (x) { n += Number(x & 1n); x >>= 1n; }
  return n;
}

const sameSite = (a: FlatKey, b: FlatKey) =>
  a.source === b.source || Boolean(a.source && b.sources?.includes(a.source)) || Boolean(b.source && a.sources?.includes(b.source));

export function dupScore(a: FlatKey, b: FlatKey): DupResult {
  if (!known(a.rooms) || !known(b.rooms) || Number(a.rooms) !== Number(b.rooms)) return NO;
  const sameDistrict = known(a.district_id) && known(b.district_id) && a.district_id === b.district_id;
  if (known(a.district_id) && known(b.district_id) && !sameDistrict) return NO;
  if (known(a.floor) && known(b.floor) && Number(a.floor) !== Number(b.floor)) return NO;
  if (known(a.floors) && known(b.floors) && Number(a.floors) !== Number(b.floors)) return NO;
  const areaDiff = known(a.area) && known(b.area) ? Math.abs(Number(a.area) - Number(b.area)) : null;
  if (areaDiff !== null && areaDiff > DUP.maxAreaDiff) return NO;
  const dist = known(a.lat) && known(a.lng) && known(b.lat) && known(b.lng) ? km(Number(a.lat), Number(a.lng), Number(b.lat), Number(b.lng)) : null;
  if (dist !== null && dist > DUP.maxKm) return NO;
  // with no district on one side, only a nearby point says it is the same part of the city
  if (!sameDistrict && (dist === null || dist > 0.4)) return NO;

  let s = 0;
  const why: string[] = [];
  const add = (v: number, r: string) => { s += v; why.push(r); };
  // a realtor's phone is on many flats: it needs one more matching sign to make a duplicate
  if (a.phone_hash && b.phone_hash && a.phone_hash === b.phone_hash) add(0.45, 'тот же телефон');
  // the same text counts across sites only: one site's template texts look alike for different flats
  if (a.text_hash !== null && b.text_hash !== null && !sameSite(a, b)) {
    const d = hamming(a.text_hash, b.text_hash);
    if (d <= 6) add(0.5, 'тот же текст'); else if (d <= 12) add(0.25, 'похожий текст');
  }
  if (dist !== null) { if (dist <= 0.15) add(0.35, 'та же точка на карте'); else if (dist <= 0.4) add(0.15, 'рядом на карте'); }
  if (areaDiff !== null) { if (areaDiff <= 1) add(0.15, 'та же площадь'); else if (areaDiff <= 3) add(0.08, 'близкая площадь'); }
  if (known(a.floor) && known(b.floor)) add(0.1, 'тот же этаж');
  if (known(a.floors) && known(b.floors)) add(0.05, 'та же этажность');
  if (known(a.price_usd) && known(b.price_usd) && a.price_usd! > 0 && b.price_usd! > 0) {
    const p = Math.abs(a.price_usd! - b.price_usd!) / Math.max(a.price_usd!, b.price_usd!);
    if (p <= 0.05) add(0.15, 'та же цена'); else if (p <= 0.1) add(0.08, 'близкая цена'); else if (p > 0.25) add(-0.2, 'цена сильно отличается');
  }
  if (sameDistrict) add(0.05, 'тот же район');
  return { score: Math.round(Math.max(0, Math.min(1, s)) * 100) / 100, reasons: why };
}

/** The best match of a list, or null when nothing reaches the suspect level. */
export function bestMatch<T extends FlatKey & { capped?: boolean }>(c: FlatKey, list: T[]): { match: T; score: number; reasons: string[] } | null {
  let best: { match: T; score: number; reasons: string[] } | null = null;
  for (const k of list) {
    const r = dupScore(c, k);
    // an ad that is itself waiting for staff (or was rejected) can make a suspect, never a sure duplicate
    if (k.capped && r.score >= DUP.duplicate) r.score = Math.round((DUP.duplicate - 0.01) * 100) / 100;
    if (r.score >= DUP.suspect && (!best || r.score > best.score)) best = { match: k, ...r };
  }
  return best;
}
