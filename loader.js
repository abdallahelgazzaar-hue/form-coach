// Model loading helpers: download progress, on-device caching and timeouts.

/** Rejects with a TimeoutError if `promise` does not settle within `ms`. */
export function withTimeout(promise, ms, label = 'Step') {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const e = new Error(`${label} took longer than ${Math.round(ms / 1000)} s`);
      e.name = 'TimeoutError';
      reject(e);
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Reads a fetch Response body, reporting (loadedBytes, totalBytes|0) as chunks arrive. */
export async function readWithProgress(response, onProgress = () => {}) {
  // Content-Length is the compressed size when the server gzips, so only trust it without encoding.
  const encoded = response.headers.get('content-encoding');
  const total = encoded ? 0 : Number(response.headers.get('content-length')) || 0;
  if (!response.body?.getReader) {
    const buf = new Uint8Array(await response.arrayBuffer());
    onProgress(buf.length, total || buf.length);
    return buf;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    onProgress(loaded, total);
  }
  const out = new Uint8Array(loaded);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

/**
 * Fetches `url` as bytes, keeping a copy in the Cache API (`cacheName`) so later visits skip the download.
 * Falls back to a plain fetch where the Cache API is missing or blocked.
 */
export async function fetchCached(url, cacheName, onProgress) {
  let cache = null;
  try { cache = await globalThis.caches?.open(cacheName); } catch { cache = null; }
  if (cache) {
    try {
      const hit = await cache.match(url);
      if (hit) return new Uint8Array(await hit.arrayBuffer());
    } catch { /* ignore and download */ }
  }
  const r = await fetch(url);
  if (!r.ok) { const e = new Error(`HTTP ${r.status}`); e.status = r.status; throw e; }
  const bytes = await readWithProgress(r, onProgress);
  if (cache) {
    try { await cache.put(url, new Response(bytes, { headers: { 'content-type': 'application/octet-stream' } })); } catch { /* quota or private mode */ }
  }
  return bytes;
}

/**
 * Watchdog for downloads: `promise` rejects with a TimeoutError when `tick()` is not called for `ms`.
 * Call `stop()` once the work is done.
 */
export function stallGuard(ms, label = 'Download stalled') {
  let timer, rejectFn;
  const promise = new Promise((_, reject) => { rejectFn = reject; });
  promise.catch(() => {}); // avoid unhandled rejection when nobody is racing it any more
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const e = new Error(`${label}: no data for ${Math.round(ms / 1000)} s`);
      e.name = 'TimeoutError';
      rejectFn(e);
    }, ms);
  };
  arm();
  return { promise, tick: arm, stop: () => clearTimeout(timer) };
}
