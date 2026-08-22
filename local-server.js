/* Local dev server — serves public/ and routes /api to the same handler
   Vercel uses. Run:  npm run dev

   With POSTGRES_URL set it talks to the real database. Without one it falls
   back to a JSON file on disk (./election-data.json) so you can try the whole
   app before provisioning anything. */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = parseInt(process.env.PORT, 10) || 8080;
const PUBLIC = path.join(__dirname, 'public');

/* ---- file-backed fallback store, injected before the handler loads ----
   ELECTION_DATA lets the test suites point at their own throwaway file so they
   can never touch, move, or restore the real one. */
const DATA_FILE = process.env.ELECTION_DATA
  ? path.resolve(process.env.ELECTION_DATA)
  : path.join(__dirname, 'election-data.json');

if (!process.env.POSTGRES_URL && !process.env.DATABASE_URL) {
  const load = () => {
    try { return new Map(Object.entries(JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')))); }
    catch { return new Map(); }
  };
  const store = load();
  let writeQueue = Promise.resolve();
  const persist = () => {
    writeQueue = writeQueue.then(() =>
      fs.promises.writeFile(DATA_FILE, JSON.stringify(Object.fromEntries(store), null, 2))
        .catch((e) => console.error('persist failed:', e.message))
    );
    return writeQueue;
  };

  const esc = (p) => p;
  globalThis.__KV_OVERRIDE__ = {
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async set(k, v) { store.set(k, v); await persist(); return true; },
    async delete(k) { store.delete(k); await persist(); return true; },
    async listKeys(prefix) {
      return [...store.keys()].filter((k) => k.startsWith(esc(prefix))).sort();
    },
    async listEntries(prefix) {
      return [...store.entries()]
        .filter(([k]) => k.startsWith(esc(prefix)))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => ({ k, v }));
    },
    async deletePrefix(prefix) {
      const hit = [...store.keys()].filter((k) => k.startsWith(esc(prefix)));
      hit.forEach((k) => store.delete(k));
      await persist();
      return hit.length;
    },
  };
  process.env.ELECTION_SECRET = process.env.ELECTION_SECRET || 'local-dev-secret';
  console.log(`  dev mode — storing everything in ${path.basename(DATA_FILE)}`);
  console.log('  (delete that file to reset; production uses Vercel Blob)');
}

const { default: handler } = await import('./api/_handler.js');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const dirCache = new Map();
function safeReaddir(dir) {
  if (dirCache.has(dir)) return dirCache.get(dir);
  let names = null;
  try { names = fs.readdirSync(dir); } catch { names = null; }
  dirCache.set(dir, names);
  // Short TTL so newly dropped photos are picked up without a restart.
  setTimeout(() => dirCache.delete(dir), 1500);
  return names;
}

/* True when every path segment under PUBLIC matches on-disk casing exactly. */
function caseExact(file) {
  const rel = path.relative(PUBLIC, file);
  if (!rel || rel.startsWith('..')) return false;
  let dir = PUBLIC;
  for (const seg of rel.split(path.sep)) {
    const names = safeReaddir(dir);
    if (!names || !names.includes(seg)) return false;
    dir = path.join(dir, seg);
  }
  return true;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
    try {
      await handler(req, res);
    } catch (e) {
      console.error(e);
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'Server error' }));
      }
    }
    return;
  }

  // static files, index.html for the root
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.join(PUBLIC, path.normalize(rel).replace(/^([/\\])+/, ''));
  if (!file.startsWith(PUBLIC)) {
    res.statusCode = 403;
    return res.end('Forbidden');
  }
  /* Windows and macOS resolve filenames case-insensitively; Vercel's Linux
     hosts do not. Without this check a photo named ahmed.jpeg would load
     locally when the config asks for Ahmed.jpeg, and then 404 in production —
     so the mismatch is treated as a miss here too, and named explicitly. */
  if (!caseExact(file)) {
    const dir = path.dirname(file);
    const want = path.basename(file);
    const actual = (safeReaddir(dir) || []).find((n) => n.toLowerCase() === want.toLowerCase());
    console.log(`  404 ${rel}`);
    if (actual) {
      console.log(`      the file on disk is "${actual}" — case must match exactly.`);
      console.log('      Linux (Vercel) is case-sensitive, Windows is not.');
    }
    res.statusCode = 404;
    res.setHeader('Content-Type', 'text/plain');
    return res.end('Not found');
  }

  fs.readFile(file, (err, buf) => {
    if (err) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'text/plain');
      return res.end('Not found');
    }
    res.setHeader('Content-Type', MIME[path.extname(file).toLowerCase()] || 'application/octet-stream');
    res.setHeader('Cache-Control', 'no-store');
    res.end(buf);
  });
});

function banner(port) {
  const nets = os.networkInterfaces();
  const lan = Object.values(nets).flat()
    .filter((n) => n && n.family === 'IPv4' && !n.internal)
    .map((n) => n.address);
  console.log('');
  console.log('  Scoring panel running');
  console.log(`  Judges:   http://localhost:${port}/`);
  console.log(`  Officer:  http://localhost:${port}/#/admin`);
  lan.forEach((ip) => console.log(`  On LAN:   http://${ip}:${port}/`));
  console.log('');
  console.log('  Ctrl+C to stop');
  console.log('');
}

/* A busy port is the most common way to start this and normally means a copy is
   already running. Say so plainly and move to the next free port rather than
   throwing an unhandled 'error' event and a stack trace. */
let attempt = 0;
const MAX_ATTEMPTS = 10;

server.on('error', (e) => {
  if (e.code !== 'EADDRINUSE') {
    console.error(`\n  Could not start: ${e.message}\n`);
    process.exit(1);
  }
  const busy = PORT + attempt;
  attempt++;
  if (attempt > MAX_ATTEMPTS) {
    console.error(`\n  Ports ${PORT}-${busy} are all in use. Free one, or pick another:`);
    console.error('    PORT=9000 npm run dev\n');
    process.exit(1);
  }
  const next = PORT + attempt;
  if (attempt === 1) {
    console.log(`\n  Port ${busy} is already in use — is the scoring panel already running?`);
    console.log(`  Open http://localhost:${busy}/ to check, or press Ctrl+C in that terminal.`);
    console.log(`\n  Trying port ${next} instead…`);
  }
  server.listen(next);
});

server.listen(PORT, () => banner(server.address().port));
