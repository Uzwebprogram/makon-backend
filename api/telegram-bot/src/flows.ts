import { readFileSync } from 'node:fs';
import type { Fail, Lang } from '../../lib/errors.ts';
import { callService } from '../../lib/internal.ts';
import { log } from '../../lib/log.ts';
import {
  BUDGETS, decodeTerms, encodeTerms, fillIn, FOLLOWUP_ANSWERS, HEARD, K, LANG_NAME, LANGS, listingIdIn, looksLikeListing, looksLikeSearch,
  roomsFromTap, roomsLabel, termsLine, usd, verdict, verdictText, welcomeText, type FollowupAnswer, type Terms,
} from './kiki.ts';
import { cardText, type Card } from './messages.ts';

/**
 * Kiki's flows in the bot: the welcome, three taps to a Radar, a Radar from a line of text, the price check,
 * the one-time «where did you hear about us» question and the question the day after a call.
 * Everything a person answers is stored in the services that own it (accounts, radar, listings); the bot keeps
 * only short-lived memory (language cache, «next text is a price check», the last text for «it was a question»).
 */
type TgReply = { ok?: boolean; result?: any } | 'blocked' | null;
export type Deps = {
  tg: (method: string, body: Record<string, unknown>, files?: Map<string, Buffer>) => Promise<TgReply>;
  appUrl: (path?: string, extra?: string) => string;
  advise: (chatId: number, userId: number, lang: Lang, text: string) => Promise<void>;
  internalToken: string;
  accountsUrl: string; listingsUrl: string; radarUrl: string; pipelineUrl: string; operationsUrl: string;
};
export type From = { id: number; first_name?: string; last_name?: string; username?: string; language_code?: string };
type BotUser = { id: string; lang: Lang; heard_from: string | null; heard_asked: boolean; followups_off: boolean; is_new: boolean; status: string };
type District = { id: number; slug: string; name_uz: string; name_ru: string; name_en: string; active?: boolean };
type Market = { district_id: number; rooms: number; listings: number; median_usd: number; p25_usd: number; p75_usd: number };

const COVER = (() => { try { return readFileSync(new URL('../assets/kalito-cover.jpg', import.meta.url)); } catch { return null; } })();

export function createFlows(d: Deps) {
  const call = <T>(base: string, path: string, body?: unknown, o: { lang?: Lang; timeoutMs?: number } = {}) =>
    callService<T>(base, path, { token: d.internalToken, body, lang: o.lang, timeoutMs: o.timeoutMs });

  // ---- people: account, language ---------------------------------------------------------------------
  const users = new Map<number, { u: BotUser; at: number }>();
  async function user(from: From, start = false, startParam?: string): Promise<BotUser | null> {
    const hit = users.get(from.id);
    if (hit && !start && Date.now() - hit.at < 10 * 60_000) return hit.u;
    try {
      const u = await call<BotUser>(d.accountsUrl, '/internal/v1/bot/user', {
        telegram_id: from.id, first_name: from.first_name, last_name: from.last_name, username: from.username, language_code: from.language_code,
        start, start_param: startParam,
      });
      users.set(from.id, { u, at: Date.now() });
      if (users.size > 20_000) users.delete(users.keys().next().value!);
      return u;
    } catch (err) {
      log('warn', 'bot user upsert failed', { error: String(err) });
      return null;
    }
  }
  const fallbackLang = (code?: string): Lang => (code === 'uz' || code === 'en' ? code : 'ru');
  async function langOf(from: From): Promise<Lang> { return (await user(from))?.lang ?? fallbackLang(from.language_code); }
  async function prefs(from: From, p: Record<string, unknown>) {
    try {
      const u = await call<BotUser>(d.accountsUrl, '/internal/v1/bot/prefs', { telegram_id: from.id, ...p });
      users.set(from.id, { u, at: Date.now() });
      return u;
    } catch (err) { log('warn', 'bot prefs failed', { error: String(err) }); return null; }
  }

  // ---- districts and market prices (cached) ----------------------------------------------------------
  let districtCache: { at: number; rows: District[] } | null = null;
  async function districts(): Promise<District[]> {
    if (districtCache && Date.now() - districtCache.at < 30 * 60_000) return districtCache.rows;
    try {
      const res = await call<{ items: District[] }>(d.listingsUrl, '/internal/v1/districts');
      districtCache = { at: Date.now(), rows: res.items.filter(x => x.active !== false) };
    } catch { /* keep the old list */ }
    return districtCache?.rows ?? [];
  }
  const dName = (ds: District[], lang: Lang) => (id: number) => {
    const x = ds.find(v => v.id === id);
    return x ? (x as any)['name_' + lang] as string : null;
  };
  async function market(districtId: number, rooms: number): Promise<Market | null> {
    try {
      const res = await call<{ items: Market[] }>(d.listingsUrl, '/internal/v1/market/summary', { rooms: [Math.min(rooms, 4)], district_ids: [districtId] });
      return res.items.find(x => x.district_id === districtId) ?? null;
    } catch { return null; }
  }

  // ---- welcome -----------------------------------------------------------------------------------------
  let coverId: string | null = null;
  function welcomeKeyboard(lang: Lang) {
    return { inline_keyboard: [
      [{ text: K.bOpen[lang], web_app: { url: d.appUrl() } }],
      [{ text: K.bFind[lang], callback_data: 'k:w' }],
      [{ text: K.bPrice[lang], callback_data: 'k:pc' }, { text: K.bMap[lang], web_app: { url: d.appUrl('map') } }],
      LANGS.filter(l => l !== lang).map(l => ({ text: LANG_NAME[l], callback_data: `k:l:${l}` })),
    ] };
  }
  async function stats() {
    try { return await call<{ active: number; new_24h: number }>(d.listingsUrl, '/internal/v1/stats/public', {}, { timeoutMs: 2500 }); } catch { return null; }
  }
  // staff edit the greeting in the admin (Operations content bot.start); cached for a minute
  let greeting: { at: number; items: { lang: string; text: string }[] } | null = null;
  async function greetingFor(lang: Lang): Promise<string | null> {
    if (!greeting || Date.now() - greeting.at > 60_000) {
      try { greeting = { at: Date.now(), items: (await call<{ items: { lang: string; text: string }[] }>(d.operationsUrl, '/internal/v1/content/bot.start', undefined, { timeoutMs: 2000 })).items }; }
      catch { greeting = { at: Date.now(), items: greeting?.items ?? [] }; }
    }
    return greeting.items.find(x => x.lang === lang)?.text ?? null;
  }
  const welcomeFor = async (lang: Lang) => welcomeText(lang, await stats(), await greetingFor(lang));

  async function welcome(chatId: number, from: From, startParam?: string) {
    const u = await user(from, true, startParam);
    const lang = u?.lang ?? fallbackLang(from.language_code);
    const caption = await welcomeFor(lang);
    const reply_markup = welcomeKeyboard(lang);
    if (COVER) {
      const files = coverId ? undefined : new Map([['cover', COVER]]);
      const res = await d.tg('sendPhoto', { chat_id: chatId, photo: coverId ?? 'attach://cover', caption, reply_markup }, files);
      const sizes = res && res !== 'blocked' ? res.result?.photo : null;
      if (sizes?.length) coverId = sizes[sizes.length - 1].file_id;
    } else {
      await d.tg('sendMessage', { chat_id: chatId, text: caption, reply_markup });
    }
    // the one-time question, a moment later, to people who have not answered it
    if (u && !u.heard_from && !u.heard_asked) {
      setTimeout(() => { askHeard(chatId, from, lang).catch(err => log('warn', 'heard question failed', { error: String(err) })); }, 2500);
    }
  }
  async function askHeard(chatId: number, from: From, lang: Lang) {
    const b = (code: string) => { const h = HEARD.find(x => x.code === code)!; return { text: h.label[lang], callback_data: `k:h:${code}` }; };
    const rows = [[b('tg_channel')], [b('friend'), b('instagram')], [b('tiktok'), b('youtube'), b('google')], [b('realtor')], [b('other'), b('skip')]];
    const res = await d.tg('sendMessage', { chat_id: chatId, text: K.heardQ[lang], reply_markup: { inline_keyboard: rows } });
    if (res !== 'blocked') await prefs(from, { heard_asked: true });
  }

  // ---- three taps to a Radar ---------------------------------------------------------------------------
  async function edit(chatId: number, messageId: number | undefined, text: string, reply_markup: unknown, isPhoto = false) {
    if (messageId && !isPhoto) {
      const res = await d.tg('editMessageText', { chat_id: chatId, message_id: messageId, text, reply_markup }).catch(() => null);
      if (res) return;
    }
    await d.tg('sendMessage', { chat_id: chatId, text, reply_markup });
  }
  async function stepDistrict(chatId: number, lang: Lang, messageId?: number, isPhoto = false) {
    const ds = (await districts()).slice().sort((a, b) => dName([a], lang)(a.id)!.localeCompare(dName([b], lang)(b.id)!));
    const rows: unknown[][] = [];
    for (let i = 0; i < ds.length; i += 3) rows.push(ds.slice(i, i + 3).map(x => ({ text: dName(ds, lang)(x.id)!, callback_data: `k:d:${x.id}` })));
    rows.push([{ text: K.anyDistrict[lang], callback_data: 'k:d:0' }]);
    await edit(chatId, messageId, K.qDistrict[lang], { inline_keyboard: rows }, isPhoto);
  }
  async function stepRooms(chatId: number, lang: Lang, district: number, messageId?: number) {
    const b = (n: number, label: string) => ({ text: label, callback_data: `k:r:${district}:${n}` });
    await edit(chatId, messageId, K.qRooms[lang], { inline_keyboard: [
      [b(1, '1'), b(2, '2'), b(3, '3'), b(4, '4+')], [b(0, K.anyRooms[lang])],
    ] });
  }
  async function stepBudget(chatId: number, lang: Lang, district: number, rooms: number, messageId?: number) {
    let text = K.qBudget[lang];
    // Kiki's hint: what such a flat usually costs there
    if (district && rooms) {
      const m = await market(district, rooms);
      const name = dName(await districts(), lang)(district);
      if (m && name) text += '\n\n' + fillIn(K.typical[lang], { place: name, rooms: roomsLabel(roomsFromTap(rooms), lang), p: usd(m.median_usd) });
    }
    const b = (max: number, label: string) => ({ text: label, callback_data: encodeTerms({ d: district ? [district] : [], r: roomsFromTap(rooms), max, min: 0, o: false }) });
    const opts = BUDGETS.map(p => b(p, fillIn(K.upTo[lang], { p: usd(p) })));
    await edit(chatId, messageId, text, { inline_keyboard: [opts.slice(0, 3), opts.slice(3, 6), [b(0, K.anyBudget[lang])]] });
  }

  async function turnRadarOn(chatId: number, from: From, lang: Lang, t: Terms, rawText: string | null, messageId?: number) {
    const u = await user(from);
    const what = termsLine(lang, t, dName(await districts(), lang));
    const open = { inline_keyboard: [[{ text: K.bRadar[lang], web_app: { url: d.appUrl('radar') } }]] };
    if (!u) { await edit(chatId, messageId, K.radarFail[lang], open); return; }
    // the Radar needs at least one term: «any / any / no limit» watches the whole city up to a generous budget
    const body: Record<string, unknown> = { account_id: u.id, district_ids: t.d, rooms: t.r, show_realtors: !t.o };
    if (t.max) body.price_max = t.max;
    if (t.min) body.price_min = t.min;
    if (!t.d.length && !t.r.length && !t.max) body.price_max = 100_000;
    if (rawText) body.raw_text = rawText.slice(0, 300);
    try {
      await call(d.radarUrl, '/internal/v1/requests', body);
    } catch (err) {
      const code = (err as Fail).details?.code;
      const text = code === 'REQUEST_LIMIT_REACHED' ? fillIn(K.radarLimit[lang], { n: 3 }) : K.radarFail[lang];
      log('warn', 'bot radar create failed', { code: code ?? null, error: String(err) });
      await edit(chatId, messageId, text, open);
      return;
    }
    let found = '';
    try {
      const res = await call<{ items: unknown[] }>(d.listingsUrl, '/internal/v1/listings/recent',
        { district_ids: t.d, rooms: t.r, price_max: t.max || null, price_min: t.min || null, owners_only: t.o, days: 7, limit: 50 });
      if (res.items.length) found = fillIn(K.found[lang], { n: res.items.length >= 50 ? '50+' : res.items.length });
    } catch { /* the count is a nicety */ }
    await edit(chatId, messageId, fillIn(K.radarOn[lang], { what, found }), open);
  }

  // ---- free text ---------------------------------------------------------------------------------------
  const priceMode = new Map<number, number>(); // user -> when «Check a price» was tapped
  const lastText = new Map<number, string>(); // user -> the text Kiki offered a Radar for («No, it was a question»)
  function remember<K, V>(m: Map<K, V>, k: K, v: V) { m.set(k, v); if (m.size > 5000) m.delete(m.keys().next().value!); }

  async function onText(chatId: number, from: From, text: string, forwarded: boolean) {
    const lang = await langOf(from);
    const id = listingIdIn(text);
    const pricing = Date.now() - (priceMode.get(from.id) ?? 0) < 15 * 60_000;
    if (id) { priceMode.delete(from.id); await priceOfListing(chatId, lang, id); return; }
    if (pricing || looksLikeListing(text, forwarded)) { priceMode.delete(from.id); await priceOfText(chatId, lang, text); return; }
    if (text.length <= 160) {
      try {
        const p = await call<{ filters: { district_ids?: number[]; rooms?: number[]; price_max?: number; price_min?: number; owners_only?: boolean } }>(
          d.listingsUrl, '/v1/search/parse', { text: text.slice(0, 300) }, { lang, timeoutMs: 15_000 });
        if (looksLikeSearch(text, p.filters)) {
          const t: Terms = { d: p.filters.district_ids ?? [], r: p.filters.rooms ?? [], max: p.filters.price_max ?? 0, min: p.filters.price_min ?? 0, o: Boolean(p.filters.owners_only) };
          remember(lastText, from.id, text);
          const what = termsLine(lang, t, dName(await districts(), lang));
          await d.tg('sendMessage', { chat_id: chatId, text: fillIn(K.understood[lang], { what }), reply_markup: { inline_keyboard: [
            [{ text: K.bYesRadar[lang], callback_data: encodeTerms(t) }], [{ text: K.bWasQuestion[lang], callback_data: 'k:ask' }],
          ] } });
          return;
        }
      } catch (err) { log('warn', 'bot search parse failed', { error: String(err) }); }
    }
    await d.advise(chatId, from.id, lang, text);
  }

  // ---- price check -------------------------------------------------------------------------------------
  type Extracted = { rooms: number; price_usd: number; district_id: number | null; owner_kind: string; commission_pct: number | null };
  async function priceOfText(chatId: number, lang: Lang, text: string) {
    await d.tg('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
    let x: Extracted | null = null;
    try {
      const res = await call<{ ok: boolean; result: Extracted }>(d.pipelineUrl, '/internal/v1/extract', { text: text.slice(0, 4000) }, { timeoutMs: 25_000 });
      if (res.ok) x = res.result;
    } catch (err) { log('warn', 'bot price extract failed', { error: String(err) }); }
    if (!x) { await d.tg('sendMessage', { chat_id: chatId, text: K.pcNoParse[lang] }); return; }
    if (!x.district_id) {
      // ask where: one tap per district, the flat's rooms and price ride along
      const ds = await districts();
      const rows: unknown[][] = [];
      for (let i = 0; i < ds.length; i += 3) rows.push(ds.slice(i, i + 3).map(v => ({
        text: dName(ds, lang)(v.id)!, callback_data: `k:p:${v.id}:${Math.min(x!.rooms, 9)}:${x!.price_usd}:${x!.owner_kind === 'realtor' ? x!.commission_pct ?? 50 : 0}`,
      })));
      await d.tg('sendMessage', { chat_id: chatId, text: K.pcWhere[lang], reply_markup: { inline_keyboard: rows } });
      return;
    }
    await sendPrice(chatId, lang, x.district_id, x.rooms, x.price_usd, x.owner_kind === 'realtor' ? x.commission_pct ?? 50 : 0);
  }
  async function priceOfListing(chatId: number, lang: Lang, id: number) {
    let c: (Card & { district?: { id?: number; name: string | null } | null; status?: string }) | null = null;
    try { c = (await call<{ items: any[] }>(d.listingsUrl, '/internal/v1/listings/lookup', { ids: [id] }, { lang })).items[0] ?? null; } catch { c = null; }
    if (!c?.district?.id) { await d.tg('sendMessage', { chat_id: chatId, text: K.pcNoParse[lang] }); return; }
    await sendPrice(chatId, lang, c.district.id, c.rooms, c.price_usd, c.owner_kind === 'realtor' ? c.commission_pct ?? 50 : 0, id);
  }
  async function sendPrice(chatId: number, lang: Lang, districtId: number, rooms: number, price: number, feePct: number, listingId?: number, messageId?: number) {
    const name = dName(await districts(), lang)(districtId) ?? '';
    const rl = rooms >= 4 ? K.roomsPlus[lang] : fillIn(K.roomsN[lang], { n: rooms });
    const lines = [fillIn(K.pcHead[lang], { place: name, rooms: rl, price: usd(price) }), ''];
    const m = await market(districtId, rooms);
    if (m) {
      lines.push(fillIn(K.pcMarket[lang], { rooms: rl, median: usd(m.median_usd), p25: usd(m.p25_usd), p75: usd(m.p75_usd), n: m.listings }));
      lines.push(verdictText(lang, verdict(price, m)));
    } else lines.push(K.pcNoData[lang]);
    if (feePct) lines.push('', fillIn(K.pcFee[lang], { p: feePct, fee: usd(price * feePct / 100) }));
    const rows: unknown[][] = [];
    if (listingId) rows.push([{ text: K.fOpen[lang], web_app: { url: d.appUrl(`listing/${listingId}`) } }]);
    // watch similar flats: same district and rooms, up to 10% above this price
    rows.push([{ text: K.bSimilarRadar[lang], callback_data: encodeTerms({ d: [districtId], r: roomsFromTap(Math.min(rooms, 4)), max: Math.round(price * 1.1 / 10) * 10, min: 0, o: false }) }]);
    rows.push([{ text: K.bMap[lang], web_app: { url: d.appUrl('map') } }]);
    await edit(chatId, messageId, lines.join('\n'), { inline_keyboard: rows });
  }

  // ---- the day after a call ----------------------------------------------------------------------------
  async function followupsTick() {
    // ask in the daytime only (Tashkent, UTC+5): 10:00 to 21:00
    const hour = (new Date().getUTCHours() + 5) % 24;
    if (hour < 10 || hour >= 21) return;
    let due: { account_id: string; listing_id: number; card: Card }[] = [];
    try { due = (await call<{ items: typeof due }>(d.listingsUrl, '/internal/v1/followups/due', { limit: 30 }, { lang: 'ru' })).items; } catch { return; }
    for (const f of due) {
      try {
        const a = await call<{ telegram_id: number; lang: Lang; status: string; followups_off?: boolean }>(d.accountsUrl, `/internal/v1/accounts/${f.account_id}`);
        if (a.followups_off || a.status !== 'active' || !a.telegram_id) continue;
        const lang = a.lang;
        // the card in the person's language
        let c = f.card;
        try { c = (await call<{ items: Card[] }>(d.listingsUrl, '/internal/v1/listings/lookup', { ids: [f.listing_id] }, { lang })).items[0] ?? c; } catch { /* keep */ }
        const text = fillIn(K.fuHead[lang], { card: cardText(c, lang) });
        const b = (a: FollowupAnswer, label: string) => ({ text: label, callback_data: `k:f:${f.listing_id}:${a}` });
        const reply_markup = { inline_keyboard: [
          [b('owner', K.fOwner[lang])], [b('fee', K.fFee[lang])], [b('taken', K.fTaken[lang]), b('no_answer', K.fNoAnswer[lang])], [b('not_yet', K.fNotYet[lang])],
          [{ text: K.fOpen[lang], web_app: { url: d.appUrl(`listing/${f.listing_id}`) } }], [{ text: K.fOff[lang], callback_data: 'k:f:off' }],
        ] };
        const photo = c.photo && /^\/v1\/img\//.test(c.photo) ? c.photo : null;
        const res = photo ? await sendPhotoFromGateway(a.telegram_id, photo, text, reply_markup) : await d.tg('sendMessage', { chat_id: a.telegram_id, text, reply_markup });
        log(res === 'blocked' ? 'warn' : 'info', 'kiki follow-up sent', { account_id: f.account_id, listing_id: f.listing_id, blocked: res === 'blocked' });
      } catch (err) { log('warn', 'kiki follow-up failed', { account_id: f.account_id, error: String(err) }); }
    }
  }
  let photoLoader: ((path: string) => Promise<Buffer | null>) | null = null;
  async function sendPhotoFromGateway(chatId: number, path: string, caption: string, reply_markup: unknown) {
    const buf = photoLoader ? await photoLoader(path) : null;
    if (!buf) return d.tg('sendMessage', { chat_id: chatId, text: caption, reply_markup });
    return d.tg('sendPhoto', { chat_id: chatId, photo: 'attach://p0', caption: caption.slice(0, 1024), reply_markup }, new Map([['p0', buf]]));
  }

  // ---- buttons -----------------------------------------------------------------------------------------
  type Q = { id: string; data?: string; from: From; message?: { chat?: { id: number }; message_id?: number; photo?: unknown[]; caption?: string; text?: string } };
  /** Kiki's buttons (k:...). Returns false when the data is not Kiki's. */
  async function onButton(q: Q): Promise<boolean> {
    const data = q.data ?? '';
    if (!data.startsWith('k:')) return false;
    const chatId = q.message?.chat?.id ?? q.from.id;
    const mid = q.message?.message_id;
    const isPhoto = Boolean(q.message?.photo);
    const ack = (text?: string) => d.tg('answerCallbackQuery', { callback_query_id: q.id, ...(text ? { text: text.slice(0, 190) } : {}) }).catch(() => {});
    const lang = await langOf(q.from);
    let m: RegExpExecArray | null;

    if (data === 'k:w') { await ack(); await stepDistrict(chatId, lang, mid, isPhoto); return true; }
    if ((m = /^k:d:(\d{1,4})$/.exec(data))) { await ack(); await stepRooms(chatId, lang, Number(m[1]), mid); return true; }
    if ((m = /^k:r:(\d{1,4}):(\d)$/.exec(data))) { await ack(); await stepBudget(chatId, lang, Number(m[1]), Number(m[2]), mid); return true; }
    const terms = decodeTerms(data);
    if (terms) {
      await ack();
      // from the welcome photo or a price check: answer in a new message, keep the one tapped
      const editable = !isPhoto && /^(🔎|🤖)/.test(q.message?.text ?? '');
      await turnRadarOn(chatId, q.from, lang, terms, editable ? lastText.get(q.from.id) ?? null : null, editable ? mid : undefined);
      return true;
    }
    if (data === 'k:ask') {
      await ack();
      const text = lastText.get(q.from.id);
      lastText.delete(q.from.id);
      if (mid) await d.tg('editMessageReplyMarkup', { chat_id: chatId, message_id: mid, reply_markup: { inline_keyboard: [] } }).catch(() => {});
      if (text) await d.advise(chatId, q.from.id, lang, text);
      return true;
    }
    if (data === 'k:pc') { await ack(); remember(priceMode, q.from.id, Date.now()); await d.tg('sendMessage', { chat_id: chatId, text: K.pcAsk[lang] }); return true; }
    if ((m = /^k:p:(\d{1,4}):(\d):(\d{2,6}):(\d{1,3})$/.exec(data))) {
      await ack();
      await sendPrice(chatId, lang, Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), undefined, mid);
      return true;
    }
    if ((m = /^k:l:(uz|ru|en)$/.exec(data))) {
      const l = m[1] as Lang;
      await ack(LANG_NAME[l]);
      await prefs(q.from, { lang: l });
      if (mid && isPhoto) await d.tg('editMessageCaption', { chat_id: chatId, message_id: mid, caption: await welcomeFor(l), reply_markup: welcomeKeyboard(l) }).catch(() => {});
      else await welcome(chatId, q.from);
      return true;
    }
    if ((m = /^k:h:([a-z_]{2,20})$/.exec(data)) && HEARD.some(h => h.code === m![1])) {
      await ack();
      await prefs(q.from, { heard_from: m[1], heard_asked: true });
      if (mid) await d.tg('editMessageText', { chat_id: chatId, message_id: mid, text: K.heardThanks[lang], reply_markup: { inline_keyboard: [] } }).catch(() => {});
      return true;
    }
    if (data === 'k:f:off') {
      await ack(K.fOffDone[lang]);
      await prefs(q.from, { followups_off: true });
      await closeFollowup(chatId, mid, isPhoto, q.message?.caption ?? q.message?.text ?? '', K.fOffDone[lang], null, lang);
      return true;
    }
    if ((m = /^k:f:(\d{1,12}):([a-z_]{3,10})$/.exec(data)) && (FOLLOWUP_ANSWERS as readonly string[]).includes(m[2])) {
      const listingId = Number(m[1]);
      const answer = m[2] as FollowupAnswer;
      const u = await user(q.from);
      let report: string | null = null;
      if (u) {
        try { report = (await call<{ report: string | null }>(d.listingsUrl, '/internal/v1/followups/answer', { account_id: u.id, listing_id: listingId, answer })).report; }
        catch (err) { log('warn', 'follow-up answer failed', { error: String(err) }); }
      }
      const thanks = answer === 'taken' ? K.fThanksTaken[lang] : report === 'realtor' ? K.fThanksFee[lang] : K.fThanks[lang];
      await ack(thanks);
      await closeFollowup(chatId, mid, isPhoto, q.message?.caption ?? q.message?.text ?? '', thanks, listingId, lang);
      return true;
    }
    await ack();
    return true;
  }
  /** The question stays in the chat with the answer under it and only «Open in Kalito» left. */
  async function closeFollowup(chatId: number, mid: number | undefined, isPhoto: boolean, body: string, note: string, listingId: number | null, lang: Lang) {
    if (!mid) return;
    const kept = body.split('\n\n').slice(0, -1).join('\n\n') || body;
    const text = `${kept}\n\n${note}`.slice(0, isPhoto ? 1024 : 4096);
    const reply_markup = { inline_keyboard: listingId ? [[{ text: K.fOpen[lang], web_app: { url: d.appUrl(`listing/${listingId}`) } }]] : [] };
    await d.tg(isPhoto ? 'editMessageCaption' : 'editMessageText', { chat_id: chatId, message_id: mid, ...(isPhoto ? { caption: text } : { text }), reply_markup }).catch(() => {});
  }

  // ---- commands ----------------------------------------------------------------------------------------
  async function onCommand(chatId: number, from: From, cmd: string, arg: string): Promise<boolean> {
    if (cmd === '/start') { await welcome(chatId, from, arg || undefined); return true; }
    const lang = await langOf(from);
    if (cmd === '/find') { await stepDistrict(chatId, lang); return true; }
    if (cmd === '/price') {
      if (arg) await onText(chatId, from, arg, true);
      else { remember(priceMode, from.id, Date.now()); await d.tg('sendMessage', { chat_id: chatId, text: K.pcAsk[lang] }); }
      return true;
    }
    if (cmd === '/map') { await d.tg('sendMessage', { chat_id: chatId, text: K.mapText[lang], reply_markup: { inline_keyboard: [[{ text: K.bMap[lang], web_app: { url: d.appUrl('map') } }]] } }); return true; }
    if (cmd === '/help') { await d.tg('sendMessage', { chat_id: chatId, text: K.help[lang], reply_markup: welcomeKeyboard(lang) }); return true; }
    if (cmd === '/lang') { await d.tg('sendMessage', { chat_id: chatId, text: '🌐', reply_markup: { inline_keyboard: [LANGS.map(l => ({ text: LANG_NAME[l], callback_data: `k:l:${l}` }))] } }); return true; }
    return false;
  }

  // ---- the bot's profile in Telegram (commands, descriptions) in three languages ------------------------
  async function setupProfile() {
    const COMMANDS: Record<Lang, [string, string][]> = {
      uz: [['start', 'Boshlash'], ['find', 'Kiki bilan kvartira topish'], ['price', 'E’lon narxini tekshirish'], ['map', 'Narxlar xaritasi'], ['help', 'Yordam'], ['lang', 'Til']],
      ru: [['start', 'Начать'], ['find', 'Подобрать квартиру с Кики'], ['price', 'Проверить цену объявления'], ['map', 'Карта цен'], ['help', 'Помощь'], ['lang', 'Язык']],
      en: [['start', 'Start'], ['find', 'Find a flat with Kiki'], ['price', 'Check a listing’s price'], ['map', 'Price map'], ['help', 'Help'], ['lang', 'Language']],
    };
    const SHORT: Record<Lang, string> = {
      uz: 'Toshkentda ijara kvartira: barcha e’lonlar bir joyda, adolatli narx va Radar. Yordamchi Kiki.',
      ru: 'Аренда квартир в Ташкенте: все объявления в одном месте, честная цена и Радар. Помощник Кики.',
      en: 'Flat rentals in Tashkent: every listing in one place, fair prices and Radar. Helper Kiki.',
    };
    const LONG: Record<Lang, string> = {
      uz: 'Kalito — Toshkentdagi ijara kvartiralari bir joyda.\n\n🔎 Kiki 3 ta savol bilan kvartira topadi va yangilarini darhol yuboradi\n💵 Har qanday e’lon narxini tuman bozori bilan solishtiradi\n🗺 Tumanlar bo‘yicha narxlar xaritasi\n🙋 Egasi va rieltor belgisi, takrorlarsiz',
      ru: 'Kalito — вся аренда квартир Ташкента в одном месте.\n\n🔎 Кики подберёт квартиру по трём вопросам и пришлёт новые сразу\n💵 Сравнит цену любого объявления с рынком района\n🗺 Карта цен по районам\n🙋 Отметка «хозяин или риелтор», без повторов',
      en: 'Kalito — every Tashkent flat rental in one place.\n\n🔎 Kiki finds a flat from three questions and sends new ones right away\n💵 Compares any listing’s price with its district market\n🗺 Price map by district\n🙋 Owner-or-realtor marks, no duplicates',
    };
    for (const lang of [...LANGS, null] as (Lang | null)[]) {
      const l = lang ?? 'ru';
      const scope = lang ? { language_code: lang } : {};
      await d.tg('setMyCommands', { commands: COMMANDS[l].map(([command, description]) => ({ command, description })), ...scope }).catch(err => log('warn', 'setMyCommands failed', { lang, error: String(err) }));
      await d.tg('setMyShortDescription', { short_description: SHORT[l], ...scope }).catch(err => log('warn', 'setMyShortDescription failed', { lang, error: String(err) }));
      await d.tg('setMyDescription', { description: LONG[l], ...scope }).catch(err => log('warn', 'setMyDescription failed', { lang, error: String(err) }));
    }
  }

  return {
    onButton, onCommand, onText, setupProfile, followupsTick,
    setPhotoLoader: (f: (path: string) => Promise<Buffer | null>) => { photoLoader = f; },
  };
}
