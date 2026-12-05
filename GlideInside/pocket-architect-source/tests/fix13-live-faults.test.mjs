// Release 12 live test faults (fix 13): strata note, setback sources, resolved setbacks in the PDF, granny flat limit figures, header status,
// one lot area, placement behind the house line and clear of existing buildings, and no empty brackets.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { jsPDF } from 'jspdf';
import { createProject } from '../src/model/schema.js';
import { catalogue } from '../src/catalogue/index.js';
import { buildSiteLot } from '../src/site/model.js';
import { FIXTURES } from '../src/site/fixtures/index.js';
import { siteLotSetbacks } from '../src/site/setbacks.js';
import { autoPose } from '../src/portal/auto-place.js';
import { placeHouse } from '../src/portal/place-house.js';
import { toEngineeringPDF } from '../src/premium/exporters/eng/index.js';
import { exportGate } from '../src/premium/export-gate.js';
import { siteNotes } from '../src/premium/exporters/eng/siteplan.js';
import { strataLotInfo, lotStrataNote, STRATA_LOT_MESSAGE } from '../src/site/common-property.js';
import { checkSummary } from '../src/flow/res-logic.js';
import { setbackStatusLine } from '../src/site/lot-checks.js';
import { loadRuleSet } from '../src/site/setback-data.js';
import { ensureSetbacksResolved } from '../src/site/setback-stage.js';
import { ruleSetLine, sideSource, joinParts, setbackMode } from '../src/site/setback-text.js';
import { siteAreaOf, lotAreaM2Of } from '../src/site/lot-area.js';
import { lotSize, lotIdentity } from '../src/lotcard/stats.js';
import { pickLimits, limitRows, limitRowLine } from '../src/site/building-type.js';
import { typeChecks, fitRearBuilding } from '../src/site/fit-rear.js';
import { fitHouse } from '../src/site/fit-house.js';
import { planRearPlacement } from '../src/site/granny-placement.js';
import { sourceLabel } from '../src/model/placement.js';
import { addExistingBuilding, existingBuildingsOf } from '../src/site/existing-buildings.js';
import { buildingHull } from '../src/site/lotplan.js';
import { rotateHouse, translateHouse, houseCentre } from '../src/model/placement.js';
import { createStore } from '../src/model/store.js';
import { normalLot, storeWith } from './helpers/fit-lots.mjs';

const D = new URL('../../website-live/plan-studio/data/setbacks/', import.meta.url);
const rd = (f) => JSON.parse(fs.readFileSync(new URL(f, D), 'utf8'));
const fetchImpl = async (u) => { const f = new URL(decodeURIComponent(String(u).split('/setbacks/')[1]), D); return { ok: fs.existsSync(f), status: 404, json: async () => JSON.parse(fs.readFileSync(f, 'utf8')) }; };
const BASE = 'http://x/setbacks/';
const rules = JSON.parse(fs.readFileSync(new URL('../../setbacks-data/setback-rules.json', import.meta.url), 'utf8'));
const typeRules = rd('type-rules.json');

function recorder() {
  const texts = [];
  class Rec extends jsPDF {
    constructor(...a) { super(...a); const t = this.text.bind(this); this.text = (s, ...r) => { texts.push(Array.isArray(s) ? s.join(' ') : String(s)); return t(s, ...r); }; }
  }
  return { Rec, texts };
}
async function pdfText(p) { const { Rec, texts } = recorder(); await toEngineeringPDF(p, { jsPDF: Rec, catalogue, date: new Date(2026, 11, 5) }); return texts; }

function sample({ state = 'NSW', lga = null, setbacks = 'nsw', label = null, plan = null } = {}) {
  const f = FIXTURES[0];
  const lot = buildSiteLot({ lot: { ...f.lot, state, lot: { ...f.lot.lot, ...(plan || {}) } }, aerialMeta: f.aerial, aerialKey: null, contours: f.contours, address: f.search[0].label, source: 'sample' });
  lot.state = state;
  if (lga != null) lot.lga = lga;
  if (label) lot.lotLabel = label;
  if (setbacks === 'nsw') { const r = siteLotSetbacks(lot, rules, { storeys: 2, wallHeightM: 5.4, buildingHeightM: 8 }); lot.setbacks = r.setbacks; lot.envelope = r.envelope; }
  const p = createProject({ name: 'Sample Residence' });
  p.site.lot = lot;
  const h = catalogue.createFromTemplate('house_double');
  placeHouse(p, h, autoPose(p, h).pose);
  return p;
}

// 1. Strata ------------------------------------------------------------------------------------------------------------------------
const STRATA_PAYLOAD = { state: 'NSW', lot: { lotNumber: '12', planLabel: 'SP 86886', lotLabel: 'Lot 12 SP 86886', lotPlan: '12//SP86886' } };

test('strata: a numbered lot on a NSW SP is detected from the real server payload, with or without the plan label', () => {
  const real = { state: 'NSW', lotNumber: '12', planLabel: 'SP 86886', lotLabel: 'Lot 12 SP 86886', lotPlan: '12//SP86886' };
  assert.equal(strataLotInfo(real).message, STRATA_LOT_MESSAGE);
  assert.equal(strataLotInfo({ state: 'NSW', lotNumber: '12', planLabel: '', lotLabel: '', lotPlan: '12//SP86886' })?.kind, 'nsw-strata-lot', 'the lotidstring alone is enough');
  assert.equal(strataLotInfo({ state: 'NSW', lotNumber: '12', planLabel: 'DP 1234', lotPlan: '12//DP1234' }), null);
  const lot = sample({ plan: STRATA_PAYLOAD.lot }).site.lot;
  assert.equal(lot.strataLot?.kind, 'nsw-strata-lot');
  assert.equal(lotStrataNote(lot), STRATA_LOT_MESSAGE);
});

test('strata: the note stays on the Check step, the PDF site notes and the export gate (not only a toast)', async () => {
  const p = sample({ plan: STRATA_PAYLOAD.lot });
  const s = checkSummary(p);
  assert.ok(s.lines.includes(STRATA_LOT_MESSAGE), 'Check step line');
  assert.equal(s.strataNote, STRATA_LOT_MESSAGE);
  assert.ok(siteNotes(p).includes(STRATA_LOT_MESSAGE), 'PDF site notes');
  assert.ok(exportGate(p, 'pdf').notes.includes(STRATA_LOT_MESSAGE), 'export gate note');
  const text = (await pdfText(p)).join('\n');
  assert.ok(text.includes('strata lot'), 'the PDF carries the strata note');
  const plain = sample({ plan: { planLabel: 'DP 1234', lotNumber: '5', lotPlan: '5//DP1234' } });
  assert.ok(!checkSummary(plain).lines.includes(STRATA_LOT_MESSAGE));
});

test('Check step: with no council setbacks loaded no row says Met or Not met, and the header agrees', () => {
  const p = sample({ plan: STRATA_PAYLOAD.lot, setbacks: 'none' });
  p.site.lot.setbacks = null; p.site.lot.setbacksDefault = true; // default indicative envelope only
  assert.equal(setbackMode(p.site.lot), 'default');
  const s = checkSummary(p);
  assert.ok(s.rows.length >= 3);
  assert.ok(s.rows.every((r) => r.met === null), 'every row is not checked');
  assert.equal(s.verdict, 'unknown');
  assert.match(s.lines.join(' '), /Setbacks not checked/);
  assert.equal(setbackStatusLine(p).state, 'check', 'the lot card never says Fits or Outside without a council rule');
});

test('Check step (Yeppoon): the header status follows the rows', () => {
  const p = sample();
  const s = checkSummary(p);
  const met = s.rows.filter((r) => r.met === true).length;
  if (s.rows.every((r) => r.met === true)) assert.equal(s.verdict, 'met');
  if (s.rows.some((r) => r.met === false)) assert.equal(s.verdict, 'not-met');
  assert.ok(met > 0, 'the sample house meets at least one setback');
  assert.notEqual(s.verdict, 'unknown', 'rows checked against a loaded rule never leave the header on not checked');
});

test('granny flat with no council setbacks and no main house is never placed in the front yard; with a house it stays behind it', () => {
  const lot = [{ x: 0, y: 0 }, { x: 20000, y: 0 }, { x: 20000, y: 40000 }, { x: 0, y: 40000 }];
  const env = [{ x: 900, y: 6000 }, { x: 19100, y: 6000 }, { x: 19100, y: 37000 }, { x: 900, y: 37000 }];
  const r = planRearPlacement({ boundary: lot, envelope: env, frontEdge: { a: lot[0], b: lot[1] }, widthMm: 6000, depthMm: 8000 });
  assert.ok(r.fits);
  assert.ok(Math.min(...r.polygon.map((q) => q.y)) >= 6000 + 6000 - 1, 'behind the front setback plus a house depth');
  const house = [{ x: 4000, y: 8000 }, { x: 16000, y: 8000 }, { x: 16000, y: 18000 }, { x: 4000, y: 18000 }];
  const r2 = planRearPlacement({ boundary: lot, envelope: env, frontEdge: { a: lot[0], b: lot[1] }, house, widthMm: 6000, depthMm: 8000 });
  assert.ok(Math.min(...r2.polygon.map((q) => q.y)) >= 8000);
});

test('granny flat project with no envelope loaded still goes behind the existing house (default envelope)', () => {
  const store = createStore(normalLot(), { autosave: false });
  const gf = catalogue.createFromTemplate('granny_flat');
  store.apply('Place', (p) => { p.levels = []; placeHouse(p, gf, { x: 10000, y: 20000, rotation: 0 }); p.placedHouse = { id: 'granny_flat', name: 'Granny flat, 2 bedroom' }; addExistingBuilding(p, { name: 'EXISTING DWELLING', x: 10000, y: 10000, widthMm: 12000, depthMm: 9000 }); });
  const p = store.project;
  p.site.lot.setbacks = null; p.site.lot.envelope = null; p.site.lot.setbacksDefault = false;
  const f = fitHouse(p);
  assert.equal(f.ok && f.fits, true, f.message);
  const t = structuredClone(p);
  if (f.rotateDeg) rotateHouse(t, f.rotateDeg, houseCentre(t));
  translateHouse(t, f.dx, f.dy);
  const ex = existingBuildingsOf(t)[0].poly;
  const frontOfHouse = Math.max(...ex.map((q) => q.y));
  assert.ok(buildingHull(t).every((q) => q.y > frontOfHouse), 'behind the main house');
});

// 2, 8. Sources and the rule set line ---------------------------------------------------------------------------------------------
async function bundaberg(areaM2 = 350) {
  const p = sample({ state: 'QLD', lga: 'Bundaberg Regional', setbacks: 'none' });
  const lot = p.site.lot;
  lot.areaM2 = areaM2;
  const rs = await loadRuleSet(lot, { fetchImpl, base: BASE });
  const r = siteLotSetbacks(lot, rs, { buildingType: 'dwelling', buildingHeightM: 4.5, storeys: 1, streetType: 'access' });
  lot.setbacks = r.setbacks; lot.envelope = r.envelope;
  return p;
}

test('QLD source labels read QDC, never the NSW Codes SEPP', async () => {
  const p = await bundaberg(350);
  assert.match(sourceLabel(p.site.lot.setbacks.front), /^QDC MP1\.1/);
  const big = await bundaberg(700);
  assert.match(sourceLabel(big.site.lot.setbacks.front), /^QDC MP1\.2/);
});

test('Bundaberg PDF: every setback side carries its source, the council name is never blank and no empty brackets print', async () => {
  const p = await bundaberg(350);
  const texts = await pdfText(p);
  const all = texts.join('\n');
  assert.ok(!/\(\s*\)/.test(all), 'no empty brackets anywhere on the PDF');
  const rule = texts.find((t) => /^Rule set:/.test(t));
  assert.ok(rule || /Rule set: /.test(all), 'the rule set line is present');
  assert.match(all, /Rule set: Bundaberg/i, 'the council name comes from the lot LGA');
  assert.ok(!/Rule set: ,/.test(all));
  const qdc = all.match(/QDC MP1\.[12]/g) || [];
  assert.ok(qdc.length >= 3, `front, side and rear each name the QDC source (${qdc.length})`);
});

test('rule set line and side sources are built from non-empty parts only', () => {
  const lot = { state: 'QLD', lga: 'BUNDABERG REGIONAL', areaM2: 600, setbacks: { council: null, basis: 'QDC MP1.2 (default)', source: { kind: 'fallback', name: 'QLD', edition: '' }, front: { minM: 6 } } };
  const line = ruleSetLine(lot);
  assert.equal(line, 'Rule set: Bundaberg Regional, QDC MP1.2 (default).');
  assert.ok(!/\(\s*\)|,\s*,|^\s*,/.test(line));
  assert.equal(ruleSetLine({ lga: '', setbacks: { council: '', basis: '', source: { name: '', edition: '' } } }), '');
  assert.equal(joinParts(['a', '', null, '()', 'b']), 'a, b');
  assert.match(sideSource(lot, 'front'), /QDC MP1\.2/, 'a side with no source of its own falls back to the State default');
  assert.match(sideSource({ state: 'NSW', setbacks: { front: { minM: 6 } } }, 'front'), /Codes SEPP/);
  assert.equal(sideSource(lot, 'front', 'Bundaberg Planning Scheme cl 6.2'), 'Bundaberg Planning Scheme cl 6.2');
});

// 3. Cairns: the export waits for the setbacks ----------------------------------------------------------------------------------------
test('export waits for the setbacks: a lot with none yet is resolved, so the PDF and the panel read the same rule', async () => {
  const p = sample({ state: 'QLD', lga: 'Cairns Regional', setbacks: 'none' });
  const lot = p.site.lot;
  lot.areaM2 = 402; lot.zoning = null; lot.setbackInputs = { streetType: 'access', storeys: 1, wallHeightM: 2.7, buildingHeightM: 4.5 }; lot.frontageConfirmed = true; lot.setbacks = null; lot.envelope = null; lot.setbacksKey = null;
  p.levels = p.levels; // a drawn house gives the heights
  const resolved = await ensureSetbacksResolved(p, { fetchImpl, base: BASE });
  assert.ok(resolved.site.lot.setbacks, 'the setbacks were loaded for the export');
  assert.equal(p.site.lot.setbacks, null, 'the live project is not mutated');
  assert.ok(Array.isArray(resolved.site.lot.envelope) && resolved.site.lot.envelope.length >= 3);
  const text = (await pdfText(resolved)).join('\n');
  assert.ok(!/No council setback rule set is loaded/.test(text), 'the PDF does not say no rule is loaded');
  assert.match(text, /Rule set: /);
  const unresolved = (await pdfText(p)).join('\n');
  assert.match(unresolved, /No council setback rule set is loaded/, 'and the unresolved lot says so, as not checked');
  assert.match(unresolved, /Not checked/);
  const noLot = { ...p, site: { ...p.site, lot: null } };
  assert.equal(await ensureSetbacksResolved(noLot), noLot, 'no lot, nothing to resolve');
});

// 4. Mareeba: the figure, the measured distance and Met / Not met -----------------------------------------------------------------------
function mareebaProject(distanceM) {
  const store = createStore(normalLot(), { autosave: false });
  const gf = catalogue.createFromTemplate('granny_flat');
  store.apply('Place', (p) => { p.levels = []; placeHouse(p, gf, { x: 10000, y: 10000 + 4500 + distanceM * 1000 + 4000, rotation: 0 }); p.placedHouse = { id: 'granny_flat', name: 'Granny flat, 2 bedroom' }; addExistingBuilding(p, { name: 'EXISTING DWELLING', x: 10000, y: 10000, widthMm: 12000, depthMm: 9000 }); });
  const p = store.project;
  p.site.lot.state = 'QLD'; p.site.lot.lga = 'Mareeba';
  p.site.lot.typeLimits = pickLimits(typeRules, { state: 'QLD', buildingType: 'secondary_dwelling', councilSlug: 'mareeba', lotAreaM2: 800, zone: null, zoneName: null });
  return p;
}

test('Mareeba granny flat: the distance rule shows its figure, the measured distance and Met or Not met', async () => {
  const near = typeChecks(mareebaProject(5));
  const d = near.rows.find((r) => r.key === 'distance');
  assert.ok(d, 'a distance row exists');
  assert.match(d.limitText, /not more than (10|20) m/);
  assert.match(d.measuredText, /^\d+(\.\d)? m$/);
  assert.equal(d.met, true);
  assert.match(limitRowLine(d), /limit not more than \d+ m\. Met\.$/);
  const far = typeChecks(mareebaProject(40));
  const f = far.rows.find((r) => r.key === 'distance');
  assert.equal(f.met, false);
  assert.match(limitRowLine(f), /Not met\.$/);
  const fa = far.rows.find((r) => r.key === 'floorArea');
  assert.ok(fa && /m2/.test(fa.limitText) && /m2/.test(fa.measuredText) && fa.met === true, 'floor area has a figure, a measured value and a result');
  // the Check step lines carry them too
  const lines = checkSummary(mareebaProject(40)).lines.join('\n');
  assert.match(lines, /from the house: [\d.]+ m, limit not more than \d+ m\. Not met\./);
  assert.match(lines, /Floor area [\d.]+ m2\..*Met\./);
});

test('limit rows: no main house means the distance is not checked, never a pass', () => {
  const limits = { buildingType: 'secondary_dwelling', maxDistanceFromHouseM: 20, floorAreaMaxM2: 60 };
  const rows = limitRows(limits, { floorAreaM2: 45 });
  assert.equal(rows.find((r) => r.key === 'distance').met, null);
  assert.equal(rows.find((r) => r.key === 'distance').resultText, 'Not checked');
});

// 6. One lot area -------------------------------------------------------------------------------------------------------------------
test('lot area: the card, the Check step and the PDF cover read one figure (title area when available, else computed)', () => {
  const sq = (a) => { const s = Math.sqrt(a) * 1000; return [{ x: 0, y: 0 }, { x: s, y: 0 }, { x: s, y: s }, { x: 0, y: s }]; };
  const withTitle = { boundary: sq(862), areaM2: 862, registeredAreaM2: 869 };
  assert.equal(siteAreaOf(withTitle).m2, 869);
  assert.equal(siteAreaOf(withTitle).source, 'registered');
  assert.equal(lotSize(withTitle).areaM2, 869, 'lot card');
  assert.match(lotIdentity({ ...withTitle, address: 'x' }).pill, /869 m²/);
  const computed = { boundary: sq(2248), areaM2: 2265 };
  assert.equal(Math.round(lotAreaM2Of(computed)), 2248, 'no title area: the computed polygon area, not a stored figure that differs');
  assert.equal(siteAreaOf(computed).source, 'cadastre');
});

// 5/7. Placement -------------------------------------------------------------------------------------------------------------------
test('Best fit for a granny flat is never over the existing house and a shed with no house is never in the front yard', () => {
  const p = normalLot();
  const store = createStore(p, { autosave: false });
  const gf = catalogue.createFromTemplate('granny_flat');
  store.apply('Place', (q) => { q.levels = []; placeHouse(q, gf, { x: 10000, y: 10000, rotation: 0 }); q.placedHouse = { id: 'granny_flat', name: 'Granny flat, 2 bedroom' }; addExistingBuilding(q, { name: 'EXISTING DWELLING', x: 10000, y: 10000, widthMm: 12000, depthMm: 9000 }); });
  const f = fitHouse(store.project);
  assert.equal(f.ok && f.fits, true, f.message);
  const t = structuredClone(store.project);
  if (f.rotateDeg) rotateHouse(t, f.rotateDeg, houseCentre(t));
  translateHouse(t, f.dx, f.dy);
  const ex = existingBuildingsOf(t)[0].poly;
  assert.ok(buildingHull(t).every((q) => q.y > Math.max(...ex.map((e) => e.y))), 'behind and clear of the existing house');
  // shed, no existing building
  const s2 = createStore(normalLot(), { autosave: false });
  s2.apply('Place', (q) => { q.levels = []; placeHouse(q, gf, { x: 10000, y: 2500, rotation: 0 }); q.placedHouse = { id: 'shed', name: 'Garden shed' }; q.designType = 'shed'; });
  const r = fitRearBuilding(s2.project);
  assert.equal(r.ok && r.fits, true, r.message);
  const u = structuredClone(s2.project);
  if (r.rotateDeg) rotateHouse(u, r.rotateDeg, houseCentre(u));
  translateHouse(u, r.dx, r.dy);
  assert.ok(Math.min(...buildingHull(u).map((q) => q.y)) >= 4500 + 6000 - 5, 'behind the front setback plus a house depth');
});

test('Best fit for a house treats an existing building as an obstacle', () => {
  const store = storeWith(normalLot());
  store.apply('Existing', (q) => { addExistingBuilding(q, { name: 'EXISTING DWELLING', x: 10000, y: 9000, widthMm: 14000, depthMm: 10000 }); });
  const f = fitHouse(store.project);
  if (f.ok && f.fits) {
    const t = structuredClone(store.project);
    if (f.rotateDeg) rotateHouse(t, f.rotateDeg, houseCentre(t));
    translateHouse(t, f.dx, f.dy);
    const ex = existingBuildingsOf(t)[0];
    const hull = buildingHull(t);
    const inside = hull.some((q) => Math.abs(q.x - ex.x) < ex.widthMm / 2 && Math.abs(q.y - ex.y) < ex.depthMm / 2);
    assert.equal(inside, false, 'the house does not land on the existing building');
  } else assert.equal(f.ok, true);
});
