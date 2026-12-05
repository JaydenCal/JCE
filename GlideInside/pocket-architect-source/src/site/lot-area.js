// The one lot area for the whole app: the lot card, the Check step, the 3D label, the plan set cover and every sheet read this.
// Order: the title (registered plan) area when it agrees with the drawn lot to 10 percent (or is larger, because the loaded outline is only
// part of the lot), else the area of the drawn polygon, else the stored cadastre area. A registered figure in hectares is recognised.
// Pure, no DOM. (Before this, the lot card read lot.areaM2 and the PDF cover read it too, while the sheets read the registered area: 869 against 862 m2.)

import * as G from '../model/geometry.js';

/** Area of the lot polygon in m2 from the ring (plan mm) less holes, or null. */
export function polygonAreaM2(lot) {
  if (!lot?.boundary || lot.boundary.length < 3) return null;
  let a = G.polygonArea(lot.boundary);
  for (const h of lot.holes || []) if (h?.length > 2) a -= G.polygonArea(h);
  for (const part of lot.parts || []) { // further parts of a multipart lot: the lot area is the sum of every part
    if (part?.ring?.length > 2) a += G.polygonArea(part.ring);
    for (const h of part?.holes || []) if (h?.length > 2) a -= G.polygonArea(h);
  }
  return a > 0 ? a / 1e6 : null;
}

/**
 * { m2, source: 'registered' | 'cadastre' | 'none', polygonM2, registeredM2?, partial? }.
 * 'registered' is the title area; 'cadastre' is the area computed from the mapped polygon.
 */
export function siteAreaOf(lot) {
  const poly = polygonAreaM2(lot);
  const near = (a, b) => a > 0 && b > 0 && Math.abs(a - b) / b <= 0.1;
  let reg = Number(lot?.registeredAreaM2) || 0;
  if (poly && reg && !near(reg, poly) && near(reg * 10000, poly)) reg *= 10000;
  if (poly) {
    if (reg && (near(reg, poly) || reg > poly * 1.1)) return { m2: reg, source: 'registered', polygonM2: poly, partial: !near(reg, poly) };
    return { m2: poly, source: 'cadastre', polygonM2: poly, registeredM2: reg || null };
  }
  const stored = Number(lot?.areaM2) || 0;
  if (reg) return { m2: reg, source: 'registered', polygonM2: null };
  return stored ? { m2: stored, source: 'cadastre', polygonM2: null } : { m2: 0, source: 'none', polygonM2: null };
}

/** The lot area in m2 (one figure everywhere), or null. */
export function lotAreaM2Of(lot) {
  const a = siteAreaOf(lot);
  return a.m2 > 0 ? a.m2 : null;
}

/** "Title area" or "Computed from the boundary", for labelling the figure. */
export function lotAreaLabel(lot) {
  const a = siteAreaOf(lot);
  return a.source === 'registered' ? 'Title area' : a.m2 > 0 ? 'Computed from the boundary' : '';
}

/** "869 m2" below 1 ha, "1.20 ha" above (the figure only). */
export function fmtLotArea(m2) {
  const v = Number(m2) || 0;
  return v > 10000 ? `${(v / 10000).toFixed(2)} ha` : `${Math.round(v).toLocaleString('en-AU')} m²`;
}
