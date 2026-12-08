// Migration runner: applies <service>/migrations/NNNN_*.sql in order, once each, as the schema owner,
// then grants DML (not DDL) to the app role. Run as a one-shot job before the service starts.
import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';

export async function migrate(schema: string, dir: URL, appRole = process.env.APP_ROLE): Promise<void> {
  const client = new pg.Client();
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['migrate:' + schema]);
    await client.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
    await client.query(`CREATE TABLE IF NOT EXISTS ${schema}.schema_migration (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    const done = new Set((await client.query(`SELECT name FROM ${schema}.schema_migration`)).rows.map(r => r.name));
    for (const name of (await readdir(dir)).filter(f => /^\d{4}_.+\.sql$/.test(f)).sort()) {
      if (done.has(name)) continue;
      await client.query(await readFile(new URL(name, dir), 'utf8'));
      await client.query(`INSERT INTO ${schema}.schema_migration(name) VALUES ($1)`, [name]);
      console.log(JSON.stringify({ level: 'info', msg: 'migration applied', schema, name }));
    }
    if (appRole) {
      const role = client.escapeIdentifier(appRole);
      await client.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
      await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schema} TO ${role}`);
      await client.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${schema} TO ${role}`);
      await client.query(`REVOKE ALL ON ${schema}.schema_migration FROM ${role}`);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    await client.end();
  }
}
