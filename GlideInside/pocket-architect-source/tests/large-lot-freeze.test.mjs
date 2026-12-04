// Freeze guard for very large commercial lots (the Grafton Shoppingworld site froze the browser for over 45 s, 04/12/2026).
// The slow part was the automatic car park: the comb was tried at up to 31 spine positions, each scanning every aisle at every module offset
// across the full lot width. These tests build a synthetic 40,000 m2 lot (200 m x 200 m) with fine terrain and check the layout, the 3D model
// and both plan sets finish inside a time budget. Budgets are generous (about 3 to 4 times a quiet machine) so a loaded runner does not flake.
import test from 'node:test';
import assert from 'node:assert/strict';
import { commercialCase, withTerrain, recordingPDF } from './helpers/planset-fixtures.mjs';
import { exportPlanSet } from '../src/premium/exporters/planset/index.js';
import { toEngineeringPDF } from '../src/premium/exporters/eng/index.js';
import { buildModel, disposeModel } from '../src/viewer3d/build.js';
import { thinGrid, terrainContours, MAX_CONTOUR_NODES } from '../src/premium/exporters/planset/contours.js';
import { yieldToMain } from '../src/lib/idle.js';

const W = 200000; // 200 m x 200 m = 40,000 m2
const time = async (fn) => { const t0 = performance.now(); const r = await fn(); return { ms: performance.now() - t0, r }; };
let shared = null;
async function bigLot() {
  if (!shared) {
    const t = await time(() => { const p = commercialCase('self-storage', 'none', { width: W, depth: W }); withTerrain(p, { w: W, d: W, fall: 12, cross: 0.01, bump: 0.3, cellMm: 1000 }); return p; });
    shared = t;
  }
  return shared;
}

test('freeze: the car park layout of a 40,000 m2 lot (self storage, 1 m terrain) is built inside the budget', { timeout: 300000 }, async () => {
  const { ms, r: p } = await bigLot();
  assert.ok(p.site.lot.areaM2 >= 39000, `lot area ${p.site.lot.areaM2}`);
  // About 6 s on a quiet machine, 46 s with the whole suite running at once; the old search took over 2 minutes on this lot.
  assert.ok(ms < 90000, `layout took ${Math.round(ms)} ms (was over 45 s)`);
  assert.ok(p.commercial, 'a commercial design');
});

test('freeze: the 3D model of the large lot builds inside the budget', { timeout: 300000 }, async () => {
  const { r: p } = await bigLot();
  const { ms, r } = await time(() => buildModel(p, {}));
  disposeModel(r);
  assert.ok(ms < 15000, `3D build took ${Math.round(ms)} ms`);
});

test('freeze: the commercial plan set and the engineering plan set of the large lot are built inside the budget', { timeout: 300000 }, async () => {
  const { r: p } = await bigLot();
  const a = await time(async () => { const { Rec } = recordingPDF(); return exportPlanSet({ project: p, kind: 'commercial', download: false, jsPDF: Rec, fetchSite: null, aerial: null }); });
  assert.ok(a.r.sheets.length >= 3, 'sheets were drawn');
  assert.ok(a.ms < 30000, `commercial plan set took ${Math.round(a.ms)} ms`);
  const b = await time(async () => { const { Rec } = recordingPDF(); return toEngineeringPDF(p, { jsPDF: Rec }); });
  assert.ok(b.r.length > 1000, 'a PDF came back');
  assert.ok(b.ms < 30000, `engineering plan set took ${Math.round(b.ms)} ms`);
});

test('freeze: a very fine levels grid is thinned before it is contoured, and a coarse one is left alone', () => {
  const grid = (n, cell) => ({ cols: n, rows: n, cellMm: cell, x0: 0, y0: 0, values: Array.from({ length: n * n }, (_, k) => 100 + (k % n) * 0.01 + Math.floor(k / n) * 0.02) });
  const small = grid(100, 1000);
  assert.equal(thinGrid(small), small, 'an ordinary grid is returned as it is');
  const big = grid(900, 500); // 810,000 nodes
  const t = thinGrid(big);
  assert.ok(t.cols * t.rows <= MAX_CONTOUR_NODES, `${t.cols * t.rows} nodes`);
  assert.ok(t.cellMm > big.cellMm);
  assert.equal(t.values[0], big.values[0]);
  assert.equal(t.values[1], big.values[Math.round(t.cellMm / big.cellMm)]);
  const lot = { terrain: big };
  const t0 = performance.now();
  const lines = terrainContours(lot, { minor: 0.5, major: 2 });
  assert.ok(lines.length > 0);
  assert.ok(performance.now() - t0 < 8000, 'contours of an 810,000 node grid stay quick');
});

test('freeze: yieldToMain gives other tasks a turn', async () => {
  let ran = false;
  setTimeout(() => { ran = true; }, 0);
  await yieldToMain();
  await yieldToMain();
  assert.equal(ran, true);
});
