// Converts the Cole Building Group review layouts (GlideInside_builder_models/*.json, mm, y up, street at y=0)
// into Glide Inside house projects through the app's own operations registry, and writes
// cole-building-group.json: [{ name, description, project }] for the admin house import.
// Run from pocket-architect-source/src:  node <this file> <models dir> <out file>
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';

const SRC = process.cwd();
const imp = (p) => import(pathToFileURL(path.join(SRC, p)).href);
const { createProject, validate } = await imp('model/schema.js');
const { applyOp, classifyWalls, endMargins } = await imp('model/ops.js');
const G = await imp('model/geometry.js');
const { catalogue } = await imp('catalogue/index.js');
const { Plan } = await imp('catalogue/tpl/kit.js');
const { makeFurnisher } = await imp('catalogue/tpl/furnisher.js');
let lint = null;
try { lint = (await imp('catalogue/tpl/lint.js')); } catch { lint = null; }

const [modelsDir, outFile] = process.argv.slice(2);
const DESIGNS = [
  { file: 'fischer.json', name: 'Fischer', description: 'Cole Building Group Estate series, Fischer. Single storey, 4 bedrooms plus study, open plan kitchen, dining and living, front porch and rear alfresco.' },
  { file: 'watters.json', name: 'Watters', description: 'Cole Building Group Lifestyle series, Watters. Single storey, 3 bedrooms, single garage, porch and rear alfresco.' },
  { file: 'watson.json', name: 'Watson Duplex', description: 'Cole Building Group Duplex series, Watson. Mirrored duplex, two 3 bedroom units each with a single garage, front porch and rear alfresco.' },
  { file: 'keogh.json', name: 'Keogh', description: 'Cole Building Group Two Storey series, Keogh. Double storey, 5 bedrooms, double garage, rumpus downstairs, upstairs living with deck over the alfresco.' },
];
const OX = 3000, OY = 3000, EXT = 250, INT = 90;

function insetPoly(pts, d) {
  const n = pts.length, out = [];
  const nrm = (a, b) => { const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1; return [-dy / l, dx / l]; };
  const inter = (p1, p2, p3, p4) => { const d1x = p2[0] - p1[0], d1y = p2[1] - p1[1], d2x = p4[0] - p3[0], d2y = p4[1] - p3[1], den = d1x * d2y - d1y * d2x; if (Math.abs(den) < 1e-9) return null; const t = ((p3[0] - p1[0]) * d2y - (p3[1] - p1[1]) * d2x) / den; return [p1[0] + d1x * t, p1[1] + d1y * t]; };
  for (let i = 0; i < n; i++) {
    const p0 = pts[(i - 1 + n) % n], p1 = pts[i], p2 = pts[(i + 1) % n];
    const n1 = nrm(p0, p1), n2 = nrm(p1, p2);
    const a1 = [p0[0] + n1[0] * d, p0[1] + n1[1] * d], b1 = [p1[0] + n1[0] * d, p1[1] + n1[1] * d];
    const a2 = [p1[0] + n2[0] * d, p1[1] + n2[1] * d], b2 = [p2[0] + n2[0] * d, p2[1] + n2[1] * d];
    out.push(inter(a1, b1, a2, b2) || b1);
  }
  return out;
}
const area2 = (p) => { let a = 0; for (let i = 0; i < p.length; i++) { const q = p[i], r = p[(i + 1) % p.length]; a += q[0] * r[1] - r[0] * q[1]; } return a; };

function roomType(name) {
  const n = name.toLowerCase().replace(/^u[12] /, '');
  const rules = [[/ens/, 'ensuite'], [/^wc|powder/, 'wc'], [/bath/, 'bathroom'], [/l(au)?ndry|ldry/, 'laundry'], [/garage/, 'garage'], [/kitchen/, 'kitchen'], [/meals|dining/, 'dining'],
    [/family/, 'family'], [/living/, 'living'], [/rumpus/, 'rumpus'], [/study/, 'study'], [/bed/, 'bedroom'], [/entry/, 'entry'], [/hall|landing/, 'hall'], [/wir|wiw|robe/, 'robe'],
    [/pantry|wip/, 'pantry'], [/linen|store|stor/, 'store'], [/media/, 'media']];
  for (const [re, t] of rules) if (re.test(n)) return t;
  return 'other';
}
const outdoorType = (name) => (/deck|balcony/i.test(name) ? 'deck' : /porch|verandah/i.test(name) ? 'verandah' : 'alfresco');

const FIX = { bench: 'kitchen_bench', island: 'kitchen_island', bath: 'bath', shower: 'shower_900', toilet: 'toilet', vanity: 'vanity_single', robe: 'wardrobe', wardrobe: 'wardrobe', fridge: 'fridge', pantry: 'pantry_unit', laundry: 'laundry_tub', tub: 'laundry_tub', desk: 'desk' };

// ---- room raster: owner per cell, merge open plan zones, trace polygons ------------------------------------------
const CELL = 10;
const OPEN_TYPES = new Set(['kitchen', 'dining', 'living', 'family', 'media']);
const baseName = (n) => String(n || '').toLowerCase().replace(/^u[12] /, '').trim();
const TYPE_PRIORITY = ['living', 'family', 'kitchen', 'dining', 'media'];

function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
  const t = L2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L2)) : 0;
  return Math.hypot(px - (ax + dx * t), py - (ay + dy * t));
}

function traceLoops(edges, nx) {
  const loops = [];
  const used = new Set();
  const keyXY = (k) => [k % (nx + 1), Math.floor(k / (nx + 1))];
  for (const [startKey, outs] of edges) {
    for (let oi = 0; oi < outs.length; oi++) {
      const id0 = startKey + ':' + outs[oi];
      if (used.has(id0)) continue;
      const pts = [];
      let cur = startKey, nxt = outs[oi];
      let guard = 0;
      while (guard++ < 5e6) {
        used.add(cur + ':' + nxt);
        pts.push(cur);
        const cand = (edges.get(nxt) || []).filter((o) => !used.has(nxt + ':' + o));
        if (!cand.length) { cur = nxt; break; }
        let pick = cand[0];
        if (cand.length > 1) {
          // pinch point: turn left of the incoming direction so each loop stays a simple outline
          const [cx, cy] = keyXY(cur), [mx, my] = keyXY(nxt);
          const din = [mx - cx, my - cy];
          let bestS = -Infinity;
          for (const o of cand) { const [ox, oy] = keyXY(o); const dd = [ox - mx, oy - my]; const sc = din[0] * dd[1] - din[1] * dd[0]; if (sc > bestS) { bestS = sc; pick = o; } }
        }
        cur = nxt; nxt = pick;
        if (cur === startKey && nxt === outs[oi]) break;
        if (cur === startKey) { /* closed */ if (!(edges.get(cur) || []).some((o) => !used.has(cur + ':' + o))) break; }
      }
      loops.push(pts.map(keyXY));
    }
  }
  return loops;
}
// jogs of 100 mm or less (the layout rectangles of one room differ by a few mm) are snapped onto the longer edge
const snapJogs = (pts, tol = 100) => {
  let a = pts.map((p) => p.slice());
  for (const ax of [0, 1]) {
    const w = new Map();
    for (let i = 0; i < a.length; i++) {
      const p = a[i], q = a[(i + 1) % a.length];
      if (p[ax] === q[ax]) w.set(p[ax], (w.get(p[ax]) || 0) + Math.abs(p[1 - ax] - q[1 - ax]));
    }
    const vals = [...new Set(a.map((p) => p[ax]))].sort((x, y) => x - y);
    const map = new Map();
    let grp = [vals[0]];
    const flush = () => { const best = grp.reduce((m, v) => ((w.get(v) || 0) > (w.get(m) || 0) ? v : m), grp[0]); for (const v of grp) map.set(v, best); };
    for (let i = 1; i < vals.length; i++) { if (vals[i] - vals[i - 1] <= tol) grp.push(vals[i]); else { flush(); grp = [vals[i]]; } }
    flush();
    a = a.map((p) => { const q = p.slice(); q[ax] = map.get(p[ax]); return q; });
  }
  return a.filter((p, i) => { const q = a[(i + 1) % a.length]; return p[0] !== q[0] || p[1] !== q[1]; });
};
const simplify = (pts) => {
  let a = pts.slice();
  let changed = true;
  while (changed && a.length > 3) {
    changed = false;
    const out = [];
    for (let i = 0; i < a.length; i++) {
      const p0 = a[(i - 1 + a.length) % a.length], p1 = a[i], p2 = a[(i + 1) % a.length];
      if ((p1[0] - p0[0]) * (p2[1] - p1[1]) - (p1[1] - p0[1]) * (p2[0] - p1[0]) === 0) { changed = true; continue; }
      out.push(p1);
    }
    a = out;
  }
  return a;
};

/** Rooms of one level as polygons in layout coordinates: [{ name, type, poly }] and notes. */
function rasterRooms(L, cl, wallsAll, voids, notes) {
  const rooms = (L.rooms || []).filter((r) => !/^stair landing$/i.test(r.name));
  const xs = cl.map((q) => q[0]), ys = cl.map((q) => q[1]);
  const gx0 = Math.floor(Math.min(...xs) / CELL) * CELL - CELL, gy0 = Math.floor(Math.min(...ys) / CELL) * CELL - CELL;
  const nx = Math.ceil((Math.max(...xs) - gx0) / CELL) + 2, ny = Math.ceil((Math.max(...ys) - gy0) / CELL) + 2;
  const inPoly = (poly, x, y) => { let c = false; for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) { const [xi, yi] = poly[i], [xj, yj] = poly[j]; if (((yi > y) !== (yj > y)) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c; } return c; };
  const own = new Int32Array(nx * ny).fill(-1); // -1 free, -2 outside or void
  const inside = new Uint8Array(nx * ny);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const x = gx0 + (i + 0.5) * CELL, y = gy0 + (j + 0.5) * CELL;
    if (!inPoly(cl, x, y) || voids.some((v) => inPoly(v, x, y))) own[j * nx + i] = -2; else inside[j * nx + i] = 1;
  }
  const E = 45;
  const pieces = [];
  rooms.forEach((r, idx) => pieces.push({ idx, x0: r.x - E, y0: r.y - E, x1: r.x + r.w + E, y1: r.y + r.d + E }));
  // edges of the layout rectangles that differ by a few mm (rounding on the plan) are made equal
  for (const keys of [['x0', 'x1'], ['y0', 'y1']]) {
    const cnt = new Map();
    for (const pc of pieces) for (const k of keys) cnt.set(pc[k], (cnt.get(pc[k]) || 0) + 1);
    const vals = [...cnt.keys()].sort((a, b) => a - b);
    const map = new Map(); let grp = [vals[0]];
    const flush = () => { const best = grp.reduce((m, v) => (cnt.get(v) > cnt.get(m) ? v : m), grp[0]); for (const v of grp) map.set(v, best); };
    for (let i = 1; i < vals.length; i++) { if (vals[i] - vals[i - 1] <= 25) grp.push(vals[i]); else { flush(); grp = [vals[i]]; } }
    flush();
    for (const pc of pieces) for (const k of keys) pc[k] = map.get(pc[k]);
  }
  pieces.sort((a, b) => (a.x1 - a.x0) * (a.y1 - a.y0) - (b.x1 - b.x0) * (b.y1 - b.y0)); // a small room (a robe) is cut out of a big one
  for (const pc of pieces) {
    const i0 = Math.max(0, Math.floor((pc.x0 - gx0) / CELL)), i1 = Math.min(nx - 1, Math.ceil((pc.x1 - gx0) / CELL) - 1);
    const j0 = Math.max(0, Math.floor((pc.y0 - gy0) / CELL)), j1 = Math.min(ny - 1, Math.ceil((pc.y1 - gy0) / CELL) - 1);
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const x = gx0 + (i + 0.5) * CELL, y = gy0 + (j + 0.5) * CELL;
      if (x < pc.x0 || x > pc.x1 || y < pc.y0 || y > pc.y1) continue;
      if (own[j * nx + i] === -1) own[j * nx + i] = pc.idx;
    }
  }
  // filler rooms: every free cell that a plain hall must cover (so internal walls read as internal), as rectangles of at least 200 mm
  const free = new Uint8Array(nx * ny);
  for (let k = 0; k < own.length; k++) free[k] = own[k] === -1 ? 1 : 0;
  // a filler never crosses an internal wall: cells in a wall band are left for the thin gap pass (each side takes its half)
  for (const w of wallsAll) {
    const t = (w[4] || INT) / 2;
    const i0 = Math.max(0, Math.floor((Math.min(w[0], w[2]) - t - gx0) / CELL)), i1 = Math.min(nx - 1, Math.ceil((Math.max(w[0], w[2]) + t - gx0) / CELL));
    const j0 = Math.max(0, Math.floor((Math.min(w[1], w[3]) - t - gy0) / CELL)), j1 = Math.min(ny - 1, Math.ceil((Math.max(w[1], w[3]) + t - gy0) / CELL));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) if (segDist(gx0 + (i + 0.5) * CELL, gy0 + (j + 0.5) * CELL, w[0], w[1], w[2], w[3]) <= t) free[j * nx + i] = 0;
  }
  const names = rooms.map((r) => r.name);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    if (!free[j * nx + i]) continue;
    let w = 0; while (i + w < nx && free[j * nx + i + w]) w++;
    let h = 1; const rowFree = (jj) => { for (let k = 0; k < w; k++) if (!free[jj * nx + i + k]) return false; return true; };
    while (j + h < ny && rowFree(j + h)) h++;
    for (let jj = j; jj < j + h; jj++) for (let k = 0; k < w; k++) free[jj * nx + i + k] = 0;
    if (w * h * CELL * CELL < 250000 || w < 20 || h < 20) continue;
    const id = names.length; names.push('');
    for (let jj = j; jj < j + h; jj++) for (let k = 0; k < w; k++) own[jj * nx + i + k] = id;
  }
  const nearExt = (x, y) => cl.some((a, k) => { const b = cl[(k + 1) % cl.length]; return segDist(x, y, a[0], a[1], b[0], b[1]) < 300; });
  // thin gaps left in wall bands (up to 90 mm) go to the room they touch, so room outlines have no notches
  for (let pass = 0; pass < 9; pass++) {
    const upd = [];
    for (let j = 1; j < ny - 1; j++) for (let i = 1; i < nx - 1; i++) {
      if (own[j * nx + i] !== -1) continue;
      if (nearExt(gx0 + (i + 0.5) * CELL, gy0 + (j + 0.5) * CELL)) continue;
      const nb = [own[j * nx + i - 1], own[j * nx + i + 1], own[(j - 1) * nx + i], own[(j + 1) * nx + i]].filter((v) => v >= 0);
      if (!nb.length) continue;
      const tally = new Map(); for (const v of nb) tally.set(v, (tally.get(v) || 0) + 1);
      upd.push([j * nx + i, [...tally.entries()].sort((a, b) => b[1] - a[1])[0][0]]);
    }
    for (const [k, v] of upd) own[k] = v;
  }
  const typeOf = (n) => (n === undefined ? 'hall' : roomType(n));
  const types = names.map((n) => (n === '' ? 'hall' : typeOf(n)));
  // merge pieces of one room, and open plan zones with no wall between them
  const parent = names.map((_, i) => i);
  const find = (a) => { while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; } return a; };
  const union = (a, b) => { a = find(a); b = find(b); if (a !== b) parent[b] = a; };
  const pair = new Map();
  const wallNear = (x, y) => wallsAll.some((w) => segDist(x, y, w[0], w[1], w[2], w[3]) <= (w[4] || INT) / 2 + 15);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const a = own[j * nx + i]; if (a < 0) continue;
    for (const [di, dj] of [[1, 0], [0, 1]]) {
      const ii = i + di, jj = j + dj; if (ii >= nx || jj >= ny) continue;
      const b = own[jj * nx + ii]; if (b < 0 || b === a) continue;
      const k = a < b ? `${a}|${b}` : `${b}|${a}`;
      const rec = pair.get(k) || { a: Math.min(a, b), b: Math.max(a, b), len: 0, open: 0 };
      rec.len += CELL;
      const mx = gx0 + (di ? (i + 1) * CELL : (i + 0.5) * CELL), my = gy0 + (dj ? (j + 1) * CELL : (j + 0.5) * CELL);
      if (!wallNear(mx, my)) rec.open += CELL;
      pair.set(k, rec);
    }
  }
  const merged = [];
  if (process.env.DBG_PAIRS && L.name === process.env.DBG_PAIRS) for (const rec of pair.values()) console.log('PAIR', JSON.stringify(names[rec.a]), rec.a, JSON.stringify(names[rec.b]), rec.b, rec.len, rec.open);
  for (const rec of pair.values()) {
    const na = baseName(names[rec.a]), nb = baseName(names[rec.b]);
    if (rec.len >= 100 && na === nb && na !== '') union(rec.a, rec.b);
    else if (rec.open >= 600 && OPEN_TYPES.has(types[rec.a]) && OPEN_TYPES.has(types[rec.b])) { union(rec.a, rec.b); merged.push(`${names[rec.a]} + ${names[rec.b]}`); }
    else if (rec.open >= 600 && (na === '' || nb === '') && rec.len >= 300 && types[rec.a] === 'hall' && types[rec.b] === 'hall') union(rec.a, rec.b);
  }
  // a nook, cupboard or recess with an open side (a desk space, a linen recess, a robe with no wall) belongs to the room it opens onto
  names.forEach((n, i) => {
    if (!/desk|nook|linen|robe|wiw|wir|pantry|store/i.test(n)) return;
    let best = null;
    for (const rec of pair.values()) { if (rec.a !== i && rec.b !== i) continue; if (!best || rec.open > best.open) best = rec; }
    if (best && best.open >= 400) { union(best.a, best.b); merged.push(`${n} into ${names[best.a === i ? best.b : best.a]}`); }
  });
  // a filler nook (no name, e.g. the space inside a bedroom door) that is open to exactly one private room belongs to that room
  {
    const groups = new Map();
    names.forEach((n, i) => { const g = find(i); if (!groups.has(g)) groups.set(g, []); groups.get(g).push(i); });
    for (const [g, mem] of groups) {
      if (mem.some((m) => names[m] !== '')) continue;
      const opens = new Map();
      for (const rec of pair.values()) {
        const ia = mem.includes(rec.a), ib = mem.includes(rec.b);
        if (ia === ib || rec.open < 300) continue;
        const o = find(ia ? rec.b : rec.a);
        opens.set(o, (opens.get(o) || 0) + rec.open);
      }
      if (opens.size !== 1) continue;
      const [o] = [...opens.keys()];
      const named = names.map((n, i) => i).filter((i) => find(i) === o && names[i] !== '');
      if (!named.some((i) => /bedroom|ensuite|bathroom|study|robe|laundry|wc/.test(types[i]))) continue;
      union(o, g); merged.push(`door nook into ${names[named[0]]}`);
    }
  }
  if (merged.length) notes.push(`open plan: ${[...new Set(merged)].join(', ')}`);
  // trace
  const label = new Int32Array(nx * ny).fill(-1);
  for (let k = 0; k < own.length; k++) if (own[k] >= 0) label[k] = find(own[k]);
  const edgesBy = new Map();
  const addEdge = (lab, a, b) => { let m = edgesBy.get(lab); if (!m) edgesBy.set(lab, m = new Map()); const arr = m.get(a); if (arr) arr.push(b); else m.set(a, [b]); };
  const vk = (i, j) => j * (nx + 1) + i;
  const lab = (i, j) => (i < 0 || j < 0 || i >= nx || j >= ny ? -1 : label[j * nx + i]);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const a = label[j * nx + i]; if (a < 0) continue;
    if (lab(i, j - 1) !== a) addEdge(a, vk(i, j), vk(i + 1, j));
    if (lab(i + 1, j) !== a) addEdge(a, vk(i + 1, j), vk(i + 1, j + 1));
    if (lab(i, j + 1) !== a) addEdge(a, vk(i + 1, j + 1), vk(i, j + 1));
    if (lab(i - 1, j) !== a) addEdge(a, vk(i, j + 1), vk(i, j));
  }
  // room edges that run along a wall are put exactly on its centreline
  const vx = wallsAll.filter((w) => Math.abs(w[0] - w[2]) < 1).map((w) => w[0]), hy = wallsAll.filter((w) => Math.abs(w[1] - w[3]) < 1).map((w) => w[1]);
  const near = (v, list) => { let b = null; for (const q of list) if (Math.abs(q - v) <= 45 && (b == null || Math.abs(q - v) < Math.abs(b - v))) b = q; return b == null ? v : b; };
  const snapWalls = (loop) => simplify(loop.map(([x, y]) => [near(x, vx), near(y, hy)]).filter((p, i, a) => { const q = a[(i + 1) % a.length]; return p[0] !== q[0] || p[1] !== q[1]; }));
  const out = [];
  for (const [labId, edges] of edgesBy) {
    const loops = traceLoops(edges, nx).map((l) => snapWalls(simplify(snapJogs(simplify(l.map(([i, j]) => [gx0 + i * CELL, gy0 + j * CELL])), 15))));
    const outer = loops.filter((l) => area2(l) > 0), holes = loops.filter((l) => area2(l) < 0);
    if (holes.length) notes.push(`room ${names[labId] || 'hall'} has a hole, outline traced without it`);
    // the members of this merged room, by area
    const members = [...new Set(names.map((n, i) => i).filter((i) => find(i) === labId))];
    const area = new Map(); for (let k = 0; k < label.length; k++) if (label[k] === labId) { const o = own[k]; area.set(o, (area.get(o) || 0) + 1); }
    const named = [...area.entries()].filter(([o]) => names[o] !== '').sort((x, y) => y[1] - x[1]).map(([o]) => baseName(names[o]) ? names[o] : '');
    const uniq = []; for (const n of named) if (!uniq.some((u) => baseName(u) === baseName(n))) uniq.push(n);
    if (uniq.length > 1) { const keep = uniq.filter((u) => !/^(desk|nook|linen|robe|wiw|wir|pantry|store)/i.test(baseName(u))); if (keep.length) uniq.splice(0, uniq.length, ...keep); } // a cupboard or recess does not rename the room it opens onto
    const typesIn = members.map((m) => types[m]);
    const type = TYPE_PRIORITY.find((t) => typesIn.includes(t) && uniq.length > 1) || (uniq.length ? roomType(uniq[0]) : 'hall');
    const prefix = (uniq[0] || '').match(/^U[12] /i)?.[0] || '';
    const name = uniq.length ? (uniq.length === 1 ? uniq[0] : prefix + uniq.map((u) => baseName(u)).join(' / ')) : '';
    const nolabel = uniq.length === 0 || members.every((m) => (rooms[m] || {}).nolabel || names[m] === '');
    for (const loop of outer) out.push({ name, type, poly: loop, nolabel, members: uniq });
  }
  return out;
}

function build(spec, meta) {
  const p = createProject({ name: meta.name, type: 'house' });
  const EXTL0 = spec.levels[0].wallThickness || EXT;
  p.settings.extWall = EXTL0; p.settings.intWall = INT; p.settings.floorToFloor = 3000;
  const ctx = { catalogue };
  const run = (op, a) => applyOp(p, op, a, ctx);
  let H = 0; spec.levels.forEach((L) => L.outline.forEach((q) => { H = Math.max(H, q[1]); }));
  (spec.levels[0].outdoor || []).forEach((o) => { H = Math.max(H, o.y + o.d); });
  const X = (x) => Math.round(x + OX), Y = (y) => Math.round(H - y + OY);
  const T = (x, y) => ({ x: X(x), y: Y(y) });
  const notes = [], problems = [];
  const roofSpec = spec.roof || {};
  const levelIds = [];
  const openingChecks = [];
  const intIds = new Set();
  const floorRise = (spec.levels[1]?.z ?? 3300) - (spec.levels[0].z ?? 300);
  if (spec.levels.length > 1) p.settings.floorToFloor = floorRise;
  spec.levels.forEach((L, li) => {
    const lid = li === 0 ? p.levels[0].id : run('add_level', { name: L.name || 'First', copy_outline: false }).id;
    levelIds.push(lid);
    const lvl = p.levels.find((l) => l.id === lid);
    const EXTL = L.wallThickness || EXT;
    run('update_level', { id: lid, ceiling_height: L.wallHeight || 2700 });
    if (li > 0) run('update_level', { id: lid, elevation: Math.round((L.z || 3300) - (spec.levels[0].z || 300)) });
    run('set_roof', { level: lid, type: 'hip', pitch: roofSpec.pitch || 22.5, overhang: roofSpec.overhang ?? 450, enabled: true });
    // Dutch gables: a block with "dutch": "front" | "rear" | "both" gets a gablet at the ridge end(s) facing the street (layout y low = app south)
    const gablets = [];
    for (const blk of roofSpec.blocks || []) {
      if (!blk.dutch || (blk.level ?? 0) !== li) continue;
      const ridge = blk.ridge || (blk.w >= blk.d ? 'x' : 'y');
      if (ridge !== 'y') { notes.push(`dutch gable on a ridge along x is not set up (${blk.x},${blk.y})`); continue; }
      const ends = blk.dutch === 'front' ? ['s'] : blk.dutch === 'rear' ? ['n'] : ['s', 'n'];
      const c = T(blk.x + blk.w / 2, blk.y + blk.d / 2);
      const hrBlk = (Math.min(blk.w, blk.d) / 2) * Math.tan(((roofSpec.pitch || 22.5) * Math.PI) / 180);
      gablets.push({ x: c.x, y: c.y, ends, size: Math.max(300, Math.min(1800, Math.round((0.75 * hrBlk) / 50) * 50)) }); // the gablet stands about three quarters of the way up its wing
    }
    if (gablets.length) run('set_roof', { level: lid, gablets });
    // exterior walls on the centreline of the outline, at the thickness the plan gives for this level
    const out = area2(L.outline) < 0 ? L.outline.slice().reverse() : L.outline;
    const cl = insetPoly(out, EXTL / 2);
    const extSegs = [];
    for (let i = 0; i < cl.length; i++) { const a = cl[i], b = cl[(i + 1) % cl.length]; extSegs.push([a, b]); run('add_wall', { level: lid, x1: X(a[0]), y1: Y(a[1]), x2: X(b[0]), y2: Y(b[1]), thickness: EXTL }); }
    // Internal walls: the part that lies inside an exterior wall is dropped, and a free end runs on along its own line to the exterior centreline
    const extDir = (a, b) => { const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1; return [(b[0] - a[0]) / l, (b[1] - a[1]) / l]; };
    const clipIntervals = (a, b, t) => {
      const l = Math.hypot(b[0] - a[0], b[1] - a[1]); if (!l) return [];
      const d = [(b[0] - a[0]) / l, (b[1] - a[1]) / l];
      let ivs = [[0, l]];
      for (const [ea, eb] of extSegs) {
        const ed = extDir(ea, eb);
        if (Math.abs(d[0] * ed[1] - d[1] * ed[0]) > 1e-6) continue; // not parallel
        const off = Math.abs((ea[0] - a[0]) * -d[1] + (ea[1] - a[1]) * d[0]);
        if (off > EXTL / 2 + t / 2 + 1) continue;
        const s0 = (ea[0] - a[0]) * d[0] + (ea[1] - a[1]) * d[1], s1 = (eb[0] - a[0]) * d[0] + (eb[1] - a[1]) * d[1];
        const lo = Math.min(s0, s1), hi = Math.max(s0, s1);
        ivs = ivs.flatMap(([u, v]) => (hi <= u || lo >= v ? [[u, v]] : [[u, Math.min(v, lo)], [Math.max(u, hi), v]].filter(([x, y]) => y - x > 1)));
      }
      return ivs.map(([u, v]) => [[a[0] + d[0] * u, a[1] + d[1] * u], [a[0] + d[0] * v, a[1] + d[1] * v]]);
    };
    const extend = (pt, d) => {
      let best = null;
      for (const [ea, eb] of extSegs) {
        const ed = [eb[0] - ea[0], eb[1] - ea[1]];
        const den = d[0] * ed[1] - d[1] * ed[0]; if (Math.abs(den) < 1e-9) continue;
        const s = ((ea[0] - pt[0]) * ed[1] - (ea[1] - pt[1]) * ed[0]) / den;
        const u = ((ea[0] - pt[0]) * d[1] - (ea[1] - pt[1]) * d[0]) / den;
        if (u < -0.02 || u > 1.02 || Math.abs(s) > EXTL + 10) continue;
        if (!best || Math.abs(s) < Math.abs(best.s)) best = { s, q: [pt[0] + d[0] * s, pt[1] + d[1] * s] };
      }
      return best ? best.q : pt;
    };
    const wallsAll = extSegs.map(([a, b]) => [a[0], a[1], b[0], b[1], EXTL]);
    for (const w of L.walls || []) {
      const thick = w[4] || INT;
      for (const [pa, pb] of clipIntervals([w[0], w[1]], [w[2], w[3]], thick)) {
        const d = extDir(pa, pb);
        const a = extend(pa, [-d[0], -d[1]]), b = extend(pb, d);
        if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 100) continue;
        wallsAll.push([a[0], a[1], b[0], b[1], thick]);
        try { const r = run('add_wall', { level: lid, x1: X(a[0]), y1: Y(a[1]), x2: X(b[0]), y2: Y(b[1]), thickness: thick }); for (const id of r.ids || (r.id ? [r.id] : [])) intIds.add(id); } catch (e) { notes.push(`wall ${w.join(',')}: ${e.message}`); }
      }
    }
    for (const hw of L.halfWalls || []) {
      try { const r = run('add_wall', { level: lid, x1: X(hw[0]), y1: Y(hw[1]), x2: X(hw[2]), y2: Y(hw[3]), thickness: 90 }); for (const id of r.ids || []) run('update_wall', { id, height: hw[4] || 1000 }); } catch (e) { notes.push(`half wall: ${e.message}`); }
    }
    // stair voids on this level
    for (const v of L.voids || []) {
      try { run('add_void', { level: lid, points: v.map(([x, y]) => T(x, y)), rail: 'none' }); } catch (e) { problems.push(`void: ${e.message}`); }
    }
    // rooms: one polygon per room out to the wall centrelines, open plan zones merged where the plan has no wall
    const rr = rasterRooms(L, cl, wallsAll.filter((w) => !(L.halfWalls || []).some((h) => h[0] === w[0] && h[1] === w[1])), L.voids || [], notes);
    for (const r of rr) {
      try {
        const id = run('add_room_polygon', { level: lid, type: r.type, name: r.name, walls: false, points: r.poly.map(([x, y]) => T(x, y)).reverse() }).id;
        if (r.nolabel) { const room = lvl.rooms.find((q) => q.id === id); if (room && !r.name) room.name = ''; }
      } catch (err) { notes.push(`room ${r.name}: ${err.message}`); }
    }
    classifyWalls(p, lvl);
    for (const w of lvl.walls) if (w.kind === 'exterior' && w.thickness < EXTL) { w.kind = 'interior'; w.outside = 0; } // a layout internal wall stays internal
    for (const o of L.outdoor || []) {
      const type = li > 0 ? 'deck' : outdoorType(o.name);
      try {
        const { id } = run('add_room_polygon', { level: lid, type, name: o.name, walls: false, points: [T(o.x, o.y + o.d), T(o.x + o.w, o.y + o.d), T(o.x + o.w, o.y), T(o.x, o.y)] });
        if (li > 0) run('update_room', { id, balustrade: true });
      } catch (err) { notes.push(`outdoor ${o.name}: ${err.message}`); }
    }
    // openings, exactly where the plan puts them. A problem is reported, never a moved opening.
    const place = (o, isDoor) => {
      const ty = o.type || (isDoor ? 'door' : 'window');
      const tag = `${ty} at ${o.x},${o.y} (${L.name})`;
      const c = T(o.x, o.y);
      const horiz = o.orient !== 'v';
      let hit = null;
      for (const w of lvl.walls) {
        const dx = Math.abs(w.b.x - w.a.x), dy = Math.abs(w.b.y - w.a.y);
        if (horiz ? dx < dy : dy < dx) continue;
        const r = G.projectToSegment(c, w.a, w.b);
        if (r.tRaw < -0.001 || r.tRaw > 1.001) continue;
        if (r.d <= w.thickness / 2 + 20 && (!hit || r.d < hit.d)) hit = { wall: w, d: r.d, offset: r.along, point: r.point };
      }
      if (!hit) { problems.push(`${tag}: no wall under it`); return; }
      const wall = hit.wall;
      const a = { level: lid, wall: wall.id, offset: Math.round(hit.offset), width: Math.round(o.w), exact: true };
      {
        // a layout that overshoots its wall by 5 mm or less is moved that little (inside the 5 mm check); anything more is reported by the model
        const Lw = G.wallLength(wall), [m0, m1] = endMargins(lvl, wall);
        const lo = a.offset - a.width / 2, hi = a.offset + a.width / 2;
        if (lo < m0 && m0 - lo <= 4.5) { a.offset += Math.ceil(m0 - lo); notes.push(`${tag}: moved ${Math.ceil(m0 - lo)} mm to fit its wall (inside the 5 mm check)`); }
        else if (hi > Lw - m1 && hi - (Lw - m1) <= 4.5) { a.offset -= Math.ceil(hi - (Lw - m1)); notes.push(`${tag}: moved ${Math.ceil(hi - (Lw - m1))} mm to fit its wall (inside the 5 mm check)`); }
      }
      if (!isDoor) Object.assign(a, { kind: 'window', height: Math.round(o.h || 1200), sill: Math.round(o.sill != null ? o.sill : 2100 - (o.h || 1200)), style: (o.h || 0) >= 2000 ? 'fixed' : (o.w <= 700 ? 'double_hung' : 'sliding') });
      else if (ty === 'garage') Object.assign(a, { kind: 'garage_door', height: Math.round(o.height || o.h || 2100), sill: 0, style: 'panel' });
      else if (ty === 'slider') Object.assign(a, { kind: 'sliding_door', height: Math.round(o.height || o.h || 2100), sill: 0, style: 'sliding' });
      else {
        Object.assign(a, { kind: 'door', height: Math.round(o.h || 2040), sill: 0, style: ty === 'cavity' ? 'cavity' : 'hinged' });
        const hingeStart = o.hinge !== 'end';
        const hp = horiz ? [o.x + (hingeStart ? -1 : 1) * o.w / 2, o.y] : [o.x, o.y + (hingeStart ? -1 : 1) * o.w / 2];
        const H2 = T(hp[0], hp[1]);
        a.hinge = G.dist(H2, wall.a) <= G.dist(H2, wall.b) ? 'a' : 'b';
        const left = horiz ? [0, 1] : [-1, 0];
        const s = o.swing === '-' ? -1 : 1;
        const tgt = T(o.x + left[0] * 500 * s, o.y + left[1] * 500 * s);
        const n = G.wallNormal(wall);
        a.side = G.dot(n, G.sub(tgt, hit.point)) >= 0 ? 1 : -1;
      }
      try {
        const { id } = run('add_opening', a);
        openingChecks.push({ tag, lid, id, o, c, horiz });
      } catch (e) { problems.push(`${tag}: ${e.message}`); }
    };
    for (const d of L.doors || []) place(d, true);
    for (const w of L.windows || []) place(w, false);
    // stairs: a straight flight, or an L stair with a landing when the layout gives flight, landing and flight
    const flights = (L.stairs || []).filter((s) => s.type !== 'landing');
    const land = (L.stairs || []).find((s) => s.type === 'landing');
    if (land && flights.length === 2) {
      const [f1, f2] = flights;
      const dir1 = f1.dir || '+y', dir2 = f2.dir || '+y';
      const vec = (d) => (d.includes('x') ? [d[0] === '-' ? -1 : 1, 0] : [0, d[0] === '-' ? -1 : 1]);
      const c1 = vec(dir1), c2 = vec(dir2);
      const turn = c1[0] * c2[1] - c1[1] * c2[0] < 0 ? 'right' : 'left'; // layout is y up
      const alongX = dir1.includes('x');
      const len1 = alongX ? f1.w : f1.d, wid = alongX ? f1.d : f1.w, landDepth = alongX ? land.w : land.d;
      const ctr = T(f1.x + f1.w / 2, f1.y + f1.d / 2);
      const climbApp = [c1[0], -c1[1]];
      const rot = Math.round(Math.atan2(-climbApp[0], climbApp[1]) * 180 / Math.PI);
      const risers = f1.count + 1 + f2.count + 1;
      try { run('add_stair', { level: lid, x: ctr.x, y: ctr.y, width: Math.round(wid), rotation: rot, shape: 'L', risers, riser: f1.riserH, going: Math.round(len1 / f1.count), landing_at: f1.count + 1, turn, landing_depth: Math.round(landDepth) }); } catch (e) { problems.push(`stair: ${e.message}`); }
    } else {
      for (const st of flights) {
        const x0 = st.x, x1 = st.x + st.w, y0 = st.y, y1 = st.y + st.d;
        const alongX = (st.dir || '+y').includes('x');
        const c = T((x0 + x1) / 2, (y0 + y1) / 2);
        const len = alongX ? x1 - x0 : y1 - y0, wid = alongX ? y1 - y0 : x1 - x0;
        const dirApp = alongX ? (st.dir[0] === '-' ? [-1, 0] : [1, 0]) : (st.dir[0] === '-' ? [0, 1] : [0, -1]);
        const rot = Math.round(Math.atan2(-dirApp[0], dirApp[1]) * 180 / Math.PI);
        try { run('add_stair', { level: lid, x: c.x, y: c.y, width: Math.max(600, Math.round(wid)), length: Math.min(8000, Math.max(1000, Math.round(len))), rotation: rot }); } catch (e) { notes.push(`stair: ${e.message}`); }
      }
    }
    // robes, walk in robes and linen cupboards have no door on the plan (robe sliders are left out of the layouts): give each a plain access door
    // on its longest shared wall so every room can be entered. These extra doors are not layout openings.
    for (const room of lvl.rooms.filter((r) => !r.outdoor)) {
      const has = () => lvl.openings.some((o) => ['door', 'sliding_door', 'garage_door', 'roller_door', 'opening'].includes(o.kind) && (() => { const w = lvl.walls.find((q) => q.id === o.wallId); if (!w) return false; const c = G.pointOnWall(w, o.offset); return Math.min(...G.polygonEdges(room.polygon).map(([pa, pb]) => G.projectToSegment(c, pa, pb).d)) <= 150; })());
      if (has() || !/robe|wiw|wir|linen|store|pantry/.test(room.type + ' ' + room.name.toLowerCase())) continue;
      const cavity = /robe|wiw|wir/.test(room.type + ' ' + room.name.toLowerCase()), wd = /linen/i.test(room.name) ? 720 : 820;
      const cands = [];
      for (const [pa, pb] of G.polygonEdges(room.polygon)) for (const w of lvl.walls) {
        if (w.kind === 'exterior' || !G.collinear(pa, pb, w.a, w.b, 8)) continue;
        const ov = G.overlapOnSegment(w.a, w.b, pa, pb); if (ov) cands.push({ w, lo: ov[0], hi: ov[1] });
      }
      const kind = /linen/i.test(room.name) ? 'linen' : /pantry|store/i.test(room.type + room.name) ? 'store' : 'robe';
      const pref = { robe: { bedroom: 3, ensuite: 2, hall: 1 }, linen: { hall: 3, entry: 3, bedroom: 1 }, store: { kitchen: 3, dining: 3, hall: 2, living: 2, garage: 2 } }[kind];
      for (const c of cands) {
        const n = G.wallNormal(c.w), m = G.pointOnWall(c.w, (c.lo + c.hi) / 2), cen = G.polygonCentroid(room.polygon);
        const away = G.dot(n, G.sub(cen, m)) >= 0 ? -1 : 1;
        const probe = G.add(m, G.mul(n, away * (c.w.thickness / 2 + 150)));
        const nb = G.roomAt(lvl, probe, { indoorOnly: true });
        c.score = nb ? (pref[nb.type] || 0) : -1;
      }
      cands.sort((x, y) => (y.score - x.score) || ((y.hi - y.lo) - (x.hi - x.lo)));
      let done = false;
      for (const { w, lo, hi } of cands) {
        const [m0, m1] = endMargins(lvl, w), Lw = G.wallLength(w);
        const taken = lvl.openings.filter((o) => o.wallId === w.id).map((o) => [o.offset - o.width / 2 - 60, o.offset + o.width / 2 + 60]);
        const mid = (lo + hi) / 2;
        const pos = []; for (let t = lo + wd / 2 + 60; t <= hi - wd / 2 - 60; t += 25) pos.push(t);
        pos.sort((x, y) => Math.abs(x - mid) - Math.abs(y - mid));
        const t = pos.find((q) => q - wd / 2 >= m0 && q + wd / 2 <= Lw - m1 && !taken.some(([u, v]) => q + wd / 2 > u && q - wd / 2 < v));
        if (t == null) continue;
        const n = G.wallNormal(w), c0 = G.pointOnWall(w, t), cen = G.polygonCentroid(room.polygon);
        const toRoom = G.dot(n, G.sub(cen, c0)) >= 0 ? 1 : -1;
        try {
          run('add_opening', { level: lid, wall: w.id, offset: Math.round(t), width: wd, kind: 'door', height: 2040, sill: 0, style: cavity ? 'cavity' : 'hinged', hinge: 'a', side: cavity ? 1 : (/linen/i.test(room.name) ? -toRoom : toRoom), exact: true });
          done = true; break;
        } catch { /* try the next wall */ }
      }
      if (!done) problems.push(`${room.name} on ${L.name}: no wall free for an access door`);
    }
    // fixtures from the layout, each checked with the plan lint: nudged a little if it touches a wall or a door, reported if it cannot stay
    const lintN = () => lint.lintProject(p, catalogue).length;
    for (const f of L.fixtures || []) {
      const item = FIX[f.type]; if (!item || f.x == null || f.w == null) continue;
      const room = (L.rooms || []).find((r) => f.x + f.w / 2 >= r.x - 50 && f.x + f.w / 2 <= r.x + r.w + 50 && f.y + f.d / 2 >= r.y - 50 && f.y + f.d / 2 <= r.y + r.d + 50);
      if (f.type === 'robe' && room && /robe|wiw|wir/i.test(room.name)) continue; // the robe room is the robe
      let rot = f.w >= f.d ? 0 : 90;
      if (room) {
        const dN = (room.y + room.d) - (f.y + f.d), dS = f.y - room.y, dW = f.x - room.x, dE = (room.x + room.w) - (f.x + f.w);
        const m = Math.min(dN, dS, dW, dE);
        rot = m === dN ? 0 : m === dS ? 180 : m === dW ? 270 : 90;
      }
      const it = catalogue.getFurniture(item);
      const alongD = rot === 0 || rot === 180 ? f.w : f.d, deep = rot === 0 || rot === 180 ? f.d : f.w;
      const pre = lint.lintProject(p, catalogue);
      const base = pre.length;
      const mk = (c, w, d) => { try { return run('add_furniture', { level: lid, item, x: c.x, y: c.y, rotation: rot, w: Math.round(w), d: Math.round(d) }).id; } catch { return null; } };
      const w0 = Math.max(300, alongD), d0 = Math.max(250, Math.min(deep, (it?.d || deep) * 1.6));
      const c0 = T(f.x + f.w / 2, f.y + f.d / 2);
      let ok = false;
      outer: for (const dw of [0, 40, 80, 120, 200]) for (const scale of [1, 0.9, 0.8]) for (const r of [0, 25, 50, 75, 100, 150, 200, 300]) for (const [dx, dy] of r === 0 ? [[0, 0]] : [[r, 0], [-r, 0], [0, r], [0, -r], [r, r], [-r, r], [r, -r], [-r, -r]]) {
        const id = mk({ x: c0.x + dx, y: c0.y + dy }, w0 - dw, d0 * scale);
        if (!id) continue;
        if (lintN() <= base) { ok = true; break outer; }
        if (process.env.DBG_FIX && f.type === 'shower' && scale === 1 && dw === 0 && r <= 50 && dx === 0 && dy === 0) { const ms = lint.lintProject(p, catalogue).filter((m) => !pre.includes(m)); console.log('DBG', f.type, f.x, f.y, ms); for (const m of ms) { const id = (m.match(/door (o_\w+)/) || [])[1]; if (id) { const o = lvl.openings.find((q) => q.id === id); const w = lvl.walls.find((q) => q.id === o.wallId); const c = G.pointOnWall(w, o.offset); console.log('   door', id, 'layout', c.x - OX, H - (c.y - OY), 'w', o.width, 'hinge', o.hinge, 'side', o.side, 'wall', JSON.stringify([w.a, w.b])); } } }
        run('delete', { id });
      }
      if (!ok && process.env.DBG_FIX2) { const id = mk(c0, w0, d0); console.log('FIXDBG', f.type, JSON.stringify(c0), rot, w0, d0, lint.lintProject(p, catalogue).filter((m) => !pre.includes(m))); if (id) run('delete', { id }); }
      if (!ok) notes.push(`${f.type} at ${f.x},${f.y} (${L.name}) left out: it cannot sit there without touching a wall, a door or another item`);
    }
  });
  {
    const want = spec.levels.reduce((n, L) => n + (L.doors || []).length + (L.windows || []).length, 0);
    if (want !== openingChecks.length + problems.filter((m) => /^(door|window|slider|garage|cavity) at/.test(m)).length) problems.push(`layout has ${want} openings, ${openingChecks.length} were placed`);
  }
  // every opening must match the layout JSON within 5 mm (position along its wall, width, and it must stand in the wall it was drawn in)
  const TOL5 = 5;
  for (const k of openingChecks) {
    const lv = p.levels.find((l) => l.id === k.lid);
    const op = lv.openings.find((q) => q.id === k.id);
    const w = op && lv.walls.find((q) => q.id === op.wallId);
    if (!op || !w) { problems.push(`${k.tag}: not in the model`); continue; }
    const r = G.projectToSegment(k.c, w.a, w.b);
    const dPos = Math.abs(r.along - op.offset), dW = Math.abs(op.width - k.o.w);
    const horizW = Math.abs(w.b.x - w.a.x) >= Math.abs(w.b.y - w.a.y);
    if (dPos > TOL5) problems.push(`${k.tag}: position is ${dPos.toFixed(1)} mm off the layout`);
    if (dW > TOL5) problems.push(`${k.tag}: width is ${dW.toFixed(1)} mm off the layout`);
    if (horizW !== k.horiz) problems.push(`${k.tag}: wall runs the wrong way`);
    if (r.d > w.thickness / 2 + TOL5) problems.push(`${k.tag}: ${r.d.toFixed(0)} mm from the wall centre`);
  }
  // furniture: beds, living, dining and garages, placed the way the generic designs are, with the plan lint as the judge
  const b = Object.create(Plan.prototype);
  b.project = p; b.ctx = ctx; b.levelId = null;
  const fz = makeFurnisher({ b, lintProject: lint.lintProject, catalogue, hints: {}, id: meta.name, strict: false });
  const SIDES4 = ['n', 's', 'e', 'w'];
  const diningTable = (room, kitchenAt) => {
    const bb = G.bbox(room.polygon);
    const cands = [];
    for (let x = bb.minX + 800; x <= bb.maxX - 800; x += 200) for (let y = bb.minY + 800; y <= bb.maxY - 800; y += 200) if (G.pointInPolygon({ x, y }, room.polygon)) cands.push({ x, y });
    const cx = (bb.minX + bb.maxX) / 2, cy = (bb.minY + bb.maxY) / 2;
    cands.sort((a, c) => Math.hypot(a.x - cx, a.y - cy) - Math.hypot(c.x - cx, c.y - cy));
    for (const table of ['dining_6', 'dining_4']) {
      for (const pt of cands.slice(0, 120)) {
        for (const rot of [0, 90]) {
          let f; try { f = b.place(table, pt.x, pt.y, rot); } catch { continue; }
          const n = fz.lintN();
          const ok = G.pointInPolygon({ x: f.x, y: f.y }, room.polygon);
          fz.del(f);
          if (!ok) continue;
          const g = b.place(table, pt.x, pt.y, rot);
          if (fz.lintN() <= baseLint) { baseLint = fz.lintN(); return true; }
          fz.del(g);
          void n;
        }
      }
    }
    return false;
  };
  let baseLint = 0;
  spec.levels.forEach((L, li) => {
    const lid = levelIds[li];
    b.use(lid);
    const lv = p.levels.find((l) => l.id === lid);
    fz.rebase(); baseLint = fz.lintN();
    const kitchenRoom = (L.rooms || []).find((r) => /kitchen/i.test(r.name));
    const from = kitchenRoom ? (() => { const c = T(kitchenRoom.x + kitchenRoom.w / 2, kitchenRoom.y + kitchenRoom.d / 2); return [c.x, c.y]; })() : null;
    for (const room of lv.rooms.filter((r) => !r.outdoor)) {
      const nm = room.name.toLowerCase();
      const type = room.type;
      try {
        if (type === 'bedroom') fz.handlers.bedroom(room);
        else if (type === 'garage') fz.handlers.garage(room);
        else if (type === 'living' || type === 'family' || type === 'media' || type === 'rumpus' || /living|family/.test(nm)) {
          fz.handlers.living(room, { from });
          if (/dining|meals/.test(nm)) diningTable(room);
        } else if (type === 'dining' || /dining|meals/.test(nm)) diningTable(room);
        else if (type === 'study') fz.handlers.study(room);
      } catch (e) {
        notes.push(`furnish ${room.name}: ${e.message}`);
        if (process.env.DBG_BED) { const bb = G.bbox(room.polygon); console.log('DBGBED', room.name, JSON.stringify(room.polygon), 'bbox', bb.minX, bb.minY, bb.maxX, bb.maxY, 'lint now', fz.lintN()); const f = b.place('bed_double', (bb.minX + bb.maxX) / 2, (bb.minY + bb.maxY) / 2, 0); console.log(lint.lintProject(p, catalogue).slice(0, 12)); fz.del(f); }
      }
      fz.rebase(); baseLint = fz.lintN();
    }
  });
  for (const l of p.levels) for (const w of l.walls) if (w.kind === 'exterior' && w.thickness < (spec.levels[0].wallThickness || EXT)) { w.kind = 'interior'; w.outside = 0; } // layout internal walls stay internal
  p.titleBlock.projectName = meta.name;
  p.titleBlock.company = 'Cole Building Group';
  const errors = validate(p);
  return { p, notes, errors, problems, openingCount: openingChecks.length };
}

const result = [];
for (const meta of DESIGNS) {
  const spec = JSON.parse(fs.readFileSync(path.join(modelsDir, meta.file), 'utf8'));
  const { p, notes, errors, problems, openingCount } = build(spec, meta);
  let lintIssues = [];
  try { if (lint && lint.lintProject) lintIssues = lint.lintProject(p, catalogue) || []; } catch (e) { lintIssues = [`lint failed: ${e.message}`]; }
  const lv = p.levels.map((l) => `${l.name}: walls ${l.walls.length}, openings ${l.openings.length} (doors ${l.openings.filter((o) => o.kind === 'door').length}), rooms ${l.rooms.length}, furniture ${l.furniture.length}, stairs ${l.stairs.length}`);
  console.log(`== ${meta.name}\n  ${lv.join('\n  ')}\n  errors: ${errors.length ? errors.join('; ') : 'none'}\n  openings checked against the layout (5 mm): ${openingCount}, problems: ${problems.length ? problems.join(' | ') : 'none'}\n  notes: ${notes.length ? notes.join(' | ') : 'none'}\n  lint: ${lintIssues.length ? lintIssues.slice(0, 8).map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' | ') : 'none'}`);
  if (errors.length || problems.length) process.exitCode = 1;
  result.push({ name: meta.name, description: meta.description, project: p });
}
fs.writeFileSync(outFile, JSON.stringify(result));
console.log('wrote', outFile);
