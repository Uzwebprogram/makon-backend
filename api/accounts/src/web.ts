import { createHash, createHmac, randomBytes, randomInt, type KeyObject } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { Fail } from '../../lib/errors.ts';
import { customer, header, ok, sameSecret, tx, type Ctx, type Router } from '../../lib/http.ts';
import { uuidv7 } from '../../lib/ids.ts';
import { callService } from '../../lib/internal.ts';
import { log } from '../../lib/log.ts';
import { signClientToken } from '../../lib/token.ts';
import { int, oneOf, only, reqStr, str, uuidParam } from '../../lib/valid.ts';
import { InvalidIdToken, TelegramKeys, verifyIdToken } from './oidc.ts';
import { normalizePhone, verifyInitData } from './telegram.ts';

/**
 * Кабинет риелтора/агентства (web, own domain). No passwords; a sign-in is proven in Telegram:
 *  - phone: the number registered in the mini-app gets a 6-digit code from our bot, with «Это я» / «Это не я»
 *    buttons. The browser either types the code or waits (polls) until the button is pressed;
 *  - telegram: Telegram Login (OIDC id_token) when it is set up in @BotFather;
 *  - webapp: the cabinet opened from a bot button inside Telegram (signed init data);
 *  - handoff: the mini-app hands its signed-in user over to the cabinet with a one-time code.
 * A session is a short client access token plus a rotating refresh token (stored hashed).
 */
export const TELEGRAM_TOKEN_URL = 'https://oauth.telegram.org/token';

/** OIDC code exchange at Telegram's token endpoint (client_secret_basic + PKCE). Returns the id_token. */
export async function exchangeCode(url: string, client: { clientId: string; clientSecret: string }, code: string, verifier: string, redirectUri: string): Promise<string> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: 'Basic ' + Buffer.from(`${client.clientId}:${client.clientSecret}`).toString('base64') },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: client.clientId, code_verifier: verifier }),
      signal: AbortSignal.timeout(8000),
    });
  } catch { throw new Fail('SERVICE_UNAVAILABLE', { upstream: 'oauth.telegram.org' }); }
  const j = await res.json().catch(() => ({})) as { id_token?: string; error?: string };
  if (!res.ok || typeof j.id_token !== 'string') throw new Fail('TELEGRAM_INIT_DATA_INVALID', { reason: j.error ?? 'token_exchange' });
  return j.id_token;
}

export const LOGIN_TTL_S = 300;
export const HANDOFF_TTL_S = 120;
export const CODE_ATTEMPTS = 5;
const PER_ACCOUNT_15M = 5;
const PER_IP_1H = 20;

export const newCode = (): string => String(randomInt(0, 1_000_000)).padStart(6, '0');
export const newSecret = (): string => randomBytes(32).toString('base64url');
export const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
/** Codes are short, so they are keyed with a server secret and the login id (no rainbow tables, no reuse). */
export const codeHash = (pepper: string, loginId: string, code: string): string => createHmac('sha256', pepper).update(`${loginId}:${code}`).digest('hex');
export const maskPhone = (p: string | null): string | null => p ? p.replace(/^(\+998)(\d{2})\d{3}(\d{2})(\d{2})$/, '$1 $2 *** $3 $4') : null;

/** "Chrome · macOS" from a User-Agent: shown in the bot message and the sessions list. */
export function device(ua: string | undefined | null): string {
  const s = ua ?? '';
  const browser = /Edg\//.test(s) ? 'Edge' : /OPR\/|Opera/.test(s) ? 'Opera' : /YaBrowser/.test(s) ? 'Яндекс Браузер' : /Firefox\//.test(s) ? 'Firefox'
    : /Chrome\//.test(s) ? 'Chrome' : /Safari\//.test(s) ? 'Safari' : /Telegram/i.test(s) ? 'Telegram' : null;
  const os = /iPhone|iPad/.test(s) ? 'iOS' : /Android/.test(s) ? 'Android' : /Mac OS X|Macintosh/.test(s) ? 'macOS' : /Windows/.test(s) ? 'Windows' : /Linux/.test(s) ? 'Linux' : null;
  return [browser, os].filter(Boolean).join(' · ') || 'Браузер';
}

type Account = Record<string, any>;
type Opts = {
  privateKey: KeyObject;
  accessTtl: number;
  sessionDays: number;
  pepper: string;
  botToken: string;
  botUrl: string;
  internalToken: string;
  initMaxAge: number;
  devLogin: boolean;
  telegramLogin: { clientId: string; audience: string; clientSecret: string } | null;
  cabinetUrl: string;
  tokenUrl?: string;
  botUsername: string;
  loadAccount: (id: string) => Promise<Account>;
  me: (a: Account) => Record<string, unknown>;
  keys?: TelegramKeys;
};

/** Who may use the cabinet: an active owner or realtor with the phone confirmed in the mini-app. */
export function cabinetAllowed(a: Account): 'ok' | 'blocked' | 'unregistered' {
  if (a.status === 'blocked') return 'blocked';
  if (!a.phone_verified_at || (a.kind !== 'owner' && a.kind !== 'realtor')) return 'unregistered';
  return 'ok';
}

export function registerWeb(r: Router, pool: Pool, o: Opts) {
  const keys = o.keys ?? new TelegramKeys();
  const ip = (c: Ctx) => (header(c.req, 'x-forwarded-for') ?? '').slice(0, 64) || null;
  const ua = (c: Ctx) => (header(c.req, 'user-agent') ?? '').slice(0, 300) || null;

  const check = (a: Account) => {
    const v = cabinetAllowed(a);
    if (v === 'blocked') throw new Fail('ACCOUNT_BLOCKED');
    if (v === 'unregistered') throw new Fail('REGISTRATION_REQUIRED');
  };

  const issue = async (db: Pool | PoolClient, a: Account, method: string, c: Ctx) => {
    const refresh = newSecret();
    const sid = uuidv7();
    await db.query(`INSERT INTO accounts.web_session (id, account_id, refresh_hash, method, ip, user_agent, expires_at)
      VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(days => $7))`, [sid, a.id, sha256(refresh), method, ip(c), ua(c), o.sessionDays]);
    await db.query(`UPDATE accounts.account SET last_seen_at = now() WHERE id = $1`, [a.id]);
    await db.query(`INSERT INTO accounts.activity_day (account_id) VALUES ($1) ON CONFLICT DO NOTHING`, [a.id]);
    return session(a, sid, refresh);
  };
  const session = (a: Account, sid: string, refresh: string) => ({
    access_token: signClientToken(o.privateKey, { sub: a.id, kind: a.kind, tg: Number(a.telegram_id) }, o.accessTtl),
    token_type: 'Bearer', expires_in: o.accessTtl, refresh_token: refresh, session_id: sid, account: o.me(a),
  });
  const byTelegram = async (telegramId: number) => {
    const row = (await pool.query(`SELECT id FROM accounts.account WHERE telegram_id = $1`, [telegramId])).rows[0];
    if (!row) throw new Fail('LOGIN_PHONE_UNKNOWN');
    const a = await o.loadAccount(row.id);
    check(a);
    return a;
  };

  r.get('/v1/auth/web/config', async () => ok({
    // the redirect flow needs the client secret on our side; without it the cabinet hides the button
    telegram_login: o.telegramLogin?.clientSecret ? { client_id: o.telegramLogin.clientId, auth_url: 'https://oauth.telegram.org/auth', scope: 'openid profile phone' } : null,
    bot_username: o.botUsername || null,
    code_ttl: LOGIN_TTL_S,
  }));

  // ---- by phone: code from the bot or «Это я» ------------------------------------------------------
  r.post('/v1/auth/web/start', async c => {
    const b = await c.json();
    only(b, ['phone']);
    const phone = normalizePhone(reqStr(b, 'phone', { max: 30 }));
    if (!phone) throw new Fail('VALIDATION_ERROR', { field: 'phone' });
    const from = ip(c);
    const recent = Number((await pool.query(`SELECT count(*) FROM accounts.web_login WHERE ip = $1 AND kind = 'phone' AND created_at > now() - interval '1 hour'`, [from])).rows[0].count);
    if (recent >= PER_IP_1H) throw new Fail('RATE_LIMITED', {}, 600);
    const acc = (await pool.query(`SELECT id FROM accounts.account WHERE phone = $1 AND phone_verified_at IS NOT NULL`, [phone])).rows[0];
    const id = uuidv7();
    const poll = newSecret();
    if (!acc) {
      await pool.query(`INSERT INTO accounts.web_login (id, poll_hash, status, ip, user_agent, expires_at) VALUES ($1, $2, 'unknown', $3, $4, now())`, [id, sha256(poll), from, ua(c)]);
      throw new Fail('LOGIN_PHONE_UNKNOWN');
    }
    const a = await o.loadAccount(acc.id);
    check(a);
    const mine = Number((await pool.query(`SELECT count(*) FROM accounts.web_login WHERE account_id = $1 AND kind = 'phone' AND created_at > now() - interval '15 minutes'`, [a.id])).rows[0].count);
    if (mine >= PER_ACCOUNT_15M) throw new Fail('RATE_LIMITED', {}, 300);
    const code = newCode();
    await pool.query(`INSERT INTO accounts.web_login (id, account_id, code_hash, poll_hash, ip, user_agent, expires_at)
      VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(secs => $7))`, [id, a.id, codeHash(o.pepper, id, code), sha256(poll), from, ua(c), LOGIN_TTL_S]);
    let sent: { status: string; mode: string };
    try {
      sent = await callService(o.botUrl, '/internal/v1/login-code', {
        token: o.internalToken, requestId: c.requestId,
        body: { telegram_id: Number(a.telegram_id), lang: a.lang, code, login_id: id, device: device(ua(c)), ttl_min: Math.round(LOGIN_TTL_S / 60) },
      });
    } catch (err) {
      await pool.query(`UPDATE accounts.web_login SET status = 'denied', decided_at = now() WHERE id = $1`, [id]);
      throw err instanceof Fail ? new Fail('SERVICE_UNAVAILABLE', { upstream: 'bot' }) : err;
    }
    if (sent.status === 'blocked') {
      await pool.query(`UPDATE accounts.web_login SET status = 'denied', decided_at = now() WHERE id = $1`, [id]);
      throw new Fail('BOT_UNREACHABLE', { bot: o.botUsername || null });
    }
    return ok({
      login_id: id, poll_token: poll, expires_in: LOGIN_TTL_S, phone: maskPhone(phone), bot_username: o.botUsername || null,
      // local development without a bot token: the code is returned instead of being sent
      ...(o.devLogin && sent.mode === 'log' ? { dev_code: code } : {}),
    }, 201);
  });

  const pending = async (db: PoolClient, b: Record<string, unknown>) => {
    const id = uuidParam(reqStr(b, 'login_id', { max: 40 }), 'login_id');
    const poll = reqStr(b, 'poll_token', { max: 100 });
    const row = (await db.query(`SELECT *, expires_at < now() AS expired FROM accounts.web_login WHERE id = $1 AND kind = 'phone' FOR UPDATE`, [id])).rows[0];
    if (!row || !sameSecret(sha256(poll), row.poll_hash)) throw new Fail('NOT_FOUND');
    return row;
  };

  r.post('/v1/auth/web/verify', async c => {
    const b = await c.json();
    only(b, ['login_id', 'poll_token', 'code']);
    const code = reqStr(b, 'code', { max: 12 }).replace(/\D/g, '');
    // a wrong code is counted outside the transaction: the error rolls the transaction back
    const out = await tx(pool, async db => {
      const row = await pending(db, b);
      if (row.status === 'denied') throw new Fail('LOGIN_DENIED');
      if (row.status !== 'pending' && row.status !== 'approved') throw new Fail('LOGIN_EXPIRED');
      if (row.expired || row.attempts >= CODE_ATTEMPTS) throw new Fail('LOGIN_EXPIRED');
      if (code.length !== 6 || !sameSecret(codeHash(o.pepper, row.id, code), row.code_hash)) {
        await db.query(`UPDATE accounts.web_login SET attempts = attempts + 1 WHERE id = $1`, [row.id]);
        return { wrong: Math.max(0, CODE_ATTEMPTS - row.attempts - 1) };
      }
      await db.query(`UPDATE accounts.web_login SET status = 'used', decided_at = coalesce(decided_at, now()) WHERE id = $1`, [row.id]);
      const a = await o.loadAccount(row.account_id);
      check(a);
      return { session: await issue(db, a, 'code', c) };
    });
    if ('wrong' in out) throw new Fail('LOGIN_CODE_INVALID', { attempts_left: out.wrong });
    return ok(out.session);
  });

  /** The browser waits here for «Это я» in Telegram. */
  r.post('/v1/auth/web/poll', async c => {
    const b = await c.json();
    only(b, ['login_id', 'poll_token']);
    return tx(pool, async db => {
      const row = await pending(db, b);
      if (row.status === 'denied') throw new Fail('LOGIN_DENIED');
      if (row.status === 'pending') {
        if (row.expired) throw new Fail('LOGIN_EXPIRED');
        return ok({ status: 'pending', expires_in: Math.max(0, Math.round((new Date(row.expires_at).getTime() - Date.now()) / 1000)) });
      }
      if (row.status !== 'approved') throw new Fail('LOGIN_EXPIRED');
      await db.query(`UPDATE accounts.web_login SET status = 'used' WHERE id = $1`, [row.id]);
      const a = await o.loadAccount(row.account_id);
      check(a);
      return ok({ status: 'approved', ...(await issue(db, a, 'confirm', c)) });
    });
  });

  // ---- Telegram Login (OIDC) -------------------------------------------------------------------------
  /**
   * Two shapes: { id_token } from Telegram's JS popup, or { code, code_verifier, redirect_uri } from the
   * standard OIDC redirect (Authorization Code + PKCE), which we exchange for the id_token with the client secret.
   */
  r.post('/v1/auth/web/telegram', async c => {
    const tl = o.telegramLogin;
    if (!tl) throw new Fail('TELEGRAM_LOGIN_OFF');
    const b = await c.json();
    only(b, ['id_token', 'nonce', 'code', 'code_verifier', 'redirect_uri']);
    let token = str(b, 'id_token', { max: 8192, optional: true });
    const nonce = str(b, 'nonce', { max: 100, optional: true });
    if (!token) {
      const code = reqStr(b, 'code', { max: 512 });
      const verifier = reqStr(b, 'code_verifier', { min: 43, max: 128, pattern: /^[A-Za-z0-9._~-]+$/ });
      const redirect = reqStr(b, 'redirect_uri', { max: 300 });
      if (!tl.clientSecret || !o.cabinetUrl || !redirect.startsWith(o.cabinetUrl + '/')) throw new Fail('VALIDATION_ERROR', { field: 'redirect_uri' });
      token = await exchangeCode(o.tokenUrl ?? TELEGRAM_TOKEN_URL, tl, code, verifier, redirect);
    }
    let claims;
    try {
      claims = await verifyIdToken(token, keys, { audience: tl.audience, nonce });
    } catch (err) {
      if (err instanceof InvalidIdToken) throw new Fail('TELEGRAM_INIT_DATA_INVALID', { reason: err.message });
      log('warn', 'telegram jwks unavailable', { error: String(err) });
      throw new Fail('SERVICE_UNAVAILABLE', { upstream: 'oauth.telegram.org' });
    }
    const a = await byTelegram(claims.telegramId);
    return tx(pool, db => issue(db, a, 'telegram', c).then(s => ok(s)));
  });

  // ---- opened from a bot button inside Telegram --------------------------------------------------------
  r.post('/v1/auth/web/webapp', async c => {
    const b = await c.json();
    only(b, ['init_data']);
    const v = verifyInitData(reqStr(b, 'init_data', { max: 4096 }), o.botToken, o.initMaxAge);
    if (!v) throw new Fail('TELEGRAM_INIT_DATA_INVALID');
    const a = await byTelegram(v.user.id);
    return tx(pool, db => issue(db, a, 'webapp', c).then(s => ok(s)));
  });

  // ---- handoff from the mini-app -------------------------------------------------------------------------
  r.post('/v1/me/web-handoff', async c => {
    const a = await o.loadAccount(customer(c.who));
    check(a);
    const code = newSecret();
    await pool.query(`INSERT INTO accounts.web_login (id, account_id, kind, poll_hash, status, ip, user_agent, expires_at, decided_at)
      VALUES ($1, $2, 'handoff', $3, 'approved', $4, $5, now() + make_interval(secs => $6), now())`, [uuidv7(), a.id, sha256(code), ip(c), ua(c), HANDOFF_TTL_S]);
    return ok({ code, expires_in: HANDOFF_TTL_S }, 201);
  });
  r.post('/v1/auth/web/handoff', async c => {
    const b = await c.json();
    only(b, ['code']);
    const code = reqStr(b, 'code', { max: 100 });
    return tx(pool, async db => {
      const row = (await db.query(`UPDATE accounts.web_login SET status = 'used' WHERE poll_hash = $1 AND kind = 'handoff' AND status = 'approved' AND expires_at > now()
        RETURNING account_id`, [sha256(code)])).rows[0];
      if (!row) throw new Fail('LOGIN_EXPIRED');
      const a = await o.loadAccount(row.account_id);
      check(a);
      return ok(await issue(db, a, 'handoff', c));
    });
  });

  // ---- session upkeep -----------------------------------------------------------------------------------
  r.post('/v1/auth/web/refresh', async c => {
    const b = await c.json();
    only(b, ['refresh_token']);
    const old = reqStr(b, 'refresh_token', { max: 100 });
    return tx(pool, async db => {
      const s = (await db.query(`SELECT id, account_id FROM accounts.web_session WHERE refresh_hash = $1 AND revoked_at IS NULL AND expires_at > now() FOR UPDATE`, [sha256(old)])).rows[0];
      if (!s) throw new Fail('AUTH_INVALID_TOKEN');
      const a = await o.loadAccount(s.account_id);
      if (cabinetAllowed(a) !== 'ok') {
        await db.query(`UPDATE accounts.web_session SET revoked_at = now() WHERE id = $1`, [s.id]);
        throw new Fail(a.status === 'blocked' ? 'ACCOUNT_BLOCKED' : 'REGISTRATION_REQUIRED');
      }
      const refresh = newSecret();
      // rotation; the session lives on while it is used (sliding window)
      await db.query(`UPDATE accounts.web_session SET refresh_hash = $2, last_used_at = now(), ip = $3, expires_at = now() + make_interval(days => $4) WHERE id = $1`,
        [s.id, sha256(refresh), ip(c), o.sessionDays]);
      await db.query(`INSERT INTO accounts.activity_day (account_id) VALUES ($1) ON CONFLICT DO NOTHING`, [a.id]);
      return ok(session(a, s.id, refresh));
    });
  });
  r.post('/v1/auth/web/logout', async c => {
    const b = await c.json();
    only(b, ['refresh_token']);
    await pool.query(`UPDATE accounts.web_session SET revoked_at = now() WHERE refresh_hash = $1 AND revoked_at IS NULL`, [sha256(reqStr(b, 'refresh_token', { max: 100 }))]);
    return ok({ ok: true });
  });

  r.get('/v1/me/sessions', async c => {
    const who = customer(c.who);
    const rows = (await pool.query(`SELECT id, method, user_agent, ip, created_at, last_used_at FROM accounts.web_session
      WHERE account_id = $1 AND revoked_at IS NULL AND expires_at > now() ORDER BY last_used_at DESC LIMIT 50`, [who])).rows;
    return ok({ items: rows.map(s => ({ id: s.id, method: s.method, device: device(s.user_agent), ip: s.ip, created_at: s.created_at, last_used_at: s.last_used_at })) });
  });
  r.delete('/v1/me/sessions/:id', async c => {
    const who = customer(c.who);
    const u = await pool.query(`UPDATE accounts.web_session SET revoked_at = now() WHERE id = $1 AND account_id = $2 AND revoked_at IS NULL RETURNING id`, [uuidParam(c.params.id), who]);
    if (!u.rowCount) throw new Fail('NOT_FOUND');
    return ok({ id: c.params.id, revoked: true });
  });
  /** «Выйти на всех устройствах», except the one asking (keep). */
  r.post('/v1/me/sessions/revoke-all', async c => {
    const who = customer(c.who);
    const b = await c.json();
    only(b, ['keep']);
    const keep = typeof b.keep === 'string' && b.keep ? uuidParam(b.keep, 'keep') : null;
    const u = await pool.query(`UPDATE accounts.web_session SET revoked_at = now() WHERE account_id = $1 AND revoked_at IS NULL AND ($2::uuid IS NULL OR id <> $2)`, [who, keep]);
    return ok({ revoked: u.rowCount });
  });

  // ---- the bot reports «Это я» / «Это не я» ---------------------------------------------------------------
  r.post('/internal/v1/web-login/decide', async c => {
    const b = await c.json();
    const id = uuidParam(reqStr(b, 'login_id', { max: 40 }), 'login_id');
    const tg = int(b, 'telegram_id', { min: 1 })!;
    const decision = oneOf(b, 'decision', ['approve', 'deny'] as const)!;
    const row = (await pool.query(`UPDATE accounts.web_login w SET status = $3, decided_at = now()
      FROM accounts.account a WHERE w.id = $1 AND a.id = w.account_id AND a.telegram_id = $2 AND w.kind = 'phone' AND w.status = 'pending' AND w.expires_at > now()
      RETURNING w.user_agent`, [id, tg, decision === 'approve' ? 'approved' : 'denied'])).rows[0];
    if (!row) {
      const cur = (await pool.query(`SELECT w.status, w.expires_at < now() AS expired FROM accounts.web_login w JOIN accounts.account a ON a.id = w.account_id
        WHERE w.id = $1 AND a.telegram_id = $2`, [id, tg])).rows[0];
      return ok({ result: !cur ? 'unknown' : cur.status === 'used' || cur.status === 'approved' ? 'done' : cur.status === 'denied' ? 'denied' : 'expired' });
    }
    return ok({ result: decision === 'approve' ? 'approved' : 'denied', device: device(row.user_agent) });
  });

  // housekeeping: old attempts and dead sessions
  const prune = () => pool.query(`DELETE FROM accounts.web_login WHERE created_at < now() - interval '7 days'`)
    .then(() => pool.query(`DELETE FROM accounts.web_session WHERE (revoked_at IS NOT NULL AND revoked_at < now() - interval '30 days') OR expires_at < now() - interval '30 days'`))
    .catch(() => {});
  const t = setInterval(prune, 6 * 3600_000);
  t.unref();
}
