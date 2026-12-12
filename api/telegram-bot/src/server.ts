import { integer, optional, required, url } from '../../lib/env.ts';
import { Fail, type Lang } from '../../lib/errors.ts';
import { header, ok, onShutdown, Router, sameSecret, serve } from '../../lib/http.ts';
import { callService } from '../../lib/internal.ts';
import { log } from '../../lib/log.ts';
import { int, intList, oneOf, reqStr } from '../../lib/valid.ts';
import { createFlows } from './flows.ts';
import { cardText, compose, digestText, fill, footerConfig, offerText, sameOrigin, T, TEMPLATES, withFooter, type Card, type Template, type TextLink } from './messages.ts';

/**
 * Telegram bot: answers /start with a button that opens the mini-app, and delivers Radar messages.
 * Without TELEGRAM_BOT_TOKEN it runs in log mode (messages are printed, not sent) so the stack works locally.
 */
const token = optional('TELEGRAM_BOT_TOKEN');
const apiBase = url('TELEGRAM_API_URL', 'https://api.telegram.org');
const miniAppUrl = url('MINI_APP_URL', 'http://localhost:5174');
const webhookSecret = optional('TELEGRAM_WEBHOOK_SECRET');
const webhookUrl = optional('TELEGRAM_WEBHOOK_URL');
const internalToken = required('INTERNAL_TOKEN');
const operationsUrl = url('OPERATIONS_URL', '');
const radarUrl = url('RADAR_URL', '');
// Photos are fetched from our own gateway (sealed /v1/img paths) and uploaded to Telegram, so Telegram and
// the client never see the site or channel a flat came from.
const gatewayUrl = url('GATEWAY_URL', '');
const listingsUrl = url('LISTINGS_URL', '');
// the pipeline reads a listing text (rules, then Claude) for Kiki's price check
const pipelineUrl = url('PIPELINE_URL', '');
const accountsUrl = url('ACCOUNTS_URL', '');
// Кабинет риелтора/агентства: a web_app button opens it signed in (Telegram signs the launch data)
const cabinetUrl = url('CABINET_URL', '');
// Kalito's signature under flat posts (link to the mini-app, @channel, @bot); empty settings leave posts unsigned
const footer = footerConfig({ appLink: optional('TELEGRAM_APP_LINK'), bot: optional('TELEGRAM_BOT_USERNAME'), channel: optional('TELEGRAM_CHANNEL') });
// event id -> time; best-effort dedupe on top of the senders' outboxes
const sent = new Map<string, number>();

type TgReply = { ok?: boolean; result?: any; description?: string; parameters?: { retry_after?: number } };

/** Calls the Bot API with JSON, or multipart when photos are uploaded. Returns 'blocked' if the user blocked the bot. */
async function tg(method: string, body: Record<string, unknown>, files?: Map<string, Buffer>): Promise<TgReply | 'blocked' | null> {
  if (!token) {
    log('info', 'telegram (log mode)', { method, chat_id: body.chat_id, text: String(body.text ?? body.caption ?? '').slice(0, 300), photos: files?.size ?? 0 });
    return null;
  }
  let payload: string | FormData = JSON.stringify(body);
  if (files?.size) {
    const f = new FormData();
    for (const [k, v] of Object.entries(body)) if (v !== undefined) f.append(k, typeof v === 'string' ? v : JSON.stringify(v));
    for (const [name, buf] of files) f.append(name, new Blob([new Uint8Array(buf)], { type: 'image/jpeg' }), `${name}.jpg`);
    payload = f;
  }
  const res = await fetch(`${apiBase}/bot${token}/${method}`, {
    method: 'POST', headers: typeof payload === 'string' ? { 'content-type': 'application/json' } : {}, body: payload, signal: AbortSignal.timeout(files?.size ? 45_000 : 8000),
  }).catch(() => null);
  if (!res) throw new Fail('SERVICE_UNAVAILABLE', { upstream: 'telegram' });
  const j = await res.json().catch(() => ({})) as TgReply;
  if (res.status === 403) return 'blocked'; // the user blocked the bot: nothing to retry
  if (!j.ok) throw new Fail(res.status === 429 ? 'RATE_LIMITED' : 'SERVICE_UNAVAILABLE', { upstream: 'telegram', description: j.description }, j.parameters?.retry_after);
  return j;
}

/**
 * Mini-app link that opens a given screen. The route goes in the query (?open=listing/42), not the hash:
 * Telegram puts its launch data (tgWebAppData) into the hash, so a hash route does not survive the launch.
 */
const appUrl = (path = '', extra = '') => {
  const q = [extra, path ? 'open=' + encodeURIComponent(path) : ''].filter(Boolean).join('&');
  return `${miniAppUrl}/${q ? '?' + q : ''}`;
};
const appButton = (lang: Lang, path = '', label = T.open[lang]) => ({
  inline_keyboard: [[{ text: label, web_app: { url: appUrl(path) } }]],
});
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

// sealed photo path -> Telegram file_id, so a photo is uploaded once and reused (album, then the one-by-one posts)
const fileIds = new Map<string, string>();
function rememberFile(path: string, id: string) {
  fileIds.set(path, id);
  if (fileIds.size > 5000) fileIds.delete(fileIds.keys().next().value!);
}

/** A listing photo as JPEG from our gateway, or null. Only our own opaque /v1/img paths are fetched. */
async function loadPhoto(path: string | null): Promise<Buffer | null> {
  if (!path || !gatewayUrl || !/^\/v1\/img\/[A-Za-z0-9_\-/]+$/.test(path)) return null;
  try {
    const res = await fetch(`${gatewayUrl}${path}?w=1200`, { headers: { accept: 'image/jpeg' }, signal: AbortSignal.timeout(20_000) });
    // the gateway answers a failed origin with a tiny beige PNG tile: not worth showing
    if (!res.ok || res.headers.get('content-type') !== 'image/jpeg') return null;
    const buf = Buffer.from(await res.arrayBuffer());
    return buf.length > 2000 ? buf : null;
  } catch { return null; }
}

/** Photo for a Telegram call: a cached file_id, or an upload slot (attach://pN) with the bytes. */
async function photoInput(c: Card, slot: string, files: Map<string, Buffer>): Promise<string | null> {
  if (!c.photo) return null;
  const cached = fileIds.get(c.photo);
  if (cached) return cached;
  const buf = await loadPhoto(c.photo);
  if (!buf) return null;
  files.set(slot, buf);
  return `attach://${slot}`;
}
const lastFileId = (msg: any): string | undefined => msg?.photo?.[msg.photo.length - 1]?.file_id;

/**
 * Radar digest: ONE post. An album with one photo per flat (up to 10) and the selling text right under it with
 * a "Смотреть" button; with a single photo it is one photo message with the text as its caption.
 */
async function sendDigest(chatId: number, lang: Lang, d: { digest_id: string; count: number; offers: number; listings: Card[] }, eventId: string): Promise<unknown> {
  const cards = d.listings.slice(0, 10);
  const text = digestText(lang, cards, d.count, d.digest_id, d.offers);
  const button = { inline_keyboard: [
    [{ text: T.viewAll[lang].replace('{n}', String(Math.min(d.count, 10))), callback_data: `dg:${d.digest_id}` }],
    ...(d.offers ? [[{ text: `${T.openOffers[lang]} (${d.offers})`, web_app: { url: appUrl('offers') } }]] : []),
  ] };
  return postCards(chatId, cards, text, button, eventId, lang);
}

/**
 * One post for several flats, the way Kalito's own picks arrive: an album with one photo per flat and the text
 * right under it with the buttons; one photo becomes a photo message with the text as caption; no photo, text alone.
 */
async function postCards(chatId: number, cards: Card[], body: string, button: unknown, eventId: string, lang: Lang): Promise<unknown> {
  const { text, entities } = withFooter(body, lang, footer);
  const files = new Map<string, Buffer>();
  const withPhoto: { card: Card; media: string }[] = [];
  const inputs = await Promise.all(cards.map((c, i) => photoInput(c, `p${i}`, files)));
  cards.forEach((card, i) => { if (inputs[i]) withPhoto.push({ card, media: inputs[i]! }); });

  if (withPhoto.length >= 2 && sent.has(eventId + ':album')) {
    // a retry after the album went out but the text did not: send only the text
    return tg('sendMessage', { chat_id: chatId, text, entities, reply_markup: button, disable_web_page_preview: true });
  }
  if (withPhoto.length >= 2) {
    const res = await tg('sendMediaGroup', { chat_id: chatId, media: withPhoto.map(x => ({ type: 'photo', media: x.media })) }, files);
    if (res === 'blocked') return res;
    sent.set(eventId + ':album', Date.now());
    (res?.result ?? []).forEach((m: any, i: number) => { const id = lastFileId(m); if (id && withPhoto[i]) rememberFile(withPhoto[i].card.photo!, id); });
    await sleep(300);
    return tg('sendMessage', { chat_id: chatId, text, entities, reply_markup: button, disable_web_page_preview: true });
  }
  if (withPhoto.length === 1) {
    const res = await tg('sendPhoto', { chat_id: chatId, photo: withPhoto[0].media, caption: text, caption_entities: entities, reply_markup: button }, files);
    const id = res && res !== 'blocked' ? lastFileId(res.result) : undefined;
    if (id) rememberFile(withPhoto[0].card.photo!, id);
    return res;
  }
  return tg('sendMessage', { chat_id: chatId, text, entities, reply_markup: button, disable_web_page_preview: true });
}

/**
 * A realtor's or owner's offer: the same post as Kalito's picks (photos, then the text), with the sender named in
 * the head line and a button to the client's Offers, where each flat waits for «Интересно».
 */
async function sendOffer(chatId: number, lang: Lang, d: { listings: Card[]; from_kind: string; message?: string | null }, eventId: string): Promise<unknown> {
  const cards = d.listings.slice(0, 10);
  const text = offerText(lang, cards, d.from_kind, d.message);
  const n = Math.max(cards.length, 1);
  const button = { inline_keyboard: [[{ text: `${T.openOffers[lang]} (${n})`, web_app: { url: appUrl('offers') } }]] };
  return postCards(chatId, cards, text, button, eventId, lang);
}

/**
 * "Смотреть" / "Следующая": ONE flat of the digest at a time. All its photos as an album with the facts under
 * the first photo, then a short message with «Открыть в Kalito» and «Следующая» (albums cannot carry buttons).
 * A flat with a single photo is one photo post with both buttons.
 */
async function sendOne(chatId: number, lang: Lang, digestId: string, c: Card & { photos?: string[] }, index: number, count: number, total: number): Promise<void> {
  const open = [{ text: T.openListing[lang], web_app: { url: appUrl(`listing/${c.id}`) } }];
  const rows: unknown[][] = [open];
  if (index + 1 < count) rows.push([{ text: T.next[lang].replace('{i}', String(index + 2)).replace('{n}', String(count)), callback_data: `dn:${digestId}:${index + 1}` }]);
  else if (total > count) rows.push([{ text: T.moreInApp[lang].replace('{n}', String(total - count)), web_app: { url: appUrl('radar') } }]);
  const reply_markup = { inline_keyboard: rows };
  // the album's caption is what people forward: sign it with a link that opens this flat
  const { text: caption, entities } = withFooter(cardText(c, lang), lang, footer, `listing/${c.id}`);
  const position = T.position[lang].replace('{i}', String(index + 1)).replace('{n}', String(count));
  const paths = [...new Set([c.photo, ...(c.photos ?? [])].filter((p): p is string => Boolean(p)))].slice(0, 10);
  const files = new Map<string, Buffer>();
  const media = (await Promise.all(paths.map((p, i) => photoInput({ ...c, photo: p }, `p${i}`, files)))).map((m, i) => ({ m, p: paths[i] })).filter(x => x.m);
  if (media.length >= 2) {
    const res = await tg('sendMediaGroup', { chat_id: chatId, media: media.map((x, i) => ({ type: 'photo', media: x.m, ...(i === 0 ? { caption, caption_entities: entities } : {}) })) }, files);
    if (res === 'blocked') return;
    (res?.result ?? []).forEach((msg: any, i: number) => { const id = lastFileId(msg); if (id && media[i]) rememberFile(media[i].p, id); });
    await sleep(300);
    await tg('sendMessage', { chat_id: chatId, text: index + 1 < count ? position : `${position}. ${T.lastOne[lang]}`, reply_markup });
    return;
  }
  const res = media.length
    ? await tg('sendPhoto', { chat_id: chatId, photo: media[0].m, caption: `${caption}\n\n${position}`, caption_entities: entities, reply_markup }, files)
    : await tg('sendMessage', { chat_id: chatId, text: `${caption}\n\n${position}`, entities, reply_markup, disable_web_page_preview: true });
  const id = media.length && res && res !== 'blocked' ? lastFileId(res.result) : undefined;
  if (id) rememberFile(media[0].p, id);
}

// digest + user + position -> time the button was last handled: a double tap must not send the flat twice
const opened = new Map<string, number>();
async function onDigestButton(q: { id: string; from: { id: number; language_code?: string }; message?: { chat?: { id: number } } }, digestId: string, index = 0) {
  const tapKey = `${digestId}:${q.from.id}:${index}`;
  if (Date.now() - (opened.get(tapKey) ?? 0) < 30_000) { await tg('answerCallbackQuery', { callback_query_id: q.id }).catch(() => {}); return; }
  opened.set(tapKey, Date.now());
  if (opened.size > 5000) opened.delete(opened.keys().next().value!);
  const lang = langOf(q.from.language_code);
  const chatId = q.message?.chat?.id ?? q.from.id;
  let data: { total: number; count: number; index: number; listing: Card & { photos?: string[] } } | null = null;
  try {
    data = await callService(radarUrl, `/internal/v1/digests/${digestId}?telegram_id=${q.from.id}&index=${index}`, { token: internalToken });
  } catch { data = null; }
  await tg('answerCallbackQuery', { callback_query_id: q.id }).catch(() => {});
  if (!data?.listing) { await tg('sendMessage', { chat_id: chatId, text: T.gone[lang], reply_markup: appButton(lang, 'radar', T.openRadar[lang]) }); return; }
  await sendOne(chatId, lang, digestId, data.listing, data.index, Math.min(data.count, 10), data.total);
}
const langOf = (code: unknown): Lang => (code === 'uz' || code === 'en' ? code : 'ru');

/**
 * A number or «Это не я» under a cabinet sign-in code: accounts checks it is the same Telegram user and that the
 * number is the one the browser shows (number matching).
 */
async function onLoginButton(q: { id: string; from: { id: number; language_code?: string }; message?: { chat?: { id: number }; message_id?: number } }, loginId: string, number: number | null) {
  const lang = langOf(q.from.language_code);
  let res: { result: string; device?: string } = { result: 'unknown' };
  try {
    res = await callService(accountsUrl, '/internal/v1/web-login/decide', {
      token: internalToken, body: { login_id: loginId, telegram_id: q.from.id, ...(number === null ? { decision: 'deny' } : { decision: 'approve', number }) },
    });
  } catch (err) { log('warn', 'login decide failed', { error: String(err) }); }
  const text = res.result === 'approved' ? T.loginApproved[lang].replace('{device}', res.device ?? '')
    : res.result === 'mismatch' ? T.loginMismatch[lang] : res.result === 'denied' ? T.loginDenied[lang] : T.loginStale[lang];
  await tg('answerCallbackQuery', { callback_query_id: q.id, text: text.slice(0, 190) }).catch(() => {});
  // the code goes away from the chat once it has been used either way
  if (q.message?.chat?.id && q.message.message_id) await tg('editMessageText', { chat_id: q.message.chat.id, message_id: q.message.message_id, text }).catch(() => {});
}

type AdvisorReply = { status: 'ok' | 'limit' | 'off' | 'busy' | 'error'; text: string; remaining: number | null; listings: (Card & { district?: { name?: string } | null })[] };
const ADVISOR_FAIL: Record<Lang, string> = {
  uz: 'Hozir javob bera olmadim. Birozdan keyin yozing yoki ilovada qidiring.',
  ru: 'Сейчас не получилось ответить. Напишите чуть позже или поищите в приложении.',
  en: 'Could not answer right now. Try later or search in the app.',
};
/**
 * AI advisor in the chat: «typing…», then Claude's answer with one button per flat it named (opens that flat in the
 * mini-app), «Все варианты в приложении» and «Новый разговор». Over the daily limit or when AI is off, a plain notice.
 */
async function advise(chatId: number, userId: number, lang: Lang, text: string): Promise<void> {
  await tg('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
  // Telegram shows «typing» for ~5 s; keep it on while Claude works
  const typing = setInterval(() => { tg('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {}); }, 4500);
  let res: AdvisorReply | null = null;
  try {
    res = await callService<AdvisorReply>(operationsUrl, '/internal/v1/ai/advisor', { token: internalToken, timeoutMs: 90_000, body: { subject: `tg:${userId}`, lang, text, channel: 'bot' } });
  } catch (err) {
    log('warn', 'advisor call failed', { error: String(err) });
  } finally {
    clearInterval(typing);
  }
  if (!res) { await tg('sendMessage', { chat_id: chatId, text: ADVISOR_FAIL[lang], reply_markup: appButton(lang) }); return; }
  const rows: unknown[][] = res.listings.slice(0, 5).map(c => [{
    text: `#${c.id} · ${c.rooms} ${T.rooms[lang]} · $${c.price_usd}${c.district?.name ? ' · ' + c.district.name : ''}`.slice(0, 60),
    web_app: { url: appUrl(`listing/${c.id}`) },
  }]);
  if (res.status === 'ok') rows.push([{ text: T.aiAll[lang], web_app: { url: appUrl() } }], [{ text: T.aiNew[lang], callback_data: 'ai:new' }]);
  else rows.push([{ text: T.open[lang], web_app: { url: appUrl() } }]);
  const left = res.status === 'ok' && res.remaining !== null && res.remaining <= 3 ? `\n\n${T.aiLeft[lang].replace('{n}', String(res.remaining))}` : '';
  await tg('sendMessage', { chat_id: chatId, text: (res.text + left).slice(0, 4000), reply_markup: { inline_keyboard: rows }, disable_web_page_preview: true });
}

const kiki = createFlows({ tg, appUrl, advise, internalToken, accountsUrl, listingsUrl, radarUrl, pipelineUrl, operationsUrl });
kiki.setPhotoLoader(loadPhoto);

const r = new Router();

// Telegram calls this through the gateway; it proves itself with the secret_token we set in setWebhook.
r.post('/v1/telegram/webhook', async c => {
  if (!webhookSecret || !sameSecret(header(c.req, 'x-telegram-bot-api-secret-token') ?? '', webhookSecret)) throw new Fail('FORBIDDEN');
  const update = await c.json();
  const cb = update.callback_query as { id: string; data?: string; from: { id: number; language_code?: string }; message?: { chat?: { id: number } } } | undefined;
  const wl = cb?.data ? /^wl:([0-9a-f-]{36}):(n|\d{2})$/.exec(cb.data) : null;
  if (cb && wl) {
    await onLoginButton(cb, wl[1], wl[2] === 'n' ? null : Number(wl[2]));
    return ok({ ok: true });
  }
  // «Смотреть» (dg:<digest>) opens the first flat, «Следующая» (dn:<digest>:<n>) the next one
  const dg = cb?.data ? /^(?:dg:([0-9a-f-]{36})|dn:([0-9a-f-]{36}):(\d{1,2}))$/.exec(cb.data) : null;
  if (cb && dg) {
    // answer Telegram at once; the album goes out in the background (photos take a few seconds)
    onDigestButton(cb, dg[1] ?? dg[2], dg[3] ? Number(dg[3]) : 0).catch(err => log('warn', 'digest button failed', { error: String(err) }));
    return ok({ ok: true });
  }
  if (cb?.data?.startsWith('k:')) {
    // Kiki's buttons; answered in the background so Telegram gets its 200 at once
    kiki.onButton(cb as Parameters<typeof kiki.onButton>[0]).catch(err => log('warn', 'kiki button failed', { error: String(err) }));
    return ok({ ok: true });
  }
  if (cb?.data === 'ai:new') {
    const lang = langOf(cb.from.language_code);
    await callService(operationsUrl, '/internal/v1/ai/advisor/reset', { token: internalToken, body: { subject: `tg:${cb.from.id}` } }).catch(() => {});
    await tg('answerCallbackQuery', { callback_query_id: cb.id, text: T.aiReset[lang] }).catch(() => {});
    return ok({ ok: true });
  }
  const msg = update.message as { chat?: { id: number; type?: string }; text?: string; caption?: string; forward_origin?: unknown; forward_date?: number;
    from?: { id: number; first_name?: string; last_name?: string; username?: string; language_code?: string } } | undefined;
  // a forwarded listing usually comes as a photo with a caption: read the caption as its text
  if (msg && typeof msg.text !== 'string' && typeof msg.caption === 'string' && (msg.forward_origin || msg.forward_date)) msg.text = msg.caption;
  if (msg?.chat?.id && typeof msg.text === 'string') {
    const lang = langOf(msg.from?.language_code);
    // a reply Telegram refused must not fail the webhook: a 5xx makes Telegram resend the same update again and again
    try {
      const [cmd, ...rest] = msg.text.trim().split(/\s+/);
      const command = cmd.startsWith('/') ? cmd.toLowerCase().replace(/@\w+$/, '') : '';
      if (command && msg.from && await kiki.onCommand(msg.chat.id, msg.from, command, rest.join(' ').slice(0, 64))) { /* Kiki's commands */ }
      else if (msg.text.startsWith('/cabinet') && cabinetUrl) await tg('sendMessage', { chat_id: msg.chat.id, text: T.cabinet[lang], reply_markup: { inline_keyboard: [[{ text: T.openCabinet[lang], web_app: { url: cabinetUrl } }]] } });
      else if (msg.text.startsWith('/help')) await tg('sendMessage', { chat_id: msg.chat.id, text: `${T.help[lang]}\n\n${T.aiHint[lang]}`, reply_markup: appButton(lang) });
      else if (msg.text.startsWith('/new')) {
        await callService(operationsUrl, '/internal/v1/ai/advisor/reset', { token: internalToken, body: { subject: `tg:${msg.from?.id ?? msg.chat.id}` } }).catch(() => {});
        await tg('sendMessage', { chat_id: msg.chat.id, text: T.aiReset[lang] });
      } else if (!msg.text.startsWith('/') && (msg.chat.type ?? 'private') === 'private' && msg.text.trim().length >= 2 && msg.from) {
        // plain words: a search becomes a Radar offer, a listing text a price check, anything else goes to the AI advisor
        // (in the background: it takes a few seconds)
        kiki.onText(msg.chat.id, msg.from, msg.text, Boolean(msg.forward_origin ?? msg.forward_date)).catch(err => log('warn', 'kiki reply failed', { error: String(err) }));
      }
    } catch (err) {
      log('warn', 'bot reply failed', { chat_id: msg.chat.id, command: msg.text.startsWith('/') ? msg.text.split(/\s/)[0].slice(0, 32) : null, error: String(err) });
    }
  }
  return ok({ ok: true });
});

r.post('/internal/v1/send', async c => {
  const b = await c.json();
  const eventId = reqStr(b, 'event_id', { max: 64 });
  if (sent.has(eventId)) return ok({ duplicate: true });
  const chatId = int(b, 'telegram_id', { min: 1 })!;
  const lang = oneOf(b, 'lang', ['uz', 'ru', 'en'] as const)!;
  const kind = oneOf(b, 'kind', ['match', 'offer', 'offer_accepted', 'digest'] as const)!;
  const data = (b.data ?? {}) as Record<string, any>;
  if (kind === 'digest' && Array.isArray(data.listings) && typeof data.digest_id === 'string') {
    const res = await sendDigest(chatId, lang, { digest_id: data.digest_id, count: Number(data.count) || data.listings.length, offers: Number(data.offers) || 0, listings: data.listings }, eventId);
    // one line per hourly post, so "the post did not come" can be checked in the logs
    log(res === 'blocked' ? 'warn' : 'info', res === 'blocked' ? 'digest not delivered: user blocked the bot' : 'digest sent',
      { account_id: data.account_id ?? null, digest_id: data.digest_id, listings: data.listings.length, offers: Number(data.offers) || 0 });
  } else if (kind === 'offer' && typeof data.from_kind === 'string') {
    // older events carry one listing; batches carry listings
    const listings: Card[] = Array.isArray(data.listings) ? data.listings : data.listing ? [data.listing] : [];
    const res = await sendOffer(chatId, lang, { listings, from_kind: data.from_kind, message: typeof data.message === 'string' ? data.message : null }, eventId);
    log(res === 'blocked' ? 'warn' : 'info', res === 'blocked' ? 'offer not delivered: user blocked the bot' : 'offer sent',
      { account_id: data.account_id ?? null, request_id: data.request_id ?? null, listings: listings.length, from_kind: data.from_kind });
  } else {
    const m = compose(kind, lang, data);
    await tg('sendMessage', { chat_id: chatId, text: m.text, reply_markup: appButton(lang, m.path, T.look[lang]), disable_web_page_preview: true });
  }
  sent.set(eventId, Date.now());
  if (sent.size > 10_000) {
    const cutoff = Date.now() - 3600_000;
    for (const [k, t] of [...sent]) if (t < cutoff) sent.delete(k);
  }
  return ok({ sent: true, mode: token ? 'telegram' : 'log' });
});

// A cabinet sign-in code with three numbers (number matching) and «Это не я». Never deduplicated: every attempt has its own code.
r.post('/internal/v1/login-code', async c => {
  const b = await c.json();
  const chatId = int(b, 'telegram_id', { min: 1 })!;
  const lang = oneOf(b, 'lang', ['uz', 'ru', 'en'] as const) ?? 'ru';
  const code = reqStr(b, 'code', { pattern: /^\d{6}$/ });
  const loginId = reqStr(b, 'login_id', { pattern: /^[0-9a-f-]{36}$/ });
  const deviceName = String(b.device ?? '').slice(0, 60);
  const ipText = String(b.ip ?? '').slice(0, 64) || '—';
  const choices = intList(b, 'choices', { min: 10, max: 99, maxItems: 3 })!;
  if (choices.length !== 3 || new Set(choices).size !== 3) throw new Fail('VALIDATION_ERROR', { field: 'choices' });
  const minutes = int(b, 'ttl_min', { min: 1, max: 60, optional: true }) ?? 5;
  const text = T.loginCode[lang].replace('{code}', code).replace('{device}', deviceName).replace('{ip}', ipText).replace('{min}', String(minutes));
  const res = await tg('sendMessage', {
    chat_id: chatId, text, protect_content: true,
    reply_markup: { inline_keyboard: [choices.map(n => ({ text: String(n), callback_data: `wl:${loginId}:${n}` })), [{ text: T.loginNo[lang], callback_data: `wl:${loginId}:n` }]] },
  });
  return ok({ status: res === 'blocked' ? 'blocked' : 'sent', mode: token ? 'telegram' : 'log' });
});

// Broadcasts (Рост → Рассылки): plain text and an optional button that opens a mini-app screen.
// Service notices send a template key instead ({ template, params, lang, button: 'cabinet' }): the text is ours, in the recipient's language.
r.post('/internal/v1/broadcast', async c => {
  const b = await c.json();
  const chatId = int(b, 'telegram_id', { min: 1 })!;
  const template = oneOf(b, 'template', TEMPLATES, true) as Template | undefined;
  const lang = oneOf(b, 'lang', ['uz', 'ru', 'en'] as const, true) ?? 'ru';
  const text = template ? fill(template, lang, (b.params && typeof b.params === 'object' ? b.params : {}) as Record<string, unknown>) : reqStr(b, 'text', { max: 4000 });
  const label = b.button === 'cabinet' ? T.openCabinet[lang] : typeof b.button_text === 'string' && b.button_text ? b.button_text.slice(0, 40) : null;
  const path = typeof b.path === 'string' && /^[a-z0-9/_-]*$/.test(b.path) ? b.path : '';
  const campaign = typeof b.campaign === 'string' && /^[0-9a-f-]{36}$/.test(b.campaign) ? b.campaign : null;
  // a cabinet link (our own CABINET_URL only) opens the cabinet signed in; anything else is a mini-app screen
  const url = sameOrigin(b.url, cabinetUrl) ? b.url as string : appUrl(path, campaign ? 'cmp=' + campaign : '');
  const res = await tg('sendMessage', {
    chat_id: chatId, text, disable_web_page_preview: true,
    ...(label ? { reply_markup: { inline_keyboard: [[{ text: label, web_app: { url } }]] } } : {}),
  });
  return ok({ status: res === 'blocked' ? 'blocked' : 'sent', mode: token ? 'telegram' : 'log' });
});

const server = serve({ port: integer('PORT', 3500, 1, 65535), router: r, internalToken });

// Register the webhook and the menu button that opens the mini-app, when configured.
if (token && webhookUrl && webhookSecret) {
  // Telegram sometimes does not answer right at start-up: try a few times before giving up
  const register = (attempt: number): Promise<void> =>
    tg('setWebhook', { url: webhookUrl, secret_token: webhookSecret, allowed_updates: ['message', 'callback_query'], drop_pending_updates: false })
      .then(() => tg('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Kalito', web_app: { url: miniAppUrl } } }))
      .then(() => log('info', 'webhook registered', { url: webhookUrl, attempt }))
      .then(() => kiki.setupProfile())
      .catch(err => {
        if (attempt >= 5) { log('error', 'webhook registration failed', { error: String(err), attempt }); return; }
        log('warn', 'webhook registration retry', { error: String(err), attempt });
        return new Promise<void>(res => setTimeout(res, attempt * 5000)).then(() => register(attempt + 1));
      });
  void register(1);
} else {
  log('info', 'bot in log mode or webhook not configured', { has_token: Boolean(token), has_webhook: Boolean(webhookUrl) });
}
// Kiki's question the day after a contact was opened: checked every 10 minutes (only sent 10:00-21:00 Tashkent).
// KIKI_FOLLOWUPS=off stops it.
if (optional('KIKI_FOLLOWUPS') !== 'off' && listingsUrl && accountsUrl) {
  const tick = setInterval(() => { kiki.followupsTick().catch(err => log('warn', 'kiki follow-ups failed', { error: String(err) })); }, 10 * 60_000);
  tick.unref();
}
onShutdown(server);
