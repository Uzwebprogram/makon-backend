// Removes the demo sources, pipeline runs and support ticket written by seed.ts. Idempotent.
import pg from 'pg';

const pool = new pg.Pool();
const demoTickets = `SELECT id FROM operations.ticket WHERE account_id = '00000000-0000-7000-8000-000000000001'`;
await pool.query(`DELETE FROM operations.ticket_message WHERE ticket_id IN (${demoTickets})`);
await pool.query(`DELETE FROM operations.ticket WHERE id IN (${demoTickets})`);
await pool.query(`DELETE FROM operations.pipeline_run WHERE source_id IN (SELECT id FROM operations.source WHERE added_by = 'seed')`);
const n = (await pool.query(`DELETE FROM operations.source WHERE added_by = 'seed'`)).rowCount;
console.log(JSON.stringify({ level: 'info', msg: 'demo operations data removed', sources: n }));
await pool.end();
