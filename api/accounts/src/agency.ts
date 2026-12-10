import type { Pool } from 'pg';
import { Fail } from '../../lib/errors.ts';
import { audit, customer, ok, tx, type Ctx, type Router } from '../../lib/http.ts';
import { uuidv7 } from '../../lib/ids.ts';
import { callService } from '../../lib/internal.ts';
import { log } from '../../lib/log.ts';
import { oneOf, only, reqStr, uuidParam } from '../../lib/valid.ts';
import { normalizePhone } from './telegram.ts';

/**
 * Агентства. A realtor creates an agency and invites agents by the phone they registered in the mini-app.
 * The invited agent accepts in the cabinet (or the mini-app); the owner then sees the team and its listings.
 * One person works in one agency at a time.
 */
const S = 'accounts';
export const MAX_AGENTS = 100;

type Opts = { botUrl: string; internalToken: string; cabinetUrl: string; invitesPerDay: number };

export function registerAgency(r: Router, pool: Pool, o: Opts) {
  const membership = async (who: string) => (await pool.query(
    `SELECT m.agency_id, m.role, g.name, g.owner_id, g.created_at FROM accounts.agency_member m JOIN accounts.agency g ON g.id = m.agency_id
     WHERE m.account_id = $1 AND m.status = 'active'`, [who])).rows[0] as { agency_id: string; role: 'owner' | 'agent'; name: string; owner_id: string; created_at: string } | undefined;
  const owned = async (who: string) => {
    const m = await membership(who);
    if (!m) throw new Fail('NOT_FOUND');
    if (m.role !== 'owner') throw new Fail('FORBIDDEN', { reason: 'agency_owner_only' });
    return m;
  };
  const realtor = async (who: string) => {
    const a = (await pool.query(`SELECT id, kind, status, phone_verified_at FROM accounts.account WHERE id = $1`, [who])).rows[0];
    if (!a) throw new Fail('NOT_FOUND');
    if (a.status === 'blocked') throw new Fail('ACCOUNT_BLOCKED');
    if (a.kind !== 'realtor' || !a.phone_verified_at) throw new Fail('FORBIDDEN', { reason: 'realtor_only' });
    return a;
  };
  /** A bot message in the recipient's language: the bot fills its own template (messages.ts) and the button label. */
  const notify = (to: { telegram_id: string | number; lang: string }, template: 'agencyInvite' | 'agencyJoined', params: Record<string, string>) => {
    callService(o.botUrl, '/internal/v1/broadcast', {
      token: o.internalToken,
      body: { telegram_id: Number(to.telegram_id), lang: to.lang, template, params, ...(o.cabinetUrl ? { button: 'cabinet', url: o.cabinetUrl } : {}) },
    }).catch(err => log('warn', 'agency notify failed', { error: String(err) }));
  };

  const view = async (who: string) => {
    const m = await membership(who);
    const invites = (await pool.query(`SELECT g.id, g.name, a.first_name AS owner_first_name, a.last_name AS owner_last_name, m.invited_at
      FROM accounts.agency_member m JOIN accounts.agency g ON g.id = m.agency_id JOIN accounts.account a ON a.id = g.owner_id
      WHERE m.account_id = $1 AND m.status = 'invited' ORDER BY m.invited_at DESC`, [who])).rows;
    if (!m) return { agency: null, role: null, members: [], invitations: invites };
    const members = (await pool.query(`SELECT a.id, a.first_name, a.last_name, a.username, a.photo_url, a.phone, a.status AS account_status, m.role, m.status, m.invited_at, m.joined_at
      FROM accounts.agency_member m JOIN accounts.account a ON a.id = m.account_id WHERE m.agency_id = $1
      ORDER BY (m.role = 'owner') DESC, m.status, m.joined_at NULLS LAST, m.invited_at`, [m.agency_id])).rows;
    return {
      agency: { id: m.agency_id, name: m.name, created_at: m.created_at }, role: m.role, invitations: invites,
      // agents see each other's names; phone numbers are for the owner only
      members: members.map(x => ({ ...x, phone: m.role === 'owner' ? x.phone : null })),
    };
  };

  r.get('/v1/me/agency', async c => ok(await view(customer(c.who))));

  r.post('/v1/me/agency', async c => {
    const who = customer(c.who);
    await realtor(who);
    const b = await c.json();
    only(b, ['name']);
    const name = reqStr(b, 'name', { min: 2, max: 120 }).trim();
    await tx(pool, async db => {
      if ((await db.query(`SELECT 1 FROM accounts.agency_member WHERE account_id = $1 AND status = 'active'`, [who])).rowCount) throw new Fail('ALREADY_EXISTS', { reason: 'already_in_agency' });
      const id = uuidv7();
      await db.query(`INSERT INTO accounts.agency (id, name, owner_id) VALUES ($1, $2, $3)`, [id, name, who]);
      await db.query(`INSERT INTO accounts.agency_member (agency_id, account_id, role, status, joined_at) VALUES ($1, $2, 'owner', 'active', now())`, [id, who]);
      await db.query(`DELETE FROM accounts.agency_member WHERE account_id = $1 AND status = 'invited'`, [who]);
      await db.query(`UPDATE accounts.realtor_profile SET agency = $2 WHERE account_id = $1`, [who, name]);
      await audit(db, S, c, 'agency.create', 'agency', id, { name });
    });
    return ok(await view(who), 201);
  });

  r.patch('/v1/me/agency', async c => {
    const who = customer(c.who);
    const m = await owned(who);
    const b = await c.json();
    only(b, ['name']);
    const name = reqStr(b, 'name', { min: 2, max: 120 }).trim();
    await tx(pool, async db => {
      await db.query(`UPDATE accounts.agency SET name = $2 WHERE id = $1`, [m.agency_id, name]);
      await db.query(`UPDATE accounts.realtor_profile SET agency = $2 WHERE account_id IN (SELECT account_id FROM accounts.agency_member WHERE agency_id = $1 AND status = 'active')`, [m.agency_id, name]);
      await audit(db, S, c, 'agency.rename', 'agency', m.agency_id, { from: m.name, to: name });
    });
    return ok(await view(who));
  });

  /** Disband: agents are let go, their listings stay theirs. */
  r.delete('/v1/me/agency', async c => {
    const who = customer(c.who);
    const m = await owned(who);
    await tx(pool, async db => {
      await db.query(`UPDATE accounts.realtor_profile SET agency = NULL WHERE account_id IN (SELECT account_id FROM accounts.agency_member WHERE agency_id = $1)`, [m.agency_id]);
      await db.query(`DELETE FROM accounts.agency WHERE id = $1`, [m.agency_id]);
      await audit(db, S, c, 'agency.delete', 'agency', m.agency_id, { name: m.name });
    });
    return ok(await view(who));
  });

  r.post('/v1/me/agency/members', async c => {
    const who = customer(c.who);
    const m = await owned(who);
    const b = await c.json();
    only(b, ['phone']);
    const phone = normalizePhone(reqStr(b, 'phone', { max: 30 }));
    if (!phone) throw new Fail('VALIDATION_ERROR', { field: 'phone' });
    const target = (await pool.query(`SELECT id, telegram_id, lang, kind, status FROM accounts.account WHERE phone = $1 AND phone_verified_at IS NOT NULL`, [phone])).rows[0];
    if (!target) throw new Fail('LOGIN_PHONE_UNKNOWN');
    if (target.id === who) throw new Fail('VALIDATION_ERROR', { field: 'phone', reason: 'self' });
    if (target.status === 'blocked') throw new Fail('ACCOUNT_BLOCKED');
    if (target.kind !== 'realtor') throw new Fail('VALIDATION_ERROR', { field: 'phone', reason: 'not_realtor' });
    await tx(pool, async db => {
      // every invitation is a bot message to a stranger: capped per agency per day (the audit log keeps taken-back ones too)
      const today = Number((await db.query(`SELECT count(*) FROM accounts.audit_log WHERE action = 'agency.invite' AND details->>'agency' = $1 AND created_at > now() - interval '24 hours'`,
        [m.agency_id])).rows[0].count);
      if (today >= o.invitesPerDay) throw new Fail('RATE_LIMITED', { reason: 'agency_invites', limit: o.invitesPerDay }, 3600);
      const n = Number((await db.query(`SELECT count(*) FROM accounts.agency_member WHERE agency_id = $1`, [m.agency_id])).rows[0].count);
      if (n >= MAX_AGENTS) throw new Fail('REQUEST_LIMIT_REACHED', { limit: MAX_AGENTS });
      if ((await db.query(`SELECT 1 FROM accounts.agency_member WHERE account_id = $1 AND status = 'active'`, [target.id])).rowCount) throw new Fail('ALREADY_EXISTS', { reason: 'in_agency' });
      const ins = await db.query(`INSERT INTO accounts.agency_member (agency_id, account_id, role) VALUES ($1, $2, 'agent') ON CONFLICT DO NOTHING`, [m.agency_id, target.id]);
      if (!ins.rowCount) throw new Fail('ALREADY_EXISTS', { reason: 'invited' });
      await audit(db, S, c, 'agency.invite', 'account', target.id, { agency: m.agency_id });
    });
    notify(target, 'agencyInvite', { agency: m.name });
    return ok(await view(who), 201);
  });

  /** The owner removes an agent or takes back an invitation; an agent can leave by removing themselves. */
  r.delete('/v1/me/agency/members/:id', async c => {
    const who = customer(c.who);
    const id = uuidParam(c.params.id);
    const m = await membership(who);
    if (!m) throw new Fail('NOT_FOUND');
    if (id !== who && m.role !== 'owner') throw new Fail('FORBIDDEN', { reason: 'agency_owner_only' });
    if (id === who && m.role === 'owner') throw new Fail('VALIDATION_ERROR', { reason: 'owner_cannot_leave' });
    await tx(pool, async db => {
      const d = await db.query(`DELETE FROM accounts.agency_member WHERE agency_id = $1 AND account_id = $2 AND role = 'agent' RETURNING status`, [m.agency_id, id]);
      if (!d.rowCount) throw new Fail('NOT_FOUND');
      if (d.rows[0].status === 'active') await db.query(`UPDATE accounts.realtor_profile SET agency = NULL WHERE account_id = $1`, [id]);
      await audit(db, S, c, id === who ? 'agency.leave' : 'agency.remove', 'account', id, { agency: m.agency_id });
    });
    return ok(await view(who));
  });

  r.post('/v1/me/agency/invitations/:id', async (c: Ctx) => {
    const who = customer(c.who);
    const agencyId = uuidParam(c.params.id);
    const b = await c.json();
    only(b, ['decision']);
    const decision = oneOf(b, 'decision', ['accept', 'decline'] as const)!;
    let owner: { telegram_id: string; lang: string; first_name: string } | undefined;
    await tx(pool, async db => {
      const inv = (await db.query(`SELECT g.name, g.owner_id FROM accounts.agency_member m JOIN accounts.agency g ON g.id = m.agency_id
        WHERE m.agency_id = $1 AND m.account_id = $2 AND m.status = 'invited' FOR UPDATE OF m`, [agencyId, who])).rows[0];
      if (!inv) throw new Fail('NOT_FOUND');
      if (decision === 'decline') {
        await db.query(`DELETE FROM accounts.agency_member WHERE agency_id = $1 AND account_id = $2`, [agencyId, who]);
        return;
      }
      if ((await db.query(`SELECT 1 FROM accounts.agency_member WHERE account_id = $1 AND status = 'active'`, [who])).rowCount) throw new Fail('ALREADY_EXISTS', { reason: 'in_agency' });
      await db.query(`UPDATE accounts.agency_member SET status = 'active', joined_at = now() WHERE agency_id = $1 AND account_id = $2`, [agencyId, who]);
      await db.query(`DELETE FROM accounts.agency_member WHERE account_id = $1 AND status = 'invited'`, [who]);
      await db.query(`UPDATE accounts.realtor_profile SET agency = $2 WHERE account_id = $1`, [who, inv.name]);
      await audit(db, S, c, 'agency.join', 'agency', agencyId, {});
      owner = (await db.query(`SELECT a.telegram_id, a.lang, (SELECT first_name || ' ' || last_name FROM accounts.account WHERE id = $2) AS first_name FROM accounts.account a WHERE a.id = $1`, [inv.owner_id, who])).rows[0];
    });
    if (owner) notify(owner, 'agencyJoined', { name: (owner.first_name ?? '').trim() });
    return ok(await view(who));
  });

  // ---- internal: listings asks who is in the caller's team ---------------------------------------------
  r.get('/internal/v1/agency-team/:id', async c => {
    const m = await membership(uuidParam(c.params.id));
    if (!m) return ok({ agency: null, role: null, members: [] });
    const members = (await pool.query(`SELECT a.id, a.first_name, a.last_name FROM accounts.agency_member m JOIN accounts.account a ON a.id = m.account_id
      WHERE m.agency_id = $1 AND m.status = 'active' ORDER BY (m.role = 'owner') DESC, m.joined_at`, [m.agency_id])).rows;
    return ok({ agency: { id: m.agency_id, name: m.name }, role: m.role, members: members.map(x => ({ id: x.id, name: [x.first_name, x.last_name].filter(Boolean).join(' ') })) });
  });
}
