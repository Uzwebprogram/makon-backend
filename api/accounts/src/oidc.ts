import { createPublicKey, verify, type JsonWebKey, type KeyObject } from 'node:crypto';

/**
 * «Войти через Telegram» (https://core.telegram.org/bots/telegram-login): the browser gets an OpenID Connect
 * id_token from oauth.telegram.org; we check its signature against Telegram's JWKS, the issuer, the audience
 * (our bot's numeric id) and the expiry. Telegram signs with RS256 by default; ES256 and EdDSA can be picked
 * in @BotFather and are accepted too.
 */
export const TELEGRAM_ISSUER = 'https://oauth.telegram.org';
export const TELEGRAM_JWKS_URL = 'https://oauth.telegram.org/.well-known/jwks.json';

export type IdClaims = {
  iss: string; aud: string | number | (string | number)[]; exp: number; iat?: number; sub?: string; nonce?: string;
  id?: number | string; name?: string; preferred_username?: string; picture?: string; phone_number?: string; phone_number_verified?: boolean;
};

export class InvalidIdToken extends Error {}

type Jwk = JsonWebKey & { kid?: string; alg?: string };

/** Telegram's signing keys, refreshed hourly and at once when a token names a key we do not know. */
export class TelegramKeys {
  private keys = new Map<string, { key: KeyObject; alg?: string }>();
  private fetchedAt = 0;
  private readonly url: string;
  private readonly fetcher: typeof fetch;
  constructor(url = TELEGRAM_JWKS_URL, fetcher: typeof fetch = fetch) { this.url = url; this.fetcher = fetcher; }

  async get(kid: string | undefined): Promise<{ key: KeyObject; alg?: string } | undefined> {
    const stale = Date.now() - this.fetchedAt > 3600_000;
    if (stale || (kid && !this.keys.has(kid) && Date.now() - this.fetchedAt > 30_000)) await this.refresh();
    if (kid) return this.keys.get(kid);
    return this.keys.size === 1 ? [...this.keys.values()][0] : undefined;
  }

  /** For tests: use these keys instead of fetching. */
  set(jwks: { keys: Jwk[] }): void {
    this.keys = new Map(jwks.keys.map((k, i) => [k.kid ?? String(i), { key: createPublicKey({ key: k, format: 'jwk' }), alg: k.alg }]));
    this.fetchedAt = Date.now();
  }

  private async refresh(): Promise<void> {
    const res = await this.fetcher(this.url, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error('jwks ' + res.status);
    this.set(await res.json() as { keys: Jwk[] });
  }
}

const ALGS: Record<string, { hash: string | null; dsa?: 'ieee-p1363' }> = {
  RS256: { hash: 'sha256' }, ES256: { hash: 'sha256', dsa: 'ieee-p1363' }, EdDSA: { hash: null },
};

export async function verifyIdToken(token: string, keys: TelegramKeys, o: { audience: string; nonce?: string; now?: number }): Promise<IdClaims & { telegramId: number }> {
  const parts = token.split('.');
  if (parts.length !== 3 || token.length > 8192) throw new InvalidIdToken('format');
  let head: { alg?: string; kid?: string }, claims: IdClaims;
  try {
    head = JSON.parse(Buffer.from(parts[0], 'base64url').toString());
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
  } catch { throw new InvalidIdToken('format'); }
  const alg = ALGS[head.alg ?? ''];
  if (!alg) throw new InvalidIdToken('alg');
  const jwk = await keys.get(head.kid);
  if (!jwk || (jwk.alg && jwk.alg !== head.alg)) throw new InvalidIdToken('key');
  const good = verify(alg.hash, Buffer.from(`${parts[0]}.${parts[1]}`), alg.dsa ? { key: jwk.key, dsaEncoding: alg.dsa } : jwk.key, Buffer.from(parts[2], 'base64url'));
  if (!good) throw new InvalidIdToken('signature');
  const now = o.now ?? Math.floor(Date.now() / 1000);
  if (claims.iss !== TELEGRAM_ISSUER) throw new InvalidIdToken('issuer');
  const aud = Array.isArray(claims.aud) ? claims.aud.map(String) : [String(claims.aud)];
  if (!aud.includes(o.audience)) throw new InvalidIdToken('audience');
  if (typeof claims.exp !== 'number' || claims.exp + 60 < now) throw new InvalidIdToken('expired');
  if (o.nonce !== undefined && claims.nonce !== o.nonce) throw new InvalidIdToken('nonce');
  // the `profile` scope carries the Telegram user id; without it we cannot find the account
  const telegramId = Number(claims.id);
  if (!Number.isSafeInteger(telegramId) || telegramId <= 0) throw new InvalidIdToken('subject');
  return { ...claims, telegramId };
}
