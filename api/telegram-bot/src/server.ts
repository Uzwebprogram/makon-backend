import { integer, optional, required, url } from '../../lib/env.ts';
import { Fail, type Lang } from '../../lib/errors.ts';
import { header, ok, onShutdown, Router, sameSecret, serve } from '../../lib/http.ts';
import { callService } from '../../lib/internal.ts';
import { log } from '../../lib/log.ts';
import { int, oneOf, reqStr } from '../../lib/valid.ts';
import { compose, T } from './messages.ts';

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
// event id -> time; best-effort dedupe on top of the senders' outboxes
const sent = new Map<string, number>();

async function tg(method: string, body: Record<string, unknown>): Promise<unknown> {
  if (!token) { log('info', 'telegram (log mode)', { method, chat_id: body.chat_id, text: String(body.text ?? '').slice(0, 200) }); return null; }
  const res = await fetch(`${apiBase}/bot${token}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
  }).catch(() => null);
  if (!res) throw new Fail('SERVICE_UNAVAILABLE', { upstream: 'telegram' });
  const j = await res.json().catch(() => ({})) as { ok?: boolean; description?: string; parameters?: { retry_after?: number } };
  if (res.status === 403) return 'blocked'; // the user blocked the bot: nothing to retry
  if (!j.ok) throw new Fail(res.status === 429 ? 'RATE_LIMITED' : 'SERVICE_UNAVAILABLE', { upstream: 'telegram', description: j.description }, j.parameters?.retry_after);
  return j;
}

const appButton = (lang: Lang, path = '', label = T.open[lang]) => ({
  inline_keyboard: [[{ text: label, web_app: { url: `${miniAppUrl}/${path ? '#/' + path : ''}` } }]],
});
const langOf = (code: unknown): Lang => (code === 'uz' || code === 'en' ? code : 'ru');

async function startText(lang: Lang): Promise<string> {
  try {
    const res = await callService<{ items: { lang: string; text: string }[] }>(operationsUrl, '/internal/v1/content/bot.start', { token: internalToken, timeoutMs: 2000 });
    return res.items.find(x => x.lang === lang)?.text ?? T.start[lang];
  } catch { return T.start[lang]; }
}

const r = new Router();

// Telegram calls this through the gateway; it proves itself with the secret_token we set in setWebhook.
r.post('/v1/telegram/webhook', async c => {
  if (!webhookSecret || !sameSecret(header(c.req, 'x-telegram-bot-api-secret-token') ?? '', webhookSecret)) throw new Fail('FORBIDDEN');
  const update = await c.json();
  const msg = update.message as { chat?: { id: number }; text?: string; from?: { language_code?: string } } | undefined;
  if (msg?.chat?.id && typeof msg.text === 'string') {
    const lang = langOf(msg.from?.language_code);
    if (msg.text.startsWith('/start')) await tg('sendMessage', { chat_id: msg.chat.id, text: await startText(lang), reply_markup: appButton(lang) });
    else if (msg.text.startsWith('/help')) await tg('sendMessage', { chat_id: msg.chat.id, text: T.help[lang], reply_markup: appButton(lang) });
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
  const m = compose(kind, lang, (b.data ?? {}) as Record<string, any>);
  await tg('sendMessage', { chat_id: chatId, text: m.text, reply_markup: appButton(lang, m.path, T.look[lang]), disable_web_page_preview: true });
  sent.set(eventId, Date.now());
  if (sent.size > 10_000) {
    const cutoff = Date.now() - 3600_000;
    for (const [k, t] of [...sent]) if (t < cutoff) sent.delete(k);
  }
  return ok({ sent: true, mode: token ? 'telegram' : 'log' });
});

// Broadcasts (Рост → Рассылки): plain text and an optional button that opens a mini-app screen.
r.post('/internal/v1/broadcast', async c => {
  const b = await c.json();
  const chatId = int(b, 'telegram_id', { min: 1 })!;
  const text = reqStr(b, 'text', { max: 4000 });
  const label = typeof b.button_text === 'string' && b.button_text ? b.button_text.slice(0, 40) : null;
  const path = typeof b.path === 'string' && /^[a-z0-9/_-]*$/.test(b.path) ? b.path : '';
  const campaign = typeof b.campaign === 'string' && /^[0-9a-f-]{36}$/.test(b.campaign) ? b.campaign : null;
  const url = `${miniAppUrl}/${campaign ? '?cmp=' + campaign : ''}${path ? '#/' + path : ''}`;
  const res = await tg('sendMessage', {
    chat_id: chatId, text, disable_web_page_preview: true,
    ...(label ? { reply_markup: { inline_keyboard: [[{ text: label, web_app: { url } }]] } } : {}),
  });
  return ok({ status: res === 'blocked' ? 'blocked' : 'sent', mode: token ? 'telegram' : 'log' });
});

const server = serve({ port: integer('PORT', 3500, 1, 65535), router: r, internalToken });

// Register the webhook and the menu button that opens the mini-app, when configured.
if (token && webhookUrl && webhookSecret) {
  tg('setWebhook', { url: webhookUrl, secret_token: webhookSecret, allowed_updates: ['message'], drop_pending_updates: false })
    .then(() => tg('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Makon', web_app: { url: miniAppUrl } } }))
    .then(() => log('info', 'webhook registered', { url: webhookUrl }))
    .catch(err => log('error', 'webhook registration failed', { error: String(err) }));
} else {
  log('info', 'bot in log mode or webhook not configured', { has_token: Boolean(token), has_webhook: Boolean(webhookUrl) });
}
onShutdown(server);
