import pg from 'pg';
import { integer, optional, required, url } from '../../lib/env.ts';
import { Fail } from '../../lib/errors.ts';
import { audit, auditList, csv, days, customer, ok, onShutdown, page, paging, Router, serve, staff, tx, type Ctx } from '../../lib/http.ts';
import { uuidv7 } from '../../lib/ids.ts';
import { loadKey, signClientToken } from '../../lib/token.ts';
import { bool, oneOf, only, qOne, qStr, reqStr, str, strList, uuidParam } from '../../lib/valid.ts';
import { GRANTABLE, KeycloakAdmin, type StaffRole } from './keycloak.ts';
import { normalizePhone, verifyContact, verifyInitData, type TelegramUser } from './telegram.ts';
import { callService } from '../../lib/internal.ts';
import { attribute, registerGrowth, startCampaignWorker } from './growth.ts';
import { registerMoney, startExpiryWorker } from './money.ts';
import { codePepper, registerWeb } from './web.ts';
import { registerAgency } from './agency.ts';

/**
 * Accounts: Telegram sign-in for the mini-app (clients, owners, realtors), profiles, realtor
 * verification, and the staff directory (a thin wrapper over Keycloak; staff sign in to Keycloak directly).
 */
const S = 'accounts';
const pool = new pg.Pool({ connectionTimeoutMillis: 4000, max: 10 });
const botToken = optional('TELEGRAM_BOT_TOKEN');
const devLogin = optional('TELEGRAM_DEV_LOGIN') === 'on' && process.env.NODE_ENV !== 'production';
const privateKey = loadKey(required('CLIENT_TOKEN_PRIVATE_KEY'), 'private');
const tokenTtl = integer('CLIENT_TOKEN_TTL_SECONDS', 3600, 60, 86400);
const initMaxAge = integer('INIT_DATA_MAX_AGE_SECONDS', 86400, 60, 7 * 86400);
const internalToken = required('INTERNAL_TOKEN');
const botUrl = url('TELEGRAM_BOT_URL', '');
// https://t.me/<bot>/<app>: referral and tracking links are built on it
const appLink = optional('TELEGRAM_APP_LINK').replace(/\/$/, '');
const kc = new KeycloakAdmin({
  url: url('KEYCLOAK_URL', ''), realm: optional('KEYCLOAK_REALM', 'makon-staff'),
  clientId: optional('KEYCLOAK_ADMIN_CLIENT_ID', 'makon-staff-admin'), clientSecret: optional('KEYCLOAK_ADMIN_CLIENT_SECRET'),
});

const SUPPORT = ['SUPPORT', 'MARKETER', 'MODERATOR'];
const ACCOUNT_COLS = `a.id, a.telegram_id, a.first_name, a.last_name, a.username, a.photo_url, a.lang, a.notify_mode, a.kind, a.status, a.phone, a.phone_verified_at,
  a.blocked_reason, a.rating, a.rating_count, a.created_at, a.last_seen_at, a.followups_off`;

function me(a: Record<string, any>) {
  return {
    id: a.id, first_name: a.first_name, last_name: a.last_name, username: a.username, photo_url: a.photo_url,
    lang: a.lang, notify_mode: a.notify_mode, kind: a.kind,
    phone_verified: Boolean(a.phone_verified_at), phone: a.phone ? a.phone.replace(/^(\+998)(\d{2})\d{3}(\d{2})(\d{2})$/, '$1 $2 *** $3 $4') : null,
    rating: a.rating === null ? null : Number(a.rating), rating_count: a.rating_count,
    realtor: a.verification ? { agency: a.agency, verification: a.verification, plan: a.plan } : null,
  };
}

async function upsertTelegramUser(u: TelegramUser, startParam?: string) {
  const lang = ['uz', 'ru', 'en'].includes(u.language_code ?? '') ? u.language_code : 'ru';
  const row = (await pool.query(
    `INSERT INTO accounts.account (id, telegram_id, first_name, last_name, username, photo_url, lang, allows_write_to_pm)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (telegram_id) DO UPDATE SET first_name = excluded.first_name, last_name = excluded.last_name,
       username = excluded.username, photo_url = excluded.photo_url, allows_write_to_pm = excluded.allows_write_to_pm, last_seen_at = now()
     RETURNING id, (xmax = 0) AS inserted`,
    [uuidv7(), u.id, (u.first_name ?? '').slice(0, 64), (u.last_name ?? '').slice(0, 64), u.username?.slice(0, 64) ?? null,
      u.photo_url?.slice(0, 500) ?? null, lang, Boolean(u.allows_write_to_pm)])).rows[0];
  await pool.query(`INSERT INTO accounts.activity_day (account_id) VALUES ($1) ON CONFLICT DO NOTHING`, [row.id]);
  if (row.inserted) await attribute(pool, row.id, startParam).catch(() => {});
  return loadAccount(row.id);
}

async function loadAccount(id: string) {
  const a = (await pool.query(
    `SELECT ${ACCOUNT_COLS}, r.agency, r.verification, r.plan FROM accounts.account a
     LEFT JOIN accounts.realtor_profile r ON r.account_id = a.id WHERE a.id = $1`, [id])).rows[0];
  if (!a) throw new Fail('NOT_FOUND');
  return a;
}

const r = new Router();

// ---- client sign-in -------------------------------------------------------------------------
r.post('/v1/auth/telegram', async c => {
  const body = await c.json();
  only(body, ['init_data', 'dev_user']);
  let user: TelegramUser | null = null;
  let startParam: string | undefined;
  if (typeof body.init_data === 'string' && body.init_data) {
    const v = verifyInitData(body.init_data, botToken, initMaxAge);
    user = v?.user ?? null;
    startParam = v?.startParam;
  } else if (devLogin && body.dev_user && typeof body.dev_user === 'object') {
    // Local development outside Telegram only (TELEGRAM_DEV_LOGIN=on, never in production).
    const d = body.dev_user as Record<string, unknown>;
    if (Number.isSafeInteger(d.id) && typeof d.first_name === 'string') user = d as unknown as TelegramUser;
    if (typeof d.start_param === 'string') startParam = d.start_param;
  }
  if (!user) throw new Fail('TELEGRAM_INIT_DATA_INVALID');
  const a = await upsertTelegramUser(user, startParam);
  if (a.status === 'blocked') throw new Fail('ACCOUNT_BLOCKED');
  const token = signClientToken(privateKey, { sub: a.id, kind: a.verification === 'verified' ? 'realtor' : a.kind, tg: Number(a.telegram_id) }, tokenTtl);
  return ok({ access_token: token, token_type: 'Bearer', expires_in: tokenTtl, account: me(a) });
});

r.get('/v1/me', async c => ok(me(await loadAccount(customer(c.who)))));
r.patch('/v1/me', async c => {
  const id = customer(c.who);
  const b = await c.json();
  only(b, ['lang', 'notify_mode', 'kind']);
  const lang = oneOf(b, 'lang', ['uz', 'ru', 'en'] as const, true);
  const notify = oneOf(b, 'notify_mode', ['now', 'digest', 'off'] as const, true);
  const kind = oneOf(b, 'kind', ['client', 'owner'] as const, true);
  await pool.query(`UPDATE accounts.account SET lang = coalesce($2, lang), notify_mode = coalesce($3, notify_mode),
    kind = CASE WHEN kind = 'realtor' THEN kind ELSE coalesce($4, kind) END WHERE id = $1`, [id, lang ?? null, notify ?? null, kind ?? null]);
  return ok(me(await loadAccount(id)));
});

/**
 * Short registration for people who post flats: pick "owner" or "realtor" and confirm the phone with
 * Telegram's share-contact. A number seen on 3+ different flats in the last 30 days is a realtor's,
 * whatever was picked (TZ: limits and quotas depend on the role). Returns a fresh token with the role.
 */
const listingsUrl = url('LISTINGS_URL', '');
r.post('/v1/me/register', async c => {
  const id = customer(c.who);
  const b = await c.json();
  only(b, ['role', 'contact', 'dev_phone', 'agency']);
  const role = oneOf(b, 'role', ['owner', 'realtor'] as const)!;
  const agency = str(b, 'agency', { max: 120, optional: true });
  const a = await loadAccount(id);
  let phone: string | null = null;
  if (typeof b.contact === 'string' && b.contact) {
    const v = verifyContact(b.contact, botToken, 900);
    if (v && v.userId === Number(a.telegram_id)) phone = v.phone;
  } else if (devLogin && typeof b.dev_phone === 'string') phone = normalizePhone(b.dev_phone);
  if (!phone) throw new Fail('PHONE_NOT_VERIFIED');
  const other = (await pool.query(`SELECT 1 FROM accounts.account WHERE phone = $1 AND id <> $2`, [phone, id])).rowCount;
  if (other) throw new Fail('PHONE_TAKEN');
  let seen = 0;
  try { seen = (await callService<{ listings: number }>(listingsUrl, '/internal/v1/phone-stats', { body: { phone }, token: internalToken, requestId: c.requestId })).listings; } catch { /* unknown: trust the choice for now */ }
  const kind = role === 'realtor' || seen >= 3 ? 'realtor' : 'owner';
  await tx(pool, async db => {
    await db.query(`UPDATE accounts.account SET phone = $2, phone_verified_at = now(), kind = $3 WHERE id = $1`, [id, phone, kind]);
    if (kind === 'realtor') await db.query(
      `INSERT INTO accounts.realtor_profile (account_id, agency, phone) VALUES ($1, $2, $3)
       ON CONFLICT (account_id) DO UPDATE SET agency = coalesce(excluded.agency, accounts.realtor_profile.agency), phone = excluded.phone`, [id, agency ?? null, phone]);
  });
  const fresh = await loadAccount(id);
  const token = signClientToken(privateKey, { sub: fresh.id, kind: fresh.kind, tg: Number(fresh.telegram_id) }, tokenTtl);
  return ok({ access_token: token, token_type: 'Bearer', expires_in: tokenTtl, account: me(fresh), detected_realtor: role === 'owner' && kind === 'realtor' });
});

r.post('/v1/me/realtor-application', async c => {
  const id = customer(c.who);
  const b = await c.json();
  only(b, ['agency', 'phone']);
  const agency = str(b, 'agency', { max: 120, optional: true });
  const phone = reqStr(b, 'phone', { pattern: /^\+?998\d{9}$/ });
  await pool.query(
    `INSERT INTO accounts.realtor_profile (account_id, agency, phone) VALUES ($1, $2, $3)
     ON CONFLICT (account_id) DO UPDATE SET agency = excluded.agency, phone = excluded.phone,
       verification = CASE WHEN accounts.realtor_profile.verification = 'verified' THEN 'verified' ELSE 'pending' END`,
    [id, agency ?? null, phone]);
  return ok(me(await loadAccount(id)), 201);
});

// ---- admin: clients -------------------------------------------------------------------------
r.get('/v1/admin/clients', async c => {
  // FINANCE may search too (to pick the account for a subscription or payment), but only sees who it is.
  staff(c.who, [...SUPPORT, 'FINANCE']);
  const full = c.who.roles.includes('ADMIN') || c.who.roles.some(x => SUPPORT.includes(x));
  const cols = full ? ACCOUNT_COLS : 'a.id, a.telegram_id, a.first_name, a.last_name, a.username, a.kind, a.status';
  const { limit, offset } = paging(c.query);
  const q = qStr(c.query, 'q')?.replace(/^@/, '') || undefined; // "@username" as typed in the search box
  const status = qOne(c.query, 'status', ['active', 'blocked'] as const);
  const kind = qOne(c.query, 'kind', ['client', 'owner', 'realtor'] as const);
  const rows = (await pool.query(
    `SELECT count(*) OVER()::int AS _total, ${cols} FROM accounts.account a
     WHERE ($1::text IS NULL OR lower(a.first_name || ' ' || a.last_name || ' ' || coalesce(a.username, '')) LIKE '%' || lower($1) || '%' OR a.telegram_id::text = $1)
       AND ($2::text IS NULL OR a.status = $2) AND ($3::text IS NULL OR a.kind = $3)
     ORDER BY a.created_at DESC, a.id DESC LIMIT $4 OFFSET $5`, [q ?? null, status ?? null, kind ?? null, limit + 1, offset])).rows;
  return ok(page(rows, limit, offset));
});
r.get('/v1/admin/clients/:id', async c => {
  staff(c.who, SUPPORT);
  const a = await loadAccount(uuidParam(c.params.id));
  return ok({ ...a, realtor: a.verification ? { agency: a.agency, verification: a.verification, plan: a.plan } : null });
});
r.patch('/v1/admin/clients/:id/status', async c => {
  staff(c.who, ['SUPPORT', 'MODERATOR']);
  const id = uuidParam(c.params.id);
  const b = await c.json();
  only(b, ['status', 'reason']);
  const status = oneOf(b, 'status', ['active', 'blocked'] as const)!;
  const reason = str(b, 'reason', { max: 300, optional: status === 'active' });
  return tx(pool, async db => {
    const u = await db.query(`UPDATE accounts.account SET status = $2, blocked_reason = $3 WHERE id = $1 RETURNING id`, [id, status, status === 'blocked' ? reason : null]);
    if (!u.rowCount) throw new Fail('NOT_FOUND');
    await audit(db, S, c, status === 'blocked' ? 'client.block' : 'client.unblock', 'account', id, { reason });
    return ok({ id, status });
  });
});

// ---- admin: realtors ------------------------------------------------------------------------
r.get('/v1/admin/realtors', async c => {
  staff(c.who, ['SUPPORT', 'MODERATOR']);
  const { limit, offset } = paging(c.query);
  const verification = qOne(c.query, 'verification', ['pending', 'verified', 'rejected'] as const);
  const rows = (await pool.query(
    `SELECT count(*) OVER()::int AS _total, a.id, a.first_name, a.last_name, a.username, a.rating, a.rating_count, a.status, r.agency, r.phone, r.verification, r.plan, r.note, r.created_at, r.decided_at
     FROM accounts.realtor_profile r JOIN accounts.account a ON a.id = r.account_id
     WHERE ($1::text IS NULL OR r.verification = $1) ORDER BY r.created_at DESC LIMIT $2 OFFSET $3`,
    [verification ?? null, limit + 1, offset])).rows;
  const counts = Object.fromEntries((await pool.query(`SELECT verification, count(*)::int AS n FROM accounts.realtor_profile GROUP BY 1`)).rows.map(x => [x.verification, x.n]));
  return ok(page(rows, limit, offset, { counts }));
});
r.post('/v1/admin/realtors/:id/verify', async c => {
  staff(c.who, ['SUPPORT', 'MODERATOR']);
  const id = uuidParam(c.params.id);
  const b = await c.json();
  only(b, ['decision', 'note', 'plan']);
  const decision = oneOf(b, 'decision', ['verified', 'rejected'] as const)!;
  const note = str(b, 'note', { max: 500, optional: true });
  const plan = str(b, 'plan', { max: 30, optional: true, pattern: /^[a-z0-9_]+$/ });
  return tx(pool, async db => {
    const u = await db.query(
      `UPDATE accounts.realtor_profile SET verification = $2, note = $3, plan = coalesce($4, plan), decided_by = $5, decided_at = now() WHERE account_id = $1 RETURNING account_id`,
      [id, decision, note ?? null, plan ?? null, c.who.staffId]);
    if (!u.rowCount) throw new Fail('NOT_FOUND');
    await db.query(`UPDATE accounts.account SET kind = CASE WHEN $2 = 'verified' THEN 'realtor' ELSE 'client' END WHERE id = $1`, [id, decision]);
    await audit(db, S, c, 'realtor.' + decision, 'account', id, { note, plan });
    return ok({ id, verification: decision });
  });
});

r.get('/v1/admin/stats/accounts', async c => {
  staff(c.who);
  const t = (await pool.query(`SELECT count(*)::int AS total,
      count(*) FILTER (WHERE created_at > now() - interval '7 days')::int AS new_7d,
      count(*) FILTER (WHERE last_seen_at > now() - interval '1 day')::int AS dau,
      count(*) FILTER (WHERE last_seen_at > now() - interval '30 days')::int AS mau,
      count(*) FILTER (WHERE status = 'blocked')::int AS blocked FROM accounts.account`)).rows[0];
  const daily = (await pool.query(`SELECT to_char(d, 'YYYY-MM-DD') AS day, (SELECT count(*)::int FROM accounts.account WHERE created_at::date = d) AS signups
      FROM generate_series(current_date - 29, current_date, interval '1 day') AS d ORDER BY d`)).rows;
  const pending = Number((await pool.query(`SELECT count(*) FROM accounts.realtor_profile WHERE verification = 'pending'`)).rows[0].count);
  return ok({ ...t, realtors_pending: pending, daily });
});

r.get('/v1/admin/analytics/accounts', async c => {
  staff(c.who, ['ANALYST', 'MARKETER', 'FINANCE']);
  const n = days(c.query);
  const daily = (await pool.query(`SELECT to_char(d, 'YYYY-MM-DD') AS day,
      (SELECT count(*)::int FROM accounts.account WHERE created_at::date = d) AS signups,
      (SELECT count(*)::int FROM accounts.activity_day WHERE day = d) AS active,
      (SELECT count(DISTINCT account_id)::int FROM accounts.activity_day WHERE day BETWEEN d - 29 AND d) AS mau
    FROM (SELECT generate_series(current_date - ($1::int - 1), current_date, interval '1 day')::date AS d) g ORDER BY d`, [n])).rows;
  const byLang = (await pool.query(`SELECT lang, count(*)::int AS accounts FROM accounts.account GROUP BY 1 ORDER BY 2 DESC`)).rows;
  const byKind = (await pool.query(`SELECT kind, count(*)::int AS accounts FROM accounts.account GROUP BY 1 ORDER BY 2 DESC`)).rows;
  // retention: share of each weekly signup cohort active again 7+ days after signing up
  const cohorts = (await pool.query(`SELECT to_char(date_trunc('week', a.created_at), 'YYYY-MM-DD') AS week, count(*)::int AS signups,
      count(*) FILTER (WHERE EXISTS (SELECT 1 FROM accounts.activity_day x WHERE x.account_id = a.id AND x.day >= a.created_at::date + 7))::int AS returned
    FROM accounts.account a WHERE a.created_at > now() - make_interval(days => $1) GROUP BY 1 ORDER BY 1`, [n])).rows;
  return ok({ days: n, daily, by_lang: byLang, by_kind: byKind, cohorts });
});

r.get('/v1/admin/export/clients.csv', async c => {
  staff(c.who, ['ANALYST', 'MARKETER', 'FINANCE', 'SUPPORT']);
  const rows = (await pool.query(`SELECT a.id, a.username, a.first_name, a.last_name, a.lang, a.kind, a.status, a.notify_mode,
      r.agency, r.verification, r.plan, a.created_at, a.last_seen_at,
      (SELECT count(*) FROM accounts.activity_day x WHERE x.account_id = a.id) AS active_days
    FROM accounts.account a LEFT JOIN accounts.realtor_profile r ON r.account_id = a.id ORDER BY a.created_at DESC LIMIT 100000`)).rows;
  return csv('makon-clients.csv', [['id', 'ID'], ['username', 'Username'], ['first_name', 'Имя'], ['last_name', 'Фамилия'],
    ['lang', 'Язык', { uz: 'Узбекский', ru: 'Русский', en: 'Английский' }], ['kind', 'Тип', { client: 'Клиент', owner: 'Хозяин', realtor: 'Риелтор' }],
    ['status', 'Статус', { active: 'Активен', blocked: 'Заблокирован' }], ['notify_mode', 'Уведомления', { now: 'Сразу', digest: 'Утром и вечером', off: 'Выключены' }],
    ['agency', 'Агентство'], ['verification', 'Проверка', { pending: 'На проверке', verified: 'Проверен', rejected: 'Отклонён' }], ['plan', 'Тариф', { free: 'Бесплатный', paid: 'Профи' }],
    ['created_at', 'Регистрация'], ['last_seen_at', 'Последний вход'], ['active_days', 'Активных дней']], rows);
});

r.get('/v1/admin/audit/accounts', auditList(pool, S));

// ---- admin: staff (Keycloak) ----------------------------------------------------------------
const roleList = (b: Record<string, unknown>) => strList(b, 'roles', { maxItems: 6 })!.filter((x): x is StaffRole => (GRANTABLE as readonly string[]).includes(x));
r.get('/v1/admin/staff', async c => { staff(c.who, ['ADMIN']); return ok({ items: await kc.list(qStr(c.query, 'q')) }); });
r.post('/v1/admin/staff', async c => {
  staff(c.who, ['ADMIN']);
  const b = await c.json();
  only(b, ['email', 'first_name', 'last_name', 'roles']);
  const email = reqStr(b, 'email', { max: 120, pattern: /^[^@\s]+@[^@\s]+\.[^@\s]+$/ }).toLowerCase();
  const roles = roleList(b);
  if (!roles.length) throw new Fail('VALIDATION_ERROR', { field: 'roles', reason: 'required' });
  const res = await kc.create({ email, firstName: reqStr(b, 'first_name', { max: 60 }), lastName: reqStr(b, 'last_name', { max: 60 }), roles });
  await audit(pool, S, c, 'staff.create', 'staff', res.user.id, { email, roles });
  // The first password is shown once; hand it over in person.
  return ok({ ...res.user, temp_password: res.tempPassword }, 201);
});
r.put('/v1/admin/staff/:id/roles', async c => {
  staff(c.who, ['ADMIN']);
  const id = uuidParam(c.params.id);
  const b = await c.json();
  only(b, ['roles']);
  const current = await kc.get(id);
  const roles = [...roleList(b), ...(current.roles.includes('ADMIN') ? ['ADMIN' as const] : [])];
  await kc.setRoles(id, roles);
  await audit(pool, S, c, 'staff.roles', 'staff', id, { from: current.roles, to: roles });
  return ok(await kc.get(id));
});
r.patch('/v1/admin/staff/:id', async c => {
  const actor = staff(c.who, ['ADMIN']);
  const id = uuidParam(c.params.id);
  const b = await c.json();
  only(b, ['enabled']);
  const enabled = bool(b, 'enabled')!;
  if (id === actor && !enabled) throw new Fail('FORBIDDEN', { reason: 'cannot_block_self' });
  await kc.setEnabled(id, enabled);
  await audit(pool, S, c, enabled ? 'staff.enable' : 'staff.disable', 'staff', id);
  return ok(await kc.get(id));
});

// ---- internal -------------------------------------------------------------------------------
r.get('/internal/v1/accounts/:id', async (c: Ctx) => {
  const a = await loadAccount(uuidParam(c.params.id));
  return ok({ id: a.id, telegram_id: Number(a.telegram_id), lang: a.lang, notify_mode: a.notify_mode, status: a.status, first_name: a.first_name, kind: a.kind,
    username: a.username, phone: a.phone_verified_at ? a.phone : null, agency: a.agency ?? null, followups_off: Boolean(a.followups_off) });
});
r.post('/internal/v1/accounts/lookup', async c => {
  const b = await c.json();
  const ids = strList(b, 'ids', { maxItems: 200 })!;
  // phone: the realtor profile's number; contact_phone: the account's own confirmed number (a client's contact)
  const rows = (await pool.query(`SELECT a.id, a.first_name, a.last_name, a.username, a.kind, a.rating, r.agency, r.verification, r.plan, r.phone, p.offers_per_day,
      CASE WHEN a.phone_verified_at IS NOT NULL THEN a.phone END AS contact_phone
    FROM accounts.account a LEFT JOIN accounts.realtor_profile r ON r.account_id = a.id LEFT JOIN accounts.plan p ON p.code = r.plan WHERE a.id = ANY($1::uuid[])`, [ids])).rows;
  return ok({ items: rows });
});

// ---- the bot (Kiki) ----------------------------------------------------------------------------
// Answers asked in the bot: where people heard about Kalito, and Kiki's after-call questions.
const HEARD = ['tg_channel', 'friend', 'instagram', 'tiktok', 'youtube', 'google', 'realtor', 'other', 'skip'] as const;
const botView = (a: Record<string, any>, isNew = false) => ({
  id: a.id, lang: a.lang, kind: a.kind, status: a.status, heard_from: a.heard_from ?? null, heard_asked: Boolean(a.heard_asked_at),
  followups_off: Boolean(a.followups_off), is_new: isNew,
});
/** A /start or any message in the bot: the person becomes an account (same as a mini-app sign-in), with their start code. */
r.post('/internal/v1/bot/user', async c => {
  const b = await c.json();
  const telegramId = Number(b.telegram_id);
  if (!Number.isSafeInteger(telegramId) || telegramId < 1) throw new Fail('VALIDATION_ERROR', { field: 'telegram_id' });
  const lang = ['uz', 'ru', 'en'].includes(String(b.language_code)) ? String(b.language_code) : 'ru';
  const s = (k: string, max: number) => (typeof b[k] === 'string' ? (b[k] as string).slice(0, max) : null);
  const row = (await pool.query(
    `INSERT INTO accounts.account (id, telegram_id, first_name, last_name, username, lang, allows_write_to_pm, bot_started_at)
     VALUES ($1, $2, $3, $4, $5, $6, true, CASE WHEN $7 THEN now() END)
     ON CONFLICT (telegram_id) DO UPDATE SET first_name = excluded.first_name, last_name = excluded.last_name, username = excluded.username,
       allows_write_to_pm = true, last_seen_at = now(), bot_started_at = coalesce(accounts.account.bot_started_at, excluded.bot_started_at)
     RETURNING *, (xmax = 0) AS inserted`,
    [uuidv7(), telegramId, s('first_name', 64) ?? '', s('last_name', 64) ?? '', s('username', 64), lang, b.start === true])).rows[0];
  await pool.query(`INSERT INTO accounts.activity_day (account_id) VALUES ($1) ON CONFLICT DO NOTHING`, [row.id]);
  if (row.inserted && typeof b.start_param === 'string') await attribute(pool, row.id, b.start_param).catch(() => {});
  return ok(botView(row, row.inserted));
});
/** Settings changed from the bot: language, the survey answer (once), Kiki's questions off. */
r.post('/internal/v1/bot/prefs', async c => {
  const b = await c.json();
  const telegramId = Number(b.telegram_id);
  if (!Number.isSafeInteger(telegramId) || telegramId < 1) throw new Fail('VALIDATION_ERROR', { field: 'telegram_id' });
  const lang = oneOf(b, 'lang', ['uz', 'ru', 'en'] as const, true);
  const heard = oneOf(b, 'heard_from', HEARD, true);
  const off = bool(b, 'followups_off', true);
  const row = (await pool.query(`UPDATE accounts.account SET lang = coalesce($2, lang),
      heard_from = CASE WHEN heard_from IS NULL AND $3::text IS NOT NULL THEN $3 ELSE heard_from END,
      heard_at = CASE WHEN heard_from IS NULL AND $3::text IS NOT NULL THEN now() ELSE heard_at END,
      heard_asked_at = CASE WHEN $4 THEN coalesce(heard_asked_at, now()) ELSE heard_asked_at END,
      followups_off = coalesce($5, followups_off)
    WHERE telegram_id = $1 RETURNING *`, [telegramId, lang ?? null, heard ?? null, b.heard_asked === true, off ?? null])).rows[0];
  if (!row) throw new Fail('NOT_FOUND');
  return ok(botView(row));
});

registerGrowth(r, pool, { botUrl, internalToken, appLink });
registerMoney(r, pool);

// ---- кабинет риелтора/агентства (web) ----------------------------------------------------------
const cabinetUrl = url('CABINET_URL', '');
const telegramLoginClient = optional('TELEGRAM_LOGIN_CLIENT_ID');
registerWeb(r, pool, {
  privateKey, accessTtl: integer('WEB_ACCESS_TTL_SECONDS', 900, 60, 3600), sessionDays: integer('WEB_SESSION_DAYS', 30, 1, 180),
  pepper: codePepper(internalToken, optional('WEB_CODE_PEPPER')), botToken, botUrl, internalToken, initMaxAge, devLogin,
  limits: { perIpHour: integer('WEB_LOGIN_PER_IP_PER_HOUR', 20, 1, 1_000_000), perAccount15m: integer('WEB_LOGIN_PER_ACCOUNT_PER_15M', 5, 1, 1000) },
  // Telegram Login (@BotFather → Login Widget): Client ID and Secret; the id_token's audience is the bot's numeric id (the part of the token before ':')
  telegramLogin: telegramLoginClient ? {
    clientId: telegramLoginClient, clientSecret: optional('TELEGRAM_LOGIN_CLIENT_SECRET'),
    audience: optional('TELEGRAM_LOGIN_AUDIENCE', botToken.split(':')[0] || telegramLoginClient),
  } : null,
  cabinetUrl,
  botUsername: optional('TELEGRAM_BOT_USERNAME', /t\.me\/([A-Za-z0-9_]+)/.exec(appLink)?.[1] ?? ''),
  loadAccount, me,
});
registerAgency(r, pool, { botUrl, internalToken, cabinetUrl, invitesPerDay: integer('AGENCY_INVITES_PER_DAY', 20, 1, 1000) });

const server = serve({ port: integer('PORT', 3100, 1, 65535), router: r, internalToken, ready: () => pool.query('SELECT 1') });
const stopCampaigns = startCampaignWorker(pool, botUrl, internalToken);
const stopExpiry = startExpiryWorker(pool);
onShutdown(server, async () => { stopCampaigns(); stopExpiry(); await pool.end(); });
