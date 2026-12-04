// Design type: swap the whole design for a generic template of another type (House, Granny flat, Duplex, Shed) while
// keeping the design's identity and title block details. One undo step. Used by the design summary and the template picker.

import { migrate } from '../model/schema.js';
import { lotOf, houseCentre, translateHouse, rotateHouse, footprint } from '../model/placement.js';
import { toast } from './toast.js';
import { convertToCommercial, commercialUi } from '../commercial/mode.js';

export const DESIGN_TYPES = [
  { id: 'house', label: 'House', template: 'house_single', generic: 'a generic 4 bedroom house' },
  { id: 'granny_flat', label: 'Granny flat', template: 'granny_flat', generic: 'a generic 2 bedroom granny flat' },
  { id: 'duplex', label: 'Duplex', template: 'duplex', generic: 'a generic duplex with two 3 bedroom units' },
  { id: 'shed', label: 'Shed', template: 'shed_workshop', generic: 'a generic garage and workshop shed' },
  { id: 'commercial', label: 'Commercial', template: null, generic: 'a row of industrial or commercial units (Beta)' },
];
/** The design types this screen offers. Commercial is left out where the commercial dock is off (the builder portal client view, the embedded viewer, the demo), unless the design already is commercial. */
export const designTypesFor = (project) => DESIGN_TYPES.filter((d) => d.id !== 'commercial' || commercialUi.enabled || project?.mode === 'commercial');
const BY_TEMPLATE = Object.fromEntries(DESIGN_TYPES.map((d) => [d.template, d.id]));
BY_TEMPLATE.house_double = 'house';
BY_TEMPLATE.shed_farm = 'shed';

/** The design type of a project: its stored designType, else read from its type and name. 'extension' is its own. */
export function designTypeOf(project) {
  if (project?.mode === 'commercial') return 'commercial';
  if (DESIGN_TYPES.some((d) => d.id === project?.designType)) return project.designType;
  if (project?.type === 'shed') return 'shed';
  if (project?.type === 'extension') return 'extension';
  if (project?.type === 'unit') return /duplex|dual occupancy/i.test(project.name || '') ? 'duplex' : 'granny_flat';
  return 'house';
}

export const designTypeFor = (templateId) => BY_TEMPLATE[templateId] || null;

const hasContent = (p) => p.levels.some((l) => l.rooms.length || l.walls.length || l.furniture.length);

/**
 * The project that replaces `current` for design type `typeId`: the template's levels, settings, finishes and tanks, with
 * the current id, title block, drawing setup, north point and underlay kept. A template-named design takes the new name.
 */
export function buildDesignType(current, typeId, catalogue) {
  const type = DESIGN_TYPES.find((d) => d.id === typeId);
  if (!type) throw new Error(`Unknown design type ${typeId}`);
  if (typeId === 'commercial') {
    const next = migrate(convertToCommercial(structuredClone(current)));
    // A starter template's name ("Single storey, 4 bedroom") does not carry over to a unit layout; the person's own name does.
    const names = new Set((catalogue?.templates || []).map((t) => t.name));
    if (!current.name || current.name === 'Untitled design' || names.has(current.name)) next.name = 'Commercial units';
    return next;
  }
  const tpl = catalogue?.templates?.find((t) => t.id === type.template);
  if (!tpl) throw new Error('That design type is not available.');
  const fresh = migrate(catalogue.createFromTemplate ? catalogue.createFromTemplate(tpl.id) : tpl.create());
  const templateNames = new Set((catalogue.templates || []).map((t) => t.name));
  const keepName = current.name && current.name !== 'Untitled design' && !templateNames.has(current.name);
  const next = {
    ...fresh,
    mode: undefined,
    commercial: undefined,
    id: current.id,
    name: keepName ? current.name : fresh.name,
    designType: type.id,
    createdAt: current.createdAt || fresh.createdAt,
    titleBlock: structuredClone(current.titleBlock || fresh.titleBlock),
    drawing: structuredClone(current.drawing || fresh.drawing),
    // The site belongs to the person, not the building: the lot, address, aerial, neighbours, roads, driveway and underlay all stay.
    // Only the rainwater tanks come from the new template.
    site: { ...fresh.site, ...structuredClone(current.site || {}), northDeg: current.site?.northDeg ?? fresh.site.northDeg, underlay: current.site?.underlay ?? null, tanks: fresh.site.tanks },
  };
  const out = migrate(next);
  // With a lot loaded the new building takes over the old one's place and turn: same centre, same alignment to the boundary.
  if (lotOf(current) && footprint(current) && footprint(out)) {
    try {
      const walls = current.levels.flatMap((l) => l.walls || []);
      let best = null;
      for (const w of walls) { const len = Math.hypot(w.b.x - w.a.x, w.b.y - w.a.y); if (!best || len > best.len) best = { len, a: Math.atan2(w.b.y - w.a.y, w.b.x - w.a.x) * 180 / Math.PI }; }
      let deg = best ? ((best.a % 90) + 90) % 90 : 0;
      if (deg > 45) deg -= 90;
      const c0 = houseCentre(current);
      const c1 = houseCentre(out);
      translateHouse(out, c0.x - c1.x, c0.y - c1.y);
      if (Math.abs(deg) > 0.05) rotateHouse(out, deg, c0);
    } catch { /* keep the template's own position */ }
  }
  return out;
}

/** Replace the store's project contents in place as one undoable step. */
export function applyDesignType(store, typeId, catalogue) {
  const next = buildDesignType(store.project, typeId, catalogue);
  const label = DESIGN_TYPES.find((d) => d.id === typeId).label;
  store.setUI({ placedDesign: null }); // before the swap, so the lot card repaints with the new design's name
  store.apply(`Change to ${label.toLowerCase()}`, (p) => {
    for (const k of Object.keys(p)) delete p[k];
    Object.assign(p, structuredClone(next));
  });
  store.select(null);
  // The lot card names the placed design: a design of another type is no longer the one placed, so its name and tick go with it.
  store.setUI({ activeLevelId: store.project.levels[0].id, levelFilter: 'all', placedDesign: null });
  return store.project;
}

/**
 * Ask (in page) and then change the design type. Resolves true when the design was changed.
 * An empty design changes without asking. Choosing the current type does nothing.
 */
const askInPage = async (o) => (await import('./modal.js')).askConfirm(o);

export async function changeDesignType(store, typeId, catalogue, { confirm = askInPage } = {}) {
  const type = DESIGN_TYPES.find((d) => d.id === typeId);
  if (!type || typeId === designTypeOf(store.project)) return false;
  if (hasContent(store.project)) {
    const ok = await confirm({
      title: `Change to ${type.label.toLowerCase()}?`,
      message: `Replace this design with ${type.generic}? You can undo.`,
      confirmLabel: 'Replace design',
      cancelLabel: 'Keep my design',
    });
    if (!ok) return false;
  }
  try {
    applyDesignType(store, typeId, catalogue);
  } catch (e) {
    toast(e?.message || 'That design type could not be loaded.', { kind: 'error' });
    return false;
  }
  toast(`Changed to ${type.generic}. Title block details kept.`, { kind: 'ok', action: { label: 'Undo', onClick: () => store.undo() } });
  return true;
}
