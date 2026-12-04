// NSW 1 m LiDAR ground levels for a lot, read from the ELVIS 1 m DEM tiles (NSW Spatial Services) in the public nsw-elvis S3 bucket.
//
// 1. The tile index (public, no auth): GET https://api.elevation.fsdf.org.au/elevation/downloadables?polygon=<WKT>. Keep the polygon small.
// 2. The bucket is REQUESTER PAYS: every request is AWS SigV4 signed with `x-amz-request-payer: requester`, using an access key held ONLY as the
//    Worker secrets ELVIS_AWS_ACCESS_KEY_ID and ELVIS_AWS_SECRET_ACCESS_KEY. The keys are read from env at call time. They are never logged,
//    never put in an error message and never returned. Without them the caller falls back to the 5 m DEM and is told why (`note`).
// 3. Each 2 km tile is a 1 m float TIFF (about 15 MB). S3 honours Range, so only the strips or tiles that cover the lot are read: the header and
//    IFD first, then the needed blocks as a few merged ranges. Uncompressed, LZW and Deflate blocks and predictors 1 and 3 are decoded.
// 4. The window is resampled (bilinear, nodata skipped) onto a 1 m grid in the LOT's MGA zone, newest survey first, older surveys filling gaps.
//
// Returns { grid, source } or { grid: null, note, transient }:
//   grid   { minE, maxN, width, height, cell, data: Float32Array (NaN = no data, row 0 = north), sample(e, n) }
//   source { kind: 'lidar-1m', survey: 'Grafton201003', date: '2010-03', label: 'Grafton 2010', surveys: [...], tiles: n, datum, ... }

import { lonLatToMga, mgaToLonLat } from '../../src/site/geo.js';
import { lzwDecode } from '../../src/site/tiff.js';
import { signS3Get } from './sigv4.js';

export const ELVIS_INDEX = 'https://api.elevation.fsdf.org.au/elevation/downloadables';
export const ELVIS_HOST = 'nsw-elvis.s3-ap-southeast-2.amazonaws.com';
export const LIDAR_BUDGET_MS = 8000;
const MAX_CELLS = 1200000;
const PAD_M = 2;
const MAX_SURVEYS = 2;
const MAX_TILES = 12;
const GAP_MERGE = 64 * 1024;
const HEAD_BYTES = 32 * 1024;

class LidarError extends Error {
  constructor(message, { transient = true } = {}) {
    super(message);
    this.transient = transient;
  }
}

/** Survey name and date from an ELVIS file name: Grafton201003-LID1-AHD_4926722_56_0002_0002_1m.tif gives Grafton201003, Grafton, 2010-03. */
export function surveyOf(fileName, lastModified) {
  const m = /^([A-Za-z_]+?)(\d{4})(\d{2})(\d{2})?(?=[-_])/.exec(String(fileName || ''));
  if (m) return { survey: `${m[1]}${m[2]}${m[3]}${m[4] || ''}`, name: m[1].replace(/_/g, ' '), date: `${m[2]}-${m[3]}`, year: Number(m[2]), sort: Number(`${m[2]}${m[3]}${m[4] || '00'}`) };
  const t = Date.parse(lastModified || '');
  const iso = Number.isFinite(t) ? new Date(t).toISOString() : '';
  const fam = String(fileName || '').split(/[-_]/)[0] || 'Unknown';
  return { survey: fam, name: fam, date: iso ? iso.slice(0, 7) : null, year: iso ? Number(iso.slice(0, 4)) : null, sort: iso ? Number(iso.slice(0, 10).replace(/-/g, '')) : 0 };
}

const withTimeout = (p, ms, what) => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(new LidarError(`${what} timed out`)), Math.max(1, ms));
  p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
});

// GDA94 to GDA2020: the ICSM 7 parameter similarity transformation (GDA2020 Technical Manual, coordinate frame rotation convention). Older NSW
// LiDAR tiles are in GDA94 MGA while the lot is in GDA2020 MGA; the same ground point differs by about 1.5 to 1.8 m (GDA2020 lies north east).
const ICSM = { tx: 0.06155, ty: -0.01087, tz: -0.04019, sc: -0.009994e-6, rx: -0.0394924, ry: -0.0327221, rz: -0.0328979 }; // m, scale, arc seconds
const GRS80_A = 6378137;
const GRS80_E2 = (1 / 298.257222101) * (2 - 1 / 298.257222101);
const D2R = Math.PI / 180;
const AS2R = D2R / 3600;
function toXyz(lon, lat, h = 0) {
  const p = lat * D2R; const l = lon * D2R;
  const nu = GRS80_A / Math.sqrt(1 - GRS80_E2 * Math.sin(p) ** 2);
  return [(nu + h) * Math.cos(p) * Math.cos(l), (nu + h) * Math.cos(p) * Math.sin(l), (nu * (1 - GRS80_E2) + h) * Math.sin(p)];
}
function toLonLat([x, y, z]) {
  const lon = Math.atan2(y, x);
  const r = Math.hypot(x, y);
  let lat = Math.atan2(z, r * (1 - GRS80_E2));
  for (let k = 0; k < 6; k++) {
    const nu = GRS80_A / Math.sqrt(1 - GRS80_E2 * Math.sin(lat) ** 2);
    lat = Math.atan2(z + GRS80_E2 * nu * Math.sin(lat), r);
  }
  return { lon: lon / D2R, lat: lat / D2R };
}
/** GDA94 lon/lat to GDA2020 lon/lat (dir 1), or back (dir -1, the reverse parameters: millimetre exact for this use). */
export function gda94To2020(lon, lat, dir = 1) {
  const [x, y, z] = toXyz(lon, lat);
  const s = 1 + dir * ICSM.sc;
  const rx = dir * ICSM.rx * AS2R; const ry = dir * ICSM.ry * AS2R; const rz = dir * ICSM.rz * AS2R;
  return toLonLat([dir * ICSM.tx + s * (x + rz * y - ry * z), dir * ICSM.ty + s * (-rz * x + y + rx * z), dir * ICSM.tz + s * (ry * x - rx * y + z)]);
}
/** { dE, dN } (m) to subtract from a GDA2020 MGA point to get the GDA94 MGA coordinates of the same ground point (near e, n in `zone`). */
export function gda2020To94Shift(e, n, zone) {
  const ll = mgaToLonLat(e, n, zone);
  const old = gda94To2020(ll.lon, ll.lat, -1);
  const m = lonLatToMga(old.lon, old.lat, zone);
  return { dE: e - m.e, dN: n - m.n };
}
/** Horizontal datum of an ELVIS tile from its file name when the GeoKeys do not say: an explicit GDA tag, else an "-AHD_" file of a survey before 2020 is GDA94. */
export function datumFromName(fileName, year = null) {
  const f = String(fileName || '');
  if (/GDA2020|MGA2020|GDA20(?![0-9])/i.test(f)) return 'GDA2020';
  if (/GDA94|MGA94/i.test(f)) return 'GDA94';
  if (/-AHD_/i.test(f) && Number.isFinite(year) && year < 2020) return 'GDA94';
  return null;
}
/** MGA zone of an ELVIS tile from its path (/z56/) or file name (Grafton201003-LID1-AHD_4926722_56_0002_0002_1m.tif). */
export function zoneFromTile(fileUrl, fileName) {
  const a = /\/z(5[4-6])\//.exec(String(fileUrl || ''));
  if (a) return Number(a[1]);
  const b = /_\d{6,7}_(5[4-6])_/.exec(String(fileName || ''));
  return b ? Number(b[1]) : null;
}

async function inflate(bytes, format = 'deflate') {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(format));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 16: 8 };

/** Read one tile's window. getRange(start, endInclusive) returns Uint8Array. wantBox is { minE, minN, maxE, maxN } in the tile's own MGA zone. */
export async function readTileWindow(getRange, wantBox) {
  const chunks = [];
  const bytesAt = async (off, len) => {
    for (const c of chunks) if (off >= c.start && off + len <= c.start + c.bytes.length) return c.bytes.subarray(off - c.start, off - c.start + len);
    const want = Math.max(len, 16384);
    const bytes = await getRange(off, off + want - 1);
    chunks.push({ start: off, bytes });
    if (bytes.length < len) throw new LidarError('tile ended early', { transient: false });
    return bytes.subarray(0, len);
  };
  const head = await getRange(0, HEAD_BYTES - 1);
  chunks.push({ start: 0, bytes: head });
  const bom = String.fromCharCode(head[0], head[1]);
  if (bom !== 'II' && bom !== 'MM') throw new LidarError('not a TIFF', { transient: false });
  const le = bom === 'II';
  const dv = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);
  const hv = dv(head);
  if (hv.getUint16(2, le) !== 42) throw new LidarError('BigTIFF is not supported', { transient: false });
  const ifd = hv.getUint32(4, le);
  const nb = dv(await bytesAt(ifd, 2));
  const n = nb.getUint16(0, le);
  const table = await bytesAt(ifd + 2, n * 12);
  const tv = dv(table);
  const tags = {};
  for (let k = 0; k < n; k++) {
    const e = k * 12;
    const tag = tv.getUint16(e, le);
    const type = tv.getUint16(e + 2, le);
    const count = tv.getUint32(e + 4, le);
    const size = (TYPE_SIZE[type] || 1) * count;
    let raw;
    if (size <= 4) raw = table.subarray(e + 8, e + 8 + size);
    else raw = await bytesAt(tv.getUint32(e + 8, le), size);
    const v = dv(new Uint8Array(raw)); // own aligned copy
    let value;
    if (type === 3) value = Array.from({ length: count }, (_, j) => v.getUint16(j * 2, le));
    else if (type === 4) value = Array.from({ length: count }, (_, j) => v.getUint32(j * 4, le));
    else if (type === 12) value = Array.from({ length: count }, (_, j) => v.getFloat64(j * 8, le));
    else if (type === 2) value = String.fromCharCode(...raw).replace(/\0+$/, '');
    else value = Array.from(raw);
    tags[tag] = value;
  }
  const one = (t, d) => (tags[t] ? tags[t][0] : d);
  const width = one(256);
  const height = one(257);
  const bps = one(258, 8);
  const compression = one(259, 1);
  const spp = one(277, 1);
  const predictor = one(317, 1);
  const fmt = one(339, 1);
  if (!width || !height || spp !== 1) throw new LidarError('unexpected TIFF layout', { transient: false });
  const scale = tags[33550];
  const tie = tags[33922];
  if (!scale || !tie || tie.length < 6) throw new LidarError('tile has no georeference', { transient: false });
  const keys = tags[34735] || [];
  let pointIsArea = true;
  let epsg = null;
  let geog = null;
  for (let k = 4; k + 3 < keys.length; k += 4) {
    if (keys[k + 1] !== 0) continue; // a key stored in another tag (doubles or ASCII) is not a code
    if (keys[k] === 1025) pointIsArea = keys[k + 3] !== 2;
    if (keys[k] === 3072) epsg = keys[k + 3];
    if (keys[k] === 2048 || keys[k] === 2050) geog = keys[k + 3]; // GeographicType (4283, 7844) or GeodeticDatum (6283, 1168)
  }
  const sx = Math.abs(scale[0]);
  const sy = Math.abs(scale[1]);
  const originE = tie[3] - tie[0] * sx; // easting of the left edge of pixel 0 (area) or of the pixel 0 centre (point)
  const originN = tie[4] + tie[1] * sy;
  const half = pointIsArea ? 0 : 0.5;
  // Pixel window for wantBox (pixel i covers [originE + (i - half) * sx, ...] for point rasters, [originE + i * sx, ...] for area).
  const px0 = Math.max(0, Math.floor((wantBox.minE - originE) / sx + half) - 1);
  const px1 = Math.min(width - 1, Math.ceil((wantBox.maxE - originE) / sx + half) + 1);
  const py0 = Math.max(0, Math.floor((originN - wantBox.maxN) / sy + half) - 1);
  const py1 = Math.min(height - 1, Math.ceil((originN - wantBox.minN) / sy + half) + 1);
  if (px1 < px0 || py1 < py0) return null;
  const w = px1 - px0 + 1;
  const h = py1 - py0 + 1;
  const bytesPer = bps / 8;
  const tiled = !!tags[322];
  const tw = tiled ? one(322) : width;
  const th = tiled ? one(323) : one(278, height);
  const offsets = tags[tiled ? 324 : 273];
  const counts = tags[tiled ? 325 : 279];
  if (!offsets || !counts) throw new LidarError('tile has no data', { transient: false });
  const across = Math.ceil(width / tw);
  const blocks = [];
  if (tiled) {
    for (let ty = Math.floor(py0 / th); ty <= Math.floor(py1 / th); ty++) for (let tx = Math.floor(px0 / tw); tx <= Math.floor(px1 / tw); tx++) blocks.push({ idx: ty * across + tx, x: tx * tw, y: ty * th, bw: tw, bh: th });
  } else {
    for (let s = Math.floor(py0 / th); s <= Math.floor(py1 / th); s++) blocks.push({ idx: s, x: 0, y: s * th, bw: width, bh: Math.min(th, height - s * th) });
  }
  // Merge the byte ranges of needed blocks into a few requests.
  const order = [...blocks].sort((a, b) => offsets[a.idx] - offsets[b.idx]);
  const ranges = [];
  for (const b of order) {
    const s = offsets[b.idx];
    const e = s + counts[b.idx] - 1;
    const last = ranges[ranges.length - 1];
    if (last && s - last.end <= GAP_MERGE) last.end = Math.max(last.end, e);
    else ranges.push({ start: s, end: e });
  }
  if (ranges.length > 16) throw new LidarError('tile layout is too scattered for range reads', { transient: false });
  const fetched = await Promise.all(ranges.map(async (r) => ({ ...r, bytes: await getRange(r.start, r.end) })));
  const nd = tags[42113] != null ? Number(String(tags[42113]).trim()) : null;
  const out = new Float32Array(w * h).fill(NaN);
  const decodeSample = (d, o) => {
    if (fmt === 3) return bytesPer === 8 ? d.getFloat64(o, le) : d.getFloat32(o, le);
    if (fmt === 2) return bytesPer === 1 ? d.getInt8(o) : bytesPer === 2 ? d.getInt16(o, le) : d.getInt32(o, le);
    return bytesPer === 1 ? d.getUint8(o) : bytesPer === 2 ? d.getUint16(o, le) : d.getUint32(o, le);
  };
  for (const b of blocks) {
    const s = offsets[b.idx];
    const r = fetched.find((f) => s >= f.start && s + counts[b.idx] - 1 <= f.end);
    if (!r) throw new LidarError('range read missed a block', { transient: false });
    let raw = r.bytes.subarray(s - r.start, s - r.start + counts[b.idx]);
    const expected = b.bw * b.bh * bytesPer;
    if (compression === 5) raw = lzwDecode(raw, expected);
    else if (compression === 8 || compression === 32946) raw = await inflate(raw);
    else if (compression !== 1) throw new LidarError(`TIFF compression ${compression} is not supported`, { transient: false });
    raw = new Uint8Array(raw); // own aligned copy
    const rowBytes = b.bw * bytesPer;
    if (predictor === 3) {
      const fixed = new Uint8Array(raw.length);
      for (let r2 = 0; r2 < b.bh; r2++) {
        const row = raw.subarray(r2 * rowBytes, (r2 + 1) * rowBytes);
        for (let c = 1; c < rowBytes; c++) row[c] = (row[c] + row[c - 1]) & 255;
        const dst = fixed.subarray(r2 * rowBytes, (r2 + 1) * rowBytes);
        for (let c = 0; c < b.bw; c++) for (let q = 0; q < bytesPer; q++) dst[c * bytesPer + (le ? bytesPer - 1 - q : q)] = row[q * b.bw + c];
      }
      raw = fixed;
    } else if (predictor === 2) {
      // Horizontal differencing on whole samples (integer arithmetic, wrapping), as libtiff writes it for 8, 16 and 32 bit samples.
      const dd = dv(raw);
      const bits = bytesPer * 8;
      const get = bytesPer === 1 ? (o) => dd.getUint8(o) : bytesPer === 2 ? (o) => dd.getUint16(o, le) : (o) => dd.getUint32(o, le);
      const set = bytesPer === 1 ? (o, v) => dd.setUint8(o, v) : bytesPer === 2 ? (o, v) => dd.setUint16(o, v, le) : (o, v) => dd.setUint32(o, v, le);
      if (bytesPer > 4) throw new LidarError(`TIFF predictor 2 on ${bits} bit samples is not supported`, { transient: false });
      const mod = 2 ** bits;
      for (let r2 = 0; r2 < b.bh; r2++) {
        for (let c = 1; c < b.bw; c++) {
          const o = r2 * rowBytes + c * bytesPer;
          set(o, (get(o) + get(o - bytesPer)) % mod);
        }
      }
    } else if (predictor !== 1) {
      throw new LidarError(`TIFF predictor ${predictor} is not supported`, { transient: false });
    }
    const d = dv(raw);
    for (let yy = Math.max(py0, b.y); yy <= Math.min(py1, b.y + b.bh - 1); yy++) {
      for (let xx = Math.max(px0, b.x); xx <= Math.min(px1, b.x + b.bw - 1); xx++) {
        const v = decodeSample(d, ((yy - b.y) * b.bw + (xx - b.x)) * bytesPer);
        out[(yy - py0) * w + (xx - px0)] = Number.isFinite(v) && v > -500 && v < 9000 && (nd == null || v !== nd) ? v : NaN;
      }
    }
  }
  const zone = epsg && /^(283|78)(5[4-6])$/.test(String(epsg)) ? Number(String(epsg).slice(-2)) : null;
  const datum = epsg && /^283/.test(String(epsg)) ? 'GDA94' : epsg && /^78/.test(String(epsg)) ? 'GDA2020' : geog === 4283 || geog === 6283 ? 'GDA94' : geog === 7844 || geog === 1168 ? 'GDA2020' : null;
  // Sample (e, n) in the tile's own zone: pixel centre of pixel i is at originE + (i + 0.5 - half) * sx.
  const sample = (e, n) => {
    const fx = (e - originE) / sx - 0.5 + half - px0;
    const fy = (originN - n) / sy - 0.5 + half - py0;
    if (fx < -0.5 || fy < -0.5 || fx > w - 0.5 || fy > h - 0.5) return null;
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    const tx = fx - x0;
    const ty = fy - y0;
    let sum = 0;
    let ws = 0;
    for (let dy = 0; dy < 2; dy++) {
      for (let dx = 0; dx < 2; dx++) {
        const cx = Math.min(w - 1, Math.max(0, x0 + dx));
        const cy = Math.min(h - 1, Math.max(0, y0 + dy));
        const v = out[cy * w + cx];
        if (!Number.isNaN(v)) {
          const wt = (dx ? tx : 1 - tx) * (dy ? ty : 1 - ty);
          sum += v * wt;
          ws += wt;
        }
      }
    }
    return ws > 0.0001 ? sum / ws : null;
  };
  return { sample, zone, datum, window: { w, h } };
}

function bilinearGrid(g) {
  return (e, n) => {
    const fx = e - g.minE;
    const fy = (g.maxN - n) / 1;
    // The grid has nodes every g.cell metres at (minE + i * cell, maxN - j * cell).
    const gx = fx / g.cell;
    const gy = fy / g.cell;
    const x0 = Math.floor(gx);
    const y0 = Math.floor(gy);
    if (x0 < 0 || y0 < 0 || x0 > g.width - 1 || y0 > g.height - 1) return null;
    const tx = gx - x0;
    const ty = gy - y0;
    let sum = 0;
    let ws = 0;
    for (let dy = 0; dy < 2; dy++) {
      for (let dx = 0; dx < 2; dx++) {
        const v = g.data[Math.min(g.height - 1, y0 + dy) * g.width + Math.min(g.width - 1, x0 + dx)];
        if (!Number.isNaN(v)) {
          const wt = (dx ? tx : 1 - tx) * (dy ? ty : 1 - ty);
          sum += v * wt;
          ws += wt;
        }
      }
    }
    return ws > 0.0001 ? sum / ws : null;
  };
}

/**
 * createLidarSource({ fetchImpl, env, now, cache }) returns { enabled(), load({ box, zone, cell }) }.
 * box is the lot box in MGA metres of `zone` ({ minE, minN, maxE, maxN }). Never throws: on any problem it returns { grid: null, note, transient }.
 */
export function createLidarSource({ fetchImpl, env = {}, now = () => Date.now(), cache = null, budgetMs = LIDAR_BUDGET_MS, ttlSec = 7 * 86400 } = {}) {
  const doFetch = fetchImpl || ((...a) => globalThis.fetch(...a));
  const keys = () => ({ accessKeyId: String(env?.ELVIS_AWS_ACCESS_KEY_ID || '').trim(), secretAccessKey: String(env?.ELVIS_AWS_SECRET_ACCESS_KEY || '').trim() });
  const enabled = () => { const k = keys(); return !!(k.accessKeyId && k.secretAccessKey); };

  async function tileIndex(lonLatBox, deadline) {
    const r = (v) => Math.round(v * 1000) / 1000;
    const key = `elvis-index:v1:${[r(lonLatBox.minLon), r(lonLatBox.minLat), r(lonLatBox.maxLon), r(lonLatBox.maxLat)].join(',')}`;
    if (cache) {
      const hit = await cache.get(key);
      if (hit) { try { return JSON.parse(typeof hit.body === 'string' ? hit.body : new TextDecoder().decode(hit.body)); } catch { /* refetch */ } }
    }
    const f = (v) => Number(v.toFixed(6));
    const { minLon, minLat, maxLon, maxLat } = lonLatBox;
    const wkt = `POLYGON((${f(minLon)} ${f(minLat)},${f(maxLon)} ${f(minLat)},${f(maxLon)} ${f(maxLat)},${f(minLon)} ${f(maxLat)},${f(minLon)} ${f(minLat)}))`;
    const res = await withTimeout(doFetch(`${ELVIS_INDEX}?polygon=${encodeURIComponent(wkt)}`, { headers: { accept: 'application/json', 'user-agent': 'PlanStudio-SiteLookup/1.0' }, signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(Math.max(1, deadline - now())) : undefined }), deadline - now(), 'tile index');
    if (!res.ok) throw new LidarError(`tile index answered ${res.status}`);
    const body = await res.json();
    const tiles = [];
    for (const src of body?.available_data || []) {
      for (const t of src?.downloadables?.['Digital Elevation Models']?.['1 Metre'] || []) {
        let host = '';
        try { host = new URL(t.file_url).host; } catch { /* skip */ }
        if (host !== ELVIS_HOST) continue; // only ever sign requests to the ELVIS bucket
        const bb = String(t.bbox || '').split(',').map(Number);
        if (bb.length !== 4 || bb.some((v) => !Number.isFinite(v))) continue;
        tiles.push({ file_name: t.file_name, file_url: t.file_url, file_last_modified: t.file_last_modified || null, file_size: t.file_size || null, bbox: bb });
      }
    }
    if (cache) { try { await cache.put(key, { body: JSON.stringify(tiles), headers: { 'content-type': 'application/json' } }, ttlSec); } catch { /* cache is optional */ } }
    return tiles;
  }

  async function load({ box, zone, cell = 1 }) {
    const started = now();
    const deadline = started + budgetMs;
    if (!enabled()) return { grid: null, note: 'LiDAR not configured (ELVIS credentials are not set), 5 m DEM used', transient: false, reason: 'not-configured' };
    const { accessKeyId, secretAccessKey } = keys();
    try {
      const wantBox = { minE: box.minE - PAD_M, minN: box.minN - PAD_M, maxE: box.maxE + PAD_M, maxN: box.maxN + PAD_M };
      // Output grid: 1 m (or coarser for very large boxes), nodes at integer metres of the lot zone, row 0 north.
      let c = Math.max(1, cell);
      const minE = Math.floor(wantBox.minE);
      const maxN = Math.ceil(wantBox.maxN);
      const spanE = Math.ceil(wantBox.maxE) - minE;
      const spanN = maxN - Math.floor(wantBox.minN);
      while (((spanE / c) + 1) * ((spanN / c) + 1) > MAX_CELLS) c *= 1.25;
      const width = Math.floor(spanE / c) + 1;
      const height = Math.floor(spanN / c) + 1;
      const corners = [[wantBox.minE, wantBox.minN], [wantBox.maxE, wantBox.minN], [wantBox.maxE, wantBox.maxN], [wantBox.minE, wantBox.maxN]].map(([e, n]) => mgaToLonLat(e, n, zone));
      const lonLatBox = { minLon: Math.min(...corners.map((p) => p.lon)), maxLon: Math.max(...corners.map((p) => p.lon)), minLat: Math.min(...corners.map((p) => p.lat)), maxLat: Math.max(...corners.map((p) => p.lat)) };
      const tiles = await tileIndex(lonLatBox, deadline);
      const hits = tiles.filter((t) => t.bbox[0] <= lonLatBox.maxLon && t.bbox[2] >= lonLatBox.minLon && t.bbox[1] <= lonLatBox.maxLat && t.bbox[3] >= lonLatBox.minLat)
        .map((t) => ({ ...t, ...surveyOf(t.file_name, t.file_last_modified) }));
      if (!hits.length) return { grid: null, note: 'No NSW LiDAR 1 m DEM tile covers this lot, 5 m DEM used', transient: false, reason: 'no-coverage' };
      const surveys = [...new Map(hits.map((t) => [t.survey, t])).values()].sort((a, b) => b.sort - a.sort || String(b.file_last_modified).localeCompare(String(a.file_last_modified))).map((t) => t.survey);

      const data = new Float32Array(width * height).fill(NaN);
      const contributed = new Map();
      const datums = new Map(); // horizontal datum of the tiles read -> the shift applied (m)
      let filled = 0;
      let tileCount = 0;
      const getRangeFor = (url) => async (start, end) => {
        const remaining = deadline - now();
        if (remaining <= 0) throw new LidarError('LiDAR time budget used');
        const signed = await signS3Get({ url, headers: { range: `bytes=${start}-${end}`, 'x-amz-request-payer': 'requester' }, accessKeyId, secretAccessKey, date: new Date(now()) });
        const res = await withTimeout(doFetch(signed.url, { headers: signed.headers, signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(remaining) : undefined }), remaining, 'tile read');
        if (res.status === 403 || res.status === 401) throw new LidarError(`ELVIS access refused (${res.status}), check the AWS key and its s3:GetObject permission`); // transient: a fixed key or policy is picked up on the next request
        if (res.status !== 206 && res.status !== 200) throw new LidarError(`tile read answered ${res.status}`);
        const buf = new Uint8Array(await res.arrayBuffer());
        if (res.status === 200 && (start > 0 || buf.length > end - start + 1)) return buf.subarray(start, end + 1); // a server that ignored Range
        return buf;
      };
      for (const sv of surveys.slice(0, MAX_SURVEYS)) {
        const group = hits.filter((t) => t.survey === sv).slice(0, MAX_TILES - tileCount);
        const wins = await Promise.all(group.map(async (t) => {
          // Tile zone: from the path (/z56/) until the TIFF's own GeoKey is read.
          const tz = zoneFromTile(t.file_url, t.file_name) || zone;
          const wb0 = tz === zone ? wantBox : (() => {
            const pts = corners.map((p) => lonLatToMga(p.lon, p.lat, tz));
            return { minE: Math.min(...pts.map((p) => p.e)), maxE: Math.max(...pts.map((p) => p.e)), minN: Math.min(...pts.map((p) => p.n)), maxN: Math.max(...pts.map((p) => p.n)) };
          })();
          // 2.5 m more on every side: a GDA94 tile's window sits about 1.8 m south west of the GDA2020 box.
          const wb = { minE: wb0.minE - 2.5, minN: wb0.minN - 2.5, maxE: wb0.maxE + 2.5, maxN: wb0.maxN + 2.5 };
          const win = await readTileWindow(getRangeFor(t.file_url), wb);
          if (!win) return null;
          const wz = win.zone || tz;
          const datum = win.datum || datumFromName(t.file_name, t.year);
          const shift = datum === 'GDA94' ? gda2020To94Shift((wb0.minE + wb0.maxE) / 2, (wb0.minN + wb0.maxN) / 2, wz) : { dE: 0, dN: 0 };
          return { ...win, tz: wz, datum, shift, tile: t };
        }));
        tileCount += group.length;
        for (const win of wins.filter(Boolean)) {
          datums.set(win.datum || 'unknown', Math.max(datums.get(win.datum || 'unknown') || 0, Math.hypot(win.shift.dE, win.shift.dN)));
          for (let j = 0; j < height; j++) {
            for (let i = 0; i < width; i++) {
              const o = j * width + i;
              if (!Number.isNaN(data[o])) continue;
              let e = minE + i * c;
              let n = maxN - j * c;
              if (win.tz !== zone) { const ll = mgaToLonLat(e, n, zone); const m = lonLatToMga(ll.lon, ll.lat, win.tz); e = m.e; n = m.n; }
              const z = win.sample(e - win.shift.dE, n - win.shift.dN); // GDA2020 point to the tile's datum (no shift for a GDA2020 tile)
              if (z != null) { data[o] = z; filled++; contributed.set(sv, (contributed.get(sv) || 0) + 1); }
            }
          }
        }
        if (filled >= 0.98 * width * height) break;
      }
      if (filled < 0.05 * width * height) return { grid: null, note: 'NSW LiDAR 1 m DEM has no ground returns for this lot, 5 m DEM used', transient: false, reason: 'no-data' };
      const primary = [...contributed.entries()].sort((a, b) => b[1] - a[1])[0][0];
      const info = hits.find((t) => t.survey === primary);
      const grid = { minE, maxN, width, height, cell: c, data, coverage: filled / (width * height) };
      grid.sample = bilinearGrid(grid);
      const usedSurveys = [...contributed.keys()].map((s) => { const t = hits.find((x) => x.survey === s); return { survey: s, date: t.date }; });
      return {
        grid,
        source: {
          kind: 'lidar-1m', survey: info.survey, date: info.date, label: `${info.name}${info.year ? ` ${info.year}` : ''}`, surveys: usedSurveys,
          tiles: hits.filter((t) => contributed.has(t.survey)).length, cellM: c, coverage: Math.round(grid.coverage * 1000) / 1000, datumVertical: 'AHD',
          datumHorizontal: [...datums.keys()].join(', ') || null, datumShiftM: Math.round(Math.max(0, ...datums.values()) * 100) / 100,
        },
        ms: now() - started,
      };
    } catch (e) {
      const transient = e instanceof LidarError ? e.transient : true;
      // Messages built here never contain keys, signatures or headers.
      return { grid: null, note: `LiDAR unavailable (${String(e?.message || 'error').replace(/[^\x20-\x7e]/g, '').slice(0, 100)}), 5 m DEM used`, transient, reason: 'error' };
    }
  }

  return { enabled, load };
}
