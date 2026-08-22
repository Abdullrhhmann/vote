/* Vercel Blob storage driver.

   Implements the same tiny key/value interface as the Postgres driver, so the
   rest of the app is unaware of which one is in use.

   Two Blob behaviours shape this file:

   1. Reads are served through Vercel's CDN. Overwriting a pathname can take up
      to 60 seconds to propagate (the default cacheControlMaxAge is a month).
      Any key the officer can change — cfg:, poll:active, secret: — is
      therefore read with `useCache: false`, which is documented to serve from
      origin and guarantee the latest write. Without this, flipping "Scoring
      open" would not reach judges promptly.

   2. Ballot keys embed a revision (b:<pid>:<vid>:<rev>) and are never
      overwritten, so they are safe to read from cache and to memoise for the
      lifetime of a warm instance. That keeps a dashboard refresh at one list()
      call plus a fetch for genuinely new ballots, rather than one fetch per
      ballot every time.

   The store must be created with access: Private, so nothing is reachable by
   URL without credentials. */

const MEMO_CAP = 5000;

/* key -> value, only ever populated for immutable (ballot) keys */
const memo = new Map();

let _sdk = null;

/* The SDK is imported lazily so a Postgres-only or local deployment never
   needs the dependency present. Tests inject a fake through the global. */
async function sdk() {
  if (globalThis.__BLOB_SDK__) return globalThis.__BLOB_SDK__;
  if (_sdk) return _sdk;
  _sdk = await import('@vercel/blob');
  return _sdk;
}

/* Blob pathnames may not begin with a slash and our keys contain ':', which is
   legal. Kept as an explicit hook in case that ever needs escaping. */
const pathOf = (key) => key;

/* Only ballots are write-once; everything else can be rewritten in place. */
const isImmutable = (key) => key.startsWith('b:');

function remember(key, value) {
  if (!isImmutable(key)) return;
  if (memo.size >= MEMO_CAP) memo.clear();
  memo.set(key, value);
}

async function readBlob(key) {
  const { get } = await sdk();
  const immutable = isImmutable(key);
  const res = await get(pathOf(key), {
    access: 'private',
    // Mutable keys must never come from cache; see note 1 above.
    useCache: immutable,
  });
  if (!res || res.statusCode !== 200 || !res.stream) return null;
  return new Response(res.stream).text();
}

export const kind = 'blob';

export async function get(key) {
  if (isImmutable(key) && memo.has(key)) return memo.get(key);
  const text = await readBlob(key);
  if (text !== null) remember(key, text);
  return text;
}

export async function set(key, value) {
  const { put } = await sdk();
  await put(pathOf(key), value, {
    access: 'private',
    allowOverwrite: true,
    contentType: 'application/json',
    addRandomSuffix: false,
    // 60s is the floor Blob allows. Immutable ballots could cache far longer,
    // but the value only matters on the cached read path, and a low ceiling
    // limits the damage if a key ever becomes mutable.
    cacheControlMaxAge: 60,
  });
  remember(key, value);
  return true;
}

export async function del(key) {
  const { del: blobDel } = await sdk();
  await blobDel(pathOf(key));
  memo.delete(key);
  return true;
}

/* list() is paginated; walk every page so a large election isn't truncated. */
async function allBlobs(prefix) {
  const { list } = await sdk();
  const out = [];
  let cursor;
  do {
    const page = await list({ prefix: pathOf(prefix), limit: 1000, cursor });
    for (const b of page.blobs || []) out.push(b);
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return out;
}

export async function listKeys(prefix) {
  const blobs = await allBlobs(prefix);
  return blobs.map((b) => b.pathname).sort();
}

export async function listEntries(prefix) {
  const keys = await listKeys(prefix);
  /* Fetch the ones we haven't seen before, in parallel but bounded so a big
     election doesn't open 200 sockets at once. */
  const missing = keys.filter((k) => !(isImmutable(k) && memo.has(k)));
  const CHUNK = 12;
  for (let i = 0; i < missing.length; i += CHUNK) {
    await Promise.all(missing.slice(i, i + CHUNK).map(async (k) => {
      const text = await readBlob(k);
      if (text !== null) remember(k, text);
      else memo.delete(k);
    }));
  }
  const out = [];
  for (const k of keys) {
    let v = isImmutable(k) ? memo.get(k) : await readBlob(k);
    if (v === undefined || v === null) continue;
    out.push({ k, v });
  }
  return out;
}

export async function deletePrefix(prefix) {
  const keys = await listKeys(prefix);
  if (!keys.length) return 0;
  const { del: blobDel } = await sdk();
  const CHUNK = 100;                       // del() accepts arrays
  for (let i = 0; i < keys.length; i += CHUNK) {
    const batch = keys.slice(i, i + CHUNK);
    await blobDel(batch.map(pathOf));
    batch.forEach((k) => memo.delete(k));
  }
  return keys.length;
}

/* Exposed for tests: forget everything cached in this instance. */
export function _clearMemo() {
  memo.clear();
}
