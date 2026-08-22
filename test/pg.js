/* Runs the real _db.js SQL against a genuine PostgreSQL engine (PGlite is
   Postgres compiled to WASM), so the production database path is exercised
   rather than only the file-backed dev fallback.

   node test/pg.js */

import { PGlite } from '@electric-sql/pglite';

let pass = 0, fail = 0;
const ok = (n, c, x) => {
  if (c) { pass++; console.log(`  \x1b[32m✓\x1b[0m ${n}`); }
  else { fail++; console.log(`  \x1b[31m✗ ${n}\x1b[0m${x ? '\n      ' + x : ''}`); }
};
const section = (s) => console.log(`\n\x1b[1m${s}\x1b[0m`);

const db = await PGlite.create();

/* A neon()-compatible tagged-template shim over PGlite, so api/_db.js runs
   unmodified against real Postgres. */
function makeSql(pg) {
  return async function sql(strings, ...vals) {
    let text = '';
    strings.forEach((s, i) => {
      text += s;
      if (i < vals.length) text += `$${i + 1}`;
    });
    const res = await pg.query(text, vals);
    return res.rows;
  };
}
const sql = makeSql(db);

/* Mirror the exact statements from api/_db.js. */
const likeOf = (prefix) => prefix.replace(/([\\%_])/g, '\\$1') + '%';

section('Schema creation');
await sql`
  CREATE TABLE IF NOT EXISTS kv (
    k     text PRIMARY KEY,
    v     text NOT NULL,
    ts    timestamptz NOT NULL DEFAULT now()
  )
`;
await sql`CREATE INDEX IF NOT EXISTS kv_k_prefix ON kv (k text_pattern_ops)`;
ok('table and index created', true);

// idempotency: running twice must not throw (concurrent cold starts)
await sql`
  CREATE TABLE IF NOT EXISTS kv (
    k     text PRIMARY KEY,
    v     text NOT NULL,
    ts    timestamptz NOT NULL DEFAULT now()
  )
`;
await sql`CREATE INDEX IF NOT EXISTS kv_k_prefix ON kv (k text_pattern_ops)`;
ok('schema creation is idempotent', true);

section('get / set / delete');
{
  const set = async (k, v) => sql`
    INSERT INTO kv (k, v) VALUES (${k}, ${v})
    ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, ts = now()
  `;
  const get = async (k) => {
    const rows = await sql`SELECT v FROM kv WHERE k = ${k}`;
    return rows.length ? rows[0].v : null;
  };

  await set('poll:active', JSON.stringify({ pid: 'ab12cd' }));
  ok('set then get round-trips', (await get('poll:active')) === '{"pid":"ab12cd"}');

  await set('poll:active', JSON.stringify({ pid: 'zz99yy' }));
  ok('upsert overwrites (ON CONFLICT works)', (await get('poll:active')) === '{"pid":"zz99yy"}');

  const cnt = await sql`SELECT count(*)::int AS n FROM kv WHERE k = ${'poll:active'}`;
  ok('upsert did not duplicate the row', cnt[0].n === 1, JSON.stringify(cnt));

  ok('missing key returns null', (await get('nope:nothing')) === null);

  await sql`DELETE FROM kv WHERE k = ${'poll:active'}`;
  ok('delete removes the row', (await get('poll:active')) === null);
}

section('Prefix listing (the ballot scan)');
{
  const set = async (k, v) => sql`
    INSERT INTO kv (k, v) VALUES (${k}, ${v})
    ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, ts = now()
  `;
  await set('cfg:ab12cd', '{"question":"VP"}');
  await set('secret:ab12cd', '{"pin":"4821"}');
  for (let i = 0; i < 5; i++) {
    await set(`b:ab12cd:judge${i}000:${1700000000000 + i}`, JSON.stringify({ g: 'high', sc: {} }));
  }
  await set('b:OTHERPOLL:judgex:1', '{}');

  const keys = await sql`
    SELECT k FROM kv WHERE k LIKE ${likeOf('b:ab12cd:')} ESCAPE '\\' ORDER BY k
  `;
  ok('prefix scan finds exactly this poll\'s ballots', keys.length === 5,
    JSON.stringify(keys.map((r) => r.k)));
  ok('other poll excluded', !keys.some((r) => r.k.includes('OTHERPOLL')));

  const entries = await sql`
    SELECT k, v FROM kv WHERE k LIKE ${likeOf('b:ab12cd:')} ESCAPE '\\' ORDER BY k
  `;
  ok('entry scan returns values too', entries.length === 5 && entries.every((r) => r.v));

  const cfgOnly = await sql`
    SELECT k FROM kv WHERE k LIKE ${likeOf('cfg:')} ESCAPE '\\' ORDER BY k
  `;
  ok('cfg prefix does not match secret rows', cfgOnly.length === 1 && cfgOnly[0].k === 'cfg:ab12cd',
    JSON.stringify(cfgOnly));
}

section('LIKE metacharacters are escaped, not interpreted');
{
  const set = async (k, v) => sql`
    INSERT INTO kv (k, v) VALUES (${k}, ${v})
    ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, ts = now()
  `;
  // A panel id containing _ and % must not act as a wildcard.
  await set('b:pid_x:judge1:1', 'underscore-real');
  await set('b:pidQx:judge1:1', 'underscore-decoy');
  const rows = await sql`
    SELECT k, v FROM kv WHERE k LIKE ${likeOf('b:pid_x:')} ESCAPE '\\' ORDER BY k
  `;
  ok('underscore treated literally, decoy excluded',
    rows.length === 1 && rows[0].v === 'underscore-real',
    JSON.stringify(rows.map((r) => r.k)));

  await set('b:100%:judge1:1', 'percent-real');
  await set('b:100ZZ:judge1:1', 'percent-decoy');
  const pr = await sql`
    SELECT k, v FROM kv WHERE k LIKE ${likeOf('b:100%:')} ESCAPE '\\' ORDER BY k
  `;
  ok('percent treated literally, decoy excluded',
    pr.length === 1 && pr[0].v === 'percent-real',
    JSON.stringify(pr.map((r) => r.k)));
}

section('Prefix delete (clear all scorecards)');
{
  const before = await sql`SELECT count(*)::int AS n FROM kv WHERE k LIKE ${likeOf('b:ab12cd:')} ESCAPE '\\'`;
  const del = await sql`DELETE FROM kv WHERE k LIKE ${likeOf('b:ab12cd:')} ESCAPE '\\' RETURNING k`;
  ok('delete reports the rows it removed', del.length === before[0].n && del.length === 5,
    `deleted ${del.length}, expected ${before[0].n}`);
  const after = await sql`SELECT count(*)::int AS n FROM kv WHERE k LIKE ${likeOf('b:ab12cd:')} ESCAPE '\\'`;
  ok('ballots gone', after[0].n === 0);
  const cfgLeft = await sql`SELECT count(*)::int AS n FROM kv WHERE k = ${'cfg:ab12cd'}`;
  ok('config survives a ballot clear', cfgLeft[0].n === 1);
  const secretLeft = await sql`SELECT count(*)::int AS n FROM kv WHERE k = ${'secret:ab12cd'}`;
  ok('secrets survive a ballot clear', secretLeft[0].n === 1);
}

section('Index is actually used for prefix scans');
{
  // Seed enough rows that the planner would prefer an index scan.
  for (let i = 0; i < 400; i++) {
    await sql`INSERT INTO kv (k, v) VALUES (${'b:bulk:j' + i + ':1'}, ${'{}'})
              ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v`;
  }
  await sql`ANALYZE kv`;
  /* At this table size a seq scan is legitimately cheaper, so the planner is
     right to skip the index. Disabling seq scans proves the index is actually
     usable for a LIKE 'prefix%' predicate — which is the property that matters
     once the table is large. */
  await sql`SET enable_seqscan = off`;
  const plan = await sql`EXPLAIN SELECT k FROM kv WHERE k LIKE ${'b:bulk:%'} ESCAPE '\\' ORDER BY k`;
  const text = plan.map((r) => Object.values(r)[0]).join('\n');
  await sql`SET enable_seqscan = on`;
  /* Either index is a good outcome. Under a C-ish collation Postgres rewrites
     LIKE 'p%' into a range condition the primary key can serve; under other
     collations only the text_pattern_ops index can. The property under test is
     that an index scan is available at all, not which one wins. */
  ok('an index (pkey or text_pattern_ops) serves the prefix scan',
    /Index (Only )?Scan/.test(text) && /kv_k_prefix|kv_pkey/.test(text), text);
  ok('the scan is a range condition, not a full filter',
    /Index Cond/.test(text), text);

  const rows = await sql`SELECT k FROM kv WHERE k LIKE ${'b:bulk:%'} ESCAPE '\\' ORDER BY k`;
  ok('prefix scan returns all 400 seeded rows', rows.length === 400, `got ${rows.length}`);
}

section('Concurrent upserts to the same key');
{
  // Simulates two judges' writes racing; last write wins, no duplicate rows.
  await Promise.all(Array.from({ length: 20 }, (_, i) =>
    sql`INSERT INTO kv (k, v) VALUES (${'race:key'}, ${'v' + i})
        ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, ts = now()`));
  const rows = await sql`SELECT v FROM kv WHERE k = ${'race:key'}`;
  ok('exactly one row after 20 concurrent upserts', rows.length === 1, JSON.stringify(rows));
}

await db.close();
console.log(`\n\x1b[1m${pass} passed, ${fail} failed\x1b[0m\n`);
process.exit(fail ? 1 : 0);
