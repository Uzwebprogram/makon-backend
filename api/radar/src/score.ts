/**
 * How well a collected listing fits a client's Radar request. Matching (matching.ts) only checks the hard
 * filters (district, rooms, budget, owners only); this ranks what passed, reads the client's own words
 * ("с мебелью", "можно с котом", "рядом метро") against the listing text, and writes the reasons shown on the
 * offer. Pure functions: no I/O, so they are unit-tested. Note: in JS regexps \b and \w are ASCII-only, so the
 * Cyrillic patterns use [а-яё] and lookaheads instead.
 */

export type Req = {
  rooms: number[]; price_min: number | null; price_max: number | null; owners_only: boolean;
  household: string | null; raw_text: string | null;
};
export type ScoredCard = {
  id: number; rooms: number; price_usd: number; owner_kind: string; photo: string | null;
  market: { delta_pct: number | null } | null; first_seen_at?: string | null; description?: string | null;
};
export type Score = { score: number; reasons: string[]; blocked: string | null };

type Wish = { key: string; ask: RegExp; has: RegExp; no?: RegExp; reason: string };
/** Wishes a client writes in the request, and how a listing says yes (or no). Russian and Uzbek. */
const WISHES: Wish[] = [
  { key: 'furniture', ask: /мебел|jihoz|mebel/i, has: /мебел|jihoz|mebel|меблирован/i, no: /без\s+мебел|jihozsiz|mebelsiz/i, reason: 'с мебелью' },
  { key: 'appliances', ask: /техник|texnika|холодильник|стирал/i, has: /техник|texnika|холодильник|стирал|kir yuvish/i, reason: 'есть техника' },
  { key: 'ac', ask: /кондиц|konditsioner|kondisioner/i, has: /кондиц|konditsioner|kondisioner/i, reason: 'есть кондиционер' },
  { key: 'metro', ask: /метро|metro/i, has: /метро|metro/i, reason: 'рядом метро' },
  { key: 'renovation', ask: /ремонт|евро|remont|evro/i, has: /ремонт|евро|remont|evro/i, no: /без\s+ремонт|требует\s+ремонт|remontsiz/i, reason: 'с ремонтом' },
  { key: 'new_building', ask: /новостро|yangi\s*(bino|uy)|жк(?![а-яё])|novostroy/i, has: /новостро|yangi\s*(bino|uy)|жк(?![а-яё])|novostroy/i, reason: 'новостройка' },
  { key: 'parking', ask: /парков|parkov|avtoturargoh|машин/i, has: /парков|parkov|avtoturargoh|гараж/i, reason: 'есть парковка' },
  { key: 'pets', ask: /живот|питом|кошк|кот(?![а-яё])|котом|котик|собак|mushuk|kuchuk|hayvon/i, has: /с\s+животн|можно\s+с\s+(живот|питом|кош|собак)|hayvon\s+mumkin/i, no: /без\s+(животн|питом)|животн[а-яё]*\s+нельзя|hayvonsiz|hayvon\s+mumkin\s+emas/i, reason: 'можно с животными' },
  { key: 'kids', ask: /дет|ребён|ребен|bola/i, has: /с\s+детьми|семь|oila/i, no: /без\s+детей|bolasiz/i, reason: 'можно с детьми' },
];
/** Who the listing is for, against who will live there. */
const ONLY_FOR: { household: string; no: RegExp }[] = [
  { household: 'students', no: /студент[а-яё]*\s+не|не\s+студент|talaba[a-z]*\s+(emas|mumkin emas)/i },
  { household: 'single', no: /только\s+(для\s+)?сем|faqat\s+oila/i },
  { household: 'couple', no: /только\s+(для\s+)?(девуш|парн|студент)|faqat\s+(qiz|yigit)/i },
  { household: 'family', no: /только\s+(для\s+)?(девуш|парн|студент)|faqat\s+(qiz|yigit|talaba)/i },
];

export function scoreCard(r: Req, c: ScoredCard, nowMs = Date.now()): Score {
  const reasons: string[] = [];
  let s = 50;
  const delta = c.market?.delta_pct ?? null;
  if (delta !== null) {
    if (delta <= -15) { s += 15; reasons.push(`на ${Math.abs(delta)}% ниже рынка`); }
    else if (delta <= -5) { s += 8; reasons.push(`на ${Math.abs(delta)}% ниже рынка`); }
    else if (delta >= 20) s -= 15;
    else if (delta >= 10) s -= 6;
  }
  if (r.price_max) {
    const ratio = c.price_usd / r.price_max;
    if (ratio <= 0.85) { s += 8; reasons.push('дешевле вашего бюджета'); } else if (ratio <= 1) s += 3;
  }
  if (c.owner_kind === 'owner' || c.owner_kind === 'verified') { s += 10; reasons.push('от хозяина, без комиссии'); }
  else if (c.owner_kind === 'realtor') s -= 5;
  if (c.photo) s += 8; else { s -= 20; }
  if (r.rooms.length && r.rooms.includes(c.rooms)) s += 4;
  if (c.first_seen_at && nowMs - Date.parse(c.first_seen_at) < 24 * 3600_000) { s += 5; reasons.push('новое объявление'); }

  const want = r.raw_text ?? '';
  const text = c.description ?? '';
  let blocked: string | null = null;
  const wished: string[] = [];
  for (const w of WISHES) {
    if (!w.ask.test(want)) continue;
    if (w.no?.test(text)) { s -= 30; if (w.key === 'pets' || w.key === 'kids') blocked = w.key; continue; }
    if (w.has.test(text)) { s += 7; wished.push(w.reason); }
  }
  const only = ONLY_FOR.find(x => x.household === r.household);
  if (only && only.no.test(text)) { s -= 40; blocked = 'household'; }
  // what the client asked for comes first in the note
  return { score: Math.max(0, Math.min(100, s)), reasons: [...wished, ...reasons].slice(0, 4), blocked };
}

/** The short note on an auto offer: why Kalito picked this flat. */
export function offerNote(sc: Score): string {
  return sc.reasons.length ? `Подобрано Kalito по вашему Радару: ${sc.reasons.join(', ')}.` : 'Подобрано Kalito по вашему Радару.';
}
