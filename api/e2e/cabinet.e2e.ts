/**
 * End-to-end check of the realtor/agency cabinet API against a running local stack (gateway + services,
 * accounts with TELEGRAM_DEV_LOGIN=on and no bot token so login codes come back as dev_code).
 *   GATEWAY=http://localhost:8000 BOT_TOKEN=123456:TESTTOKEN node --test e2e/
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { signInitData } from '../accounts/src/telegram.ts';

const G = process.env.GATEWAY ?? 'http://localhost:8000';
const BOT = process.env.BOT_TOKEN ?? '123456:TESTTOKEN';
const run = Date.now() % 1_000_000;
const phoneOf = (n: number) => '+99890' + String(run * 10 + n).padStart(7, '0').slice(-7);

async function call(method: string, path: string, body?: unknown, token?: string, ua = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0 Safari/537.36') {
  const res = await fetch(G + path, {
    method, headers: { 'content-type': 'application/json', 'accept-language': 'ru', 'user-agent': ua, ...(token ? { authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = res.status === 204 ? null : await res.json().catch(() => null);
  return { status: res.status, json: json as any };
}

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
let web: any;

test('setup: three mini-app users', async () => {
  realtor = await miniAppUser(1, 'realtor', 'Тест Агентство');
  agent = await miniAppUser(2, 'realtor');
  owner = await miniAppUser(3, 'owner');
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

test('«Это я» in the bot signs the waiting browser in; «Это не я» refuses it', async () => {
  const s = await call('POST', '/v1/auth/web/start', { phone: agent.phone });
  const p1 = await call('POST', '/v1/auth/web/poll', { login_id: s.json.login_id, poll_token: s.json.poll_token });
  assert.equal(p1.json.status, 'pending');
  // the bot forwards the button press to accounts (internal API, same token as the services)
  const internal = (body: unknown) => fetch('http://127.0.0.1:3100/internal/v1/web-login/decide', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-internal-token': process.env.INTERNAL_TOKEN ?? 'internal-test-token-1234567890abcdef0123' }, body: JSON.stringify(body),
  }).then(r => r.json()) as Promise<any>;
  assert.equal((await internal({ login_id: s.json.login_id, telegram_id: realtor.tg, decision: 'approve' })).result, 'unknown', 'another Telegram user cannot approve');
  assert.equal((await internal({ login_id: s.json.login_id, telegram_id: agent.tg, decision: 'approve' })).result, 'approved');
  const p2 = await call('POST', '/v1/auth/web/poll', { login_id: s.json.login_id, poll_token: s.json.poll_token });
  assert.equal(p2.json.status, 'approved');
  assert.ok(p2.json.access_token);
  assert.equal((await internal({ login_id: s.json.login_id, telegram_id: agent.tg, decision: 'deny' })).result, 'done');

  const d = await call('POST', '/v1/auth/web/start', { phone: agent.phone });
  await internal({ login_id: d.json.login_id, telegram_id: agent.tg, decision: 'deny' });
  const p3 = await call('POST', '/v1/auth/web/poll', { login_id: d.json.login_id, poll_token: d.json.poll_token });
  assert.equal(p3.json.error.code, 'LOGIN_DENIED');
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
  const rented = await call('POST', `/v1/me/listings/${listingId}/rented`, {}, t);
  assert.equal(rented.json.status, 'archived');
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
  assert.equal((await call('POST', `/v1/me/listings/${listingId}/restore`, {}, t)).status, 404);
});

test('agency: create, invite by phone, accept, team listings, remove, disband', async () => {
  const t = web.access_token;
  assert.equal((await call('POST', '/v1/me/agency', { name: 'Тест' }, owner.token)).status, 403, 'owners cannot create agencies');
  const g = await call('POST', '/v1/me/agency', { name: 'Makon Тест Агентство' }, t);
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

test('client requests feed and offers from the cabinet', async () => {
  const client = await call('POST', '/v1/auth/telegram', { dev_user: { id: 810_000_000 + run, first_name: 'Клиент', username: 'e2e_client' } });
  const districts = (await call('GET', '/v1/districts')).json.items;
  const req = await call('POST', '/v1/me/requests', { district_ids: [districts[0].id], rooms: [2], price_max: 700 }, client.json.access_token);
  assert.equal(req.status, 201, JSON.stringify(req.json));
  const feed = await call('GET', '/v1/requests/feed', undefined, web.access_token);
  const item = feed.json.items.find((x: any) => x.id === req.json.id);
  assert.ok(item);
  assert.equal(item.offered, false);
  const o = await call('POST', `/v1/requests/${req.json.id}/offers`, { message: 'Есть 2-комнатная' }, web.access_token);
  assert.equal(o.status, 201, JSON.stringify(o.json));
  const sent = await call('GET', '/v1/me/sent-offers', undefined, web.access_token);
  const mine = sent.json.items.find((x: any) => x.id === o.json.id);
  assert.equal(mine.contact, null);
  assert.equal(mine.request.price_max, 700);
  const resp = await call('POST', `/v1/me/offers/${o.json.id}/respond`, { decision: 'interested' }, client.json.access_token);
  assert.equal(resp.status, 200);
  const after = await call('GET', '/v1/me/sent-offers?status=open', undefined, web.access_token);
  assert.equal(after.json.items[0].contact.telegram, '@e2e_client');
  await call('POST', `/v1/me/requests/${req.json.id}/close`, {}, client.json.access_token);
});
