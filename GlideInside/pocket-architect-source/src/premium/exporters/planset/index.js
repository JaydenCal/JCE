// Lot viewer plan set: ONE A3 landscape PDF.
//   kind 'site':  1. cover sheet (C000)  2. site plan (C100)  3. house plan (A100)
//   kind 'house': 1. cover sheet (C000)  2. house plan (A100)
//   kind 'commercial': C000 cover and locality, C100 existing site, C101 proposed layout, C102 mezzanine level plan, C103 yield summary
//     (the project is in commercial mode: project.mode 'commercial' with project.commercial; see ./commercial.js)
//   kind 'shed': the outbuilding set (cover C000, site plan C100 and C100A, floor plan A100, roof plan A150, elevations A200, sections A300): a shed, garage or
//     carport on a residential or rural lot. A 'commercial' request for such a project (see isOutbuildingSet) is answered with this set, never with the
//     yield summary and feasibility pages: the set follows the design and the zone, not the account.
//
//   const { blob, filename } = await exportPlanSet({ project, lot, kind: 'site', builderName: 'Hunter Homes', download: true });
//
// `project` is a Glide Inside project (schema 2). `lot` is the lot the viewer holds: see the PlanSetLot typedef in ./lot.js (the schema 2
// site.lot in plan millimetres, or a plain metre lot). Omit `lot` to use project.site.lot. Text is vector text (standard PDF fonts).

import { trialJsPDF } from '../watermark.js';
import { schemeColours } from '../../../model/colour-schemes.js';
import { slugify, ascii } from '../shared.js';
import { exportFilename } from '../index.js';
import { projectCode, projectTitle } from '../eng/brand.js';
import { alignProject } from '../eng/index.js';
import { buildingAxes, collectTriangles, drawElevations as drawHouseElevations, drawSection as drawHouseSection, elevationScale, sectionScale, drawSectionMarker } from '../eng/views.js';
import { clean, cleanedDoc, withSuperscripts, levelsDebug } from '../eng/kit.js';
import { titleLotDp } from '../../../site/lotplan.js';
import { prepare, toSiteLot } from './lot.js';
import { builderOf } from './titleblock.js';
import { drawStrip, drawConceptNote, drawWatermark, ddmmyyyy, ABN, ENTITY, AREA } from './frame.js';
import { drawCover, localityScale, localityView } from './cover.js';
import { renderSetViews, drawViews3dSheet } from './views3d.js';
import { cleanViews3d } from './views3d-clean.js';
import { resolveLocality } from './locality.js';
import { withDesignRoofType } from '../../../model/derived-roof.js';
import { syncCurrency } from '../../../site/custom-rules.js';
import { sheetNotes } from '../../../site/upload/sheet-text.js';
import { drawSite, siteView } from './site.js';
import { levelsModel, loadTerrainModel, roundRL } from './levels.js';
import { groundLegendBlock, intervalText } from './contours.js';
import { drawHouseSheet, houseSheets } from './house.js';
import { zoneMismatch, RESIDENTIAL_NOTE } from '../../../commercial/zones.js';
import { drawElevations } from './commercial-elevations.js';
import { drawSections, sectionLetters } from './commercial-sections.js';
import { drawUpperPlans } from './commercial-upper.js';
import { drawLevelsPlan } from './commercial-levels.js';
import { viewTargets } from './commercial-targets.js';
import { aerialUnder, withLotIds, commercialModel, commercialSheetPlan, commercialTitle, drawExisting, existingScale, drawLayout, drawMezzanine, drawYield, drawFinancePage, coverThumbnail, commercialNotes, layoutKind, cap1 } from './commercial.js';
import { lotOf } from '../../../model/placement.js';
import { isOutbuildingSet, shedSheetPlan, shedNotes, drawShedPlan, drawShedRoof, shedThumbnail } from './shed-set.js';
import { existingBuildingsOf } from '../../../site/existing-buildings.js';

void schemeColours;

/** C100A: the no aerial site plan carries the floor layout of the dwelling inside its footprint (C100 keeps the hatched footprint). */
export const SITE_CLEAN_TITLE = 'SITE PLAN: FLOOR LAYOUT (NO AERIAL)';
export const PREVIEW_TITLE = 'PREVIEW, NOT TO SCALE';
export const PREVIEW_FOOTER = 'Preview only, not to scale. The to-scale plan set is free with your details in the full tool.';

async function loadJsPDF(given) {
  if (typeof given === 'function') return given;
  try {
    if (typeof window !== 'undefined' && window.jspdf?.jsPDF) return window.jspdf.jsPDF;
    if (typeof document !== 'undefined') {
      const { loadJsPDF: load } = await import('../../export-client.js');
      return await load();
    }
  } catch {
    // fall through to the module import
  }
  const mod = await import('jspdf');
  return mod.jsPDF || mod.default;
}

/**
 * The sheet plan with no drawing done, so the cover's drawing list and the page count always agree.
 * Returns [{ id: 'cover'|'site'|'house', code: 'C000'|'C100'|'A100', title, scale }].
 */
export function planSetSheets({ project, lot, kind, catalogue = null, feasibility = false, levels = null, has3d = false }) {
  if (kind === 'commercial' && isOutbuildingSet(project)) kind = 'shed';
  if (kind === 'shed') {
    const sl = toSiteLot(lot) || (lotOf(project) ? project.site.lot : null);
    return shedSheetPlan(project, sl, { levels, has3d, siteScale: sl ? `1:${siteView({ ...project, site: { ...(project.site || {}), lot: sl } }, sl).scale} @ A3` : 'NTS' });
  }
  if (kind === 'commercial') return commercialSheetPlan(project, toSiteLot(lot) || (lotOf(project) ? project.site.lot : null), { levels, has3d });
  const sheets = [{ id: 'cover', code: 'C000', title: 'COVER SHEET AND DRAWING INDEX', scale: 'AS SHOWN' }];
  if (kind === 'site') {
    sheets.push({ id: 'site', code: 'C100', title: 'SITE PLAN', scale: lot ? `1:${siteView(project, lot).scale} @ A3` : 'NTS' });
    // The same plan on a plain white sheet, straight after the first one (C100A keeps every later code as it was).
    sheets.push({ id: 'siteclean', code: 'C100A', title: SITE_CLEAN_TITLE, scale: lot ? `1:${siteView(project, lot).scale} @ A3` : 'NTS' });
  }
  const hs = houseSheets(alignProject(project).project, catalogue);
  hs.forEach((h, i) => {
    const name = `${ascii(h.level.name) || 'Level'} FLOOR PLAN`.toUpperCase();
    const title = hs.length > 1 ? name : kind === 'site' ? 'HOUSE PLAN' : 'FLOOR PLAN';
    sheets.push({ id: 'house', code: `A${100 + i}`, title, scale: `1:${h.scale} @ A3`, house: h });
  });
  // Elevations and sections of the house (the same drawings as the engineering set): A200, then A300 across the short axis and A301 along the long axis.
  if (hs.length) {
    const axes = buildingAxes(alignProject(project).project);
    sheets.push({ id: 'elev', code: 'A200', title: 'ELEVATIONS', scale: 'AS SHOWN' });
    sheets.push({ id: 'sect', code: 'A300', title: 'SECTION A-A', scale: 'AS SHOWN', axis: 'short', letter: 'A' });
    if (axes && axes.widthMm >= 6000 && axes.lengthMm >= 6000) sheets.push({ id: 'sect', code: 'A301', title: 'SECTION B-B', scale: 'AS SHOWN', axis: 'long', letter: 'B' });
  }
  if (has3d) sheets.push({ id: 'views3d', code: 'A400', title: '3D VIEWS', scale: 'NTS' });
  if (feasibility) sheets.push({ id: 'finance', code: 'F100', title: 'DEVELOPMENT FEASIBILITY', scale: 'NTS' });
  return sheets;
}

/** Preview only: any printed scale ratio ("1:200 @ A3") becomes "NOT TO SCALE", so the free set never states a scale. */
const noScaleText = (t) => (typeof t === 'string' ? t.replace(/Scale 1:\d+ @ A3\.?/g, 'Not to scale.').replace(/Outline at 1:\d+ @ A3/g, 'Outline, not to scale').replace(/1:\d+ @ A3/g, 'NOT TO SCALE') : t);
/** The cladding line of an outbuilding's elevation notes. */
const cladNote = (t) => { const f = t?.building?.def?.wallFinish ? t.building.def.wallFinish(t.params) : null; return f ? `Wall cladding: ${f.name}.` : ''; };

// Owner rule (30/11/2026): all plan set text black. blackInk lives in the shared eng kit so the engineering plan set uses it too.
export { BLACK_TEXT, blackInk } from '../eng/kit.js';
import { blackInk } from '../eng/kit.js';
import { lotAreaM2Of } from '../../../site/lot-area.js';

function withoutScales(JsPDF) {
  function PreviewPDF(...args) {
    const doc = new JsPDF(...args);
    const text = doc.text.bind(doc);
    doc.text = (t, ...r) => text(Array.isArray(t) ? t.map(noScaleText) : noScaleText(t), ...r);
    return doc;
  }
  Object.assign(PreviewPDF, JsPDF);
  PreviewPDF.prototype = JsPDF.prototype;
  return PreviewPDF;
}

/**
 * @param {Object} o
 * @param {Object} o.project  Glide Inside project (schema 2), the house design.
 * @param {import('./lot.js').PlanSetLot} [o.lot]  The lot (see lot.js). Required for kind 'site'.
 * @param {'site'|'house'|'commercial'} o.kind
 * @param {string} [o.builderName]  Adds the diagonal watermark "Prepared for <builderName>" and the client field.
 * @param {boolean} [o.download=true]  Trigger the browser download.
 * @param {Object} [o.jsPDF]  jsPDF class (loaded on demand when omitted).
 * @param {Object} [o.catalogue]  Furniture catalogue for the plan symbols.
 * @param {Object} [o.aerial]  Real aerial for the cover locality plan: { image, extent | extentM, attribution? } (see ./locality.js). The lot's stored
 *   aerial (site.lot.aerialWide, then site.lot.aerial) is used when this is omitted and it covers the view.
 * @param {Function} [o.fetchSite]  async ({ lot, request }) => { aerial?, lot?: { neighbours, roads } } | null: fetches a wider aerial and the cadastre
 *   within `request.radius` metres (GET /api/site/lot?radius=). A browser export asks the site service itself when this is omitted; pass null to never fetch.
 * @param {Function} [o.loadImage]  async (key) => Blob, reads the lot's stored aerial (defaults to the browser image store).
 * @param {Object} [o.terms]  { version, acceptedAt }: the plan terms acceptance printed in every sheet's title block with the sheet note (src/legal).
 * @param {boolean} [o.includeAerial=true]  "Include aerial underlay": false prints the locality plan and the existing site sheet with no aerial (the cadastre and linework stay).
 * @param {Date} [o.date]
 * @returns {Promise<{ blob: Blob, filename: string, sheets: Array, pages: number }>}
 */
export async function exportPlanSet({ project, lot = null, kind: kindIn = 'site', feasibility = false, builderName = '', builder: builderIn = null, download = true, preview = false, includeAerial = true, jsPDF = null, catalogue = null, date = new Date(), aerial = null, fetchSite = undefined, loadImage = null, terms = null, views3d = undefined } = {}) {
  syncCurrency(project);
  if (!project || !Array.isArray(project.levels)) throw new Error('exportPlanSet needs a Glide Inside project');
  if (kindIn !== 'site' && kindIn !== 'house' && kindIn !== 'commercial' && kindIn !== 'shed') throw new Error("exportPlanSet kind must be 'site', 'house', 'commercial' or 'shed'");
  // The set follows the design and the zone, never the account: a shed, garage or carport on a residential or rural lot gets the outbuilding set.
  const kind = kindIn === 'commercial' && isOutbuildingSet(project) ? 'shed' : kindIn;
  const shed = kind === 'shed';
  const commercial = kind === 'commercial';
  const placed = commercial || shed; // the design is a catalogue layout that is never moved onto the lot
  if (placed && !(project.mode === 'commercial' && project.commercial)) throw new Error(`A ${shed ? 'shed' : 'commercial'} plan set needs a project in commercial mode.`);
  // A commercial layout is never moved onto the lot (the house placement would drag its generated walls away from the spec).
  const prep = placed ? { project: structuredClone(project), lot: withLotIds(toSiteLot(lot) || (lotOf(project) ? project.site.lot : null)) } : prepare(project, lot);
  if ((kind === 'site' || placed) && !prep.lot) throw new Error(`A ${placed ? (shed ? 'shed plan set' : 'commercial plan set') : 'site plan'} needs the lot (boundary polygon).`);
  const wp = placed ? prep.project : withDesignRoofType(prep.project);
  if (placed) wp.site = { ...(wp.site || {}), lot: prep.lot };
  const siteLot = prep.lot; // the house plan also quotes the lot when there is one
  // One indicative line for the site sheet notes: the site cost estimate, GST excluded and included. Loaded on demand; any failure just leaves the line out.
  const siteCostNote = kind === 'site' && !preview && siteLot ? await import('../site-costs/note.js').then((m) => m.siteCostNote(wp, siteLot)).catch(() => null) : null;
  // The free preview: every page is stamped "PREVIEW, NOT TO SCALE" and the scale labels say so. The to-scale set needs an AI design assistant purchase, a builder
  // or client login, a commercial subscription or an internal account (the caller decides, see src/lotcard/lot-card.js).
  const baseJsPDF = await loadJsPDF(jsPDF);
  const JsPDF = preview ? trialJsPDF(withoutScales(baseJsPDF), PREVIEW_TITLE, PREVIEW_FOOTER) : baseJsPDF;
  // Builder logins (and clients of a builder) get that builder's own title block; the object comes only from the exporting login's org.
  const bld = builderOf(builderIn || builderName);
  const builder = clean(bld?.name || builderName);
  const dateStr = clean(project.titleBlock?.date) || ddmmyyyy(date);
  // Ground and floor levels, from the same model the 3D uses (loaded on demand; none when the lot has no ground data).
  const levels = siteLot ? levelsModel(wp, siteLot, { tm: await loadTerrainModel(wp) }) : null;
  // Real aerial and the wider cadastre for the cover locality plan. Never fatal: without them the sheet says so.
  const locality = siteLot ? await resolveLocality({ lot: siteLot, aerial, fetchSite, loadImage, view: localityView(siteLot).view, includeAerial }) : { aerial: null };
  // The 3D views drape the same aerial the sheets print: the lot's own stored one, else the locality aerial resolved above (and none when "Include aerial underlay" is off).
  // 3D renders from the app's 3D scene (cover picture and the 3D VIEWS sheet). A server build is sent the browser's pictures (views3d); a browser build draws them
  // offscreen here. With no WebGL, or no lot, there are none: the sheet and the cover picture are left out rather than printing an empty frame.
  const v3 = views3d !== undefined ? cleanViews3d(views3d) : typeof document !== 'undefined' && siteLot ? await renderSetViews(wp, { catalogue, aerial: locality.aerial, includeAerial, preview }).catch(() => null) : null;
  const sheets = planSetSheets({ project: wp, lot: kind === 'site' || placed ? siteLot : null, kind, catalogue, feasibility, levels, has3d: !!v3?.views?.length });
  const aligned = placed ? { project: wp } : alignProject(wp);
  const id = projectCode(wp);
  const title = placed ? commercialTitle(wp) : projectTitle(wp);
  const cmodel = placed ? commercialModel(wp, siteLot, { levels }) : null;
  const targets = placed ? viewTargets(wp) : [];
  const targetsByKey = new Map(targets.map((x) => [x.key, x]));
  const letters = sectionLetters(targets);
  sheets.forEach((s, i) => { s.n = i + 1; s.no = `GI-${id}-${s.code}`; if (preview) s.scale = 'NOT TO SCALE'; });

  const raw = new JsPDF({ orientation: 'landscape', unit: 'mm', format: 'a3', compress: true });
  raw.giStampMargin = true; // the trial or sample stamp line goes in the sheet margin below the border, clear of the notes and the strip (watermark.js)
  raw.setProperties({ title: `${ascii(title)} concept plan set`, subject: `Concept design plans, to be checked by a suitably qualified person${levelsDebug(project)}`, author: bld?.name || ENTITY, creator: bld ? `${bld.name || 'Builder'} plan set` : shed ? 'Glide Inside outbuilding plans' : commercial ? 'Glide Inside commercial layout' : 'Glide Inside lot viewer' });
  const doc = blackInk(withSuperscripts(cleanedDoc(raw)));
  // House elevations and sections (A200, A300, A301): one pass over the 3D model, the sheet scales follow what fits.
  const viewArea = { x0: AREA.x0 + 2, y0: AREA.y0 + 2, x1: AREA.x1 - 2, y1: AREA.y1 - 8 };
  let tris = [];
  if (!placed && sheets.some((x) => x.id === 'elev' || x.id === 'sect')) {
    try { tris = await collectTriangles(aligned.project, catalogue); } catch { tris = []; }
    for (const x of sheets.filter(() => !preview)) {
      if (x.id === 'elev') x.scale = tris.length ? `1:${elevationScale(doc, aligned.project, tris, viewArea, 1)} @ A3` : 'NTS';
      else if (x.id === 'sect') x.scale = tris.length ? `1:${sectionScale(aligned.project, tris, viewArea, 1, x.axis)} @ A3` : 'NTS';
    }
  }
  // The house views read the finished floor level from the lot: give them the one level every sheet uses (the 3D model's), so the natural ground and RL tags draw.
  const viewProject = levels?.has && !placed ? { ...aligned.project, site: { ...aligned.project.site, lot: { ...aligned.project.site.lot, floorRL: roundRL(levels.floorRL) } } } : aligned.project;
  const viewCtx = { project: viewProject, k: 1, colours: schemeColours(wp), unalign: aligned.unalign || null, paper: 'A3', ground: levels ? { lot: siteLot, levels, align: aligned.align || null, unalign: aligned.unalign || null } : null, levels };
  const address = clean(wp.titleBlock?.address || siteLot?.address || '');
  const lotDp = clean(siteLot ? titleLotDp(wp) || siteLot.lotLabel || '' : '');
  const base = { project: wp, builder: bld, client: bld ? bld.client.name || 'Not stated' : 'Glide Inside customer', projectTitle: title, address, lotDp, total: sheets.length, dateStr, jobId: id, terms };
  const facts = {};

  // The existing site sheet cannot be turned under an aerial (the image stays upright), so its scale label follows the aerial.
  if (commercial && !preview && locality.aerial) {
    const ex = sheets.find((x) => x.id === 'existing');
    if (ex) ex.scale = existingScale(wp, siteLot, { aerial: true });
  }

  // Residential C100 sits on the lot aerial (washed, upright like the commercial C100) when one is available; C100A never does. The free preview too:
  // its cover printed the aerial while its C100 was left blank (release 8 review), so only the scale label stays "NOT TO SCALE" there.
  const siteAerial = !commercial && (locality.siteAerial || locality.aerial) ? (locality.siteAerial || locality.aerial) : null;
  if (siteAerial && siteLot && !preview) { const sc = sheets.find((x) => x.id === 'site'); if (sc) sc.scale = `1:${siteView(wp, siteLot, { turn: false }).scale} @ A3`; }

  sheets.forEach((s, i) => {
    if (i > 0) raw.addPage('a3', 'landscape');
    doc.setLineDashPattern([], 0);
    let strip = { n: s.n, no: s.no, title: s.title, scale: s.scale, rev: 'A', kv: [], notes: [] };
    if (s.id === 'views3d') {
      const r = drawViews3dSheet(doc, v3);
      strip = { ...strip, subtitle: ascii(title), kvTitle: '3D VIEW DATA', kv: r.kv, notes: r.notes };
    } else if (shed) {
      let r = null;
      if (s.id === 'cover') {
        const z = siteLot.zoning ? [siteLot.zoning.code && `Zone ${siteLot.zoning.code}`, siteLot.zoning.name].filter(Boolean).join(' ') : '';
        drawCover(doc, { views3d: v3, terms, project: wp, lot: siteLot, locality, projectTitle: title, address, lotDp, builderName: builder, dateStr, catalogue, notes: sheetNotes(shedNotes(), siteLot, { aerialShown: !!locality.aerial, aerial: locality.aerial }), lotLine: [siteLot.lga, z, siteLot.areaM2 && `${Math.round(lotAreaM2Of(siteLot) || siteLot.areaM2 || 0).toLocaleString('en-AU')} m²`].filter(Boolean).join('   |   '), thumbnail: shedThumbnail(cmodel), index: sheets.map((x) => ({ no: x.no, title: x.title, scale: x.scale })) });
        strip = { ...strip, subtitle: 'Shed or outbuilding plans', kvTitle: 'SITE DATA', kv: [['Lot area', `${Math.round(lotAreaM2Of(siteLot) || siteLot.areaM2 || 0).toLocaleString('en-AU')} m²`], ['Locality scale', `1:${localityScale(siteLot, locality.aerial)} @ A3`]], notes: ['Concept only, for discussion.', 'Boundaries are from the cadastre and are not a survey.'] };
      } else if (s.id === 'site' || s.id === 'siteclean') {
        const over = s.id === 'site' && siteAerial ? aerialUnder(doc, siteAerial, siteView(wp, siteLot, { turn: false }).T) : false;
        Object.assign(facts, drawSite(doc, wp, siteLot, { levels, overAerial: over, turn: !over, floor: s.id === 'siteclean' }));
        const kv = facts.kv.map(([k, v]) => [k === 'House footprint' ? 'Building footprint' : k, v]);
        strip = { ...strip, subtitle: ascii(title), kvTitle: 'SITE DATA', kv, notes: [...(s.id === 'site' && !siteAerial && !preview ? [...facts.notes, 'Aerial not available for this sheet.'] : facts.notes).filter((n) => !/driveway and crossover/i.test(n)), ...(existingBuildingsOf(wp).length ? ['Existing buildings are placed by the designer and are not surveyed.'] : [])], blocks: facts.blocks };
      } else {
        const tg = targetsByKey.get(s.target);
        if (s.id === 'plan') r = drawShedPlan(doc, cmodel, tg, levels);
        else if (s.id === 'roofplan') r = drawShedRoof(doc, cmodel, tg, levels);
        else if (s.id === 'elev') r = drawElevations(doc, cmodel, tg, levels);
        else r = drawSections(doc, cmodel, tg, letters.get(s.target), levels);
        if (s.id === 'elev') r = { ...r, notes: [...r.notes.filter((n) => !/^Panel joints|constructionLine/.test(n)), ...(cladNote(tg) ? [cladNote(tg)] : [])] };
        strip = { ...strip, subtitle: ascii(title), kvTitle: s.id === 'plan' ? 'SHED DATA' : s.id === 'roofplan' ? 'ROOF DATA' : s.id === 'elev' ? 'ELEVATION DATA' : 'SECTION DATA', kv: r.kv, notes: r.notes, blocks: r.blocks };
      }
    } else if (commercial) {
      let r = null;
      if (s.id === 'cover') {
        const z = siteLot.zoning ? [siteLot.zoning.code && `Zone ${siteLot.zoning.code}`, siteLot.zoning.name].filter(Boolean).join(' ') : '';
        drawCover(doc, { views3d: v3, terms, project: wp, lot: siteLot, locality, projectTitle: title, address, lotDp, builderName: builder, dateStr, catalogue, notes: sheetNotes([...(zoneMismatch(siteLot) ? [`${RESIDENTIAL_NOTE}.`] : []), ...commercialNotes(cmodel.stats)], siteLot, { aerialShown: !!locality.aerial, aerial: locality.aerial }), lotLine: [siteLot.lga, z, siteLot.areaM2 && `${Math.round(lotAreaM2Of(siteLot) || siteLot.areaM2 || 0).toLocaleString('en-AU')} m²`].filter(Boolean).join('   |   '), thumbnail: coverThumbnail(cmodel), index: sheets.map((x) => ({ no: x.no, title: x.title, scale: x.scale })) });
        strip = { ...strip, subtitle: cap1(layoutKind(cmodel.stats)), kvTitle: 'SITE DATA', kv: [['Lot area', `${Math.round(lotAreaM2Of(siteLot) || siteLot.areaM2 || 0).toLocaleString('en-AU')} m²`], ['Locality scale', `1:${localityScale(siteLot, locality.aerial)} @ A3`], ...(cmodel.stats.units ? [['Units', String(cmodel.stats.units)]] : [])], notes: ['Concept only, for discussion.', 'Boundaries are from the cadastre and are not a survey.'] };
      } else {
        if (s.id === 'existing') r = drawExisting(doc, wp, siteLot, { aerial: locality.siteAerial || locality.aerial || null, levels });
        else if (s.id === 'existingclean') r = drawExisting(doc, wp, siteLot, { aerial: null, levels, clean: true });
        else if (s.id === 'layout') r = drawLayout(doc, cmodel);
        else if (s.id === 'levels') r = drawLevelsPlan(doc, cmodel, levels);
        else if (s.id === 'upper') r = s.upper === 'mezz' ? drawMezzanine(doc, cmodel) : drawUpperPlans(doc, cmodel, targetsByKey.get(s.target), levels);
        else if (s.id === 'elev') r = drawElevations(doc, cmodel, targetsByKey.get(s.target), levels);
        else if (s.id === 'sect') r = drawSections(doc, cmodel, targetsByKey.get(s.target), letters.get(s.target), levels);
        else if (s.id === 'finance') r = drawFinancePage(doc, wp);
        else r = drawYield(doc, cmodel);
        strip = { ...strip, subtitle: ascii(title), kvTitle: s.id === 'existing' || s.id === 'existingclean' ? 'SITE DATA' : s.id === 'yield' || s.id === 'finance' ? 'KEY FIGURES' : s.id === 'upper' ? 'UPPER LEVEL DATA' : s.id === 'levels' ? 'LEVELS DATA' : s.id === 'elev' ? 'ELEVATION DATA' : s.id === 'sect' ? 'SECTION DATA' : 'LAYOUT DATA', kv: r.kv, notes: r.notes, blocks: r.blocks };
      }
    } else if (s.id === 'cover') {
      drawCover(doc, { views3d: v3, terms, project: wp, lot: siteLot, locality, projectTitle: title, address, lotDp, builderName: builder, dateStr, catalogue, index: sheets.map((x) => ({ no: x.no, title: x.title, scale: x.scale })) });
      strip = { ...strip, subtitle: kind === 'site' ? 'Site plan and house plan' : 'House plan', kvTitle: 'SITE DATA', kv: siteLot ? [['Lot area', `${Math.round(lotAreaM2Of(siteLot) || siteLot.areaM2 || 0).toLocaleString('en-AU')} m²`], ['Locality scale', `1:${localityScale(siteLot, locality.aerial)} @ A3`]] : [], notes: ['Concept only, for discussion.', 'Boundaries are from the cadastre and are not a survey.'] };
    } else if (s.id === 'site' || s.id === 'siteclean') {
      // C100A is drawn with no aerial image: white sheet, cadastre and linework only. C100 goes over the washed aerial with red boundaries.
      const over = s.id === 'site' && siteAerial ? aerialUnder(doc, siteAerial, siteView(wp, siteLot, { turn: false }).T) : false;
      Object.assign(facts, drawSite(doc, wp, siteLot, { levels, overAerial: over, turn: !over, floor: s.id === 'siteclean' }));
      strip = { ...strip, subtitle: ascii(title), kvTitle: 'SITE DATA', kv: facts.kv, notes: [...(s.id === 'site' && !siteAerial && !preview ? [...facts.notes, 'Aerial not available for this sheet.'] : facts.notes), ...(s.id === 'site' && siteCostNote ? [siteCostNote] : [])], blocks: facts.blocks };
    } else if (s.id === 'elev' || s.id === 'sect') {
      const empty = !tris.length;
      if (empty) { doc.setFont('helvetica', 'normal'); doc.setFontSize(8); doc.text('The elevations and sections need a building with walls.', viewArea.x0 + 10, viewArea.y0 + 12); }
      else if (s.id === 'elev') drawHouseElevations(doc, viewCtx, tris, viewArea);
      else drawHouseSection(doc, { ...viewCtx, sectionAxis: s.axis, sectionLetter: s.letter }, tris, viewArea);
      strip = { ...strip, subtitle: ascii(title), kvTitle: s.id === 'elev' ? 'ELEVATION DATA' : 'SECTION DATA', kv: [['Scale', s.scale]], notes: s.id === 'elev' ? ['Indicative concept elevations from the 3D model.', 'Levels are indicative, from the state 5 m elevation model, not survey.'] : [`Indicative concept section ${s.letter}-${s.letter}. Structure and levels are assumed for presentation and are not designed.`] };
    } else if (s.id === 'finance') {
      const r = drawFinancePage(doc, wp);
      strip = { ...strip, subtitle: ascii(title), kvTitle: 'KEY FIGURES', kv: r.kv, notes: r.notes, blocks: r.blocks };
    } else {
      const h = drawHouseSheet(doc, aligned.project, s.house, { catalogue, northDeg: Number(aligned.project.site?.northDeg) || 0, sections: tris.length ? sheets.filter((x) => x.id === 'sect').map((x) => ({ axis: x.axis, letter: x.letter, sheet: x.code })) : [], ground: levels ? { lot: siteLot, levels, align: aligned.align || null, unalign: aligned.unalign || null } : null });
      const notes = ['Dimensions in millimetres.', 'Room areas to internal wall faces.', 'Door swings and window positions are shown as designed.', 'Confirm all dimensions on site before ordering.'];
      const kv = [...h.kv];
      const lg = groundLegendBlock(h.ground);
      if (h.ground?.stroked) { notes.push(h.ground.note); kv.push(['Contours', intervalText(h.ground.interval)]); }
      strip = { ...strip, subtitle: ascii(title), kvTitle: 'AREAS (INDICATIVE)', kv, blocks: [...(lg ? [lg] : []), ...h.blocks], notes };
    }
    strip.notes = sheetNotes(strip.notes, siteLot, { aerialShown: !!locality.aerial && ['cover', 'existing', 'site'].includes(s.id), aerial: locality.aerial });
    drawConceptNote(doc);
    drawStrip(doc, base, strip);
    if (builder) drawWatermark(raw, `Prepared for ${builder}`);
  });

  const bytes = new Uint8Array(raw.output('arraybuffer'));
  const blob = new Blob([bytes], { type: 'application/pdf' });
  // Residential sets follow the export naming rule (<design>-<street address>-<DD-MM-YYYY>-plans.pdf, exporters/index.js), as the Export menu does.
  const filename = !shed && !commercial
    ? exportFilename('pdf', { ...wp, name: title, mode: 'residential' }, date).replace(/\.pdf$/, preview ? '-preview.pdf' : '.pdf')
    : `${bld?.name ? slugify(bld.name, 'builder') : 'Glide-Inside'}-${slugify(title, 'concept')}-${shed ? 'shed-plan-set' : 'commercial-plan-set'}${preview ? '-preview' : ''}.pdf`;
  if (download && typeof document !== 'undefined') {
    const { downloadBlob } = await import('../download.js');
    downloadBlob(blob, filename);
  }
  void ABN;
  return { blob, filename, sheets: sheets.map(({ n, no, title: t, scale }) => ({ n, no, title: t, scale })), pages: sheets.length };
}

export default exportPlanSet;
