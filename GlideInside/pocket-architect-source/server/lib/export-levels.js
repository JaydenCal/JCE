// PDF export only: swap the project's ground levels for the NSW 1 m LiDAR DEM when it is available, else keep the 5 m levels and say so.
// The lot load path (viewer, editor, 3D) is NOT touched: it keeps the 5 m DEM. At export the lot's terrain grid, contours and floor level are
// rebuilt from a 1 m grid, so contours, grading and the 3D views printed in the PDF use it. The source is written to
// site.lot.provenance.elevation.elevationSource, which the plan set exporters print (planset/levels-source.js).
//
// Never throws and never fails an export. The 1 m fetch has about 10 s (LIDAR_EXPORT_MS); the finished surface is cached per lot box so a
// re-export is fast.

import { contourLines, fillGaps, gridRange } from '../../src/site/contours.js';
import { siteToPlan, round, zoneForSrid } from '../../src/site/geo.js';
import { buildContours, defaultFloorRL } from '../../src/site/model.js';

export const LIDAR_EXPORT_MS = 10000;
const MAX_NODES = 160000;
const TTL_SEC = 7 * 86400;

/** The MGA box of the lot's terrain grid, or null. Plan mm: x east, y down (northing maps to -y), origin = MGA point of plan (0, 0). */
export function terrainBox(lot) {
  const t = lot?.terrain;
  if (!t?.cols || !t?.rows || !t?.cellMm || !lot?.origin) return null;
  const minE = lot.origin.e + t.x0 / 1000;
  const maxN = lot.origin.n - t.y0 / 1000;
  return { minE, maxN, maxE: minE + ((t.cols - 1) * t.cellMm) / 1000, minN: maxN - ((t.rows - 1) * t.cellMm) / 1000 };
}

/** Build the 1 m surface for the lot box from a lidar grid: { terrain, contours, provenance, min, max } in the project's plan units. */
export function lidarSurface({ lid, box, origin, minor, major }) {
  let cell = 1;
  const nodes = (c) => (Math.floor((box.maxE - box.minE) / c) + 1) * (Math.floor((box.maxN - box.minN) / c) + 1);
  while (nodes(cell) > MAX_NODES) cell *= 1.25;
  cell = round(cell, 2);
  const cols = Math.floor((box.maxE - box.minE) / cell) + 1;
  const rows = Math.floor((box.maxN - box.minN) / cell) + 1;
  const values = new Array(cols * rows);
  let valid = 0;
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) {
      const z = lid.grid.sample(box.minE + i * cell, box.maxN - j * cell);
      values[j * cols + i] = z;
      if (z != null) valid++;
    }
  }
  if (!valid) return null;
  const grid = { cols, rows, cell, x0: round(box.minE - origin.e, 3), y0: round(box.maxN - origin.n, 3), values };
  fillGaps(grid);
  const vals = grid.values.map((v) => round(v, 2));
  grid.values = vals;
  const p = siteToPlan([grid.x0, grid.y0]);
  const terrain = { cols, rows, cellMm: Math.round(cell * 1000), x0: p.x, y0: p.y, values: vals };
  const contours = buildContours({ contours: contourLines(grid, { minor, major }) });
  const { min, max } = gridRange(grid);
  const src = lid.source;
  const provenance = {
    source: `NSW LiDAR 1 m DEM (${src.label}), NSW Spatial Services ELVIS`, resolutionM: 1, datum: 'AHD', copyright: 'Spatial Services, NSW Department of Customer Service',
    note: `Levels from NSW LiDAR 1 m DEM (${src.label}), interpolated, not survey`, elevationSource: src,
  };
  return { terrain, contours, provenance, min, max };
}

/**
 * Why the 1 m levels were not used, as a short code a live test can read: no-keys, no-coverage, index-error, s3-403, s3-error, timeout, no-data, error,
 * and from this module: not-nsw, no-terrain, no-box, no-source. (The ELVIS secrets themselves are never in a note, a header or a log.)
 */
export function levelsReason(r) {
  if (r?.reason === 'not-configured') return 'no-keys';
  if (r?.reason === 'no-coverage' || r?.reason === 'no-data') return r.reason;
  const n = String(r?.note || '');
  if (/took longer|timed out|time budget/i.test(n)) return 'timeout';
  if (/tile index/i.test(n)) return 'index-error';
  if (/access refused/i.test(n)) return 's3-403';
  if (/tile read/i.test(n)) return 's3-error';
  return r?.reason || 'error';
}

/** Mutates project.site.lot. Returns { status: 'lidar-1m' | 'dem-5m' | 'skipped', reason, note?, ms }. The same fields ride in elevationSource.reason. */
export async function applyExportLevels(project, { lidarSource, cache = null, now = () => Date.now() } = {}) {
  const lot = project?.site?.lot;
  const t0 = now();
  if (!lot) return { status: 'skipped', reason: 'no-lot', ms: 0 };
  if (lot.state !== 'NSW') return { status: 'skipped', reason: 'not-nsw', ms: 0 };
  if (!lot.terrain) return { status: 'skipped', reason: 'no-terrain', ms: 0 };
  const setFallback = (note, reason = 'error') => {
    const prev = lot.provenance?.elevation || {};
    lot.provenance = { ...(lot.provenance || {}), elevation: { ...prev, elevationSource: { kind: 'dem-5m', reason, ...(note ? { note } : {}) } } };
    return { status: 'dem-5m', reason, note, ms: now() - t0 };
  };
  try {
    const box = terrainBox(lot);
    if (!box) return setFallback('The lot terrain box could not be read, 5 m DEM used', 'no-box');
    if (!lidarSource) return setFallback('LiDAR not available at export, 5 m DEM used', 'no-source');
    const minor = lot.contourInterval?.minor || 0.5;
    const major = lot.contourInterval?.major || 2.5;
    const r = (v) => Math.round(v * 10) / 10;
    const key = `export-levels:v2:${lot.zone}:${[box.minE, box.minN, box.maxE, box.maxN].map(r).join(',')}:${lot.origin.e},${lot.origin.n}:${minor}:${major}:${lidarSource.enabled() ? 'L' : 'n'}`;
    let surface = null;
    if (cache) {
      const hit = await cache.get(key);
      if (hit) { try { surface = JSON.parse(typeof hit.body === 'string' ? hit.body : new TextDecoder().decode(hit.body)); } catch { surface = null; } }
    }
    if (!surface) {
      // A hard stop at the budget (plus a little for the decode), whatever the source does: the export never waits longer for the 1 m levels.
      let timer = 0;
      const late = new Promise((r) => { timer = setTimeout(() => r({ grid: null, reason: 'timeout', note: 'LiDAR took longer than the export allows, 5 m DEM used' }), LIDAR_EXPORT_MS + 1500); });
      const lid = await Promise.race([lidarSource.load({ box, zone: lot.zone || zoneForSrid(Number(lot.srid)), cell: 1 }), late]).finally(() => clearTimeout(timer));
      if (!lid.grid) return setFallback(lid.note, levelsReason(lid));
      surface = lidarSurface({ lid, box, origin: lot.origin, minor, major });
      if (!surface) return setFallback('NSW LiDAR 1 m DEM has no ground returns for this lot, 5 m DEM used', 'no-data');
      if (cache) { try { await cache.put(key, { body: JSON.stringify(surface), headers: { 'content-type': 'application/json' } }, TTL_SEC); } catch { /* optional */ } }
    }
    lot.terrain = surface.terrain;
    lot.contours = surface.contours;
    lot.provenance = { ...(lot.provenance || {}), elevation: surface.provenance };
    if (lot.floorRLAuto !== false) lot.floorRL = defaultFloorRL(lot);
    return { status: 'lidar-1m', reason: 'ok', ms: now() - t0 };
  } catch (e) {
    return setFallback(`LiDAR unavailable (${String(e?.message || 'error').replace(/[^\x20-\x7e]/g, '').slice(0, 80)}), 5 m DEM used`, 'error');
  }
}
