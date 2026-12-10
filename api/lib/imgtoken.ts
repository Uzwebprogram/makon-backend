import { createCipheriv, createDecipheriv, createHmac, hkdfSync } from 'node:crypto';

/**
 * Listing photos are stored with their original URL (OLX, joymee, Telegram CDNs). Clients must not see
 * where a flat was found, so the API hands out opaque `/v1/img/<token>` paths instead: the token is the
 * URL encrypted with AES-256-GCM under a key derived from INTERNAL_TOKEN, which listings and the
 * gateway share. The IV is derived from the URL, so one photo always gets the same token (and the same
 * browser and disk cache entry).
 */
export const PHOTO_HOSTS = (process.env.IMG_HOSTS ?? 'olxcdn.com,joymeemedia.uz,joymee.uz,johny.uz,uysot.uz,uybor.uz,realt24.uz,myijara.uz,realting.com,realting.uz,hata.uz,firsts3.ru,birbir.uz,telesco.pe,telegram-cdn.org,cdn-telegram.org')
  .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

let cached: { secret: string; key: Buffer } | null = null;
function key(): Buffer {
  const secret = process.env.INTERNAL_TOKEN ?? '';
  if (!secret) throw new Error('INTERNAL_TOKEN is required for photo tokens');
  if (cached?.secret !== secret) cached = { secret, key: Buffer.from(hkdfSync('sha256', secret, 'makon-img', 'photo-url-v1', 32)) };
  return cached.key;
}

export function onPhotoHost(raw: string): URL | null {
  if (raw.length > 2000) return null;
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return null;
  const h = u.hostname.toLowerCase();
  return PHOTO_HOSTS.some(a => h === a || h.endsWith('.' + a)) ? u : null;
}

export function sealPhoto(url: string): string {
  const k = key();
  const iv = createHmac('sha256', k).update(url).digest().subarray(0, 12);
  const c = createCipheriv('aes-256-gcm', k, iv);
  const body = Buffer.concat([c.update(url, 'utf8'), c.final()]);
  return Buffer.concat([iv, body, c.getAuthTag()]).toString('base64url');
}

/** The original URL, or null if the token was not made by us (tampered, foreign or garbage). */
export function openPhoto(token: string): string | null {
  if (!/^[A-Za-z0-9_-]{40,4000}$/.test(token)) return null;
  const buf = Buffer.from(token, 'base64url');
  if (buf.length < 29) return null;
  try {
    const d = createDecipheriv('aes-256-gcm', key(), buf.subarray(0, 12));
    d.setAuthTag(buf.subarray(buf.length - 16));
    return Buffer.concat([d.update(buf.subarray(12, buf.length - 16)), d.final()]).toString('utf8');
  } catch { return null; }
}

/** What a client gets for a stored photo: an opaque proxy path for source photos, anything else as is. */
export function clientPhoto(url: string | null | undefined): string | null {
  if (!url) return null;
  return onPhotoHost(url) ? `/v1/img/${sealPhoto(url)}` : url;
}
