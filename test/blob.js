/* Exercises the Vercel Blob storage driver.

   Part 1 tests the driver's own contract against a fake that reproduces Blob's
   documented semantics — crucially the CDN staleness that makes a naive
   implementation return yesterday's config.

   Part 2 boots the real API handler on top of the Blob driver and reruns the
   whole election flow, so the app is proven against this storage backend and
   not just against Postgres.

   node test/blob.js */

import http from 'node:http';
import { installFakeBlob } from './fake-blob.js';

let pass = 0, fail = 0;
const ok = (n, c, x) => {
  if (c) { pass++; console.log(`  \x1b[32m✓\x1b[0m ${n}`); }
  else { fail++; console.log(`  \x1b[31m✗ ${n}\x1b[0m${x ? '\n      ' + x : ''}`); }
};
const section = (s) => console.log(`\n\x1b[1m${s}\x1b[0m`);

/* A short stale window keeps the fake honest without slowing the test. */
const fake = installFakeBlob({ staleWindowMs: 1_000_000 });
process.env.BLOB_STORE_ID = 'store_faketest';
process.env.ELECTION_SECRET = 'blob-test-secret';
delete globalThis.__KV_OVERRIDE__;

const store = await import('../api/_store-blob.js');
const db = await import('../api/_db.js');

section('Driver selection');
ok('blob store is detected', db.storeKind() === 'blob', db.storeKind());
ok('storeConfigured() is true', db.storeConfigured() === true);

section('Basic key/value round trip');
{
  store._clearMemo();
  ok('missing key returns null', (await store.get('cfg:none')) === null);
  await store.set('cfg:abc', '{"question":"VP"}');
  ok('set then get round-trips', (await store.get('cfg:abc')) === '{"question":"VP"}');
  await store.del('cfg:abc');
  ok('delete removes it', (await store.get('cfg:abc')) === null);
}

section('Mutable keys are never served stale (the CDN trap)');
{
  store._clearMemo();
  /* Write, read (which populates the CDN), overwrite, read again. A driver
     that reads mutable keys through the cache returns the OLD body here. */
  await store.set('cfg:live', JSON.stringify({ open: false }));
  const first = await store.get('cfg:live');
  ok('initial read correct', JSON.parse(first).open === false);

  await store.set('cfg:live', JSON.stringify({ open: true }));
  const second = await store.get('cfg:live');
  ok('overwrite is visible immediately (officer flips a toggle)',
    JSON.parse(second).open === true, second);

  await store.set('poll:active', JSON.stringify({ pid: 'p1' }));
  await store.get('poll:active');
  await store.set('poll:active', JSON.stringify({ pid: 'p2' }));
  ok('poll pointer is not cached either',
    JSON.parse(await store.get('poll:active')).pid === 'p2');

  ok('the fake never had to serve a stale body', fake.stats.staleServed === 0,
    `staleServed=${fake.stats.staleServed}`);
  ok('mutable reads bypassed the cache', fake.stats.getFresh > 0);
}

section('Immutable ballot keys use the fast path');
{
  store._clearMemo();
  const before = { fresh: fake.stats.getFresh, cached: fake.stats.getCached };
  await store.set('b:p1:judge1:1000', '{"g":"high"}');
  const a = await store.get('b:p1:judge1:1000');
  const b = await store.get('b:p1:judge1:1000');
  ok('ballot round-trips', a === '{"g":"high"}' && b === a);
  ok('repeat ballot read is memoised, not refetched',
    fake.stats.getFresh === before.fresh,
    `fresh went ${before.fresh} -> ${fake.stats.getFresh}`);
}

section('Prefix listing');
{
  store._clearMemo();
  fake.reset();
  await store.set('cfg:p1', '{}');
  await store.set('secret:p1', '{"pin":"1111"}');
  for (let i = 0; i < 5; i++) await store.set(`b:p1:j${i}:${1000 + i}`, `{"n":${i}}`);
  await store.set('b:OTHER:jx:1', '{}');

  const keys = await store.listKeys('b:p1:');
  ok('lists exactly this poll\'s ballots', keys.length === 5, JSON.stringify(keys));
  ok('other poll excluded', !keys.some((k) => k.includes('OTHER')));

  const entries = await store.listEntries('b:p1:');
  ok('entries include bodies', entries.length === 5 && entries.every((e) => e.v));
  ok('entries are keyed correctly', entries.every((e) => e.k.startsWith('b:p1:')));

  const cfgKeys = await store.listKeys('cfg:');
  ok('cfg prefix does not match secret rows',
    cfgKeys.length === 1 && cfgKeys[0] === 'cfg:p1', JSON.stringify(cfgKeys));
}

section('Pagination is followed');
{
  store._clearMemo();
  fake.reset();
  /* More than one page: the driver must walk the cursor or silently truncate. */
  for (let i = 0; i < 2500; i++) await store.set(`b:big:j${String(i).padStart(5, '0')}:1`, '{}');
  const keys = await store.listKeys('b:big:');
  ok('all 2500 keys returned across pages', keys.length === 2500, `got ${keys.length}`);
  ok('list() was called more than once', fake.stats.list >= 3, `list calls=${fake.stats.list}`);
}

section('Prefix delete');
{
  store._clearMemo();
  fake.reset();
  await store.set('cfg:p2', '{"keep":true}');
  for (let i = 0; i < 7; i++) await store.set(`b:p2:j${i}:1`, '{}');
  const n = await store.deletePrefix('b:p2:');
  ok('reports how many were removed', n === 7, `got ${n}`);
  ok('ballots gone', (await store.listKeys('b:p2:')).length === 0);
  ok('config survives', (await store.get('cfg:p2')) === '{"keep":true}');
  const gone = await store.get('b:p2:j0:1');
  ok('deleted ballot no longer readable', gone === null, String(gone));
}

section('put() is called with the right options');
{
  /* Guard the two options that matter: private access, and permission to
     overwrite a mutable key. Without allowOverwrite, a second toggle throws. */
  store._clearMemo();
  fake.reset();
  await store.set('cfg:opts', '{"a":1}');
  let threw = null;
  try { await store.set('cfg:opts', '{"a":2}'); } catch (e) { threw = e; }
  ok('overwriting a config does not throw', threw === null, threw && threw.message);
  ok('value actually changed', (await store.get('cfg:opts')) === '{"a":2}');
}

/* ======================================================================
   Part 2 — the whole app, on Blob
   ====================================================================== */

const PORT = 8093;
const BASE = `http://127.0.0.1:${PORT}`;
const { default: handler } = await import('../api/_handler.js');
const server = http.createServer(handler);
await new Promise((r) => server.listen(PORT, r));

async function post(body, token) {
  const r = await fetch(`${BASE}/api`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify(body),
  });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}
async function state(vid, token) {
  const q = new URLSearchParams({ action: 'state' });
  if (vid) q.set('vid', vid);
  const r = await fetch(`${BASE}/api?${q}`, { headers: token ? { Authorization: 'Bearer ' + token } : {} });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}

const CFG = {
  question: 'Vice President Election',
  title: 'Score every candidate.',
  seats: 2,
  candidates: ['Amina Hassan', 'Bilal Khan', 'Carla Reyes', 'Dania Omar'],
  expected: 60,
  pin: '4821',
  groups: [
    { id: 'high', name: 'High Board & Faculty Advisor', weight: 50, code: '', criteria: [
      { n: 'Leadership', w: 20 }, { n: 'Vision', w: 15 }, { n: 'Execution', w: 15 },
      { n: 'Problem Solving', w: 15 }, { n: 'Communication', w: 10 },
      { n: 'Team Management', w: 10 }, { n: 'Org Understanding', w: 10 }, { n: 'Big Idea', w: 5 }] },
    { id: 'board', name: 'Board', weight: 25, code: '7788', criteria: [
      { n: 'Teamwork', w: 15 }, { n: 'Communication', w: 20 }, { n: 'Conflict', w: 15 },
      { n: 'Vision', w: 20 }, { n: 'Action Plan', w: 30 }] },
    { id: 'members', name: 'Members', weight: 25, code: '', criteria: [
      { n: 'Vision', w: 25 }, { n: 'Planning', w: 25 }, { n: 'Confidence', w: 15 },
      { n: 'Action Plan', w: 25 }, { n: 'Big Idea', w: 10 }] },
  ],
};

const card = (gid, base) => {
  const g = CFG.groups.find((x) => x.id === gid);
  const sc = {};
  for (let ci = 0; ci < CFG.candidates.length; ci++) sc[ci] = g.criteria.map(() => base);
  return sc;
};
const vid = (i) => `blobjudge${i}`.replace(/[^a-z0-9]/g, '');

fake.reset();
store._clearMemo();

section('Full election flow on Blob — setup');
let officer = null;
{
  const health = await fetch(`${BASE}/api?action=health`).then((r) => r.json());
  ok('health reports the blob store', health.store === 'blob', JSON.stringify(health));

  const r = await post({ action: 'create', cfg: CFG });
  ok('create succeeds', r.status === 200 && !!r.data.pid, JSON.stringify(r.data));
  officer = r.data.token;
  ok('PIN stripped from response', r.data.cfg.pin === undefined);
  ok('coded panel flagged', r.data.cfg.groups.find((g) => g.id === 'board').hasCode === true);
}

section('Secrets stay server-side');
{
  const { data } = await state(vid(1));
  const raw = JSON.stringify(data);
  ok('PIN absent from judge payload', !raw.includes('4821'));
  ok('panel code absent from judge payload', !raw.includes('7788'));
}

section('Toggles propagate immediately (no stale config)');
{
  let r = await post({ action: 'ballot', vid: vid(1), g: 'high', sc: card('high', 7) });
  ok('ballot refused while closed', r.status === 409);

  r = await post({ action: 'toggle', key: 'open', value: true }, officer);
  ok('officer opens scoring', r.status === 200 && r.data.cfg.open === true);

  /* The critical assertion: the very next read must see open=true. */
  const s = await state(vid(1));
  ok('judge sees scoring open on the next request', s.data.cfg.open === true);
  r = await post({ action: 'ballot', vid: vid(1), g: 'high', sc: card('high', 7) });
  ok('ballot now accepted', r.status === 200, JSON.stringify(r.data));

  r = await post({ action: 'toggle', key: 'open', value: false }, officer);
  ok('officer closes scoring', r.status === 200);
  r = await post({ action: 'ballot', vid: vid(2), g: 'high', sc: card('high', 7) });
  ok('closing takes effect immediately', r.status === 409);
  await post({ action: 'toggle', key: 'open', value: true }, officer);
}

section('Panel codes on Blob');
{
  let r = await post({ action: 'panel-unlock', gid: 'board', code: 'nope' });
  ok('wrong code rejected', r.status === 401);
  r = await post({ action: 'panel-unlock', gid: 'board', code: '7788' });
  ok('right code accepted', r.status === 200);
  const tok = r.data.token;
  r = await post({ action: 'ballot', vid: vid(3), g: 'board', sc: card('board', 6) });
  ok('coded panel needs the token', r.status === 401);
  r = await post({ action: 'ballot', vid: vid(3), g: 'board', sc: card('board', 6) }, tok);
  ok('token lets the ballot through', r.status === 200);
}

section('Many judges');
{
  const tok = (await post({ action: 'panel-unlock', gid: 'board', code: '7788' })).data.token;
  const plan = [['high', 8], ['board', 12], ['members', 20]];
  let i = 100, n = 0;
  for (const [gid, count] of plan) {
    for (let j = 0; j < count; j++, i++) {
      const g = CFG.groups.find((x) => x.id === gid);
      const sc = {};
      for (let ci = 0; ci < CFG.candidates.length; ci++) {
        sc[ci] = g.criteria.map((_, k) => Math.max(1, Math.min(10, 9 - ci + ((j + k) % 3) - 1)));
      }
      const r = await post({ action: 'ballot', vid: vid(i), g: gid, n: `Judge ${i}`, sc },
        gid === 'board' ? tok : undefined);
      if (r.status === 200) n++;
      else { ok(`judge ${i} accepted`, false, JSON.stringify(r.data)); break; }
    }
  }
  ok('all 40 ballots accepted', n === 40, `got ${n}`);

  const { data } = await state(null, officer);
  ok('officer sees every ballot', data.ballots.length === 42, `got ${data.ballots.length}`);
}

section('Reads stay cheap as the dashboard polls');
{
  const before = fake.stats.get;
  await state(null, officer);
  await state(null, officer);
  await state(null, officer);
  const perPoll = (fake.stats.get - before) / 3;
  /* Ballots are immutable and memoised, so a refresh should not refetch all 42
     of them. Allow a small constant for cfg/poll pointers. */
  ok('a dashboard refresh does not refetch every ballot', perPoll < 8,
    `${perPoll} blob reads per refresh`);
}

section('Revision replaces, never duplicates');
{
  const before = (await state(null, officer)).data.ballots.length;
  const r = await post({ action: 'ballot', vid: vid(100), g: 'high', n: 'Judge 100', sc: card('high', 10) });
  ok('revision accepted', r.status === 200);
  const after = (await state(null, officer)).data;
  ok('count unchanged', after.ballots.length === before, `${before} -> ${after.ballots.length}`);
  const mine = after.ballots.find((b) => b.vid === vid(100));
  ok('new scores are the ones stored', mine.sc[0].every((v) => v === 10),
    JSON.stringify(mine.sc[0]));
}

section('Editing setup preserves secrets on Blob');
{
  const blanked = JSON.parse(JSON.stringify(CFG));
  blanked.pin = '';
  blanked.groups.forEach((g) => { g.code = ''; });
  blanked.question = 'Edited on Blob';
  const r = await post({ action: 'update', cfg: blanked }, officer);
  ok('update accepted', r.status === 200);
  ok('title changed', r.data.cfg.question === 'Edited on Blob');
  ok('original PIN still valid', (await post({ action: 'officer-login', pin: '4821' })).status === 200);
  ok('panel code still enforced',
    (await post({ action: 'panel-unlock', gid: 'board', code: 'nope' })).status === 401);
  ok('original panel code still works',
    (await post({ action: 'panel-unlock', gid: 'board', code: '7788' })).status === 200);
}

section('Clear scorecards');
{
  const r = await post({ action: 'clear-ballots' }, officer);
  ok('clear reports a count', r.status === 200 && r.data.cleared === 42, JSON.stringify(r.data));
  const { data } = await state(null, officer);
  ok('no ballots remain', data.ballots.length === 0);
  ok('config survives', data.cfg.question === 'Edited on Blob');
}

section('No stale reads occurred anywhere in the run');
ok('fake never served a stale body', fake.stats.staleServed === 0,
  `staleServed=${fake.stats.staleServed}`);

server.close();
fake.uninstall();
console.log(`\n\x1b[1m${pass} passed, ${fail} failed\x1b[0m\n`);
process.exit(fail ? 1 : 0);
