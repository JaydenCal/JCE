// Site area for the plan set: one figure for every sheet.
// The area is taken from the lot as drawn (the boundary ring less any holes), since that is what the sheets show; the registered plan
// area is used when the figure on file is the same lot, so a stored 789 m2 cannot sit on a 50 ha lot.

import { lotLabelLines } from '../../../site/lotplan.js';

export { polygonAreaM2, siteAreaOf } from '../../../site/lot-area.js';
import { siteAreaOf } from '../../../site/lot-area.js';

/** "789 m²" below 1 ha (10,000 m²), "50.93 ha" above. */
export function fmtArea(m2) {
  const v = Number(m2) || 0;
  if (v > 10000) return `${(v / 10000).toFixed(2)} ha`;
  return `${Math.round(v)} m²`;
}

/** The area text for the site facts: the figure and, where a registered area differs from the drawn lot, both. */
export function siteAreaText(lot) {
  const s = siteAreaOf(lot);
  if (!s.m2) return 'Not stated';
  if (s.partial) return `${fmtArea(s.m2)} (registered area; the cadastre outline loaded shows part of the lot)`;
  if (s.source === 'registered') return `${fmtArea(s.m2)} (registered, title area)`;
  const reg = s.registeredM2;
  return reg ? `${fmtArea(s.m2)} (computed from the boundary; title area ${fmtArea(reg)} differs)` : `${fmtArea(s.m2)} (computed from the boundary)`;
}

/** "LOT 3" and "DP 263990" for the sheets. A lot and DP the user typed in the title block wins; else the lot as loaded. */
export function lotIdLines(project, lot = project?.site?.lot) {
  const t = String(project?.titleBlock?.lotDp || '').replace(/\s+/g, ' ').trim();
  const m = /^lot\s*([0-9a-z]+)\s*(?:,|-)?\s*((?:sec(?:tion)?\.?\s*\w+\s*)?)((?:dp|sp|ps|cp|rp|sp)\s*\d+\w*)?$/i.exec(t);
  if (m) return { first: `LOT ${m[1].toUpperCase()}`, second: (m[3] || '').toUpperCase().replace(/^([A-Z]+)\s*/, '$1 '), proposed: false };
  if (t) return { first: t.toUpperCase(), second: '', proposed: false };
  return lotLabelLines(lot || {});
}
