/**
 * Text normalisation for Makonchik's voice: what the robot says is written for the screen («15% arzon», «$550»,
 * «21/22 qavat», «1 200 000 so‘m»), but a voice reads symbols badly or skips them (Azure's Uzbek voice drops «%»).
 * prepare() runs on the whole text before it is cut into phrases; verbalize() runs on each phrase and returns
 * exactly what the voice is given.
 *
 * Uzbek gets full verbalisation: numbers, percents, prices and currencies, ranges, ordinals («5-qavat»), dates,
 * times, phone numbers, units and abbreviations become words, Cyrillic is transliterated to Latin and the o‘/g‘
 * apostrophes are written with the letter the Uzbek alphabet uses (ʻ, U+02BB; tutuq belgisi ʼ, U+02BC).
 * Russian and English voices read numbers well on their own: they only lose markdown, emoji and a few symbols.
 */
export type Lang = 'uz' | 'ru' | 'en';

// ---------- Uzbek numbers ----------
const ONES = ['nol', 'bir', 'ikki', 'uch', 'to‘rt', 'besh', 'olti', 'yetti', 'sakkiz', 'to‘qqiz'];
const TENS = ['', 'o‘n', 'yigirma', 'o‘ttiz', 'qirq', 'ellik', 'oltmish', 'yetmish', 'sakson', 'to‘qson'];
const SCALES: [bigint, string][] = [[10n ** 12n, 'trillion'], [10n ** 9n, 'milliard'], [10n ** 6n, 'million'], [1000n, 'ming']];

function below1000(n: number): string {
  const h = Math.floor(n / 100), t = Math.floor((n % 100) / 10), o = n % 10;
  const w: string[] = [];
  if (h) w.push(h === 1 ? 'yuz' : `${ONES[h]} yuz`);
  if (t) w.push(TENS[t]);
  if (o) w.push(ONES[o]);
  return w.join(' ');
}

/** 1250 → «ming ikki yuz ellik», 2 500 000 → «ikki million besh yuz ming». */
export function uzNumber(value: number | bigint | string): string {
  let n = BigInt(String(value).replace(/\D/g, '') || '0');
  if (n === 0n) return ONES[0];
  if (n >= 10n ** 15n) return String(value).replace(/\D/g, '').split('').map(d => ONES[+d]).join(' ');
  const w: string[] = [];
  for (const [size, name] of SCALES) {
    const k = n / size;
    if (k) { w.push(k === 1n && size === 1000n ? name : `${below1000(Number(k))} ${name}`); n %= size; }
  }
  if (n) w.push(below1000(Number(n)));
  return w.join(' ');
}

/** 1 → «birinchi», 21 → «yigirma birinchi», 40 → «qirqinchi». */
export function uzOrdinal(value: number | string): string {
  const w = uzNumber(value);
  return /[aeiou]$/.test(w) ? `${w}nchi` : `${w}inchi`;
}

/** «05» → «nol besh»: leading zeros are read as digits (codes, minutes, phone groups). */
const uzDigits = (s: string): string => (/^0\d/.test(s) ? `nol ${uzDigits(s.slice(1))}` : uzNumber(s));

/** 1,5 → «bir yarim»; 2,25 → «ikki butun yuzdan yigirma besh». */
function uzDecimal(int: string, frac: string): string {
  const f = frac.replace(/0+$/, '');
  if (!f) return uzNumber(int);
  if (f === '5') return int === '0' ? 'yarim' : `${uzNumber(int)} yarim`;
  const den = f.length === 1 ? 'o‘ndan' : f.length === 2 ? 'yuzdan' : 'mingdan';
  return `${uzNumber(int)} butun ${den} ${uzNumber(f.slice(0, 3))}`;
}

const MONTHS_UZ = ['yanvar', 'fevral', 'mart', 'aprel', 'may', 'iyun', 'iyul', 'avgust', 'sentabr', 'oktabr', 'noyabr', 'dekabr'];

// ---------- Cyrillic → Latin (place names collected from Russian posts) ----------
const LAT: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'yo', ж: 'j', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't',
  у: 'u', ф: 'f', х: 'x', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sh', ъ: '', ы: 'i', ь: '', э: 'e', ю: 'yu', я: 'ya', ў: 'o‘', қ: 'q', ғ: 'g‘', ҳ: 'h',
};
// common Russian words in Uzbek text, before the letters are transliterated
const RU_WORDS: [RegExp, string][] = [[/(?<!\p{L})(?:сум|сўм)(?!\p{L})/giu, 'so‘m'], [/(?<!\p{L})у\.\s?е\.?/giu, 'dollar'], [/(?<!\p{L})кв\.?\s?м(?!\p{L})\.?/giu, 'kvadrat metr'],
  [/(?<!\p{L})млн(?!\p{L})\.?/giu, 'million'], [/(?<!\p{L})млрд(?!\p{L})\.?/giu, 'milliard'], [/(?<!\p{L})тыс(?!\p{L})\.?/giu, 'ming'], [/(?<!\p{L})ул\.\s?([\p{Lu}][\p{L}-]*)/gu, '$1 ko‘chasi'], [/(?<!\p{L})ул\.\s?/giu, 'ko‘chasi '], [/(?<!\p{L})м\.\s(?=\p{Lu})/gu, 'metro ']];
function toLatin(s: string): string {
  for (const [re, to] of RU_WORDS) s = s.replace(re, to);
  return s.replace(/[Ѐ-ӿ]/g, ch => {
    const lo = ch.toLowerCase(), r = LAT[lo] ?? ch;
    return ch === lo ? r : r.charAt(0).toUpperCase() + r.slice(1);
  });
}

/** The Uzbek letters o‘, g‘ and the tutuq belgisi, however they were typed (' ‘ ’ ` ʻ ʼ). */
export function uzApostrophes(s: string): string {
  return s.replace(/([oOgG])[‘’'`ʻʼ′ʹ]/g, '$1ʻ').replace(/(\p{L})[‘’'`ʼ′ʹ](?=\p{Ll})/gu, '$1ʼ');
}

// ---------- shared clean-up ----------
const EMOJI = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}️‍⃣]/gu;
function clean(s: string): string {
  return s
    .replace(/\[([^\]]+)\]\((?:https?:\/\/)?[^)]+\)/g, '$1') // [text](link) → text
    .replace(/https?:\/\/\S+|www\.\S+/g, ' ')
    .replace(/(\*\*|__|`+|~~)/g, '')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/^\s*[-*•]\s+/gm, '')
    .replace(/#(\d+)/g, '$1')
    .replace(EMOJI, ' ')
    .replace(/[✦•·▪►✓✔→←]/g, ',')
    .replace(/\s+/g, ' ')
    .trim();
}

// abbreviations ending in a dot would otherwise end a sentence and break the phrase there
const ABBR_UZ: [RegExp, string][] = [[/\bmln\b\.?/gi, 'million'], [/\bmlrd\b\.?/gi, 'milliard'], [/\by\.\s?e\.?(?=\s|$|[,;:!?])/gi, 'dollar'],
  [/\bko[‘’'`ʻ]?ch\.\s?([\p{Lu}][\p{L}‘’'`ʻ-]*)/gu, '$1 ko‘chasi'], [/\bko[‘’'`ʻ]?ch\.\s?/gi, 'ko‘chasi '], [/\bkv\.\s?m\b\.?/gi, 'kvadrat metr'], [/\bm\.\s(?=\p{Lu})/gu, 'metro '], [/\bmkr\b\.?/gi, 'mavze'],
  [/\btel\.\s?/gi, 'telefon '], [/\bva h\.\s?k\.?/gi, 'va hokazo'], [/\bsh\.\s/g, 'shahri '], [/\bt\.\s?n\.\s/gi, 'tumani ']];
const ABBR_RU: [RegExp, string][] = [[/(?<!\p{L})(млн|млрд|тыс|руб|ул|кв|д|эт|комн)\.(?=\s)/giu, '$1']];

/** Runs on the whole text before it is cut into phrases. */
export function prepare(text: string, lang: Lang): string {
  let s = clean(text);
  if (lang === 'uz') {
    s = toLatin(s);
    for (const [re, to] of ABBR_UZ) s = s.replace(re, to);
    s = uzApostrophes(s);
  } else if (lang === 'ru') {
    for (const [re, to] of ABBR_RU) s = s.replace(re, to);
  }
  return s.replace(/\s+/g, ' ').trim();
}

// ---------- Uzbek verbalisation ----------
const NUM = String.raw`\d+(?:[.,]\d+)?`;
const numWords = (s: string) => {
  const m = s.match(/^(\d+)[.,](\d+)$/);
  return m ? uzDecimal(m[1], m[2]) : uzDigits(s);
};

function verbalizeUz(input: string): string {
  let s = input;
  // phone numbers: +998 90 123 45 67 → read group by group
  s = s.replace(/(\+?998)[\s-]?\(?(\d{2})\)?[\s-]?(\d{3})[\s-]?(\d{2})[\s-]?(\d{2})\b/g, (_, cc: string, a: string, b: string, c: string, d: string) =>
    `${cc.startsWith('+') ? 'plyus ' : ''}${uzNumber(cc)}, ${[a, b, c, d].map(uzDigits).join(', ')}`);
  // dates: 21.12.2026 → 21-dekabr 2026-yil (read as ordinals below)
  s = s.replace(/\b(\d{1,2})[./](\d{1,2})[./](\d{4})\b/g, (all, d: string, m: string, y: string) =>
    (+m >= 1 && +m <= 12 && +d >= 1 && +d <= 31 ? `${+d}-${MONTHS_UZ[+m - 1]} ${y}-yil` : all));
  // times: 14:30 → o‘n to‘rt o‘ttiz
  s = s.replace(/\b([01]?\d|2[0-3]):([0-5]\d)\b/g, (_, h: string, m: string) => (m === '00' ? `soat ${uzNumber(h)}` : `${uzNumber(h)} ${uzDigits(m)}`));
  // thousands written with spaces or dots: 1 200 000 / 1.200.000 → 1200000
  s = s.replace(/\b\d{1,3}(?:[   ]\d{3})+\b/g, m => m.replace(/\D/g, ''));
  s = s.replace(/\b\d{1,3}(?:\.\d{3})+(?![.,]?\d)/g, m => m.replace(/\D/g, ''));
  // floors: 21/22 qavat → 22 qavatli uyning 21-qavati
  s = s.replace(/(\d+)\s?\/\s?(\d+)\s*qavat(?:da|i)?/gi, (_, a: string, b: string) => `${b} qavatli uyning ${a}-qavati`);
  s = s.replace(/qavat\s*(\d+)\s?\/\s?(\d+)/gi, (_, a: string, b: string) => `${b} qavatli uyning ${a}-qavati`);
  // currency signs before or after the amount
  const CUR: Record<string, string> = { $: 'dollar', '€': 'yevro', '₽': 'rubl' };
  s = s.replace(new RegExp(String.raw`([$€₽])\s?(${NUM})`, 'g'), (_, c: string, n: string) => `${n} ${CUR[c]}`);
  s = s.replace(new RegExp(String.raw`(${NUM})\s?([$€₽])`, 'g'), (_, n: string, c: string) => `${n} ${CUR[c]}`);
  // 800k → 800 ming
  s = s.replace(/(\d)\s?[kK]\b/g, '$1 ming');
  // ranges: 500-700 → besh yuzdan yetti yuzgacha; 3-4 xonali → uch-to‘rt xonali
  s = s.replace(new RegExp(String.raw`(${NUM})\s?[-–—]\s?(${NUM})(?![\d-])`, 'g'), (_, a: string, b: string) =>
    (Number(a.replace(',', '.')) <= 10 && Number(b.replace(',', '.')) <= 10 ? `${numWords(a)}-${numWords(b)}` : `${numWords(a)}dan ${numWords(b)}gacha`));
  // percents
  s = s.replace(new RegExp(String.raw`(${NUM})\s?%`, 'g'), (_, n: string) => `${numWords(n)} foiz`);
  s = s.replace(/%/g, ' foiz');
  // ordinals: 5-qavat, 21-dekabr, 2026-yil, 3-chi
  s = s.replace(/(\d+)\s?-\s?(?:inchi|nchi|chi)\b/g, (_, n: string) => uzOrdinal(n));
  s = s.replace(/(\d+)-(?=\p{L})/gu, (_, n: string) => `${uzOrdinal(n)} `);
  // counters: 5ta / 5 ta → beshta
  s = s.replace(/(\d+)\s?ta\b/g, (_, n: string) => `${uzNumber(n)}ta`);
  // units and currency words after a number
  s = s.replace(/(\d)\s?(?:m²|m2|м²|kv\.?\s?m|kvm)(?!\p{L})/gu, '$1 kvadrat metr');
  s = s.replace(/(\d)\s?km\b/g, '$1 kilometr');
  s = s.replace(/(\d)\s?m\b(?!²)/g, '$1 metr');
  s = s.replace(/(\d)\s?(?:min|daq)\b\.?/g, '$1 daqiqa');
  s = s.replace(/(\d)\s?(?:usd|USD)\b/g, '$1 dollar');
  s = s.replace(/(\d)\s?(?:so[‘’'`ʻ]?m|sum|uzs|UZS)(?!\p{L})/gu, '$1 so‘m');
  s = s.replace(/\b(?:m²|м²)/g, 'kvadrat metr');
  // multiplication / sizes: 3x4 → uchga to‘rt
  s = s.replace(/(\d+)\s?[xх×]\s?(\d+)/g, (_, a: string, b: string) => `${uzNumber(a)}ga ${uzNumber(b)}`);
  // any number left
  s = s.replace(new RegExp(NUM, 'g'), m => numWords(m));
  // symbols
  s = s
    .replace(/№\s?/g, 'raqam ')
    .replace(/\s&\s/g, ' va ')
    .replace(/[~≈]\s?/g, 'taxminan ')
    .replace(/\s\+\s/g, ' plyus ')
    .replace(/°/g, ' daraja')
    .replace(/\//g, ' ')
    .replace(/\b(?:wi-?fi|wifi)\b/gi, 'vay-fay')
    .replace(/\bTV\b/g, 'televizor')
    .replace(/\bOLX\b/g, 'o-el-iks')
    .replace(/[*_#"«»“”„()[\]{}<>|]/g, ' ');
  return uzApostrophes(s).replace(/\s+([,.!?])/g, '$1').replace(/\s+/g, ' ').trim();
}

const SYM: Record<'ru' | 'en', [RegExp, string][]> = {
  ru: [[/№\s?/g, 'номер '], [/\s&\s/g, ' и '], [/[~≈]\s?(?=\d)/g, 'около '], [/(\d)\s?(?:м²|m²|кв\.?\s?м)/g, '$1 квадратных метров'], [/(\d)\s?(?:сум|so[‘’']?m)(?!\p{L})/gu, '$1 сум']],
  en: [[/№\s?/g, 'number '], [/[~≈]\s?(?=\d)/g, 'about '], [/(\d)\s?(?:m²|м²)/g, '$1 square metres'], [/(\d)\s?(?:so[‘’']?m|sum|сум)(?!\p{L})/gu, '$1 soum']],
};

/** What the voice is given for one phrase (after prepare() and segments()). */
export function verbalize(text: string, lang: Lang): string {
  if (lang === 'uz') return verbalizeUz(text);
  let s = text;
  for (const [re, to] of SYM[lang]) s = s.replace(re, to);
  return s.replace(/[*_#"«»“”„[\]{}<>|]/g, ' ').replace(/\s+/g, ' ').trim();
}
