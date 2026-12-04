// Lot planning geometry: the mechanics a builder uses to sit a house on a lot. Pure functions, no DOM, Node compatible.
//
//   boundaryDims(lot)            bearing and length of every boundary edge (survey style 123°45'30" and metres)
//   roadReserve(lot)             footpath, kerb, gutter, carriageway and the road centreline in front of the street edges
//   garageDoor(project)          where the garage door is and which way it faces
//   deriveDriveway(project)      constant width driveway from the garage door to the kerb (curves when it has to) and its crossover
//   clearances(project)          distance from the house to every boundary against the setback required, with the source
//   faceGarageAngle(project)     degrees to turn the house so the garage door faces the street frontage
//
// Everything is derived from the project as it stands, so the driveway and the clearances follow the house when it is
// moved, rotated or mirrored. Mirroring the house never touches the lot: the lot is not part of the design geometry.
// Units: plan millimetres (x right, y down, plan up is MGA grid north). Distances reported in metres. Nothing here invents
// a setback: with no setbacks loaded the clearances are measured and their status is 'unknown'.

import * as G from '../model/geometry.js';
import { classifyEdges, requiredFor, setbackNotes, lotOf } from '../model/placement.js';
import { manualDriveway } from './pavedways.js';
import { drivewaysOff } from './driveway-switch.js';
export { drivewaysOff, setDrivewaysOff } from './driveway-switch.js';

const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const TOL_M = 0.005;

// Bearings -----------------------------------------------------------------------------------------------------------
/** Grid bearing in degrees (0 to 360, clockwise from grid north) of a to b. Plan up is grid north, so north is -y. */
export function bearingDeg(a, b) {
  return (((Math.atan2(b.x - a.x, -(b.y - a.y)) * 180) / Math.PI) + 360) % 360;
}

/** 91.5 becomes 91°30'00". Seconds are rounded and carried, so 359.99999 reads 0°00'00". */
export function formatBearing(deg) {
  let total = Math.round((((deg % 360) + 360) % 360) * 3600);
  if (total >= 1296000) total -= 1296000;
  const d = Math.floor(total / 3600);
  const mi = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${d}°${String(mi).padStart(2, '0')}'${String(s).padStart(2, '0')}"`;
}

/** Distance label in metres to two decimals. */
export const formatLength = (mm) => (mm / 1000).toFixed(2);

/** [{ index, a, b, bearingDeg, bearing, lengthMm, lengthM, length, label }] for every boundary edge, travelling a to b. */
export function boundaryDims(lot) {
  const b = lot?.boundary;
  if (!Array.isArray(b) || b.length < 2) return [];
  return b.map((p, i) => {
    const q = b[(i + 1) % b.length];
    const lengthMm = G.dist(p, q);
    const deg = bearingDeg(p, q);
    return {
      index: i, a: p, b: q, mid: G.lerp(p, q, 0.5), bearingDeg: deg, bearing: formatBearing(deg),
      lengthMm, lengthM: lengthMm / 1000, length: formatLength(lengthMm), label: `${formatBearing(deg)}  ${formatLength(lengthMm)}`,
    };
  });
}

// Lot geometry helpers -------------------------------------------------------------------------------------------------
/** Inward unit normal of boundary edge i (y down). */
export function inwardNormalOf(lot, i) {
  const b = lot.boundary;
  const a = b[i];
  const c = b[(i + 1) % b.length];
  const d = G.norm(G.sub(c, a));
  const n = { x: -d.y, y: d.x };
  return G.signedArea(b) > 0 ? n : { x: -n.x, y: -n.y };
}

const pointsOf = (arr) => {
  const out = [];
  for (let i = 0; i + 1 < arr.length; i += 2) out.push({ x: arr[i], y: arr[i + 1] });
  return out;
};

function distToPolyline(p, pts) {
  let best = Infinity;
  for (let i = 0; i + 1 < pts.length; i++) best = Math.min(best, G.projectToSegment(p, pts[i], pts[i + 1]).d);
  return best;
}

// Road reserve ---------------------------------------------------------------------------------------------------------
/** Typical metres from the property line. Indicative: the council's standard for the street governs. */
export const ROAD_DEFAULTS = Object.freeze({ vergeM: 4.0, footpathNearM: 0.85, footpathFarM: 2.35, gutterM: 0.45, carriagewayM: 9.0, extendM: 30 });

/**
 * The road in front of each street edge of the lot, as straight lines parallel to that edge:
 * [{ edge, kind, vergeM, source: 'roads'|'default', outward, lines: { property, footpathNear, footpathFar, kerb, gutter, farGutter, farKerb, centreline } }].
 * Each line is [a, b] in plan mm, extended past the edge ends. The kerb is `vergeM` from the property line. When the lot carries road
 * centrelines (NSW) and one runs within 30 m of the edge, the verge is adjusted so the drawn centreline matches that distance.
 */
export function roadReserve(lot, opts = {}) {
  if (!lot?.boundary || lot.boundary.length < 3) return [];
  const o = { ...ROAD_DEFAULTS, ...opts };
  const out = [];
  for (const e of classifyEdges(lot)) {
    if (e.kind !== 'front' && e.kind !== 'secondaryFront') continue;
    const u = G.norm(G.sub(e.b, e.a));
    const inward = inwardNormalOf(lot, e.index);
    const outward = { x: -inward.x, y: -inward.y };
    let vergeM = o.vergeM;
    let source = 'default';
    const mid = G.lerp(e.a, e.b, 0.5);
    const half = o.carriagewayM / 2;
    for (const r of lot.roads || []) {
      const pts = pointsOf(r.pts || []);
      if (pts.length < 2) continue;
      const d = distToPolyline(mid, pts) / 1000;
      // The centreline sits on the road side of the front edge, so it must be on the outward side and not too far.
      const nearest = pts.reduce((best, p) => (G.dist(p, mid) < G.dist(best, mid) ? p : best), pts[0]);
      if (G.dot(G.sub(nearest, mid), outward) <= 0) continue;
      if (d >= o.gutterM + half + 2.5 && d <= 25) {
        vergeM = Math.min(8, Math.max(2.5, d - o.gutterM - half));
        source = 'roads';
        break;
      }
    }
    const ext = o.extendM * 1000;
    const line = (offsetM, extend = ext) => {
      const t = offsetM * 1000;
      const a = G.add(G.sub(e.a, G.mul(u, extend)), G.mul(outward, t));
      const b = G.add(G.add(e.b, G.mul(u, extend)), G.mul(outward, t));
      return [a, b];
    };
    out.push({
      edge: e.index, kind: e.kind, ...(e.splay ? { splay: true } : {}), vergeM, source, outward, u,
      lines: {
        property: [e.a, e.b],
        footpathNear: line(o.footpathNearM),
        footpathFar: line(o.footpathNearM + (o.footpathFarM - o.footpathNearM)),
        kerb: line(vergeM),
        gutter: line(vergeM + o.gutterM),
        farGutter: line(vergeM + o.gutterM + o.carriagewayM),
        farKerb: line(vergeM + 2 * o.gutterM + o.carriagewayM),
        centreline: line(vergeM + o.gutterM + half),
      },
      carriagewayM: o.carriagewayM, gutterM: o.gutterM,
    });
  }
  return out;
}

// The house ------------------------------------------------------------------------------------------------------------
const groundLevel = (project) => [...(project?.levels || [])].sort((a, b) => a.elevation - b.elevation)[0] || null;

/** Closed rings (plan mm) of the building: indoor and roofed rooms and exterior wall bodies, every level, demolished parts excluded. */
export function buildingRings(project) {
  const rings = [];
  for (const level of project?.levels || []) {
    for (const r of level.rooms || []) {
      if (r.status === 'demolish' || (r.outdoor && !r.roofed) || !Array.isArray(r.polygon) || r.polygon.length < 3) continue;
      rings.push(r.polygon.map((p) => ({ x: p.x, y: p.y })));
    }
    for (const w of level.walls || []) {
      if (w.kind !== 'exterior' || w.status === 'demolish') continue;
      rings.push(G.wallPolygon(w));
    }
  }
  return rings;
}

/** Convex hull (plan mm) of the building, or [] when nothing is built. */
export function buildingHull(project) {
  const pts = buildingRings(project).flat();
  if (pts.length < 3) return pts;
  const p = [...pts].sort((a, b) => a.x - b.x || a.y - b.y);
  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower = [];
  for (const q of p) {
    while (lower.length >= 2 && cross(lower.at(-2), lower.at(-1), q) <= 0) lower.pop();
    lower.push(q);
  }
  const upper = [];
  for (const q of [...p].reverse()) {
    while (upper.length >= 2 && cross(upper.at(-2), upper.at(-1), q) <= 0) upper.pop();
    upper.push(q);
  }
  return lower.slice(0, -1).concat(upper.slice(0, -1));
}

/** Smallest rectangle (any rotation) round a convex hull: { corners[4], centre, w, d, angleDeg }. */
export function orientedBox(hull) {
  if (!hull || hull.length < 3) return null;
  let best = null;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i];
    const b = hull[(i + 1) % hull.length];
    const u = G.norm(G.sub(b, a));
    const v = { x: -u.y, y: u.x };
    let u0 = Infinity; let u1 = -Infinity; let v0 = Infinity; let v1 = -Infinity;
    for (const p of hull) {
      const du = G.dot(G.sub(p, a), u);
      const dv = G.dot(G.sub(p, a), v);
      u0 = Math.min(u0, du); u1 = Math.max(u1, du); v0 = Math.min(v0, dv); v1 = Math.max(v1, dv);
    }
    const area = (u1 - u0) * (v1 - v0);
    if (!best || area < best.area - 1e-6) {
      const at = (du, dv) => G.add(a, G.add(G.mul(u, du), G.mul(v, dv)));
      best = { area, u, v, w: u1 - u0, d: v1 - v0, corners: [at(u0, v0), at(u1, v0), at(u1, v1), at(u0, v1)], centre: at((u0 + u1) / 2, (v0 + v1) / 2), angleDeg: (Math.atan2(u.y, u.x) * 180) / Math.PI };
    }
  }
  return best;
}

/**
 * The garage door of the ground level: { mid, normal (unit, pointing out of the house), widthMm, wallId, openingId, kind }.
 * garage_door openings come first, then roller_door (sheds). Needs the door on an exterior wall. Null when there is none.
 */
export function garageDoor(project) {
  return garageDoorList(project, false)[0] || null;
}

/**
 * Every garage door of the ground level, in the same record shape as garageDoor (the first entry is garageDoor itself). A duplex has a
 * garage door for each unit, and each one needs its own driveway. garage_door openings only: a roller_door (shed) is only used when the
 * house has no garage door at all, and then it is the only entry.
 */
export function garageDoors(project) {
  return garageDoorList(project, true);
}

function garageDoorList(project, all) {
  const lvl = groundLevel(project);
  if (!lvl) return [];
  const rank = { garage_door: 0, roller_door: 1 };
  const doors = (lvl.openings || []).filter((o) => o.kind in rank).sort((a, b) => rank[a.kind] - rank[b.kind]);
  const hull = buildingHull(project);
  const centroid = hull.length ? G.polygonCentroid(hull) : { x: 0, y: 0 };
  const out = [];
  for (const o of doors) {
    if (all && out.length && o.kind !== 'garage_door') break;
    const w = (lvl.walls || []).find((x) => x.id === o.wallId);
    if (!w || G.wallLength(w) < 1) continue;
    const mid = G.pointOnWall(w, o.offset);
    const n = G.wallNormal(w);
    let outDir;
    if (w.outside === 1) outDir = n;
    else if (w.outside === -1) outDir = { x: -n.x, y: -n.y };
    else outDir = G.dot(n, G.sub(mid, centroid)) >= 0 ? n : { x: -n.x, y: -n.y };
    out.push({ mid, normal: G.norm(outDir), widthMm: o.width, wallId: w.id, openingId: o.id, kind: o.kind });
    if (!all) break;
  }
  if (!out.length) {
    // No garage or roller door: a carport is the car entry (the acreage homestead's double carport had no driveway and read "No garage",
    // live 03/12/2026). Its entry is the middle of the carport edge that faces away from the house, the edge farthest from the hull centroid.
    for (const r of lvl.rooms || []) {
      if (r.type !== 'carport' || r.status === 'demolish' || !(r.polygon?.length >= 3)) continue;
      const poly = r.polygon;
      const c = G.polygonCentroid(poly);
      let best = null;
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i];
        const b = poly[(i + 1) % poly.length];
        const len = G.dist(a, b);
        if (len < 2400) continue; // too narrow for a car
        const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        const away = G.dist(mid, centroid);
        if (!best || away > best.away) best = { a, b, mid, len, away };
      }
      if (!best) continue;
      const e = G.sub(best.b, best.a);
      let out1 = G.norm({ x: -e.y, y: e.x }); // square to the entry edge, pointing out of the carport
      if (G.dot(out1, G.sub(best.mid, c)) < 0) out1 = { x: -out1.x, y: -out1.y };
      out.push({ mid: best.mid, normal: out1, widthMm: Math.min(best.len - 400, 5400), wallId: null, openingId: null, kind: 'carport' });
      if (!all) break;
    }
  }
  return out;
}

// Driveway ---------------------------------------------------------------------------------------------------------------
const bez = (P, t) => {
  const u = 1 - t;
  return {
    x: u * u * u * P[0].x + 3 * u * u * t * P[1].x + 3 * u * t * t * P[2].x + t * t * t * P[3].x,
    y: u * u * u * P[0].y + 3 * u * u * t * P[1].y + 3 * u * t * t * P[2].y + t * t * t * P[3].y,
  };
};
const bezTan = (P, t) => {
  const u = 1 - t;
  const d = {
    x: 3 * u * u * (P[1].x - P[0].x) + 6 * u * t * (P[2].x - P[1].x) + 3 * t * t * (P[3].x - P[2].x),
    y: 3 * u * u * (P[1].y - P[0].y) + 6 * u * t * (P[2].y - P[1].y) + 3 * t * t * (P[3].y - P[2].y),
  };
  return G.norm(d);
};

/** Radius of the circle through three points (mm), Infinity when they are collinear. */
export function circumradius(a, b, c) {
  const ab = G.dist(a, b);
  const bc = G.dist(b, c);
  const ca = G.dist(c, a);
  const area = Math.abs(G.cross(G.sub(b, a), G.sub(c, a))) / 2;
  return area < 1e-6 ? Infinity : (ab * bc * ca) / (4 * area);
}


/** Most bend points (PIs) a stored driveway keeps. */
export const MAX_DRIVE_PIS = 12;

/** The stored, edited driveway on the project (project.site.driveway), or null. { endOffsetMm, pis[{x,y}], radiusM, widthMm } */
export function storedDriveway(project) {
  const d = project?.site?.driveway;
  if (!d || typeof d !== 'object' || !Number.isFinite(d.endOffsetMm)) return null;
  return { endOffsetMm: d.endOffsetMm, pis: (Array.isArray(d.pis) ? d.pis : []).filter((q) => Number.isFinite(q?.x) && Number.isFinite(q?.y)).slice(0, MAX_DRIVE_PIS), radiusM: Number.isFinite(d.radiusM) ? Math.min(30, Math.max(2, d.radiusM)) : 6, widthMm: Number.isFinite(d.widthMm) ? d.widthMm : null, drawn: d.drawn === true && Number.isFinite(d.start?.x) && Number.isFinite(d.start?.y) && Number.isInteger(d.edge), start: d.drawn === true && Number.isFinite(d.start?.x) ? { x: d.start.x, y: d.start.y } : null, edge: Number.isInteger(d.edge) ? d.edge : null };
}

/** A driveway the person drew from the street to the building (no garage door needed): { start, edge } or null. See drivepi.js createDrawnDriveway. */
export function drawnDriveway(project) {
  const s = storedDriveway(project);
  return s?.drawn ? { start: s.start, edge: s.edge } : null;
}

/** The nearest point on the outline of the building(s) to a point: where a drawn driveway meets the building. Returns the point itself when there is no building. */
export function nearestOnBuilding(project, pt) {
  let best = null;
  for (const ring of buildingRings(project)) {
    for (let i = 0; i < ring.length; i++) {
      const pr = G.projectToSegment(pt, ring[i], ring[(i + 1) % ring.length]);
      if (!best || pr.d < best.d) best = pr;
    }
  }
  return best ? { x: best.point.x, y: best.point.y } : { x: pt.x, y: pt.y };
}

/** Where on the kerb an edited driveway ends: the offset along the frontage from its first corner, kept clear of the corners. */
function drivewayEndOnKerb(lot, r, offsetMm, wd, onKerb) {
  const a = lot.boundary[r.edge];
  const b = lot.boundary[(r.edge + 1) % lot.boundary.length];
  const len = G.dist(a, b);
  const lo = Math.min(wd / 2 + 500, len / 2);
  const hi = Math.max(len - wd / 2 - 500, len / 2);
  return onKerb(G.clamp(offsetMm, lo, hi));
}

/** A polyline through the points with each interior corner rounded by a circular arc of the radius (mm), limited to what the legs allow. */
export function filletPath(pts, radiusMm) {
  if (pts.length < 3) return pts.slice();
  const out = [pts[0]];
  for (let i = 1; i < pts.length - 1; i++) {
    const p0 = pts[i - 1];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const a = G.norm(G.sub(p0, p1));
    const c = G.norm(G.sub(p2, p1));
    const cosT = G.clamp(G.dot(a, c), -1, 1);
    const ang = Math.acos(cosT); // interior angle at the corner
    if (ang > Math.PI - 0.02 || ang < 0.02) { out.push(p1); continue; }
    const tanLen = radiusMm / Math.tan(ang / 2);
    const lim = Math.min(G.dist(p0, p1), G.dist(p2, p1)) * 0.5;
    const tl = Math.min(tanLen, lim);
    const rad = tl * Math.tan(ang / 2);
    const A = G.add(p1, G.mul(a, tl));
    const C = G.add(p1, G.mul(c, tl));
    const bis = G.norm(G.add(a, c));
    const cen = G.add(p1, G.mul(bis, rad / Math.sin(ang / 2)));
    let a0 = Math.atan2(A.y - cen.y, A.x - cen.x);
    let a1 = Math.atan2(C.y - cen.y, C.x - cen.x);
    let d = a1 - a0;
    while (d > Math.PI) d -= 2 * Math.PI;
    while (d < -Math.PI) d += 2 * Math.PI;
    const n = Math.max(3, Math.ceil(Math.abs(d) / 0.15));
    for (let k = 0; k <= n; k++) { const t = a0 + (d * k) / n; out.push({ x: cen.x + Math.cos(t) * rad, y: cen.y + Math.sin(t) * rad }); }
  }
  out.push(pts.at(-1));
  return out;
}

/** The project with its driveway edit stored; pass null to reset to the automatic driveway. Returns the new value. */
export function setStoredDriveway(project, value) {
  if (!project?.site) return null;
  if (!value) { delete project.site.driveway; return null; }
  project.site.driveway = { endOffsetMm: Math.round(value.endOffsetMm), pis: (value.pis || []).slice(0, MAX_DRIVE_PIS).map((q) => ({ x: Math.round(q.x), y: Math.round(q.y) })), radiusM: value.radiusM || 6, widthMm: value.widthMm || null };
  if (value.drawn && value.start && Number.isInteger(value.edge)) Object.assign(project.site.driveway, { drawn: true, start: { x: Math.round(value.start.x), y: Math.round(value.start.y) }, edge: value.edge });
  return project.site.driveway;
}

/**
 * The driveway from the garage door to the kerb. Constant width (the door width within 3.0 and 6.5 m), leaves the door square, follows
 * a smooth curve when the house is turned or offset from the street, and meets the kerb square. Also returns the crossover (the part
 * between the property line and the kerb). Returns null with no lot or no garage door; { ok: false, reason } when the door cannot face a street.
 *   { ok, widthMm, centre[], left[], right[], polygon[], lengthMm, minRadiusM, doorMid, kerbPoint, edge, crossover: { polygon, from, to, widthMm, flareMm } }
 */
export function deriveDriveway(project, opts = {}) {
  const lot = lotOf(project);
  if (!lot) return null;
  if (!opts.ignoreOff && drivewaysOff(project)) return null; // the Driveway switch is OFF: no driveway and no crossover anywhere (ignoreOff is for placement checks only)
  // A driveway drawn with the Driveway and road tool is the person's own: it stands in for the automatic one (same shape). The auto router
  // asks for its own with { ignoreManual: true } and checks drivewayIsDrawn() from pavedways.js before it replaces anything.
  if (opts.door) opts = { ...opts, ignoreManual: true, ignoreStored: true }; // a driveway for one particular garage door (a duplex's second unit)
  if (!opts.ignoreManual) { const drawn = manualDriveway(project); if (drawn) return drawn; }
  // A driveway drawn by the person (Driveway PIs tool, no garage door needed) starts at the building edge and ends on the kerb of its street.
  const drawnRec = opts.ignoreStored ? null : drawnDriveway(project);
  let door = opts.door ? opts.door : drawnRec ? { mid: nearestOnBuilding(project, drawnRec.start), normal: { x: 0, y: -1 }, widthMm: storedDriveway(project)?.widthMm || 3500, wallId: null, openingId: null, kind: 'drawn' } : garageDoor(project);
  if (!door) return null;
  const reserves = roadReserve(lot);
  if (!reserves.length) return { ok: false, reason: 'no_street', door };
  // The street edge the door faces best; primary frontage wins a tie.
  let best = null;
  for (const r of reserves) {
    const score = G.dot(door.normal, r.outward) + (r.kind === 'front' && !r.splay ? 0.001 : 0);
    if (!best || score > best.score) best = { r, score };
  }
  // The door faces a street: the driveway runs straight or on a smooth curve. When it faces away, the driveway is routed round the house
  // to the nearest street frontage (opts.route false keeps the old answer: no driveway).
  if (drawnRec) { const forced = reserves.find((x) => x.edge === drawnRec.edge) || reserves[0]; best = { r: forced, score: 1 }; }
  const facing = best.score >= 0.2;
  if (!facing && opts.route === false) return { ok: false, reason: 'door_faces_away', door };
  if (!facing) {
    let near = null;
    for (const rr of reserves) {
      const d = G.projectToSegment(door.mid, rr.lines.property[0], rr.lines.property[1]).d - (rr.kind === 'front' && !rr.splay ? 1 : 0);
      if (!near || d < near.d) near = { r: rr, d };
    }
    best = { r: near.r, score: best.score };
  }
  const r = best.r;
  let wd = Math.min(6500, Math.max(3000, opts.widthMm || storedDriveway(project)?.widthMm || door.widthMm || 3000));
  const edgeA = lot.boundary[r.edge];
  const edgeB = lot.boundary[(r.edge + 1) % lot.boundary.length];
  const edgeLen = G.dist(edgeA, edgeB);
  const u = r.u;
  // Where it meets the kerb: straight out from the door along the street normal, kept clear of the corners of the frontage.
  const along = G.dot(G.sub(door.mid, edgeA), u);
  const lo = Math.min(wd / 2 + 500, edgeLen / 2);
  const hi = Math.max(edgeLen - wd / 2 - 500, edgeLen / 2);
  const t = G.clamp(along, lo, hi);
  const onKerb = (s) => G.add(G.add(edgeA, G.mul(r.outward, r.vergeM * 1000)), G.mul(u, s));
  if (drawnRec) { // the first leg leaves the building towards the first PI (or the kerb end)
    const end0 = drivewayEndOnKerb(lot, r, storedDriveway(project).endOffsetMm, wd, onKerb);
    const first = storedDriveway(project).pis[0] || end0;
    const n0 = G.norm(G.sub(first, door.mid));
    door = { ...door, normal: Number.isFinite(n0.x) && (n0.x || n0.y) ? n0 : r.outward };
  }
  const P3 = onKerb(t);
  const P0 = door.mid;
  const D = G.dist(P0, P3);
  const L1 = Math.max(wd * 0.9, D * 0.42);
  const P1 = G.add(P0, G.mul(door.normal, L1));
  const P2 = G.add(P3, G.mul(r.outward, -Math.max(wd * 0.9, D * 0.42)));
  const P = [P0, P1, P2, P3];
  const N = 48;
  let centre = [];
  let left = [];
  let right = [];
  let length = 0;
  const stored = storedDriveway(project);
  let usedStored = false;
  let kerbEnd = P3;
  const rings = buildingRings(project);
  let clear = (pts) => drivewayClear(pts, { lot, rings, door, r, wd });
  let storedInvalid = false;
  let routed = false;
  let straightFallback = false; // the carport fallback: a straight driveway when the router found no way
  let autoPis = [];
  if (stored && !opts.ignoreStored) {
    const end = drivewayEndOnKerb(lot, r, stored.endOffsetMm, wd, onKerb);
    const pts = filletPath([P0, G.add(P0, G.mul(door.normal, Math.max(1500, wd * 0.6))), ...stored.pis.map((q) => ({ x: q.x, y: q.y })), G.add(end, G.mul(r.outward, -1500)), end], (stored.radiusM || 6) * 1000);
    // An edit made for another position of the house (it now runs through the house, or the door has turned away from it) is not used.
    if (opts.keepStored || drawnRec || (facing ? clear(pts) : clear(pts) && stored.pis.length > 0)) {
      kerbEnd = end;
      centre = pts.map((c) => c);
      usedStored = true;
    } else storedInvalid = true;
  }
  if (!usedStored) {
    const direct = [];
    if (facing) for (let i = 0; i <= N; i++) direct.push(bez(P, i / N));
    if (!facing || !clear(direct)) {
      let path = opts.route === false ? null : routeCached('wide', { lot, rings, door, r, wd, onKerb, edgeLen, along, lo, hi, clear });
      // No room at the full width: a single width driveway (3 m) down the side of the house.
      if (!path && opts.route !== false && wd > 3000) {
        const narrow = (pts) => drivewayClear(pts, { lot, rings, door, r, wd: 3000 });
        path = routeCached('narrow', { lot, rings, door, r, wd: 3000, onKerb, edgeLen, along, lo, hi, clear: narrow });
        if (path) { wd = 3000; clear = narrow; }
      }
      if (path) {
        kerbEnd = path.end;
        centre = filletPath(path.pts, 5000);
        if (!clear(centre)) centre = filletPath(path.pts, 2500);
        if (!clear(centre)) centre = path.pts.slice();
        usedStored = true; // same strip maths as an edited path (constant width along a polyline)
        routed = true;
        autoPis = path.pts.slice(2, -2).map((q) => ({ x: q.x, y: q.y })); // the route's own bends, to seed an edit
      } else if (!facing && door.kind === 'carport' && clear([P0, P3])) {
        // The router found no way round the house to a carport: fall back to a straight driveway from the street frontage to the carport entry
        // (square to the frontage), rather than no driveway at all, but only when that line stays clear of the house. The person can edit it with the driveway tool.
        kerbEnd = P3;
        centre = [P0, P3];
        usedStored = true; routed = true; straightFallback = true;
        autoPis = [];
      } else if (!facing) return { ok: false, reason: 'door_faces_away', door, storedInvalid };
    }
  }
  if (usedStored) {
    for (let i = 0; i < centre.length; i++) {
      const o = centre[Math.max(0, i - 1)];
      const q = centre[Math.min(centre.length - 1, i + 1)];
      const tan = G.norm(G.sub(q, o));
      const nl = { x: -tan.y, y: tan.x };
      if (i) length += G.dist(centre[i], centre[i - 1]);
      left.push(G.add(centre[i], G.mul(nl, wd / 2)));
      right.push(G.add(centre[i], G.mul(nl, -wd / 2)));
    }
  } else {
    for (let i = 0; i <= N; i++) {
      const s = i / N;
      const c = bez(P, s);
      const tan = bezTan(P, s);
      const nl = { x: -tan.y, y: tan.x };
      if (i) length += G.dist(c, centre[i - 1]);
      centre.push(c);
      left.push(G.add(c, G.mul(nl, wd / 2)));
      right.push(G.add(c, G.mul(nl, -wd / 2)));
    }
  }
  let rmin = Infinity;
  for (let i = 1; i < centre.length - 1; i++) rmin = Math.min(rmin, circumradius(centre[i - 1], centre[i], centre[i + 1]));
  const polygon = [...left, ...right.slice().reverse()];

  // Crossover: from where the centreline passes the property line to the kerb, with a 0.5 m splay at the kerb.
  const prop = r.lines.property;
  const side = (p) => G.dot(G.sub(p, prop[0]), r.outward);
  let k0 = centre.findIndex((p) => side(p) >= 0);
  if (k0 < 0) k0 = centre.length - 1;
  if (k0 > 0) k0 -= 1;
  const flare = 500;
  const lc = left.slice(k0);
  const rc = right.slice(k0);
  const lEnd = G.add(lc.at(-1), G.mul(u, G.dot(G.sub(lc.at(-1), rc.at(-1)), u) >= 0 ? flare : -flare));
  const rEnd = G.add(rc.at(-1), G.mul(u, G.dot(G.sub(rc.at(-1), lc.at(-1)), u) >= 0 ? flare : -flare));
  const crossover = { polygon: [...lc, lEnd, rEnd, ...rc.slice().reverse()], from: centre[k0], to: centre.at(-1), widthMm: wd, flareMm: flare };
  return {
    ok: true, widthMm: wd, centre, left, right, polygon, lengthMm: length, minRadiusM: Number.isFinite(rmin) ? rmin / 1000 : null,
    doorMid: P0, kerbPoint: kerbEnd, edge: r.edge, crossover, door, straight: Math.abs(G.dist(P0, kerbEnd) - length) < 5,
    edited: usedStored && !routed, routed, straightFallback, autoPis, facing, storedInvalid, edgeStart: edgeA, edgeU: u, edgeLenMm: edgeLen, endOffsetMm: G.dot(G.sub(kerbEnd, edgeA), u), pis: usedStored && !routed ? stored.pis : [], radiusM: stored?.radiusM || 6,
    insideLot: centre.every((c) => side(c) >= 0 || G.pointInPolygon(c, lot.boundary)),
  };
}

/**
 * Every driveway of the lot: one per garage door that faces the street, each with its own crossover (a duplex has a garage for each unit).
 * The first entry is always deriveDriveway(project) exactly as before, so a house with one garage door (or none, or a drawn or manual
 * driveway) gets the single driveway it always had. A door closer than 3.2 m to one already served shares that driveway.
 */
export function deriveDriveways(project, opts = {}) {
  const first = deriveDriveway(project, opts);
  if (!first) return [];
  const list = first.ok ? [first] : [];
  if (opts.door || first.manual || first.door?.kind === 'drawn') return list;
  let doors = [];
  try { doors = garageDoors(project); } catch { doors = []; }
  if (doors.length < 2) return list;
  const served = [first.door].filter(Boolean);
  for (const door of doors) {
    if (served.some((d) => G.dist(d.mid, door.mid) < 3200)) { served.push(door); continue; } // shares that driveway (a triple garage's third single door chains on)
    const d = deriveDriveway(project, { ...opts, door });
    if (!d?.ok || !d.facing) continue;
    served.push(door);
    list.push(d);
  }
  return list;
}

/**
 * The driveway line of the placement panel, from the same list the plans and the 3D use (deriveDriveways): one driveway reads as before,
 * two or more read "2 driveways, 3.0 m wide, 12.5 m long to the kerb" (or each one listed when they differ).
 */
export function drivewaysSummary(dws) {
  const list = (dws || []).filter((d) => d?.ok);
  if (!list.length) return '';
  const m = (mm) => (mm / 1000).toFixed(1);
  if (list.length === 1) return `Driveway ${m(list[0].widthMm)} m wide, ${m(list[0].lengthMm)} m long to the kerb.`;
  const same = (k) => list.every((d) => m(d[k]) === m(list[0][k]));
  if (same('widthMm') && same('lengthMm')) return `${list.length} driveways, ${m(list[0].widthMm)} m wide, ${m(list[0].lengthMm)} m long to the kerb.`;
  return `${list.length} driveways: ${list.map((d, i) => `${i + 1}, ${m(d.widthMm)} m wide, ${m(d.lengthMm)} m long`).join('; ')} to the kerb.`;
}

// Driveway routing -------------------------------------------------------------------------------------------------------
const inAnyRing = (p, rings) => rings.some((ring) => ring.length >= 3 && G.pointInPolygon(p, ring));
const ringGap = (p, rings) => { let d = Infinity; for (const ring of rings) for (let i = 0; i < ring.length; i++) d = Math.min(d, G.projectToSegment(p, ring[i], ring[(i + 1) % ring.length]).d); return d; };

/** True when a driveway centreline keeps off the house (past the first metre and a half at the door) and stays inside the lot up to the street. */
function drivewayClear(pts, { lot, rings, door, r, wd }) {
  const prop = r.lines.property;
  const past = (p) => G.dot(G.sub(p, prop[0]), r.outward) >= -50; // over the property line, on the verge
  const keep = Math.min(1200, wd / 2 - 300);
  const check = (p) => {
    if (G.dist(p, door.mid) < wd / 2 + 900) return true;
    if (inAnyRing(p, rings) || ringGap(p, rings) < keep) return false;
    if (past(p)) return true;
    if (!G.pointInPolygon(p, lot.boundary)) return false;
    // Half the driveway's width clear of the side and rear boundaries, so its edge stays on the lot.
    const b = lot.boundary;
    for (let i = 0; i < b.length; i++) if (i !== r.edge && G.projectToSegment(p, b[i], b[(i + 1) % b.length]).d < wd / 2 - 100) return false;
    return true;
  };
  for (let i = 0; i < pts.length; i++) {
    if (!check(pts[i])) return false;
    if (i) {
      const n = Math.min(120, Math.ceil(G.dist(pts[i - 1], pts[i]) / 600)); // capped: a 300 m driveway on a rural lot is not sampled every 0.6 m
      for (let k = 1; k < n; k++) if (!check(G.lerp(pts[i - 1], pts[i], k / n))) return false;
    }
  }
  return true;
}

// The route is a pure function of the lot, the building outlines, the door and the street edge, and the plan redraws it on every frame
// of a drag: a small cache keeps a redraw with nothing changed to a lookup (it cost 30 ms a frame on a 500 m lot).
const routeMemo = new Map();
function routeCached(tag, a) {
  const rd = (n) => Math.round(n);
  const pt = (q) => `${rd(q.x)},${rd(q.y)}`;
  const key = [tag, a.lot.boundary.map(pt).join(' '), a.rings.map((g) => g.map(pt).join(' ')).join('|'), pt(a.door.mid), a.door.normal.x.toFixed(3), a.door.normal.y.toFixed(3),
    a.r.edge, pt(a.r.lines.property[0]), pt(a.r.lines.property[1]), a.r.vergeM, a.wd, rd(a.along), rd(a.lo), rd(a.hi), rd(a.edgeLen)].join(';');
  if (routeMemo.has(key)) return routeMemo.get(key);
  const out = routeDriveway(a);
  routeMemo.set(key, out);
  if (routeMemo.size > 12) routeMemo.delete(routeMemo.keys().next().value);
  return out;
}

/**
 * A driveway round the house: from the door, past the corners of the house (kept half a width and a little clear), to the street frontage.
 * The shortest clear path over the door point, the corners of the widened house outline, the inside corners of the lot and a few points
 * on the frontage. Returns { pts, end } or null when there is no room (a house hard against both side boundaries).
 */
function routeDriveway({ lot, rings, door, r, wd, onKerb, edgeLen, along, lo, hi, clear }) {
  const hull = (() => { const pts = rings.flat(); return pts.length >= 3 ? hullOf(pts) : []; })();
  if (hull.length < 3) return null;
  const c = G.polygonCentroid(hull);
  const start = G.add(door.mid, G.mul(door.normal, Math.max(1500, wd * 0.6)));
  for (const gap of [wd / 2 + 700, wd / 2 + 350]) {
    // Corners of the house outline pushed out by the gap (each corner along the bisector of its two edge normals).
    const nodes = [];
    for (let i = 0; i < hull.length; i++) {
      const a = hull[(i + hull.length - 1) % hull.length];
      const b = hull[i];
      const d = hull[(i + 1) % hull.length];
      const out = (p, q) => { const t = G.norm(G.sub(q, p)); let n = { x: t.y, y: -t.x }; if (G.dot(n, G.sub(G.lerp(p, q, 0.5), c)) < 0) n = { x: -n.x, y: -n.y }; return n; };
      const n1 = out(a, b);
      const n2 = out(b, d);
      const bis = G.norm(G.add(n1, n2));
      const k = Math.max(0.35, G.dot(bis, n1));
      nodes.push(G.add(b, G.mul(bis, Math.min(gap / k, gap * 2))));
    }
    // Inside corners of the lot (a battle axe handle, a kinked side boundary), stepped into the lot.
    const lb = lot.boundary;
    for (let i = 0; i < lb.length; i++) {
      const n1 = inwardNormalOf(lot, (i + lb.length - 1) % lb.length);
      const n2 = inwardNormalOf(lot, i);
      nodes.push(G.add(lb[i], G.mul(G.norm(G.add(n1, n2)), wd / 2 + 600)));
    }
    const usable = nodes.filter((p) => G.pointInPolygon(p, lot.boundary) && !inAnyRing(p, rings) && ringGap(p, rings) >= Math.min(1200, wd / 2 - 300));
    // Ends on the frontage: opposite each node and the door, and the two ends of the usable frontage.
    const offs = [...new Set([along, lo, hi, (lo + hi) / 2, ...usable.map((p) => G.dot(G.sub(p, lb[r.edge]), r.u))].map((v) => Math.round(G.clamp(v, lo, hi) / 250) * 250))];
    const ends = offs.map((s) => { const end = onKerb(s); return { end, inner: G.add(end, G.mul(r.outward, -(r.vergeM * 1000 + 1500))) }; });
    const pts = [start, ...usable, ...ends.map((e) => e.inner)];
    const first = 1 + usable.length;
    const n = pts.length;
    const seg = new Map();
    const open = (i, j) => { const key = i < j ? i * n + j : j * n + i; if (!seg.has(key)) seg.set(key, clear([pts[i], pts[j]])); return seg.get(key); };
    const dist = new Array(n).fill(Infinity);
    const prev = new Array(n).fill(-1);
    const done = new Array(n).fill(false);
    dist[0] = 0;
    for (;;) {
      let u = -1;
      for (let i = 0; i < n; i++) if (!done[i] && (u < 0 || dist[i] < dist[u])) u = i;
      if (u < 0 || dist[u] === Infinity) break;
      done[u] = true;
      if (u >= first) continue; // a frontage point is an end, never a way through
      for (let v = 1; v < n; v++) {
        if (done[v]) continue;
        const d = dist[u] + G.dist(pts[u], pts[v]) + 800; // a small cost per bend keeps the path simple
        if (d < dist[v] && open(u, v)) { dist[v] = d; prev[v] = u; }
      }
    }
    let bestEnd = -1;
    for (let i = first; i < n; i++) if (dist[i] < Infinity && (bestEnd < 0 || dist[i] < dist[bestEnd])) bestEnd = i;
    if (bestEnd < 0) continue;
    const chain = [];
    for (let i = bestEnd; i >= 0; i = prev[i]) chain.unshift(pts[i]);
    const e = ends[bestEnd - first];
    return { pts: [door.mid, ...chain, e.end], end: e.end };
  }
  return null;
}

function hullOf(pts) {
  const p = [...pts].sort((a, b) => a.x - b.x || a.y - b.y);
  const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower = [];
  for (const q of p) { while (lower.length >= 2 && cross(lower.at(-2), lower.at(-1), q) <= 0) lower.pop(); lower.push(q); }
  const upper = [];
  for (const q of [...p].reverse()) { while (upper.length >= 2 && cross(upper.at(-2), upper.at(-1), q) <= 0) upper.pop(); upper.push(q); }
  return lower.slice(0, -1).concat(upper.slice(0, -1));
}

// Clearances ---------------------------------------------------------------------------------------------------------------
function segSegDist(a, b, c, d) {
  // Minimum distance between segments ab and cd (zero when they cross).
  const o = (p, q, r) => G.cross(G.sub(q, p), G.sub(r, p));
  const d1 = o(a, b, c);
  const d2 = o(a, b, d);
  const d3 = o(c, d, a);
  const d4 = o(c, d, b);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return 0;
  return Math.min(G.projectToSegment(a, c, d).d, G.projectToSegment(b, c, d).d, G.projectToSegment(c, a, b).d, G.projectToSegment(d, a, b).d);
}

/**
 * Signed clearance (mm) from the building to boundary edge i and the nearest pair of points.
 * Positive is room to spare; negative is how far the building sits over the boundary line.
 */
export function clearanceToEdge(rings, lot, i) {
  const b = lot.boundary;
  const a = b[i];
  const c = b[(i + 1) % b.length];
  const n = inwardNormalOf(lot, i);
  let best = { d: Infinity, house: null, edge: null };
  const consider = (d, house, edge) => {
    if (d < best.d) best = { d, house, edge };
  };
  for (const ring of rings) {
    for (let k = 0; k < ring.length; k++) {
      const p = ring[k];
      const pr = G.projectToSegment(p, a, c);
      const across = G.dot(G.sub(p, a), n); // signed distance from the line, positive inside the lot
      if (pr.tRaw >= 0 && pr.tRaw <= 1) consider(across, p, pr.point);
      // Foot off the end of the segment: a corner over the extended line of a neighbouring bent edge is not outside this edge. Other edges catch
      // genuine breaches, so the distance to the nearest end is reported as positive room here.
      else consider(pr.d, p, pr.point);
      const q = ring[(k + 1) % ring.length];
      const sd = segSegDist(p, q, a, c);
      if (sd > 0 && sd < best.d && Math.abs(sd) < Math.abs(best.d)) {
        // The edge of the building and the end of the boundary edge: take the nearer end point pair.
        const e1 = G.projectToSegment(a, p, q);
        const e2 = G.projectToSegment(c, p, q);
        const e = e1.d <= e2.d ? { p: e1.point, v: a } : { p: e2.point, v: c };
        consider(Math.min(e1.d, e2.d), e.p, e.v);
      }
    }
  }
  return best;
}

/**
 * How the building sits against each boundary. Returns
 * { status: 'ok'|'breach'|'unknown'|'no_lot'|'no_building', hasSetbacks, rows, byKind, allInside }.
 * rows: [{ edge, kind, label, clearanceM, requiredM, shortByM, status: 'inside'|'outside'|'unknown', flagged, source, from, to }]
 * byKind: { front, secondaryFront, rear, side } each the tightest row of that kind (for the live readout).
 */
export function clearances(project) {
  const lot = lotOf(project);
  if (!lot) return { status: 'no_lot', hasSetbacks: false, rows: [], byKind: {}, allInside: false };
  const rings = buildingRings(project);
  if (!rings.length) return { status: 'no_building', hasSetbacks: !!lot.setbacks, rows: [], byKind: {}, allInside: false };
  const notes = setbackNotes(lot);
  const edges = classifyEdges(lot);
  const rows = edges.map((e) => {
    const best = clearanceToEdge(rings, lot, e.index);
    const clearanceM = Math.round(best.d) / 1000;
    const requiredM = requiredFor(e.kind, lot.setbacks);
    const note = notes.find((x) => x.rule === e.kind);
    let status = 'unknown';
    if (requiredM != null) status = clearanceM >= requiredM - TOL_M ? 'inside' : 'outside';
    return {
      edge: e.index, kind: e.kind, label: e.label, clearanceM, requiredM,
      shortByM: requiredM != null && status === 'outside' ? Math.round((requiredM - clearanceM) * 1000) / 1000 : 0,
      status, flagged: !!note?.flagged, source: note?.source || null, from: best.house, to: best.edge,
    };
  });
  const byKind = {};
  for (const r of rows) {
    const cur = byKind[r.kind];
    if (!cur || r.clearanceM < cur.clearanceM) byKind[r.kind] = r;
  }
  const known = rows.filter((r) => r.status !== 'unknown');
  const outside = rows.some((r) => r.status === 'outside');
  const status = !lot.setbacks ? 'unknown' : outside ? 'breach' : known.length ? 'ok' : 'unknown';
  return { status, hasSetbacks: !!lot.setbacks, rows, byKind, allInside: !!lot.setbacks && !outside && known.length > 0 };
}

/** Plain readout text for a row, e.g. "Front 6.4 m (6.0 m required)". */
export function clearanceText(row) {
  if (!row) return '';
  const name = { front: 'Front', secondaryFront: 'Secondary front', rear: 'Rear', side: 'Side', unknown: 'Edge' }[row.kind] || 'Edge';
  const req = row.requiredM != null ? ` (${row.requiredM.toFixed(1)} m required)` : '';
  return `${name} ${row.clearanceM.toFixed(2)} m${req}`;
}

// Garage to the street ---------------------------------------------------------------------------------------------------
/**
 * Degrees clockwise (about the house centre) that make the garage door face the primary street frontage square on.
 * Returns null when the house has no garage door or the lot has no street edge. A house whose garage already faces the street
 * returns 0. Rounded to 0.1 degree.
 */
export function faceGarageAngle(project, { edge = null } = {}) {
  const lot = lotOf(project);
  const door = garageDoor(project);
  if (!lot || !door) return null;
  const roads = roadReserve(lot);
  if (!roads.length) return null;
  const r = (edge != null ? roads.find((x) => x.edge === edge) : null) || roads.find((x) => x.kind === 'front' && !x.splay) || roads.find((x) => x.kind === 'front') || roads[0];
  const from = (Math.atan2(door.normal.y, door.normal.x) * 180) / Math.PI;
  const to = (Math.atan2(r.outward.y, r.outward.x) * 180) / Math.PI;
  let d = to - from;
  d = ((((d + 180) % 360) + 360) % 360) - 180;
  return Math.round(d * 10) / 10 || 0;
}

/** Which street edge the garage door faces (edge index) or null. */
export function garageStreetEdge(project) {
  const dw = deriveDriveway(project, { ignoreOff: true }); // which street the garage faces does not depend on whether a driveway is drawn
  return dw?.ok ? dw.edge : null;
}

// Labels ------------------------------------------------------------------------------------------------------------------
/** "PROPOSED LOT 3" for a lot that is not yet registered (lot.proposed), "LOT 24" and "DP 1234567" lines otherwise. */
export function lotLabelLines(lot) {
  const num = lot?.lotNumber ? String(lot.lotNumber) : '';
  if (lot?.proposed) return { first: `PROPOSED LOT${num ? ` ${num}` : ''}`, second: lot.planLabel || '', proposed: true };
  return { first: num ? `LOT ${num}` : '', second: lot?.planLabel || '', proposed: false };
}

// Title block ---------------------------------------------------------------------------------------------------------------
export const AUTO_LOT_DP = /^Lot\s+\S+(\s+Sec\s+\S+)?\s+[A-Za-z]{2,3}\s?\d+[A-Za-z]?$/i;

/**
 * The "Lot and DP" text for covers and title blocks. The found lot (site.lot) is authoritative: a title block value that was filled in
 * from an earlier lookup (or looks like one) never overrides it, so the label, the area and the outline always describe the same parcel.
 * A value the person typed themselves still wins.
 */
export function titleLotDp(project) {
  const tb = project?.titleBlock || {};
  const lot = project?.site?.lot;
  const typed = String(tb.lotDp || '').trim();
  if (!lot || lot.proposed || !lot.lotLabel) return typed;
  const stale = !typed || typed === tb.lotDpAuto || AUTO_LOT_DP.test(typed);
  return stale ? lot.lotLabel : typed;
}
