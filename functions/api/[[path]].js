/* Cloudflare Pages entry point. Runs the same handler as Vercel and the local
   dev server, with a Cloudflare D1 table as the key/value store.

   One-time setup (see README "Deploy on Cloudflare Pages"):
     wrangler d1 execute vote --remote --command \
       "CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)"   */

import handler from '../../api/_handler.js';

const MAX_BODY = 256 * 1024;
const END = '￿'; // upper bound for a prefix range scan

function d1Store(db) {
  const rows = (prefix) =>
    db.prepare('SELECT k, v FROM kv WHERE k >= ?1 AND k < ?2 ORDER BY k')
      .bind(prefix, prefix + END).all();
  return {
    async get(k) {
      const r = await db.prepare('SELECT v FROM kv WHERE k = ?1').bind(k).first();
      return r ? JSON.parse(r.v) : null;
    },
    async set(k, v) {
      await db.prepare('INSERT INTO kv (k, v) VALUES (?1, ?2) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
        .bind(k, JSON.stringify(v)).run();
      return true;
    },
    async delete(k) {
      await db.prepare('DELETE FROM kv WHERE k = ?1').bind(k).run();
      return true;
    },
    async listKeys(prefix) {
      return (await rows(prefix)).results.map((r) => r.k);
    },
    async listEntries(prefix) {
      return (await rows(prefix)).results.map((r) => ({ k: r.k, v: JSON.parse(r.v) }));
    },
    async deletePrefix(prefix) {
      const r = await db.prepare('DELETE FROM kv WHERE k >= ?1 AND k < ?2').bind(prefix, prefix + END).run();
      return r.meta.changes;
    },
  };
}

export async function onRequest({ request, env }) {
  globalThis.__KV_OVERRIDE__ ||= d1Store(env.DB);
  process.env.ELECTION_SECRET ||= env.ELECTION_SECRET;

  let body;
  if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
    body = await request.text();
    if (body.length > MAX_BODY) {
      return Response.json({ error: 'Body too large' }, { status: 413 });
    }
  }

  const url = new URL(request.url);
  const req = {
    method: request.method,
    url: url.pathname + url.search,
    headers: Object.fromEntries(request.headers), // keys are lower-case, like Node
    body,
  };

  const headers = new Headers();
  let out = null;
  const res = {
    statusCode: 200,
    headersSent: false,
    setHeader(name, value) { headers.set(name, value); },
    end(chunk) { out = chunk ?? null; this.headersSent = true; },
  };

  await handler(req, res);
  return new Response(res.statusCode === 204 ? null : out, { status: res.statusCode, headers });
}
