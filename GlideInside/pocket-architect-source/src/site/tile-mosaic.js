// Browser side of the NSW aerial tile fallback: ask the server for a mosaic plan, load the cached tiles (same origin, so the canvas stays clean),
// draw them, crop to the requested box and re-sample north up with the web mercator to MGA warp. Returns the same { blob, meta } as fetchAerial.

import { CONFIG } from '../config.js';
import { makeWorkingCanvas, maxAerialSide } from './device-limits.js';

export const TILE_CONCURRENCY = 6; // a screen of map is about 24 tiles: six at a time keeps the upstream from answering 502
// A tile that fails twice is replaced by its z-1 parent tile scaled up, else a neutral fill. The mosaic is refused only when NO tile at all arrived
// (live 01/12/2026: one of eight z19 tiles answered 502 after 19 s every time and the whole aerial was dropped).
export const TILE_TIMEOUT_MS = 9000; // first try (the server itself retries once inside about 8 s)
export const TILE_RETRY_TIMEOUT_MS = 4500;
export const TILE_BACKOFF_MS = [350, 900];
export const PARENT_TIMEOUT_MS = 4000;
export const MOSAIC_DEADLINE_MS = 15000; // the whole mosaic: past this the tiles still missing are a neutral fill (Port Macquarie and Tamworth took up to 40 s on one slow tile, 01/12/2026)
const base = () => String(CONFIG.apiBase || '/api').replace(/\/+$/, '');

const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' });

/** Run `fn` over items with at most `limit` in flight. Results keep their order. Stops starting new work once the signal aborts. */
export async function mapLimit(items, limit, fn, signal) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      if (signal?.aborted) throw abortError();
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/**
 * Draw decoded tiles onto a canvas of the crop size and encode it as JPEG. `tiles` is [{ x, y, img }] (img null = missing). Replaceable in tests.
 * The canvas is kept inside what the device can draw (a phone: 2048 px a side; a canvas that comes out blank is made again smaller) and the
 * tiles are drawn scaled to match, so the picture is the same ground at a lower resolution.
 */
export async function composeMosaic(plan, tiles, { side = maxAerialSide(), make } = {}) {
  const { crop, x0, y0, tileSize } = plan;
  const { canvas, ctx, scale } = makeWorkingCanvas(crop.widthPx, crop.heightPx, { side, ...(make ? { make } : {}) });
  ctx.fillStyle = '#6b7a5a';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.save();
  ctx.scale(scale, scale);
  for (const t of tiles) {
    const dx = (t.x - x0) * tileSize - crop.sx;
    const dy = (t.y - y0) * tileSize - crop.sy;
    if (t.img) { ctx.drawImage(t.img, dx, dy); t.img.close?.(); } else if (t.parent) {
      // The parent tile's quadrant for this tile, scaled up to the tile size.
      const half = (t.parent.img.width || tileSize) / 2;
      ctx.drawImage(t.parent.img, t.parent.qx * half, t.parent.qy * half, half, half, dx, dy, tileSize, tileSize);
    }
  }
  ctx.restore();
  return canvas.convertToBlob ? canvas.convertToBlob({ type: 'image/jpeg', quality: 0.95 }) : new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.95));
}

/** fetch + decode with its own timeout (TIMEOUT is a failed attempt, the caller's abort still aborts everything). */
async function attempt(url, { signal, fetchImpl, decode, timeoutMs, stopAt = 0 }) {
  // Past the soft deadline no new request starts (the tiles already here are composed), and a try never runs past it.
  if (stopAt) { timeoutMs = Math.min(timeoutMs, stopAt - Date.now()); if (timeoutMs <= 0) return null; }
  const ctl = new AbortController();
  let timedOut = false;
  const onAbort = () => ctl.abort();
  signal?.addEventListener?.('abort', onAbort, { once: true });
  const timer = setTimeout(() => { timedOut = true; ctl.abort(); }, timeoutMs);
  try {
    const res = await fetchImpl(url, { signal: ctl.signal });
    if (!res.ok) return null;
    return await decode(await res.blob());
  } catch (e) {
    if (e?.name === 'AbortError' && !timedOut) throw e;
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onAbort);
  }
}

async function loadTile(plan, t, { signal, fetchImpl, decode, tileTimeoutMs, retryTimeoutMs, backoffMs, parentTimeoutMs, parents, stopAt = 0 }) {
  const path = plan.tilePath || 'tile';
  const urlOf = (z, x, y) => `${base()}/site/${path}?${new URLSearchParams({ state: plan.state || 'NSW', z, x, y })}`;
  for (let n = 0; n < 2; n++) {
    if (signal?.aborted) throw abortError();
    if (n > 0 && stopAt && Date.now() >= stopAt) break;
    if (n > 0 && backoffMs[n - 1] > 0) await new Promise((r) => setTimeout(r, backoffMs[n - 1] + Math.floor(Math.random() * 120)));
    const img = await attempt(urlOf(plan.z, t.x, t.y), { signal, fetchImpl, decode, timeoutMs: n ? retryTimeoutMs : tileTimeoutMs, stopAt });
    if (img) return { x: t.x, y: t.y, img };
  }
  // The z-1 parent covers this tile at half the resolution: drawn scaled up into the tile's place.
  if (plan.z > 10 && (!stopAt || stopAt - Date.now() > 250)) {
    const px = t.x >> 1;
    const py = t.y >> 1;
    const key = `${px}:${py}`;
    if (!parents.has(key)) parents.set(key, attempt(urlOf(plan.z - 1, px, py), { signal, fetchImpl, decode, timeoutMs: parentTimeoutMs, stopAt }));
    const img = await parents.get(key);
    if (signal?.aborted) throw abortError();
    if (img) return { x: t.x, y: t.y, img: null, parent: { img, qx: t.x & 1, qy: t.y & 1 } };
  }
  return { x: t.x, y: t.y, img: null };
}

/** fetchAerialTiles(params, { signal, fetchImpl }) -> { blob, meta }. params are the /api/site/aerial params (state, srid, origin, bbox, res, maxpx). */
// stopAt (absolute ms, from the caller's budget) and deadlineMs (the whole mosaic, from the plan) give ONE overall deadline, the earlier of the two.
// Past it no tile request starts and no try runs on; the tiles that arrived are composed. The aerial is dropped only when no tile arrived at all.
export async function fetchAerialTiles(params, { signal, fetchImpl = globalThis.fetch, concurrency = TILE_CONCURRENCY, tileTimeoutMs = TILE_TIMEOUT_MS, retryTimeoutMs = TILE_RETRY_TIMEOUT_MS, backoffMs = TILE_BACKOFF_MS, parentTimeoutMs = PARENT_TIMEOUT_MS, stopAt = 0, deadlineMs = MOSAIC_DEADLINE_MS, compose = composeMosaic, decode = (b) => createImageBitmap(b), warp = null } = {}) {
  const { SiteError } = await import('./client.js');
  const side = maxAerialSide();
  const maxpx = Math.min(Number(params.maxpx) || 4096, side); // a phone asks for no more than it can draw
  const q = { state: params.state, srid: params.srid, bbox: params.bbox, ...(params.res ? { res: params.res } : {}), ...(params.maxpx || maxpx < 4096 ? { maxpx: String(maxpx) } : {}) };
  if (Number(params.maxpx) >= 2048 && side >= 4096) q.maxtiles = '100'; // the wide outer picture may use more tiles
  let res;
  try {
    res = await fetchImpl(`${base()}/site/aerial-tiles?${new URLSearchParams(q)}`, { signal });
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
    throw new SiteError('the imagery tile service could not be reached', 'NETWORK');
  }
  if (!res.ok) {
    let body = null;
    try { body = await res.json(); } catch { /* ignore */ }
    throw new SiteError(body?.message || `the imagery tile service answered ${res.status}`, body?.code, res.status);
  }
  const plan = await res.json();
  if (!plan?.tiles?.length || !plan.crop || !plan.meta) throw new SiteError('the imagery tile plan was incomplete', 'NO_GEOREF');
  const parents = new Map();
  const deadlineAt = Math.min(stopAt > 0 ? stopAt : Infinity, Number(deadlineMs) > 0 ? Date.now() + Number(deadlineMs) : Infinity);
  const stop = Number.isFinite(deadlineAt) ? deadlineAt : 0;
  const tiles = await mapLimit(plan.tiles, concurrency, (t) => loadTile(plan, t, { signal, fetchImpl, decode, tileTimeoutMs, retryTimeoutMs, backoffMs, parentTimeoutMs, parents, stopAt: stop }), signal);
  const closeAll = async () => { for (const p of parents.values()) (await p)?.close?.(); tiles.forEach((t) => t.img?.close?.()); };
  const usable = tiles.filter((t) => t.img || t.parent).length;
  if (!usable) {
    await closeAll();
    throw new SiteError('the imagery tiles did not load', 'SITE_UPSTREAM');
  }
  const fromParent = tiles.filter((t) => !t.img && t.parent).length;
  const missing = tiles.length - usable;
  if (fromParent || missing) console.warn(`[aerial] tile mosaic: ${fromParent} tile(s) drawn from the z${plan.z - 1} parent, ${missing} left as a neutral fill, of ${tiles.length}`);
  const mosaic = await compose(plan, tiles);
  for (const p of parents.values()) (await p)?.close?.();
  const doWarp = warp || (await import('./warp.js')).warpToMga;
  const out = await doWarp(mosaic, { ...plan.meta, ...(fromParent || missing ? { tileFallback: { parent: fromParent, missing, of: tiles.length } } : {}) });
  return out;
}
