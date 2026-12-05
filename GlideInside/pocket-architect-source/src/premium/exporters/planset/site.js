// Site plan sheet (C100): lot boundary with bearings and lengths, setback line and dimensions, house footprint with roof outline, driveway to
// the kerb, road reserve with the red phantom centreline, DCDB context, north point and scale bar. Matches the builder Lot Planner's A3 site
// plan PDF. Sheet units are millimetres on A3; plan units are millimetres on the ground (y down, plan up = grid north).
//
// Collision rules: every label goes through one LabelField (walls, driveway, boundary, dimensions and the labels already placed), so text is
// never drawn over linework or other text. The legend lives in the title strip, the scale bar in a band below the viewport, and the north
// point in the emptiest corner of the viewport.

import { gradingLinesOf } from '../../../flow/grading-lines.js';
import { drawOverlayOutlines, overlayLegendItems } from './overlays.js';
import { creditLines, legendEntries } from '../../../site/overlays.js';
import * as G from '../../../model/geometry.js';
import { classifyEdges, primaryFront, requiredFor } from '../../../model/placement.js';
import { boundaryDims, roadReserve, ROAD_DEFAULTS, deriveDriveway, deriveDriveways, drivewaysOff, clearances, buildingHull, lotLabelLines, inwardNormalOf } from '../../../site/lotplan.js';
import { extraWays, pavedSummary, HATCH_KIND, SHEET_LABEL, MATERIALS as PAVE_MATERIALS } from '../../../site/pavedways.js';
import { wallShapes } from '../shared.js';
import { planGeometry, scaleBar } from '../pdf.js';
import { levelsSource } from './levels-source.js';
import { drawGroundLayer, streamMark, outwardSpots, cornersOf, houseCorners, intervalText } from './contours.js';
import { levelsModel, fflText } from './levels.js';
import { PEN, PHANTOM, clipSegment, clipPolygon, hatch, dimLine, haloText, alongLabel, LabelField, boxOfPts, clean } from '../eng/kit.js';
import { AREA } from './frame.js';
import { groundLevel, envelopePoly, groundFootprintM2 } from './lot.js';
import { drawRoomLabels } from './labels.js';
import { ownSize } from '../../../portal/house-stats.js';
import { existingBuildingsOf, EXISTING_LABEL } from '../../../site/existing-buildings.js';
import { typeChecks } from '../../../site/fit-rear.js';
import { lotAreaM2Of } from '../../../site/lot-area.js';
import { commonPropertyInfo, strataLotInfo } from '../../../site/common-property.js';

const typeInfoOf = (project) => { try { return typeChecks(project); } catch { return { limits: null, checks: [], notes: { limitLine: '', sourceLine: '', notes: [] } }; } };

/** The hatch of existing buildings: grey, at 135 degrees, so it never reads as the blue proposed hatch. */
export const EXISTING_HATCH = { angle: 135, spacing: 1.5, width: 0.07, colour: [120, 124, 132] };

/** The standard drawing scales a site plan may use, largest first. Lots beyond 1:2500 go through SCALES_BEYOND, then keep doubling. */
export const SITE_SCALES = [100, 200, 250, 300, 400, 500, 750, 1000, 1250, 1500, 2000, 2500];
export const SCALES_BEYOND = [3000, 5000, 7500, 10000, 15000, 20000];
/** Paper margin (mm, left and right, top and bottom) kept clear between the lot, house and road frontage and the edge of the viewport. */
export const SITE_MARGIN = [9, 7];
const BAND = 16;
export const VP = { x0: AREA.x0 + 2, y0: AREA.y0 + 2, x1: AREA.x1 - 2, y1: AREA.y1 - 7 - BAND };
const GREYLINE = [120, 124, 132];
const RED = [196, 28, 28];
const roofRooms = (project) => (project.levels || []).flatMap((l) => (l.rooms || []).filter((r) => r.status !== 'demolish' && (!r.outdoor || r.roofed) && r.polygon?.length >= 3));

// Geometry ----------------------------------------------------------------------------------------------------------------------
/** Convex outline pushed out by d (mm). */
export function offsetHull(hull, d) {
  if (hull.length < 3) return hull;
  const sgn = Math.sign(G.signedArea(hull)) || 1;
  return hull.map((p, i) => {
    const a = hull[(i + hull.length - 1) % hull.length];
    const b = hull[(i + 1) % hull.length];
    const out = (u) => ({ x: u.y * sgn, y: -u.x * sgn });
    const o1 = out(G.norm(G.sub(p, a)));
    const o2 = out(G.norm(G.sub(b, p)));
    const m = G.norm(G.add(o1, o2));
    const k = d / Math.max(0.3, G.dot(m, o1));
    return { x: p.x + m.x * k, y: p.y + m.y * k };
  });
}

function hull2(points) {
  const pts = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  const cr = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lo = [];
  for (const p of pts) { while (lo.length >= 2 && cr(lo[lo.length - 2], lo[lo.length - 1], p) <= 0) lo.pop(); lo.push(p); }
  const up = [];
  for (const p of [...pts].reverse()) { while (up.length >= 2 && cr(up[up.length - 2], up[up.length - 1], p) <= 0) up.pop(); up.push(p); }
  return [...lo.slice(0, -1), ...up.slice(0, -1)];
}

/** The eaves line (plan mm) as runs of points: each roofed room pushed out by the overhang, keeping the stretches not inside another room's eaves. */
export function eavesRuns(project) {
  const rooms = roofRooms(project);
  if (!rooms.length) return [];
  const over = Math.max(0, Number(groundLevel(project)?.roof?.overhang) || 450);
  const grown = rooms.map((r) => offsetHull(hull2(r.polygon), over));
  const inside = (p, skip) => grown.some((g, i) => i !== skip && G.pointInPolygon(p, g));
  const runs = [];
  grown.forEach((g, gi) => {
    let cur = null;
    for (let i = 0; i < g.length; i++) {
      const a = g[i];
      const b = g[(i + 1) % g.length];
      const n = Math.max(1, Math.ceil(G.dist(a, b) / 150));
      for (let k = 0; k < n; k++) {
        const p = G.lerp(a, b, k / n);
        const q = G.lerp(a, b, (k + 1) / n);
        if (!inside(G.lerp(p, q, 0.5), gi)) { if (!cur) { cur = [p]; runs.push(cur); } cur.push(q); } else cur = null;
      }
    }
  });
  return runs;
}

/** A polyline pushed out to one side by d (mm) with mitred joins, extended `ext` beyond both ends along the end segments. */
function offsetChain(pts, outward, d, ext) {
  const m = pts.length - 1;
  const out = [];
  for (let v = 0; v <= m; v++) {
    const n0 = v > 0 ? outward[v - 1] : null;
    const n1 = v < m ? outward[v] : null;
    if (n0 && n1) {
      const s = G.norm(G.add(n0, n1));
      const k = d / Math.max(0.35, G.dot(s, n0));
      out.push({ x: pts[v].x + s.x * k, y: pts[v].y + s.y * k });
    } else { const n = n0 || n1; out.push({ x: pts[v].x + n.x * d, y: pts[v].y + n.y * d }); }
  }
  const d0 = G.norm(G.sub(pts[1], pts[0]));
  const d1 = G.norm(G.sub(pts[m], pts[m - 1]));
  return [G.sub(out[0], G.mul(d0, ext)), ...out, G.add(out[m], G.mul(d1, ext))];
}

/**
 * The road in front of the lot. Contiguous street edges (a curved frontage, a corner) form ONE chain, offset as one polyline, so a cul de sac
 * bulb gives one road, not one road per edge. Returns [{ run: [edge], pts, vergeM, lines: { name: [pt] }, reach, outward: [vec] }].
 */
export function roadModel(lot) {
  return []; // the automatic road at the frontage is not drawn (owner 18/11/2026); only roads the user drew appear
  // eslint-disable-next-line no-unreachable
  const n = lot.boundary.length;
  const edges = classifyEdges(lot);
  const front = new Set(edges.filter((e) => e.kind === 'front' || e.kind === 'secondaryFront').map((e) => e.index));
  if (!front.size) return [];
  const reserves = roadReserve(lot);
  const used = new Set();
  const chains = [];
  for (const i of [...front].sort((a, b) => a - b)) {
    if (used.has(i)) continue;
    let s = i;
    let guard = 0;
    while (front.has((s + n - 1) % n) && (s + n - 1) % n !== i && guard++ < n) s = (s + n - 1) % n;
    const run = [];
    let k = s;
    do { run.push(k); used.add(k); k = (k + 1) % n; } while (front.has(k) && !used.has(k));
    chains.push(run);
  }
  const o = ROAD_DEFAULTS;
  return chains.map((run) => {
    const pts = [lot.boundary[run[0]], ...run.map((i) => lot.boundary[(i + 1) % n])];
    const outward = run.map((i) => { const v = inwardNormalOf(lot, i); return { x: -v.x, y: -v.y }; });
    const vergeM = Math.min(...run.map((i) => reserves.find((r) => r.edge === i)?.vergeM ?? o.vergeM));
    const half = o.carriagewayM / 2;
    const offs = { footpathNear: o.footpathNearM, footpathFar: o.footpathFarM, kerb: vergeM, gutter: vergeM + o.gutterM, farGutter: vergeM + o.gutterM + o.carriagewayM, farKerb: vergeM + 2 * o.gutterM + o.carriagewayM, centreline: vergeM + o.gutterM + half };
    const lines = {};
    for (const [k, mdist] of Object.entries(offs)) lines[k] = offsetChain(pts, outward, mdist * 1000, o.extendM * 1000);
    return { run, pts, vergeM, lines, reach: offs.centreline * 1000, outward };
  });
}

/**
 * The largest standard scale at which the points fit the viewport with a paper margin, trying the plan as it is and turned a quarter turn
 * clockwise on the sheet (street along the left); the turned plan only wins when it allows a larger scale. Returns
 * { scale, turnDeg, rot, T, Ti, bb, rbb, vp }: rot is the plan to plan quarter turn, T maps plan mm to sheet mm, Ti is its inverse.
 */
export function fitView(pts, vp, { margin = SITE_MARGIN, turn = true } = {}) {
  const vw = vp.x1 - vp.x0;
  const vh = vp.y1 - vp.y0;
  const all = [...SITE_SCALES, ...SCALES_BEYOND];
  const pick = (b) => {
    let n = all.find((q) => b.w / q + 2 * margin[0] <= vw && b.h / q + 2 * margin[1] <= vh);
    if (!n) { n = all.at(-1); while (b.w / n + 2 * margin[0] > vw || b.h / n + 2 * margin[1] > vh) n *= 2; }
    return n;
  };
  const bb = G.bbox(pts);
  const turns = turn ? [0, 90] : [0];
  let best = null;
  for (const turnDeg of turns) {
    const rot = turnDeg === 90 ? (p) => ({ x: -p.y, y: p.x }) : (p) => ({ x: p.x, y: p.y });
    const rbb = turnDeg === 90 ? G.bbox(pts.map(rot)) : bb;
    const n = pick(rbb);
    if (!best || n < best.n) best = { n, turnDeg, rot, rbb };
  }
  const { n: scale, turnDeg, rot, rbb } = best;
  const cx = rbb.minX + rbb.w / 2;
  const cy = rbb.minY + rbb.h / 2;
  const mx = (vp.x0 + vp.x1) / 2;
  const my = (vp.y0 + vp.y1) / 2;
  const unrot = turnDeg === 90 ? (q) => ({ x: q.y, y: -q.x }) : (q) => q;
  return {
    scale, turnDeg, rot, bb, rbb, vp,
    T: (p) => { const r = rot(p); return { x: mx + (r.x - cx) / scale, y: my + (r.y - cy) / scale }; },
    Ti: (q) => unrot({ x: cx + (q.x - mx) * scale, y: cy + (q.y - my) * scale }),
  };
}

/** Scale and transform for the lot: the largest standard scale at which lot, road frontage and house fit the viewport (turned when that helps). */
export function siteView(project, lot, { turn = true } = {}) {
  const pts = [...lot.boundary, ...buildingHull(project)];
  const roads = roadModel(lot);
  for (const r of roads) pts.push(...r.lines.centreline.slice(1, -1));
  return { ...fitView(pts, VP, { turn }), roads };
}

// Drawing helpers -----------------------------------------------------------------------------------------------------------------
const segLine = (doc, a, b) => { const s = clipSegment(a, b, VP); if (s) doc.line(s[0].x, s[0].y, s[1].x, s[1].y); };
const polyLine = (doc, pts, closed = true) => { const n = closed ? pts.length : pts.length - 1; for (let i = 0; i < n; i++) segLine(doc, pts[i], pts[(i + 1) % pts.length]); };
/** A filled or hatched polygon kept inside the viewport (a driveway or crossover running off the edge stops at the frame). Returns the clipped ring or []. */
const fillClipped = (doc, sp, style) => {
  const q = clipPolygon(sp, VP);
  if (q.length >= 3) doc.lines(q.slice(1).map((p, i) => [p.x - q[i].x, p.y - q[i].y]), q[0].x, q[0].y, [1, 1], style, true);
  return q;
};
const inVP = (p) => p.x >= VP.x0 && p.x <= VP.x1 && p.y >= VP.y0 && p.y <= VP.y1;
const lenOf = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const regRing = (field, pts, closed = true, soft = false) => field.addRing(pts, closed, soft);

/** The angle the north arrow turns on a sheet: the lot's north bearing plus the quarter turn the plan was given. */
export const northDegOf = (project, view) => (Number(project?.site?.northDeg) || 0) + (view?.turnDeg || 0);

export function northPoint(doc, cx, cy, deg) {
  const r = 8.5;
  const a = (deg * Math.PI) / 180;
  const d = { x: Math.sin(a), y: -Math.cos(a) };
  const p = { x: -d.y, y: d.x };
  doc.setDrawColor(...PEN.ink);
  doc.setLineWidth(0.3);
  doc.setFillColor(255, 255, 255);
  doc.circle(cx, cy, r, 'FD');
  doc.setFillColor(...PEN.ink);
  doc.triangle(cx + d.x * (r - 1), cy + d.y * (r - 1), cx - d.x * 3 + p.x * 2.6, cy - d.y * 3 + p.y * 2.6, cx - d.x * 3 - p.x * 2.6, cy - d.y * 3 - p.y * 2.6, 'F');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8);
  doc.setTextColor(...PEN.ink);
  doc.text('N', cx + d.x * (r + 3.6), cy + d.y * (r + 3.6) + 1.2, { align: 'center' });
}

/** What the lot sheets draw as context, so a legend lists only what is on the sheet: the road reserve (only roads the user drew) and the adjoining lots. */
export function drawnContext(lot) {
  return { roads: roadModel(lot).length > 0, neighbours: (lot?.neighbours || []).some((n) => n.ring && n.ring.length >= 3 && !n.isRoad) };
}

/** Legend block for the title strip. Rows for the road reserve and the adjoining lots appear only when drawn (roads, neighbours). */
export function legendBlock({ contours = [], paved = null, extra = [], roads = false, neighbours = true, encroach = true, existing = false, drivesOff = false } = {}, avail = null) {
  const items = [
    ['Lot boundary (DCDB)', (doc, a, b) => { doc.setLineWidth(0.7); doc.setDrawColor(...PEN.ink); doc.line(a, b, a + 12, b); }],
    ...(neighbours ? [['Adjoining lot boundary', (doc, a, b) => { doc.setLineWidth(0.15); doc.setDrawColor(...GREYLINE); doc.line(a, b, a + 12, b); }]] : []),
    ...(roads ? [['Road centreline', (doc, a, b) => { doc.setLineWidth(0.3); doc.setDrawColor(...PEN.phantom); doc.setLineDashPattern([3, 0.8, 0.6, 0.8], 0); doc.line(a, b, a + 12, b); doc.setLineDashPattern([], 0); }]] : []),
    ['Building setback line', (doc, a, b) => { doc.setLineWidth(0.2); doc.setDrawColor(...GREYLINE); doc.setLineDashPattern([1.6, 1], 0); doc.line(a, b, a + 12, b); doc.setLineDashPattern([], 0); }],
    ['Walls', (doc, a, b) => { doc.setLineWidth(0.8); doc.setDrawColor(...PEN.ink); doc.line(a, b, a + 12, b); }],
    ['Roof line (eaves)', (doc, a, b) => { doc.setLineWidth(0.25); doc.setDrawColor(...PEN.ink); doc.setLineDashPattern([3, 1.2], 0); doc.line(a, b, a + 12, b); doc.setLineDashPattern([], 0); }],
    ...(existing ? [['Existing building (grey hatch)', (doc, a, b) => { doc.setLineWidth(0.3); doc.setDrawColor(96, 100, 108); doc.setFillColor(232, 233, 236); doc.rect(a, b - 1.4, 12, 2.8, 'FD'); hatch(doc, [{ x: a, y: b - 1.4 }, { x: a + 12, y: b - 1.4 }, { x: a + 12, y: b + 1.4 }, { x: a, y: b + 1.4 }], 'proposed', EXISTING_HATCH); }]] : []),
    ...(roads ? [['Kerb and gutter', (doc, a, b) => { doc.setLineWidth(0.25); doc.setDrawColor(...PEN.ink); doc.line(a, b - 0.5, a + 12, b - 0.5); doc.line(a, b + 0.5, a + 12, b + 0.5); }]] : []),
    ...((paved && paved.length ? paved : drivesOff ? [] : [{ material: 'concrete' }]).map((e) => [paved && paved.length ? `${PAVE_MATERIALS[e.material].label} paving, ${Math.round(e.areaM2)} m2` : 'Concrete driveway', (doc, a, b) => { doc.setLineWidth(0.15); doc.setDrawColor(...GREYLINE); doc.rect(a, b - 1.4, 12, 2.8, 'S'); hatch(doc, [{ x: a, y: b - 1.4 }, { x: a + 12, y: b - 1.4 }, { x: a + 12, y: b + 1.4 }, { x: a, y: b + 1.4 }], HATCH_KIND[e.material]); }])),
    ...(contours || []),
    ...(encroach ? [['Setback encroachment', (doc, a, b) => { doc.setLineWidth(0.3); doc.setDrawColor(...RED); doc.line(a, b, a + 12, b); }]] : []),
    ...extra, // optional site constraint overlays (planset/overlays.js)
  ];
  const rowH = avail ? Math.min(4, (avail - 6.5) / items.length) : 4;
  return {
    title: 'LEGEND',
    h: 4 + items.length * rowH + 2.5,
    // The title strip asks a legend that does not fit to close up its rows (down to 2.6 mm) instead of being dropped.
    fitTo: (h) => ((h - 6.5) / items.length >= 2.4 ? legendBlock({ contours, paved, extra, roads, neighbours, encroach, existing, drivesOff }, h) : null),
    draw(doc, x, y) {
      items.forEach(([t, draw], i) => {
        const ly = y + 2.4 + i * rowH;
        draw(doc, x + 3, ly);
        doc.setLineDashPattern([], 0);
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(6.2);
        doc.setTextColor(...PEN.ink);
        doc.text(t, x + 18, ly + 0.8);
      });
    },
  };
}

function scheduleBlock(rows) {
  const shown = rows.slice(0, 14);
  return {
    title: 'BOUNDARY SCHEDULE (SHORT EDGES)',
    h: 4 + shown.length * 3.5 + (rows.length > shown.length ? 3.5 : 0) + 2,
    draw(doc, x, y) {
      doc.setFontSize(6.2);
      shown.forEach((r, i) => {
        const ry = y + 3 + i * 3.5;
        doc.setFont('helvetica', 'bold');
        doc.setTextColor(...PEN.ink);
        doc.text(r.tag, x + 3, ry);
        doc.setFont('helvetica', 'normal');
        doc.text(r.bearing, x + 14, ry);
        doc.text(`${r.length} m`, x + 52, ry);
      });
      if (rows.length > shown.length) { doc.setFont('helvetica', 'normal'); doc.text(`and ${rows.length - shown.length} more edges`, x + 3, y + 3 + shown.length * 3.5); }
    },
  };
}

// The sheet ---------------------------------------------------------------------------------------------------------------------
/** Draws the site plan; returns { scale, scaleLabel, kv, blocks, notes, clearance, tooBig }. */
/** Perpendicular distance from the building to every boundary edge (mm): the nearest building corner whose foot falls on the edge. Pure geometry. */
export function edgeClearances(hull, boundary) {
  const out = [];
  if (!(hull?.length >= 3) || !(boundary?.length >= 3)) return out;
  boundary.forEach((a, i) => {
    const b = boundary[(i + 1) % boundary.length];
    let best = null;
    for (const p of hull) {
      const q = G.projectToSegment(p, a, b);
      if (q.tRaw <= 0.001 || q.tRaw >= 0.999) continue;
      if (!best || q.d < best.d) best = { index: i, from: p, to: q.point, d: q.d };
    }
    if (best && best.d > 1) out.push(best);
  });
  return out;
}

export function drawSite(doc, project, lot, { overAerial = false, turn = true, levels: levelsIn = null, floor = false } = {}) {
  const view = siteView(project, lot, { turn });
  const levels = levelsIn || levelsModel(project, lot);
  const { T: S, scale } = view;
  const field = new LabelField(VP);
  const bd = boundaryDims(lot);
  const edges = classifyEdges(lot);
  const inward = (i) => inwardNormalOf(lot, i);
  const cl = clearances(project);
  const tooBig = cl.status === 'breach';
  const dashOff = () => doc.setLineDashPattern([], 0);

  // Adjoining lots (DCDB context).
  dashOff();
  doc.setLineWidth(overAerial ? 0.2 : 0.15);
  doc.setDrawColor(...(overAerial ? [70, 74, 84] : GREYLINE));
  for (const n of lot.neighbours || []) {
    if (!n.ring || n.ring.length < 3 || n.isRoad) continue;
    polyLine(doc, n.ring.map(S));
  }
  drawOverlayOutlines(doc, lot, S, (a, b) => segLine(doc, a, b)); // optional site constraint overlays (switched on in the Site panel)
  dashOff();
  const ground0 = levels.has;
  // The contours are stroked last (so they can leave gaps around labels and the house) and moved back in the page stream to here.
  const gmark = streamMark(doc);
  const neighbourLabels = [];
  for (const n of lot.neighbours || []) {
    if (!n.ring || n.ring.length < 3 || n.isRoad || (!n.lotNumber && !n.planLabel)) continue;
    const c = S(G.polygonCentroid(n.ring));
    if (inVP(c)) neighbourLabels.push({ c, n });
  }

  // Road reserve: footpath, kerb and gutter, carriageway and the red centreline. One chain per street frontage.
  const roadName = (lot.roads && lot.roads[0]?.name) || lot.roadName || '';
  for (const r of view.roads) {
    const L = (k) => r.lines[k].map(S);
    dashOff();
    doc.setLineWidth(0.15);
    doc.setDrawColor(...GREYLINE);
    for (const k of ['footpathNear', 'footpathFar']) polyLine(doc, L(k), false);
    doc.setLineWidth(0.3);
    doc.setDrawColor(...PEN.ink);
    for (const k of ['kerb', 'gutter', 'farGutter', 'farKerb']) polyLine(doc, L(k), false);
    doc.setLineWidth(0.35);
    doc.setDrawColor(...PEN.phantom);
    doc.setLineDashPattern(PHANTOM.map((v) => v * 0.9), 0);
    polyLine(doc, L('centreline'), false);
    dashOff();
  }

  // Too big for this block (placed early so nothing else takes its space).
  if (tooBig) {
    const w = 96;
    const h = 15;
    const spots = [{ x: VP.x0 + 4, y: VP.y0 + 4 }, { x: (VP.x0 + VP.x1) / 2 - w / 2, y: VP.y0 + 4 }, { x: VP.x1 - w - 4, y: VP.y0 + 4 }, { x: VP.x0 + 4, y: VP.y1 - h - 4 }];
    const spot = spots[0];
    doc.setFillColor(255, 255, 255);
    doc.setDrawColor(...RED);
    doc.setLineWidth(0.6);
    doc.rect(spot.x, spot.y, w, h, 'FD');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(11);
    doc.setTextColor(...RED);
    doc.text('Too big for this block', spot.x + 3, spot.y + 6.2);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(6.6);
    doc.text('The house sits outside the setback lines. Choose a smaller design or a larger lot.', spot.x + 3, spot.y + 11.4);
    field.addBox({ x0: spot.x, y0: spot.y, x1: spot.x + w, y1: spot.y + h });
  }

  // Setback line.
  const env = envelopePoly(lot);
  if (env) {
    doc.setLineWidth(overAerial ? 0.3 : 0.2);
    doc.setDrawColor(...(overAerial ? PEN.envelopeAerial : GREYLINE));
    doc.setLineDashPattern([1.8, 1.1], 0);
    polyLine(doc, env.map(S));
    dashOff();
    regRing(field, env.map(S), true, true);
  }

  // Existing buildings the person placed (grey hatch, labelled): a different convention from the proposed work, never the same fill.
  const exb = existingBuildingsOf(project);
  for (const e of exb) {
    const sp = e.poly.map(S);
    doc.setFillColor(232, 233, 236);
    doc.setDrawColor(...(overAerial ? [50, 54, 62] : [96, 100, 108]));
    doc.setLineWidth(0.3);
    const cq = fillClipped(doc, sp, 'FD');
    if (cq.length >= 3) hatch(doc, cq, 'proposed', EXISTING_HATCH);
    regRing(field, sp, true);
    const c = S(G.polygonCentroid(e.poly));
    const nm = String(e.name || EXISTING_LABEL).toUpperCase();
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(6.6);
    const w = doc.getTextWidth(nm);
    if (inVP(c) && w + 1 <= G.bbox(sp).w && scale <= 500) {
      haloText(doc, nm, c.x, c.y + 0.8, { size: 6.6, bold: true, align: 'center', halo: 1 });
      field.addBox({ x0: c.x - w / 2 - 0.5, y0: c.y - 2, x1: c.x + w / 2 + 0.5, y1: c.y + 1.4 });
    }
  }

  // House: floor shading, walls and doors, eaves line.
  const ground = groundLevel(project);
  const hullPoly = buildingHull(project);
  const shapes = wallShapes(ground);
  doc.setFillColor(238, 241, 246);
  for (const r of ground.rooms.filter((q) => q.status !== 'demolish' && (!q.outdoor || q.roofed) && q.polygon?.length >= 3)) {
    const sp = r.polygon.map(S);
    fillClipped(doc, sp, 'F');
  }
  planGeometry(doc, { level: ground, shapes, scale }, S, false, null);
  doc.setLineWidth(0.25);
  doc.setDrawColor(...PEN.ink);
  doc.setLineDashPattern([3, 1.2], 0);
  const eaves = eavesRuns(project);
  for (const run of eaves) polyLine(doc, run.map(S), false);
  dashOff();
  for (const sh of shapes) for (const pc of sh.pieces) regRing(field, pc.poly.map(S));
  for (const run of eaves) regRing(field, run.map(S), false);

  // Driveway and crossover.
  const dws = deriveDriveways(project); // one per garage door facing the street (a duplex has two)
  const driveCentres = [];
  for (const d of dws) {
    doc.setLineWidth(0.2);
    doc.setDrawColor(...GREYLINE);
    for (const poly of [d.polygon, d.crossover?.polygon].filter(Boolean)) {
      const sp = poly.map(S);
      doc.setFillColor(246, 246, 246);
      const cq = fillClipped(doc, sp, 'FD');
      if (cq.length >= 3) hatch(doc, cq, d.manual ? HATCH_KIND[d.material] || 'concrete' : 'concrete');
      regRing(field, sp);
    }
    driveCentres.push({ dw: d, centre: d.centre.map(S) });
  }
  // Other driveways and roads drawn with the Driveway and road tool, each in the hatch of its material.
  for (const { geom, way } of extraWays(project)) {
    doc.setLineWidth(0.2);
    doc.setDrawColor(...GREYLINE);
    for (const pc of geom.pieces) {
      const sp = pc.ring.map(S);
      doc.setFillColor(246, 246, 246);
      const cq = fillClipped(doc, sp, 'FD');
      if (cq.length >= 3) hatch(doc, cq, HATCH_KIND[way.material] || 'concrete');
      regRing(field, sp);
    }
  }

  // Floor layout sheet (C100A): every room named with its area inside the walls, in the same transform as the walls (placed house on the lot).
  let roomRows = [];
  if (floor && hullPoly.length) {
    const lf = drawRoomLabels(doc, { content: { level: ground, shapes, dims: [] }, T: S, catalogue: null, bounds: VP, extra: [] });
    roomRows = lf.schedule || [];
    const hb0 = G.bbox(hullPoly.map(S));
    field.addBox({ x0: hb0.minX, y0: hb0.minY, x1: hb0.maxX, y1: hb0.maxY });
  }
  const bounds = new LabelField(VP); // the lot boundary, for the room names (the field takes it later)
  bounds.addRing(lot.boundary.map(S));
  // Room names, only for rooms of about 12 m2 or more, over a white halo. The rest are named on A100.
  for (const r of floor ? [] : ground.rooms) {
    if (r.status === 'demolish' || r.outdoor || !r.polygon || r.polygon.length < 3 || G.polygonArea(r.polygon) / 1e6 < 12) continue;
    const c = G.polygonCentroid(r.polygon);
    if (!G.pointInPolygon(c, r.polygon)) continue;
    const sc = S(c);
    const nm = String(r.name || r.type || '').toUpperCase();
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(6.6);
    const w = doc.getTextWidth(nm);
    const rb = G.bbox(r.polygon.map(S));
    if (w + 1 > rb.w || scale > 500) continue;
    // Nudged to the nearest clear spot inside the room (never across a boundary line, the driveway or another label); left off when none is clear.
    const rpoly = r.polygon.map(S);
    const offs = [[0, 0], [0, -3], [0, 3], [0, -6], [0, 6], [-4, 0], [4, 0], [-4, -4], [4, 4], [-4, 4], [4, -4], [0, -9], [0, 9]];
    const spot = offs.map(([dx, dy]) => ({ x: sc.x + dx, y: sc.y + dy })).find((q) => {
      const bx = { x0: q.x - w / 2 - 0.5, y0: q.y - 2, x1: q.x + w / 2 + 0.5, y1: q.y + 1.4 };
      return [[bx.x0, bx.y0], [bx.x1, bx.y0], [bx.x1, bx.y1], [bx.x0, bx.y1]].every(([x, y]) => G.pointInPolygon({ x, y }, rpoly)) && field.free(bx, { soft: false, lines: true }) && bounds.free(bx, { lines: true });
    });
    if (!spot) continue;
    haloText(doc, nm, spot.x, spot.y + 0.8, { size: 6.6, bold: true, align: 'center', halo: 0.9 });
    field.addBox({ x0: spot.x - w / 2 - 0.5, y0: spot.y - 2, x1: spot.x + w / 2 + 0.5, y1: spot.y + 1.4 });
  }

  // Lot boundary and corners (red over an aerial, the owner convention for cadastral boundaries).
  doc.setDrawColor(...(overAerial ? PEN.cadRed : PEN.ink));
  doc.setLineWidth(0.75);
  if (lot.proposed) doc.setLineDashPattern([5, 2], 0);
  polyLine(doc, lot.boundary.map(S));
  dashOff();
  doc.setFillColor(...PEN.ink);
  for (const p of lot.boundary) { const q = S(p); if (inVP(q)) doc.circle(q.x, q.y, 0.7, 'F'); }

  // Bearings and lengths. An edge shorter than its label is tagged and listed in the boundary schedule instead.
  const short = [];
  const bsize = 8;
  const bh = bsize * 0.3528;
  for (const d of bd) {
    const a = S(d.a);
    const b = S(d.b);
    const dir = G.norm(G.sub(b, a));
    const out = G.mul(inward(d.index), -1);
    const lbl = `${d.bearing} ${d.length}`;
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(bsize);
    const w = doc.getTextWidth(lbl);
    let placed = null;
    if (lenOf(a, b) >= w + 3) {
      const cands = [0.5, 0.35, 0.65, 0.22, 0.78, 0.12, 0.88].filter((f) => f === 0.5 || lenOf(a, b) * Math.min(f, 1 - f) >= w / 2 + 2).map((f) => () => {
        const mid = G.lerp(a, b, f);
        const probe = alongLabel(doc, lbl, mid, dir, 0, { size: bsize });
        const off = G.dot(probe.up, out) > 0 ? 1.4 : -(1.4 + bh);
        return alongLabel(doc, lbl, mid, dir, off, { size: bsize, colour: PEN.ink, halo: 0.9 });
      });
      // Clear of the walls and the driveway first (a building hard against the boundary), then anywhere along the edge.
      placed = field.place(cands, { soft: false, lines: true }) || field.place(cands, { lines: false });
    }
    if (!placed) short.push(d);
  }
  const schedule = [];
  for (const d of short) {
    const tag = `E${d.index + 1}`;
    const mid = S(d.mid);
    const out = G.mul(inward(d.index), -1);
    const cands = [2.4, 3.6, 5].map((k) => () => {
      const c = { x: mid.x + out.x * k, y: mid.y + out.y * k };
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(6.4);
      const w = doc.getTextWidth(tag);
      return { box: { x0: c.x - w / 2 - 0.4, y0: c.y - 2.2, x1: c.x + w / 2 + 0.4, y1: c.y + 1 }, draw: () => haloText(doc, tag, c.x, c.y + 0.4, { size: 6.4, bold: true, align: 'center', halo: 0.9 }) };
    });
    field.place(cands, { lines: false });
    schedule.push({ tag, bearing: d.bearing, length: d.length });
  }
  // One setback label per edge kind, on its longest edge.
  const sbSize = 7;
  for (const kind of ['front', 'secondaryFront', 'side', 'rear']) {
    const es = edges.filter((e) => e.kind === kind && requiredFor(kind, lot.setbacks) != null);
    if (!es.length) continue;
    const e = es.reduce((a, b) => (G.dist(b.a, b.b) > G.dist(a.a, a.b) ? b : a));
    const req = requiredFor(kind, lot.setbacks);
    const txt = `${req.toFixed(2)} SB`;
    const inn = inward(e.index);
    const paper = (req * 1000) / scale;
    const dirS = G.norm(G.sub(S(e.b), S(e.a)));
    for (const [pass, f] of [0, 1].flatMap((ps) => [0.5, 0.25, 0.75, 0.15, 0.85].map((ff) => [ps, ff]))) {
      const p0 = G.lerp(e.a, e.b, f);
      const p1 = G.add(p0, G.mul(inn, req * 1000));
      if (paper < 8) {
        const probe = alongLabel(doc, txt, S(p0), dirS, 0, { size: sbSize });
        const gap = paper + 0.9;
        const off = G.dot(probe.up, inn) > 0 ? gap : -(gap + sbSize * 0.3528);
        const l = alongLabel(doc, txt, S(p0), dirS, off, { size: sbSize, colour: [90, 94, 102], halo: 0.9 });
        if (field.free(l.box, pass === 0 ? { soft: false, lines: true } : { lines: false })) { l.draw(); field.addBox(l.box); break; }
      } else {
        const a = S(p0);
        const b = S(p1);
        if (!field.free(boxOfPts([a, b], 1.2), { soft: false, lines: true, ignoreSegs: field.segs.filter((sg) => sg.soft) })) continue;
        const box = dimLine(doc, a, b, txt, { colour: [90, 94, 102], size: sbSize, textSide: 1, field });
        if (box) field.addBox(box);
        field.addSeg(a, b);
        break;
      }
    }
  }

  // One perpendicular clearance per edge kind at the tightest point. Dropped when it equals the setback (the label says it); an
  // encroachment is red and carries no minus sign.
  const clearDims = [];
  if (floor) {
    // Floor layout: the house to every boundary, at the nearest corner, perpendicular to the edge.
    for (const row of edgeClearances(hullPoly, lot.boundary)) {
      const a = S(row.from);
      const b = S(row.to);
      if (lenOf(a, b) < 2 || !inVP(a) || !inVP(b)) continue;
      const box = dimLine(doc, a, b, (row.d / 1000).toFixed(2), { colour: PEN.ink, size: 7, textSide: -1, field });
      if (box) field.addBox(box);
      field.addSeg(a, b);
      clearDims.push(row);
    }
  }
  for (const row of floor ? [] : Object.values(cl.byKind || {})) {
    if (!row?.from || !row?.to) continue;
    const a = S(row.from);
    const b = S(row.to);
    if (lenOf(a, b) < 4) continue;
    if (row.requiredM != null && Math.abs(row.clearanceM - row.requiredM) < 0.005) continue;
    const over = row.status === 'outside';
    const box = dimLine(doc, a, b, Math.abs(row.clearanceM).toFixed(2), { colour: PEN.ink, size: 7, textSide: -1, field });
    if (box) field.addBox(box);
    field.addSeg(a, b);
    clearDims.push(row);
  }

  regRing(field, lot.boundary.map(S));

  // Road labels, once per chain, on the stretches that run off to either side of the lot.
  const lineLabels = (chain, key, text, { size = 7.2, bold = false, offset = null, colour = [70, 74, 82] } = {}) => {
    const L = chain.lines[key].map(S);
    const segs = [[L[0], L[1]], [L.at(-1), L.at(-2)]];
    const h = size * 0.3528;
    const cands = [];
    for (const [p, q] of segs) {
      const c = clipSegment(p, q, VP);
      if (!c || lenOf(c[0], c[1]) < 18) continue;
      const dir = G.norm(G.sub(c[1], c[0]));
      for (const f of [0.5, 0.3, 0.7, 0.2, 0.8]) cands.push(() => alongLabel(doc, text, G.lerp(c[0], c[1], f), dir, offset ?? -h / 2, { size, bold, colour, halo: 0.9 }));
    }
    field.place(cands, { lines: false });
  };
  for (const chain of view.roads) {
    lineLabels(chain, 'footpathNear', 'FOOTPATH');
    lineLabels(chain, 'kerb', 'VERGE', { offset: -3.6 });
    lineLabels(chain, 'kerb', 'KERB AND GUTTER');
    lineLabels(chain, 'centreline', (roadName || 'EXISTING ROAD').toUpperCase(), { size: 9.5, bold: true, offset: 2.6, colour: PEN.ink });
    const L = chain.lines.centreline.map(S);
    for (const [p, q] of [[L.at(-1), L.at(-2)], [L[0], L[1]]]) {
      const c = clipSegment(p, q, VP);
      if (!c) continue;
      const dir = G.norm(G.sub(c[1], c[0]));
      const at = { x: c[0].x + dir.x * 6, y: c[0].y + dir.y * 6 };
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(8);
      doc.setTextColor(...PEN.phantom);
      doc.text('CL', at.x, at.y - 1.2, { align: 'center' });
      field.addBox({ x0: at.x - 3, y0: at.y - 4, x1: at.x + 3, y1: at.y });
      break;
    }
  }

  // Driveway label.
  for (const { dw: d, centre: driveCentre } of driveCentres) {
    if (!(driveCentre.length > 1)) continue;
    const cands = [];
    for (const f of [0.5, 0.35, 0.65, 0.25]) {
      const i = Math.min(driveCentre.length - 2, Math.floor(f * (driveCentre.length - 1)));
      const p = driveCentre[i];
      const q = driveCentre[i + 1];
      if (lenOf(p, q) < 0.01 || !inVP(p) || !inVP(q)) continue;
      cands.push(() => alongLabel(doc, d.manual ? `${SHEET_LABEL[d.material] || 'CONC.'} DRIVEWAY` : 'CONC. DRIVEWAY', G.lerp(p, q, 0.5), G.norm(G.sub(q, p)), -6.8 * 0.3528 / 2, { size: 6.8, colour: [70, 74, 82], halo: 0.9 }));
    }
    field.place(cands, { lines: false });
  }
  for (const { c, n } of neighbourLabels) {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7);
    const w = Math.max(doc.getTextWidth(`LOT ${n.lotNumber || ''}`), doc.getTextWidth(String(n.planLabel || ''))) + 1;
    const box = { x0: c.x - w / 2, y0: c.y - 3.2, x1: c.x + w / 2, y1: c.y + 3 };
    if (!field.free(box, { lines: false })) continue;
    doc.setTextColor(...GREYLINE);
    const nt = (t, yy) => (ground0 ? haloText(doc, t, c.x, yy, { size: 7, colour: GREYLINE, align: 'center', halo: 1 }) : doc.text(t, c.x, yy, { align: 'center' }));
    if (n.lotNumber) nt(`LOT ${n.lotNumber}`, c.y - 0.6);
    if (n.planLabel) nt(String(n.planLabel), c.y + 2.2);
    field.addBox(box);
  }

  // Lot label, the largest type that fits the clear space (not over walls, dimensions, the driveway or other labels).
  const lb = lotLabelLines(lot);
  const first = lb.first || (lot.proposed ? 'PROPOSED LOT' : 'LOT');
  const areaTxt = `${Math.round(lotAreaM2Of(lot) || lot.areaM2 || 0).toLocaleString('en-AU')} m²`;
  const polyS = lot.boundary.map(S);
  const lbb = G.bbox(polyS);
  const hb = hullPoly.length ? G.bbox(hullPoly.map(S)) : null;
  const sizes = [[13, 8, 9.5], [11, 7.2, 8.5], [9, 6.4, 7.5], [7.5, 5.6, 6.5]];
  const cands = [];
  for (let x = lbb.minX; x <= lbb.maxX; x += 3) {
    for (let y = lbb.minY; y <= lbb.maxY; y += 3) {
      const p = { x, y };
      if (!G.pointInPolygon(p, polyS)) continue;
      const hd = hb ? Math.hypot(Math.max(hb.minX - x, 0, x - hb.maxX), Math.max(hb.minY - y, 0, y - hb.maxY)) : 100;
      const ed = Math.min(...polyS.map((q, i) => G.projectToSegment(p, q, polyS[(i + 1) % polyS.length]).d));
      cands.push({ x, y, score: Math.min(hd, 40) + 0.5 * Math.min(ed, 40) });
    }
  }
  cands.sort((a, b) => b.score - a.score);
  let lotPlaced = false;
  for (const [s1, s2, s3, strict] of [...sizes.map((z) => [...z, true]), ...sizes.map((z) => [...z, false])]) {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(s1);
    let w = doc.getTextWidth(first);
    doc.setFontSize(s2);
    if (lb.second) w = Math.max(w, doc.getTextWidth(lb.second));
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(s3);
    w = Math.max(w, doc.getTextWidth(areaTxt)) + 2;
    const h = s1 * 0.3528 + (lb.second ? s2 * 0.3528 + 2 : 0) + s3 * 0.3528 + 4;
    for (const c of cands) {
      const box = { x0: c.x - w / 2, y0: c.y - h / 2, x1: c.x + w / 2, y1: c.y + h / 2 };
      if (![[box.x0, box.y0], [box.x1, box.y0], [box.x1, box.y1], [box.x0, box.y1]].every(([x, y]) => G.pointInPolygon({ x, y }, polyS))) continue;
      if (!field.free(box, { soft: strict })) continue;
      let y = box.y0 + 2 + s1 * 0.3528 * 0.9;
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(s1);
      doc.setTextColor(...PEN.ink);
      const ht = (t, yy, sz, bold) => (ground0 ? haloText(doc, t, c.x, yy, { size: sz, bold, align: 'center', halo: 1.1 }) : doc.text(t, c.x, yy, { align: 'center' }));
      ht(first, y, s1, true);
      if (lb.second) { y += s2 * 0.3528 + 1.6; doc.setFontSize(s2); ht(lb.second, y, s2, true); }
      y += s3 * 0.3528 + 1.8;
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(s3);
      ht(areaTxt, y, s3, false);
      field.addBox(box);
      lotPlaced = true;
      break;
    }
    if (lotPlaced) break;
  }
  if (!lotPlaced && cands[0]) {
    const [s1, , s3] = sizes.at(-1);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(s1);
    doc.setTextColor(...PEN.ink);
    doc.text(first, cands[0].x, cands[0].y, { align: 'center' });
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(s3);
    doc.text(areaTxt, cands[0].x, cands[0].y + 4, { align: 'center' });
  }

  // Ground levels: FFL tag, spot levels at the lot and house corners, then RL labels along the contours in the space that is left, then the
  // contour strokes (with gaps at every label, the house and the paving) moved back under the linework.
  const spots = ground0 ? outwardSpots(cornersOf(lot.boundary), S) : [];
  if (ground0 && hullPoly.length) spots.push(...outwardSpots(houseCorners(hullPoly), S));
  const masks = [];
  if (hullPoly.length) masks.push(hullPoly.map(S));
  for (const d of dws) for (const poly of [d.polygon, d.crossover?.polygon].filter(Boolean)) masks.push(poly.map(S));
  for (const e of extraWays(project)) for (const pc of e.geom.pieces) masks.push(pc.ring.map(S));
  const reserve = hullPoly.length ? [(() => { const hb = G.bbox(hullPoly.map(S)); return { x0: hb.minX, y0: hb.minY, x1: hb.maxX, y1: hb.maxY, nomask: true }; })()] : [];
  const ffl = hullPoly.length ? [{ poly: hullPoly.map(S), text: fflText(levels, levels.fflOf(hullPoly)) }] : [];
  const gl = drawGroundLayer(doc, { lot, levels, S, Si: view.Ti, rect: VP, field, masks, spots, ffl, reserve, mark: gmark });
  // Substituted levels (no 1 m LiDAR) are stated on the lot itself, in black, just below the lot.
  const lsrc = levelsSource(lot);
  if (lsrc?.label && lot.boundary?.length >= 3) {
    const lb = G.bbox(lot.boundary.map(S));
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(6.5);
    doc.setTextColor(0, 0, 0);
    const tw = doc.getTextWidth(lsrc.label);
    // The statement goes in the first clear spot (never over a bearing, the driveway label, a dimension or another label), on every sheet: below the
    // lot first, then above it, then shifted along; inside the frame throughout.
    const cx0 = (lb.minX + lb.maxX) / 2;
    const shifts = [0, -0.25, 0.25, -0.5, 0.5].map((f) => f * Math.max(40, lb.maxX - lb.minX));
    const rows = [...[5, 9, 13, 17, 21].map((d) => lb.maxY + d), ...[4, 8, 12].map((d) => lb.minY - d)].filter((y) => y > VP.y0 + 3 && y < VP.y1 - 2);
    let spotL = null;
    for (const y of rows) {
      for (const sh of shifts) {
        const x = Math.min(VP.x1 - tw / 2 - 2, Math.max(VP.x0 + tw / 2 + 2, cx0 + sh));
        if (field.free({ x0: x - tw / 2 - 0.5, y0: y - 3.2, x1: x + tw / 2 + 0.5, y1: y + 1.2 }, { soft: false, lines: false })) { spotL = { x, y }; break; }
      }
      if (spotL) break;
    }
    if (!spotL) spotL = { x: Math.min(VP.x1 - tw / 2 - 2, Math.max(VP.x0 + tw / 2 + 2, cx0)), y: Math.min(lb.maxY + 5, VP.y1 - 3) };
    field.addBox({ x0: spotL.x - tw / 2 - 0.5, y0: spotL.y - 3.2, x1: spotL.x + tw / 2 + 0.5, y1: spotL.y + 1.2 });
    haloText(doc, lsrc.label, spotL.x, spotL.y, { size: 6.5, bold: true, colour: [0, 0, 0], align: 'center', halo: 0.9 });
  }

  // Enlarged house at 1:200 when the plan is too small to read the house (scale above 1:500).
  if (scale > (floor ? 300 : 500) && hullPoly.length) {
    const hbm = G.bbox(hullPoly.map(view.rot));
    let k = 200;
    let w = 0;
    let h = 0;
    let spot = null;
    for (const kk of floor ? [100, 150, 200, 250, 300] : [200, 250, 300, 400]) {
      k = kk;
      w = hbm.w / k + 8;
      h = hbm.h / k + 12;
      const spots = [{ x: VP.x0 + 4, y: VP.y0 + 4 }, { x: VP.x1 - w - 4, y: VP.y0 + 4 }, { x: VP.x0 + 4, y: VP.y1 - h - 4 }, { x: VP.x1 - w - 4, y: VP.y1 - h - 4 }];
      for (let gy = VP.y0 + 4; gy + h <= VP.y1 - 4; gy += 5) for (let gx = VP.x0 + 4; gx + w <= VP.x1 - 4; gx += 5) spots.push({ x: gx, y: gy });
      spot = spots.find((q) => field.free({ x0: q.x, y0: q.y, x1: q.x + w, y1: q.y + h }, { soft: false }));
      if (spot) break;
    }
    if (!spot) { k = floor ? 200 : 200; w = hbm.w / k + 8; h = hbm.h / k + 12; spot = { x: VP.x1 - w - 4, y: VP.y0 + 4 }; }
    doc.setFillColor(255, 255, 255);
    doc.setDrawColor(...PEN.ink);
    doc.setLineWidth(0.3);
    doc.rect(spot.x, spot.y, w, h, 'FD');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(6.8);
    doc.setTextColor(...PEN.ink);
    doc.text(`HOUSE AT 1:${k}`, spot.x + 3, spot.y + 5);
    const T2 = (p) => { const r = view.rot(p); return { x: spot.x + 4 + (r.x - hbm.minX) / k, y: spot.y + 8 + (r.y - hbm.minY) / k }; };
    doc.setFillColor(238, 241, 246);
    for (const r of ground.rooms.filter((q) => q.status !== 'demolish' && (!q.outdoor || q.roofed) && q.polygon?.length >= 3)) {
      const sp = r.polygon.map(T2);
      doc.lines(sp.slice(1).map((p, i) => [p.x - sp[i].x, p.y - sp[i].y]), sp[0].x, sp[0].y, [1, 1], 'F', true);
    }
    planGeometry(doc, { level: ground, shapes, scale: k }, T2, false, null);
    if (floor) drawRoomLabels(doc, { content: { level: ground, shapes, dims: [] }, T: T2, catalogue: null, bounds: { x0: spot.x, y0: spot.y, x1: spot.x + w, y1: spot.y + h }, extra: [{ x0: spot.x, y0: spot.y, x1: spot.x + w, y1: spot.y + 7 }] });
    field.addBox({ x0: spot.x, y0: spot.y, x1: spot.x + w, y1: spot.y + h });
  }

  // Rooms that only fit a numbered tag are listed in a small boxed schedule in the clearest spot of the sheet.
  if (roomRows.length) {
    const rh = 3.3;
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(6.4);
    const wText = Math.max(...roomRows.map((q) => doc.getTextWidth(`${q.n}   ${q.name}   ${q.area || ''}`)));
    const bw = Math.max(wText + 8, 34);
    const bh = 6 + roomRows.length * rh;
    const spots = [];
    for (let gy = VP.y0 + 3; gy + bh <= VP.y1 - 3; gy += 4) for (let gx = VP.x0 + 3; gx + bw <= VP.x1 - 3; gx += 4) spots.push({ x: gx, y: gy });
    const sp = spots.find((q) => field.free({ x0: q.x, y0: q.y, x1: q.x + bw, y1: q.y + bh }, { soft: false })) || spots.find((q) => field.free({ x0: q.x, y0: q.y, x1: q.x + bw, y1: q.y + bh }, { lines: false }));
    if (sp) {
      doc.setFillColor(255, 255, 255);
      doc.setDrawColor(...PEN.ink);
      doc.setLineWidth(0.25);
      doc.rect(sp.x, sp.y, bw, bh, 'FD');
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(6.6);
      doc.setTextColor(...PEN.ink);
      doc.text('ROOM SCHEDULE', sp.x + 2.5, sp.y + 4);
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(6.4);
      roomRows.forEach((q, i) => { const yy = sp.y + 4 + (i + 1) * rh; doc.text(String(q.n), sp.x + 2.5, yy); doc.text(q.name, sp.x + 7, yy); if (q.area) doc.text(q.area, sp.x + bw - 2.5, yy, { align: 'right' }); });
      field.addBox({ x0: sp.x, y0: sp.y, x1: sp.x + bw, y1: sp.y + bh });
    }
  }

  // North point in the emptiest corner of the viewport; scale bar in the band below it.
  const r = 15;
  const corners = [{ x: VP.x1 - r - 2, y: VP.y0 + r + 2 }, { x: VP.x0 + r + 2, y: VP.y0 + r + 2 }, { x: VP.x1 - r - 2, y: VP.y1 - r - 2 }, { x: VP.x0 + r + 2, y: VP.y1 - r - 2 }];
  const nc = corners.find((c) => field.free({ x0: c.x - r, y0: c.y - r, x1: c.x + r, y1: c.y + r }, { soft: false })) || corners.find((c) => field.free({ x0: c.x - r, y0: c.y - r, x1: c.x + r, y1: c.y + r }, { lines: false })) || corners[0];
  northPoint(doc, nc.x, nc.y, northDegOf(project, view));
  field.addBox({ x0: nc.x - r, y0: nc.y - r, x1: nc.x + r, y1: nc.y + r });
  doc.setDrawColor(...PEN.ink);
  const spec = scaleBar(doc, VP.x0 + 6, VP.y1 + 4.2, scale, scale);
  const barLen = (spec.segMetres * spec.parts * 1000) / scale;
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(7.5);
  doc.setTextColor(...PEN.ink);
  doc.text(`1:${scale} @ A3`, VP.x0 + 6 + barLen + 14, VP.y1 + 6.2);

  // Facts for the strip.
  const fp = groundFootprintM2(project);
  const sb = lot.setbacks || {};
  const m = (v) => (typeof v === 'number' ? v : v?.minM);
  const hb2 = hullPoly.length ? (() => { const o = ownSize(hullPoly, hullPoly.map((q, i) => ({ a: q, b: hullPoly[(i + 1) % hullPoly.length] }))); return { w: o.widthMm, h: o.depthMm }; })() : null; // the building's own size, not the bounding box of a turned plan
  const dimsLot = (() => {
    const f = primaryFront(edges);
    if (!f) return null;
    const n = inward(f.index);
    const ds = lot.boundary.map((p) => G.dot(G.sub(p, f.a), n));
    return { frontage: G.dist(f.a, f.b) / 1000, depth: (Math.max(...ds) - Math.min(...ds)) / 1000 };
  })();
  const ti = typeInfoOf(project);
  const kv = [
    ['Lot area', areaTxt],
    dimsLot ? ['Frontage / depth', `${dimsLot.frontage.toFixed(2)} / ${dimsLot.depth.toFixed(2)} m`] : null,
    ['House footprint', hb2 ? `${(hb2.w / 1000).toFixed(1)} x ${(hb2.h / 1000).toFixed(1)} m` : 'n/a'],
    ['Site coverage', lotAreaM2Of(lot) ? `${((fp / lotAreaM2Of(lot)) * 100).toFixed(1)} %` : 'n/a'],
    ['Setbacks F / S / R', [m(sb.front), m(sb.side), m(sb.rear)].map((v) => (typeof v === 'number' ? v.toFixed(2) : 'n/a')).join(' / ') + ' m'],
    gl.interval && gl.stroked ? ['Contours', intervalText(gl.interval)] : null,
    ...(lsrc?.kv || []),
    ground0 ? null : ['Ground levels', 'None for this lot'],
    ['Setback check', cl.status === 'ok' ? 'Inside setbacks (indicative)' : cl.status === 'breach' ? 'Outside setbacks (indicative)' : 'Not checked, no council rule loaded'],
    ti.notes.limitLine ? ['Floor area limit', `${ti.notes.limitLine}${ti.checks.some((c) => c.kind === 'floorArea') ? ', not met' : ti.checks.some((c) => c.kind === 'approvalFloorArea') ? ', approval needed' : ''}${(ti.rows || []).find((r) => r.key === 'floorArea') ? `. Measured ${(ti.rows || []).find((r) => r.key === 'floorArea').measuredText}, ${(ti.rows || []).find((r) => r.key === 'floorArea').resultText}` : ''}`] : null,
    ...(ti.rows || []).filter((r) => r.key !== 'floorArea').map((r) => [r.label, `${r.limitText}. Measured ${r.measuredText}, ${r.resultText}`]), // distance from the house, lot size and height: the figure, the measured value and the result
  ].filter(Boolean);
  const pavedSum = pavedSummary(project);
  const blocks = [legendBlock({ contours: gl.legend, paved: pavedSum.byMaterial, extra: overlayLegendItems(lot), ...drawnContext(lot), encroach: cl.status === 'breach', existing: exb.length > 0, drivesOff: drivewaysOff(project) })];
  if (schedule.length) blocks.push(scheduleBlock(schedule));
  const notes = ['Boundaries from the cadastre (DCDB), subject to survey.', 'Bearings are grid bearings. Lengths are in metres.', 'Setback lines and dimensions are indicative.', ...(drivewaysOff(project) ? [] : ['Driveway and crossover are typical values.'])];
  if (ti.notes.sourceLine || lot?.setbacks?.ruleSourceText) notes.push(`Rule source: ${[lot?.setbacks?.ruleSourceText, ti.notes.sourceLine].filter(Boolean).join(' ')}`);
  notes.push(...ti.notes.notes);
  { const cp = commonPropertyInfo(lot); const st = strataLotInfo(lot); if (cp) notes.push(cp.message); else if (st) notes.push(st.message); } // a strata lot or common property: the note stays on the sheet, not only a toast
  if (floor) notes.push('Ground floor layout shown. Boundary distances are the shortest, in metres.');
  notes.push(ground0 ? gl.note : `No ground levels for this lot.${hullPoly.length ? ' Floor level is on an assumed datum.' : ''}`);
  if (overlayLegendItems(lot).length) notes.push('Site constraint overlays are indicative, from open government mapping. Check with council.', ...creditLines(legendEntries(lot)));
  if (schedule.length) notes.push('Edges too short to label are tagged E and listed in the boundary schedule.');
  { const gl = gradingLinesOf(project); if (gl.length) notes.push(gl[0], ...gl.slice(1).filter((t) => /steeper|retaining|towards/.test(t)).slice(0, 2)); } // indicative cut and fill, and any grade line over typical guidance
  void clean;
  return { scale, scaleLabel: `1:${scale} @ A3`, kv, blocks, notes, clearance: cl, tooBig, ground: gl, legendContours: gl.legend, groundNote: ground0 ? gl.note : 'No ground levels for this lot.' };
}
