// Engineering style plan set (A3 landscape, A1 option). Async because the elevations, section and roof plan come from the 3D model.
//   toEngineeringPDF(project, { jsPDF, image, aerial, config, catalogue, paper, date, scale, builder, logo }) -> Uint8Array
// The result has a non-enumerable `layout`: { paper, mode, sheets: [{ number, title, scale, kind }], pages: [kind] }.

import { yieldToMain } from '../../../lib/idle.js';
import { withDerivedRoofs, withDesignRoofType } from '../../../model/derived-roof.js';
import { withoutAerial } from '../../../site/aerial-pref.js';
import * as G from '../../../model/geometry.js';
import { terrainAt } from '../../../site/model.js';
import { schemeColours } from '../../../model/colour-schemes.js';
import { rotateHouse } from '../../../model/placement.js';
import { buildingHull, orientedBox } from '../../../site/lotplan.js';
import { paperOf, levelContent, chooseScale } from '../drawing.js';
import { levelsSorted, ascii, outlineBox, compactPages } from '../shared.js';
import { scaledDoc, drawLevel } from '../pdf.js';
import { clean, viewTitle, cleanedDoc, withSuperscripts, blackInk, levelsDebug, PEN, ink } from './kit.js';
import { brandOf, drawingNo, projectTitle } from './brand.js';
import { fetchWideAerial, covers } from './locality.js';
import { drawFrame, BODY } from './frame.js';
import { drawSitePlan, drawSitePanel, siteFacts, siteView, SITE_VP, keyBox, localityView } from './siteplan.js';
import { AREA, imageInfo, placeImage } from '../pdf.js';
import { renderSetViews } from '../planset/views3d.js';
import { cleanViews3d } from '../planset/views3d-clean.js';
import { resolveAerial, renderUnderlay, aerialBytes, vectorUnderlay } from './aerial.js';
import { drawCover, drawAnalysis, drawSchedules, scheduleCount, COVER_BOX } from './sheets.js';
import { collectTriangles, drawElevations, drawSection, drawRoofPlan, roofAreaM2, roofScale, elevationScale, sectionScale, drawSectionMarker, sectionLinePlan, clearOfLine } from './views.js';
import { drawRoomLabels } from './roomlabels.js';
import { stairGeometry } from '../shared.js';
import { drawLevelPanel, analysisScale, analysisView } from './sheets.js';
import { levelsModel, loadTerrainModel, roundRL } from '../planset/levels.js';
import { streamMark } from '../planset/contours.js';
import { drawPlanGround } from '../planset/plan-context.js';

/**
 * The house turned square to the page for the floor plans, roof plan and elevations (a house turned on its lot would otherwise be
 * dimensioned on a slant). North on those sheets follows the turn. The site plan and analysis keep the true orientation.
 */
export function alignProject(project) {
  const box = orientedBox(buildingHull(project));
  if (!box) return { project, deg: 0, unalign: null, align: null };
  let m = ((box.angleDeg % 90) + 90) % 90;
  if (m > 45) m -= 90;
  if (Math.abs(m) < 0.5) return { project, deg: 0, unalign: null, align: null };
  const c = structuredClone(project);
  rotateHouse(c, -m, box.centre);
  c.site = { ...(c.site || {}), northDeg: (Number(c.site?.northDeg) || 0) - m };
  return { project: c, deg: -m, unalign: (p) => G.rotatePoint(p, box.centre, m), align: (p) => G.rotatePoint(p, box.centre, -m) };
}

/** The ordered sheet plan. No drawing happens here, so the drawing list on the cover and the page count agree. */
export function engineeringSheets(project, { paper = 'A3', scale = null, catalogue = null, has3d = false } = {}) {
  project = alignProject(project).project;
  const levels = levelsSorted(project);
  const p = paperOf(paper || project.drawing?.paper);
  const contents = levels.map((l, i) => levelContent(project, l, i === 0, catalogue));
  const picked = chooseScale(contents, scale ?? project.drawing?.scale ?? 'auto', p.name);
  const list = [{ kind: 'cover', title: 'COVER SHEET AND DRAWING LIST', scale: 'AS SHOWN' }, { kind: 'site', title: 'SITE PLAN', scale: 'AS SHOWN' }, { kind: 'site', clean: true, title: 'SITE PLAN: FLOOR LAYOUT (NO AERIAL)', scale: 'AS SHOWN' }];
  levels.forEach((l, i) => list.push({ kind: 'level', level: l, content: contents[i], title: `${ascii(l.name) || 'Level'} FLOOR PLAN`.toUpperCase(), scale: `1:${picked.scale} @ ${p.name}` }));
  list.push({ kind: 'roof', title: 'ROOF PLAN', scale: 'AS SHOWN' }, { kind: 'elevations', title: 'ELEVATIONS', scale: 'AS SHOWN' }, { kind: 'section', title: 'SECTION', scale: 'AS SHOWN' }, ...(has3d ? [{ kind: 'views3d', title: '3D VIEWS', scale: 'NTS' }] : []), { kind: 'analysis', title: 'SITE ANALYSIS AND SETBACKS', scale: 'NTS' });
  const n = scheduleCount(project);
  for (let i = 0; i < n; i++) list.push({ kind: 'schedule', index: i, count: n, title: n > 1 ? `SCHEDULES (${i + 1} OF ${n})` : 'SCHEDULES', scale: 'NTS' });
  list.forEach((s, i) => { s.n = i + 1; s.number = drawingNo(project, i + 1); });
  return { list, scale: picked, paper: p };
}

/** UP on the stair of the ground floor and DN on the same stair where it arrives on the upper floor, drawn as an outline with treads. */
function drawStairNotes(doc, project, level, T) {
  const boxes = [];
  const levels = levelsSorted(project);
  const idx = levels.findIndex((l) => l.id === level.id);
  const stairs = idx > 0 ? levels[idx - 1].stairs || [] : level.stairs || [];
  for (const st of stairs) {
    const g = stairGeometry(st);
    if (idx > 0) {
      doc.setDrawColor(90, 94, 102);
      doc.setLineWidth(0.18);
      doc.setLineDashPattern([2, 1], 0);
      for (const o of g.outlines) {
        const c = o.map(T);
        for (let i = 0; i < 4; i++) doc.line(c[i].x, c[i].y, c[(i + 1) % 4].x, c[(i + 1) % 4].y);
      }
      doc.setLineWidth(0.1);
      for (const t of g.treads) doc.line(T(t[0]).x, T(t[0]).y, T(t[1]).x, T(t[1]).y);
      doc.setLineDashPattern([], 0);
    }
    const c0 = g.outlines.flat().map(T);
    boxes.push({ x0: Math.min(...c0.map((q) => q.x)) - 0.5, y0: Math.min(...c0.map((q) => q.y)) - 0.5, x1: Math.max(...c0.map((q) => q.x)) + 0.5, y1: Math.max(...c0.map((q) => q.y)) + 0.5 });
    const mid = T(g.label || { x: st.x, y: st.y });
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8);
    doc.setTextColor(40, 44, 52);
    const w = doc.getTextWidth(idx > 0 ? 'DN' : 'UP') + 1.6;
    doc.setFillColor(255, 255, 255);
    doc.rect(mid.x - w / 2, mid.y - 2.6, w, 4.4, 'F');
    doc.text(idx > 0 ? 'DN' : 'UP', mid.x, mid.y + 0.8, { align: 'center' });
  }
  return boxes;
}

/** An assumed finished floor level is taken from the ground at the house, not the lot centroid (they differ on a large lot). */
function withHouseFloorRL(project) {
  const lot = project?.site?.lot;
  if (!lot?.terrain || lot.floorRL == null || !lot.floorRLAuto) return project;
  const hull = buildingHull(project);
  if (hull.length < 3) return project;
  const c = G.polygonCentroid(hull);
  const rl = terrainAt(lot.terrain, c.x, c.y);
  if (rl == null) return project;
  return { ...project, site: { ...project.site, lot: { ...lot, floorRL: Math.round((rl + 0.15) * 100) / 100 } } };
}

export async function toEngineeringPDF(project0, options = {}) {
  let project = withDesignRoofType(withDerivedRoofs(withHouseFloorRL(options.includeAerial === false ? withoutAerial(project0) : project0))); // a shed placed without its catalogue record gets its roof (src/model/derived-roof.js)
  const { jsPDF, image = null, aerial = null, config = {}, catalogue = null, date = new Date(), paper = null, scale = null } = options;
  if (typeof jsPDF !== 'function') throw new Error('toEngineeringPDF needs the jsPDF class (options.jsPDF)');
  // 3D views of the house on the lot (a sheet after the section). A server build is sent the browser's pictures (options.views3d); a browser build draws them
  // offscreen from the app's 3D scene. With neither (no WebGL, no lot) the sheet is left out rather than printing an empty frame.
  const v3 = options.views3d !== undefined ? cleanViews3d(options.views3d) : typeof document !== 'undefined' && project.site?.lot?.boundary?.length ? await renderSetViews(project, { catalogue, includeAerial: options.includeAerial !== false, preview: !!options.preview, onProgress: (i, n) => options.onStage?.(`Drawing the 3D views, ${i} of ${n}`) }).catch(() => null) : null;
  const plan = engineeringSheets(project, { paper, scale, catalogue, has3d: !!v3?.views?.length });
  if (options.onSheet) await options.onSheet({ n: 0, total: plan.list.length, title: '', phase: 'prepare' });
  let aligned = alignProject(project);
  const p = plan.paper;
  const raw = new jsPDF({ orientation: 'landscape', unit: 'mm', format: p.format, compress: true, precision: 3 });
  const brand = brandOf(project, options);
  const tb = project.titleBlock || {};
  raw.setProperties({
    title: `${ascii(projectTitle(project)) || 'Design'} concept plan set`,
    subject: `Concept design plans, to be verified by a suitably qualified person${levelsDebug(project)}`,
    author: brand.mode === 'builder' ? brand.name || 'Glide Inside' : ascii(tb.company) || 'Glide Inside',
    creator: 'Glide Inside Residential',
  });
  const doc = blackInk(withSuperscripts(scaledDoc(raw, p.k))); // all text black (owner rule 30/11/2026), as in the planset exporter
  const total = plan.list.length;
  const ctx = { colours: schemeColours(project), project, brand, unalign: aligned.unalign, date, total, paper: p.name, k: p.k, lot: project.site?.lot || null, image, catalogue, config, underlays: {}, terms: options.terms || null, extraCredit: options.aerialCredit || '', analysisNumber: plan.list.findIndex((s) => s.kind === 'analysis') + 1 || null };
  // Ground levels (the same model the 3D uses), shared by every plan sheet: contours, RL labels, floor levels.
  const lotG = project.site?.lot || null;
  await yieldToMain(); // heavy steps follow one another: the page paints and answers clicks between them (a large lot is several seconds of work)
  ctx.levels = lotG ? levelsModel(project, lotG, { tm: await loadTerrainModel(project) }) : null;
  // One floor level for every sheet: when the lot has terrain but no set level, the 3D model's level is used everywhere (as the residential plan set does).
  if (ctx.levels?.has && lotG && lotG.floorRL == null) {
    const withFloor = (pr) => (pr?.site?.lot ? { ...pr, site: { ...pr.site, lot: { ...pr.site.lot, floorRL: roundRL(ctx.levels.floorRL), floorRLAuto: true } } } : pr);
    project = withFloor(project);
    aligned = { ...aligned, project: withFloor(aligned.project) };
    ctx.project = project;
    ctx.lot = project.site.lot;
  }
  ctx.ground = ctx.levels ? { lot: ctx.lot, levels: ctx.levels, align: aligned.align || null, unalign: aligned.unalign || null } : null;
  // The aerial is composited once per view (the site plan, the key plan and the cover locality), turned and cropped as each is drawn.
  // A server build is sent a list of pictures [{ image, extent, attribution }] (src/premium/aerial-payload.js): the lot's stored aerial plus the
  // locality and site pictures the browser settled before the request. A single picture (data URL, Blob or bytes) is the lot's stored aerial.
  const lotA = project.site?.lot;
  const given = [];
  if (Array.isArray(aerial) && lotA && !(lotA.layers && lotA.layers.aerial === false)) {
    for (const a of aerial) {
      const e = a?.extent;
      if (!e || ![e.x0, e.y0, e.x1, e.y1].every(Number.isFinite) || !(e.x1 > e.x0) || !(e.y1 > e.y0)) continue;
      const b = await aerialBytes(a.image).catch(() => null);
      if (b) given.push({ bytes: b, extent: e });
    }
  }
  const areaOf = (e) => (e.x1 - e.x0) * (e.y1 - e.y0);
  const sameExt = (e, f) => !!e && !!f && ['x0', 'y0', 'x1', 'y1'].every((k) => Math.abs(e[k] - f[k]) < 1);
  const bytes0 = given.length ? null : await resolveAerial(project, { aerial: Array.isArray(aerial) ? null : aerial });
  const first = given.length ? given.find((g) => sameExt(g.extent, lotA?.aerial?.extent)) || [...given].sort((a, b) => areaOf(a.extent) - areaOf(b.extent))[0] : bytes0 && lotA?.aerial?.extent ? { bytes: bytes0, extent: lotA.aerial.extent } : null;
  if (first) {
    const facts = siteFacts(project);
    const kb = keyBox();
    // The locality map and key plan want more ground than the stored aerial covers: ask for the aerial over the extent they need
    let loc = first;
    const av = analysisView(project, p.k);
    const want = [localityView(project, COVER_BOX(ctx), { minSpanM: 700, k: p.k, ideal: true }), localityView(project, kb, { minSpanM: 400, k: p.k, ideal: true })].filter(Boolean).map((v) => v.window);
    if (av) want.push(av.window);
    // The site plan fills its viewport edge to edge, so it asks for ground beyond the stored aerial when the viewport reaches past it
    const sv0 = facts ? siteView(project, facts, p.k) : null;
    const siteWin = sv0?.windowPlan ? { x0: Math.min(...sv0.windowPlan.map((q) => q.x)), y0: Math.min(...sv0.windowPlan.map((q) => q.y)), x1: Math.max(...sv0.windowPlan.map((q) => q.x)), y1: Math.max(...sv0.windowPlan.map((q) => q.y)) } : null;
    if (siteWin) want.push(siteWin);
    if (want.length) {
      const need = { x0: Math.min(...want.map((q) => q.x0)), y0: Math.min(...want.map((q) => q.y0)), x1: Math.max(...want.map((q) => q.x1)), y1: Math.max(...want.map((q) => q.y1)) };
      if (!covers(first.extent, need)) {
        // A picture the browser sent that covers it, else a fetch (browser builds only), else the sent picture that covers the most of it.
        const cov = (e) => (Math.max(0, Math.min(e.x1, need.x1) - Math.max(e.x0, need.x0)) * Math.max(0, Math.min(e.y1, need.y1) - Math.max(e.y0, need.y0))) / areaOf(need);
        const sent = given.filter((g) => covers(g.extent, need)).sort((a, b) => areaOf(a.extent) - areaOf(b.extent))[0];
        const padM = (need.x1 - need.x0) * 0.04;
        const wide = sent || (await fetchWideAerial(project, { x0: need.x0 - padM, y0: need.y0 - padM, x1: need.x1 + padM, y1: need.y1 + padM }, options));
        if (wide) loc = wide;
        else {
          const most = [...given].sort((a, b) => cov(b.extent) - cov(a.extent))[0];
          if (most && cov(most.extent) > cov(first.extent)) loc = most;
        }
      }
    }
    ctx.locExtent = loc.extent;
    if (loc.neighbours) ctx.locNeighbours = loc.neighbours;
    if (loc.roads) ctx.locRoads = loc.roads;
    const jobs = [];
    // A sheet never drops to no aerial while ANY picture overlaps its window: the picture covering the most of it (the sharpest on a tie) is used,
    // drawn clipped to its real footprint (renderUnderlay leaves the rest plain white). The coverage is logged.
    const overlap = (e, w) => (Math.max(0, Math.min(e.x1, w.x1) - Math.max(e.x0, w.x0)) * Math.max(0, Math.min(e.y1, w.y1) - Math.max(e.y0, w.y0))) / areaOf(w);
    const bestFor = (win, label) => {
      if (!win) return loc;
      const pool = [...given, loc, first].filter(Boolean);
      const ranked = pool.map((g) => ({ g, c: overlap(g.extent, win) })).filter((r) => r.c > 0).sort((a, b) => (Math.abs(b.c - a.c) > 0.02 ? b.c - a.c : areaOf(a.g.extent) - areaOf(b.g.extent)));
      const pick = ranked[0];
      if (!pick || pick.c < 0.999) console.warn(`[pdf] ${label}: the best aerial covers ${pick ? Math.round(pick.c * 100) : 0}% of the sheet extent${pick ? ', drawn clipped to its footprint' : ', none overlaps'}`);
      return pick ? pick.g : loc;
    };
    const sitePic = bestFor(siteWin, 'site plan');
    const anPic = av ? bestFor(av.window, 'site analysis') : loc;
    if (facts) { const v = siteView(project, facts, p.k); jobs.push(['site', v.T, SITE_VP, 4.4, 0.5, sitePic.bytes, sitePic.extent]); }
    const kv = localityView(project, kb, { minSpanM: 400, k: p.k, extent: loc.extent });
    if (kv) jobs.push(['key', kv.T, kb, 6, 0.5, loc.bytes, loc.extent]);
    if (av) jobs.push(['analysis', av.T, av.rect, 4.4, 0.5, anPic.bytes, anPic.extent]);
    const cv = localityView(project, COVER_BOX(ctx), { minSpanM: 700, k: p.k, extent: loc.extent });
    if (cv) jobs.push(['cover', cv.T, COVER_BOX(ctx), 3.6, 0.5, loc.bytes, loc.extent]);
    for (const [name, T, rect, pxPerMm, quality, src, ext] of jobs) {
      // A raster that cannot be made at this size (a small memory budget) is tried again smaller: the sheet must not silently lose its aerial.
      let url = null;
      for (const f of options.rasterUnderlays === false ? [] : [1, 0.65, 0.4]) {
        url = await renderUnderlay({ bytes: src, extent: ext, planToSheet: T, rect, pxPerMm: pxPerMm * f, quality, wash: 0.18 });
        if (url) break;
      }
      // No raster at all (the live Worker has no canvas): the picture itself goes in, transformed and clipped (aerial.js vectorUnderlay).
      if (!url) url = vectorUnderlay({ bytes: src, extent: ext, planToSheet: T, k: p.k });
      if (url) ctx.underlays[name] = { url, rect };
      else if (name === 'site') ctx.siteAerialFailed = true;
    }
    ctx.hasAerial = Object.keys(ctx.underlays).length > 0;
  }
  await yieldToMain();
  const hasBuilding = levelsSorted(project).some((l) => l.walls.length);
  let tris = [];
  if (hasBuilding) {
    try { tris = await collectTriangles(aligned.project, catalogue); } catch (e) { tris = []; ctx.meshError = e; }
  }
  const roofM2 = tris.length ? roofAreaM2(tris) : null;
  const area = { x0: BODY.x0, y0: BODY.y0, x1: BODY.x1, y1: BODY.y1 };
  // Scales are known before any sheet is drawn, so the drawing list on the cover is exact.
  const apr = { ...ctx, project: aligned.project };
  const paperTag = `@ ${p.name}`;
  const siteFacts0 = siteFacts(project);
  for (const s of plan.list) {
    if (s.kind === 'site') s.scale = siteFacts0 ? `1:${siteView(project, siteFacts0, p.k).n} ${paperTag}` : 'NTS';
    else if (s.kind === 'roof' && tris.length) { const n = roofScale(tris, area, p.k); if (n) s.scale = `1:${n} ${paperTag}`; }
    else if (s.kind === 'elevations' && tris.length) s.scale = `1:${elevationScale(doc, aligned.project, tris, area, p.k)} ${paperTag}`;
    else if (s.kind === 'analysis') { const an = analysisScale(project, p.k); if (an) s.scale = `1:${an} ${paperTag}`; }
    else if (s.kind === 'section' && tris.length) s.scale = `1:${sectionScale(aligned.project, tris, area, p.k)} ${paperTag}`;
  }
  const sectionSheet = plan.list.find((s) => s.kind === 'section')?.n || null;
  let site = null;
  // options.onSheet({ n, total, title, phase }) reports progress and gives the page a turn between sheets (the preview shows "Drawing sheet n of N").
  for (const [i, s] of plan.list.entries()) {
    if (options.onSheet) await options.onSheet({ n: i + 1, total: plan.list.length, title: s.title, phase: 'draw' });
    else await yieldToMain();
    if (i > 0) raw.addPage(p.format, 'landscape');
    doc.setLineDashPattern([], 0);
    const sctx = s.clean ? { ...ctx, underlays: {}, hasAerial: false, floor: true } : ctx; // the clean site plan carries no aerial image or aerial credit
    drawFrame(doc, sctx, { n: s.n, title: s.title, scaleLabel: s.scale });
    if (s.kind === 'cover') drawCover(doc, ctx, plan.list);
    else if (s.kind === 'site') {
      // The clean site plan is the same drawing with no aerial anywhere on the sheet (site plan and key plan both plain white).
      const sp = drawSitePlan(doc, sctx);
      drawSitePanel(doc, sctx, sp);
      if (!s.clean) site = sp;
      s.scale = sp?.label || 'NTS';
    } else if (s.kind === 'level') {
      const cd = cleanedDoc(doc);
      const gmark = streamMark(doc); // the existing ground contours go under the plan
      // The transform drawLevel uses, so the section line, the room labels and the notes line up with the plan
      const ds = plan.scale.scale * p.k;
      const ox = AREA.x + (AREA.w - s.content.box.w / ds) / 2;
      const oy = AREA.y + (AREA.h - s.content.box.h / ds) / 2;
      const T = (q) => ({ x: ox + (q.x - s.content.box.minX) / ds, y: oy + (q.y - s.content.box.minY) / ds });
      // Half the length of the section line on this level: out past the walls of this level and its dimension strings
      let half = null;
      const pl0 = tris.length ? sectionLinePlan(aligned.project) : null;
      const ob = outlineBox(s.level, s.content.shapes);
      if (pl0 && ob) {
        const c = G.lerp(pl0.p0, pl0.p1, 0.5);
        const along = [[ob.minX, ob.minY], [ob.maxX, ob.minY], [ob.maxX, ob.maxY], [ob.minX, ob.maxY]].map(([x, y]) => (x - c.x) * pl0.right.x + (y - c.y) * pl0.right.y);
        half = { neg: Math.max(0, -Math.min(...along)) + 1750, pos: Math.max(0, Math.max(...along)) + 1750 };
      }
      const sl = tris.length ? sectionLinePlan(aligned.project, half) : null;
      // A dimension figure that the section line would cut through moves along its string to clear the line
      const content = { ...s.content, dims: (s.content.dims || []).map((d) => clearOfLine(d, sl, ds)) };
      drawLevel(cd, { project: aligned.project, catalogue, dscale: ds, scale: plan.scale.scale, paper: p.name, note: plan.scale.note, viewTitle, noRoomLabels: true }, content);
      if (sl) drawSectionMarker(doc, aligned.project, T, sectionSheet, half);
      const stairBoxes = drawStairNotes(doc, aligned.project, s.level, T);
      drawRoomLabels(doc, { extra: stairBoxes, content, T, catalogue, section: sl ? [T(sl.p0), T(sl.p1)] : null, bounds: { x0: BODY.x0, y0: BODY.y0, x1: BODY.x1, y1: BODY.y1 } });
      // Floor plans carry no ground contours (site plan only).
      void gmark;
      drawLevelPanel(doc, apr, s.level, ox, { sectionSheet, ground: null });
    } else if (s.kind === 'roof') drawRoofPlan(doc, apr, tris, area);
    else if (s.kind === 'elevations') {
      if (tris.length) drawElevations(doc, apr, tris, area); else emptySheet(doc, area, 'Elevations need a building with walls.');
    } else if (s.kind === 'section') {
      if (tris.length) drawSection(doc, apr, tris, area); else emptySheet(doc, area, 'The section needs a building with walls.');
    } else if (s.kind === 'views3d') drawViews3d(doc, v3, area);
    else if (s.kind === 'analysis') drawAnalysis(doc, ctx);
    else drawSchedules(doc, ctx, s, { roofM2, alignedProject: aligned.project });
    compactPages(raw); // memory: one flat string per page instead of one small string per operator
  }
  const bytes = new Uint8Array(raw.output('arraybuffer'));
  Object.defineProperty(bytes, 'layout', {
    value: {
      style: 'engineering', paper: p.name, mode: brand.mode, scale: plan.scale.scale, note: plan.scale.note,
      pages: plan.list.map((s) => s.kind), sheets: plan.list.map((s) => ({ number: s.number, title: s.title, scale: s.scale, kind: s.kind })),
      // false when the lot has an aerial but the site plan could not be drawn on it (a failed fetch or decode): a preview cache must not keep such a set.
      complete: !(lotA?.aerial?.key && options.includeAerial !== false && !(lotA.layers && lotA.layers.aerial === false)) || !!ctx.underlays.site,
    },
    enumerable: false,
  });
  return bytes;
}

/** The 3D VIEWS sheet: the pictures from the app's 3D scene in a 2 by 2 grid inside the drawing area, each captioned. */
function drawViews3d(doc, v3, area) {
  const views = (v3?.views || []).slice(0, 4);
  const gap = 6;
  const cols = 2;
  const w = (area.x1 - area.x0 - 8 - gap) / cols;
  const h = Math.min(w / 1.4, (area.y1 - area.y0 - 14 - gap - 16) / 2);
  const left = area.x0 + 4 + ((area.x1 - area.x0 - 8) - (cols * w + gap)) / 2;
  views.forEach((v, i) => {
    const x = left + (i % cols) * (w + gap);
    const y = area.y0 + 12 + Math.floor(i / cols) * (h + 14);
    viewTitle(doc, x, y - 2.5, `${i + 1}. ${v.label}`, '', { size: 9 });
    ink(doc, PEN.ink);
    doc.setLineWidth(0.3);
    doc.rect(x, y, w, h);
    const img = imageInfo(v.image);
    if (img) placeImage(doc, img, { x: x + 0.3, y: y + 0.3, w: w - 0.6, h: h - 0.6 });
  });
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.5);
  ink(doc, PEN.grey);
  doc.text('Indicative 3D views of the concept design on the lot, from the 3D model. Not to scale. Finishes, landscaping and levels are indicative.', area.x0 + 4, area.y1 - 3);
}

function emptySheet(doc, area, text) {
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.setTextColor(118, 122, 130);
  doc.text(clean(text), (area.x0 + area.x1) / 2, (area.y0 + area.y1) / 2, { align: 'center' });
}

export default toEngineeringPDF;
