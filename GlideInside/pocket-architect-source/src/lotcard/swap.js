// Change the design placed on the lot (the lot card carousel). The previous design is cleared and the new one goes in with the same
// auto placement as the portal's first placement (src/portal/auto-place.js): garage to the street, centred on the frontage behind
// the front setback, inside the envelope where it can. One undo step. The lot, the colour scheme and the title block stay.

import { placeHouse, defaultPose } from '../portal/place-house.js';
import { autoPose } from '../portal/auto-place.js';
import { lotOf, rotateHouse, translateHouse, houseCentre } from '../model/placement.js';
import { buildingTypeOf } from '../site/building-type-of.js';
import { fitRearBuilding } from '../site/fit-rear.js';
import { existingBuildingsOf } from '../site/existing-buildings.js';
import { settleSiteItems } from '../site/site-items.js';
import { fitPlan, marginIn, buildableArea } from '../site/fit-advice.js';
import { buildingHull } from '../site/lotplan.js';
import { followHouseName } from './house-name.js';
import * as G from '../model/geometry.js';

/**
 * When the garage to the street pose does not fit, the house turned to suit the lot (parallel to a side boundary on a skewed or tapering
 * lot) often does. Returns the pose for placeHouse with `turnedDeg`, or null when no turn fits. Same search as the fit card's Auto fit.
 */
export function turnedPose(base, house, pose) {
  if (existingBuildingsOf(base).length) return null; // an off square turn is not tried beside an existing building: it stays square to the street
  try {
    const scratch = structuredClone(base);
    placeHouse(scratch, house, pose);
    const plan = fitPlan(scratch);
    if (!plan?.auto?.fits) return null;
    const hull = buildingHull(scratch);
    const c = G.polygonCentroid(hull);
    const at = G.rotatePoint({ x: pose.x, y: pose.y }, c, plan.auto.deg);
    const rot = (((pose.rotation || 0) + plan.auto.deg + 540) % 360) - 180;
    const next = { ...pose, x: Math.round(at.x + plan.auto.dx), y: Math.round(at.y + plan.auto.dy), rotation: Math.round(rot * 10) / 10 };
    // Check the pose as placeHouse will make it (rounding included).
    const check = structuredClone(base);
    placeHouse(check, house, next);
    const area = buildableArea(check);
    if (!area?.polygon || marginIn(buildingHull(check), area.polygon) < 0) return null;
    return { pose: next, turnedDeg: plan.auto.deg };
  } catch { return null; }
}

/** The pose a design would take on this project's lot (same rules as autoPose, with defaultPose when there is no lot). */
export function poseFor(project, house) {
  const base = structuredClone(project);
  base.levels = base.levels.map((l) => ({ ...l, walls: [], openings: [], rooms: [], furniture: [], stairs: [] }));
  base.site = { ...(base.site || {}), tanks: [] };
  if (lotOf(base)) {
    const a = autoPose(base, house);
    if (a.pose && (a.tooBig || a.fits === false)) {
      const t = turnedPose(base, house, a.pose);
      if (t) return { pose: t.pose, fits: true, tooBig: false, turnedDeg: t.turnedDeg };
    }
    if (a.pose) return { pose: a.pose, fits: a.fits, tooBig: !!a.tooBig };
  }
  return { pose: defaultPose(base, house), fits: null, tooBig: false };
}

/**
 * swapHouse(store, house, { id, name }) replaces what is on the lot with `house` (a project JSON). Returns { fits, tooBig } where fits is
 * true, false or null (unknown) as autoPose reports it and tooBig is true when no position or turn fits the setbacks.
 */
export function swapHouse(store, house, { id = null, name = '' } = {}) {
  const h = structuredClone(house);
  h.name = name || h.name || 'House';
  const { pose, fits, tooBig, turnedDeg = 0 } = poseFor(store.project, h);
  store.apply('Change house design', (p) => {
    const oldNames = [p.name, p.placedHouse?.name];
    p.levels = [];
    p.site.tanks = [];
    placeHouse(p, h, pose);
    settleSiteItems(p);
    // The design name follows the chosen home (top bar, saved file, DXF and title block), unless the person typed their own name.
    followHouseName(p, h.name, oldNames);
    p.placedHouse = tooBig ? { id, name: h.name, tooBig: true } : { id, name: h.name };
    if (turnedDeg) p.placedHouse.turnedToFit = Math.round(turnedDeg); // turned off square to the street so it fits this lot
    // A granny flat or a shed goes in the rear yard, behind the main house, by the rules for its own type (site/fit-rear.js)
    try {
      if (buildingTypeOf(p) !== 'dwelling') {
        const f = fitRearBuilding(p);
        if (f.ok && f.fits) {
          if (f.rotateDeg) rotateHouse(p, f.rotateDeg, houseCentre(p));
          translateHouse(p, f.dx, f.dy);
          settleSiteItems(p);
          delete p.placedHouse.tooBig;
          p.placedHouse.rearYard = true;
        } else if (f.ok && f.largestRect) {
          // Nothing this size fits behind the house: it still goes in the clear space behind the house (never the front yard or over the existing
          // house, where the street pose would leave it) and the card reads "Too big for this block".
          const box = buildingHull(p);
          if (box.length >= 3) {
            const c = G.polygonCentroid(box);
            const lot = lotOf(p);
            const front = lot.frontEdges?.length ? { a: lot.boundary[lot.frontEdges[0]], b: lot.boundary[(lot.frontEdges[0] + 1) % lot.boundary.length] } : null;
            if (front) {
              const L = Math.hypot(front.b.x - front.a.x, front.b.y - front.a.y) || 1;
              const u = { x: (front.b.x - front.a.x) / L, y: (front.b.y - front.a.y) / L };
              let v = { x: -u.y, y: u.x };
              const cc = G.polygonCentroid(lot.boundary);
              if ((cc.x - front.a.x) * v.x + (cc.y - front.a.y) * v.y < 0) v = { x: -v.x, y: -v.y };
              const r = f.largestRect;
              const tu = r.uMm + r.widthMm / 2; const tv = r.vMm + r.depthMm / 2;
              const target = { x: front.a.x + tu * u.x + tv * v.x, y: front.a.y + tu * u.y + tv * v.y };
              translateHouse(p, Math.round(target.x - c.x), Math.round(target.y - c.y));
              settleSiteItems(p);
              p.placedHouse.tooBig = true;
            }
          }
        }
      }
    } catch { /* the pose from autoPose stands */ }
  });
  const first = [...store.project.levels].sort((a, b) => a.elevation - b.elevation)[0];
  if (first) store.setUI({ activeLevelId: first.id, selection: null });
  return { fits, tooBig, turnedDeg };
}
