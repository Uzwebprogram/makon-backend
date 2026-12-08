import type { Pool, PoolClient } from 'pg';
import { uuidv7 } from './ids.ts';
import { log } from './log.ts';

/**
 * Transactional outbox. A service writes the event in the same transaction as its change; a loop
 * delivers pending events over HTTP (at least once). Receivers deduplicate by event id.
 * Table: <schema>.outbox(id uuid, topic text, payload jsonb, created_at, attempts int, next_at, sent_at).
 */
export async function enqueue(db: PoolClient | Pool, schema: string, topic: string, payload: Record<string, unknown>): Promise<string> {
  const id = uuidv7();
  await db.query(`INSERT INTO ${schema}.outbox (id, topic, payload) VALUES ($1, $2, $3)`, [id, topic, payload]);
  return id;
}

export type Deliver = (event: { id: string; topic: string; payload: Record<string, unknown> }) => Promise<void>;

export function startDispatcher(pool: Pool, schema: string, deliver: Deliver, everyMs = 2000): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const tick = async () => {
    try {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const rows = (await client.query(
          `SELECT id, topic, payload, attempts FROM ${schema}.outbox WHERE sent_at IS NULL AND next_at <= now()
           ORDER BY id LIMIT 50 FOR UPDATE SKIP LOCKED`)).rows;
        for (const ev of rows) {
          try {
            await deliver(ev);
            await client.query(`UPDATE ${schema}.outbox SET sent_at = now(), attempts = attempts + 1 WHERE id = $1`, [ev.id]);
          } catch (err) {
            const delay = Math.min(2 ** ev.attempts * 5, 3600);
            await client.query(`UPDATE ${schema}.outbox SET attempts = attempts + 1, next_at = now() + make_interval(secs => $2) WHERE id = $1`, [ev.id, delay]);
            log('warn', 'outbox delivery failed', { topic: ev.topic, id: ev.id, attempts: ev.attempts + 1, error: String(err) });
          }
        }
        await client.query(`DELETE FROM ${schema}.outbox WHERE sent_at < now() - interval '7 days'`);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    } catch (err) {
      log('warn', 'outbox tick failed', { error: String(err) });
    }
    if (!stopped) timer = setTimeout(tick, everyMs);
  };
  timer = setTimeout(tick, everyMs);
  return () => { stopped = true; clearTimeout(timer); };
}

/** Receiver side: returns false when this event id was already processed. */
export async function firstTime(db: PoolClient, schema: string, eventId: string): Promise<boolean> {
  const r = await db.query(`INSERT INTO ${schema}.inbox (event_id) VALUES ($1) ON CONFLICT DO NOTHING`, [eventId]);
  return r.rowCount === 1;
}
