/* Postgres storage driver (Vercel Postgres / Neon).

   A single kv table. Prefix scans use LIKE 'prefix%', which is why the index
   below carries text_pattern_ops. */

import { neon } from '@neondatabase/serverless';

const URL_VARS = [
  'POSTGRES_URL',
  'DATABASE_URL',
  'POSTGRES_PRISMA_URL',
  'DATABASE_URL_UNPOOLED',
  'POSTGRES_URL_NON_POOLING',
];

let _sql = null;
let _ready = null;

export const kind = 'postgres';

export function connectionString() {
  for (const v of URL_VARS) {
    const raw = process.env[v];
    if (raw && raw.trim()) return raw.trim();
  }
  return null;
}

function sql() {
  if (_sql) return _sql;
  const cs = connectionString();
  if (!cs) {
    const err = new Error('No Postgres connection string');
    err.code = 'NO_DB';
    throw err;
  }
  _sql = neon(cs);
  return _sql;
}

/* Create the table once per warm instance. Concurrent cold starts are safe:
   IF NOT EXISTS makes this idempotent. */
function ready() {
  if (_ready) return _ready;
  _ready = (async () => {
    const q = sql();
    await q`
      CREATE TABLE IF NOT EXISTS kv (
        k     text PRIMARY KEY,
        v     text NOT NULL,
        ts    timestamptz NOT NULL DEFAULT now()
      )
    `;
    /* Prefix scans (list/deletePrefix) rely on LIKE 'prefix%' being indexable.
       Under a C collation Postgres can rewrite that into a range scan the
       primary key already serves, but under most other collations it cannot —
       text_pattern_ops guarantees it either way, whatever the server's
       lc_collate happens to be. */
    await q`
      CREATE INDEX IF NOT EXISTS kv_k_prefix ON kv (k text_pattern_ops)
    `;
  })().catch((e) => {
    _ready = null; // let the next request retry rather than caching the failure
    throw e;
  });
  return _ready;
}

/* LIKE-escape a prefix so a key containing _ or % stays literal. */
const likeOf = (prefix) => prefix.replace(/([\\%_])/g, '\\$1') + '%';

export async function get(key) {
  await ready();
  const rows = await sql()`SELECT v FROM kv WHERE k = ${key}`;
  return rows.length ? rows[0].v : null;
}

export async function set(key, value) {
  await ready();
  await sql()`
    INSERT INTO kv (k, v) VALUES (${key}, ${value})
    ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, ts = now()
  `;
  return true;
}

export async function del(key) {
  await ready();
  await sql()`DELETE FROM kv WHERE k = ${key}`;
  return true;
}

export async function listKeys(prefix) {
  await ready();
  const rows = await sql()`
    SELECT k FROM kv WHERE k LIKE ${likeOf(prefix)} ESCAPE '\\' ORDER BY k
  `;
  return rows.map((r) => r.k);
}

/* Values for a whole prefix in one round trip, so loading every ballot is a
   single query rather than N sequential fetches. */
export async function listEntries(prefix) {
  await ready();
  const rows = await sql()`
    SELECT k, v FROM kv WHERE k LIKE ${likeOf(prefix)} ESCAPE '\\' ORDER BY k
  `;
  return rows;
}

export async function deletePrefix(prefix) {
  await ready();
  const rows = await sql()`DELETE FROM kv WHERE k LIKE ${likeOf(prefix)} ESCAPE '\\' RETURNING k`;
  return rows.length;
}
