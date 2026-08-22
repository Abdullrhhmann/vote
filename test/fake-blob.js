/* A stand-in for @vercel/blob that reproduces the documented behaviour,
   including the parts that can bite in production:

   - Reads go through a CDN cache. After a pathname is overwritten, a cached
     read keeps returning the PREVIOUS body until the entry expires. Only
     `useCache: false` is guaranteed fresh. This fake models that with a
     deliberately long stale window, so any read of a mutable key that forgets
     `useCache: false` fails the test rather than shipping.
   - put() refuses to overwrite unless allowOverwrite is set.
   - get() returns null when missing, otherwise {statusCode, stream, blob}.
   - list() paginates via cursor/hasMore and filters by prefix.
   - del() accepts a pathname or an array, and never throws on a missing key.

   Install with installFakeBlob(); inspect call counts via the returned stats. */

export function installFakeBlob({ staleWindowMs = 60_000 } = {}) {
  /* pathname -> {body, uploadedAt} */
  const store = new Map();
  /* pathname -> body served to cached readers */
  const cdn = new Map();

  const stats = {
    put: 0, get: 0, getFresh: 0, getCached: 0, list: 0, del: 0,
    staleServed: 0,
  };

  let clock = 0;
  const now = () => (clock += 1);

  const requirePath = (p) => {
    if (typeof p !== 'string' || !p.length) throw new Error('pathname required');
    if (p.startsWith('/')) throw new Error('pathname must not start with /');
    return p;
  };

  const sdk = {
    async put(pathname, body, opts = {}) {
      requirePath(pathname);
      if (opts.access !== 'private' && opts.access !== 'public') {
        throw new Error("put() requires access: 'private' or 'public'");
      }
      if (store.has(pathname) && !opts.allowOverwrite) {
        const e = new Error(`Blob already exists at ${pathname}`);
        e.name = 'BlobError';
        throw e;
      }
      stats.put++;
      const text = typeof body === 'string' ? body : String(body);
      store.set(pathname, { body: text, uploadedAt: now() });
      /* The CDN keeps serving whatever it already had. If it had nothing, the
         first read populates it. This is what makes a stale read observable. */
      if (!cdn.has(pathname)) cdn.set(pathname, { body: text, at: now() });
      return {
        pathname,
        url: `https://fake.private.blob.vercel-storage.com/${pathname}`,
        contentType: opts.contentType || 'application/octet-stream',
      };
    },

    async get(pathname, opts = {}) {
      requirePath(pathname);
      if (opts.access !== 'private' && opts.access !== 'public') {
        throw new Error("get() requires access: 'private' or 'public'");
      }
      stats.get++;
      const live = store.get(pathname);

      if (opts.useCache === false) {
        stats.getFresh++;
        if (!live) return null;
        return makeResult(pathname, live.body);
      }

      stats.getCached++;
      const cached = cdn.get(pathname);
      if (cached && clock - cached.at < staleWindowMs) {
        if (!live) return null;                       // deleted; treat as gone
        if (cached.body !== live.body) stats.staleServed++;
        return makeResult(pathname, cached.body);     // possibly stale
      }
      if (!live) return null;
      cdn.set(pathname, { body: live.body, at: now() });
      return makeResult(pathname, live.body);
    },

    async list(opts = {}) {
      stats.list++;
      const prefix = opts.prefix || '';
      const limit = opts.limit || 1000;
      const all = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = opts.cursor ? all.indexOf(opts.cursor) + 1 : 0;
      const page = all.slice(start, start + limit);
      const last = page[page.length - 1];
      const hasMore = start + page.length < all.length;
      return {
        blobs: page.map((pathname) => ({
          pathname,
          url: `https://fake.private.blob.vercel-storage.com/${pathname}`,
          size: store.get(pathname).body.length,
          uploadedAt: new Date(store.get(pathname).uploadedAt).toISOString(),
        })),
        hasMore,
        cursor: hasMore ? last : undefined,
      };
    },

    async del(pathnameOrList) {
      const list = Array.isArray(pathnameOrList) ? pathnameOrList : [pathnameOrList];
      for (const p of list) {
        requirePath(p);
        stats.del++;
        store.delete(p);
        cdn.delete(p);
      }
    },

    async head(pathname) {
      requirePath(pathname);
      const live = store.get(pathname);
      if (!live) {
        const e = new Error('Blob not found');
        e.name = 'BlobNotFoundError';
        throw e;
      }
      return { pathname, size: live.body.length };
    },
  };

  function makeResult(pathname, body) {
    return {
      statusCode: 200,
      stream: new Response(body).body,
      blob: { pathname, contentType: 'application/json', etag: `"${body.length}"` },
    };
  }

  globalThis.__BLOB_SDK__ = sdk;
  return {
    stats,
    store,
    reset() { store.clear(); cdn.clear(); },
    uninstall() { delete globalThis.__BLOB_SDK__; },
    /* Let the CDN entries age out, simulating time passing. */
    expireCache() { for (const v of cdn.values()) v.at = -staleWindowMs; },
  };
}
