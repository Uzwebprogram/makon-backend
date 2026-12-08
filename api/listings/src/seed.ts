// Demo catalogue for local development: posts from fake channels run through the real ingest rules,
// so reposts, duplicate candidates, realtor detection and market prices all show up. Idempotent.
import pg from 'pg';
import { tx } from '../../lib/http.ts';
import { ingest, type IngestInput } from './ingest.ts';
import { recompute } from './market.ts';

const pool = new pg.Pool();
const PHOTOS = ['/demo/block.jpg', '/demo/complex.jpg', '/demo/kitchen.jpg', '/demo/living.jpg', '/demo/studio.jpg', '/demo/tower.jpg'];
const CHANNELS = ['@uylar_toshkent', '@arenda_tashkent', '@kvartira_chilonzor', '@toshkent_uylar', '@arzon_kvartira', '@kvartira_uz'];
const LANDMARKS: Record<number, string[]> = {
  2: ['9-й квартал, м. Новза', 'Чиланзар-1, м. Чиланзар', '19-й квартал'], 4: ['ул. Шахрисабз', 'м. Ойбек', 'Госпитальный рынок'],
  5: ['м. Буюк Ипак Йули', 'Карасу-4', 'ТТЗ'], 7: ['рядом с Чорсу', 'Себзор'], 8: ['м. Беруни', 'Каракамыш'], 9: ['Кукча', 'Чорсу-Учтепа'],
  10: ['Малая кольцевая', 'ул. Бобура'], 11: ['4-й квартал, м. Минор', 'Юнусабад-13', 'м. Шахристан'], 6: ['Сергели-6', 'Спутник'],
  3: ['Куйлюк', 'м. Тузель'], 1: ['Бектемир центр'], 12: ['Янгихаят массив'],
};
const BASE: Record<number, number> = { 1: 330, 2: 480, 3: 700, 4: 950 };
const DISTRICT_K: Record<number, number> = { 1: 0.7, 2: 0.95, 3: 0.85, 4: 1.25, 5: 1.15, 6: 0.75, 7: 0.9, 8: 0.95, 9: 0.8, 10: 1.1, 11: 1.15, 12: 0.7 };

let seed = 42;
const rnd = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };
const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)];

function post(i: number, o: Partial<IngestInput> & { district_id: number; rooms: number }): IngestInput {
  const area = o.area ?? Math.round(o.rooms * 22 + 12 + rnd() * 14);
  const floors = o.floors ?? pick([4, 5, 9, 12, 16]);
  const floor = o.floor ?? 1 + Math.floor(rnd() * floors);
  const price = o.price_usd ?? Math.round((BASE[o.rooms] ?? 500) * DISTRICT_K[o.district_id] * (0.85 + rnd() * 0.3) / 10) * 10;
  const owner = o.owner_kind ?? (rnd() < 0.45 ? 'owner' : 'realtor');
  const landmark = o.landmark ?? pick(LANDMARKS[o.district_id] ?? ['центр']);
  const text = owner === 'owner'
    ? `#ijara #egasidan ${o.rooms} xonali, ${area} m², ${floor}/${floors} qavat. ${landmark}. Yevroremont, mebel va texnika bor. ${price}$ + kommunal. Rieltorlar bezovta qilmasin.`
    : `Сдаётся ${o.rooms}-комн. квартира, ${landmark}, ${area} м², ${floor}/${floors}. Новый ремонт. ${price}$. Услуга риелтора 50%.`;
  const hours = o.posted_at ? 0 : Math.floor(rnd() * 24 * 20);
  return {
    channel: o.channel ?? pick(CHANNELS), message_id: o.message_id ?? 1000 + i, posted_at: o.posted_at ?? new Date(Date.now() - hours * 3600_000).toISOString(),
    text, photos: o.photos ?? [PHOTOS[i % PHOTOS.length]], rooms: o.rooms, area, floor, floors, price_usd: price, district_id: o.district_id,
    landmark, owner_kind: owner, commission_pct: owner === 'realtor' ? 50 : null,
    phone: o.phone ?? `+99890${String(1000000 + Math.floor(rnd() * 8999999))}`, telegram: o.telegram ?? null, description: text,
  };
}

const inputs: IngestInput[] = [];
let i = 0;
for (let d = 1; d <= 12; d++) for (const rooms of [1, 2, 2, 3]) inputs.push(post(i++, { district_id: d, rooms }));
// The prototype's flats, so the mini-app looks like the approved design.
inputs.push(post(i++, { district_id: 11, rooms: 2, area: 62, floor: 5, floors: 9, price_usd: 550, owner_kind: 'owner', landmark: '4-й квартал, м. Минор', photos: ['/demo/block.jpg'], phone: '+998901234512', channel: '@uylar_toshkent', posted_at: new Date(Date.now() - 12 * 60_000).toISOString() }));
inputs.push(post(i++, { district_id: 5, rooms: 3, area: 84, floor: 7, floors: 12, price_usd: 780, owner_kind: 'realtor', landmark: 'м. Буюк Ипак Йули', photos: ['/demo/complex.jpg'], phone: '+998935550011', channel: '@arenda_tashkent', posted_at: new Date(Date.now() - 40 * 60_000).toISOString() }));
inputs.push(post(i++, { district_id: 2, rooms: 1, area: 38, floor: 3, floors: 4, price_usd: 340, owner_kind: 'owner', landmark: '9-й квартал, м. Новза', photos: ['/demo/studio.jpg'], phone: '+998977001122', channel: '@kvartira_chilonzor', posted_at: new Date(Date.now() - 60 * 60_000).toISOString() }));
inputs.push(post(i++, { district_id: 10, rooms: 2, area: 70, floor: 14, floors: 16, price_usd: 650, owner_kind: 'realtor', landmark: 'Малая кольцевая', photos: ['/demo/tower.jpg'], phone: '+998946667788', channel: '@toshkent_uylar', posted_at: new Date(Date.now() - 120 * 60_000).toISOString() }));
inputs.push(post(i++, { district_id: 7, rooms: 2, area: 48, floor: 2, floors: 5, price_usd: 290, owner_kind: 'unknown', landmark: 'рядом с Чорсу', photos: ['/demo/kitchen.jpg'], phone: '+998991112233', channel: '@arzon_kvartira', posted_at: new Date(Date.now() - 180 * 60_000).toISOString() }));
// Reposts of the Yunusabad flat in other channels (same phone): become history on one card.
inputs.push({ ...inputs[inputs.length - 5], channel: '@arenda_tashkent', message_id: 7001, price_usd: 590, posted_at: new Date(Date.now() - 5 * 86400_000).toISOString() });
inputs.push({ ...inputs[inputs.length - 6], channel: '@kvartira_uz', message_id: 7002, price_usd: 600, posted_at: new Date(Date.now() - 11 * 86400_000).toISOString() });
// Same flat, different phone: lands as a duplicate candidate for moderators.
inputs.push(post(i++, { district_id: 11, rooms: 2, area: 61, floor: 5, floors: 9, price_usd: 560, owner_kind: 'realtor', landmark: 'Юнусабад-4', photos: ['/demo/living.jpg'], phone: '+998900009988', channel: '@toshkent_uylar' }));

await tx(pool, async db => {
  let created = 0;
  for (const x of inputs) if ((await ingest(db, x)).outcome === 'created') created++;
  await recompute(db);
  console.log(JSON.stringify({ level: 'info', msg: 'seeded listings', posts: inputs.length, created }));
});
await pool.end();
