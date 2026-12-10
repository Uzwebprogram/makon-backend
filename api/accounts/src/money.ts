import type { Pool, PoolClient } from 'pg';
import { Fail } from '../../lib/errors.ts';
import { audit, csv, customer, days, ok, page, paging, staff, tx, type Router } from '../../lib/http.ts';
import { uuidv7 } from '../../lib/ids.ts';
import { log } from '../../lib/log.ts';
import { bool, int, oneOf, only, qOne, qStr, reqStr, str, strList, uuidParam } from '../../lib/valid.ts';

/**
 * Деньги: tariffs, subscriptions and payments. There is no online payment provider yet: staff record a
 * payment received in cash or by transfer and grant the tariff for its period. A tariff's offers_per_day is
 * what Radar enforces for realtors; when a subscription ends the account falls back to the free tariff.
 */
const S = 'accounts';
const F = ['FINANCE'];
const METHODS = ['cash', 'transfer', 'card', 'click', 'payme', 'other'] as const;
const METHOD_RU: Record<string, string> = { cash: 'Наличные', transfer: 'Перевод', card: 'Карта', click: 'Click', payme: 'Payme', other: 'Другое' };

/** Recomputes the tariff a realtor profile shows from its active subscriptions. */
export async function applyPlan(db: Pool | PoolClient, accountId: string) {
  await db.query(`UPDATE accounts.realtor_profile SET plan = coalesce((SELECT s.plan FROM accounts.subscription s
      WHERE s.account_id = $1 AND s.status = 'active' AND s.starts_at <= now() AND s.ends_at > now() ORDER BY s.ends_at DESC LIMIT 1), 'free')
    WHERE account_id = $1`, [accountId]);
}

/** Grants a tariff for some days; extends from the end of a running subscription to the same tariff. */
export async function grantPlan(db: PoolClient, g: { accountId: string; plan: string; days: number; source: 'manual' | 'promo' | 'trial'; promo?: string; note?: string; staffId: string | null; staffName: string | null }) {
  const plan = (await db.query(`SELECT code FROM accounts.plan WHERE code = $1`, [g.plan])).rows[0];
  if (!plan) throw new Fail('VALIDATION_ERROR', { field: 'plan' });
  // a running subscription to the same tariff is extended from its end; otherwise it starts now (database clock)
  const id = uuidv7();
  const row = (await db.query(`INSERT INTO accounts.subscription (id, account_id, plan, starts_at, ends_at, source, promo_code, note, created_by, created_by_name)
    SELECT $1, $2, $3, st, st + make_interval(days => $4::int), $5, $6, $7, $8, $9
    FROM (SELECT coalesce((SELECT max(ends_at) FROM accounts.subscription WHERE account_id = $2 AND plan = $3 AND status = 'active' AND ends_at > now()), now()) AS st) x
    RETURNING starts_at, ends_at`,
    [id, g.accountId, g.plan, g.days, g.source, g.promo ?? null, g.note ?? null, g.staffId, g.staffName])).rows[0];
  await applyPlan(db, g.accountId);
  return { id, starts_at: row.starts_at as Date, ends_at: row.ends_at as Date };
}

export function startExpiryWorker(pool: Pool) {
  const tick = async () => {
    try {
      const rows = (await pool.query(`UPDATE accounts.subscription SET status = 'expired' WHERE status = 'active' AND ends_at <= now() RETURNING account_id`)).rows;
      for (const a of new Set(rows.map(x => x.account_id as string))) await applyPlan(pool, a);
      if (rows.length) log('info', 'subscriptions expired', { count: rows.length });
    } catch (err) { log('error', 'expiry worker', { error: String(err) }); }
  };
  void tick();
  const timer = setInterval(tick, 60_000);
  return () => clearInterval(timer);
}

const SUB_COLS = `s.*, p.name AS plan_name, p.price_uzs, p.period_days, a.first_name, a.last_name, a.username, r.agency,
  (SELECT coalesce(sum(x.amount_uzs), 0)::bigint FROM accounts.payment x WHERE x.subscription_id = s.id AND x.status = 'paid') AS paid_uzs`;
const SUB_FROM = `FROM accounts.subscription s JOIN accounts.plan p ON p.code = s.plan JOIN accounts.account a ON a.id = s.account_id
  LEFT JOIN accounts.realtor_profile r ON r.account_id = s.account_id`;
const num = (x: Record<string, any>) => ({ ...x, price_uzs: x.price_uzs === undefined ? undefined : Number(x.price_uzs), paid_uzs: x.paid_uzs === undefined ? undefined : Number(x.paid_uzs), amount_uzs: x.amount_uzs === undefined ? undefined : Number(x.amount_uzs) });

export function registerMoney(r: Router, pool: Pool) {
  // public: tariffs a realtor can see in the mini-app, with their current subscription
  r.get('/v1/plans', async c => {
    const id = customer(c.who);
    const plans = (await pool.query(`SELECT code, name, audience, price_uzs, period_days, offers_per_day, features FROM accounts.plan WHERE active ORDER BY sort, price_uzs`)).rows.map(num);
    const sub = (await pool.query(`SELECT plan, ends_at, source FROM accounts.subscription WHERE account_id = $1 AND status = 'active' AND ends_at > now() ORDER BY ends_at DESC LIMIT 1`, [id])).rows[0] ?? null;
    return ok({ items: plans, current: sub });
  });

  // overview ---------------------------------------------------------------------------------------
  r.get('/v1/admin/money', async c => {
    staff(c.who, F);
    const n = days(c.query);
    const k = (await pool.query(`SELECT
        (SELECT coalesce(sum(p.price_uzs * 30.0 / p.period_days), 0)::bigint FROM accounts.subscription s JOIN accounts.plan p ON p.code = s.plan
          WHERE s.status = 'active' AND s.source = 'manual' AND s.starts_at <= now() AND s.ends_at > now()) AS mrr_uzs,
        (SELECT count(DISTINCT account_id)::int FROM accounts.subscription WHERE status = 'active' AND starts_at <= now() AND ends_at > now() AND plan <> 'free') AS active_subs,
        (SELECT count(DISTINCT account_id)::int FROM accounts.subscription WHERE status = 'active' AND source = 'manual' AND starts_at <= now() AND ends_at > now()) AS paying,
        (SELECT coalesce(sum(amount_uzs), 0)::bigint FROM accounts.payment WHERE status = 'paid' AND paid_at > current_date - $1::int) AS revenue_period,
        (SELECT coalesce(sum(amount_uzs), 0)::bigint FROM accounts.payment WHERE status = 'refunded' AND paid_at > current_date - $1::int) AS refunds_period,
        (SELECT count(*)::int FROM accounts.subscription WHERE status = 'active' AND ends_at BETWEEN now() AND now() + interval '7 days') AS expiring_7d,
        (SELECT count(*)::int FROM accounts.subscription WHERE status = 'expired' AND ends_at > now() - make_interval(days => $1)
           AND NOT EXISTS (SELECT 1 FROM accounts.subscription s2 WHERE s2.account_id = accounts.subscription.account_id AND s2.status = 'active' AND s2.ends_at > now())) AS churned_period,
        (SELECT count(*)::int FROM accounts.realtor_profile WHERE verification = 'verified') AS realtors`, [n])).rows[0];
    const daily = (await pool.query(`SELECT to_char(d, 'YYYY-MM-DD') AS day,
        (SELECT coalesce(sum(amount_uzs), 0)::bigint FROM accounts.payment WHERE status = 'paid' AND paid_at = d) AS revenue,
        (SELECT count(*)::int FROM accounts.subscription WHERE created_at::date = d) AS new_subs
      FROM (SELECT generate_series(current_date - ($1::int - 1), current_date, interval '1 day')::date AS d) g ORDER BY d`, [n])).rows.map(x => ({ ...x, revenue: Number(x.revenue) }));
    const monthly = (await pool.query(`SELECT to_char(m, 'YYYY-MM') AS month,
        (SELECT coalesce(sum(amount_uzs), 0)::bigint FROM accounts.payment WHERE status = 'paid' AND date_trunc('month', paid_at) = m) AS revenue
      FROM generate_series(date_trunc('month', current_date) - interval '11 months', date_trunc('month', current_date), interval '1 month') AS m ORDER BY m`)).rows.map(x => ({ ...x, revenue: Number(x.revenue) }));
    const byPlan = (await pool.query(`SELECT p.code, p.name, count(DISTINCT s.account_id)::int AS accounts FROM accounts.plan p
      LEFT JOIN accounts.subscription s ON s.plan = p.code AND s.status = 'active' AND s.starts_at <= now() AND s.ends_at > now() GROUP BY p.code ORDER BY p.sort`)).rows;
    const byMethod = (await pool.query(`SELECT method, coalesce(sum(amount_uzs), 0)::bigint AS amount, count(*)::int AS payments FROM accounts.payment
      WHERE status = 'paid' AND paid_at > current_date - $1::int GROUP BY 1 ORDER BY 2 DESC`, [n])).rows.map(x => ({ ...x, amount: Number(x.amount) }));
    const expiring = (await pool.query(`SELECT ${SUB_COLS} ${SUB_FROM} WHERE s.status = 'active' AND s.ends_at BETWEEN now() AND now() + interval '14 days' ORDER BY s.ends_at LIMIT 30`)).rows.map(num);
    const arpu = k.paying ? Math.round(Number(k.mrr_uzs) / k.paying) : 0;
    return ok({ days: n, ...k, mrr_uzs: Number(k.mrr_uzs), revenue_period: Number(k.revenue_period), refunds_period: Number(k.refunds_period), arpu_uzs: arpu, daily, monthly, by_plan: byPlan, by_method: byMethod, expiring });
  });

  // tariffs ----------------------------------------------------------------------------------------
  r.get('/v1/admin/plans', async c => {
    staff(c.who, F.concat('MARKETER', 'SUPPORT'));
    const rows = (await pool.query(`SELECT p.*,
        (SELECT count(DISTINCT account_id)::int FROM accounts.subscription s WHERE s.plan = p.code AND s.status = 'active' AND s.ends_at > now()) AS active_subs,
        (SELECT count(*)::int FROM accounts.realtor_profile r WHERE r.plan = p.code) AS realtors
      FROM accounts.plan p ORDER BY p.sort, p.price_uzs`)).rows.map(num);
    return ok({ items: rows });
  });
  const planValues = (b: Record<string, unknown>, partial: boolean) => ({
    name: partial ? str(b, 'name', { max: 60, optional: true }) : reqStr(b, 'name', { max: 60 }),
    audience: oneOf(b, 'audience', ['realtor', 'owner', 'client'] as const, true),
    price_uzs: int(b, 'price_uzs', { min: 0, max: 1_000_000_000, optional: true }),
    period_days: int(b, 'period_days', { min: 1, max: 366, optional: true }),
    offers_per_day: int(b, 'offers_per_day', { min: 0, max: 1000, optional: true }),
    features: strList(b, 'features', { maxItems: 12, max: 120, optional: true }),
    sort: int(b, 'sort', { min: 0, max: 1000, optional: true }), active: bool(b, 'active', true),
  });
  r.post('/v1/admin/plans', async c => {
    staff(c.who, F);
    const b = await c.json();
    only(b, ['code', 'name', 'audience', 'price_uzs', 'period_days', 'offers_per_day', 'features', 'sort']);
    const code = reqStr(b, 'code', { max: 30, pattern: /^[a-z0-9_]{2,30}$/ });
    const v = planValues(b, false);
    return tx(pool, async db => {
      const ins = await db.query(`INSERT INTO accounts.plan (code, name, audience, price_uzs, period_days, offers_per_day, features, sort)
        VALUES ($1,$2,coalesce($3,'realtor'),coalesce($4,0),coalesce($5,30),$6,coalesce($7,'{}'::text[]),coalesce($8,0)) ON CONFLICT DO NOTHING`,
        [code, v.name, v.audience ?? null, v.price_uzs ?? null, v.period_days ?? null, v.offers_per_day ?? null, v.features ?? null, v.sort ?? null]);
      if (!ins.rowCount) throw new Fail('ALREADY_EXISTS');
      await audit(db, S, c, 'plan.create', 'plan', code, v);
      return ok({ code }, 201);
    });
  });
  r.patch('/v1/admin/plans/:code', async c => {
    staff(c.who, F);
    const code = c.params.code;
    const b = await c.json();
    only(b, ['name', 'audience', 'price_uzs', 'period_days', 'offers_per_day', 'features', 'sort', 'active']);
    const v = planValues(b, true);
    if (code === 'free' && v.active === false) throw new Fail('VALIDATION_ERROR', { field: 'active', reason: 'free_plan_required' });
    return tx(pool, async db => {
      const u = await db.query(`UPDATE accounts.plan SET name = coalesce($2, name), audience = coalesce($3, audience), price_uzs = coalesce($4, price_uzs),
          period_days = coalesce($5, period_days), offers_per_day = CASE WHEN $10 THEN $6 ELSE offers_per_day END, features = coalesce($7, features),
          sort = coalesce($8, sort), active = coalesce($9, active) WHERE code = $1`,
        [code, v.name ?? null, v.audience ?? null, v.price_uzs ?? null, v.period_days ?? null, v.offers_per_day ?? null, v.features ?? null, v.sort ?? null, v.active ?? null, 'offers_per_day' in b]);
      if (!u.rowCount) throw new Fail('NOT_FOUND');
      await audit(db, S, c, 'plan.update', 'plan', code, b);
      return ok({ code });
    });
  });

  // subscriptions ----------------------------------------------------------------------------------
  r.get('/v1/admin/subscriptions', async c => {
    staff(c.who, F.concat('SUPPORT'));
    const { limit, offset } = paging(c.query, 50);
    const status = qOne(c.query, 'status', ['active', 'expired', 'cancelled'] as const);
    const q = qStr(c.query, 'q', 80);
    const account = c.query.get('account_id');
    const rows = (await pool.query(`SELECT count(*) OVER()::int AS _total, ${SUB_COLS} ${SUB_FROM}
      WHERE ($1::text IS NULL OR s.status = $1) AND ($2::text IS NULL OR lower(a.first_name || ' ' || a.last_name || ' ' || coalesce(a.username, '') || ' ' || coalesce(r.agency, '')) LIKE '%' || lower($2) || '%')
        AND ($3::uuid IS NULL OR s.account_id = $3)
      ORDER BY s.created_at DESC LIMIT $4 OFFSET $5`, [status ?? null, q ?? null, account ? uuidParam(account, 'account_id') : null, limit + 1, offset])).rows.map(num);
    return ok(page(rows, limit, offset));
  });

  r.post('/v1/admin/subscriptions', async c => {
    staff(c.who, F);
    const b = await c.json();
    only(b, ['account_id', 'plan', 'days', 'note', 'source', 'payment']);
    const accountId = uuidParam(reqStr(b, 'account_id', { max: 36 }), 'account_id');
    const plan = reqStr(b, 'plan', { max: 30 });
    const note = str(b, 'note', { max: 500, optional: true });
    const source = oneOf(b, 'source', ['manual', 'trial'] as const, true) ?? 'manual';
    const pay = b.payment && typeof b.payment === 'object' ? b.payment as Record<string, unknown> : null;
    return tx(pool, async db => {
      if (!(await db.query(`SELECT 1 FROM accounts.account WHERE id = $1`, [accountId])).rowCount) throw new Fail('NOT_FOUND', { reason: 'account' });
      const p = (await db.query(`SELECT period_days FROM accounts.plan WHERE code = $1`, [plan])).rows[0];
      if (!p) throw new Fail('VALIDATION_ERROR', { field: 'plan' });
      const d = int(b, 'days', { min: 1, max: 366, optional: true }) ?? p.period_days;
      const sub = await grantPlan(db, { accountId, plan, days: d, source, note, staffId: c.who.staffId, staffName: c.who.staffName });
      let paymentId: string | null = null;
      if (pay) {
        only(pay, ['amount_uzs', 'method', 'reference', 'paid_at']);
        paymentId = uuidv7();
        await db.query(`INSERT INTO accounts.payment (id, account_id, subscription_id, amount_uzs, method, reference, paid_at, created_by, created_by_name) VALUES ($1,$2,$3,$4,$5,$6,coalesce($7::date, current_date),$8,$9)`,
          [paymentId, accountId, sub.id, int(pay, 'amount_uzs', { min: 1, max: 10_000_000_000 }), oneOf(pay, 'method', METHODS), str(pay, 'reference', { max: 120, optional: true }) ?? null,
            str(pay, 'paid_at', { max: 10, optional: true, pattern: /^\d{4}-\d{2}-\d{2}$/ }) ?? null, c.who.staffId, c.who.staffName]);
      }
      await audit(db, S, c, 'subscription.create', 'subscription', sub.id, { account_id: accountId, plan, days: d, source, payment_id: paymentId });
      return ok({ ...sub, payment_id: paymentId }, 201);
    });
  });

  r.post('/v1/admin/subscriptions/:id/cancel', async c => {
    staff(c.who, F);
    const id = uuidParam(c.params.id);
    const b = await c.json();
    only(b, ['note']);
    return tx(pool, async db => {
      const u = (await db.query(`UPDATE accounts.subscription SET status = 'cancelled', note = coalesce($2, note), ends_at = least(ends_at, now()) WHERE id = $1 AND status = 'active' RETURNING account_id`,
        [id, str(b, 'note', { max: 500, optional: true }) ?? null])).rows[0];
      if (!u) throw new Fail('CONFLICT');
      await applyPlan(db, u.account_id);
      await audit(db, S, c, 'subscription.cancel', 'subscription', id);
      return ok({ id, status: 'cancelled' });
    });
  });

  // payments ---------------------------------------------------------------------------------------
  const PAY_SQL = `SELECT count(*) OVER()::int AS _total, x.*, a.first_name, a.last_name, a.username, r.agency, s.plan FROM accounts.payment x JOIN accounts.account a ON a.id = x.account_id
    LEFT JOIN accounts.realtor_profile r ON r.account_id = x.account_id LEFT JOIN accounts.subscription s ON s.id = x.subscription_id`;
  r.get('/v1/admin/payments', async c => {
    staff(c.who, F);
    const { limit, offset } = paging(c.query, 50);
    const status = qOne(c.query, 'status', ['paid', 'refunded'] as const);
    const method = qOne(c.query, 'method', METHODS);
    const q = qStr(c.query, 'q', 80);
    const rows = (await pool.query(`${PAY_SQL} WHERE ($1::text IS NULL OR x.status = $1) AND ($2::text IS NULL OR x.method = $2)
        AND ($3::text IS NULL OR lower(a.first_name || ' ' || a.last_name || ' ' || coalesce(a.username, '') || ' ' || coalesce(x.reference, '')) LIKE '%' || lower($3) || '%')
      ORDER BY x.paid_at DESC, x.created_at DESC LIMIT $4 OFFSET $5`, [status ?? null, method ?? null, q ?? null, limit + 1, offset])).rows.map(num);
    const t = (await pool.query(`SELECT coalesce(sum(amount_uzs) FILTER (WHERE status = 'paid'), 0)::bigint AS paid, coalesce(sum(amount_uzs) FILTER (WHERE status = 'refunded'), 0)::bigint AS refunded,
      count(*)::int AS count FROM accounts.payment`)).rows[0];
    return ok(page(rows, limit, offset, { totals: { paid: Number(t.paid), refunded: Number(t.refunded), count: t.count } }));
  });

  r.post('/v1/admin/payments', async c => {
    staff(c.who, F);
    const b = await c.json();
    only(b, ['account_id', 'subscription_id', 'amount_uzs', 'method', 'reference', 'paid_at', 'note']);
    const accountId = uuidParam(reqStr(b, 'account_id', { max: 36 }), 'account_id');
    const subId = b.subscription_id ? uuidParam(reqStr(b, 'subscription_id', { max: 36 }), 'subscription_id') : null;
    const id = uuidv7();
    return tx(pool, async db => {
      if (!(await db.query(`SELECT 1 FROM accounts.account WHERE id = $1`, [accountId])).rowCount) throw new Fail('NOT_FOUND', { reason: 'account' });
      if (subId && !(await db.query(`SELECT 1 FROM accounts.subscription WHERE id = $1 AND account_id = $2`, [subId, accountId])).rowCount) throw new Fail('VALIDATION_ERROR', { field: 'subscription_id' });
      await db.query(`INSERT INTO accounts.payment (id, account_id, subscription_id, amount_uzs, method, reference, paid_at, note, created_by, created_by_name) VALUES ($1,$2,$3,$4,$5,$6,coalesce($7::date, current_date),$8,$9,$10)`,
        [id, accountId, subId, int(b, 'amount_uzs', { min: 1, max: 10_000_000_000 }), oneOf(b, 'method', METHODS), str(b, 'reference', { max: 120, optional: true }) ?? null,
          str(b, 'paid_at', { max: 10, optional: true, pattern: /^\d{4}-\d{2}-\d{2}$/ }) ?? null, str(b, 'note', { max: 500, optional: true }) ?? null, c.who.staffId, c.who.staffName]);
      await audit(db, S, c, 'payment.create', 'payment', id, { account_id: accountId, amount_uzs: b.amount_uzs, method: b.method });
      return ok({ id }, 201);
    });
  });

  r.post('/v1/admin/payments/:id/refund', async c => {
    staff(c.who, F);
    const id = uuidParam(c.params.id);
    const b = await c.json();
    only(b, ['note']);
    return tx(pool, async db => {
      const u = await db.query(`UPDATE accounts.payment SET status = 'refunded', note = coalesce($2, note) WHERE id = $1 AND status = 'paid' RETURNING id`, [id, str(b, 'note', { max: 500, optional: true }) ?? null]);
      if (!u.rowCount) throw new Fail('CONFLICT');
      await audit(db, S, c, 'payment.refund', 'payment', id);
      return ok({ id, status: 'refunded' });
    });
  });

  r.get('/v1/admin/export/payments.csv', async c => {
    staff(c.who, F);
    const rows = (await pool.query(`${PAY_SQL} ORDER BY x.paid_at DESC LIMIT 100000`)).rows;
    return csv('makon-payments.csv', [['paid_at', 'Дата'], ['first_name', 'Имя'], ['last_name', 'Фамилия'], ['username', 'Username'], ['agency', 'Агентство'],
      ['plan', 'Тариф'], ['amount_uzs', 'Сумма, сум'], ['method', 'Способ', METHOD_RU], ['status', 'Статус', { paid: 'Оплачен', refunded: 'Возврат' }],
      ['reference', 'Номер / ссылка'], ['note', 'Комментарий'], ['created_by_name', 'Внёс']], rows);
  });
}
