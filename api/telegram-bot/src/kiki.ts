import type { Lang } from '../../lib/errors.ts';

/**
 * Kiki, Kalito's helper robot, in the bot: texts and the pure parts of its flows (no network here, so tests can
 * cover them). The flows themselves live in flows.ts.
 *
 * Kalito's own way, not a copy of other bots: Kiki finds a flat in three taps and keeps watching (Radar),
 * checks any listing's price against the district market, shows the price map, and answers questions (AI advisor).
 */
type L = Record<Lang, string>;
export const LANGS: Lang[] = ['uz', 'ru', 'en'];
export const LANG_NAME: L = { uz: '🇺🇿 O‘zbekcha', ru: '🇷🇺 Русский', en: '🇬🇧 English' };

export const K = {
  welcome: {
    uz: '🤖 Salom! Men Kiki, Kalito yordamchisiman.\nToshkentdagi ijara kvartiralarini siz uchun kuzataman: hozir {active} ta e’lon, so‘nggi 24 soatda {fresh} ta yangi.\n\nMen nima qila olaman:\n🔎 3 ta savol bilan mos kvartiralarni topaman va yangilari chiqishi bilan shu yerga yuboraman\n💵 Istalgan e’lonning narxini tuman bozori bilan solishtiraman: arzonmi, normalmi yoki qimmat\n🗺 Tumanlar bo‘yicha haqiqiy narxlarni xaritada ko‘rsataman\n💬 Savollaringizga faqat bizdagi e’lonlar va narxlar asosida javob beraman\n\nPastdagi tugmani bosing yoki o‘zingiz yozing, masalan: «Chilonzorda 2 xonali 500$ gacha».',
    ru: '🤖 Привет! Я Кики, помощник Kalito.\nСлежу за арендой квартир в Ташкенте за вас. Сейчас в ленте: {active}, новых за сутки: {fresh}.\n\nЧто я умею:\n🔎 По трём вопросам подберу квартиры и буду присылать новые сюда, как только они появятся\n💵 Сравню цену любого объявления с рынком района: дёшево, нормально или дорого\n🗺 Покажу на карте реальные цены по районам\n💬 Отвечу на вопросы, только по нашим объявлениям и ценам\n\nНажмите кнопку ниже или напишите сами, например: «двушка в Чиланзаре до 500$».',
    en: '🤖 Hi! I’m Kiki, Kalito’s helper.\nI watch Tashkent flat rentals for you: {active} listings right now, {fresh} new in the last 24 hours.\n\nWhat I can do:\n🔎 Find matching flats from three questions and send new ones here as soon as they appear\n💵 Compare any listing’s price with its district market: cheap, fair or expensive\n🗺 Show real prices by district on a map\n💬 Answer your questions, only from our listings and prices\n\nTap a button below or just write, for example: «2-room in Chilanzar under $500».',
  } as L,
  welcomeNoStats: {
    uz: 'Toshkentdagi ijara kvartiralarini siz uchun kuzataman.', ru: 'Слежу за арендой квартир в Ташкенте за вас.', en: 'I watch Tashkent flat rentals for you.',
  } as L,
  bOpen: { uz: '🏠 Kalito’ni ochish', ru: '🏠 Открыть Kalito', en: '🏠 Open Kalito' } as L,
  bFind: { uz: '🔎 Kiki bilan kvartira topish', ru: '🔎 Подобрать квартиру с Кики', en: '🔎 Find a flat with Kiki' } as L,
  bPrice: { uz: '💵 Narxni tekshirish', ru: '💵 Проверить цену', en: '💵 Check a price' } as L,
  bMap: { uz: '🗺 Narxlar xaritasi', ru: '🗺 Карта цен', en: '🗺 Price map' } as L,

  // three taps to a Radar
  qDistrict: { uz: '🔎 1/3. Qaysi tumanda qidiraylik?', ru: '🔎 1/3. В каком районе ищем?', en: '🔎 1/3. Which district?' } as L,
  qRooms: { uz: '🔎 2/3. Necha xonali?', ru: '🔎 2/3. Сколько комнат?', en: '🔎 2/3. How many rooms?' } as L,
  qBudget: { uz: '🔎 3/3. Oyiga qancha byudjet?', ru: '🔎 3/3. Какой бюджет в месяц?', en: '🔎 3/3. Monthly budget?' } as L,
  typical: { uz: '💡 {place}da {rooms} odatda {p} atrofida.', ru: '💡 {place}: {rooms} обычно стоит около {p}.', en: '💡 In {place}, {rooms} usually costs about {p}.' } as L,
  anyDistrict: { uz: 'Farqi yo‘q', ru: 'Любой', en: 'Any' } as L,
  anyRooms: { uz: 'Farqi yo‘q', ru: 'Неважно', en: 'Any' } as L,
  anyBudget: { uz: 'Chegarasiz', ru: 'Без лимита', en: 'No limit' } as L,
  upTo: { uz: '{p} gacha', ru: 'до {p}', en: 'up to {p}' } as L,
  wholeCity: { uz: 'Butun Toshkent', ru: 'Весь Ташкент', en: 'All Tashkent' } as L,
  roomsN: { uz: '{n} xonali', ru: '{n}-комн.', en: '{n}-room' } as L,
  roomsPlus: { uz: '4+ xonali', ru: '4+ комн.', en: '4+ rooms' } as L,
  radarOn: {
    uz: '✅ Tayyor! Radar yoqildi: {what}.\n{found}Keyin yangilari chiqishi bilan shu yerga keladi. Shartlarni ilovada o‘zgartirsa bo‘ladi.',
    ru: '✅ Готово! Радар включён: {what}.\n{found}Дальше новые будут приходить сюда, как только появятся. Условия можно поменять в приложении.',
    en: '✅ Done! Radar is on: {what}.\n{found}New ones will come here as soon as they appear. You can change it in the app.',
  } as L,
  found: { uz: 'So‘nggi 7 kunda {n} ta mos kvartira topdim, birinchi tanlovni tez orada yuboraman.\n', ru: 'Подходящих за последние 7 дней: {n}. Первую подборку скоро пришлю.\n', en: 'I found {n} matching flats from the last 7 days, the first selection is coming soon.\n' } as L,
  radarLimit: { uz: 'Sizda allaqachon {n} ta faol Radar bor. Keraksizini ilovada o‘chirib, qaytadan urinib ko‘ring.', ru: 'У вас уже {n} активных Радара. Отключите лишний в приложении и попробуйте снова.', en: 'You already have {n} active Radars. Turn one off in the app and try again.' } as L,
  radarFail: { uz: 'Radarni hozir yoqib bo‘lmadi. Birozdan keyin urinib ko‘ring yoki ilovada yoqing.', ru: 'Не получилось включить Радар. Попробуйте чуть позже или включите в приложении.', en: 'Could not turn Radar on. Try later or turn it on in the app.' } as L,
  bRadar: { uz: '📡 Radarni ochish', ru: '📡 Открыть Радар', en: '📡 Open Radar' } as L,

  // free text that reads like a search
  understood: {
    uz: '🤖 Tushundim: {what}.\nShu shartlar bilan Radar yoqaymi? Mos yangi kvartiralarni chiqishi bilan yuboraman.',
    ru: '🤖 Понял: {what}.\nВключить Радар с этими условиями? Новые подходящие квартиры пришлю сразу, как появятся.',
    en: '🤖 Got it: {what}.\nTurn Radar on with these terms? I’ll send new matching flats as soon as they appear.',
  } as L,
  bYesRadar: { uz: '✅ Ha, Radarni yoqing', ru: '✅ Да, включить Радар', en: '✅ Yes, turn Radar on' } as L,
  bWasQuestion: { uz: '💬 Yo‘q, bu savol edi', ru: '💬 Нет, это был вопрос', en: '💬 No, it was a question' } as L,
  ownersOnly: { uz: 'faqat egasidan', ru: 'только хозяева', en: 'owners only' } as L,

  // price check
  pcAsk: {
    uz: '💵 E’lon matnini shu yerga yuboring yoki forward qiling. Narxini shu tumandagi o‘xshash kvartiralar bilan solishtiraman.',
    ru: '💵 Пришлите или перешлите сюда текст объявления. Сравню цену с похожими квартирами в том же районе.',
    en: '💵 Send or forward the listing text here. I’ll compare its price with similar flats in the same district.',
  } as L,
  pcNoParse: {
    uz: 'Matndan narx yoki xonalar sonini topa olmadim. Shunday yozib ko‘ring: «Chilonzor, 2 xonali, 500$».',
    ru: 'Не нашёл в тексте цену или число комнат. Напишите так: «Чиланзар, 2 комнаты, 500$».',
    en: 'Could not find the price or room count. Try: «Chilanzar, 2 rooms, $500».',
  } as L,
  pcWhere: { uz: 'Kvartira qaysi tumanda?', ru: 'В каком районе квартира?', en: 'Which district is the flat in?' } as L,
  pcHead: { uz: '💵 Narx tekshiruvi\n{place} · {rooms} · {price}', ru: '💵 Проверка цены\n{place} · {rooms} · {price}', en: '💵 Price check\n{place} · {rooms} · {price}' } as L,
  pcMarket: {
    uz: 'Bu yerda {rooms} odatda {median}, ko‘pi {p25}–{p75} oralig‘ida ({n} ta e’lon bo‘yicha).',
    ru: 'Здесь {rooms} обычно стоит {median}, большинство от {p25} до {p75} (по {n} объявлениям).',
    en: 'Here {rooms} usually costs {median}, most between {p25} and {p75} (from {n} listings).',
  } as L,
  pcNoData: { uz: 'Bu tuman va xonalar soni uchun hozircha yetarli e’lon yo‘q, solishtira olmayman.', ru: 'По этому району и числу комнат пока мало объявлений, сравнить не получится.', en: 'Not enough listings for this district and room count to compare yet.' } as L,
  vSuspicious: { uz: '⚠️ Bozordan {p}% arzon, bu juda past. Ehtiyot bo‘ling: kvartirani ko‘rmasdan oldindan pul o‘tkazmang.', ru: '⚠️ На {p}% ниже рынка, это слишком дёшево. Осторожно: не переводите деньги, пока не увидели квартиру.', en: '⚠️ {p}% below market, which is very low. Be careful: never pay before you see the flat.' } as L,
  vCheap: { uz: '🟢 Yaxshi narx: bozordan {p}% arzon.', ru: '🟢 Хорошая цена: на {p}% ниже рынка.', en: '🟢 Good price: {p}% below market.' } as L,
  vFair: { uz: '🟡 Bozor narxida.', ru: '🟡 Цена по рынку.', en: '🟡 Fair market price.' } as L,
  vHigh: { uz: '🔴 Qimmatroq: bozordan {p}% yuqori. Savdolashish mumkin.', ru: '🔴 Дороговато: на {p}% выше рынка. Можно торговаться.', en: '🔴 On the high side: {p}% above market. Worth negotiating.' } as L,
  pcFee: { uz: '💼 Rieltor e’loni: komissiya taxminan {p}% ({fee}) qo‘shiladi.', ru: '💼 Объявление риелтора: сверху комиссия около {p}% ({fee}).', en: '💼 Realtor listing: a fee of about {p}% ({fee}) comes on top.' } as L,
  bSimilarRadar: { uz: '📡 Shunga o‘xshashlarni kuzatish', ru: '📡 Следить за похожими', en: '📡 Watch similar flats' } as L,

  // one-time survey
  heardQ: {
    uz: '🤖 Bitta qisqa savol: Kalito haqida qayerdan eshitdingiz?\nBu bizga qayerda ko‘proq gapirish kerakligini ko‘rsatadi. Bir marta so‘rayman.',
    ru: '🤖 Один короткий вопрос: откуда вы узнали о Kalito?\nТак мы поймём, где рассказывать о нас. Спрошу только один раз.',
    en: '🤖 One quick question: where did you hear about Kalito?\nIt shows us where to tell people about us. I’ll only ask once.',
  } as L,
  heardThanks: { uz: '🙌 Rahmat! Endi kvartira topishga o‘tamiz.', ru: '🙌 Спасибо! Теперь к поиску квартиры.', en: '🙌 Thanks! Now, back to finding a flat.' } as L,

  // the day after a contact was opened
  fuHead: {
    uz: '🤖 Kiki: kecha shu kvartira kontaktini ochgan edingiz.\n\n{card}\n\nQo‘ng‘iroq qanday o‘tdi? Javobingiz boshqalarga egasi va rieltorni ajratishga yordam beradi.',
    ru: '🤖 Кики: вчера вы открыли контакт этой квартиры.\n\n{card}\n\nКак прошёл звонок? Ваш ответ поможет всем отличать хозяев от риелторов.',
    en: '🤖 Kiki: yesterday you opened the contact of this flat.\n\n{card}\n\nHow did the call go? Your answer helps everyone tell owners from realtors.',
  } as L,
  fOwner: { uz: '🙋 Egasining o‘zi chiqdi', ru: '🙋 Ответил сам хозяин', en: '🙋 The owner answered' } as L,
  fFee: { uz: '💼 Vositachi, komissiya so‘radi', ru: '💼 Посредник, просил комиссию', en: '💼 A middleman asked for a fee' } as L,
  fTaken: { uz: '🔒 Allaqachon berilgan', ru: '🔒 Уже сдана', en: '🔒 Already let' } as L,
  fNoAnswer: { uz: '📵 Javob bermadi', ru: '📵 Не ответили', en: '📵 No answer' } as L,
  fNotYet: { uz: '⏳ Hali qo‘ng‘iroq qilmadim', ru: '⏳ Ещё не звонил(а)', en: '⏳ Haven’t called yet' } as L,
  fOff: { uz: '🔕 Bunday so‘ramang', ru: '🔕 Больше не спрашивать', en: '🔕 Don’t ask again' } as L,
  fOpen: { uz: 'Kalito’da ochish', ru: 'Открыть в Kalito', en: 'Open in Kalito' } as L,
  fThanks: {
    uz: '✅ Rahmat, javobingizni qayd qildim.', ru: '✅ Спасибо, ответ записал.', en: '✅ Thanks, noted.',
  } as L,
  fThanksFee: {
    uz: '✅ Rahmat! Bu e’lonni moderatorlarimiz tekshiradi.', ru: '✅ Спасибо! Модераторы проверят это объявление.', en: '✅ Thanks! Our moderators will check this listing.',
  } as L,
  fThanksTaken: {
    uz: '✅ Rahmat! E’lonni tekshirib, olib tashlaymiz. Radar sizga yangilarini yuboradi.', ru: '✅ Спасибо! Проверим и уберём объявление. Новые варианты пришлёт Радар.', en: '✅ Thanks! We’ll check and remove it. Radar will send you new ones.',
  } as L,
  fOffDone: { uz: '🔕 Yaxshi, endi qo‘ng‘iroqlar haqida so‘ramayman.', ru: '🔕 Хорошо, больше не буду спрашивать о звонках.', en: '🔕 OK, I won’t ask about calls anymore.' } as L,

  help: {
    uz: '🤖 Kiki shu yerda. Buyruqlar:\n/find — 3 ta savol bilan kvartira topish va Radar\n/price — e’lon narxini tekshirish\n/map — tumanlar bo‘yicha narxlar xaritasi\n/new — suhbatni yangidan boshlash\n\nYoki shunchaki yozing. Hech qachon kvartirani ko‘rmasdan oldindan to‘lov qilmang.',
    ru: '🤖 Кики на связи. Команды:\n/find — подбор квартиры по трём вопросам и Радар\n/price — проверить цену объявления\n/map — карта цен по районам\n/new — начать разговор заново\n\nИли просто напишите. Никогда не платите заранее, пока не увидели квартиру.',
    en: '🤖 Kiki here. Commands:\n/find — find a flat in three questions and turn Radar on\n/price — check a listing’s price\n/map — price map by district\n/new — start the chat over\n\nOr just write. Never pay before you see the flat.',
  } as L,
  mapText: { uz: '🗺 Tumanlar bo‘yicha ijara narxlari: rangi qancha to‘q bo‘lsa, shuncha qimmat.', ru: '🗺 Цены аренды по районам: чем темнее, тем дороже.', en: '🗺 Rent prices by district: the darker, the pricier.' } as L,
};

/** Survey answers (accounts.heard_from), in the order shown, two per row except the last row. */
export const HEARD: { code: string; label: L }[] = [
  { code: 'tg_channel', label: { uz: '📣 Telegram kanal yoki guruh', ru: '📣 Telegram-канал или группа', en: '📣 Telegram channel or group' } },
  { code: 'friend', label: { uz: '👫 Do‘st yoki tanish', ru: '👫 Друг или знакомый', en: '👫 A friend' } },
  { code: 'instagram', label: { uz: '📸 Instagram', ru: '📸 Instagram', en: '📸 Instagram' } },
  { code: 'tiktok', label: { uz: '🎵 TikTok', ru: '🎵 TikTok', en: '🎵 TikTok' } },
  { code: 'youtube', label: { uz: '▶️ YouTube', ru: '▶️ YouTube', en: '▶️ YouTube' } },
  { code: 'google', label: { uz: '🔍 Google', ru: '🔍 Google', en: '🔍 Google' } },
  { code: 'realtor', label: { uz: '🏘 Rieltor yoki uy egasi', ru: '🏘 Риелтор или хозяин', en: '🏘 A realtor or owner' } },
  { code: 'other', label: { uz: 'Boshqa', ru: 'Другое', en: 'Other' } },
  { code: 'skip', label: { uz: 'O‘tkazib yuborish', ru: 'Пропустить', en: 'Skip' } },
];

export const FOLLOWUP_ANSWERS = ['owner', 'fee', 'taken', 'no_answer', 'not_yet'] as const;
export type FollowupAnswer = typeof FOLLOWUP_ANSWERS[number];

export const BUDGETS = [300, 400, 500, 700, 1000, 1500];
export const usd = (n: number) => '$' + Math.round(n).toLocaleString('en-US').replace(/,/g, ' ');
export const fillIn = (s: string, p: Record<string, string | number>) => s.replace(/\{([a-z0-9_]+)\}/g, (_, k: string) => String(p[k] ?? ''));

/**
 * The /start welcome. `template` is the staff-edited text (Operations content bot.start) when there is one; its
 * {active} and {fresh} get the live numbers. Without numbers the line that carries them becomes a plain one.
 * Cut to a photo caption's 1024 characters.
 */
export function welcomeText(lang: Lang, stats: { active: number; new_24h: number } | null, template?: string | null): string {
  const t = template?.trim() || K.welcome[lang];
  let out: string;
  if (!stats) out = t.split('\n').map(line => (/\{(active|fresh)\}/.test(line) ? K.welcomeNoStats[lang] : line)).join('\n');
  else {
    const n = (x: number) => x.toLocaleString('en-US').replace(/,/g, ' ');
    out = fillIn(t, { active: n(stats.active), fresh: n(stats.new_24h) });
  }
  return out.length > 1024 ? out.slice(0, 1023) + '…' : out;
}

export const roomsLabel = (rooms: number[], lang: Lang) =>
  !rooms.length ? '' : rooms[0] >= 4 ? K.roomsPlus[lang] : rooms.length === 1 ? fillIn(K.roomsN[lang], { n: rooms[0] }) : fillIn(K.roomsN[lang], { n: rooms.join('–') });

/** «Chilonzor · 2 xonali · $500 gacha»: a Radar's terms in one line. */
export function termsLine(lang: Lang, t: Terms, districtName: (id: number) => string | null): string {
  const parts: string[] = [];
  const names = t.d.map(districtName).filter(Boolean) as string[];
  parts.push(names.length ? names.join(', ') : K.wholeCity[lang]);
  if (t.r.length) parts.push(roomsLabel(t.r, lang));
  if (t.max) parts.push(t.min ? `${usd(t.min)}–${usd(t.max)}` : fillIn(K.upTo[lang], { p: usd(t.max) }));
  if (t.o) parts.push(K.ownersOnly[lang]);
  return parts.join(' · ');
}

/** A Radar's terms, small enough for a button's callback_data (64 bytes): k:q:<d.d.d>:<r.r>:<max>:<min>:<o>. */
export type Terms = { d: number[]; r: number[]; max: number; min: number; o: boolean };
export function encodeTerms(t: Terms): string {
  return ['k:q', t.d.slice(0, 4).join('.'), t.r.slice(0, 4).join('.'), t.max || 0, t.min || 0, t.o ? 1 : 0].join(':');
}
export function decodeTerms(data: string): Terms | null {
  const m = /^k:q:([\d.]*):([\d.]*):(\d{1,6}):(\d{1,6}):([01])$/.exec(data);
  if (!m) return null;
  const list = (s: string, max: number) => s.split('.').filter(Boolean).map(Number).filter(n => Number.isInteger(n) && n >= 1 && n <= max);
  return { d: list(m[1], 1000), r: list(m[2], 10), max: Number(m[3]), min: Number(m[4]), o: m[5] === '1' };
}
/** Rooms for a Radar from a tap: 4 means «4 and more». */
export const roomsFromTap = (n: number) => (n >= 4 ? [4, 5, 6] : n >= 1 ? [n] : []);

export type Verdict = { kind: 'suspicious' | 'cheap' | 'fair' | 'high'; pct: number };
/** Price vs the district's market (median and quartiles of active rentals with the same rooms). */
export function verdict(price: number, m: { median_usd: number; p25_usd: number; p75_usd: number }): Verdict {
  const delta = Math.round(((price - m.median_usd) / m.median_usd) * 100);
  if (delta <= -30) return { kind: 'suspicious', pct: -delta };
  if (delta <= -10) return { kind: 'cheap', pct: -delta };
  if (delta >= 10 && price > m.p75_usd) return { kind: 'high', pct: delta };
  return { kind: 'fair', pct: Math.abs(delta) };
}
export function verdictText(lang: Lang, v: Verdict): string {
  const t = { suspicious: K.vSuspicious, cheap: K.vCheap, fair: K.vFair, high: K.vHigh }[v.kind][lang];
  return fillIn(t, { p: v.pct });
}

/**
 * Does a line of text read like a search Kiki can turn into a Radar? At least two of district, rooms and budget,
 * short, and not a question (questions go to the AI advisor).
 */
export function looksLikeSearch(text: string, f: { district_ids?: number[]; rooms?: number[]; price_max?: number; price_min?: number }): boolean {
  const t = text.trim();
  if (t.length > 160 || /[?？]/.test(t) || /\b(qancha|nechpul|сколько|почему|how much|why|qanday|как)\b/i.test(t)) return false;
  const have = [Boolean(f.district_ids?.length), Boolean(f.rooms?.length), Boolean(f.price_max || f.price_min)].filter(Boolean).length;
  return have >= 2;
}

/** A listing text to price-check: forwarded, or long with a price in it; or a Kalito link / #id. */
export function listingIdIn(text: string): number | null {
  const m = /(?:listing[/_]|kalito\.uz\/\S*?#|^#)(\d{1,9})\b/.exec(text.trim());
  return m ? Number(m[1]) : null;
}
export function looksLikeListing(text: string, forwarded: boolean): boolean {
  const hasPrice = /(\$|usd|у\.?е|dollar|доллар|сум|so['‘’]?m|млн|mln)/i.test(text) && /\d{2,}/.test(text);
  // an owner's or realtor's post offers a flat («сдаётся», «ijaraga beriladi»); a search asks for one («ищу», «kerak»)
  const offers = /(сда[её]тся|сдам|сдаю|в аренду|ijara(ga)? beril|beriladi|ijaraga|for rent|to let)/i.test(text);
  const asks = /(ищу|нужна|нужен|kerak|qidir|looking for)/i.test(text);
  return hasPrice && (forwarded || (offers && !asks && text.length >= 60) || text.length >= 240);
}
