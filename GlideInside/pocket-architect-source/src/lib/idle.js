// Small helpers that keep heavy work off the main thread's critical path: give the browser a turn between slices of work so the page keeps
// painting and answering clicks. Pure and DOM free apart from the optional requestAnimationFrame / MessageChannel used to yield.

/** Resolve on a later task (a macrotask), so painting and input run first. Uses setTimeout 0 where there is no MessageChannel. */
export function yieldToMain() {
  return new Promise((resolve) => {
    if (typeof MessageChannel === 'function') {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => { ch.port1.close?.(); resolve(); };
      ch.port2.postMessage(0);
    } else setTimeout(resolve, 0);
  });
}

/**
 * Map items one at a time, yielding to the browser whenever a slice has used budgetMs (default 12 ms, under a frame).
 * fn(item, index) may be sync or async. Stops early (resolves null) when isCancelled() turns true. onProgress(done, total) after each item.
 */
export async function sliceMap(items, fn, { budgetMs = 12, isCancelled = () => false, onProgress = null, now = () => performance.now(), yieldImpl = yieldToMain } = {}) {
  const out = [];
  let t0 = now();
  for (let i = 0; i < items.length; i += 1) {
    if (isCancelled()) return null;
    out.push(await fn(items[i], i));
    onProgress?.(i + 1, items.length);
    if (now() - t0 >= budgetMs) { await yieldImpl(); t0 = now(); }
  }
  return out;
}

/** Run fn when the browser is idle (or after timeoutMs). Returns a cancel function. */
export function whenIdle(fn, timeoutMs = 2000) {
  if (typeof requestIdleCallback === 'function') {
    const id = requestIdleCallback(() => fn(), { timeout: timeoutMs });
    return () => cancelIdleCallback?.(id);
  }
  const t = setTimeout(fn, 50);
  return () => clearTimeout(t);
}

/** Remember the last result of a pure function per string key (LRU of max entries). */
export function memoByKey(fn, max = 200) {
  const m = new Map();
  return (key, ...args) => {
    if (m.has(key)) { const v = m.get(key); m.delete(key); m.set(key, v); return v; }
    const v = fn(...args);
    m.set(key, v);
    if (m.size > max) m.delete(m.keys().next().value);
    return v;
  };
}
