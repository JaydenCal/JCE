// Where a granny flat or shed goes on a lot. Pure geometry in plan mm (x, y), no DOM and no model imports.
//
//   planRearPlacement({ boundary, envelope, frontEdge, obstacles, house, widthMm, depthMm, ... })
//     -> { ok: true, fits: true, centre, longAxis, polygon, ... }      the building sits in the rear yard
//      | { ok: true, fits: false, reason, largestRect, customSizeMm }  nothing fits: the largest clear rectangle and a custom size to offer
//      | { ok: false, reason }                                         not enough input
//   largestDesignThatFits(designs, largestRect)                         the largest catalogue design that fits that rectangle
//
// Rules (Jayden, 04/12/2026): behind the main house building line; inside the side and rear setbacks for its own type (the envelope given);
// clear of existing buildings and of the main house by at least the separation (1.8 m when the scheme gives none); the longest side along the
// lot's long axis; search the rear yard for the largest clear rectangle instead of centring on the lot; keep a 1 m access path from the
// street; never over a boundary. Everything is worked in the frontage frame: u along the front boundary, v from the street into the lot.

export const DEFAULT_SEPARATION_MM = 1800;
export const ACCESS_PATH_MM = 1000;
export const NO_HOUSE_DEPTH_MM = 6000; // behind the front setback by a typical house depth when there is no main house yet

const px = (p) => (Array.isArray(p) ? p[0] : p.x);
const py = (p) => (Array.isArray(p) ? p[1] : p.y);
const EPS = 1e-6;

function pip(pt, poly) {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i]; const b = poly[j];
    if ((a.y > pt.y) !== (b.y > pt.y) && pt.x < ((b.x - a.x) * (pt.y - a.y)) / (b.y - a.y) + a.x) c = !c;
  }
  return c;
}

function segDist(p, a, b) {
  const dx = b.x - a.x; const dy = b.y - a.y;
  const L2 = dx * dx + dy * dy;
  const t = L2 < EPS ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / L2));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/** Distance from a point to a polygon outline (0 on it). */
const outlineDist = (pt, poly) => { let d = Infinity; for (let i = 0; i < poly.length; i++) d = Math.min(d, segDist(pt, poly[i], poly[(i + 1) % poly.length])); return d; };
/** Distance from a point to a filled polygon: 0 inside. */
const polyDistPt = (pt, poly) => (pip(pt, poly) ? 0 : outlineDist(pt, poly));

function segsCross(a, b, c, d) {
  const o = (p, q, r) => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  const d1 = o(a, b, c); const d2 = o(a, b, d); const d3 = o(c, d, a); const d4 = o(c, d, b);
  return ((d1 > EPS && d2 < -EPS) || (d1 < -EPS && d2 > EPS)) && ((d3 > EPS && d4 < -EPS) || (d3 < -EPS && d4 > EPS));
}

/** Distance between two filled polygons: 0 when they overlap. */
export function polyDistance(A, B) {
  for (const p of A) if (pip(p, B)) return 0;
  for (const p of B) if (pip(p, A)) return 0;
  for (let i = 0; i < A.length; i++) for (let j = 0; j < B.length; j++) if (segsCross(A[i], A[(i + 1) % A.length], B[j], B[(j + 1) % B.length])) return 0;
  let d = Infinity;
  for (const p of A) d = Math.min(d, outlineDist(p, B));
  for (const p of B) d = Math.min(d, outlineDist(p, A));
  return d;
}

const areaOf = (pts) => { let a = 0; for (let i = 0; i < pts.length; i++) { const p = pts[i]; const q = pts[(i + 1) % pts.length]; a += p.x * q.y - q.x * p.y; } return Math.abs(a) / 2; };

/** The largest axis aligned rectangle of free cells (histogram method). free[j][i] true when free. Returns { i0, j0, w, h } in cells or null. */
export function largestFreeRect(free) {
  const rows = free.length;
  if (!rows) return null;
  const cols = free[0].length;
  const heights = new Array(cols).fill(0);
  let best = null;
  for (let j = 0; j < rows; j++) {
    for (let i = 0; i < cols; i++) heights[i] = free[j][i] ? heights[i] + 1 : 0;
    const stack = [];
    for (let i = 0; i <= cols; i++) {
      const h = i === cols ? 0 : heights[i];
      let start = i;
      while (stack.length && stack[stack.length - 1].h >= h) {
        const s = stack.pop();
        const area = s.h * (i - s.i);
        if (s.h > 0 && (!best || area > best.area)) best = { area, i0: s.i, j0: j - s.h + 1, w: i - s.i, h: s.h };
        start = s.i;
      }
      stack.push({ i: start, h });
    }
  }
  return best;
}

/**
 * The frame: u along the front edge, v into the lot (towards the lot's centroid). toUV / toXY convert points.
 */
function frameOf(boundary, frontEdge) {
  const a = { x: px(frontEdge.a), y: py(frontEdge.a) }; const b = { x: px(frontEdge.b), y: py(frontEdge.b) };
  const L = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  const u = { x: (b.x - a.x) / L, y: (b.y - a.y) / L };
  let v = { x: -u.y, y: u.x };
  const cx = boundary.reduce((s, p) => s + px(p), 0) / boundary.length;
  const cy = boundary.reduce((s, p) => s + py(p), 0) / boundary.length;
  if ((cx - a.x) * v.x + (cy - a.y) * v.y < 0) v = { x: -v.x, y: -v.y };
  return {
    u, v, origin: a,
    toUV: (p) => ({ x: (px(p) - a.x) * u.x + (py(p) - a.y) * u.y, y: (px(p) - a.x) * v.x + (py(p) - a.y) * v.y }),
    toXY: (p) => ({ x: a.x + p.x * u.x + p.y * v.x, y: a.y + p.x * u.y + p.y * v.y }),
  };
}

const norm = (poly, f) => poly.map((p) => f.toUV(p));

/**
 * planRearPlacement(spec)
 *  boundary    lot polygon (plan mm)
 *  envelope    the buildable envelope for THIS building type (inside its own side and rear setbacks)
 *  frontEdge   { a, b } the primary street boundary edge
 *  obstacles   existing buildings: [polygon] (each cleared by separationMm)
 *  house       the main house polygon (cleared by separationMm, sets the building line, distance limit); optional
 *  widthMm, depthMm   the building's footprint, any orientation
 *  separationMm, accessMm, maxDistanceFromHouseMm, stepMm   optional
 */
export function planRearPlacement(spec) {
  const { boundary, envelope, frontEdge } = spec || {};
  if (!Array.isArray(boundary) || boundary.length < 3 || !frontEdge) return { ok: false, reason: 'no_lot' };
  if (!Array.isArray(envelope) || envelope.length < 3) return { ok: false, reason: 'no_envelope' };
  const w0 = Number(spec.widthMm); const d0 = Number(spec.depthMm);
  if (!(w0 > 0) || !(d0 > 0)) return { ok: false, reason: 'no_building' };
  const sep = Number.isFinite(spec.separationMm) ? spec.separationMm : DEFAULT_SEPARATION_MM;
  const accessMm = Number.isFinite(spec.accessMm) ? spec.accessMm : ACCESS_PATH_MM;
  const maxDist = Number.isFinite(spec.maxDistanceFromHouseMm) ? spec.maxDistanceFromHouseMm : null;
  const F = frameOf(boundary, frontEdge);
  const lot = norm(boundary, F);
  const env = norm(envelope, F);
  const house = spec.house && spec.house.length >= 3 ? norm(spec.house, F) : null;
  const others = (spec.obstacles || []).filter((o) => o && o.length >= 3).map((o) => norm(o, F));
  const clear = (house ? [house] : []).concat(others); // cleared by the separation
  const xs = env.map((p) => p.x); const ys = env.map((p) => p.y);
  const minX = Math.min(...xs); const maxX = Math.max(...xs); const minY = Math.min(...ys); const maxY = Math.max(...ys);
  // The main house building line (its street face). With no main house yet the line is the front setback plus a sensible depth (a typical house
  // depth), so a granny flat or shed never goes in the front yard.
  const noHouseDepth = Number.isFinite(spec.noHouseDepthMm) ? spec.noHouseDepthMm : NO_HOUSE_DEPTH_MM;
  const lineV = house ? Math.min(...house.map((p) => p.y)) : minY + noHouseDepth;
  const envArea = areaOf(env);
  const step = spec.stepMm || Math.max(100, Math.min(1000, Math.round(Math.sqrt(envArea / 60000) / 50) * 50));
  const lotW = Math.max(...lot.map((p) => p.x)) - Math.min(...lot.map((p) => p.x));
  const lotD = Math.max(...lot.map((p) => p.y)) - Math.min(...lot.map((p) => p.y));
  const longAlongV = lotD >= lotW; // the lot's long axis: into the lot (deep lot) or along the frontage (wide lot)
  const L = Math.max(w0, d0); const S = Math.min(w0, d0);
  const orientations = longAlongV ? [{ du: S, dv: L, turned: false }, { du: L, dv: S, turned: true }] : [{ du: L, dv: S, turned: false }, { du: S, dv: L, turned: true }];

  // The free mask of the rear yard on a grid (conservative at obstacles, exact against the envelope), and its largest rectangle.
  const cols = Math.max(1, Math.ceil((maxX - minX) / step)); const rows = Math.max(1, Math.ceil((maxY - minY) / step));
  const tol = 1;
  const inEnv = (p) => pip(p, env) || outlineDist(p, env) <= tol;
  const cellFree = (i, j) => {
    const x0 = minX + i * step; const y0 = minY + j * step;
    if (y0 < lineV - tol) return false;
    const corners = [{ x: x0, y: y0 }, { x: x0 + step, y: y0 }, { x: x0 + step, y: y0 + step }, { x: x0, y: y0 + step }];
    if (!corners.every(inEnv)) return false;
    const c = { x: x0 + step / 2, y: y0 + step / 2 };
    for (const o of clear) if (polyDistPt(c, o) - step * 0.7072 < sep - tol) return false;
    return true;
  };
  const free = [];
  for (let j = 0; j < rows; j++) { const row = new Array(cols); for (let i = 0; i < cols; i++) row[i] = cellFree(i, j); free.push(row); }
  const big = largestFreeRect(free);
  const bigRect = big ? { widthMm: big.w * step, depthMm: big.h * step, uMm: minX + big.i0 * step, vMm: minY + big.j0 * step, areaM2: (big.w * big.h * step * step) / 1e6 } : null;

  const clearBox = clear.map((poly) => ({ poly, minX: Math.min(...poly.map((p) => p.x)), maxX: Math.max(...poly.map((p) => p.x)), minY: Math.min(...poly.map((p) => p.y)), maxY: Math.max(...poly.map((p) => p.y)) }));
  // exact check of one rectangle (u0, v0, du, dv in the frame)
  const rectPoly = (u0, v0, du, dv) => [{ x: u0, y: v0 }, { x: u0 + du, y: v0 }, { x: u0 + du, y: v0 + dv }, { x: u0, y: v0 + dv }];
  const exactOk = (R) => {
    if (R[0].y < lineV - tol) return false;
    if (!R.every(inEnv)) return false;
    for (const p of env) if (pip(p, R) && outlineDist(p, R) > tol) return false; // an envelope corner poking into the rectangle
    for (let i = 0; i < 4; i++) for (let k = 0; k < env.length; k++) if (segsCross(R[i], R[(i + 1) % 4], env[k], env[(k + 1) % env.length])) return false;
    for (const o of clearBox) {
      if (R[0].x > o.maxX + sep || R[2].x < o.minX - sep || R[0].y > o.maxY + sep || R[2].y < o.minY - sep) continue; // too far to matter
      if (polyDistance(R, o.poly) < sep - tol) return false;
    }
    return true;
  };

  const passCache = {};
  const accessOk = (R) => {
    // breadth first over a grid of path cell centres: 0.5 m clear of obstacles and the boundary, never through the building
    const ps = Math.max(100, Math.min(250, step));
    const lx0 = Math.min(...lot.map((p) => p.x)); const ly0 = Math.min(...lot.map((p) => p.y));
    const lc = Math.ceil(lotW / ps) + 1; const lr = Math.ceil(lotD / ps) + 1;
    const half = accessMm / 2;
    const key = `${ps}`;
    if (!passCache[key]) {
      const base = new Uint8Array(lc * lr);
      for (let j = 0; j < lr; j++) for (let i = 0; i < lc; i++) {
        const c = { x: lx0 + i * ps, y: ly0 + j * ps };
        let ok = pip(c, lot) && outlineDist(c, lot) >= half - tol;
        if (ok) for (const o of clear) if (polyDistPt(c, o) < half - tol) { ok = false; break; }
        base[j * lc + i] = ok ? 1 : 0;
      }
      passCache[key] = base;
    }
    const base = passCache[key];
    const inRect = (c) => c.x > R[0].x - tol && c.x < R[2].x + tol && c.y > R[0].y - tol && c.y < R[2].y + tol;
    const seen = new Uint8Array(lc * lr);
    const q = [];
    for (let j = 0; j < lr; j++) {
      for (let i = 0; i < lc; i++) {
        const c = { x: lx0 + i * ps, y: ly0 + j * ps };
        if (c.y <= half + 3 * ps && base[j * lc + i] && !inRect(c)) { seen[j * lc + i] = 1; q.push([i, j]); }
      }
    }
    const goal = (c) => polyDistPt(c, R) <= ps * 1.5 + half;
    for (let h = 0; h < q.length; h++) {
      const [i, j] = q[h];
      const c = { x: lx0 + i * ps, y: ly0 + j * ps };
      if (goal(c)) return true;
      for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const ni = i + di; const nj = j + dj;
        if (ni < 0 || nj < 0 || ni >= lc || nj >= lr || seen[nj * lc + ni] || !base[nj * lc + ni]) continue;
        const cc = { x: lx0 + ni * ps, y: ly0 + nj * ps };
        if (polyDistPt(cc, R) < half - tol) continue; // not through the new building (it is the destination, reached from beside it)
        seen[nj * lc + ni] = 1; q.push([ni, nj]);
      }
    }
    return false;
  };

  const target = bigRect ? { x: bigRect.uMm + bigRect.widthMm / 2, y: bigRect.vMm + bigRect.depthMm / 2 } : { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
  let noAccess = false;
  for (const o of orientations) {
    if (o.du > maxX - minX + 1 || o.dv > maxY - minY + 1) continue;
    const cands = [];
    const cstep = Math.max(200, step);
    for (let v0 = Math.max(minY, Number.isFinite(lineV) ? lineV : minY); v0 + o.dv <= maxY + 1; v0 += cstep) {
      for (let u0 = minX; u0 + o.du <= maxX + 1; u0 += cstep) {
        const R = rectPoly(u0, v0, o.du, o.dv);
        if (!exactOk(R)) continue;
        const dist = house ? polyDistance(R, house) : 0;
        const cx = u0 + o.du / 2; const cy = v0 + o.dv / 2;
        cands.push({ R, u0, v0, dist, score: Math.hypot(cx - target.x, cy - target.y) });
      }
    }
    if (!cands.length) continue;
    const within = maxDist != null && house ? cands.filter((c) => c.dist <= maxDist) : cands;
    const pool = (within.length ? within : cands).sort((a, b) => a.score - b.score);
    const tooFar = maxDist != null && house && !within.length;
    for (const c of pool.slice(0, 40)) {
      if (!accessOk(c.R)) { noAccess = true; continue; }
      const centreUV = { x: c.u0 + o.du / 2, y: c.v0 + o.dv / 2 };
      const polygon = c.R.map((p) => F.toXY(p));
      const longIsU = o.du >= o.dv;
      const dir = longIsU ? F.u : F.v;
      return {
        ok: true, fits: true, centre: F.toXY(centreUV), polygon, longAxis: { x: dir.x, y: dir.y }, widthMm: o.du, depthMm: o.dv,
        turned: o.turned, distanceFromHouseMm: house ? c.dist : null, distanceLimitExceeded: tooFar, separationMm: sep,
        largestRect: bigRect, behindLineMm: Number.isFinite(lineV) ? c.v0 - lineV : null,
        message: o.turned ? 'Placed in the rear yard, turned to fit.' : 'Placed in the rear yard, longest side along the lot.',
      };
    }
  }
  // nothing fits: offer the largest design that does, or a custom size
  const custom = bigRect ? customSizeFor(bigRect, spec.floorAreaMaxM2) : null;
  return {
    ok: true, fits: false, reason: noAccess ? 'no_access' : 'no_room', largestRect: bigRect, customSizeMm: custom, separationMm: sep,
    message: noAccess
      ? 'There is room, but not with a 1 m access path from the street. Try a smaller design.'
      : bigRect
        ? `Nothing this size fits behind the house inside the setbacks. The largest clear space is ${(bigRect.widthMm / 1000).toFixed(1)} x ${(bigRect.depthMm / 1000).toFixed(1)} m.`
        : 'There is no clear space behind the house inside the setbacks for this building.',
  };
}

/** A custom size that fits the largest clear rectangle, kept to the floor area limit (shrunk in proportion). */
export function customSizeFor(rect, floorAreaMaxM2 = null) {
  if (!rect) return null;
  let w = rect.widthMm; let d = rect.depthMm;
  const cap = Number.isFinite(floorAreaMaxM2) ? floorAreaMaxM2 * 1e6 : null;
  if (cap != null && w * d > cap) { const k = Math.sqrt(cap / (w * d)); w *= k; d *= k; }
  return { widthMm: Math.floor(w / 100) * 100, depthMm: Math.floor(d / 100) * 100 };
}

/**
 * The largest design (by footprint area) that fits the clear rectangle in either orientation and the floor area limit.
 * designs: [{ id, name, widthMm, depthMm, floorAreaM2? }]. Returns the design, or null.
 */
export function largestDesignThatFits(designs, largestRect, floorAreaMaxM2 = null) {
  if (!largestRect) return null;
  const ok = (dg) => {
    const a = Math.min(dg.widthMm, dg.depthMm); const b = Math.max(dg.widthMm, dg.depthMm);
    const A = Math.min(largestRect.widthMm, largestRect.depthMm); const B = Math.max(largestRect.widthMm, largestRect.depthMm);
    if (!(a <= A + 1 && b <= B + 1)) return false;
    const fa = dg.floorAreaM2 ?? (dg.widthMm * dg.depthMm) / 1e6;
    return !(Number.isFinite(floorAreaMaxM2) && fa > floorAreaMaxM2 + 0.05);
  };
  const list = (designs || []).filter(ok).sort((x, y) => y.widthMm * y.depthMm - x.widthMm * x.depthMm);
  return list[0] || null;
}
