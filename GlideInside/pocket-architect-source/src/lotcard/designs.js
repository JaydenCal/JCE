// The designs the lot card carousel steps through, ranked by how well each fits the lot's setback envelope (src/portal/fit.js).
//   Builder portal: the builder's own library first (never another builder's designs); the Glide Inside library only when the builder
//                   has none. client-mode.js registers this as window.__ps.lotDesigns.
//   Public app:     the template designs (house, granny flat, duplex).
// A design is { id, name, project, fit? }. Pure apart from the optional catalogue call.

import { rankDesigns, rankDesignsAsync } from '../portal/fit.js';
import { lotOf } from '../model/placement.js';
import { registerHouseNames } from './house-name.js';

export const PUBLIC_TEMPLATE_IDS = [
  'house_single', 'house_double', 'granny_flat', 'duplex',
  // The generic set (src/catalogue/tpl/generic-specs.js)
  'narrow_10_3bed', 'narrow_125_4bed', 'narrow_14_3bed_media', 'single_3bed_starter', 'narrow_double_4bed', 'townhouse_3bed',
  'dual_occupancy_narrow', 'acreage_homestead_4bed', 'granny_1bed', 'granny_studio', 'granny_2bed_carport', 'shed_house_barn',
];

/** Envelope polygon (plan mm) of the lot on the design, or null when none is loaded. */
export const envelopeOfProject = (project) => {
  const e = lotOf(project)?.envelope;
  return Array.isArray(e) && e.length >= 3 ? e : null;
};

/** Rank when an envelope is known, else keep the order given. */
export function rankFor(project, designs) {
  const env = envelopeOfProject(project);
  if (!env) return designs.map((d) => ({ ...d, fit: null }));
  return rankDesigns(designs, env);
}

/** rankFor without blocking the page: ranks a design at a time, yielding between slices. */
export async function rankForAsync(project, designs, opts = {}) {
  const env = envelopeOfProject(project);
  if (!env) return designs.map((d) => ({ ...d, fit: null }));
  return rankDesignsAsync(designs, env, opts);
}

/**
 * The builder's own designs, ranked for the lot. Builder staff with an empty library fall back to the Glide Inside library so the
 * carousel is never blank; a client login never sees the Glide library (allowGlide false), only the builder's designs.
 */
export function builderDesigns(project, all, { allowGlide = true } = {}) {
  const mine = all.filter((d) => d.group === 'builder');
  return rankFor(project, mine.length || !allowGlide ? mine : all.filter((d) => d.group === 'glide'));
}

/** builderDesigns, ranked in slices. Resolves null when cancelled. */
export function builderDesignsAsync(project, all, { allowGlide = true, ...opts } = {}) {
  const mine = all.filter((d) => d.group === 'builder');
  return rankForAsync(project, mine.length || !allowGlide ? mine : all.filter((d) => d.group === 'glide'), opts);
}

export function publicDesigns(catalogue, project) {
  const list = Array.isArray(catalogue?.templates) ? catalogue.templates.filter((t) => PUBLIC_TEMPLATE_IDS.includes(t.id)) : [];
  const out = [];
  for (const t of list) {
    let proj = null;
    try { proj = catalogue.createFromTemplate ? catalogue.createFromTemplate(t.id) : t.create?.(); } catch { proj = null; }
    if (proj?.levels?.length) out.push({ id: t.id, name: t.name || t.id, project: proj, group: 'public', ...(t.frontageM != null ? { frontageM: t.frontageM } : {}) });
  }
  return rankFor(project, out);
}

/** Index of the design that is placed now, by saved id, else by name. -1 when the placed house is not one of the designs (never guess the first). */
export function currentIndex(designs, project, uiPlaced = null) {
  const placed = uiPlaced || project?.placedHouse || null;
  if (placed) {
    const i = designs.findIndex((d) => (placed.id && d.id === placed.id) || (placed.name && d.name === placed.name));
    if (i >= 0) return i;
  }
  const j = designs.findIndex((d) => d.name === project?.name);
  return j;
}

/** The carousel title: "NAME · 1 / 4". */
/** The carousel title: "NAME · 1 / 4". When the placed house is not one of the designs (i < 0) it is the placed house's own name and the count. */
export const pagerText = (designs, i, placedName = '') => (!designs.length ? '' : i < 0 ? `${placedName ? `${placedName} · ` : ''}${designs.length} designs` : `${designs[i].name} · ${i + 1} / ${designs.length}`);

/**
 * The designs the carousel cycles. A signed in builder or client has a provider (client-mode.js, from GET /api/portal/houses) that returns
 * their own organisation's library and nothing else. Anonymous visitors get the public sample designs (the generic templates), never a
 * builder's brand or designs.
 */
export async function designsFor({ catalogue, project, provider = null }) {
  const list = provider ? await provider(project) : publicDesigns(catalogue, project);
  const out = Array.isArray(list) ? list : [];
  registerHouseNames(out.map((d) => d.name));
  return out;
}

export const stepIndex =(n, i, dir) => (!n ? 0 : i < 0 ? (dir > 0 ? 0 : n - 1) : (((i + dir) % n) + n) % n);
