import type { Lang } from '../../lib/errors.ts';

/** Bot message texts in uz/ru/en. Long texts staff edit live in Operations content (bot.start). */
type L = Record<Lang, string>;
export const T = {
  start: { uz: 'Assalomu alaykum! Makon Toshkentdagi ijara kvartiralarini bitta joyga yig‘adi: takrorlarsiz, rieltor belgisi va bozor narxi bilan.', ru: 'Здравствуйте! Makon собирает аренду квартир Ташкента в одном месте: без повторов, с отметкой «хозяин или риелтор» и обычной ценой.', en: 'Hi! Makon collects Tashkent flat rentals in one place: no duplicates, owner-or-realtor marks and the usual price.' } as L,
  open: { uz: 'Ilovani ochish', ru: 'Открыть приложение', en: 'Open the app' } as L,
  look: { uz: 'Ko‘rish', ru: 'Посмотреть', en: 'View' } as L,
  help: { uz: 'Radar sozlang: mos kvartira chiqishi bilan shu yerga xabar keladi. Hech qachon oldindan to‘lov qilmang.', ru: 'Настройте Радар: подходящие квартиры будут приходить сюда сразу. Никогда не платите заранее.', en: 'Set up Radar: matching flats arrive here right away. Never pay in advance.' } as L,
  match: { uz: 'Radar: yangi kvartira', ru: 'Радар: новая квартира', en: 'Radar: new flat' } as L,
  offer: { uz: 'So‘rovingizga yangi taklif keldi', ru: 'На ваш запрос пришло новое предложение', en: 'A new offer for your request' } as L,
  accepted: { uz: 'Mijoz taklifingizga «Qiziq» dedi, kontaktlar ochildi', ru: 'Клиент ответил «Интересно», контакты открыты', en: 'The client is interested, contacts are open' } as L,
  digest: { uz: 'Radar: bugun {n} ta yangi kvartira', ru: 'Радар: {n} новых квартир за сегодня', en: 'Radar: {n} new flats today' } as L,
  rooms: { uz: 'xonali', ru: 'комн.', en: 'rooms' } as L,
  floor: { uz: 'qavat', ru: 'эт.', en: 'fl.' } as L,
  below: { uz: 'bozordan {p}% arzon', ru: 'на {p}% ниже рынка', en: '{p}% below market' } as L,
};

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
