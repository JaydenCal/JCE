// Street frontage of a lot, derived from the cadastre and then confirmed by the person (needed for setbacks: corner and battle-axe lots
// cannot be told from the boundary alone). Plan millimetres, y down. Pure functions, no DOM.
//
// Rules, in order
//   1. An edge is FRONT when most of the ground just outside it is not another lot (cadastre lots do not include the road),
//      or is a neighbour flagged as a road parcel (isRoad, set by the server from the parcel type).
//   2. When road centrelines are known (NSW road layer, best effort) and at least one edge runs within ROAD_TOL_MM of one for at least
//      half its length, only those edges are kept. This drops rear boundaries on reserves and creeks.
//   3. If nothing qualifies the longest edge is suggested, so the person always starts from something.
// lot.frontEdges are indices into lot.boundary: edge i runs from boundary[i] to boundary[i + 1] (the ring closes).

import { pointInRing, ringEdges } from './geo.js';

export const ROAD_TOL_MM = 15000;
const PROBE_MM = 600; // how far outside the edge the test points sit
const STEP_MM = 1000;

const toPts = (ring) => ring.map((p) => [p.x, p.y]);

function outsideSign(ring) {
  // Sign that makes the left normal of travel point outside: for a clockwise ring in y-up terms this differs, so test it.
  const r = toPts(ring);
  const e = ringEdges(r)[0];
  const dx = (e.b[0] - e.a[0]) / e.length;
  const dy = (e.b[1] - e.a[1]) / e.length;
  const test = [e.mid[0] - dy * 50, e.mid[1] + dx * 50];
  return pointInRing(test, r) ? -1 : 1;
}

function distToPolyline(p, pts) {
  let best = Infinity;
  for (let i = 0; i + 3 < pts.length; i += 2) {
    const ax = pts[i];
    const ay = pts[i + 1];
    const bx = pts[i + 2];
    const by = pts[i + 3];
    const dx = bx - ax;
    const dy = by - ay;
    const l2 = dx * dx + dy * dy;
    const t = l2 ? Math.max(0, Math.min(1, ((p[0] - ax) * dx + (p[1] - ay) * dy) / l2)) : 0;
    best = Math.min(best, Math.hypot(p[0] - (ax + t * dx), p[1] - (ay + t * dy)));
  }
  return best;
}

// Per edge facts: length (mm), fraction of the outside that is another lot, fraction that is a road parcel, fraction near a road centreline.
export function edgeFacts(lot) {
  const ring = lot.boundary;
  const sign = outsideSign(ring);
  const lots = (lot.neighbours || []).filter((n) => !n.isRoad).map((n) => toPts(n.ring));
  const roadParcels = (lot.neighbours || []).filter((n) => n.isRoad).map((n) => toPts(n.ring));
  const lines = lot.roads || [];
  return ringEdges(toPts(ring)).map((e, index) => {
    const dx = (e.b[0] - e.a[0]) / e.length;
    const dy = (e.b[1] - e.a[1]) / e.length;
    const n = Math.max(1, Math.round(e.length / STEP_MM));
    let inLot = 0;
    let inRoadParcel = 0;
    let nearRoad = 0;
    for (let s = 0; s < n; s++) {
      const t = (s + 0.5) / n;
      const base = [e.a[0] + (e.b[0] - e.a[0]) * t, e.a[1] + (e.b[1] - e.a[1]) * t];
      const out = [base[0] - dy * PROBE_MM * sign, base[1] + dx * PROBE_MM * sign];
      if (roadParcels.some((r) => pointInRing(out, r))) inRoadParcel++;
      else if (lots.some((r) => pointInRing(out, r))) inLot++;
      if (lines.some((l) => distToPolyline(base, l.pts) <= ROAD_TOL_MM)) nearRoad++;
    }
    return { index, length: e.length, lot: inLot / n, roadParcel: inRoadParcel / n, nearRoad: nearRoad / n, dir: [dx, dy] };
  });
}

// Corner lot: two front edges that meet at a vertex with a clear change of direction (45 to 135 degrees).
export function isCorner(lot, front) {
  const k = lot.boundary.length;
  const set = new Set(front);
  const facts = edgeFacts(lot);
  for (const i of front) {
    const j = (i + 1) % k;
    if (!set.has(j)) continue;
    const a = facts[i].dir;
    const b = facts[j].dir;
    const ang = (Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1]))) * 180) / Math.PI;
    if (ang >= 45 && ang <= 135) return true;
  }
  return false;
}

/** deriveFrontage(lot) -> { frontEdges: number[], cornerLot: boolean, method: 'roads' | 'no-lot-beyond' | 'longest-edge' } */
export function deriveFrontage(lot) {
  if (!lot?.boundary || lot.boundary.length < 3) return { frontEdges: [], cornerLot: false, method: 'none' };
  const facts = edgeFacts(lot);
  const hasRoadInfo = (lot.roads || []).length > 0 || (lot.neighbours || []).some((n) => n.isRoad);
  // An edge that abuts another lot is never a frontage, whatever its length or orientation. With road data, only an edge that abuts a road
  // parcel or runs along a road centreline can be a frontage; open ground alone (no neighbour loaded) is not enough.
  const abutsLot = (f) => f.lot >= 0.5 && f.roadParcel < 0.5;
  let front = facts.filter((f) => !abutsLot(f) && (f.roadParcel >= 0.5 || f.lot < 0.5)).map((f) => f.index);
  let method = 'no-lot-beyond';
  const near = facts.filter((f) => f.nearRoad >= 0.5 && !abutsLot(f)).map((f) => f.index);
  if (near.length) {
    const kept = front.filter((i) => near.includes(i) || facts[i].roadParcel >= 0.5);
    front = kept.length ? kept : near;
    method = 'roads';
  } else if (hasRoadInfo) {
    const parcels = facts.filter((f) => f.roadParcel >= 0.5).map((f) => f.index);
    if (parcels.length) { front = parcels; method = 'roads'; }
  }
  // No road information at all (no road parcel, no centreline) and several open edges: the neighbour search only reaches about 60 m, so on a
  // big lot nearly every edge looks like "no lot beyond". Suggest only the longest open edge as the street frontage (a street is one long
  // straight run); the person can still tick more edges. 16/11/2026: stops roads being drawn around every side of a large lot.
  if (!hasRoadInfo && method === 'no-lot-beyond' && front.length > 2) {
    const open = front.map((i) => facts[i]);
    const longestOpen = open.reduce((a, b) => (b.length > a.length ? b : a));
    front = [longestOpen.index];
    method = 'longest-open-edge';
  }
  if (!front.length) {
    const longest = facts.reduce((a, b) => (b.length > a.length ? b : a));
    front = [longest.index];
    method = 'longest-edge';
  }
  front.sort((a, b) => a - b);
  return { frontEdges: front, cornerLot: isCorner(lot, front), method };
}

/** The entries of lot.frontEdges that really abut a road (not another lot, and near a road when road data exists). Falls back to the list as given. */
export function trueFrontEdges(lot) {
  const given = (lot?.frontEdges || []).filter((i) => Number.isInteger(i) && i >= 0 && i < (lot?.boundary?.length || 0));
  if (!given.length || !lot.boundary || lot.boundary.length < 3) return given;
  const facts = edgeFacts(lot);
  const hasRoadInfo = (lot.roads || []).length > 0 || (lot.neighbours || []).some((n) => n.isRoad);
  const ok = given.filter((i) => {
    const f = facts[i];
    if (f.lot >= 0.5 && f.roadParcel < 0.5) return false;
    if (hasRoadInfo && f.roadParcel < 0.5 && f.nearRoad < 0.5) return false;
    return true;
  });
  return ok.length ? ok : given;
}

// Toggle one edge (the person's click). Returns the new sorted list.
export function toggleEdge(front, index) {
  const s = new Set(front);
  if (s.has(index)) s.delete(index);
  else s.add(index);
  return [...s].sort((a, b) => a - b);
}

// Index of the boundary edge nearest a plan point, or -1 when none is within tolMm.
export function nearestEdge(boundary, p, tolMm) {
  let best = -1;
  let bestD = tolMm;
  ringEdges(toPts(boundary)).forEach((e, i) => {
    const dx = e.b[0] - e.a[0];
    const dy = e.b[1] - e.a[1];
    const t = Math.max(0, Math.min(1, ((p.x - e.a[0]) * dx + (p.y - e.a[1]) * dy) / (dx * dx + dy * dy)));
    const d = Math.hypot(p.x - (e.a[0] + t * dx), p.y - (e.a[1] + t * dy));
    if (d <= bestD) {
      bestD = d;
      best = i;
    }
  });
  return best;
}

// The addressed street -----------------------------------------------------------------------------------------------------------
// On a corner lot the frontage is the boundary that faces the street the lot is addressed to ("27 Thorold Way" fronts Thorold Way), not
// whichever street edge happens to be shorter. The edge is matched through the road centrelines (lot.roads, each with a name).
const TYPE_WORDS = {
  st: 'street', str: 'street', rd: 'road', ave: 'avenue', av: 'avenue', dr: 'drive', drv: 'drive', ct: 'court', crt: 'court', cres: 'crescent', cr: 'crescent',
  pl: 'place', hwy: 'highway', ln: 'lane', tce: 'terrace', ter: 'terrace', pde: 'parade', cl: 'close', wy: 'way', bvd: 'boulevard', blvd: 'boulevard',
  cct: 'circuit', gr: 'grove', pwy: 'parkway', esp: 'esplanade', rise: 'rise', row: 'row', sq: 'square', mws: 'mews', trl: 'trail', rdge: 'ridge',
};
const TYPES = new Set(Object.values(TYPE_WORDS).concat(['way', 'close', 'lane', 'street', 'road', 'place', 'court', 'drive', 'avenue', 'crescent', 'highway', 'terrace', 'parade', 'circuit', 'grove', 'boulevard', 'loop', 'walk', 'track', 'steps', 'link', 'cove', 'glen', 'vale', 'view', 'heights', 'retreat']));

/** "Thorold Wy" -> { full: 'thorold way', stem: 'thorold' } (stem is the name without its street type). */
function streetKey(text) {
  const words = String(text || '').toLowerCase().replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(Boolean).map((w) => TYPE_WORDS[w] || w);
  if (!words.length) return null;
  const last = words[words.length - 1];
  const stem = words.length > 1 && TYPES.has(last) ? words.slice(0, -1).join(' ') : words.join(' ');
  return { full: words.join(' '), stem };
}

/** The street name in an address ("27 Thorold Way, Junction Hill NSW 2460" -> "Thorold Way"), or ''. Unit numbers, ranges and "Lot n" are dropped. */
export function streetOfAddress(address) {
  const first = String(address || '').split(',')[0] || '';
  const m = first.trim().replace(/^(lot|unit|u|shop)\s*\d+[a-z]?\s*[,/]?\s*/i, '').replace(/^\d+[a-z]?\s*[/-]\s*/, '').replace(/^\d+[a-z]?(\s*-\s*\d+[a-z]?)?\s+/, '');
  return /[a-z]/i.test(m) ? m.trim() : '';
}

const sameStreet = (a, b) => !!a && !!b && (a.full === b.full || (a.stem === b.stem && (a.full === a.stem || b.full === b.stem)));

const SPLAY_MAX_MM = 10000;
const SPLAY_TURN_DEG = 30;

/**
 * The corner splays among the street edges: a short edge (under 10 m, shorter than both) that sits between two other street edges and turns
 * away from each of them. A splay joins the two streets of a corner lot; it is never the frontage. Returns a Set of edge indices.
 */
export function splayEdges(boundary, fronts) {
  const n = boundary?.length || 0;
  const set = new Set((fronts || []).filter((i) => Number.isInteger(i) && i >= 0 && i < n));
  const out = new Set();
  if (n < 4 || set.size < 3) return out;
  const vec = (i) => ({ x: boundary[(i + 1) % n].x - boundary[i].x, y: boundary[(i + 1) % n].y - boundary[i].y });
  const len = (i) => Math.hypot(vec(i).x, vec(i).y);
  const turn = (i, j) => {
    const a = vec(i); const b = vec(j);
    const d = (a.x * b.x + a.y * b.y) / ((Math.hypot(a.x, a.y) * Math.hypot(b.x, b.y)) || 1);
    return (Math.acos(Math.max(-1, Math.min(1, d))) * 180) / Math.PI;
  };
  for (const i of set) {
    const p = (i - 1 + n) % n;
    const q = (i + 1) % n;
    if (!set.has(p) || !set.has(q)) continue;
    if (len(i) < SPLAY_MAX_MM && len(i) < len(p) && len(i) < len(q) && turn(p, i) >= SPLAY_TURN_DEG && turn(i, q) >= SPLAY_TURN_DEG) out.add(i);
  }
  return out;
}

/**
 * The frontage edge that faces the addressed street: the edge (among lot.frontEdges) whose nearest named road centreline is the road in the
 * address. A corner splay is never the answer. When both street edges are the same addressed street, the shorter full edge is the frontage.
 * Returns the edge index, or null when the address or the road names are missing, no road matches, or the match is not one edge
 * of the frontage (so the caller keeps its own rule).
 */
export function addressedFrontEdge(lot, address = lot?.address) {
  const b = lot?.boundary;
  const fronts0 = (lot?.frontEdges || []).filter((i) => Number.isInteger(i) && i >= 0 && i < (b?.length || 0));
  if (!b || fronts0.length < 2) return null;
  const splays = splayEdges(b, fronts0);
  const fronts = fronts0.filter((i) => !splays.has(i));
  const want = streetKey(streetOfAddress(address));
  const roads = (lot.roads || []).filter((r) => r?.name && Array.isArray(r.pts) && r.pts.length >= 4);
  if (!want || !roads.length || !fronts.length) return null;
  const lenOf = (i) => Math.hypot(b[(i + 1) % b.length].x - b[i].x, b[(i + 1) % b.length].y - b[i].y);
  const hits = [];
  for (const i of fronts) {
    const a = b[i];
    const c = b[(i + 1) % b.length];
    const mid = [(a.x + c.x) / 2, (a.y + c.y) / 2];
    let near = null;
    for (const r of roads) {
      const d = distToPolyline(mid, r.pts);
      if (!near || d < near.d) near = { d, r };
    }
    if (near && sameStreet(want, streetKey(near.r.name))) hits.push({ d: near.d, i, len: lenOf(i) });
  }
  if (!hits.length) return null;
  // One matching edge is the frontage. Several on the same street (a corner that wraps the addressed street): the shorter full edge.
  return hits.reduce((a, c) => (c.len < a.len - 1 || (Math.abs(c.len - a.len) <= 1 && c.d < a.d) ? c : a)).i;
}

/**
 * The primary frontage edge of a lot (index into boundary) from its street edges: the addressed street's edge when there is one, else the
 * shortest street edge, never a corner splay. null when the lot has no street edge.
 */
export function primaryFrontEdge(lot, fronts = lot?.frontEdges) {
  const b = lot?.boundary;
  const list = (Array.isArray(fronts) ? fronts : []).filter((i) => Number.isInteger(i) && i >= 0 && i < (b?.length || 0));
  if (!b || !list.length) return null;
  if (list.length === 1) return list[0];
  const addressed = addressedFrontEdge({ ...lot, frontEdges: list });
  if (addressed != null) return addressed;
  const splays = splayEdges(b, list);
  const pool = list.filter((i) => !splays.has(i));
  const len = (i) => Math.hypot(b[(i + 1) % b.length].x - b[i].x, b[(i + 1) % b.length].y - b[i].y);
  return (pool.length ? pool : list).reduce((a, c) => (len(c) < len(a) ? c : a));
}
