/**
 * End-to-end check of the realtor/agency cabinet API against a running local stack (gateway + services,
 * accounts with TELEGRAM_DEV_LOGIN=on and no bot token so login codes come back as dev_code).
 * The gateway trusts one proxy hop (TRUST_PROXY_HOPS=1), so every run signs in from its own IP (X-Forwarded-For)
 * and stays under the per-IP sign-in limit. Some preconditions are set straight in Postgres (E2E_PG*).
 *   GATEWAY=http://localhost:8000 BOT_TOKEN=123456:TESTTOKEN node --test e2e/
 */
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import pg from 'pg';
import { signInitData } from '../accounts/src/telegram.ts';

const G = process.env.GATEWAY ?? 'http://localhost:8000';
const ACCOUNTS = process.env.ACCOUNTS_URL ?? 'http://127.0.0.1:3100';
const BOT = process.env.BOT_TOKEN ?? '123456:TESTTOKEN';
const INTERNAL = process.env.INTERNAL_TOKEN ?? 'internal-test-token-1234567890abcdef0123';
const run = Date.now() % 1_000_000;
const phoneOf = (n: number) => '+99890' + String(run * 10 + n).padStart(7, '0').slice(-7);
const runIp = `10.${(run >> 16) & 255}.${(run >> 8) & 255}.${run & 255}`;
const db = new pg.Pool({ host: process.env.E2E_PGHOST ?? '/tmp', port: Number(process.env.E2E_PGPORT ?? 5433), user: process.env.E2E_PGUSER ?? 'postgres', database: 'accounts', max: 2 });
after(() => db.end());

async function call(method: string, path: string, body?: unknown, token?: string, ua = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0 Safari/537.36', ip = runIp) {
  const res = await fetch(G + path, {
    method, headers: { 'content-type': 'application/json', 'accept-language': 'ru', 'user-agent': ua, 'x-forwarded-for': ip, ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = res.status === 204 ? null : await res.json().catch(() => null);
  return { status: res.status, json: json as any };
}
/** The bot forwards a button press to accounts (internal API, same token as the services). */
const decide = (body: unknown) => fetch(ACCOUNTS + '/internal/v1/web-login/decide', {
  method: 'POST', headers: { 'content-type': 'application/json', 'x-internal-token': INTERNAL }, body: JSON.stringify(body),
}).then(r => r.json()) as Promise<any>;

/** A mini-app user who registered with a phone (owner or realtor). */
async function miniAppUser(n: number, role: 'owner' | 'realtor', agency?: string) {
  const tg = 900_000_000 + run * 10 + n;
  const a = await call('POST', '/v1/auth/telegram', { dev_user: { id: tg, first_name: `Тест${n}`, last_name: 'Риелтор', language_code: 'ru' } });
  assert.equal(a.status, 200, JSON.stringify(a.json));
  const reg = await call('POST', '/v1/me/register', { role, dev_phone: phoneOf(n), ...(agency ? { agency } : {}) }, a.json.access_token);
  assert.equal(reg.status, 200, JSON.stringify(reg.json));
  return { tg, phone: phoneOf(n), token: reg.json.access_token as string };
}

async function webLogin(phone: string) {
  const s = await call('POST', '/v1/auth/web/start', { phone });
  assert.equal(s.status, 201, JSON.stringify(s.json));
  assert.match(s.json.dev_code, /^\d{6}$/);
  const v = await call('POST', '/v1/auth/web/verify', { login_id: s.json.login_id, poll_token: s.json.poll_token, code: s.json.dev_code });
  assert.equal(v.status, 200, JSON.stringify(v.json));
  return v.json;
}

let realtor: Awaited<ReturnType<typeof miniAppUser>>;
let agent: Awaited<ReturnType<typeof miniAppUser>>;
let owner: Awaited<ReturnType<typeof miniAppUser>>;
let fourth: Awaited<ReturnType<typeof miniAppUser>>;
let web: any;

test('setup: mini-app users', async () => {
  realtor = await miniAppUser(1, 'realtor', 'Тест Агентство');
  agent = await miniAppUser(2, 'realtor');
  owner = await miniAppUser(3, 'owner');
  fourth = await miniAppUser(4, 'realtor');
});

test('config tells the cabinet which sign-in methods exist', async () => {
  const c = await call('GET', '/v1/auth/web/config');
  assert.equal(c.status, 200);
  assert.equal(c.json.bot_username, 'makon_test_project_bot');
});

test('phone sign-in: unknown number, wrong code, then the right code', async () => {
  const unknown = await call('POST', '/v1/auth/web/start', { phone: '+998 99 000 00 01' });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.json.error.code, 'LOGIN_PHONE_UNKNOWN');
  const bad = await call('POST', '/v1/auth/web/start', { phone: 'abc' });
  assert.equal(bad.status, 400);

  const s = await call('POST', '/v1/auth/web/start', { phone: realtor.phone.replace('+', '') });
  assert.equal(s.status, 201);
  assert.equal(s.json.phone.includes('***'), true);
  assert.ok(Number.isInteger(s.json.match) && s.json.match >= 10 && s.json.match <= 99, 'a 2-digit number for number matching');
  const wrong = await call('POST', '/v1/auth/web/verify', { login_id: s.json.login_id, poll_token: s.json.poll_token, code: s.json.dev_code === '000000' ? '111111' : '000000' });
  assert.equal(wrong.json.error.code, 'LOGIN_CODE_INVALID');
  assert.equal(wrong.json.error.details.attempts_left, 4);
  const stolen = await call('POST', '/v1/auth/web/verify', { login_id: s.json.login_id, poll_token: 'not-the-token', code: s.json.dev_code });
  assert.equal(stolen.status, 404);
  const v = await call('POST', '/v1/auth/web/verify', { login_id: s.json.login_id, poll_token: s.json.poll_token, code: s.json.dev_code });
  assert.equal(v.status, 200);
  assert.ok(v.json.access_token && v.json.refresh_token && v.json.session_id);
  assert.equal(v.json.account.kind, 'realtor');
  const again = await call('POST', '/v1/auth/web/verify', { login_id: s.json.login_id, poll_token: s.json.poll_token, code: s.json.dev_code });
  assert.equal(again.json.error.code, 'LOGIN_EXPIRED');
  web = v.json;
});

test('five wrong codes burn the attempt', async () => {
  const s = await call('POST', '/v1/auth/web/start', { phone: agent.phone });
  const wrongCode = s.json.dev_code === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i++) await call('POST', '/v1/auth/web/verify', { login_id: s.json.login_id, poll_token: s.json.poll_token, code: wrongCode });
  const v = await call('POST', '/v1/auth/web/verify', { login_id: s.json.login_id, poll_token: s.json.poll_token, code: s.json.dev_code });
  assert.equal(v.json.error.code, 'LOGIN_EXPIRED');
});

test('number matching: only the number shown in the browser signs in; a wrong one or «Это не я» refuses', async () => {
  const s = await call('POST', '/v1/auth/web/start', { phone: agent.phone });
  const p1 = await call('POST', '/v1/auth/web/poll', { login_id: s.json.login_id, poll_token: s.json.poll_token });
  assert.equal(p1.json.status, 'pending');
  const right = s.json.match as number;
  assert.equal((await decide({ login_id: s.json.login_id, telegram_id: realtor.tg, decision: 'approve', number: right })).result, 'unknown', 'another Telegram user cannot approve');
  const yes = await decide({ login_id: s.json.login_id, telegram_id: agent.tg, decision: 'approve', number: right });
  assert.equal(yes.result, 'approved');
  assert.equal(yes.device, 'Chrome · macOS');
  assert.equal(yes.ip, runIp);
  const p2 = await call('POST', '/v1/auth/web/poll', { login_id: s.json.login_id, poll_token: s.json.poll_token });
  assert.equal(p2.json.status, 'approved');
  assert.ok(p2.json.access_token);
  assert.equal((await decide({ login_id: s.json.login_id, telegram_id: agent.tg, decision: 'deny' })).result, 'done');

  // a phished tap: the victim presses a number that is not on the attacker's screen
  const w = await call('POST', '/v1/auth/web/start', { phone: agent.phone });
  const wrong = w.json.match === 99 ? 10 : w.json.match + 1;
  assert.equal((await decide({ login_id: w.json.login_id, telegram_id: agent.tg, decision: 'approve', number: wrong })).result, 'mismatch');
  assert.equal((await decide({ login_id: w.json.login_id, telegram_id: agent.tg, decision: 'approve', number: w.json.match })).result, 'denied', 'no second try');
  assert.equal((await call('POST', '/v1/auth/web/poll', { login_id: w.json.login_id, poll_token: w.json.poll_token })).json.error.code, 'LOGIN_DENIED');
  assert.equal((await call('POST', '/v1/auth/web/verify', { login_id: w.json.login_id, poll_token: w.json.poll_token, code: w.json.dev_code })).json.error.code, 'LOGIN_DENIED');

  const d = await call('POST', '/v1/auth/web/start', { phone: agent.phone });
  assert.equal((await decide({ login_id: d.json.login_id, telegram_id: agent.tg, decision: 'deny' })).result, 'denied');
  const p3 = await call('POST', '/v1/auth/web/poll', { login_id: d.json.login_id, poll_token: d.json.poll_token });
  assert.equal(p3.json.error.code, 'LOGIN_DENIED');
});

test('an approval is not picked up after the attempt expired', async () => {
  const s = await call('POST', '/v1/auth/web/start', { phone: owner.phone });
  assert.equal((await decide({ login_id: s.json.login_id, telegram_id: owner.tg, decision: 'approve', number: s.json.match })).result, 'approved');
  await db.query(`UPDATE accounts.web_login SET expires_at = now() - interval '1 second' WHERE id = $1`, [s.json.login_id]);
  const p = await call('POST', '/v1/auth/web/poll', { login_id: s.json.login_id, poll_token: s.json.poll_token });
  assert.equal(p.json.error.code, 'LOGIN_EXPIRED');
});

test('every start attempt counts toward the per-IP limit: unknown, client and blocked numbers too', async () => {
  const ip = `10.250.${(run >> 8) & 255}.${run & 255}`;
  const client = await call('POST', '/v1/auth/telegram', { dev_user: { id: 820_000_000 + run, first_name: 'Клиент' } });
  const clientPhone = phoneOf(7);
  // a client with a confirmed phone (registered once as owner, then switched back to client in the database)
  const reg = await call('POST', '/v1/me/register', { role: 'owner', dev_phone: clientPhone }, client.json.access_token);
  assert.equal(reg.status, 200);
  await db.query(`UPDATE accounts.account SET kind = 'client' WHERE id = $1`, [reg.json.account.id]);
  const blocked = await miniAppUser(8, 'realtor');
  await db.query(`UPDATE accounts.account SET status = 'blocked' WHERE telegram_id = $1`, [blocked.tg]);
  const start = (phone: string) => call('POST', '/v1/auth/web/start', { phone }, undefined, undefined, ip);
  assert.equal((await start(clientPhone)).json.error.code, 'REGISTRATION_REQUIRED');
  assert.equal((await start(blocked.phone)).json.error.code, 'ACCOUNT_BLOCKED');
  let attempts = 2;
  let last: any;
  for (let i = 0; i < 1000; i++) {
    last = await start('+998 99 ' + String(run).padStart(6, '0').slice(-6) + (i % 10));
    if (last.status !== 404) break;
    assert.equal(last.json.error.code, 'LOGIN_PHONE_UNKNOWN', 'the distinct messages stay');
    attempts++;
  }
  assert.equal(last.json.error.code, 'RATE_LIMITED');
  const rows = (await db.query(`SELECT status, account_id IS NULL AS anon, count(*)::int AS n FROM accounts.web_login WHERE ip = $1 GROUP BY 1, 2 ORDER BY 1, 2`, [ip])).rows;
  assert.equal(rows.reduce((a, r) => a + r.n, 0), attempts);
  assert.deepEqual(rows.find(r => r.status === 'denied'), { status: 'denied', anon: false, n: 2 });
  assert.equal(rows.find(r => r.status === 'unknown').anon, true);
});

test('opened from a bot button inside Telegram: signed init data signs in', async () => {
  const ok = await call('POST', '/v1/auth/web/webapp', { init_data: signInitData({ id: owner.tg, first_name: 'Тест3' }, BOT) });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.equal(ok.json.account.kind, 'owner');
  const forged = await call('POST', '/v1/auth/web/webapp', { init_data: signInitData({ id: owner.tg, first_name: 'x' }, '999:OTHER') });
  assert.equal(forged.status, 401);
  const client = await call('POST', '/v1/auth/telegram', { dev_user: { id: 800_000_000 + run, first_name: 'Клиент' } });
  const notRegistered = await call('POST', '/v1/auth/web/webapp', { init_data: signInitData({ id: 800_000_000 + run, first_name: 'Клиент' }, BOT) });
  assert.equal(client.status, 200);
  assert.equal(notRegistered.json.error.code, 'REGISTRATION_REQUIRED');
});

test('handoff is for mini-app tokens only: a cabinet token cannot mint another session', async () => {
  const w = await webLogin(fourth.phone);
  const h = await call('POST', '/v1/me/web-handoff', {}, w.access_token);
  assert.equal(h.status, 403);
  assert.equal(h.json.error.details.reason, 'web_session');
});

test('handoff from the mini-app works once', async () => {
  const h = await call('POST', '/v1/me/web-handoff', {}, realtor.token);
  assert.equal(h.status, 201);
  const r1 = await call('POST', '/v1/auth/web/handoff', { code: h.json.code }, undefined, 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1');
  assert.equal(r1.status, 200);
  const r2 = await call('POST', '/v1/auth/web/handoff', { code: h.json.code });
  assert.equal(r2.json.error.code, 'LOGIN_EXPIRED');
});

test('refresh rotates, sessions can be listed and revoked', async () => {
  const r1 = await call('POST', '/v1/auth/web/refresh', { refresh_token: web.refresh_token });
  assert.equal(r1.status, 200);
  const old = await call('POST', '/v1/auth/web/refresh', { refresh_token: web.refresh_token });
  assert.equal(old.status, 401, 'a used refresh token is dead');
  web = r1.json;
  const list = await call('GET', '/v1/me/sessions', undefined, web.access_token);
  assert.ok(list.json.items.length >= 2);
  assert.ok(list.json.items.some((s: any) => s.device === 'Safari · iOS'));
  const all = await call('POST', '/v1/me/sessions/revoke-all', { keep: web.session_id }, web.access_token);
  assert.ok(all.json.revoked >= 1);
  const after = await call('GET', '/v1/me/sessions', undefined, web.access_token);
  assert.deepEqual(after.json.items.map((s: any) => s.id), [web.session_id]);
  const extra = await webLogin(realtor.phone);
  assert.equal((await call('DELETE', '/v1/me/sessions/' + extra.session_id, undefined, web.access_token)).status, 200);
  assert.equal((await call('POST', '/v1/auth/web/refresh', { refresh_token: extra.refresh_token })).status, 401);
  const out = await webLogin(realtor.phone);
  await call('POST', '/v1/auth/web/logout', { refresh_token: out.refresh_token });
  assert.equal((await call('POST', '/v1/auth/web/refresh', { refresh_token: out.refresh_token })).status, 401);
});

test('a revoked session stops working at once (not when its access token runs out)', async () => {
  const a = await webLogin(fourth.phone);
  const b = await webLogin(fourth.phone);
  assert.equal((await call('GET', '/v1/me', undefined, b.access_token)).status, 200);
  assert.equal((await call('DELETE', '/v1/me/sessions/' + b.session_id, undefined, a.access_token)).status, 200);
  const after = await call('GET', '/v1/me', undefined, b.access_token);
  assert.equal(after.status, 401);
  assert.equal(after.json.error.code, 'SESSION_REVOKED');
  assert.equal(after.json.error.message, 'Сеанс завершён на другом устройстве');
  assert.equal((await call('GET', '/v1/me', undefined, a.access_token)).status, 200, 'the other session lives on');
  // public routes treat it as signed out instead of failing
  assert.equal((await call('GET', '/v1/districts', undefined, b.access_token)).status, 200);
  // mini-app tokens have no session and are not affected
  assert.equal((await call('GET', '/v1/me', undefined, fourth.token)).status, 200);
});

test('refresh token reuse: a race within a minute is just refused, a late replay revokes the session', async () => {
  const s0 = await webLogin(fourth.phone);
  const s1 = (await call('POST', '/v1/auth/web/refresh', { refresh_token: s0.refresh_token })).json;
  assert.ok(s1.refresh_token);
  const race = await call('POST', '/v1/auth/web/refresh', { refresh_token: s0.refresh_token });
  assert.equal(race.status, 401);
  assert.equal(race.json.error.code, 'AUTH_INVALID_TOKEN');
  const s2 = await call('POST', '/v1/auth/web/refresh', { refresh_token: s1.refresh_token });
  assert.equal(s2.status, 200, 'the session survived the race');
  // s1's token is now the previous one; pretend it was rotated out two minutes ago and replay it
  await db.query(`UPDATE accounts.web_session SET rotated_at = now() - interval '2 minutes' WHERE id = $1`, [s0.session_id]);
  const replay = await call('POST', '/v1/auth/web/refresh', { refresh_token: s1.refresh_token });
  assert.equal(replay.status, 401);
  assert.equal(replay.json.error.code, 'SESSION_REVOKED');
  assert.equal((await call('POST', '/v1/auth/web/refresh', { refresh_token: s2.json.refresh_token })).status, 401, 'the live token died with the session');
  assert.equal((await call('GET', '/v1/me', undefined, s2.json.access_token)).json.error.code, 'SESSION_REVOKED');
});

let listingId = 0;
test('listings: create, edit, confirm, rented, restore, delete; stats by day', async () => {
  const t = web.access_token;
  const districts = (await call('GET', '/v1/districts')).json.items;
  assert.ok(districts.length > 0);
  const c = await call('POST', '/v1/me/listings', { deal: 'rent', rooms: 2, area: 54, floor: 3, floors: 9, price_usd: 550, district_id: districts[0].id, landmark: 'Тест', commission_pct: 50, description: 'e2e', photos: [] }, t);
  assert.equal(c.status, 201, JSON.stringify(c.json));
  listingId = c.json.id;
  assert.equal(c.json.moderation, 'pending');
  const e = await call('PATCH', `/v1/me/listings/${listingId}`, { price_usd: 600 }, t);
  assert.equal(e.json.price_usd, 600);
  assert.equal((await call('POST', `/v1/me/listings/${listingId}/confirm`, {}, t)).status, 200);
  assert.equal((await call('POST', '/v1/me/listings/confirm-all', {}, t)).status, 200);
  const one = await call('GET', `/v1/me/listings/${listingId}`, undefined, t);
  assert.equal(one.status, 200);
  assert.equal(one.json.id, listingId);
  assert.equal(one.json.price_usd, 600);
  assert.equal((await call('GET', `/v1/me/listings/${listingId}`, undefined, agent.token)).status, 404, 'not someone else\'s');
  assert.equal((await call('GET', '/v1/me/listings/stats', undefined, t)).status, 200, 'stats is not taken for an id');
  const rented = await call('POST', `/v1/me/listings/${listingId}/rented`, {}, t);
  assert.equal(rented.json.status, 'archived');
  assert.equal(rented.json.hidden_reason, 'rented', 'shown as «Сдано»');
  assert.equal((await call('GET', `/v1/me/listings/${listingId}`, undefined, t)).json.hidden_reason, 'rented');
  assert.equal((await call('GET', '/v1/me/listings', undefined, t)).json.items.find((x: any) => x.id === listingId).hidden_reason, 'rented');
  const back = await call('POST', `/v1/me/listings/${listingId}/restore`, {}, t);
  assert.equal(back.json.moderation, 'pending');
  const s = await call('GET', '/v1/me/listings/stats?days=7', undefined, t);
  assert.equal(s.status, 200);
  assert.equal(s.json.daily.length, 7);
  assert.equal(s.json.totals.pending, 1);
  const other = await call('DELETE', `/v1/me/listings/${listingId}`, undefined, agent.token);
  assert.equal(other.status, 404, 'someone else cannot delete it');
  assert.equal((await call('DELETE', `/v1/me/listings/${listingId}`, undefined, t)).status, 200);
  const list = await call('GET', '/v1/me/listings', undefined, t);
  assert.equal(list.json.items.some((x: any) => x.id === listingId), false);
  assert.equal(list.json.next_cursor, null);
  assert.equal((await call('POST', `/v1/me/listings/${listingId}/restore`, {}, t)).status, 404);
  assert.equal((await call('GET', `/v1/me/listings/${listingId}`, undefined, t)).status, 404, 'deleted is gone');
});

test('own listings page: limit and next_cursor', async () => {
  const t = web.access_token;
  const d = (await call('GET', '/v1/districts')).json.items[0].id;
  const ids: number[] = [];
  for (let i = 0; i < 3; i++) ids.push((await call('POST', '/v1/me/listings', { deal: 'rent', rooms: 1, price_usd: 300 + i, district_id: d }, t)).json.id);
  const p1 = await call('GET', '/v1/me/listings?limit=2', undefined, t);
  assert.equal(p1.json.items.length, 2);
  assert.ok(p1.json.next_cursor);
  const p2 = await call('GET', '/v1/me/listings?limit=2&cursor=' + p1.json.next_cursor, undefined, t);
  assert.ok(p2.json.items.length >= 1);
  assert.equal(new Set([...p1.json.items, ...p2.json.items].map((x: any) => x.id)).size, p1.json.items.length + p2.json.items.length);
  for (const id of ids) await call('DELETE', `/v1/me/listings/${id}`, undefined, t);
});

test('agency: create, invite by phone, accept, team listings, remove, disband', async () => {
  const t = web.access_token;
  assert.equal((await call('POST', '/v1/me/agency', { name: 'Тест' }, owner.token)).status, 403, 'owners cannot create agencies');
  const g = await call('POST', '/v1/me/agency', { name: 'Kalito Тест Агентство' }, t);
  assert.equal(g.status, 201, JSON.stringify(g.json));
  assert.equal(g.json.role, 'owner');
  assert.equal((await call('POST', '/v1/me/agency/members', { phone: owner.phone }, t)).json.error.details.reason, 'not_realtor');
  const inv = await call('POST', '/v1/me/agency/members', { phone: agent.phone }, t);
  assert.equal(inv.status, 201);
  assert.equal((await call('POST', '/v1/me/agency/members', { phone: agent.phone }, t)).status, 409);
  const mine = await call('GET', '/v1/me/agency', undefined, agent.token);
  assert.equal(mine.json.invitations.length, 1);
  const acc = await call('POST', `/v1/me/agency/invitations/${g.json.agency.id}`, { decision: 'accept' }, agent.token);
  assert.equal(acc.json.role, 'agent');
  assert.equal(acc.json.members.every((m: any) => m.phone === null), true, 'agents do not see phone numbers');
  const l = await call('POST', '/v1/me/listings', { deal: 'rent', rooms: 1, price_usd: 400, district_id: (await call('GET', '/v1/districts')).json.items[0].id }, agent.token);
  assert.equal(l.status, 201);
  const team = await call('GET', '/v1/agency/listings', undefined, t);
  assert.equal(team.status, 200);
  assert.ok(team.json.items.some((x: any) => x.id === l.json.id && x.author.name.startsWith('Тест2')));
  assert.equal((await call('GET', '/v1/agency/listings', undefined, agent.token)).status, 403, 'agents do not see the team view');
  const st = await call('GET', '/v1/agency/stats', undefined, t);
  assert.equal(st.json.members.length, 2);
  const rn = await call('PATCH', '/v1/me/agency', { name: 'Новое имя' }, t);
  assert.equal(rn.json.agency.name, 'Новое имя');
  const agentId = acc.json.members.find((m: any) => m.role === 'agent').id;
  const rm = await call('DELETE', `/v1/me/agency/members/${agentId}`, undefined, t);
  assert.equal(rm.json.members.length, 1);
  await call('DELETE', `/v1/me/listings/${l.json.id}`, undefined, agent.token);
  const del = await call('DELETE', '/v1/me/agency', undefined, t);
  assert.equal(del.json.agency, null);
});

test('agency invitations are capped per agency per day', async () => {
  const w = web;
  const g = await call('POST', '/v1/me/agency', { name: 'Лимит Тест' }, w.access_token);
  assert.equal(g.status, 201, JSON.stringify(g.json));
  // 20 invitations already went out today (taken back since: they still count)
  await db.query(`INSERT INTO accounts.audit_log (id, actor_id, action, object_type, object_id, details)
    SELECT gen_random_uuid(), $2, 'agency.invite', 'account', gen_random_uuid()::text, jsonb_build_object('agency', $1::text) FROM generate_series(1, 20)`, [g.json.agency.id, 'e2e']);
  const inv = await call('POST', '/v1/me/agency/members', { phone: agent.phone }, w.access_token);
  assert.equal(inv.status, 429);
  assert.equal(inv.json.error.code, 'RATE_LIMITED');
  assert.equal(inv.json.error.details.reason, 'agency_invites');
  assert.equal(inv.json.error.details.limit, 20);
  await call('DELETE', '/v1/me/agency', undefined, w.access_token);
});

test('client requests feed and offers from the cabinet', async () => {
  // the client has a confirmed phone: it is shown to the realtor once the client says «Интересно»
  const client = await miniAppUser(6, 'owner');
  const districts = (await call('GET', '/v1/districts')).json.items;
  const req = await call('POST', '/v1/me/requests', { district_ids: [districts[0].id], rooms: [2], price_max: 700 }, client.token);
  assert.equal(req.status, 201, JSON.stringify(req.json));
  const feed = await call('GET', '/v1/requests/feed', undefined, web.access_token);
  const item = feed.json.items.find((x: any) => x.id === req.json.id);
  assert.ok(item);
  assert.equal(item.offered, false);

  // only one's own listing can be offered
  const foreign = await call('POST', '/v1/me/listings', { deal: 'rent', rooms: 2, price_usd: 500, district_id: districts[0].id }, agent.token);
  assert.equal(foreign.status, 201);
  const stolen = await call('POST', `/v1/requests/${req.json.id}/offers`, { listing_id: foreign.json.id, message: 'чужая' }, web.access_token);
  assert.equal(stolen.status, 403);
  assert.equal(stolen.json.error.details.reason, 'not_own_listing');
  const own = await call('POST', '/v1/me/listings', { deal: 'rent', rooms: 2, price_usd: 520, district_id: districts[0].id }, web.access_token);
  const withListing = await call('POST', `/v1/requests/${req.json.id}/offers`, { listing_id: own.json.id }, web.access_token);
  assert.equal(withListing.status, 201, JSON.stringify(withListing.json));
  // several own flats at once (exact pin on the map); the one already offered is skipped, not sent twice
  const pinned = await call('POST', '/v1/me/listings', { deal: 'rent', rooms: 2, price_usd: 540, district_id: districts[0].id, lat: 41.311081, lng: 69.240562 }, web.access_token);
  assert.equal(pinned.status, 201, JSON.stringify(pinned.json));
  const batch = await call('POST', `/v1/requests/${req.json.id}/offers`, { listing_ids: [own.json.id, pinned.json.id], message: 'Ikkalasi ham bo‘sh' }, web.access_token);
  assert.equal(batch.status, 201, JSON.stringify(batch.json));
  assert.equal(batch.json.count, 1);
  assert.deepEqual(batch.json.skipped, [own.json.id]);
  assert.equal((await call('POST', `/v1/requests/${req.json.id}/offers`, { listing_ids: [own.json.id] }, web.access_token)).status, 409);

  const o = await call('POST', `/v1/requests/${req.json.id}/offers`, { message: 'Есть 2-комнатная' }, web.access_token);
  assert.equal(o.status, 201, JSON.stringify(o.json));
  const sent = await call('GET', '/v1/me/sent-offers', undefined, web.access_token);
  const mine = sent.json.items.find((x: any) => x.id === o.json.id);
  assert.equal(mine.contact, null);
  assert.equal(mine.request.price_max, 700);
  assert.equal((await call('POST', `/v1/me/offers/${o.json.id}/respond`, { decision: 'interested' }, client.token)).status, 200);
  assert.equal((await call('POST', `/v1/me/offers/${withListing.json.id}/respond`, { decision: 'decline' }, client.token)).status, 200);
  const after = await call('GET', '/v1/me/sent-offers?status=open', undefined, web.access_token);
  assert.equal(after.json.items[0].contact.phone, client.phone);
  assert.equal(after.json.items[0].contact.name, 'Тест6');
  const all = (await call('GET', '/v1/me/sent-offers', undefined, web.access_token)).json.items;
  assert.equal(all.find((x: any) => x.id === withListing.json.id).contact, null, 'a declined offer shows no contact');
  await call('POST', `/v1/me/requests/${req.json.id}/close`, {}, client.token);
  await call('DELETE', `/v1/me/listings/${foreign.json.id}`, undefined, agent.token);
  await call('DELETE', `/v1/me/listings/${own.json.id}`, undefined, web.access_token);
  await call('DELETE', `/v1/me/listings/${pinned.json.id}`, undefined, web.access_token);
});
