// NSW aerial from the cached tile pyramid, used when the dynamic /export of NSW_Imagery is down or slow (same imagery, same licence).
//   GET /api/site/aerial-tiles?state=NSW&srid=&bbox=[&res=][&maxpx=][&maxtiles=]   JSON mosaic plan (zoom, tile list, crop, georeference); the browser draws it
//   GET /api/site/tile?z=&x=&y=[&state=NSW]                                          one JPEG tile proxied from the fixed NSW_Imagery tile URL, cached for 30 days
// Workers cannot decode or encode images, so the browser assembles the mosaic on a canvas and runs it through the existing web mercator to MGA warp.
// /tile is not an open proxy: the upstream URL is one fixed template, z/x/y are integers range checked, and the tile must touch NSW.

import { HttpError, json } from './http.js';
import { webToLonLat } from '../../src/site/geo.js';
import { STANDARD_SCHEME, MIN_ZOOM, MAX_ZOOM, resolutionAt, schemeFromTileInfo, planMosaic, tileBounds } from '../../src/site/tile-math.js';

export const TILE_TTL = 30 * 86400;
export const TILE_CACHE_CONTROL = `public, max-age=${TILE_TTL}, immutable`;
// One retry on an upstream 502 or timeout (a failed tile usually loads on the next try), each try short so a dead tile costs about 8 s, not 19 s.
export const TILE_TIMEOUT_MS = 4000;
const SCHEME_TTL_MS = 6 * 3600 * 1000;
const SCHEME_RETRY_MS = 5 * 60 * 1000;
// A generous box around NSW (and the ACT); a tile wholly outside it is refused.
const NSW_LON = [140.9, 154.0];
const NSW_LAT = [-37.7, -27.9];

const int = (v) => (/^\d{1,8}$/.test(String(v ?? '')) ? Number(v) : null);

/** ctx: { baseUrl, upstream, doFetch, bytesCache, now, iso, captureDate, parseBbox, srsFor, stateParam, rateLimit, source } */
export function createAerialTiles(ctx) {
  const { baseUrl, upstream, doFetch, bytesCache, now, iso, captureDate, parseBbox, srsFor, stateParam, rateLimit, meta: baseMetaFor, UA } = ctx;
  let schemeMemo = null;
  let schemeOk = false; // the last scheme request reached NSW (the tiles are being served)

  // One request in flight per isolate: a burst of tile requests on a cold isolate shares it instead of each asking NSW for the service description.
  let schemeInflight = null;
  function getScheme() {
    if (schemeMemo && schemeMemo.until > now()) return Promise.resolve(schemeMemo.scheme);
    if (!schemeInflight) schemeInflight = loadScheme().finally(() => { schemeInflight = null; });
    return schemeInflight;
  }
  async function loadScheme() {
    let scheme = STANDARD_SCHEME;
    let ttl = SCHEME_RETRY_MS;
    try {
      const body = await upstream(baseUrl, { f: 'json' }, { retries: 0, timeoutMs: 6000 });
      if (body?.tileInfo) { scheme = schemeFromTileInfo(body.tileInfo); ttl = SCHEME_TTL_MS; schemeOk = true; } else schemeOk = false;
    } catch {
      schemeOk = false; /* the standard scheme; retried in five minutes */
    }
    schemeMemo = { scheme, until: now() + ttl };
    return scheme;
  }

  async function plan(request, url) {
    await rateLimit(request, 'aerialTiles');
    const state = stateParam(url, { required: true });
    if (state !== 'NSW') throw new HttpError('UNSUPPORTED_AREA', 'The tile aerial covers NSW only.');
    const { srid, zone } = srsFor(url);
    const box = parseBbox(url.searchParams.get('bbox'), Number(url.searchParams.get('res')) >= 0.5 ? 2600 : 2000);
    const res = Math.min(2, Math.max(0, Number(url.searchParams.get('res')) || 0));
    const mp = Number(url.searchParams.get('maxpx'));
    const maxPx = Number.isFinite(mp) && mp > 0 ? Math.min(4096, Math.max(256, Math.round(mp))) : 4096;
    const mt = Number(url.searchParams.get('maxtiles'));
    const maxTiles = Number.isFinite(mt) && mt > 0 ? Math.min(100, Math.max(4, Math.round(mt))) : 64;
    const key = `aerialtiles3:${srid}:${[box.minE, box.minN, box.maxE, box.maxN].map((v) => Math.round(v * 10) / 10).join(',')}:${res}:${maxPx}:${maxTiles}`;
    const hit = await bytesCache.get(key);
    let body;
    if (hit) {
      body = typeof hit.body === 'string' ? hit.body : new TextDecoder().decode(hit.body);
    } else {
      // The capture date runs alongside the scheme and is only waited on briefly: the tiles matter more than the date label.
      const capP = Promise.race([captureDate(box, zone).catch(() => null), new Promise((r) => setTimeout(() => r(null), 1500))]);
      const scheme = await getScheme();
      let p = planMosaic(box, zone, { scheme, res, maxTiles, maxPx });
      if (!p) throw new HttpError('SITE_UPSTREAM', 'The imagery tile cache has no usable zoom level.');
      // Not every town has the finest levels (Moree has level 18 only, 12/2026): step down until the middle tile exists, at most 4 levels.
      for (let i = 0; i < 4; i++) {
        const mid = p.tiles[Math.floor(p.tiles.length / 2)];
        if (await hasTile(p.z, mid.x, mid.y)) break;
        const coarser = resolutionAt(scheme, p.z - 1);
        if (!coarser) break;
        const lat = ((p.webBbox.minY + p.webBbox.maxY) / 2);
        const cos = Math.cos(webToLonLat(0, lat).lat * Math.PI / 180);
        const q = planMosaic(box, zone, { scheme, res: coarser * cos + 1e-6, maxTiles, maxPx });
        if (!q || q.z >= p.z) break;
        p = q;
      }
      const capture = await capP;
      const meta = { ...baseMetaFor(capture), tiled: true, georef: 'web-mercator', srid, zone, bbox: box, webBbox: p.webBbox, widthPx: p.crop.widthPx, heightPx: p.crop.heightPx, outWidthPx: p.outWidthPx, outHeightPx: p.outHeightPx, mmPerPx: p.mmPerPx };
      body = JSON.stringify({ state, z: p.z, tileSize: p.tileSize, x0: p.x0, y0: p.y0, cols: p.cols, rows: p.rows, tiles: p.tiles, crop: p.crop, tilePath: 'tile', meta });
      await bytesCache.put(key, { body: new TextEncoder().encode(body).buffer, headers: { 'content-type': 'application/json' } }, 86400);
    }
    return json(JSON.parse(body), 200, { 'cache-control': 'public, max-age=600' }); // 600 s (was a day): a plan fixed on the server reaches browsers quickly
  }

  async function tile(request, url) {
    const st = (url.searchParams.get('state') || 'NSW').toUpperCase();
    if (st !== 'NSW') throw new HttpError('UNSUPPORTED_AREA', 'The tile aerial covers NSW only.');
    const z = int(url.searchParams.get('z'));
    const x = int(url.searchParams.get('x'));
    const y = int(url.searchParams.get('y'));
    if (z == null || x == null || y == null) throw new HttpError('BAD_REQUEST', 'z, x and y must be whole numbers.');
    if (z < MIN_ZOOM || z > MAX_ZOOM) throw new HttpError('BAD_REQUEST', `z must be ${MIN_ZOOM} to ${MAX_ZOOM}.`);
    const scheme = await getScheme();
    if (!resolutionAt(scheme, z)) throw new HttpError('BAD_REQUEST', 'That zoom level is not in the tile cache.');
    const n = 2 ** z;
    if (x >= n || y >= n) throw new HttpError('BAD_REQUEST', 'x or y is outside the tile grid.');
    const b = tileBounds(z, x, y, scheme);
    const lo = webToLonLat(b.minX, b.minY);
    const hi = webToLonLat(b.maxX, b.maxY);
    if (hi.lon < NSW_LON[0] || lo.lon > NSW_LON[1] || hi.lat < NSW_LAT[0] || lo.lat > NSW_LAT[1]) throw new HttpError('UNSUPPORTED_AREA', 'That tile is outside NSW.');
    const key = `tile:${z}:${x}:${y}`;
    let hitTile = await bytesCache.get(key);
    if (!hitTile) {
      // Fixed template, integers only: nothing the caller sends reaches the upstream URL except these three numbers.
      const got = await upstream(`${baseUrl}/tile/${z}/${y}/${x}`, null, { as: 'bytes', timeoutMs: TILE_TIMEOUT_MS, retries: 1 });
      if (!/^image\//i.test(got.type) || got.bytes.length < 100) throw new HttpError('SITE_UPSTREAM', 'The imagery tile cache did not return a picture.');
      hitTile = { body: got.bytes.buffer.slice(got.bytes.byteOffset, got.bytes.byteOffset + got.bytes.byteLength), headers: { 'content-type': got.type.split(';')[0] } };
      await bytesCache.put(key, hitTile, TILE_TTL);
    }
    return new Response(hitTile.body, { status: 200, headers: { 'content-type': hitTile.headers['content-type'] || 'image/jpeg', 'cache-control': TILE_CACHE_CONTROL, 'x-content-type-options': 'nosniff' } });
  }

  // Does the tile cache hold a picture for this tile? Many towns have no level 20 (Moree, 12/2026: 404). Remembered 30 days (yes) or 1 day (no).
  async function hasTile(z, x, y) {
    const key = `tileprobe:${z}:${x}:${y}`;
    const hit = await bytesCache.get(key);
    if (hit) return (typeof hit.body === 'string' ? hit.body : new TextDecoder().decode(hit.body)) === '1';
    let ok = false;
    try {
      const got = await upstream(`${baseUrl}/tile/${z}/${y}/${x}`, null, { as: 'bytes', timeoutMs: TILE_TIMEOUT_MS, retries: 0 });
      ok = /^image\//i.test(got.type) && got.bytes.length >= 100;
    } catch { ok = false; }
    await bytesCache.put(key, { body: new TextEncoder().encode(ok ? '1' : '0').buffer, headers: { 'content-type': 'text/plain' } }, ok ? TILE_TTL : 86400);
    return ok;
  }

  // True when the NSW tile cache answered its last description request (checked at most every five minutes when failing, six hours when fine).
  async function healthy() { await getScheme(); return schemeOk; }

  return { plan, tile, getScheme, healthy, hasTile };
}
