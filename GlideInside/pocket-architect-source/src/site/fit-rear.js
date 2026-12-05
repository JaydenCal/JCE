// Granny flat and shed placement and checks on a project. Wraps granny-placement.js (pure geometry) with the project model.
//
//   fitRearBuilding(project, { designs })   -> the result fitHouse returns: { ok, fits, rotateDeg, dx, dy, message } or a nothing fits answer
//   typeChecks(project)                     -> { buildingType, limits, checks, popups, notes } for the Check step, the popups and the plan set
//
// A dwelling is never handled here (fitHouse keeps its own search for it).

import * as G from '../model/geometry.js';
import { lotOf, classifyEdges, primaryFront, houseCentre, rotateHouse } from '../model/placement.js';
import { buildingHull, orientedBox } from './lotplan.js';
import { existingBuildingsOf } from './existing-buildings.js';
import { planRearPlacement, polyDistance, largestDesignThatFits, DEFAULT_SEPARATION_MM } from './granny-placement.js';
import { buildingTypeOf } from './building-type-of.js';
import { limitChecks, planSetNotes, typeWord, limitRows } from './building-type.js';
import { lotAreaM2Of } from './lot-area.js';
import { lotChecks } from './lot-checks.js';
import { defaultEnvelope } from './default-setbacks.js';

/** Floor area in m2 of the enclosed ground floor rooms (decks, patios, carports and garages are not counted), as granny-sizes.js floorAreaM2. */
export function floorAreaM2(project) {
  const ground = [...(project?.levels || [])].sort((a, b) => (a.elevation || 0) - (b.elevation || 0))[0];
  return ((ground?.rooms || []).filter((r) => Array.isArray(r.polygon) && r.polygon.length >= 3 && r.status !== 'demolish' && !r.outdoor && !['garage', 'carport'].includes(r.type))
    .reduce((s, r) => s + G.polygonArea(r.polygon), 0)) / 1e6;
}

const rect = (poly) => poly.map((p) => ({ x: p.x, y: p.y }));
const area = (poly) => Math.abs(G.signedArea(poly));

/** The main house: the largest existing building. Everything else existing is an obstacle. */
export function mainHouseOf(project) {
  const list = existingBuildingsOf(project);
  if (!list.length) return { house: null, others: [] };
  const sorted = [...list].sort((a, b) => area(b.poly) - area(a.poly));
  return { house: sorted[0].poly, others: sorted.slice(1).map((e) => e.poly) };
}

const limitsOf = (project) => project?.site?.lot?.setbacks?.limits || project?.site?.lot?.typeLimits || null;

/** Angle in degrees (-90..90) to turn direction `from` so that it lies along direction `to` (a long axis has no head or tail). */
function turnBetween(from, to) {
  const a = Math.atan2(from.y, from.x); const b = Math.atan2(to.y, to.x);
  let d = ((b - a) * 180) / Math.PI;
  d = ((d % 180) + 270) % 180 - 90; // into -90..90
  return Math.round(d * 10) / 10;
}

export function fitRearBuilding(project, { designs = null } = {}) {
  const bt = buildingTypeOf(project);
  const lot = lotOf(project);
  if (!lot) return { ok: false, reason: 'no_lot', message: 'No lot is loaded for this design.' };
  const hull = buildingHull(project);
  if (hull.length < 3) return { ok: false, reason: 'no_building', message: 'There is no building on the plan to position.' };
  // No council envelope yet: the default indicative envelope keeps the building inside the lot, and the main house position still keeps it behind the house.
  const envelope = Array.isArray(lot.envelope) && lot.envelope.length >= 3 ? lot.envelope : defaultEnvelope(lot);
  if (!Array.isArray(envelope) || envelope.length < 3) return { ok: false, reason: 'setbacks_not_loaded', message: 'The setbacks are not loaded for this lot, so the spot cannot be worked out.' };
  const front = primaryFront(classifyEdges(lot)) || classifyEdges(lot).find((e) => e.kind === 'secondaryFront');
  if (!front) return { ok: false, reason: 'no_frontage', message: 'The street frontage is not set for this lot.' };
  const box = orientedBox(hull);
  const limits = limitsOf(project);
  const { house, others } = mainHouseOf(project);
  const res = planRearPlacement({
    boundary: lot.boundary, envelope, frontEdge: { a: front.a, b: front.b }, house, obstacles: others,
    widthMm: box.w, depthMm: box.d, separationMm: limits?.separationM != null ? limits.separationM * 1000 : DEFAULT_SEPARATION_MM,
    maxDistanceFromHouseMm: limits?.maxDistanceFromHouseM != null ? limits.maxDistanceFromHouseM * 1000 : null, floorAreaMaxM2: limits?.floorAreaMaxM2 ?? null,
  });
  if (!res.ok) return { ok: false, reason: res.reason, message: 'The spot cannot be worked out for this lot.' };
  const word = typeWord(bt);
  if (!res.fits) {
    const offer = [];
    if (res.largestRect) {
      const near = Array.isArray(designs) ? largestDesignThatFits(designs.map(designDims).filter(Boolean), res.largestRect, limits?.floorAreaMaxM2 ?? null) : null;
      if (near) offer.push({ kind: 'design', id: near.id, name: near.name });
      if (res.customSizeMm) offer.push({ kind: 'custom', widthMm: res.customSizeMm.widthMm, depthMm: res.customSizeMm.depthMm });
    }
    return { ok: true, fits: false, shortfalls: [], reason: res.reason, largestRect: res.largestRect, customSizeMm: res.customSizeMm, offers: offer, message: `${res.message} Use a smaller ${word} or a custom size.` };
  }
  // turn the building so its long side runs along the target axis, then move its centre to the spot
  const boxLong = box.w >= box.d ? box.u : box.v;
  const rot = turnBetween(boxLong, res.longAxis);
  const t = structuredClone(project);
  if (rot) rotateHouse(t, rot, houseCentre(t));
  const box2 = orientedBox(buildingHull(t));
  const dx = Math.round(res.centre.x - box2.centre.x); const dy = Math.round(res.centre.y - box2.centre.y);
  const dist = res.distanceFromHouseMm != null ? ` ${(res.distanceFromHouseMm / 1000).toFixed(1)} m from the main house.` : '';
  return {
    ok: true, fits: true, rotateDeg: rot, dx, dy, polygon: res.polygon, distanceFromHouseMm: res.distanceFromHouseMm, distanceLimitExceeded: res.distanceLimitExceeded,
    message: `Moved the ${word} to the rear yard${rot ? ` and turned ${Math.abs(rot)} degrees` : ''}, behind the house and inside the setbacks for a ${word}.${dist}${res.distanceLimitExceeded ? ' It is further from the house than the limit allows, check with council.' : ''}`,
  };
}

function designDims(d) {
  const p = d && (d.project || d);
  try {
    const b = orientedBox(buildingHull(p));
    if (!b) return null;
    return { id: d.id, name: d.name || p.name, widthMm: b.w, depthMm: b.d, floorAreaM2: floorAreaM2(p) };
  } catch { return null; }
}

/** Limits and checks for the placed granny flat or shed. The popups: the guidance popup, the default cap, under 450 m2, and a limit not met. */
export function typeChecks(project) {
  const bt = buildingTypeOf(project);
  const limits = bt === 'dwelling' ? null : limitsOf(project);
  if (!limits) return { buildingType: bt, limits: null, checks: [], popups: [], rows: [], notes: { limitLine: '', sourceLine: '', notes: [] } };
  const lot = lotOf(project);
  const hull = buildingHull(project);
  const { house } = mainHouseOf(project);
  const actual = { floorAreaM2: floorAreaM2(project), lotAreaM2: lot ? lotAreaM2Of(lot) : null };
  if (house && hull.length >= 3) actual.distanceFromHouseM = polyDistance(rect(hull), rect(house)) / 1000;
  const lc = lot ? lotChecks(project) : { messages: [] };
  const source = lot?.setbacks?.ruleSourceText || lot?.setbacks?.basis || '';
  actual.setbackShortM = lc.messages.filter((m) => m.kind === 'envelope').map((m) => ({ side: m.text.replace(/^.* at the /, '').replace(/, check with council\.$/, ''), shortByM: m.shortByM, ruleName: source ? `${typeWord(bt)} setbacks, ${source.slice(0, 120)}` : '' }));
  const checks = limitChecks(limits, actual);
  const popups = [...limits.popups, ...checks.map((c) => ({ id: `limit-${c.kind}`, text: c.text, offers: c.offers }))];
  return { buildingType: bt, limits, checks, popups, notes: planSetNotes(limits, checks), rows: limitRows(limits, actual) };
}
