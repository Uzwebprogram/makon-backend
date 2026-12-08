/**
 * Rule-based parser for free-text searches in uz/ru/en: "Двушка в Юнусабаде до 600$",
 * "Yunusobodda 2 xonali 500$ gacha oila uchun". The AI parser can replace it later behind the same shape.
 */
export type District = { id: number; slug: string; aliases: string[] };
export type ParsedQuery = {
  rooms?: number[];
  district_ids?: number[];
  price_min?: number;
  price_max?: number;
  owners_only?: boolean;
  household?: 'family' | 'single' | 'couple' | 'students';
  move_in?: string;
};

const ROOM_WORDS: [RegExp, number][] = [
  [/(однушк|однокомнат|bir\s*xonali|one[-\s]?bed|studio|студи)/, 1],
  [/(двушк|двухкомнат|ikki\s*xonali|two[-\s]?bed)/, 2],
  [/(трешк|трёшк|трехкомнат|трёхкомнат|uch\s*xonali|three[-\s]?bed)/, 3],
  [/(четырехкомнат|четырёхкомнат|to'?rt\s*xonali|four[-\s]?bed)/, 4],
];
const MONTHS: Record<string, number> = {
  январ: 1, феврал: 2, март: 3, апрел: 4, ма: 5, июн: 6, июл: 7, август: 8, сентябр: 9, октябр: 10, ноябр: 11, декабр: 12,
  yanvar: 1, fevral: 2, mart: 3, aprel: 4, may: 5, iyun: 6, iyul: 7, avgust: 8, sentabr: 9, oktabr: 10, noyabr: 11, dekabr: 12,
  january: 1, february: 2, march: 3, april: 4, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
};

export function parseQuery(text: string, districts: District[], today = new Date()): ParsedQuery {
  const t = ' ' + text.toLowerCase().replace(/ё/g, 'е').replace(/[‘’ʻʼ`]/g, "'").replace(/\s+/g, ' ') + ' ';
  const out: ParsedQuery = {};

  const rooms = new Set<number>();
  for (const [re, n] of ROOM_WORDS) if (re.test(t)) rooms.add(n);
  for (const m of t.matchAll(/(\d)\s*(?:-|–)?\s*(?:х\s*)?(?:комн|к\b|ком\b|xona|room|bed)/g)) rooms.add(Number(m[1]));
  const range = /(\d)\s*[-–]\s*(\d)\s*(?:комн|xona|room)/.exec(t);
  if (range) for (let i = Number(range[1]); i <= Number(range[2]); i++) rooms.add(i);
  if (rooms.size) out.rooms = [...rooms].filter(n => n >= 1 && n <= 6).sort();

  const ids = new Set<number>();
  for (const d of districts) for (const a of d.aliases) if (a.length >= 4 && t.includes(a.toLowerCase().slice(0, Math.max(4, a.length - 2)))) ids.add(d.id);
  if (ids.size) out.district_ids = [...ids].sort((a, b) => a - b);

  const money = (s: string) => {
    const n = Number(s.replace(/[\s.,]/g, ''));
    return Number.isFinite(n) && n >= 50 && n <= 100000 ? n : undefined;
  };
  const max = /(?:до|не дороже|max|до\s*\$|up to|under|below)\s*\$?\s*([\d\s.,]{2,7})\s*(?:\$|у\.?е|usd|долл)?/.exec(t)
    ?? /\$?\s*([\d\s.,]{2,7})\s*(?:\$|usd|у\.?е\.?|dollar)?\s*(?:gacha|гача|dan oshmasin)/.exec(t);
  if (max) out.price_max = money(max[1]);
  const min = /(?:от|from|dan|min)\s*\$?\s*([\d\s.,]{2,7})\s*(?:\$|usd|у\.?е)/.exec(t) ?? /\$?\s*([\d\s.,]{2,7})\s*(?:\$|usd)?\s*dan\s/.exec(t);
  if (min) out.price_min = money(min[1]);
  const between = /\$?\s*(\d{3,5})\s*[-–]\s*\$?\s*(\d{3,5})\s*\$?/.exec(t);
  if (between && !out.price_max) { out.price_min = money(between[1]); out.price_max = money(between[2]); }
  if (!out.price_max) {
    const plain = /\$\s*(\d{3,5})|(\d{3,5})\s*(?:\$|usd|у\.?е)/.exec(t);
    if (plain) out.price_max = money(plain[1] ?? plain[2]);
  }

  if (/(хозя|собственник|без риелтор|без посредник|egasidan|uy egasi|rieltorsiz|owner|no realtor)/.test(t)) out.owners_only = true;
  if (/(семь|семей|oila|family|детьм|bolalar)/.test(t)) out.household = 'family';
  else if (/(студент|talaba|student)/.test(t)) out.household = 'students';
  else if (/(пара|паре|couple|er-xotin|juftlik)/.test(t)) out.household = 'couple';
  else if (/(один|одна|для себя|yolg'iz|single|alone)/.test(t)) out.household = 'single';

  const d = /(?:с|from|dan)?\s*(\d{1,2})\s*(январ\w*|феврал\w*|март\w*|апрел\w*|ма[яй]\w*|июн\w*|июл\w*|август\w*|сентябр\w*|октябр\w*|ноябр\w*|декабр\w*|yanvar\w*|fevral\w*|mart\w*|aprel\w*|may\w*|iyun\w*|iyul\w*|avgust\w*|sentabr\w*|oktabr\w*|noyabr\w*|dekabr\w*|january|february|march|april|june|july|august|september|october|november|december)/.exec(t);
  if (d) {
    const key = Object.keys(MONTHS).sort((a, b) => b.length - a.length).find(k => d[2].startsWith(k));
    if (key) {
      const month = MONTHS[key], day = Number(d[1]);
      let year = today.getFullYear();
      if (month < today.getMonth() + 1 || (month === today.getMonth() + 1 && day < today.getDate())) year++;
      if (day >= 1 && day <= 31) out.move_in = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }
  return out;
}
