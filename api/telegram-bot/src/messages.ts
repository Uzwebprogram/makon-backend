import type { Lang } from '../../lib/errors.ts';

/** Bot message texts in uz/ru/en. Long texts staff edit live in Operations content (bot.start). */
type L = Record<Lang, string>;
export const T = {
  start: { uz: 'Assalomu alaykum! Kalito Toshkentdagi ijara kvartiralarini bitta joyga yig‘adi: takrorlarsiz, rieltor belgisi va bozor narxi bilan.', ru: 'Здравствуйте! Kalito собирает аренду квартир Ташкента в одном месте: без повторов, с отметкой «хозяин или риелтор» и обычной ценой.', en: 'Hi! Kalito collects Tashkent flat rentals in one place: no duplicates, owner-or-realtor marks and the usual price.' } as L,
  open: { uz: 'Ilovani ochish', ru: 'Открыть приложение', en: 'Open the app' } as L,
  look: { uz: 'Ko‘rish', ru: 'Посмотреть', en: 'View' } as L,
  help: { uz: 'Radar sozlang: mos kvartiralar shu yerga soatiga bir marta bitta post bo‘lib keladi. Hech qachon oldindan to‘lov qilmang.', ru: 'Настройте Радар: подходящие квартиры будут приходить сюда одним постом раз в час. Никогда не платите заранее.', en: 'Set up Radar: matching flats arrive here as one post once an hour. Never pay in advance.' } as L,
  match: { uz: 'Radar: yangi kvartira', ru: 'Радар: новая квартира', en: 'Radar: new flat' } as L,
  offer: { uz: 'So‘rovingizga yangi taklif keldi', ru: 'На ваш запрос пришло новое предложение', en: 'A new offer for your request' } as L,
  accepted: { uz: 'Mijoz taklifingizga «Qiziq» dedi, kontaktlar ochildi', ru: 'Клиент ответил «Интересно», контакты открыты', en: 'The client is interested, contacts are open' } as L,
  digest: { uz: 'Radar: bugun {n} ta yangi kvartira', ru: 'Радар: {n} новых квартир за сегодня', en: 'Radar: {n} new flats today' } as L,
  viewAll: { uz: 'Ko‘rish ({n})', ru: 'Смотреть ({n})', en: 'View ({n})' } as L,
  openListing: { uz: 'Kalitoda ochish', ru: 'Открыть в Kalito', en: 'Open in Kalito' } as L,
  next: { uz: 'Keyingisi ▶ ({i}/{n})', ru: 'Следующая ▶ ({i}/{n})', en: 'Next ▶ ({i}/{n})' } as L,
  position: { uz: '{i}/{n} kvartira', ru: 'Квартира {i} из {n}', en: 'Flat {i} of {n}' } as L,
  lastOne: { uz: 'Bu tanlovdagi oxirgi kvartira.', ru: 'Это последняя квартира подборки.', en: 'That was the last flat of this selection.' } as L,
  moreInApp: { uz: 'Yana {n} ta kvartira ilovada', ru: 'Ещё {n} в приложении', en: '{n} more in the app' } as L,
  offerFromRealtor: { uz: '🤝 Rieltor so‘rovingizga {n} taklif qildi', ru: '🤝 Риелтор предложил {n} по вашему запросу', en: '🤝 A realtor offered {n} for your request' } as L,
  offerFromOwner: { uz: '🤝 Uy egasi so‘rovingizga {n} taklif qildi', ru: '🤝 Хозяин предложил {n} по вашему запросу', en: '🤝 An owner offered {n} for your request' } as L,
  offerNoteRealtor: { uz: '🤝 Rieltor so‘rovingiz bo‘yicha xabar yubordi', ru: '🤝 Риелтор написал по вашему запросу', en: '🤝 A realtor wrote about your request' } as L,
  offerNoteOwner: { uz: '🤝 Uy egasi so‘rovingiz bo‘yicha xabar yubordi', ru: '🤝 Хозяин написал по вашему запросу', en: '🤝 An owner wrote about your request' } as L,
  offerHint: { uz: '✅ «Takliflar»da «Qiziq» tugmasini bosing, kontakt ochiladi', ru: '✅ В «Предложениях» нажмите «Интересно», и контакт откроется', en: '✅ In Offers tap «Interested» to open the contact' } as L,
  openOffers: { uz: 'Takliflar', ru: 'Предложения', en: 'Offers' } as L,
  openRadar: { uz: 'Radarni ochish', ru: 'Открыть Радар', en: 'Open Radar' } as L,
  gone: { uz: 'Bu tanlov eskirgan. Yangi kvartiralar ilovada.', ru: 'Эта подборка устарела. Свежие квартиры в приложении.', en: 'This selection has expired. Fresh flats are in the app.' } as L,
  owner: { uz: 'Egasidan', ru: 'От хозяина', en: 'From the owner' } as L,
  realtor: { uz: 'Rieltor, komissiya {p}%', ru: 'Риелтор, комиссия {p}%', en: 'Realtor, {p}% fee' } as L,
  perMonth: { uz: 'oyiga', ru: 'в месяц', en: 'per month' } as L,
  flat: { uz: '{r} xonali kvartira', ru: '{r}-комнатная квартира', en: '{r}-room flat' } as L,
  rooms: { uz: 'xonali', ru: 'комн.', en: 'rooms' } as L,
  floor: { uz: 'qavat', ru: 'эт.', en: 'fl.' } as L,
  loginCode: { uz: 'Kalito kabinetiga kirish kodi: {code}\nQurilma: {device}\nIP: {ip}\nKod {min} daqiqa amal qiladi. Kodni hech kimga bermang.\n\nSiz kiryapsizmi? Brauzer ekranidagi raqamni bosing. Ekranda raqamni ko‘rmasangiz, «Bu men emas»ni bosing.', ru: 'Код для входа в кабинет Kalito: {code}\nУстройство: {device}\nIP: {ip}\nКод действует {min} мин. Никому его не сообщайте.\n\nЭто вы входите? Нажмите число, которое видите на экране браузера. Если числа перед вами нет, нажмите «Это не я».', en: 'Kalito cabinet sign-in code: {code}\nDevice: {device}\nIP: {ip}\nThe code is valid for {min} min. Never share it.\n\nIs this you? Tap the number shown in your browser. If you see no number on your screen, tap «Not me».' } as L,
  loginNo: { uz: '❌ Bu men emas', ru: '❌ Это не я', en: '❌ Not me' } as L,
  loginApproved: { uz: '✅ Kirish tasdiqlandi ({device}). Brauzerga qayting.', ru: '✅ Вход подтверждён ({device}). Вернитесь в браузер.', en: '✅ Sign-in confirmed ({device}). Go back to the browser.' } as L,
  loginDenied: { uz: '❌ Kirish rad etildi. Agar bu siz bo‘lmasangiz, kodni hech kimga bermang.', ru: '❌ Вход отклонён. Если это были не вы, никому не сообщайте код.', en: '❌ Sign-in declined. If it wasn’t you, never share the code.' } as L,
  loginMismatch: { uz: '❌ Raqam mos kelmadi, kirish rad etildi. Agar bu siz bo‘lsangiz, brauzerda qaytadan boshlang.', ru: '❌ Число не совпало, вход отклонён. Если это были вы, начните вход в браузере заново.', en: '❌ The number did not match, sign-in declined. If it was you, start again in the browser.' } as L,
  loginStale: { uz: 'Bu kirish so‘rovi eskirgan.', ru: 'Этот запрос на вход уже недействителен.', en: 'This sign-in request is no longer valid.' } as L,
  cabinet: { uz: 'Rieltor va agentliklar kabineti: e’lonlar, mijozlar so‘rovlari va jamoa. Kompyuterda ham ochiladi.', ru: 'Кабинет риелтора и агентства: объявления, запросы клиентов и команда. Открывается и на компьютере.', en: 'Realtor and agency cabinet: listings, client requests and team. Works on a computer too.' } as L,
  agencyInvite: { uz: '«{agency}» agentligi sizni Kalito jamoasiga taklif qilmoqda. Taklifni kabinetda qabul qilishingiz mumkin.', ru: 'Агентство «{agency}» приглашает вас в команду Kalito. Принять приглашение можно в кабинете.', en: 'The agency «{agency}» invites you to its Kalito team. You can accept the invitation in the cabinet.' } as L,
  agencyJoined: { uz: '{name} taklifni qabul qildi va endi jamoangizda.', ru: '{name} принял(а) приглашение и теперь в вашей команде.', en: '{name} accepted the invitation and is now in your team.' } as L,
  agent: { uz: 'Agent', ru: 'Агент', en: 'An agent' } as L,
  openCabinet: { uz: 'Kabinetni ochish', ru: 'Открыть кабинет', en: 'Open the cabinet' } as L,
  aiHint: { uz: 'Savolingizni oddiy so‘z bilan yozing, masalan: «Yunusobodda oilaga 2 xonali, 600$ gacha nima bor?» yoki «Chilonzorda 3 xonali uchun 700$ normal narxmi?». Kalito maslahatchisi faqat bizdagi e’lonlar va narxlar asosida javob beradi.', ru: 'Напишите вопрос своими словами, например: «Что есть в Юнусабаде для семьи, двушка до 600$?» или «700$ за трёшку в Чиланзаре это нормально?». Консультант Kalito отвечает только по нашим объявлениям и ценам.', en: 'Ask in your own words, for example: «What 2-room flats for a family are there in Yunusabad under $600?» or «Is $700 normal for a 3-room flat in Chilanzar?». The Kalito advisor answers only from our listings and prices.' } as L,
  aiNew: { uz: '🔄 Yangi suhbat', ru: '🔄 Новый разговор', en: '🔄 New chat' } as L,
  aiReset: { uz: 'Yangi suhbat boshlandi. Savolingizni yozing.', ru: 'Начали заново. Напишите ваш вопрос.', en: 'Started over. Write your question.' } as L,
  aiLeft: { uz: 'Bugun yana {n} ta savol berishingiz mumkin.', ru: 'Сегодня можно задать ещё {n} вопр.', en: '{n} questions left today.' } as L,
  aiAll: { uz: 'Hammasini ilovada ko‘rish', ru: 'Все варианты в приложении', en: 'See all in the app' } as L,
  below: { uz: 'bozordan {p}% arzon', ru: 'на {p}% ниже рынка', en: '{p}% below market' } as L,
  footerListing: { uz: 'Kalitoda ochish', ru: 'Открыть в Kalito', en: 'Open in Kalito' } as L,
  footerApp: { uz: 'Toshkentdagi ijara kvartiralari Kalitoda', ru: 'Вся аренда Ташкента в Kalito', en: 'All Tashkent rentals in Kalito' } as L,
};

/** Where Kalito's signature under a post points: the mini-app link and the bot/channel handles (from env). */
export type Footer = { appLink: string; bot: string; channel: string };
export type TextLink = { type: 'text_link'; offset: number; length: number; url: string };

const HANDLE = /^[A-Za-z0-9_]{5,32}$/;
const APP_LINK = /^https:\/\/t\.me\/[A-Za-z0-9_]{3,64}\/[A-Za-z0-9_]{3,64}$/;
const handle = (h: string) => { const x = h.trim().replace(/^https:\/\/t\.me\//, '').replace(/^@/, ''); return HANDLE.test(x) ? x : ''; };

/**
 * The signature settings, checked: an app link that is not https://t.me/<bot>/<app> or a malformed handle is
 * dropped (the post then goes out without it) rather than put in front of clients. The bot's name defaults to
 * the one in the app link, so renaming the bot is one variable.
 */
export function footerConfig(env: { appLink?: string; bot?: string; channel?: string }): Footer {
  const appLink = (env.appLink ?? '').trim().replace(/\/+$/, '');
  const ok = APP_LINK.test(appLink);
  return {
    appLink: ok ? appLink : '',
    bot: handle(env.bot || (ok ? appLink.split('/')[3] : '')),
    channel: handle(env.channel ?? ''),
  };
}

/**
 * Adds Kalito's signature under a post, the way realtors sign theirs: «👉 Open in Kalito · @channel · @bot».
 * «Open in Kalito» is a link to the mini-app (to this flat when `route` is given, e.g. listing/42), so the post
 * still leads to us after it is forwarded; @handles are clickable on their own. Returns the text and the
 * Telegram entity for the link (offsets in UTF-16 units, which is what JS string lengths count).
 */
export function withFooter(text: string, lang: Lang, f: Footer, route = ''): { text: string; entities: TextLink[] } {
  const link = f.appLink ? (route ? `${f.appLink}?startapp=${route.replace('/', '_')}` : f.appLink) : '';
  const handles = [f.channel, f.bot].filter(Boolean).map(h => '@' + h);
  if (!link && !handles.length) return { text, entities: [] };
  let out = `${text}\n\n👉 `;
  const entities: TextLink[] = [];
  if (link) {
    const label = (route ? T.footerListing : T.footerApp)[lang];
    entities.push({ type: 'text_link', offset: out.length, length: label.length, url: link });
    out += label;
  }
  if (handles.length) out += (link ? ' · ' : '') + handles.join(' · ');
  return { text: out, entities };
}

/** Templates other services may ask the bot to send by key (POST /internal/v1/broadcast { template, params, lang }). */
export const TEMPLATES = ['agencyInvite', 'agencyJoined'] as const;
export type Template = typeof TEMPLATES[number];

/** A template in the recipient's language with {params} filled in (missing ones become empty, never "{x}"). */
export function fill(template: Template, lang: Lang, params: Record<string, unknown> = {}): string {
  const p: Record<string, string> = { ...Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v ?? '').slice(0, 120)])) };
  if (template === 'agencyJoined' && !p.name?.trim()) p.name = T.agent[lang];
  return T[template][lang].replace(/\{([a-z_]+)\}/g, (_, k: string) => p[k] ?? '');
}

/** True when url is on the same origin (scheme, host, port) as base; a prefix check would let https://cab.uz.evil.com through. */
export function sameOrigin(url: unknown, base: string): boolean {
  if (typeof url !== 'string' || !base) return false;
  try { return new URL(url).origin === new URL(base).origin; } catch { return false; }
}

export type Listing = { id: number; rooms: number; area: number | null; floor: number | null; price_usd: number; district: string | null; market_delta_pct: number | null };

export function listingLine(l: Listing, lang: Lang): string {
  const parts = [`${l.rooms} ${T.rooms[lang]}`];
  if (l.area) parts.push(`${l.area} м²`);
  if (l.floor) parts.push(`${l.floor} ${T.floor[lang]}`);
  parts.push(`$${l.price_usd}`);
  let s = parts.join(' · ');
  if (l.market_delta_pct !== null && l.market_delta_pct <= -10) s += `\n${T.below[lang].replace('{p}', String(Math.abs(l.market_delta_pct)))}`;
  return s;
}

/** Text and the mini-app route (hash path) the button opens. */
export function compose(kind: string, lang: Lang, data: Record<string, any>): { text: string; path: string } {
  const l = data.listing as Listing | null;
  switch (kind) {
    case 'match': return { text: `${T.match[lang]}\n${l ? listingLine(l, lang) : ''}`, path: l ? `listing/${l.id}` : 'feed' };
    case 'offer': return { text: `${T.offer[lang]}${l ? '\n' + listingLine(l, lang) : ''}`, path: 'offers' };
    case 'offer_accepted': return { text: T.accepted[lang], path: 'profile' };
    case 'digest': return { text: T.digest[lang].replace('{n}', String(data.count ?? 0)), path: 'feed' };
    default: return { text: T.help[lang], path: 'feed' };
  }
}

/** A flat as the digest carries it (a listings card, photo already an opaque /v1/img path). */
export type Card = {
  id: number; rooms: number; area: number | null; floor: number | null; floors: number | null; price_usd: number;
  district: { name: string | null } | null; landmark: string | null; owner_kind: string; commission_pct: number | null;
  photo: string | null; market: { delta_pct: number | null } | null;
};

const plural = (n: number, one: string, few: string, many: string) => {
  const a = n % 10, b = n % 100;
  return a === 1 && b !== 11 ? one : a >= 2 && a <= 4 && (b < 12 || b > 14) ? few : many;
};
const usd = (n: number) => '$' + n.toLocaleString('en-US').replace(/,/g, ' ');

/**
 * The short selling text under the digest album. Several wordings so the hourly post does not read the same
 * every time; the variant is picked from the digest id, so a retry sends the same text.
 */
export function digestText(lang: Lang, cards: Card[], total: number, seed: string, offers = 0): string {
  const prices = cards.map(c => c.price_usd).filter(p => p > 0);
  const from = prices.length ? Math.min(...prices) : null;
  const below = cards.filter(c => (c.market?.delta_pct ?? 0) <= -10).length;
  const districts = [...new Set(cards.map(c => c.district?.name).filter(Boolean))].slice(0, 3) as string[];
  const pick = <T>(xs: T[]) => xs[[...seed].reduce((s, ch) => (s * 31 + ch.charCodeAt(0)) >>> 0, 7) % xs.length];
  if (lang === 'ru') {
    const flats = `${total} ${plural(total, 'новая квартира', 'новые квартиры', 'новых квартир')}`;
    const head = pick([
      `🏠 Радар нашёл ${flats} под ваш запрос`,
      `🔥 Свежая подборка: ${flats} по вашему Радару`,
      `✨ ${flats[0].toUpperCase() + flats.slice(1)} под ваши условия, пока их не сняли`,
    ]);
    const lines = [head, ''];
    if (districts.length) lines.push(`📍 ${districts.join(', ')}`);
    if (from) lines.push(`💵 от ${usd(from)} в месяц`);
    if (below) lines.push(`📉 ${below} ${plural(below, 'квартира', 'квартиры', 'квартир')} ниже рыночной цены`);
    if (offers) lines.push(`✅ ${offers} ${plural(offers, 'лучшая уже ждёт', 'лучшие уже ждут', 'лучших уже ждут')} вас в «Предложениях»: нажмите «Интересно», и контакт откроется`);
    lines.push('', pick(['Хорошие варианты уходят за пару часов: посмотрите первыми.', 'Смотрите сейчас, пока хозяева не нашли жильцов.', 'Без дублей и с честной ценой рынка.']));
    return lines.join('\n');
  }
  if (lang === 'uz') {
    const lines = [`🏠 Radar so‘rovingiz bo‘yicha ${total} ta yangi kvartira topdi`, ''];
    if (districts.length) lines.push(`📍 ${districts.join(', ')}`);
    if (from) lines.push(`💵 oyiga ${usd(from)} dan`);
    if (below) lines.push(`📉 ${below} tasi bozor narxidan arzon`);
    if (offers) lines.push(`✅ ${offers} tasi «Takliflar»da: «Qiziq» tugmasini bosing, kontakt ochiladi`);
    lines.push('', 'Yaxshi variantlar tez ketadi: birinchi bo‘lib ko‘ring.');
    return lines.join('\n');
  }
  const lines = [`🏠 Radar found ${total} new ${total === 1 ? 'flat' : 'flats'} for your request`, ''];
  if (districts.length) lines.push(`📍 ${districts.join(', ')}`);
  if (from) lines.push(`💵 from ${usd(from)} per month`);
  if (below) lines.push(`📉 ${below} below the market price`);
  if (offers) lines.push(`✅ ${offers} of them are in Offers: tap «Interested» to open the contact`);
  lines.push('', 'Good flats go fast: be the first to look.');
  return lines.join('\n');
}

/** One flat as its own post: key facts only, never where it was found. */
export function cardText(c: Card, lang: Lang): string {
  const title = c.rooms > 0 ? T.flat[lang].replace('{r}', String(c.rooms)) : (lang === 'ru' ? 'Студия' : lang === 'uz' ? 'Studiya' : 'Studio');
  const place = [c.district?.name, c.landmark].filter(Boolean).join(', ');
  const lines = [`🏠 ${title}${place ? '\n📍 ' + place : ''}`, `💵 ${usd(c.price_usd)} ${T.perMonth[lang]}`];
  const delta = c.market?.delta_pct;
  if (delta !== null && delta !== undefined && delta <= -10) lines[1] += ` · ${T.below[lang].replace('{p}', String(Math.abs(delta)))}`;
  const facts = [c.area ? `${c.area} м²` : '', c.floor ? `${c.floor}${c.floors ? '/' + c.floors : ''} ${T.floor[lang]}` : ''].filter(Boolean);
  if (facts.length) lines.push(`📐 ${facts.join(' · ')}`);
  if (c.owner_kind === 'realtor') lines.push(`👤 ${T.realtor[lang].replace('{p}', String(c.commission_pct ?? 50))}`);
  else if (c.owner_kind === 'owner' || c.owner_kind === 'verified') lines.push(`👤 ${T.owner[lang]}`);
  return lines.join('\n');
}

const flats = (n: number, lang: Lang) => lang === 'ru' ? (n === 1 ? 'квартиру' : `${n} ${plural(n, 'квартиру', 'квартиры', 'квартир')}`)
  : lang === 'uz' ? (n === 1 ? 'kvartira' : `${n} ta kvartira`) : (n === 1 ? 'a flat' : `${n} flats`);

/**
 * A realtor's or owner's offer to a client's request, in the same format as Kalito's own picks (the digest):
 * the flats' photos above, then the text. One flat gets its full card; several get one line each.
 * Only the head line says who sent it. The sender's note is quoted as is (Telegram shows it as plain text).
 */
export function offerText(lang: Lang, cards: Card[], fromKind: string, message?: string | null): string {
  const realtor = fromKind !== 'owner';
  const note = (message ?? '').trim().slice(0, 500);
  const lines: string[] = [];
  if (!cards.length) lines.push((realtor ? T.offerNoteRealtor : T.offerNoteOwner)[lang]);
  else lines.push((realtor ? T.offerFromRealtor : T.offerFromOwner)[lang].replace('{n}', flats(cards.length, lang)), '');
  if (cards.length === 1) lines.push(cardText(cards[0], lang));
  else if (cards.length > 1) {
    const prices = cards.map(c => c.price_usd).filter(p => p > 0);
    const districts = [...new Set(cards.map(c => c.district?.name).filter(Boolean))].slice(0, 3) as string[];
    if (districts.length) lines.push(`📍 ${districts.join(', ')}`);
    if (prices.length) lines.push(`💵 ${lang === 'ru' ? 'от ' + usd(Math.min(...prices)) + ' в месяц' : lang === 'uz' ? 'oyiga ' + usd(Math.min(...prices)) + ' dan' : 'from ' + usd(Math.min(...prices)) + ' per month'}`);
    lines.push('');
    cards.forEach((c, i) => {
      const title = c.rooms > 0 ? T.flat[lang].replace('{r}', String(c.rooms)) : (lang === 'ru' ? 'Студия' : lang === 'uz' ? 'Studiya' : 'Studio');
      lines.push(`${i + 1}. ${[title, c.district?.name, usd(c.price_usd)].filter(Boolean).join(' · ')}`);
    });
  }
  if (note) lines.push('', `💬 ${note}`);
  lines.push('', T.offerHint[lang]);
  return lines.join('\n');
}
