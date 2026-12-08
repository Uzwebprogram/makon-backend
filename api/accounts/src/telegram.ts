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
