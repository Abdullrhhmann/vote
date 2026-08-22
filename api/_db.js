/* Storage facade — picks a driver and exposes one small key/value interface.

   Selection order, all automatic:

     1. an injected store          local dev server / tests
     2. Vercel Blob                a Blob store is attached to the project
     3. Postgres                   a Postgres/Neon store is attached
     4. nothing                    the API returns a 503 explaining what to add

   Attach either kind of store in the Vercel dashboard and it just works; no
   environment variable needs setting by hand. */

import * as pg from './_store-postgres.js';

/* The local dev server installs a file-backed store here so the app runs with
   nothing provisioned. Production never sets this. */
const override = () => globalThis.__KV_OVERRIDE__ || null;

/* Vercel sets these when a Blob store is connected. BLOB_STORE_ID accompanies
   the OIDC credentials; BLOB_READ_WRITE_TOKEN is the static-token route. */
const blobConfigured = () =>
  !!(process.env.BLOB_STORE_ID || process.env.BLOB_READ_WRITE_TOKEN || globalThis.__BLOB_SDK__);

let _blob = null;
async function blobDriver() {
  if (!_blob) _blob = await import('./_store-blob.js');
  return _blob;
}

/* Which store is in play, without connecting to it. */
export function storeKind() {
  if (override()) return 'local-file';
  if (blobConfigured()) return 'blob';
  if (pg.connectionString()) return 'postgres';
  return null;
}

export const storeConfigured = () => storeKind() !== null;

/* Kept for the handler's existing check and older call sites. */
export function connectionString() {
  const k = storeKind();
  return k ? (k === 'postgres' ? pg.connectionString() : k) : null;
}

/* Resolve the active driver. Each driver exports the same six functions. */
async function driver() {
  const o = override();
  if (o) return o;
  if (blobConfigured()) return blobDriver();
  if (pg.connectionString()) return pg;
  const err = new Error(
    'No storage configured. Add a Blob or Postgres store to this Vercel ' +
    'project (Storage → Create), then redeploy.'
  );
  err.code = 'NO_DB';
  throw err;
}

export async function kvGet(key) {
  return (await driver()).get(key);
}
export async function kvSet(key, value) {
  return (await driver()).set(key, value);
}
export async function kvDelete(key) {
  const d = await driver();
  // The injected dev store spells it `delete`; the real drivers use `del`.
  return (d.del || d.delete).call(d, key);
}
export async function kvListKeys(prefix) {
  return (await driver()).listKeys(prefix);
}
export async function kvListEntries(prefix) {
  return (await driver()).listEntries(prefix);
}
export async function kvDeletePrefix(prefix) {
  return (await driver()).deletePrefix(prefix);
}
