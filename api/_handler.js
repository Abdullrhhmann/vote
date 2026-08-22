/* Election API — one handler, shared by the Vercel function and the local
   dev server so behaviour can't drift between them.

   Routes (all under /api):
     GET  ?action=state                     -> {pid, cfg, ballots, mine?}
     POST {action:'create'|'update', ...}   -> officer: write config      [officer token]
     POST {action:'officer-login', pin}     -> {token}
     POST {action:'panel-unlock', gid, code}-> {token}
     POST {action:'ballot', ...}            -> judge submits/revises own ballot
     POST {action:'toggle', key, value}     -> officer flips a switch     [officer token]
     POST {action:'clear-ballots'}          -> officer wipes ballots      [officer token]

   Security model: the browser is never trusted with the PIN or panel codes,
   and never writes a key directly. Ballots are keyed by a server-checked
   voter id, so one judge cannot overwrite another's scorecard. */

import {
  kvGet, kvSet, kvDelete, kvListEntries, kvDeletePrefix, storeConfigured, storeKind,
} from './_db.js';
import {
  issueToken, verifyToken, readSecrets, writeSecrets, splitConfig, publicView,
  getBearer, timingSafeEqual,
} from './_auth.js';

const K_ACTIVE = 'poll:active';
const MAX_BODY = 256 * 1024;

/* ---------- helpers ---------- */

function json(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  if (req.body !== undefined && req.body !== null) {
    // Vercel pre-parses JSON bodies.
    if (typeof req.body === 'object') return req.body;
    if (typeof req.body === 'string') {
      try { return JSON.parse(req.body); } catch { return {}; }
    }
  }
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY) throw Object.assign(new Error('Body too large'), { status: 413 });
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('Malformed JSON'), { status: 400 }); }
}

const isPlainObject = (o) => !!o && typeof o === 'object' && !Array.isArray(o);
const rid = (n) => {
  const A = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  for (let i = 0; i < n; i++) s += A[Math.floor(Math.random() * A.length)];
  return s;
};

async function activePid() {
  const raw = await kvGet(K_ACTIVE);
  if (!raw) return null;
  try { return JSON.parse(raw).pid || null; } catch { return null; }
}

async function loadCfg(pid) {
  if (!pid) return null;
  const raw = await kvGet(`cfg:${pid}`);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

/* Ballot keys: b:<pid>:<voterId>:<rev>  — highest rev per voter wins. */
async function loadBallots(pid) {
  const rows = await kvListEntries(`b:${pid}:`);
  const latest = new Map();
  for (const { k, v } of rows) {
    const p = k.split(':');
    const vid = p[2];
    const rev = parseInt(p[3], 10) || 0;
    if (!vid) continue;
    const cur = latest.get(vid);
    if (!cur || rev > cur.rev) latest.set(vid, { key: k, rev, raw: v });
  }
  const mod = await loadModeration(pid);
  const out = [];
  for (const [vid, { key, raw, rev }] of latest) {
    let v;
    try { v = JSON.parse(raw); } catch { continue; }
    if (!v || !v.sc) continue;
    out.push({
      vid, g: v.g, n: v.n || '', sc: v.sc, key, rev,
      status: statusOf(mod, vid, rev),
    });
  }
  return out;
}

/* ---------- moderation ----------
   Judges write b:<pid>:<vid>:<rev>. The officer's decisions live separately in
   mod:<pid>:<vid>, so a judge cannot approve their own scorecard by putting a
   status field in the ballot they submit.

   The decision records which revision it applied to. If a judge later revises,
   the rev moves on and the card falls back to pending — an approval should not
   silently carry over to scores nobody has looked at. */

const MOD_PREFIX = (pid) => `mod:${pid}:`;
const STATUSES = ['pending', 'approved', 'rejected'];

async function loadModeration(pid) {
  const rows = await kvListEntries(MOD_PREFIX(pid));
  const map = new Map();
  for (const { k, v } of rows) {
    const vid = k.slice(MOD_PREFIX(pid).length);
    if (!vid) continue;
    try {
      const d = JSON.parse(v);
      map.set(vid, { status: d.status, rev: d.rev });
    } catch { /* unreadable decision behaves as pending */ }
  }
  return map;
}

function statusOf(mod, vid, rev) {
  const d = mod.get(vid);
  if (!d) return 'pending';
  if (d.rev !== rev) return 'pending';               // revised since the decision
  return STATUSES.includes(d.status) ? d.status : 'pending';
}

const isCounted = (b) => b.status === 'approved';

/* ---------- validation ---------- */

const IMG_EXT = /\.(jpe?g|png|webp|gif|svg|avif)$/i;

/* A photo is either a file the officer dropped into public/candidates/ or an
   https URL. Anything that could smuggle a script or climb out of the folder is
   refused rather than silently rendered. */
function photoOk(raw) {
  const p = String(raw).trim();
  if (!p) return true;
  if (p.includes('..') || /[\x00-\x1f<>"'`\\]/.test(p)) return false;
  if (/^https:\/\//i.test(p)) return p.length <= 300;      // remote, extension may be absent
  if (/^[a-z][a-z0-9+.-]*:/i.test(p)) return false;        // any other scheme: javascript:, data:, http:
  if (p.startsWith('//')) return false;                    // protocol-relative
  return IMG_EXT.test(p);                                  // local file, must look like an image
}

/* Bare "amina.jpg" is the common case, so treat it as living in the photos
   folder. Anything already rooted or remote is left alone. */
function normalizePhoto(raw) {
  const p = String(raw ?? '').trim();
  if (!p) return '';
  if (/^https:\/\//i.test(p) || p.startsWith('/')) return p;
  return '/candidates/' + p.replace(/^candidates\//i, '');
}

function validateConfig(input, { pinOptional = false } = {}) {
  if (!isPlainObject(input)) return 'Bad configuration';

  const question = String(input.question ?? '').trim();
  if (!question) return 'Add a title';
  if (question.length > 120) return 'Title is too long';

  const candidates = Array.isArray(input.candidates)
    ? input.candidates.map((c) => String(c ?? '').trim()).filter(Boolean)
    : [];
  if (candidates.length < 2) return 'Add at least two candidates';
  if (candidates.length > 12) return '12 candidates is the max';

  const seats = parseInt(input.seats, 10);
  if (!(seats >= 1) || seats >= candidates.length) {
    return `Seats must be between 1 and ${candidates.length - 1}`;
  }

  if (input.photos !== undefined) {
    if (!Array.isArray(input.photos)) return 'Bad photo list';
    if (input.photos.length > 12) return 'Too many photos';
    for (const p of input.photos) {
      if (p === '' || p === null || p === undefined) continue;
      if (typeof p !== 'string') return 'Bad photo path';
      if (p.length > 300) return 'Photo path is too long';
      if (!photoOk(p)) return `"${p.slice(0, 40)}" is not a usable image path`;
    }
  }

  const pinStr = String(input.pin ?? '');
  // On an edit a blank PIN means "keep the existing one".
  if (!(pinOptional && pinStr === '') && !/^\d{4,8}$/.test(pinStr)) {
    return 'PIN must be 4–8 digits';
  }

  if (!Array.isArray(input.groups) || !input.groups.length) return 'Add at least one panel';
  if (input.groups.length > 8) return '8 panels is the max';

  const seenIds = new Set();
  for (const g of input.groups) {
    if (!isPlainObject(g)) return 'Bad panel';
    const name = String(g.name ?? '').trim();
    if (!name) return 'Every panel needs a name';
    const id = String(g.id ?? '').trim();
    if (id && seenIds.has(id)) return 'Duplicate panel id';
    if (id) seenIds.add(id);
    if (!(Number(g.weight) >= 0)) return `${name} needs a weight`;
    if (!Array.isArray(g.criteria) || !g.criteria.length) return `${name} has no criteria`;
    if (g.criteria.length > 40) return `${name} has too many criteria`;
    for (const c of g.criteria) {
      if (!isPlainObject(c)) return `${name} has a bad criterion`;
      if (!String(c.n ?? '').trim()) return `${name} has an unnamed criterion`;
      if (!(Number(c.w) > 0)) return `Every criterion in ${name} needs a weight`;
    }
  }
  const wsum = input.groups.reduce((s, g) => s + (Number(g.weight) || 0), 0);
  if (!(wsum > 0)) return 'Panel weights cannot all be zero';

  return null;
}

/* Normalise into exactly the shape the client expects to read back. */
function buildConfig(input, prev) {
  /* Blank names are dropped, so photos have to be filtered by the same test to
     stay aligned with the candidate they belong to. */
  const kept = input.candidates
    .map((c, i) => ({ name: String(c).trim(), photo: (input.photos || [])[i] }))
    .filter((c) => c.name);
  const candidates = kept.map((c) => c.name);
  const photos = kept.map((c) => normalizePhoto(c.photo));
  return {
    question: String(input.question).trim(),
    title: String(input.title ?? '').trim().slice(0, 160),
    candidates,
    photos,
    seats: parseInt(input.seats, 10),
    expected: Math.max(1, parseInt(input.expected, 10) || 60),
    pin: String(input.pin),
    groups: input.groups.map((g) => ({
      id: String(g.id ?? '').trim() || rid(4),
      name: String(g.name).trim().slice(0, 60) || 'Panel',
      weight: Number(g.weight) || 0,
      code: String(g.code ?? '').trim().slice(0, 12),
      criteria: g.criteria.map((c) => ({
        n: String(c.n).trim().slice(0, 80),
        w: Number(c.w),
      })),
    })),
    // Live switches survive a setup edit.
    open: prev ? !!prev.open : false,
    showResults: prev ? !!prev.showResults : false,
    allowChange: prev ? !!prev.allowChange : true,
    askName: prev ? !!prev.askName : true,
  };
}

/* A ballot must match the panel's criteria shape; anything else is rejected
   rather than silently stored and skewing averages. */
function validateBallot(cfg, gid, sc) {
  const g = cfg.groups.find((x) => x.id === gid);
  if (!g) return { error: 'Unknown panel' };
  if (!isPlainObject(sc)) return { error: 'Bad scorecard' };

  const clean = {};
  for (let ci = 0; ci < cfg.candidates.length; ci++) {
    const arr = sc[ci] ?? sc[String(ci)];
    if (arr === undefined) return { error: 'Score every candidate' };
    if (!Array.isArray(arr)) return { error: 'Bad scorecard' };
    const row = [];
    for (let k = 0; k < g.criteria.length; k++) {
      const v = arr[k];
      if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 10) {
        return { error: 'Score every criterion from 1 to 10' };
      }
      row.push(v);
    }
    clean[ci] = row;
  }
  return { clean };
}

/* ---------- token gate ---------- */

async function requireOfficer(req, pid) {
  const t = getBearer(req);
  if (!t || !verifyToken(t, pid, 'officer')) {
    throw Object.assign(new Error('Officer authentication required'), { status: 401 });
  }
}

/* ---------- main ---------- */

export default async function handler(req, res) {
  // Same-origin app; no cross-origin callers need this API.
  res.setHeader('Vary', 'Origin');

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    return res.end();
  }

  if (!storeConfigured()) {
    return json(res, 503, {
      error:
        'Storage not configured. In this Vercel project open Storage → Create, ' +
        'add a Blob store (set access to Private), then redeploy.',
      code: 'NO_DB',
    });
  }

  try {
    if (req.method === 'GET') return await handleGet(req, res);
    if (req.method === 'POST') return await handlePost(req, res);
    res.setHeader('Allow', 'GET, POST, OPTIONS');
    return json(res, 405, { error: 'Method not allowed' });
  } catch (e) {
    const status = e.status || (e.code === 'NO_DB' ? 503 : 500);
    if (status >= 500) console.error('[api] ', e);
    return json(res, status, { error: e.message || 'Server error' });
  }
}

async function handleGet(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const action = url.searchParams.get('action') || 'state';

  if (action === 'health') {
    return json(res, 200, { ok: true, db: storeConfigured(), store: storeKind() });
  }

  if (action !== 'state') return json(res, 400, { error: 'Unknown action' });

  const pid = await activePid();
  const full = await loadCfg(pid);
  if (!pid || !full) return json(res, 200, { pid: null, cfg: null, ballots: [] });

  // The stored row is already public; scrub defensively without recomputing
  // hasCode (see publicView).
  const publicCfg = publicView(full);
  const ballots = await loadBallots(pid);

  // Judges get standings only when the officer has published them; the
  // officer's own dashboard authenticates and gets everything.
  const token = getBearer(req);
  const isOfficer = token ? verifyToken(token, pid, 'officer') : false;

  const vid = String(url.searchParams.get('vid') || '');

  /* The officer reviews everything and needs each card's status. Judges are
     never told a card was rejected (the officer chose silent moderation), so
     status is stripped from anything a judge receives. */
  if (isOfficer) {
    return json(res, 200, {
      pid,
      cfg: publicCfg,
      ballots: ballots.map((b) => ({
        vid: b.vid, g: b.g, n: b.n, sc: b.sc, key: b.key, rev: b.rev, status: b.status,
      })),
      tallies: modCounts(ballots),
      officer: true,
    });
  }

  const approved = ballots.filter(isCounted).map((b) => ({
    vid: b.vid, g: b.g, n: b.n, sc: b.sc, key: b.key,
  }));

  if (publicCfg.showResults) {
    /* Published standings are built from approved cards only, so what a judge
       sees always matches the officer's numbers. This device's own card is
       included regardless so the judge can still review and revise it. */
    const own = vid && !approved.some((b) => b.vid === vid)
      ? ballots.filter((b) => b.vid === vid).map((b) => ({
          vid: b.vid, g: b.g, n: b.n, sc: b.sc, key: b.key, own: true,
        }))
      : [];
    return json(res, 200, {
      pid, cfg: publicCfg, ballots: approved.concat(own),
      total: approved.length, officer: false,
    });
  }

  // Not published: hand back only counts plus this device's own ballot, so a
  // judge cannot scrape the live tally from the network tab.
  const mineAll = ballots.find((b) => b.vid === vid) || null;
  const mine = mineAll
    ? { vid: mineAll.vid, g: mineAll.g, n: mineAll.n, sc: mineAll.sc, key: mineAll.key }
    : null;
  return json(res, 200, {
    pid,
    cfg: publicCfg,
    ballots: mine ? [mine] : [],
    counts: cfgCounts(publicCfg, approved),
    total: approved.length,
    officer: false,
  });
}

function cfgCounts(cfg, ballots) {
  const out = {};
  for (const g of cfg.groups) out[g.id] = 0;
  for (const b of ballots) if (out[b.g] !== undefined) out[b.g]++;
  return out;
}

function modCounts(ballots) {
  const t = { received: ballots.length, pending: 0, approved: 0, rejected: 0 };
  for (const b of ballots) t[b.status] = (t[b.status] || 0) + 1;
  return t;
}

async function handlePost(req, res) {
  const body = await readBody(req);
  const action = String(body.action || '');

  /* ---- create / update the election ---- */
  if (action === 'create' || action === 'update') {
    const existingPid = await activePid();

    if (action === 'update') {
      if (!existingPid) return json(res, 404, { error: 'No election to update' });
      await requireOfficer(req, existingPid);
    } else if (existingPid) {
      // Creating over a live election requires proving officer access first.
      await requireOfficer(req, existingPid);
    }

    // An update may omit the PIN to keep the existing one; a create may not.
    const err = validateConfig(body.cfg, { pinOptional: action === 'update' && !!existingPid });
    if (err) return json(res, 400, { error: err });

    const pid = action === 'update' && existingPid ? existingPid : (existingPid || rid(6));
    const prev = await loadCfg(pid);
    const full = buildConfig(body.cfg, prev);
    // Carry prior hasCode flags so a blank code field means "unchanged".
    if (prev) {
      const had = new Map((prev.groups || []).map((g) => [g.id, !!g.hasCode]));
      full.groups.forEach((g) => { if (!g.code && had.get(g.id)) g.hasCode = true; });
    }
    const { publicCfg, secrets } = splitConfig(full);

    /* A blank code or PIN on an edit means "leave it as it was" — merge rather
       than overwrite, so editing setup can't silently unlock panels. */
    const priorSecrets = await readSecrets(pid);
    const merged = {
      pin: secrets.pin || priorSecrets.pin,
      codes: { ...priorSecrets.codes },
    };
    for (const g of full.groups) {
      if (g.code) merged.codes[g.id] = g.code;
    }
    // Drop codes for panels that no longer exist.
    const liveIds = new Set(full.groups.map((g) => g.id));
    for (const id of Object.keys(merged.codes)) {
      if (!liveIds.has(id)) delete merged.codes[id];
    }
    // Reflect the merged reality back into the public flags.
    publicCfg.groups = publicCfg.groups.map((g) => ({ ...g, hasCode: !!merged.codes[g.id] }));

    await writeSecrets(pid, merged);
    await kvSet(`cfg:${pid}`, JSON.stringify(publicCfg));
    await kvSet(K_ACTIVE, JSON.stringify({ pid }));

    return json(res, 200, {
      pid,
      cfg: publicCfg,
      token: issueToken(pid, 'officer'),
    });
  }

  const pid = await activePid();
  if (!pid) return json(res, 404, { error: 'No election running' });
  const cfg = await loadCfg(pid);
  if (!cfg) return json(res, 404, { error: 'No election running' });

  /* ---- officer login ---- */
  if (action === 'officer-login') {
    const { pin } = await readSecrets(pid);
    if (!pin || !timingSafeEqual(String(body.pin ?? ''), pin)) {
      return json(res, 401, { error: 'Wrong PIN' });
    }
    return json(res, 200, { token: issueToken(pid, 'officer') });
  }

  /* ---- panel unlock ---- */
  if (action === 'panel-unlock') {
    const gid = String(body.gid || '');
    const g = cfg.groups.find((x) => x.id === gid);
    if (!g) return json(res, 404, { error: 'Unknown panel' });
    const { codes } = await readSecrets(pid);
    const want = codes[gid];
    if (!want) return json(res, 200, { token: issueToken(pid, `panel:${gid}`) });
    if (!timingSafeEqual(String(body.code ?? ''), want)) {
      return json(res, 401, { error: 'Wrong code for that panel' });
    }
    return json(res, 200, { token: issueToken(pid, `panel:${gid}`) });
  }

  /* ---- officer toggles ---- */
  if (action === 'toggle') {
    await requireOfficer(req, pid);
    const key = String(body.key || '');
    if (!['open', 'showResults', 'allowChange', 'askName'].includes(key)) {
      return json(res, 400, { error: 'Unknown setting' });
    }
    cfg[key] = !!body.value;
    await kvSet(`cfg:${pid}`, JSON.stringify(cfg));
    return json(res, 200, { cfg });
  }

  /* ---- officer clears ballots ---- */
  if (action === 'clear-ballots') {
    await requireOfficer(req, pid);
    const n = await kvDeletePrefix(`b:${pid}:`);
    // Decisions about deleted cards are meaningless; drop them together or a
    // future judge reusing a device id would inherit an old verdict.
    await kvDeletePrefix(MOD_PREFIX(pid));
    return json(res, 200, { cleared: n });
  }

  /* ---- officer approves or rejects one scorecard ---- */
  if (action === 'moderate') {
    await requireOfficer(req, pid);
    const vid = String(body.vid || '');
    const status = String(body.status || '');
    if (!STATUSES.includes(status)) return json(res, 400, { error: 'Unknown status' });

    const all = await loadBallots(pid);
    const b = all.find((x) => x.vid === vid);
    if (!b) return json(res, 404, { error: 'No such scorecard' });

    if (status === 'pending') await kvDelete(`${MOD_PREFIX(pid)}${vid}`);
    else await kvSet(`${MOD_PREFIX(pid)}${vid}`, JSON.stringify({ status, rev: b.rev }));

    const after = await loadBallots(pid);
    return json(res, 200, { ok: true, vid, status, tallies: modCounts(after) });
  }

  /* ---- officer decides on many at once ----
     Reviewing sixty cards one click at a time is its own source of mistakes, so
     the whole pending set (or a single panel's) can be settled in one call. */
  if (action === 'moderate-bulk') {
    await requireOfficer(req, pid);
    const status = String(body.status || '');
    if (!STATUSES.includes(status)) return json(res, 400, { error: 'Unknown status' });

    const scope = String(body.scope || 'pending');   // 'pending' | 'all'
    const gid = body.g ? String(body.g) : null;      // optional: one panel only

    const all = await loadBallots(pid);
    let targets = all;
    if (gid) targets = targets.filter((b) => b.g === gid);
    if (scope === 'pending') targets = targets.filter((b) => b.status === 'pending');

    for (const b of targets) {
      if (status === 'pending') await kvDelete(`${MOD_PREFIX(pid)}${b.vid}`);
      else await kvSet(`${MOD_PREFIX(pid)}${b.vid}`, JSON.stringify({ status, rev: b.rev }));
    }

    const after = await loadBallots(pid);
    return json(res, 200, { ok: true, changed: targets.length, tallies: modCounts(after) });
  }

  /* ---- judge submits ---- */
  if (action === 'ballot') {
    if (!cfg.open) return json(res, 409, { error: 'Scoring is closed' });

    const vid = String(body.vid || '');
    if (!/^[a-z0-9]{6,32}$/.test(vid)) return json(res, 400, { error: 'Bad voter id' });

    const gid = String(body.g || '');
    const group = cfg.groups.find((x) => x.id === gid);
    if (!group) return json(res, 404, { error: 'Unknown panel' });

    // A code-protected panel needs the unlock token for that same panel.
    if (group.hasCode) {
      const t = getBearer(req);
      if (!t || !verifyToken(t, pid, `panel:${gid}`)) {
        return json(res, 401, { error: 'That panel needs its access code' });
      }
    }

    const { error, clean } = validateBallot(cfg, gid, body.sc);
    if (error) return json(res, 400, { error });

    const existing = (await loadBallots(pid)).filter((b) => b.vid === vid);
    if (existing.length && !cfg.allowChange) {
      return json(res, 409, { error: 'Your scorecard is already submitted and locked' });
    }

    const rev = Date.now();
    const key = `b:${pid}:${vid}:${rev}`;
    await kvSet(key, JSON.stringify({
      g: gid,
      n: String(body.n ?? '').slice(0, 28),
      sc: clean,
    }));
    // Drop superseded revisions so the table doesn't grow per edit.
    for (const old of existing) {
      if (old.key !== key) await kvDelete(old.key);
    }

    return json(res, 200, { ok: true, key });
  }

  return json(res, 400, { error: 'Unknown action' });
}
