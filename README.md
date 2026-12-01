<p align="center"><img src=".github/preview.png" alt="vote" width="100%"></p>

# VP Election — Scoring Panel

**Live demo:** https://vote-scoring.pages.dev (officer PIN `2468`, panel codes `1111` and `2222`; anyone can reset it).


Weighted panel scoring for a Vice President election. Judges score every
candidate on their panel's rubric from a phone; the returning officer watches
live standings and exports the result.

Everything runs on Vercel — the page, the API, and the database. There is no
server to run during the election.

---

## Deploy to Vercel

### 1. Push this folder to GitHub

```bash
cd vote
git init
git add .
git commit -m "VP election scoring panel"
git branch -M main
git remote add origin https://github.com/<you>/vp-election.git
git push -u origin main
```

### 2. Import it on Vercel

1. Go to [vercel.com/new](https://vercel.com/new) and pick the repo.
2. Leave every build setting at its default — there is no build step.
3. Click **Deploy**.

The first deploy will load, then say the database isn't configured. That's
expected — do step 3.

### 3. Attach storage (free, no database)

1. In the project, open the **Storage** tab.
2. **Create Database → Blob** → **Continue** → set access to **Private** →
   **Create**.
3. When asked, connect it to this project (all environments).
4. Open **Deployments**, and on the newest one choose **⋯ → Redeploy**.

That's the whole setup — no database, no SQL, no third-party account, and
nothing to copy. Vercel adds the credentials to the project itself.

> **Set access to Private.** A private store means ballots and the officer PIN
> can only be read by this app's own functions, never by URL.

Postgres also works if you'd rather use it — attach a Postgres/Neon store
instead and the app detects it automatically, no code change. Blob is simpler
to set up; Postgres reads the whole tally in a single query, so it scales
further. Either is comfortably fine at the scale of one election.

### 4. Add the candidate photos

Drop the images into `public/candidates/` and commit them:

```bash
cp ~/Desktop/amina.jpg public/candidates/
git add public/candidates && git commit -m "candidate photos" && git push
```

Square-ish, around 400×400, under ~200 KB each. jpg, png, webp, gif and svg all
work. You'll type each filename in the setup form in the next step, and a
preview appears immediately so a typo is obvious. Leaving one blank shows that
candidate's letter (A, B, C…) instead, which looks intentional rather than
broken.

### 5. Set up the election

1. Visit `https://<your-project>.vercel.app/#/admin`.
2. Type the four candidate names and their photo filenames, choose an officer
   PIN, press **Create election**. The three panels and all 18 criteria are
   pre-filled.
3. Flip **Scoring open** when you're ready for judges.
4. Send judges the plain link: `https://<your-project>.vercel.app`
   (**Copy judge link** on the dashboard puts it on your clipboard.)

---

## Running the election

**Judges** open the link, pick their panel, score each candidate 1–10 on every
criterion, and submit. Submit stays disabled until every criterion for every
candidate has a score, so partial cards can't skew the maths.

**You**, on `#/admin`:

| Control | Effect |
| --- | --- |
| Scoring open | Judges can submit and revise. Off = nobody can score. |
| Show standings to judges | Off, only you see the numbers. |
| Allow revising a scorecard | Off, a scorecard locks once submitted. |
| Ask for judge name | Optional name field on the scorecard. |

The dashboard refreshes every 5 seconds, judges every 15.

### How the score is worked out

Each judge's score for a candidate is a weighted average of their panel's
criteria, normalised to 0–100. A panel's score is the mean across its judges.
The final score blends the panels by weight — High Board 50%, Board 25%,
Members 25%.

If a panel hasn't submitted anything yet, its weight is redistributed across
the panels that have, and the standings say so. That keeps early numbers
meaningful, but they move as more panels report.

The top *N* candidates by final score are marked **Elected** (`Seats`, default
2). If the seat boundary is a dead heat within 0.1, both are flagged **Tied**
and you'll need a tiebreak — the app won't invent a winner.

**Export CSV** gives you the finals plus every individual criterion score.

---

## Access control

The officer PIN and any panel access codes are held server-side only. They are
never included in what the browser receives, so a judge who opens dev tools
cannot read them — the server checks the code and returns a signed token.

Ballots are keyed by a per-device id, so one judge cannot overwrite another's
scorecard, and the server rejects any ballot that doesn't match the panel's
rubric.

Two caveats worth knowing:

- **Identity is per-device, not per-person.** A judge who clears their browser
  data or switches phones gets a new id and can submit again. For a club
  election that's fine; for anything contested, put an access code on each
  panel and hand it out in the room.
- **Anyone with the link can reach a panel that has no code.** Add codes if the
  link might travel further than the room.

---

## Local development

```bash
npm install
npm run dev      # http://localhost:8080
```

With no store configured, it keeps everything in `election-data.json` so you can
try the whole app offline. Delete that file to reset.

### Tests

```bash
npm test           # 86 API tests
npm run test:blob  # 56 tests of the Vercel Blob driver + full flow on Blob
npm run test:pg    # 21 tests against a real Postgres engine (PGlite)
npm run test:ui    # 66 browser tests (Playwright, drives the real UI)
npm run test:all   # all 229
```

`npm run test:ui` needs a Chromium-based browser; it uses the installed Edge by
default.

`test:blob` runs against a fake that reproduces Blob's documented behaviour,
including the CDN read cache. Blob serves reads through a CDN, so overwriting a
pathname can take up to 60 seconds to propagate. Config and the active-poll
pointer are therefore read with `useCache: false` — without that, flipping
**Scoring open** would not reach judges promptly. The test suite fails loudly if
that ever regresses.

---

## Files

| Path | Role |
| --- | --- |
| `public/index.html` | Page shell and all styling |
| `public/app.js` | The whole UI — judge scorecard and officer dashboard |
| `public/candidates/` | Candidate photos you drop in |
| `api/index.js` | Vercel entry point |
| `api/_handler.js` | Every API route, validation, and auth checks |
| `api/_db.js` | Picks a storage driver; one key/value interface |
| `api/_store-blob.js` | Vercel Blob driver (the default) |
| `api/_store-postgres.js` | Postgres driver, if you attach one instead |
| `api/_auth.js` | Token signing, secret storage, config scrubbing |
| `local-server.js` | Dev server only — not used in production |
| `vp-election-scoring.html` | The original single-file version, kept for reference |

## Resetting between elections

**Clear all scorecards** on the dashboard wipes ballots but keeps the setup.
To start a completely different election, clear the scorecards and then use
**Edit setup**.

## Deploy on Cloudflare Pages

The same handler also runs as a Cloudflare Pages Function (`functions/api/[[path]].js`), with a
D1 table as the key/value store. One-time setup:

```bash
npx wrangler d1 create vote          # put the id in wrangler.toml
npx wrangler d1 execute vote --remote --command \
  "CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)"
openssl rand -hex 32 | npx wrangler pages secret put ELECTION_SECRET --project-name vote-scoring
```

Deploy with `npx wrangler pages deploy`.
