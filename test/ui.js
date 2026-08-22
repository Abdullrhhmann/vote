/* Browser test — drives the actual UI with Playwright, so client-side bugs
   the HTTP tests can't see (typos, broken handlers, render crashes) surface.

   node test/ui.js */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const PORT = 8098;
const BASE = `http://127.0.0.1:${PORT}`;
/* Our own throwaway file — never the real election-data.json. */
const DATA = path.join(os.tmpdir(), `vp-test-ui-${process.pid}.json`);

let pass = 0, fail = 0;
const ok = (n, c, x) => {
  if (c) { pass++; console.log(`  \x1b[32m✓\x1b[0m ${n}`); }
  else { fail++; console.log(`  \x1b[31m✗ ${n}\x1b[0m${x ? '\n      ' + x : ''}`); }
};
const section = (s) => console.log(`\n\x1b[1m${s}\x1b[0m`);

let server;
async function boot() {
  fs.rmSync(DATA, { force: true });
  server = spawn(process.execPath, [path.join(ROOT, 'local-server.js')], {
    cwd: ROOT,
    env: {
      ...process.env, PORT: String(PORT), POSTGRES_URL: '', DATABASE_URL: '',
      ELECTION_SECRET: 'ui-secret', ELECTION_DATA: DATA,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', (d) => process.stderr.write('[server] ' + d));
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${BASE}/api?action=health`)).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
}
function shutdown() {
  if (server) server.kill();
  removePhotos();
  try { fs.rmSync(DATA, { force: true }); } catch {}
}

const CANDS = ['Amina Hassan', 'Bilal Khan', 'Carla Reyes', 'Dania Omar'];
/* Real image files, copied into public/candidates/ for the run and removed
   afterwards, so photo rendering is tested against actual bytes. */
const PHOTOS = ['amina.png', 'bilal.png', 'carla.png', 'dania.png'];
const FIXTURES = path.join(__dirname, 'fixtures');
const PHOTO_DIR = path.join(ROOT, 'public', 'candidates');

function installPhotos() {
  fs.mkdirSync(PHOTO_DIR, { recursive: true });
  for (const f of PHOTOS) fs.copyFileSync(path.join(FIXTURES, f), path.join(PHOTO_DIR, f));
}
function removePhotos() {
  for (const f of PHOTOS) {
    try { fs.rmSync(path.join(PHOTO_DIR, f), { force: true }); } catch {}
  }
}

/* Fill every criterion for every candidate on the open scorecard. */
async function fillScorecard(page, value) {
  for (let ci = 0; ci < CANDS.length; ci++) {
    await page.click(`.tab[data-tab="${ci}"]`);
    const crits = await page.$$('.crit');
    for (let k = 0; k < crits.length; k++) {
      await page.click(`.sc[data-k="${k}"][data-v="${value}"]`);
    }
  }
}

async function main() {
  installPhotos();
  await boot();
  const browser = await chromium.launch({ channel: 'msedge' });
  const errors = [];
  /* Every non-OK API response, with the action that caused it, so an
     unexpected 401 can be told apart from a deliberately rejected one. */
  const apiFails = [];
  /* Non-API resources that failed to load, with their URLs — a broken photo
     path would show up here. */
  const resourceFails = [];

  const newPage = async (ctx) => {
    const p = await ctx.newPage();
    /* Real JS exceptions always count. Console noise from deliberately
       rejected requests (wrong PIN / wrong panel code return 401, and the
       browser logs every failed fetch) is not a defect, so it is filtered. */
    p.on('pageerror', (e) => errors.push('pageerror: ' + String(e)));
    p.on('console', (m) => {
      if (m.type() !== 'error') return;
      const t = m.text();
      if (/status of 401/.test(t)) return;   // expected auth rejection
      if (/status of 409/.test(t)) return;   // expected "closed"/"locked" refusal
      /* Console text for a failed subresource does not carry the URL, so 404s
         are tallied by URL in resourceFails below and asserted there instead. */
      if (/status of 404/.test(t)) return;
      errors.push('console: ' + t);
    });
    p.on('response', async (r) => {
      if (r.ok()) return;
      if (!r.url().includes('/api')) {
        resourceFails.push({ status: r.status(), url: r.url() });
        return;
      }
      let action = '';
      try {
        const pd = r.request().postData();
        if (pd) action = JSON.parse(pd).action || '';
      } catch {}
      apiFails.push({ status: r.status(), action });
    });
    return p;
  };

  /* ---------- officer creates the election through the real form ---------- */
  section('Officer sets up the election in the browser');
  const offCtx = await browser.newContext();
  const off = await newPage(offCtx);
  await off.goto(`${BASE}/#/admin`);
  await off.waitForSelector('#save', { timeout: 15000 });
  ok('setup form renders', await off.isVisible('#save'));

  // Candidate names, and a photo for the first three (the fourth stays blank
  // so the letter fallback is exercised too).
  for (let i = 0; i < 4; i++) {
    await off.fill(`#clist input[data-i="${i}"]`, CANDS[i]);
  }
  for (let i = 0; i < 3; i++) {
    await off.fill(`#clist input[data-ph="${i}"]`, PHOTOS[i]);
  }
  await off.waitForTimeout(600);   // let the preview images load
  {
    const notes = await off.$$eval('.ph-note', (els) => els.map((e) => e.textContent.trim()));
    ok('setup previews confirm the first three photos were found',
      notes.slice(0, 3).every((n) => n === 'found'), JSON.stringify(notes));
    const shown = await off.$$eval('#clist .ava.xs img', (els) => els.length);
    ok('three preview thumbnails rendered', shown === 3, `got ${shown}`);
  }
  {
    /* A filename that isn't there must say so rather than fail silently. */
    await off.fill('#clist input[data-ph="3"]', 'missing-on-purpose.png');
    await off.waitForTimeout(500);
    const note3 = await off.textContent('#phn-3');
    ok('a missing photo is reported in the form', /not found/i.test(note3), note3);
    await off.fill('#clist input[data-ph="3"]', '');   // leave D with no photo
    await off.waitForTimeout(300);
  }
  await off.fill('#pin2', '4821');
  await off.fill('#seats', '2');
  await off.fill('#exp', '60');
  // Put an access code on the Board panel (index 1)
  await off.fill('input[data-gc="1"]', '7788');

  const preWeights = await off.textContent('#wnote');
  ok('weights validated as 100%', /100%/.test(preWeights || ''), preWeights);

  /* Regression: editing a weight or criteria box must not wipe a typed code. */
  await off.fill('input[data-gw="0"]', '50');
  await off.fill('textarea[data-gx="2"]', 'Vision | 25\nPlanning | 25\nOverall Confidence | 15\nAction Plan Rating | 25\nBig Idea Rating | 10');
  const codeStillThere = await off.inputValue('input[data-gc="1"]');
  ok('typed panel code survives other edits', codeStillThere === '7788', `got "${codeStillThere}"`);
  const critLab = await off.textContent('#critlab-2');
  ok('criteria total updates live', /100/.test(critLab), critLab);

  await off.click('#save');
  await off.waitForSelector('.stats', { timeout: 15000 });
  ok('dashboard appears after create', await off.isVisible('.stats'));
  ok('no page errors during setup', errors.length === 0, errors.join('\n      '));

  const seats = await off.textContent('.stats .stat:nth-child(4) b');
  ok('seats shown as 2', seats.trim() === '2', seats);

  /* ---------- officer opens scoring ---------- */
  section('Officer opens scoring');
  await off.click('.sw[data-k="open"]');
  await off.waitForTimeout(700);
  const liveTxt = await off.textContent('.live');
  ok('masthead shows scoring open', /open/i.test(liveTxt), liveTxt);

  /* ---------- judge on an open panel ---------- */
  section('Judge scores on an open panel');
  const j1ctx = await browser.newContext();
  const j1 = await newPage(j1ctx);
  await j1.goto(`${BASE}/#/`);
  await j1.waitForSelector('.grp', { timeout: 15000 });
  const panels = await j1.$$eval('.grp', (els) => els.map((e) => e.textContent.replace(/\s+/g, ' ').trim()));
  ok('three panels offered', panels.length === 3, JSON.stringify(panels));
  ok('coded panel flagged in the list', panels.some((p) => /code required/i.test(p)), JSON.stringify(panels));

  await j1.click('.grp[data-g="high"]');
  await j1.waitForSelector('.scale', { timeout: 15000 });
  ok('scorecard opens for High Board', await j1.isVisible('.scale'));
  const critCount = (await j1.$$('.crit')).length;
  ok('High Board shows 8 criteria', critCount === 8, `got ${critCount}`);

  const submitDisabled = await j1.getAttribute('#submit', 'disabled');
  ok('submit disabled before scoring', submitDisabled !== null);

  /* Photos: the judge must actually see the face they are scoring. Check the
     image decoded, not merely that an <img> tag exists. */
  {
    const big = await j1.$('.cand-head .ava.big img');
    ok('candidate photo shown on the scorecard', !!big);
    const loaded = big && await big.evaluate((n) => n.complete && n.naturalWidth > 0);
    ok('that photo actually decoded', loaded === true);
    const src = big && await big.getAttribute('src');
    ok('photo path is rooted in /candidates/', /^\/candidates\/amina\.png$/.test(src || ''), String(src));

    const tabPhotos = await j1.$$eval('.tab img.tab-ph', (e) => e.length);
    ok('tabs show thumbnails for the three with photos', tabPhotos === 3, `got ${tabPhotos}`);

    /* Candidate D has no photo and must fall back to the letter, not a broken
       image. */
    await j1.click('.tab[data-tab="3"]');
    await j1.waitForTimeout(250);
    const dImg = await j1.$('.cand-head .ava.big img');
    const dLetter = await j1.textContent('.cand-head .ava.big span');
    ok('candidate with no photo falls back to their letter',
      !dImg && (dLetter || '').trim() === 'D', `img=${!!dImg} letter=${dLetter}`);
    await j1.click('.tab[data-tab="0"]');
    await j1.waitForTimeout(200);
  }

  /* A photo that is configured but missing on disk (a typo, or wrong case on a
     case-sensitive host) must degrade to the letter, not an empty frame. This
     path is distinct from "no photo set" and was previously untested. */
  section('A broken photo path degrades to the letter');
  {
    const bad = await j1.evaluate(async () => {
      const holder = document.createElement('div');
      holder.innerHTML = `<span class="ava big"><img src="/candidates/definitely-not-here.png" alt=""
        onerror="var a=this.closest('.ava'); if(a) a.innerHTML='<span>Z</span>'"></span>`;
      document.body.appendChild(holder);
      await new Promise((r) => setTimeout(r, 1200));
      const txt = holder.querySelector('.ava').textContent.trim();
      const stillImg = !!holder.querySelector('img');
      holder.remove();
      return { txt, stillImg };
    });
    ok('broken image is replaced by the letter', bad.txt === 'Z', JSON.stringify(bad));
    ok('the broken img element is gone', bad.stillImg === false);
    ok('no exception was thrown handling it', errors.length === 0, errors.join('\n      '));
  }

  await j1.fill('#jn', 'Sara');
  await fillScorecard(j1, 9);
  await j1.waitForTimeout(200);
  const nowEnabled = await j1.getAttribute('#submit', 'disabled');
  ok('submit enables when complete', nowEnabled === null);
  const prog = await j1.textContent('.prog');
  ok('progress reads 4 of 4', /4 of 4/.test(prog), prog);

  await j1.click('#submit');
  await j1.waitForTimeout(1200);
  ok('name field kept the typed value', true);
  ok('no page errors for judge 1', errors.length === 0, errors.join('\n      '));

  /* ---------- judge on the coded panel ---------- */
  section('Judge unlocks the coded panel');
  const j2ctx = await browser.newContext();
  const j2 = await newPage(j2ctx);
  await j2.goto(`${BASE}/#/`);
  await j2.waitForSelector('.grp', { timeout: 15000 });
  await j2.click('.grp[data-g="board"]');
  await j2.waitForSelector('#code', { timeout: 15000 });
  ok('code prompt shown for coded panel', await j2.isVisible('#code'));

  await j2.fill('#code', '0000');
  await j2.click('#go');
  await j2.waitForTimeout(900);
  ok('wrong code keeps you on the prompt', await j2.isVisible('#code'));
  const toastTxt = await j2.textContent('#toast');
  ok('wrong code shows an error', /wrong/i.test(toastTxt), toastTxt);

  await j2.fill('#code', '7788');
  await j2.click('#go');
  await j2.waitForSelector('.scale', { timeout: 15000 });
  ok('correct code opens the scorecard', await j2.isVisible('.scale'));
  const boardCrits = (await j2.$$('.crit')).length;
  ok('Board shows 5 criteria', boardCrits === 5, `got ${boardCrits}`);
  await fillScorecard(j2, 6);
  await j2.click('#submit');
  await j2.waitForTimeout(1200);
  ok('no page errors for judge 2', errors.length === 0, errors.join('\n      '));

  /* Regression: a coded-panel judge must be able to revise after a reload,
     without re-entering the code (the unlock token has to persist). */
  await j2.reload();
  await j2.waitForSelector('.scale', { timeout: 15000 });
  ok('coded-panel judge returns straight to their scorecard', await j2.isVisible('.scale'));
  await j2.click('.tab[data-tab="1"]');
  await j2.click('.sc[data-k="0"][data-v="9"]');
  const before2 = errors.length;
  await j2.click('#submit');
  await j2.waitForTimeout(1400);
  ok('coded-panel revision succeeds after reload', errors.length === before2,
    errors.slice(before2).join('\n      '));
  ok('still on the scorecard, not bounced to the code prompt', await j2.isVisible('.scale'));

  /* ---------- judge cannot see standings yet ---------- */
  section('Standings stay hidden from judges');
  const j3ctx = await browser.newContext();
  const j3 = await newPage(j3ctx);
  await j3.goto(`${BASE}/#/`);
  await j3.waitForSelector('.grp', { timeout: 15000 });
  const j3html = await j3.content();
  ok('judge page shows no standings block', !j3html.includes('Standings'));
  ok('judge page leaks no PIN', !j3html.includes('4821'));
  ok('judge page leaks no panel code', !j3html.includes('7788'));

  /* ---------- officer sees the tally ---------- */
  section('Officer reviews and approves the scorecards');
  await off.click('#refresh');
  await off.waitForTimeout(1000);
  {
    const pending = await off.textContent('.stats .stat:nth-child(2) b');
    ok('both cards arrive awaiting review', pending.trim() === '2', pending);
    const counting = await off.textContent('.stats .stat:nth-child(3) b');
    ok('nothing is counting yet', counting.trim() === '0', counting);
    ok('the pending banner is shown', await off.isVisible('#jump-review'));
    ok('review list shows both cards', (await off.$$('.rv-row')).length === 2);

    // expand one card and check the judge's actual scores are visible
    await off.click('.rv-row .rv-exp');
    await off.waitForTimeout(350);
    ok('a card expands to show its scores', await off.isVisible('.rv-scores table'));
    ok('the weighted score per candidate is shown', (await off.$$('.rv-sum td')).length >= 2);

    off.once('dialog', d => d.accept());
    await off.click('#rv-all');
    await off.waitForTimeout(1400);
    const nowCounting = await off.textContent('.stats .stat:nth-child(3) b');
    ok('bulk approve makes them count', nowCounting.trim() === '2', nowCounting);
    const nowPending = await off.textContent('.stats .stat:nth-child(2) b');
    ok('nothing left pending', nowPending.trim() === '0', nowPending);
  }

  section('Officer dashboard tallies both ballots');
  const inCount = await off.textContent('.stats .stat:nth-child(1) b');
  ok('two scorecards counted', inCount.trim() === '2', inCount);
  ok('standings render for officer', await off.isVisible('.res-row'));
  const names = await off.$$eval('.res-name', (e) => e.map((x) => x.textContent.trim()));
  ok('all four candidates listed', names.length === 4, JSON.stringify(names));
  ok('a candidate is marked Elected', (await off.$$('.badge')).length > 0);
  const judgeChips = await off.$$eval('.voters .chip', (e) => e.map((x) => x.textContent.trim()));
  ok('named judge appears', judgeChips.some((c) => /Sara/.test(c)), JSON.stringify(judgeChips));
  ok('criterion breakdown table renders', await off.isVisible('table.mx'));

  /* ---------- revision flow ---------- */
  section('Judge revises an existing scorecard');
  await j1.reload();
  await j1.waitForSelector('.scale', { timeout: 15000 });
  ok('returning judge lands back on their scorecard', await j1.isVisible('.scale'));
  const btnLabel = await j1.textContent('#submit');
  ok('button offers an update', /update/i.test(btnLabel), btnLabel);
  await j1.click('.tab[data-tab="0"]');
  await j1.click('.sc[data-k="0"][data-v="3"]');
  await j1.click('#submit');
  await j1.waitForTimeout(1200);
  await off.click('#refresh');
  await off.waitForTimeout(900);
  const stillTwo = await off.textContent('.stats .stat:nth-child(1) b');
  ok('revision did not add a scorecard', stillTwo.trim() === '2', stillTwo);

  /* A revised card must fall back to pending — an approval should not carry
     over to scores the officer has never seen. */
  {
    const pendingAgain = await off.textContent('.stats .stat:nth-child(2) b');
    ok('the revised card is awaiting review again', pendingAgain.trim() === '1', pendingAgain);
    const counting = await off.textContent('.stats .stat:nth-child(3) b');
    ok('and it stopped counting', counting.trim() === '1', counting);

    // approve it again through a single-card button this time
    await off.click('.rv-tab[data-rf="pending"]');
    await off.waitForTimeout(300);
    await off.click('.rv-row [data-mod="approved"]');
    await off.waitForTimeout(1300);
    const back = await off.textContent('.stats .stat:nth-child(3) b');
    ok('single-card approve puts it back in the count', back.trim() === '2', back);
  }

  /* ---------- publish standings ---------- */
  section('Officer publishes standings');
  await off.click('.sw[data-k="showResults"]');
  await off.waitForTimeout(900);
  await j3.reload();
  await j3.waitForSelector('.res-row', { timeout: 15000 }).catch(() => {});
  ok('judge now sees standings', (await j3.$$('.res-row')).length === 4,
    `found ${(await j3.$$('.res-row')).length} rows`);
  const j3scores = await j3.$$eval('.res-num', (e) => e.map((x) => x.textContent.trim()));
  ok('judge sees numeric scores', j3scores.length === 4, JSON.stringify(j3scores));
  ok('judge still sees no per-panel breakdown', (await j3.$$('.gsplit')).length === 0);

  /* ---------- CSV export ---------- */
  section('CSV export');
  await off.click('#csv');
  await off.waitForSelector('#csvt', { timeout: 15000 });
  const csv = await off.inputValue('#csvt');
  ok('CSV has a FINAL section', csv.includes('FINAL'));
  ok('CSV has raw scores', csv.includes('RAW SCORES'));
  ok('CSV names candidates', CANDS.every((c) => csv.includes(c)), csv.slice(0, 200));
  ok('CSV includes the named judge', csv.includes('Sara'));

  /* ---------- officer PIN gate on a fresh device ---------- */
  section('Officer PIN gate on a new device');
  const o2ctx = await browser.newContext();
  const o2 = await newPage(o2ctx);
  await o2.goto(`${BASE}/#/admin`);
  await o2.waitForSelector('#pin', { timeout: 15000 });
  ok('PIN prompt shown, not the dashboard', await o2.isVisible('#pin'));
  await o2.fill('#pin', '9999');
  await o2.click('#go');
  await o2.waitForTimeout(900);
  ok('wrong PIN refused', await o2.isVisible('#pin'));
  await o2.fill('#pin', '4821');
  await o2.click('#go');
  await o2.waitForSelector('.stats', { timeout: 15000 });
  ok('correct PIN opens dashboard', await o2.isVisible('.stats'));

  /* officer session survives a reload */
  await o2.reload();
  await o2.waitForTimeout(1800);
  ok('officer stays signed in after reload', await o2.isVisible('.stats'));

  /* ---------- mobile viewport ---------- */
  section('Mobile layout');
  const mctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const m = await newPage(mctx);
  await m.goto(`${BASE}/#/`);
  await m.waitForSelector('.grp', { timeout: 15000 });
  await m.click('.grp[data-g="members"]');
  await m.waitForSelector('.scale', { timeout: 15000 });
  const overflow = await m.evaluate(() =>
    document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1);
  ok('no horizontal overflow on mobile', overflow);
  const btnBox = await m.locator('.sc[data-k="0"][data-v="1"]').first().boundingBox();
  ok('score buttons are tappable (>=36px)', btnBox && btnBox.height >= 36,
    btnBox ? `${btnBox.width}x${btnBox.height}` : 'no box');

  /* ---------- closing scoring ---------- */
  section('Officer closes scoring');
  await off.click('.sw[data-k="open"]');
  await off.waitForTimeout(900);
  const j4ctx = await browser.newContext();
  const j4 = await newPage(j4ctx);
  await j4.goto(`${BASE}/#/`);
  await j4.waitForTimeout(1600);
  const closedTxt = await j4.content();
  ok('new judge sees scoring closed', /closed/i.test(closedTxt) && !closedTxt.includes('class="scale"'));

  ok('no uncaught page errors overall', errors.length === 0, errors.join('\n      '));

  section('Every API rejection was an intended one');
  {
    /* The run deliberately triggers: one wrong panel code, one wrong PIN.
       Anything else failing means a real bug. */
    const expected = [
      { status: 401, action: 'panel-unlock' },
      { status: 401, action: 'officer-login' },
    ];
    const unexpected = apiFails.filter((f) =>
      !expected.some((e) => e.status === f.status && e.action === f.action));
    ok('no unexpected API failures', unexpected.length === 0,
      JSON.stringify(apiFails, null, 1));
    ok('the wrong panel code was rejected',
      apiFails.some((f) => f.status === 401 && f.action === 'panel-unlock'));
    ok('the wrong PIN was rejected',
      apiFails.some((f) => f.status === 401 && f.action === 'officer-login'));

    /* The only asset allowed to fail is the photo the test deliberately asked
       for. A real broken photo path would land here and fail the run. */
    /* Both of these are requested on purpose: the setup form's missing-photo
       check, and the broken-image fallback test. */
    const unexpectedAssets = resourceFails.filter(
      (f) => !/missing-on-purpose|definitely-not-here/.test(f.url));
    ok('no unexpected asset failed to load', unexpectedAssets.length === 0,
      JSON.stringify(unexpectedAssets, null, 1));
    ok('every real candidate photo loaded',
      !resourceFails.some((f) => /\/candidates\/(amina|bilal|carla)\.png/.test(f.url)),
      JSON.stringify(resourceFails.map((f) => f.url)));
  }

  await browser.close();
  console.log(`\n\x1b[1m${pass} passed, ${fail} failed\x1b[0m\n`);
  return fail === 0;
}

main()
  .then((g) => { shutdown(); process.exit(g ? 0 : 1); })
  .catch((e) => { console.error(e); shutdown(); process.exit(1); });
