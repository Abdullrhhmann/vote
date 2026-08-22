/* Secrets never travel to the browser.

   The public config row (cfg:<pid>) is stored with pin and group codes
   stripped. The real values live in secret:<pid>, which no public endpoint
   ever returns. Judges and officers prove knowledge of a code by POSTing it;
   the server compares and hands back an opaque token. */

import crypto from 'node:crypto';
import { kvGet, kvSet } from './_db.js';

const SECRET_KEY = (pid) => `secret:${pid}`;

/* Server-side signing key. Derived from the DB connection string so it is
   stable across deploys and instances without extra configuration, and is
   never itself exposed. */
function signingKey() {
  const seed =
    process.env.ELECTION_SECRET ||
    process.env.POSTGRES_URL ||
    process.env.DATABASE_URL ||
    'dev-only-insecure-seed';
  return crypto.createHash('sha256').update(String(seed)).digest();
}

export function timingSafeEqual(a, b) {
  const A = Buffer.from(String(a ?? ''), 'utf8');
  const B = Buffer.from(String(b ?? ''), 'utf8');
  if (A.length !== B.length) {
    // Still burn a comparison so length isn't leaked by timing alone.
    crypto.timingSafeEqual(A, A);
    return false;
  }
  return crypto.timingSafeEqual(A, B);
}

/* token = base64url(payload).hmac — payload is {pid, scope, exp} */
export function issueToken(pid, scope, ttlSeconds = 12 * 3600) {
  const payload = JSON.stringify({
    pid,
    scope,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  });
  const body = Buffer.from(payload, 'utf8').toString('base64url');
  const mac = crypto
    .createHmac('sha256', signingKey())
    .update(body)
    .digest('base64url');
  return `${body}.${mac}`;
}

export function verifyToken(token, pid, scope) {
  if (typeof token !== 'string' || !token.includes('.')) return false;
  const [body, mac] = token.split('.', 2);
  if (!body || !mac) return false;
  const expect = crypto
    .createHmac('sha256', signingKey())
    .update(body)
    .digest('base64url');
  if (!timingSafeEqual(mac, expect)) return false;
  let p;
  try {
    p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return false;
  }
  if (p.pid !== pid) return false;
  if (p.scope !== scope) return false;
  if (typeof p.exp !== 'number' || p.exp < Math.floor(Date.now() / 1000)) return false;
  return true;
}

export async function readSecrets(pid) {
  const raw = await kvGet(SECRET_KEY(pid));
  if (!raw) return { pin: '', codes: {} };
  try {
    const s = JSON.parse(raw);
    return { pin: s.pin || '', codes: s.codes || {} };
  } catch {
    return { pin: '', codes: {} };
  }
}

export async function writeSecrets(pid, { pin, codes }) {
  return kvSet(SECRET_KEY(pid), JSON.stringify({ pin: pin || '', codes: codes || {} }));
}

/* Split a FULL config (one that still carries pin/codes) into the public part
   and the secret part. Only call this on officer input, never on a stored
   cfg: row — that row is already public and has no code fields left, so
   re-splitting it would recompute hasCode as false and unlock coded panels. */
export function splitConfig(cfg) {
  const codes = {};
  const groups = (cfg.groups || []).map((g) => {
    const { code, hasCode, ...rest } = g;
    if (code) codes[g.id] = String(code);
    // hasCode lets the UI show the lock and prompt without knowing the code.
    // A blank code on an edit means "leave the existing code alone", so the
    // prior hasCode is carried forward.
    const has = code ? true : !!hasCode;
    return { ...rest, hasCode: has };
  });
  const { pin, ...restCfg } = cfg;
  return {
    publicCfg: { ...restCfg, groups },
    secrets: { pin: pin ? String(pin) : '', codes },
  };
}

/* Defensive scrub for anything read back out of storage and sent to a
   browser. Idempotent, and never touches hasCode. */
export function publicView(cfg) {
  if (!cfg) return cfg;
  const { pin, ...rest } = cfg;
  return {
    ...rest,
    groups: (cfg.groups || []).map(({ code, ...g }) => ({ ...g, hasCode: !!g.hasCode })),
  };
}

export function getBearer(req) {
  const h = req.headers?.authorization || req.headers?.Authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(String(h));
  return m ? m[1].trim() : null;
}
