import { createHmac } from 'node:crypto';
import { sameSecret } from '../../lib/http.ts';

export type TelegramUser = {
  id: number; first_name: string; last_name?: string; username?: string; language_code?: string;
  photo_url?: string; allows_write_to_pm?: boolean;
};

/**
 * Verifies Telegram Mini App init data (https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app):
 * secret = HMAC_SHA256("WebAppData", bot_token); hash = HMAC_SHA256(secret, data_check_string).
 * Returns the user or null. auth_date older than maxAgeSeconds is refused (replay window).
 */
export function verifyInitData(initData: string, botToken: string, maxAgeSeconds: number, now = Math.floor(Date.now() / 1000)): { user: TelegramUser; authDate: number; startParam?: string } | null {
  if (!initData || initData.length > 4096 || !botToken) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return null;
  params.delete('hash');
  const check = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  const want = createHmac('sha256', secret).update(check).digest('hex');
  if (!sameSecret(hash, want)) return null;
  const authDate = Number(params.get('auth_date'));
  if (!Number.isSafeInteger(authDate) || authDate > now + 60 || now - authDate > maxAgeSeconds) return null;
  let user: TelegramUser;
  try { user = JSON.parse(params.get('user') ?? ''); } catch { return null; }
  if (!user || !Number.isSafeInteger(user.id) || user.id <= 0) return null;
  return { user, authDate, startParam: params.get('start_param') ?? undefined };
}

/** Test helper and dev tool: builds init data signed with the given bot token. */
export function signInitData(user: TelegramUser, botToken: string, authDate = Math.floor(Date.now() / 1000)): string {
  const params = new URLSearchParams({ auth_date: String(authDate), query_id: 'AAH-dev', user: JSON.stringify(user) });
  const check = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  params.set('hash', createHmac('sha256', secret).update(check).digest('hex'));
  return params.toString();
}

/**
 * Verifies the contact a user shared from the Mini App (WebApp.requestContact). Telegram signs that
 * response like init data: "contact=<json>&auth_date=..&hash=..". Returns the Telegram user id and the
 * phone in +998XXXXXXXXX form, or null.
 */
export function verifyContact(raw: string, botToken: string, maxAgeSeconds: number, now = Math.floor(Date.now() / 1000)): { userId: number; phone: string } | null {
  if (!raw || raw.length > 4096 || !botToken) return null;
  const params = new URLSearchParams(raw);
  const hash = params.get('hash');
  if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return null;
  params.delete('hash');
  const check = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(botToken).digest();
  if (!sameSecret(hash, createHmac('sha256', secret).update(check).digest('hex'))) return null;
  const authDate = Number(params.get('auth_date'));
  if (!Number.isSafeInteger(authDate) || authDate > now + 60 || now - authDate > maxAgeSeconds) return null;
  let contact: { user_id?: number; phone_number?: string };
  try { contact = JSON.parse(params.get('contact') ?? ''); } catch { return null; }
  const phone = normalizePhone(contact?.phone_number ?? null);
  if (!phone || !Number.isSafeInteger(contact.user_id)) return null;
  return { userId: Number(contact.user_id), phone };
}

/** +998XXXXXXXXX for Uzbek numbers (with or without +, 998 or a leading 8), otherwise null. */
export function normalizePhone(raw: string | null): string | null {
  const d = (raw ?? '').replace(/\D/g, '');
  const local = d.length === 12 && d.startsWith('998') ? d.slice(3) : d.length === 9 ? d : null;
  return local && /^[0-9]{9}$/.test(local) ? '+998' + local : null;
}
