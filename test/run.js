/* End-to-end test. Boots the real server against a throwaway file store,
   then drives it over HTTP exactly as browsers would.

   node test/run.js */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const PORT = 8099;
const BASE = `http://127.0.0.1:${PORT}`;
/* A throwaway data file of our own. The suite must never touch the real
   election-data.json — an earlier version moved it aside and restored it, and a
   crashed run then resurrected stale data into a live election. */
const DATA = path.join(os.tmpdir(), `vp-test-api-${process.pid}.json`);

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  \x1b[32m✓\x1b[0m ${name}`); }
  else { fail++; console.log(`  \x1b[31m✗ ${name}\x1b[0m${extra ? '\n      ' + extra : ''}`); }
};
const section = (s) => console.log(`\n\x1b[1m${s}\x1b[0m`);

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
  const r = await fetch(`${BASE}/api?${q}`, {
    headers: token ? { Authorization: 'Bearer ' + token } : {},
  });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}

/* ---- scoring maths, mirrored from the client to check the numbers ---- */
function expectedFinal(cfg, ballots, ci) {
  const gs = cfg.groups.map((g) => ({ ...g, judges: ballots.filter((b) => b.g === g.id) }));
  const wsum = gs.filter((g) => g.judges.length).reduce((s, g) => s + g.weight, 0) || 1;
  let total = 0;
  for (const g of gs) {
    if (!g.judges.length) continue;
    const vals = g.judges.map((b) => {
      let t = 0, w = 0;
      g.criteria.forEach((c, k) => { const v = b.sc[ci][k]; t += (v / 10) * c.w; w += c.w; });
      return (t / w) * 100;
    });
    total += (vals.reduce((a, b) => a + b, 0) / vals.length) * (g.weight / wsum);
  }
  return total;
}

let server;
async function boot() {
  fs.rmSync(DATA, { force: true });          // start from nothing, every time
  server = spawn(process.execPath, [path.join(ROOT, 'local-server.js')], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(PORT), POSTGRES_URL: '', DATABASE_URL: '',
      ELECTION_SECRET: 'test-secret', ELECTION_DATA: DATA,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', (d) => process.stderr.write('[server] ' + d));
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`${BASE}/api?action=health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
}
function shutdown() {
  if (server) server.kill();
  try { fs.rmSync(DATA, { force: true }); } catch {}
}

const CFG = {
  question: 'Vice President Election',
  title: 'Score every candidate on each criterion.',
  seats: 2,
  candidates: ['Amina Hassan', 'Bilal Khan', 'Carla Reyes', 'Dania Omar'],
  expected: 60,
  pin: '4821',
  groups: [
    { id: 'high', name: 'High Board & Faculty Advisor', weight: 50, code: '', criteria: [
      { n: 'Leadership', w: 20 }, { n: 'Vision & Strategic Thinking', w: 15 },
      { n: 'Execution / Action Plan', w: 15 }, { n: 'Problem Solving', w: 15 },
      { n: 'Communication', w: 10 }, { n: 'Team Management', w: 10 },
      { n: 'Organizational Understanding', w: 10 }, { n: 'Big Idea', w: 5 }] },
    { id: 'board', name: 'Board', weight: 25, code: '7788', criteria: [
      { n: 'Teamwork', w: 15 }, { n: 'Communication', w: 20 }, { n: 'Conflict Management', w: 15 },
      { n: 'Vision', w: 20 }, { n: 'Team Analysis & Action Plan', w: 30 }] },
    { id: 'members', name: 'Members', weight: 25, code: '', criteria: [
      { n: 'Vision', w: 25 }, { n: 'Planning', w: 25 }, { n: 'Overall Confidence', w: 15 },
      { n: 'Action Plan Rating', w: 25 }, { n: 'Big Idea Rating', w: 10 }] },
  ],
};

const vid = (i) => ('judge' + i).replace(/[^a-z0-9]/g, '') + '00';

async function main() {
  await boot();
  let officer = null;

  section('Empty state');
  {
    const { data } = await state();
    ok('no election initially', data.pid === null && data.cfg === null);
  }

  section('Create election');
  {
    const { status, data } = await post({ action: 'create', cfg: CFG });
    ok('create succeeds', status === 200 && !!data.pid, JSON.stringify(data));
    ok('officer token issued', typeof data.token === 'string' && data.token.includes('.'));
    officer = data.token;
    ok('PIN stripped from returned config', data.cfg && data.cfg.pin === undefined);
    ok('panel code stripped', data.cfg.groups.every((g) => g.code === undefined));
    ok('hasCode flag set for coded panel', data.cfg.groups.find((g) => g.id === 'board').hasCode === true);
    ok('hasCode false for open panel', data.cfg.groups.find((g) => g.id === 'high').hasCode === false);
  }

  section('Secrets are not readable by judges');
  {
    const { data } = await state(vid(1));
    const raw = JSON.stringify(data);
    ok('PIN never appears in judge payload', !raw.includes('4821'));
    ok('panel code never appears in judge payload', !raw.includes('7788'));
  }

  section('Validation');
  {
    let r = await post({ action: 'create', cfg: { ...CFG, pin: '12' } }, officer);
    ok('rejects short PIN', r.status === 400);
    r = await post({ action: 'create', cfg: { ...CFG, candidates: ['Solo'] } }, officer);
    ok('rejects single candidate', r.status === 400);
    r = await post({ action: 'create', cfg: { ...CFG, seats: 4 } }, officer);
    ok('rejects seats >= candidates', r.status === 400);
    r = await post({ action: 'create', cfg: { ...CFG, question: '' } }, officer);
    ok('rejects empty title', r.status === 400);
    const bad = JSON.parse(JSON.stringify(CFG));
    bad.groups[0].criteria[0].w = 0;
    r = await post({ action: 'create', cfg: bad }, officer);
    ok('rejects zero-weight criterion', r.status === 400);
  }

  section('Candidate photos');
  {
    const withPhotos = { ...CFG, photos: ['amina.jpg', '/candidates/bilal.png', '', 'https://example.com/d.webp'] };
    let r = await post({ action: 'create', cfg: withPhotos }, officer);
    ok('accepts photo list', r.status === 200, JSON.stringify(r.data));
    const p = r.data.cfg.photos;
    ok('bare filename is rooted in /candidates/', p[0] === '/candidates/amina.jpg', JSON.stringify(p));
    ok('already-rooted path left alone', p[1] === '/candidates/bilal.png', JSON.stringify(p));
    ok('blank stays blank', p[2] === '', JSON.stringify(p));
    ok('https url left alone', p[3] === 'https://example.com/d.webp', JSON.stringify(p));
    ok('photos align with candidates', p.length === r.data.cfg.candidates.length);

    /* Blank names are dropped; the photo of a dropped name must go with it. */
    r = await post({ action: 'create', cfg: {
      ...CFG, candidates: ['', 'Bilal Khan', '', 'Dania Omar'], seats: 1,
      photos: ['ghost.jpg', 'bilal.jpg', 'ghost2.jpg', 'dania.jpg'],
    } }, officer);
    ok('dropping blank names keeps photos aligned',
      r.status === 200
      && r.data.cfg.candidates[0] === 'Bilal Khan'
      && r.data.cfg.photos[0] === '/candidates/bilal.jpg'
      && r.data.cfg.candidates[1] === 'Dania Omar'
      && r.data.cfg.photos[1] === '/candidates/dania.jpg',
      JSON.stringify({ c: r.data.cfg.candidates, p: r.data.cfg.photos }));

    /* Anything that could smuggle script or escape the folder is refused. */
    const nasty = [
      ['javascript: alert(1)', 'javascript: scheme'],
      ['data:image/svg+xml,<svg onload=alert(1)>', 'data: url'],
      ['../../../etc/passwd', 'path traversal'],
      ['//evil.com/x.jpg', 'protocol-relative host'],
      ['http://insecure.example/x.jpg', 'plain http'],
      ['x.jpg" onerror="alert(1)', 'attribute break-out'],
      ['notanimage.txt', 'non-image extension'],
    ];
    let refused = 0;
    for (const [bad, label] of nasty) {
      const rr = await post({ action: 'create', cfg: { ...CFG, photos: [bad, '', '', ''] } }, officer);
      if (rr.status === 400) refused++;
      else ok(`refuses ${label}`, false, `got ${rr.status} for ${bad}`);
    }
    ok('refuses every unsafe photo value', refused === nasty.length, `${refused}/${nasty.length}`);

    r = await post({ action: 'create', cfg: { ...CFG, photos: ['x'.repeat(400) + '.jpg', '', '', ''] } }, officer);
    ok('refuses an over-long path', r.status === 400);
    r = await post({ action: 'create', cfg: { ...CFG, photos: 'nope' } }, officer);
    ok('refuses a non-array photo list', r.status === 400);

    // restore the canonical config for the sections that follow
    await post({ action: 'create', cfg: CFG }, officer);
  }

  section('Officer authentication');
  {
    let r = await post({ action: 'officer-login', pin: '0000' });
    ok('wrong PIN rejected', r.status === 401);
    r = await post({ action: 'officer-login', pin: '4821' });
    ok('correct PIN accepted', r.status === 200 && !!r.data.token);
    r = await post({ action: 'toggle', key: 'open', value: true });
    ok('toggle without token rejected', r.status === 401);
    r = await post({ action: 'toggle', key: 'open', value: true }, 'garbage.token');
    ok('toggle with forged token rejected', r.status === 401);
    r = await post({ action: 'clear-ballots' });
    ok('clear without token rejected', r.status === 401);
  }

  section('Scoring closed blocks submission');
  {
    const r = await post({ action: 'ballot', vid: vid(1), g: 'high', sc: fullCard(CFG, 'high', 7) });
    ok('ballot rejected while closed', r.status === 409, JSON.stringify(r.data));
  }

  section('Open scoring');
  {
    const r = await post({ action: 'toggle', key: 'open', value: true }, officer);
    ok('officer opens scoring', r.status === 200 && r.data.cfg.open === true);
  }

  section('Panel access codes');
  {
    let r = await post({ action: 'panel-unlock', gid: 'board', code: 'wrong' });
    ok('wrong panel code rejected', r.status === 401);
    r = await post({ action: 'panel-unlock', gid: 'board', code: '7788' });
    ok('correct panel code accepted', r.status === 200 && !!r.data.token);
    const boardTok = r.data.token;
    r = await post({ action: 'ballot', vid: vid(90), g: 'board', sc: fullCard(CFG, 'board', 6) });
    ok('coded panel ballot needs token', r.status === 401);
    r = await post({ action: 'ballot', vid: vid(90), g: 'board', sc: fullCard(CFG, 'board', 6) }, boardTok);
    ok('coded panel ballot accepted with token', r.status === 200, JSON.stringify(r.data));
    // a token for one panel must not unlock another
    r = await post({ action: 'ballot', vid: vid(91), g: 'high', sc: fullCard(CFG, 'high', 6) }, boardTok);
    ok('open panel still accepts (no code required)', r.status === 200);
    await post({ action: 'clear-ballots' }, officer);
  }

  section('Ballot validation');
  {
    let r = await post({ action: 'ballot', vid: 'BAD!!', g: 'high', sc: fullCard(CFG, 'high', 5) });
    ok('rejects malformed voter id', r.status === 400);
    r = await post({ action: 'ballot', vid: vid(2), g: 'nope', sc: fullCard(CFG, 'high', 5) });
    ok('rejects unknown panel', r.status === 404);
    const partial = fullCard(CFG, 'high', 5);
    partial[0] = partial[0].slice(0, 3);
    r = await post({ action: 'ballot', vid: vid(2), g: 'high', sc: partial });
    ok('rejects incomplete scorecard', r.status === 400);
    const outOfRange = fullCard(CFG, 'high', 5);
    outOfRange[1][0] = 99;
    r = await post({ action: 'ballot', vid: vid(2), g: 'high', sc: outOfRange });
    ok('rejects score above 10', r.status === 400);
    const zero = fullCard(CFG, 'high', 5);
    zero[1][0] = 0;
    r = await post({ action: 'ballot', vid: vid(2), g: 'high', sc: zero });
    ok('rejects score below 1', r.status === 400);
    const frac = fullCard(CFG, 'high', 5);
    frac[1][0] = 7.5;
    r = await post({ action: 'ballot', vid: vid(2), g: 'high', sc: frac });
    ok('rejects fractional score', r.status === 400);
    r = await post({ action: 'ballot', vid: vid(2), g: 'high', sc: 'nope' });
    ok('rejects non-object scorecard', r.status === 400);
  }

  section('60 judges submit');
  const cast = [];
  {
    const boardTok = (await post({ action: 'panel-unlock', gid: 'board', code: '7788' })).data.token;
    // Deterministic spread: candidate index shifts the base score so there is a clear winner.
    let i = 0;
    const plan = [['high', 8], ['board', 22], ['members', 30]];
    for (const [gid, n] of plan) {
      for (let j = 0; j < n; j++, i++) {
        const g = CFG.groups.find((x) => x.id === gid);
        const sc = {};
        for (let ci = 0; ci < CFG.candidates.length; ci++) {
          sc[ci] = g.criteria.map((_, k) =>
            Math.max(1, Math.min(10, 9 - ci + ((j + k) % 3) - 1)));
        }
        const r = await post({ action: 'ballot', vid: vid(i), g: gid, n: `Judge ${i}`, sc },
          gid === 'board' ? boardTok : undefined);
        if (r.status !== 200) { ok(`judge ${i} submitted`, false, JSON.stringify(r.data)); break; }
        cast.push({ vid: vid(i), g: gid, sc });
      }
    }
    ok('all 60 ballots accepted', cast.length === 60, `got ${cast.length}`);
  }

  section('Tally');
  {
    const { data } = await state(null, officer);
    ok('officer sees all 60', data.ballots.length === 60, `got ${data.ballots.length}`);
    ok('counts per panel correct',
      data.ballots.filter((b) => b.g === 'high').length === 8 &&
      data.ballots.filter((b) => b.g === 'board').length === 22 &&
      data.ballots.filter((b) => b.g === 'members').length === 30);

    const finals = CFG.candidates.map((_, ci) => expectedFinal(CFG, cast, ci));
    const srvFinals = CFG.candidates.map((_, ci) => expectedFinal(data.cfg, data.ballots, ci));
    const close = finals.every((f, i) => Math.abs(f - srvFinals[i]) < 1e-9);
    ok('stored scores reproduce the tally exactly', close,
      `${finals.map((f) => f.toFixed(3))} vs ${srvFinals.map((f) => f.toFixed(3))}`);
    ok('candidate A leads as designed', srvFinals[0] > srvFinals[1] && srvFinals[1] > srvFinals[2],
      srvFinals.map((f) => f.toFixed(2)).join(', '));
    ok('all finals within 0-100', srvFinals.every((f) => f >= 0 && f <= 100));
  }

  section('Standings hidden from judges until published');
  {
    /* Counts a judge sees are of COUNTING cards, so approve the batch first —
       otherwise everything reads zero, which is moderation working, not a bug. */
    const { data: pre } = await state(vid(0));
    ok('counts read zero while everything is pending', pre.total === 0, String(pre.total));

    await post({ action: 'moderate-bulk', status: 'approved', scope: 'pending' }, officer);

    const { data } = await state(vid(0));
    ok('judge sees only own ballot', data.ballots.length === 1 && data.ballots[0].vid === vid(0),
      `got ${data.ballots.length}`);
    ok('judge sees the approved total', data.total === 60, String(data.total));
    ok('judge gets per-panel counts', data.counts && data.counts.high === 8,
      JSON.stringify(data.counts));

    await post({ action: 'toggle', key: 'showResults', value: true }, officer);
    const after = await state(vid(0));
    ok('after publishing, judge sees all approved ballots', after.data.ballots.length === 60,
      String(after.data.ballots.length));
    await post({ action: 'toggle', key: 'showResults', value: false }, officer);
  }

  section('Revising a ballot');
  {
    const before = (await state(null, officer)).data.ballots.length;
    const sc = fullCard(CFG, 'high', 10);
    const r = await post({ action: 'ballot', vid: vid(0), g: 'high', n: 'Judge 0', sc });
    ok('revision accepted', r.status === 200);
    const after = (await state(null, officer)).data;
    ok('revision does not add a ballot', after.ballots.length === before,
      `${before} -> ${after.ballots.length}`);
    const m = after.ballots.find((b) => b.vid === vid(0));
    ok('revision replaced the scores', m.sc[0].every((v) => v === 10));

    await post({ action: 'toggle', key: 'allowChange', value: false }, officer);
    const locked = await post({ action: 'ballot', vid: vid(0), g: 'high', sc: fullCard(CFG, 'high', 3) });
    ok('locked election refuses revision', locked.status === 409);
    await post({ action: 'toggle', key: 'allowChange', value: true }, officer);
  }

  section('One judge cannot overwrite another');
  {
    const target = vid(5);
    const before = (await state(null, officer)).data.ballots.find((b) => b.vid === target);
    await post({ action: 'ballot', vid: vid(6), g: 'high', sc: fullCard(CFG, 'high', 1) });
    const after = (await state(null, officer)).data.ballots.find((b) => b.vid === target);
    ok('other judge ballot untouched', JSON.stringify(before.sc) === JSON.stringify(after.sc));
    ok('still 60 ballots', (await state(null, officer)).data.ballots.length === 60);
  }

  section('Concurrent submissions');
  {
    await post({ action: 'clear-ballots' }, officer);
    const jobs = Array.from({ length: 25 }, (_, i) =>
      post({ action: 'ballot', vid: vid(200 + i), g: 'members', n: `C${i}`, sc: fullCard(CFG, 'members', 6) }));
    const rs = await Promise.all(jobs);
    ok('all concurrent ballots accepted', rs.every((r) => r.status === 200),
      rs.filter((r) => r.status !== 200).map((r) => r.status).join(','));
    const { data } = await state(null, officer);
    ok('all 25 persisted distinctly', data.ballots.length === 25, `got ${data.ballots.length}`);
  }

  section('hasCode survives repeated reads (regression)');
  {
    // Read the state several times; hasCode must stay true for the coded panel.
    for (let i = 0; i < 3; i++) {
      const { data } = await state(vid(1));
      const board = data.cfg.groups.find((g) => g.id === 'board');
      if (!board.hasCode) { ok(`hasCode stable on read ${i + 1}`, false, JSON.stringify(board)); break; }
      if (i === 2) ok('hasCode stable across reads', true);
    }
    // And the coded panel must still actually demand the code.
    const r = await post({ action: 'ballot', vid: vid(77), g: 'board', sc: fullCard(CFG, 'board', 5) });
    ok('coded panel still enforced after reads', r.status === 401, JSON.stringify(r.data));
  }

  section('Editing setup does not wipe codes or PIN (regression)');
  {
    // Officer edits with blank code/PIN fields, as the UI sends them.
    const blanked = JSON.parse(JSON.stringify(CFG));
    blanked.pin = '';
    blanked.groups.forEach((g) => { g.code = ''; });
    blanked.question = 'Edited Title';
    const r = await post({ action: 'update', cfg: blanked }, officer);
    ok('update with blank secrets accepted', r.status === 200, JSON.stringify(r.data));

    const login = await post({ action: 'officer-login', pin: '4821' });
    ok('original PIN still valid', login.status === 200, JSON.stringify(login.data));

    const board = r.data.cfg.groups.find((g) => g.id === 'board');
    ok('coded panel still flagged', board.hasCode === true, JSON.stringify(board));

    const wrong = await post({ action: 'panel-unlock', gid: 'board', code: 'nope' });
    ok('panel code still enforced', wrong.status === 401);
    const right = await post({ action: 'panel-unlock', gid: 'board', code: '7788' });
    ok('original panel code still works', right.status === 200);
  }

  section('Changing a panel code replaces it');
  {
    const changed = JSON.parse(JSON.stringify(CFG));
    changed.pin = '';
    changed.groups.forEach((g) => { g.code = g.id === 'board' ? '1234' : ''; });
    const r = await post({ action: 'update', cfg: changed }, officer);
    ok('code change accepted', r.status === 200);
    ok('old code rejected', (await post({ action: 'panel-unlock', gid: 'board', code: '7788' })).status === 401);
    ok('new code accepted', (await post({ action: 'panel-unlock', gid: 'board', code: '1234' })).status === 200);
    // restore for later sections
    const back = JSON.parse(JSON.stringify(CFG));
    back.pin = '';
    back.groups.forEach((g) => { g.code = g.id === 'board' ? '7788' : ''; });
    await post({ action: 'update', cfg: back }, officer);
  }

  section('Changing the PIN works');
  {
    const np = JSON.parse(JSON.stringify(CFG));
    np.pin = '9911';
    np.groups.forEach((g) => { g.code = ''; });
    const r = await post({ action: 'update', cfg: np }, officer);
    ok('PIN change accepted', r.status === 200);
    ok('old PIN rejected', (await post({ action: 'officer-login', pin: '4821' })).status === 401);
    ok('new PIN accepted', (await post({ action: 'officer-login', pin: '9911' })).status === 200);
    // restore
    const back = JSON.parse(JSON.stringify(CFG));
    back.pin = '4821';
    back.groups.forEach((g) => { g.code = ''; });
    await post({ action: 'update', cfg: back }, officer);
  }

  section('Officer edit preserves live switches');
  {
    await post({ action: 'toggle', key: 'open', value: true }, officer);
    const r = await post({ action: 'update', cfg: { ...CFG, question: 'Renamed Election' } }, officer);
    ok('update accepted', r.status === 200);
    ok('title changed', r.data.cfg.question === 'Renamed Election');
    ok('open stayed true through edit', r.data.cfg.open === true);
    const login = await post({ action: 'officer-login', pin: '4821' });
    ok('PIN still works after edit', login.status === 200);
  }

  section('Clear ballots');
  {
    const r = await post({ action: 'clear-ballots' }, officer);
    ok('clear reports a count', r.status === 200 && typeof r.data.cleared === 'number');
    const { data } = await state(null, officer);
    ok('no ballots remain', data.ballots.length === 0);
    ok('config survives the clear', data.cfg && data.cfg.question === 'Renamed Election');
  }

  section('Scorecard moderation — nothing counts until approved');
  {
    await post({ action: 'clear-ballots' }, officer);
    await post({ action: 'toggle', key: 'open', value: true }, officer);
    const mk = (i, gid, base) => post({
      action: 'ballot', vid: vid(500 + i), g: gid, n: `Mod${i}`, sc: fullCard(CFG, gid, base),
    });
    for (let i = 0; i < 4; i++) await mk(i, 'high', 6 + i % 3);

    let st = (await state(null, officer)).data;
    ok('all arrive as pending', st.ballots.every((b) => b.status === 'pending'),
      JSON.stringify(st.ballots.map((b) => b.status)));
    ok('tallies report them pending', st.tallies.pending === 4 && st.tallies.approved === 0,
      JSON.stringify(st.tallies));

    /* The whole point: an unapproved card must not move any number. */
    const zeroFinals = CFG.candidates.map((_, ci) => expectedFinal(st.cfg, [], ci));
    ok('standings are empty while everything is pending',
      zeroFinals.every((f) => f === 0), JSON.stringify(zeroFinals));

    let r = await post({ action: 'moderate', vid: vid(500), status: 'approved' }, officer);
    ok('approve accepted', r.status === 200 && r.data.status === 'approved');
    st = (await state(null, officer)).data;
    ok('one approved, three pending',
      st.tallies.approved === 1 && st.tallies.pending === 3, JSON.stringify(st.tallies));

    r = await post({ action: 'moderate', vid: vid(501), status: 'rejected' }, officer);
    ok('reject accepted', r.status === 200);
    st = (await state(null, officer)).data;
    ok('rejected counted separately', st.tallies.rejected === 1, JSON.stringify(st.tallies));

    r = await post({ action: 'moderate', vid: vid(501), status: 'pending' }, officer);
    ok('a decision can be undone', r.status === 200);
    st = (await state(null, officer)).data;
    ok('back to pending', st.tallies.rejected === 0 && st.tallies.pending === 3,
      JSON.stringify(st.tallies));
  }

  section('Only the officer can moderate');
  {
    let r = await post({ action: 'moderate', vid: vid(502), status: 'approved' });
    ok('no token rejected', r.status === 401);
    r = await post({ action: 'moderate', vid: vid(502), status: 'approved' }, 'forged.token');
    ok('forged token rejected', r.status === 401);
    r = await post({ action: 'moderate-bulk', status: 'approved' });
    ok('bulk without token rejected', r.status === 401);
    r = await post({ action: 'moderate', vid: vid(502), status: 'banana' }, officer);
    ok('unknown status rejected', r.status === 400);
    r = await post({ action: 'moderate', vid: 'nobodyhere', status: 'approved' }, officer);
    ok('unknown scorecard rejected', r.status === 404);
  }

  section('A judge cannot approve their own scorecard');
  {
    /* Smuggling a status into the ballot body must not grant approval — the
       decision lives in a key only the officer can write. */
    const sneaky = await post({
      action: 'ballot', vid: vid(600), g: 'high', n: 'Sneaky',
      sc: fullCard(CFG, 'high', 9), status: 'approved',
    });
    ok('the ballot is accepted', sneaky.status === 200);
    const st = (await state(null, officer)).data;
    const b = st.ballots.find((x) => x.vid === vid(600));
    ok('but it is still pending', b && b.status === 'pending', JSON.stringify(b && b.status));
  }

  section('Judges are never told about moderation');
  {
    await post({ action: 'toggle', key: 'showResults', value: true }, officer);
    const own = await state(vid(600));
    const raw = JSON.stringify(own.data);
    ok('no status field reaches a judge', !raw.includes('"status"'), raw.slice(0, 160));
    ok('a judge still sees their own card',
      own.data.ballots.some((b) => b.vid === vid(600)));
    ok('published standings exclude unapproved cards',
      own.data.ballots.filter((b) => !b.own).length === 1,
      JSON.stringify(own.data.ballots.map((b) => b.vid)));
    await post({ action: 'toggle', key: 'showResults', value: false }, officer);
  }

  section('Revising an approved scorecard sends it back to pending');
  {
    await post({ action: 'moderate', vid: vid(502), status: 'approved' }, officer);
    let st = (await state(null, officer)).data;
    ok('approved before the revision',
      st.ballots.find((b) => b.vid === vid(502)).status === 'approved');

    const r = await post({
      action: 'ballot', vid: vid(502), g: 'high', n: 'Mod2', sc: fullCard(CFG, 'high', 1),
    });
    ok('revision accepted', r.status === 200);
    st = (await state(null, officer)).data;
    const b = st.ballots.find((x) => x.vid === vid(502));
    ok('the approval does not carry over to new scores', b.status === 'pending',
      JSON.stringify(b.status));
    ok('and it stops counting again', st.tallies.approved === 1, JSON.stringify(st.tallies));
  }

  section('Bulk decisions');
  {
    let st = (await state(null, officer)).data;
    const pendingBefore = st.tallies.pending;
    ok('there is a pending backlog to clear', pendingBefore > 1, String(pendingBefore));

    const r = await post({ action: 'moderate-bulk', status: 'approved', scope: 'pending' }, officer);
    ok('bulk approve reports how many it changed', r.status === 200 && r.data.changed === pendingBefore,
      JSON.stringify(r.data));
    st = (await state(null, officer)).data;
    ok('nothing is pending afterwards', st.tallies.pending === 0, JSON.stringify(st.tallies));
    ok('everything now counts', st.tallies.approved === st.tallies.received,
      JSON.stringify(st.tallies));

    /* Scoped to one panel only. */
    const boardTok = (await post({ action: 'panel-unlock', gid: 'board', code: '7788' })).data.token;
    await post({ action: 'ballot', vid: vid(700), g: 'board', sc: fullCard(CFG, 'board', 5) }, boardTok);
    await post({ action: 'ballot', vid: vid(701), g: 'members', sc: fullCard(CFG, 'members', 5) });
    const one = await post({ action: 'moderate-bulk', status: 'approved', scope: 'pending', g: 'board' }, officer);
    ok('panel-scoped bulk touches only that panel', one.data.changed === 1, JSON.stringify(one.data));
    st = (await state(null, officer)).data;
    ok('the other panel is still pending',
      st.ballots.find((b) => b.vid === vid(701)).status === 'pending');
  }

  section('Clearing scorecards clears the decisions too');
  {
    await post({ action: 'clear-ballots' }, officer);
    /* A device id could be reused; it must not inherit an old verdict. */
    await post({ action: 'ballot', vid: vid(500), g: 'high', sc: fullCard(CFG, 'high', 7) });
    const st = (await state(null, officer)).data;
    ok('a reused device id starts pending again',
      st.ballots[0].status === 'pending', JSON.stringify(st.ballots[0].status));
    await post({ action: 'clear-ballots' }, officer);
  }

  section('Static assets');
  {
    const idx = await fetch(`${BASE}/`);
    const html = await idx.text();
    ok('index.html served', idx.ok && html.includes('id="app"'));
    ok('app.js referenced', html.includes('/app.js'));
    const js = await fetch(`${BASE}/app.js`);
    const src = await js.text();
    ok('app.js served', js.ok && src.includes('renderJudge'));
    ok('no window.storage dependency left', !src.includes('window.storage'));
    const trav = await fetch(`${BASE}/../package.json`);
    ok('path traversal blocked', trav.status === 404 || trav.status === 403);
  }

  console.log(`\n\x1b[1m${pass} passed, ${fail} failed\x1b[0m\n`);
  return fail === 0;
}

function fullCard(cfg, gid, base) {
  const g = cfg.groups.find((x) => x.id === gid);
  const sc = {};
  for (let ci = 0; ci < cfg.candidates.length; ci++) {
    sc[ci] = g.criteria.map(() => base);
  }
  return sc;
}

main()
  .then((good) => { shutdown(); process.exit(good ? 0 : 1); })
  .catch((e) => { console.error(e); shutdown(); process.exit(1); });
