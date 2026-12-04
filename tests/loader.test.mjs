import test from 'node:test';
import assert from 'node:assert/strict';
import { withTimeout, readWithProgress, stallGuard, fetchCached } from '../loader.js';

test('withTimeout passes a fast result through and rejects a hung one', async () => {
  assert.equal(await withTimeout(Promise.resolve(7), 50), 7);
  await assert.rejects(withTimeout(new Promise(() => {}), 20, 'GPU start'), (e) => e.name === 'TimeoutError' && /GPU start/.test(e.message));
});

test('readWithProgress joins chunks and reports progress against Content-Length', async () => {
  const body = new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1, 2])); c.enqueue(new Uint8Array([3, 4, 5])); c.close(); } });
  const seen = [];
  const out = await readWithProgress(new Response(body, { headers: { 'content-length': '5' } }), (l, t) => seen.push([l, t]));
  assert.deepEqual([...out], [1, 2, 3, 4, 5]);
  assert.deepEqual(seen, [[2, 5], [5, 5]]);
});

test('readWithProgress ignores Content-Length of a compressed response', async () => {
  const seen = [];
  await readWithProgress(new Response(new Uint8Array([9, 9, 9]), { headers: { 'content-length': '2', 'content-encoding': 'gzip' } }), (l, t) => seen.push(t));
  assert.ok(seen.every((t) => t === 0));
});

test('stallGuard fires only when ticks stop', async () => {
  const g = stallGuard(40);
  const ticker = setInterval(g.tick, 10);
  await new Promise((r) => setTimeout(r, 100));
  clearInterval(ticker);
  await assert.rejects(g.promise, (e) => e.name === 'TimeoutError');
  const g2 = stallGuard(20); g2.stop();
  const settled = await Promise.race([g2.promise.then(() => 'x', () => 'rejected'), new Promise((r) => setTimeout(() => r('quiet'), 50))]);
  assert.equal(settled, 'quiet');
});

test('fetchCached serves the second request from the cache', async () => {
  const store = new Map();
  globalThis.caches = { open: async () => ({
    match: async (u) => (store.has(u) ? new Response(store.get(u)) : undefined),
    put: async (u, r) => { store.set(u, new Uint8Array(await r.arrayBuffer())); },
  }) };
  let calls = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { calls++; return new Response(new Uint8Array([1, 2, 3])); };
  try {
    assert.deepEqual([...await fetchCached('http://x/model', 'c')], [1, 2, 3]);
    assert.deepEqual([...await fetchCached('http://x/model', 'c')], [1, 2, 3]);
    assert.equal(calls, 1);
  } finally { globalThis.fetch = realFetch; delete globalThis.caches; }
});

test('fetchCached prefers the gzip copy and unzips it', async () => {
  const { gzipSync } = await import('node:zlib');
  const plain = new Uint8Array(4000).fill(7);
  const urls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u) => { urls.push(u); return new Response(u.endsWith('.gz') ? gzipSync(plain) : plain); };
  try {
    const info = {};
    const out = await fetchCached('http://x/e.wasm', 'c', undefined, { gzUrl: 'http://x/e.wasm.gz', info });
    assert.equal(out.length, 4000); assert.equal(out[10], 7);
    assert.deepEqual(urls, ['http://x/e.wasm.gz']); assert.equal(info.cached, false);
  } finally { globalThis.fetch = realFetch; }
});

test('fetchCached falls back to the plain file when the gzip copy is missing', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (u) => (u.endsWith('.gz') ? new Response('nope', { status: 404 }) : new Response(new Uint8Array([1, 2])));
  try {
    assert.deepEqual([...await fetchCached('http://x/e.wasm', 'c', undefined, { gzUrl: 'http://x/e.wasm.gz' })], [1, 2]);
  } finally { globalThis.fetch = realFetch; }
});
