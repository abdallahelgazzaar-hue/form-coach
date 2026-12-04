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

/** True when `bytes` starts with the gzip magic number. */
export const isGzip = (bytes) => bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;

/** Decompresses gzip bytes in the browser (DecompressionStream). */
export async function gunzip(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Fetches `url` as bytes, keeping a copy in the Cache API (`cacheName`) so later visits skip the download.
 * Falls back to a plain fetch where the Cache API is missing or blocked.
 * `gzUrl`: a pre-compressed copy to download instead when the browser can decompress it (much smaller).
 * `info` (optional object) receives `cached: true|false`.
 */
export async function fetchCached(url, cacheName, onProgress, { gzUrl = null, info = {} } = {}) {
  let cache = null;
  try { cache = await globalThis.caches?.open(cacheName); } catch { cache = null; }
  if (cache) {
    try {
      const hit = await cache.match(url);
      if (hit) { info.cached = true; return new Uint8Array(await hit.arrayBuffer()); }
    } catch { /* ignore and download */ }
  }
  info.cached = false;
  let bytes = null;
  if (gzUrl && typeof DecompressionStream === 'function') {
    try {
      const r = await fetch(gzUrl);
      if (r.ok) {
        const got = await readWithProgress(r, onProgress);
        // Some servers decompress on the way (Content-Encoding), so only unzip when it is still gzip.
        bytes = isGzip(got) ? await gunzip(got) : got;
      }
    } catch { bytes = null; }
  }
  if (!bytes) {
    const r = await fetch(url);
    if (!r.ok) { const e = new Error(`HTTP ${r.status}`); e.status = r.status; throw e; }
    bytes = await readWithProgress(r, onProgress);
  }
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
