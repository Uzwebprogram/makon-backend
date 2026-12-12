import { createHash, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { Fail } from '../../lib/errors.ts';
import { audit, customer, days, ok, staff, tx, type Router } from '../../lib/http.ts';
import { callService } from '../../lib/internal.ts';
import { uuidv7 } from '../../lib/ids.ts';
import { log } from '../../lib/log.ts';
import { bool, int, num, oneOf, only, qOne, reqStr, str, strList, uuidParam } from '../../lib/valid.ts';
import { grantPlan } from './money.ts';

/**
 * Рост: where people come from (tracking links, referrals), broadcasts through the bot, promo codes and
 * A/B experiments. Mini-app endpoints live under /v1/me/*, staff endpoints under /v1/admin/*.
 */
const S = 'accounts';
const K = ['MARKETER'];
const KA = ['MARKETER', 'ANALYST'];

// ---- attribution ---------------------------------------------------------------------------------

/** Called on the first sign-in with the mini-app start parameter: a tracking link code, or ref_<code>. */
export async function attribute(db: Pool | PoolClient, accountId: string, startParam: string | undefined) {
  if (!startParam || !/^[A-Za-z0-9_-]{1,64}$/.test(startParam)) return;
  const p = startParam.toLowerCase();
  if (p.startsWith('ref_')) {
    const by = (await db.query(`SELECT id FROM accounts.account WHERE ref_code = $1 AND id <> $2`, [p.slice(4).toUpperCase(), accountId])).rows[0];
    await db.query(`UPDATE accounts.account SET source = 'referral', referred_by = $2 WHERE id = $1 AND source IS NULL`, [accountId, by?.id ?? null]);
  } else {
    await db.query(`UPDATE accounts.account SET source = $2 WHERE id = $1 AND source IS NULL`, [accountId, p.slice(0, 40)]);
  }
}

async function refCode(db: Pool, accountId: string): Promise<string> {
  const have = (await db.query(`SELECT ref_code FROM accounts.account WHERE id = $1`, [accountId])).rows[0];
  if (!have) throw new Fail('NOT_FOUND');
  if (have.ref_code) return have.ref_code;
  for (let i = 0; i < 5; i++) {
    const code = randomBytes(5).toString('base64url').replace(/[^A-Za-z0-9]/g, '').slice(0, 6).toUpperCase();
    if (code.length < 6) continue;
    const u = await db.query(`UPDATE accounts.account SET ref_code = $2 WHERE id = $1 AND ref_code IS NULL
      AND NOT EXISTS (SELECT 1 FROM accounts.account WHERE ref_code = $2) RETURNING ref_code`, [accountId, code]);
    if (u.rowCount) return code;
  }
  throw new Fail('CONFLICT');
}

// ---- audiences -----------------------------------------------------------------------------------

type Audience = { kinds?: string[]; langs?: string[]; active_days?: number; sources?: string[]; plans?: string[] };

function audienceOf(v: unknown): Audience {
  const b = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  only(b, ['kinds', 'langs', 'active_days', 'sources', 'plans']);
  return {
    kinds: strList(b, 'kinds', { maxItems: 3, optional: true })?.filter(x => ['client', 'owner', 'realtor'].includes(x)),
    langs: strList(b, 'langs', { maxItems: 3, optional: true })?.filter(x => ['uz', 'ru', 'en'].includes(x)),
    active_days: int(b, 'active_days', { min: 1, max: 365, optional: true }),
    sources: strList(b, 'sources', { maxItems: 20, max: 40, optional: true }),
    plans: strList(b, 'plans', { maxItems: 10, max: 30, optional: true }),
  };
}

/** Accounts a broadcast reaches: active, not opted out of messages, matching every filter given. */
function audienceSql(a: Audience): { sql: string; args: unknown[] } {
  const args: unknown[] = [];
  const w = [`a.status = 'active'`, `a.notify_mode <> 'off'`];
  const kind = `CASE WHEN r.verification = 'verified' THEN 'realtor' ELSE a.kind END`;
  if (a.kinds?.length) { args.push(a.kinds); w.push(`${kind} = ANY($${args.length}::text[])`); }
  if (a.langs?.length) { args.push(a.langs); w.push(`a.lang = ANY($${args.length}::text[])`); }
  if (a.active_days) { args.push(a.active_days); w.push(`a.last_seen_at > now() - make_interval(days => $${args.length}::int)`); }
  if (a.sources?.length) { args.push(a.sources); w.push(`coalesce(a.source, 'organic') = ANY($${args.length}::text[])`); }
  if (a.plans?.length) { args.push(a.plans); w.push(`coalesce(r.plan, 'free') = ANY($${args.length}::text[])`); }
  return { sql: `FROM accounts.account a LEFT JOIN accounts.realtor_profile r ON r.account_id = a.id WHERE ${w.join(' AND ')}`, args };
}

// ---- experiments ---------------------------------------------------------------------------------

type Variant = { key: string; name: string; weight: number; params?: Record<string, unknown> };

/** Same account, same experiment: always the same variant. */
export function assign(key: string, accountId: string, variants: Variant[]): Variant {
  const total = variants.reduce((s, v) => s + v.weight, 0);
  const x = createHash('sha1').update(key + ':' + accountId).digest().readUInt32BE(0) / 2 ** 32 * total;
  let acc = 0;
  for (const v of variants) { acc += v.weight; if (x < acc) return v; }
  return variants[variants.length - 1];
}

export function variantsOf(v: unknown): Variant[] {
  if (!Array.isArray(v) || v.length < 2 || v.length > 5) throw new Fail('VALIDATION_ERROR', { field: 'variants', reason: '2..5' });
  const out = v.map((x: any) => {
    if (!x || typeof x !== 'object') throw new Fail('VALIDATION_ERROR', { field: 'variants' });
    return {
      key: reqStr(x, 'key', { max: 20, pattern: /^[a-z0-9_]+$/ }), name: reqStr(x, 'name', { max: 80 }),
      weight: int(x, 'weight', { min: 1, max: 100 })!,
      params: x.params && typeof x.params === 'object' && !Array.isArray(x.params) ? x.params : {},
    };
  });
  if (new Set(out.map(x => x.key)).size !== out.length) throw new Fail('VALIDATION_ERROR', { field: 'variants', reason: 'duplicate_key' });
  if (out.reduce((sum, x) => sum + x.weight, 0) !== 100) throw new Fail('VALIDATION_ERROR', { field: 'variants', reason: 'weights_sum_100' });
  if (JSON.stringify(out).length > 4000) throw new Fail('VALIDATION_ERROR', { field: 'variants', reason: 'too_long' });
  return out;
}

/** Two-sided p-value of a two-proportion z-test (variant against control). */
function pValue(c1: number, n1: number, c0: number, n0: number): number | null {
  if (n1 < 1 || n0 < 1) return null;
  const p = (c1 + c0) / (n1 + n0);
  const se = Math.sqrt(p * (1 - p) * (1 / n1 + 1 / n0));
  if (!se) return null;
  const z = Math.abs(c1 / n1 - c0 / n0) / se;
  // Abramowitz-Stegun approximation of erf
  const t = 1 / (1 + 0.3275911 * z / Math.SQRT2);
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z / 2);
  return Math.round((1 - erf) * 10000) / 10000;
}

// ---- broadcasts ----------------------------------------------------------------------------------

const BATCH = 25;

async function materialize(db: PoolClient, id: string, audience: Audience, ab: boolean) {
  const { sql, args } = audienceSql(audience);
  args.push(id);
  const n = (await db.query(`INSERT INTO accounts.campaign_delivery (campaign_id, account_id, variant)
    SELECT $${args.length}, a.id, ${ab ? `CASE WHEN row_number() OVER (ORDER BY a.id) % 2 = 0 THEN 'b' ELSE 'a' END` : `'a'`} ${sql}
    ON CONFLICT DO NOTHING`, args)).rowCount ?? 0;
  await db.query(`UPDATE accounts.campaign SET status = 'sending', started_at = now(), total = $2 WHERE id = $1`, [id, n]);
  return n;
}

export function startCampaignWorker(pool: Pool, botUrl: string, internalToken: string) {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const due = (await pool.query(`SELECT id, audience, text_b FROM accounts.campaign WHERE status = 'scheduled' AND scheduled_at <= now()`)).rows;
      for (const c of due) await tx(pool, db => materialize(db, c.id, c.audience, Boolean(c.text_b)));
      const sending = (await pool.query(`SELECT * FROM accounts.campaign WHERE status = 'sending' ORDER BY started_at LIMIT 3`)).rows;
      for (const c of sending) {
        const batch = (await pool.query(`SELECT d.account_id, d.variant, a.telegram_id FROM accounts.campaign_delivery d
          JOIN accounts.account a ON a.id = d.account_id WHERE d.campaign_id = $1 AND d.status = 'pending' LIMIT ${BATCH}`, [c.id])).rows;
        if (!batch.length) {
          await pool.query(`UPDATE accounts.campaign SET status = 'done', finished_at = now() WHERE id = $1 AND status = 'sending'`, [c.id]);
          continue;
        }
        for (const d of batch) {
          let status = 'sent', error: string | null = null;
          try {
            const res = await callService<{ status: string }>(botUrl, '/internal/v1/broadcast', {
              token: internalToken, timeoutMs: 10_000,
              body: { telegram_id: Number(d.telegram_id), text: d.variant === 'b' && c.text_b ? c.text_b : c.text, button_text: c.button_text, path: c.button_path, campaign: c.id },
            });
            if (res.status === 'blocked') status = 'blocked';
          } catch (err) {
            const f = err as Fail;
            if (f.code === 'SERVICE_UNAVAILABLE' && !botUrl) { status = 'failed'; error = 'bot_not_configured'; } else { status = 'failed'; error = String(f.details?.code ?? f.code ?? err).slice(0, 200); }
          }
          await pool.query(`UPDATE accounts.campaign_delivery SET status = $3, error = $4, sent_at = now() WHERE campaign_id = $1 AND account_id = $2`, [c.id, d.account_id, status, error]);
        }
      }
    } catch (err) {
      log('error', 'campaign worker', { error: String(err) });
    } finally { busy = false; }
  };
  const timer = setInterval(tick, 3000);
  return () => clearInterval(timer);
}

const CAMPAIGN_STATS = `count(*) FILTER (WHERE d.status = 'sent')::int AS sent, count(*) FILTER (WHERE d.status = 'blocked')::int AS blocked,
  count(*) FILTER (WHERE d.status = 'failed')::int AS failed, count(*) FILTER (WHERE d.status = 'pending')::int AS pending,
  count(d.opened_at)::int AS opened`;

// ---- routes --------------------------------------------------------------------------------------

export function registerGrowth(r: Router, pool: Pool, o: { botUrl: string; internalToken: string; appLink: string }) {
  // mini-app ---------------------------------------------------------------------------------------
  r.get('/v1/me/referral', async c => {
    const id = customer(c.who);
    const code = await refCode(pool, id);
    const t = (await pool.query(`SELECT count(*)::int AS invited, count(*) FILTER (WHERE last_seen_at > created_at + interval '1 day')::int AS active
      FROM accounts.account WHERE referred_by = $1`, [id])).rows[0];
    return ok({ code, start_param: 'ref_' + code.toLowerCase(), link: o.appLink ? `${o.appLink}?startapp=ref_${code.toLowerCase()}` : null, ...t });
  });

  r.post('/v1/me/promo', async c => {
    const id = customer(c.who);
    const b = await c.json();
    only(b, ['code']);
    const code = reqStr(b, 'code', { max: 32 }).trim().toUpperCase();
    return tx(pool, async db => {
      const p = (await db.query(`SELECT * FROM accounts.promo_code WHERE code = $1 FOR UPDATE`, [code])).rows[0];
      if (!p || !p.active || (p.valid_until && new Date(p.valid_until + 'T23:59:59Z') < new Date()) || (p.max_uses !== null && p.used >= p.max_uses)) throw new Fail('NOT_FOUND', { reason: 'promo_invalid' });
      if (p.only_new && (await db.query(`SELECT 1 FROM accounts.subscription WHERE account_id = $1 LIMIT 1`, [id])).rowCount) throw new Fail('FORBIDDEN', { reason: 'promo_only_new' });
      const ins = await db.query(`INSERT INTO accounts.promo_redemption (code, account_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [code, id]);
      if (!ins.rowCount) throw new Fail('ALREADY_EXISTS', { reason: 'promo_used' });
      await db.query(`UPDATE accounts.promo_code SET used = used + 1 WHERE code = $1`, [code]);
      const sub = await grantPlan(db, { accountId: id, plan: p.plan, days: p.days, source: 'promo', promo: code, staffId: null, staffName: null });
      return ok({ plan: p.plan, days: p.days, ends_at: sub.ends_at }, 201);
    });
  });

  r.get('/v1/me/experiments', async c => {
    const id = customer(c.who);
    const rows = (await pool.query(`SELECT key, variants FROM accounts.experiment WHERE status = 'running'`)).rows;
    return ok({ items: Object.fromEntries(rows.map(x => { const v = assign(x.key, id, x.variants); return [x.key, { variant: v.key, params: v.params ?? {} }]; })) });
  });

  r.post('/v1/me/events', async c => {
    const id = customer(c.who);
    const b = await c.json();
    only(b, ['type', 'experiment', 'campaign']);
    const type = oneOf(b, 'type', ['exposure', 'conversion', 'campaign_open'] as const)!;
    if (type === 'campaign_open') {
      const campaign = uuidParam(reqStr(b, 'campaign', { max: 36 }), 'campaign');
      await pool.query(`UPDATE accounts.campaign_delivery SET opened_at = coalesce(opened_at, now()) WHERE campaign_id = $1 AND account_id = $2`, [campaign, id]);
      return ok({ ok: true });
    }
    const key = reqStr(b, 'experiment', { max: 40 });
    const e = (await pool.query(`SELECT variants FROM accounts.experiment WHERE key = $1 AND status = 'running'`, [key])).rows[0];
    if (!e) return ok({ ok: false });
    const v = assign(key, id, e.variants);
    if (type === 'conversion') await pool.query(`INSERT INTO accounts.experiment_event (experiment, account_id, variant, event) VALUES ($1,$2,$3,'exposure') ON CONFLICT DO NOTHING`, [key, id, v.key]);
    await pool.query(`INSERT INTO accounts.experiment_event (experiment, account_id, variant, event) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [key, id, v.key, type]);
    return ok({ ok: true, variant: v.key });
  });

  // marketing --------------------------------------------------------------------------------------
  r.get('/v1/admin/marketing', async c => {
    staff(c.who, KA);
    const n = days(c.query);
    const links = (await pool.query(`SELECT l.*,
        (SELECT count(*)::int FROM accounts.account a WHERE a.source = l.code) AS signups,
        (SELECT count(*)::int FROM accounts.account a WHERE a.source = l.code AND a.created_at > now() - make_interval(days => $1)) AS signups_period,
        (SELECT count(*)::int FROM accounts.account a WHERE a.source = l.code AND a.last_seen_at > now() - interval '7 days') AS active_7d,
        (SELECT count(*)::int FROM accounts.account a WHERE a.source = l.code AND EXISTS (SELECT 1 FROM accounts.activity_day x WHERE x.account_id = a.id AND x.day >= a.created_at::date + 7)) AS returned,
        (SELECT count(*)::int FROM accounts.account a JOIN accounts.realtor_profile r ON r.account_id = a.id WHERE a.source = l.code) AS realtors,
        (SELECT count(*)::int FROM accounts.account a JOIN accounts.subscription s ON s.account_id = a.id AND s.source = 'manual' WHERE a.source = l.code) AS paying
      FROM accounts.track_link l ORDER BY l.created_at DESC`, [n])).rows;
    const bySource = (await pool.query(`SELECT coalesce(source, 'organic') AS source, count(*)::int AS signups,
        count(*) FILTER (WHERE created_at > now() - make_interval(days => $1))::int AS signups_period
      FROM accounts.account GROUP BY 1 ORDER BY 3 DESC, 2 DESC LIMIT 20`, [n])).rows;
    const top = bySource.slice(0, 4).map(x => x.source);
    const daily = (await pool.query(`SELECT to_char(d, 'YYYY-MM-DD') AS day, coalesce(a.source, 'organic') AS source, count(a.id)::int AS n
      FROM (SELECT generate_series(current_date - ($1::int - 1), current_date, interval '1 day')::date AS d) g
      LEFT JOIN accounts.account a ON a.created_at::date = g.d GROUP BY 1, 2 ORDER BY 1`, [n])).rows;
    const days_: Record<string, Record<string, number | string>> = {};
    for (const x of daily) {
      const row = days_[x.day] ??= { day: x.day, ...Object.fromEntries([...top, 'other'].map(k => [k, 0])) };
      if (!x.n) continue;
      const k = top.includes(x.source) ? x.source : 'other';
      row[k] = Number(row[k]) + x.n;
    }
    const referrals = (await pool.query(`SELECT count(*) FILTER (WHERE referred_by IS NOT NULL)::int AS referred,
        count(DISTINCT referred_by)::int AS referrers FROM accounts.account`)).rows[0];
    // the bot asks once «Where did you hear about Kalito?»: what people say, next to what the links show
    const heard = (await pool.query(`SELECT heard_from AS answer, count(*)::int AS total,
        count(*) FILTER (WHERE heard_at > now() - make_interval(days => $1))::int AS period
      FROM accounts.account WHERE heard_from IS NOT NULL GROUP BY 1 ORDER BY 3 DESC, 2 DESC`, [n])).rows;
    const asked = Number((await pool.query(`SELECT count(*) FROM accounts.account WHERE heard_asked_at > now() - make_interval(days => $1)`, [n])).rows[0].count);
    return ok({ days: n, links, by_source: bySource, series: top.concat('other'), daily: Object.values(days_), referrals, app_link: o.appLink || null, heard, heard_asked: asked });
  });

  const linkValues = (b: Record<string, unknown>, partial: boolean) => ({
    name: partial ? str(b, 'name', { max: 100, optional: true }) : reqStr(b, 'name', { max: 100 }),
    channel: oneOf(b, 'channel', ['telegram', 'instagram', 'facebook', 'youtube', 'offline', 'partner', 'ads', 'other'] as const, true),
    cost_usd: num(b, 'cost_usd', { min: 0, max: 10_000_000, optional: true }),
    note: str(b, 'note', { max: 500, optional: true }), active: bool(b, 'active', true),
  });
  r.post('/v1/admin/marketing/links', async c => {
    staff(c.who, K);
    const b = await c.json();
    only(b, ['code', 'name', 'channel', 'cost_usd', 'note']);
    const code = reqStr(b, 'code', { max: 40, pattern: /^[a-z0-9_]{2,40}$/ });
    if (code.startsWith('ref_')) throw new Fail('VALIDATION_ERROR', { field: 'code', reason: 'reserved' });
    const v = linkValues(b, false);
    return tx(pool, async db => {
      const ins = await db.query(`INSERT INTO accounts.track_link (code, name, channel, cost_usd, note, created_by) VALUES ($1,$2,coalesce($3,'other'),$4,$5,$6) ON CONFLICT DO NOTHING`,
        [code, v.name, v.channel ?? null, v.cost_usd ?? null, v.note ?? null, c.who.staffId]);
      if (!ins.rowCount) throw new Fail('ALREADY_EXISTS');
      await audit(db, S, c, 'link.create', 'track_link', code, v);
      return ok({ code }, 201);
    });
  });
  r.patch('/v1/admin/marketing/links/:code', async c => {
    staff(c.who, K);
    const code = c.params.code;
    const b = await c.json();
    only(b, ['name', 'channel', 'cost_usd', 'note', 'active']);
    const v = linkValues(b, true);
    return tx(pool, async db => {
      const u = await db.query(`UPDATE accounts.track_link SET name = coalesce($2, name), channel = coalesce($3, channel),
        cost_usd = CASE WHEN $6 THEN $4 ELSE cost_usd END, note = coalesce($5, note), active = coalesce($7, active) WHERE code = $1`,
        [code, v.name ?? null, v.channel ?? null, v.cost_usd ?? null, v.note ?? null, 'cost_usd' in b, v.active ?? null]);
      if (!u.rowCount) throw new Fail('NOT_FOUND');
      await audit(db, S, c, 'link.update', 'track_link', code, b);
      return ok({ code });
    });
  });

  // campaigns --------------------------------------------------------------------------------------
  r.post('/v1/admin/campaigns/estimate', async c => {
    staff(c.who, K);
    const b = await c.json();
    const { sql, args } = audienceSql(audienceOf(b.audience));
    const t = (await pool.query(`SELECT count(*)::int AS n, count(*) FILTER (WHERE a.lang = 'uz')::int AS uz, count(*) FILTER (WHERE a.lang = 'ru')::int AS ru,
      count(*) FILTER (WHERE a.lang = 'en')::int AS en ${sql}`, args)).rows[0];
    return ok(t);
  });

  r.get('/v1/admin/campaigns', async c => {
    staff(c.who, KA);
    const status = qOne(c.query, 'status', ['draft', 'scheduled', 'sending', 'done', 'cancelled'] as const);
    const rows = (await pool.query(`SELECT c.id, c.title, c.status, c.scheduled_at, c.started_at, c.finished_at, c.total, c.created_by_name, c.created_at,
        c.text_b IS NOT NULL AS ab, c.audience, ${CAMPAIGN_STATS}
      FROM accounts.campaign c LEFT JOIN accounts.campaign_delivery d ON d.campaign_id = c.id
      WHERE ($1::text IS NULL OR c.status = $1) GROUP BY c.id ORDER BY c.created_at DESC LIMIT 200`, [status ?? null])).rows;
    const t = (await pool.query(`SELECT count(*) FILTER (WHERE status = 'sent')::int AS sent, count(opened_at)::int AS opened,
        count(*) FILTER (WHERE status = 'blocked')::int AS blocked FROM accounts.campaign_delivery WHERE sent_at > now() - interval '30 days'`)).rows[0];
    return ok({ items: rows, totals_30d: t });
  });

  r.get('/v1/admin/campaigns/:id', async c => {
    staff(c.who, KA);
    const id = uuidParam(c.params.id);
    const camp = (await pool.query(`SELECT * FROM accounts.campaign WHERE id = $1`, [id])).rows[0];
    if (!camp) throw new Fail('NOT_FOUND');
    const variants = (await pool.query(`SELECT d.variant, count(*)::int AS total, ${CAMPAIGN_STATS} FROM accounts.campaign_delivery d WHERE d.campaign_id = $1 GROUP BY 1 ORDER BY 1`, [id])).rows;
    const errors = (await pool.query(`SELECT error, count(*)::int AS n FROM accounts.campaign_delivery WHERE campaign_id = $1 AND error IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT 10`, [id])).rows;
    return ok({ ...camp, variants, errors });
  });

  const campaignValues = (b: Record<string, unknown>, partial: boolean) => ({
    title: partial ? str(b, 'title', { max: 120, optional: true }) : reqStr(b, 'title', { max: 120 }),
    text: partial ? str(b, 'text', { max: 3500, optional: true }) : reqStr(b, 'text', { max: 3500 }),
    text_b: str(b, 'text_b', { max: 3500, optional: true }),
    button_text: str(b, 'button_text', { max: 40, optional: true }),
    button_path: str(b, 'button_path', { max: 120, optional: true, pattern: /^[a-z0-9/_-]*$/ }),
    audience: b.audience === undefined ? undefined : audienceOf(b.audience),
  });
  const CAMPAIGN_FIELDS = ['title', 'text', 'text_b', 'button_text', 'button_path', 'audience'];

  r.post('/v1/admin/campaigns', async c => {
    staff(c.who, K);
    const b = await c.json();
    only(b, CAMPAIGN_FIELDS);
    const v = campaignValues(b, false);
    const id = uuidv7();
    return tx(pool, async db => {
      await db.query(`INSERT INTO accounts.campaign (id, title, text, text_b, button_text, button_path, audience, created_by, created_by_name) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [id, v.title, v.text, v.text_b || null, v.button_text || null, v.button_path ?? null, v.audience ?? {}, c.who.staffId, c.who.staffName]);
      await audit(db, S, c, 'campaign.create', 'campaign', id, { title: v.title });
      return ok({ id }, 201);
    });
  });

  r.patch('/v1/admin/campaigns/:id', async c => {
    staff(c.who, K);
    const id = uuidParam(c.params.id);
    const b = await c.json();
    only(b, CAMPAIGN_FIELDS);
    const v = campaignValues(b, true);
    return tx(pool, async db => {
      const cur = (await db.query(`SELECT status FROM accounts.campaign WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (!cur) throw new Fail('NOT_FOUND');
      if (cur.status !== 'draft' && cur.status !== 'scheduled') throw new Fail('CONFLICT', { status: cur.status });
      await db.query(`UPDATE accounts.campaign SET title = coalesce($2, title), text = coalesce($3, text),
          text_b = CASE WHEN $8 THEN nullif($4, '') ELSE text_b END, button_text = CASE WHEN $9 THEN nullif($5, '') ELSE button_text END,
          button_path = CASE WHEN $10 THEN $6 ELSE button_path END, audience = coalesce($7, audience) WHERE id = $1`,
        [id, v.title ?? null, v.text ?? null, v.text_b ?? '', v.button_text ?? '', v.button_path ?? null, v.audience ?? null, 'text_b' in b, 'button_text' in b, 'button_path' in b]);
      await audit(db, S, c, 'campaign.update', 'campaign', id, { fields: Object.keys(b) });
      return ok({ id });
    });
  });

  r.post('/v1/admin/campaigns/:id/launch', async c => {
    staff(c.who, K);
    const id = uuidParam(c.params.id);
    const b = await c.json();
    only(b, ['at']);
    const at = str(b, 'at', { max: 40, optional: true });
    const when = at ? new Date(at) : null;
    if (when && Number.isNaN(when.getTime())) throw new Fail('VALIDATION_ERROR', { field: 'at' });
    // a time already gone is a typo, not "send now": sending to everyone cannot be undone
    if (when && when.getTime() < Date.now() - 60_000) throw new Fail('VALIDATION_ERROR', { field: 'at', reason: 'past' });
    return tx(pool, async db => {
      const camp = (await db.query(`SELECT status, audience, text_b FROM accounts.campaign WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (!camp) throw new Fail('NOT_FOUND');
      if (camp.status !== 'draft' && camp.status !== 'scheduled') throw new Fail('CONFLICT', { status: camp.status });
      if (when && when.getTime() > Date.now() + 30_000) {
        await db.query(`UPDATE accounts.campaign SET status = 'scheduled', scheduled_at = $2 WHERE id = $1`, [id, when]);
        await audit(db, S, c, 'campaign.schedule', 'campaign', id, { at: when.toISOString() });
        return ok({ id, status: 'scheduled', scheduled_at: when });
      }
      const n = await materialize(db, id, camp.audience, Boolean(camp.text_b));
      await audit(db, S, c, 'campaign.launch', 'campaign', id, { total: n });
      return ok({ id, status: 'sending', total: n });
    });
  });

  r.post('/v1/admin/campaigns/:id/cancel', async c => {
    staff(c.who, K);
    const id = uuidParam(c.params.id);
    return tx(pool, async db => {
      const u = await db.query(`UPDATE accounts.campaign SET status = 'cancelled', finished_at = now() WHERE id = $1 AND status IN ('draft', 'scheduled', 'sending') RETURNING id`, [id]);
      if (!u.rowCount) throw new Fail('CONFLICT');
      await db.query(`DELETE FROM accounts.campaign_delivery WHERE campaign_id = $1 AND status = 'pending'`, [id]);
      await audit(db, S, c, 'campaign.cancel', 'campaign', id);
      return ok({ id, status: 'cancelled' });
    });
  });

  // Test send: to one account found by Telegram username or id (for example the marketer's own).
  r.post('/v1/admin/campaigns/:id/test', async c => {
    staff(c.who, K);
    const id = uuidParam(c.params.id);
    const b = await c.json();
    only(b, ['to', 'variant']);
    const to = reqStr(b, 'to', { max: 64 }).replace(/^@/, '');
    const camp = (await pool.query(`SELECT * FROM accounts.campaign WHERE id = $1`, [id])).rows[0];
    if (!camp) throw new Fail('NOT_FOUND');
    const acc = (await pool.query(`SELECT telegram_id FROM accounts.account WHERE lower(username) = lower($1) OR telegram_id::text = $1 LIMIT 1`, [to])).rows[0];
    if (!acc) throw new Fail('NOT_FOUND', { reason: 'account' });
    const text = b.variant === 'b' && camp.text_b ? camp.text_b : camp.text;
    const res = await callService<{ status: string; mode?: string }>(o.botUrl, '/internal/v1/broadcast', {
      token: o.internalToken, body: { telegram_id: Number(acc.telegram_id), text: '[ТЕСТ] ' + text, button_text: camp.button_text, path: camp.button_path },
    });
    return ok(res);
  });

  // promo codes and referrals ----------------------------------------------------------------------
  r.get('/v1/admin/promo', async c => {
    staff(c.who, KA.concat('FINANCE'));
    const codes = (await pool.query(`SELECT p.*, pl.name AS plan_name FROM accounts.promo_code p LEFT JOIN accounts.plan pl ON pl.code = p.plan ORDER BY p.created_at DESC`)).rows;
    const recent = (await pool.query(`SELECT x.code, x.created_at, a.id AS account_id, a.first_name, a.last_name, a.username
      FROM accounts.promo_redemption x JOIN accounts.account a ON a.id = x.account_id ORDER BY x.created_at DESC LIMIT 50`)).rows;
    const referrers = (await pool.query(`SELECT b.id, b.first_name, b.last_name, b.username, b.ref_code, count(a.id)::int AS invited,
        count(a.id) FILTER (WHERE a.last_seen_at > a.created_at + interval '1 day')::int AS active,
        count(r.account_id)::int AS realtors
      FROM accounts.account a JOIN accounts.account b ON b.id = a.referred_by LEFT JOIN accounts.realtor_profile r ON r.account_id = a.id
      GROUP BY b.id ORDER BY invited DESC LIMIT 50`)).rows;
    const daily = (await pool.query(`SELECT to_char(d, 'YYYY-MM-DD') AS day,
        (SELECT count(*)::int FROM accounts.promo_redemption WHERE created_at::date = d) AS redemptions,
        (SELECT count(*)::int FROM accounts.account WHERE referred_by IS NOT NULL AND created_at::date = d) AS referrals
      FROM (SELECT generate_series(current_date - 29, current_date, interval '1 day')::date AS d) g ORDER BY d`)).rows;
    return ok({ codes, recent, referrers, daily });
  });

  const promoValues = (b: Record<string, unknown>, partial: boolean) => ({
    plan: partial ? str(b, 'plan', { max: 30, optional: true }) : reqStr(b, 'plan', { max: 30 }),
    days: int(b, 'days', { min: 1, max: 366, optional: partial }),
    max_uses: int(b, 'max_uses', { min: 1, max: 1_000_000, optional: true }),
    valid_until: str(b, 'valid_until', { max: 10, optional: true, pattern: /^\d{4}-\d{2}-\d{2}$/ }),
    only_new: bool(b, 'only_new', true), note: str(b, 'note', { max: 300, optional: true }), active: bool(b, 'active', true),
  });
  r.post('/v1/admin/promo', async c => {
    staff(c.who, K);
    const b = await c.json();
    only(b, ['code', 'plan', 'days', 'max_uses', 'valid_until', 'only_new', 'note']);
    const code = reqStr(b, 'code', { max: 32 }).trim().toUpperCase();
    if (!/^[A-Z0-9_-]{3,32}$/.test(code)) throw new Fail('VALIDATION_ERROR', { field: 'code' });
    const v = promoValues(b, false);
    return tx(pool, async db => {
      if (!(await db.query(`SELECT 1 FROM accounts.plan WHERE code = $1`, [v.plan])).rowCount) throw new Fail('VALIDATION_ERROR', { field: 'plan' });
      const ins = await db.query(`INSERT INTO accounts.promo_code (code, plan, days, max_uses, valid_until, only_new, note, created_by) VALUES ($1,$2,$3,$4,$5,coalesce($6,false),$7,$8) ON CONFLICT DO NOTHING`,
        [code, v.plan, v.days, v.max_uses ?? null, v.valid_until ?? null, v.only_new ?? null, v.note ?? null, c.who.staffId]);
      if (!ins.rowCount) throw new Fail('ALREADY_EXISTS');
      await audit(db, S, c, 'promo.create', 'promo_code', code, v);
      return ok({ code }, 201);
    });
  });
  r.patch('/v1/admin/promo/:code', async c => {
    staff(c.who, K);
    const code = c.params.code.toUpperCase();
    const b = await c.json();
    only(b, ['max_uses', 'valid_until', 'note', 'active']);
    const v = promoValues(b, true);
    return tx(pool, async db => {
      const u = await db.query(`UPDATE accounts.promo_code SET max_uses = CASE WHEN $5 THEN $2 ELSE max_uses END,
          valid_until = CASE WHEN $6 THEN $3::date ELSE valid_until END, note = coalesce($4, note), active = coalesce($7, active) WHERE code = $1`,
        [code, v.max_uses ?? null, v.valid_until ?? null, v.note ?? null, 'max_uses' in b, 'valid_until' in b, v.active ?? null]);
      if (!u.rowCount) throw new Fail('NOT_FOUND');
      await audit(db, S, c, 'promo.update', 'promo_code', code, b);
      return ok({ code });
    });
  });

  // experiments ------------------------------------------------------------------------------------
  r.get('/v1/admin/experiments', async c => {
    staff(c.who, KA);
    const exps = (await pool.query(`SELECT * FROM accounts.experiment ORDER BY created_at DESC`)).rows;
    const ev = (await pool.query(`SELECT experiment, variant, count(*) FILTER (WHERE event = 'exposure')::int AS exposures,
        count(*) FILTER (WHERE event = 'conversion')::int AS conversions FROM accounts.experiment_event GROUP BY 1, 2`)).rows;
    const items = exps.map(e => {
      const vs = (e.variants as Variant[]).map(v => {
        const s = ev.find(x => x.experiment === e.key && x.variant === v.key) ?? { exposures: 0, conversions: 0 };
        return { ...v, exposures: s.exposures, conversions: s.conversions, rate: s.exposures ? Math.round(s.conversions / s.exposures * 1000) / 10 : null };
      });
      const ctl = vs[0];
      return { ...e, variants: vs.map((v, i) => ({ ...v, p_value: i === 0 ? null : pValue(v.conversions, v.exposures, ctl.conversions, ctl.exposures) })) };
    });
    return ok({ items });
  });

  r.post('/v1/admin/experiments', async c => {
    staff(c.who, KA);
    const b = await c.json();
    only(b, ['key', 'name', 'hypothesis', 'variants', 'metric']);
    const key = reqStr(b, 'key', { max: 40, pattern: /^[a-z0-9_]{2,40}$/ });
    const name = reqStr(b, 'name', { max: 120 });
    const hypothesis = str(b, 'hypothesis', { max: 1000, optional: true });
    const metric = str(b, 'metric', { max: 80, optional: true });
    const variants = variantsOf(b.variants);
    return tx(pool, async db => {
      const ins = await db.query(`INSERT INTO accounts.experiment (key, name, hypothesis, variants, metric, created_by) VALUES ($1,$2,$3,$4,coalesce($5,'conversion'),$6) ON CONFLICT DO NOTHING`,
        [key, name, hypothesis ?? null, JSON.stringify(variants), metric ?? null, c.who.staffId]);
      if (!ins.rowCount) throw new Fail('ALREADY_EXISTS');
      await audit(db, S, c, 'experiment.create', 'experiment', key, { name });
      return ok({ key }, 201);
    });
  });

  r.patch('/v1/admin/experiments/:key', async c => {
    staff(c.who, KA);
    const key = c.params.key;
    const b = await c.json();
    only(b, ['name', 'hypothesis', 'variants', 'metric']);
    return tx(pool, async db => {
      const cur = (await db.query(`SELECT status FROM accounts.experiment WHERE key = $1 FOR UPDATE`, [key])).rows[0];
      if (!cur) throw new Fail('NOT_FOUND');
      if (b.variants !== undefined && cur.status !== 'draft') throw new Fail('CONFLICT', { reason: 'variants_locked' });
      const variants = b.variants === undefined ? null : JSON.stringify(variantsOf(b.variants));
      await db.query(`UPDATE accounts.experiment SET name = coalesce($2, name), hypothesis = coalesce($3, hypothesis), variants = coalesce($4::jsonb, variants), metric = coalesce($5, metric) WHERE key = $1`,
        [key, str(b, 'name', { max: 120, optional: true }) ?? null, str(b, 'hypothesis', { max: 1000, optional: true }) ?? null, variants, str(b, 'metric', { max: 80, optional: true }) ?? null]);
      await audit(db, S, c, 'experiment.update', 'experiment', key, { fields: Object.keys(b) });
      return ok({ key });
    });
  });

  r.post('/v1/admin/experiments/:key/:action', async c => {
    staff(c.who, KA);
    const key = c.params.key;
    const action = c.params.action;
    if (action !== 'start' && action !== 'stop') throw new Fail('NOT_FOUND');
    const b = await c.json();
    only(b, ['winner']);
    const winner = str(b, 'winner', { max: 20, optional: true });
    return tx(pool, async db => {
      const u = action === 'start'
        ? await db.query(`UPDATE accounts.experiment SET status = 'running', started_at = coalesce(started_at, now()), stopped_at = NULL WHERE key = $1 AND status <> 'running' RETURNING key`, [key])
        : await db.query(`UPDATE accounts.experiment SET status = 'stopped', stopped_at = now(), winner = $2 WHERE key = $1 AND status = 'running' RETURNING key`, [key, winner ?? null]);
      if (!u.rowCount) throw new Fail('CONFLICT');
      await audit(db, S, c, 'experiment.' + action, 'experiment', key, { winner });
      return ok({ key, status: action === 'start' ? 'running' : 'stopped' });
    });
  });
}
