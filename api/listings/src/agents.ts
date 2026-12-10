import type { Pool, PoolClient } from 'pg';
import { Fail } from '../../lib/errors.ts';
import { audit, ok, staff, tx, type Router } from '../../lib/http.ts';
import { bool, idParam, only, reqStr, str } from '../../lib/valid.ts';

/**
 * Наши риелторы. A collected listing posted by a realtor (owner_kind = 'realtor') is handed to the least loaded
 * active agent; clients then get that agent's contact. Listings posted by owners keep the owner's own contact.
 * When an agent is switched off or removed, their listings go to the others.
 */
const S = 'listings';
const ROLES = ['MODERATOR'];

/** Phone numbers, @handles and links in a realtor's text would lead around our agent: masked for clients. */
export const maskContacts = (s: string | null): string | null => s === null ? null : s
  .replace(/(?:\+?998[\s\-()]*)?\(?\d{2}\)?[\s\-]*\d{3}[\s\-]*\d{2}[\s\-]*\d{2}/g, '•••')
  .replace(/https?:\/\/\S+|t\.me\/\S+/gi, '•••')
  .replace(/@[A-Za-z]\w{3,}/g, '•••');

/** Keeps agent_id in step with owner_kind and the list of active agents. Returns how many listings got an agent. */
export async function assignAgents(db: Pool | PoolClient, ids?: number[]): Promise<number> {
  const scope = ids ? 'AND id = ANY($1::bigint[])' : '';
  const args = ids ? [ids] : [];
  await db.query(`UPDATE listings.listing SET agent_id = NULL WHERE agent_id IS NOT NULL ${scope}
    AND (owner_kind <> 'realtor' OR author_id IS NOT NULL OR agent_id NOT IN (SELECT id FROM listings.agent WHERE active))`, args);
  const todo = (await db.query(`SELECT id FROM listings.listing WHERE owner_kind = 'realtor' AND author_id IS NULL AND agent_id IS NULL AND status <> 'archived' ${scope} ORDER BY id`, args)).rows;
  if (!todo.length) return 0;
  const agents = (await db.query(`SELECT a.id, (SELECT count(*) FROM listings.listing l WHERE l.agent_id = a.id AND l.status <> 'archived')::int AS n
    FROM listings.agent a WHERE a.active ORDER BY a.id`)).rows as { id: number; n: number }[];
  if (!agents.length) return 0;
  const listingIds: number[] = [];
  const agentIds: number[] = [];
  for (const t of todo) {
    const a = agents.reduce((m, x) => x.n < m.n ? x : m);
    listingIds.push(Number(t.id)); agentIds.push(a.id); a.n++;
  }
  await db.query(`UPDATE listings.listing l SET agent_id = x.agent_id FROM unnest($1::bigint[], $2::int[]) AS x(id, agent_id) WHERE l.id = x.id`, [listingIds, agentIds]);
  return listingIds.length;
}

/** One realtor per phone: a second card with the same number would split the listings between two names. */
async function phoneFree(db: { query: (q: string, v: unknown[]) => Promise<{ rowCount: number | null }> }, phone: string, id: number | null) {
  const r = await db.query(`SELECT 1 FROM listings.agent WHERE phone = $1 AND ($2::bigint IS NULL OR id <> $2)`, [phone, id]);
  if (r.rowCount) throw new Fail('CONFLICT', { field: 'phone', reason: 'taken' });
}

function fields(b: Record<string, unknown>, partial: boolean) {
  only(b, ['name', 'phone', 'telegram', 'photo', 'note', 'active']);
  const out: Record<string, unknown> = {};
  if (!partial || 'name' in b) out.name = reqStr(b, 'name', { max: 120 });
  if (!partial || 'phone' in b) {
    // clients call this number: an Uzbek mobile, +998 and 9 digits
    const digits = reqStr(b, 'phone', { max: 30 }).replace(/\D/g, '').replace(/^998(?=\d{9}$)/, '');
    if (!/^\d{9}$/.test(digits)) throw new Fail('VALIDATION_ERROR', { field: 'phone', reason: 'uz_mobile' });
    out.phone = '+998' + digits;
  }
  if ('telegram' in b) out.telegram = (str(b, 'telegram', { max: 64, optional: true }) ?? '').replace(/^@/, '').trim() || null;
  if ('photo' in b) {
    out.photo = str(b, 'photo', { max: 500, optional: true }) || null;
    if (out.photo && !/^https:\/\/\S+$/.test(String(out.photo))) throw new Fail('VALIDATION_ERROR', { field: 'photo', reason: 'https' });
  }
  if ('note' in b) out.note = str(b, 'note', { max: 500, optional: true }) || null;
  if ('active' in b) out.active = bool(b, 'active');
  return out;
}

export function registerAgents(r: Router, pool: Pool) {
  r.get('/v1/admin/agents', async c => {
    staff(c.who, ['MODERATOR', 'SUPPORT']);
    const items = (await pool.query(`SELECT a.*,
        (SELECT count(*) FROM listings.listing l WHERE l.agent_id = a.id AND l.status = 'active')::int AS listings,
        (SELECT count(*) FROM listings.contact_reveal cr JOIN listings.listing l ON l.id = cr.listing_id WHERE l.agent_id = a.id)::int AS contacts,
        (SELECT count(*) FROM listings.contact_reveal cr JOIN listings.listing l ON l.id = cr.listing_id
          WHERE l.agent_id = a.id AND cr.created_at > now() - interval '7 days')::int AS contacts_7d
      FROM listings.agent a ORDER BY a.active DESC, a.id`)).rows;
    const unassigned = Number((await pool.query(`SELECT count(*) FROM listings.listing WHERE owner_kind = 'realtor' AND author_id IS NULL AND agent_id IS NULL AND status = 'active'`)).rows[0].count);
    return ok({ items, unassigned });
  });

  r.post('/v1/admin/agents', async c => {
    staff(c.who, ROLES);
    const f = fields(await c.json(), false);
    const keys = Object.keys(f);
    return tx(pool, async db => {
      await phoneFree(db, f.phone as string, null);
      const row = (await db.query(`INSERT INTO listings.agent (${keys.join(', ')}) VALUES (${keys.map((_, i) => '$' + (i + 1)).join(', ')}) RETURNING *`, keys.map(k => f[k]))).rows[0];
      const assigned = await assignAgents(db);
      await audit(db, S, c, 'agent.create', 'agent', row.id, { ...f, assigned });
      return ok({ ...row, assigned }, 201);
    });
  });

  r.patch('/v1/admin/agents/:id', async c => {
    staff(c.who, ROLES);
    const id = idParam(c.params.id);
    const f = fields(await c.json(), true);
    const keys = Object.keys(f);
    if (!keys.length) throw new Fail('VALIDATION_ERROR', { field: 'body', reason: 'empty' });
    return tx(pool, async db => {
      if (f.phone) await phoneFree(db, f.phone as string, id);
      const row = (await db.query(`UPDATE listings.agent SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now() WHERE id = $1 RETURNING *`,
        [id, ...keys.map(k => f[k])])).rows[0];
      if (!row) throw new Fail('NOT_FOUND');
      const assigned = 'active' in f ? await assignAgents(db) : 0;
      await audit(db, S, c, 'agent.edit', 'agent', id, { ...f, assigned });
      return ok({ ...row, assigned });
    });
  });

  r.delete('/v1/admin/agents/:id', async c => {
    staff(c.who, ROLES);
    const id = idParam(c.params.id);
    return tx(pool, async db => {
      const u = await db.query(`DELETE FROM listings.agent WHERE id = $1 RETURNING name`, [id]);
      if (!u.rowCount) throw new Fail('NOT_FOUND');
      const assigned = await assignAgents(db);
      await audit(db, S, c, 'agent.delete', 'agent', id, { name: u.rows[0].name, assigned });
      return ok({ id, assigned });
    });
  });

  /** Spreads every realtor listing without an agent across the active agents (e.g. after the first agents are added). */
  r.post('/v1/admin/agents/assign', async c => {
    staff(c.who, ROLES);
    return tx(pool, async db => {
      const assigned = await assignAgents(db);
      await audit(db, S, c, 'agent.assign', 'agent', 0, { assigned });
      return ok({ assigned });
    });
  });
}
