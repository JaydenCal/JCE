// Granny flat and shed rules: building type rule selection (NSW councils, SEPP, fallback), QLD limits, the popups, and placement in the rear yard.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { pickRulesDetailed } from '../src/site/setbacks.js';
import { pickLimits, limitChecks, planSetNotes, limitLabel, GUIDANCE_POPUP, UNDER_450_POPUP, DEFAULT_CAP_M2, limitZoneMatch } from '../src/site/building-type.js';
import { buildingTypeOf } from '../src/site/building-type-of.js';
import { planRearPlacement, largestDesignThatFits, polyDistance, customSizeFor } from '../src/site/granny-placement.js';
import { fitRearBuilding, typeChecks } from '../src/site/fit-rear.js';
import { fitHouse } from '../src/site/fit-house.js';
import { normalLot, catalogue } from './helpers/fit-lots.mjs';
import { createStore } from '../src/model/store.js';
import { placeHouse } from '../src/portal/place-house.js';
import { rotateHouse, translateHouse, houseCentre } from '../src/model/placement.js';
import { buildingHull } from '../src/site/lotplan.js';
import { addExistingBuilding, existingBuildingsOf } from '../src/site/existing-buildings.js';

const D = new URL('../../website-live/plan-studio/data/setbacks/', import.meta.url);
const rd = (f) => JSON.parse(fs.readFileSync(new URL(f, D), 'utf8'));
const fallbacks = rd('fallbacks.json');
const typeRules = rd('type-rules.json');
const base = { zone: 'R2', storeys: 1, lotWidthM: 15, lotAreaM2: 600, cornerLot: false };

test('type rules: a council with secondary dwelling rules selects them, and says what it used', () => {
  const penrith = rd('penrith-city-council.json');
  const g = pickRulesDetailed(penrith, { ...base, buildingType: 'secondary_dwelling', buildingHeightM: 3.8 }, { fallbacks });
  assert.ok(g.picked, 'a granny flat gets setbacks');
  assert.equal(g.picked.buildingType, 'secondary_dwelling');
  assert.equal(g.picked.typeRules.slots.side.used, 'secondary_dwelling');
  assert.equal(g.picked.typeRules.slots.side.basis, 'Council DCP', 'the council secondary dwelling rule, not the state one');
  assert.match(g.picked.ruleSourceText, /^Granny flat setbacks: /);
  assert.match(g.picked.ruleSourceText, /Penrith/);
  const d = pickRulesDetailed(penrith, { ...base, buildingType: 'dwelling' }, { fallbacks });
  assert.equal(d.picked.buildingType, undefined, 'a dwelling is unchanged');
  // sheds: Codes SEPP cl 2.18 side and rear, the dwelling front
  const s = pickRulesDetailed(penrith, { ...base, buildingType: 'outbuilding' }, { fallbacks }).picked;
  assert.equal(s.side.minM, 0.9);
  assert.equal(s.rear.minM, 0.9);
  assert.equal(s.typeRules.slots.front.used, 'dwelling');
  assert.match(s.ruleSourceText, /dwelling rules are used/);
});

test('type rules: a type with no rule falls back to the dwelling rules and the source text says so', () => {
  const council = { lga_slug: 'test-council', council: 'Test Council', status: 'ready', dcp: 'Test DCP', rules: [{
    id: 't1', zones: ['*'], appliesTo: ['dwelling'], conditions: {}, front: { minM: 6, basis: 'fixed' }, side: { minM: 1.2, basis: 'fixed' }, rear: { minM: 4, basis: 'fixed' }, clause: 'cl 1',
  }] };
  const r = pickRulesDetailed(council, { ...base, buildingType: 'secondary_dwelling' }, { fallbacks: {} }).picked;
  assert.equal(r.front.minM, 6);
  assert.equal(r.side.minM, 1.2);
  assert.equal(r.rear.minM, 4);
  assert.equal(r.typeRules.fellBackToDwelling, true);
  assert.match(r.ruleSourceText, /No secondary dwelling \(granny flat\) rule was found/);
  assert.match(r.ruleSourceText, /dwelling rules are used/);
  // nothing at all: no result, never a guess
  const none = pickRulesDetailed(null, { ...base, buildingType: 'secondary_dwelling' }, { fallbacks: {} });
  assert.equal(none.picked, null);
});

test('Housing SEPP rear setback: base value at every height, plus 3 x (height - 3.8 m) above 3.8 m, capped 8 m, 12 m, 15 m', () => {
  const rear = (areaM2, h) => pickRulesDetailed(null, { ...base, lotAreaM2: areaM2, buildingHeightM: h, buildingType: 'secondary_dwelling' }, { fallbacks }).picked.rear.minM;
  assert.equal(rear(600, 3.0), 3, 'the base value applies at every height');
  assert.equal(rear(600, 3.8), 3);
  assert.equal(rear(600, 4.8), 6, '3 + 3 x 1.0');
  assert.equal(rear(600, 6.5), 8, 'capped at 8 m on a lot up to 900 m2');
  assert.equal(rear(1000, 4.8), 8, '5 + 3');
  assert.equal(rear(1000, 8), 12, 'capped at 12 m');
  assert.equal(rear(2000, 4.8), 13);
  assert.equal(rear(2000, 8), 15, 'capped at 15 m');
  assert.equal(rear(600, undefined), 3, 'no height supplied: the base value');
  const side = pickRulesDetailed(null, { ...base, buildingHeightM: 4.8, buildingType: 'secondary_dwelling' }, { fallbacks }).picked.side.minM;
  assert.equal(side, 1.15, '0.9 + 0.25 x (4.8 - 3.8)');
});

test('limits: NSW 60 m2 cap with the Housing SEPP label, council figures, and no rejected rule in the data', () => {
  assert.ok(typeRules.limits.length > 40);
  assert.ok(typeRules.limits.every((l) => l.status !== 'rejected'));
  const state = pickLimits(typeRules, { state: 'NSW', buildingType: 'secondary_dwelling', zone: 'R2', lotAreaM2: 700, councilSlug: 'penrith-city-council' });
  assert.equal(state.floorAreaMaxM2, 60);
  assert.equal(state.label, '60 m2 limit (Housing SEPP)');
  assert.equal(state.flagged, false);
  assert.deepEqual(state.popups, []);
  const tam = pickLimits(typeRules, { state: 'NSW', buildingType: 'secondary_dwelling', zone: 'R1', lotAreaM2: 700, councilSlug: 'tamworth-regional-council', principalFloorAreaM2: 280 });
  assert.equal(tam.floorAreaMaxM2, 70, 'greater of 60 m2 or 25 percent of the 280 m2 house (Tamworth LEP cl 5.4(9))');
  assert.match(tam.floorAreaRule.source.clause, /5\.4\(9\)/);
  const tamRural = pickLimits(typeRules, { state: 'NSW', buildingType: 'secondary_dwelling', zone: 'RU1', lotAreaM2: 40000, councilSlug: 'tamworth-regional-council' });
  assert.equal(tamRural.floorAreaMaxM2, 130);
  assert.equal(tamRural.maxDistanceFromHouseM, 100);
  assert.equal(pickLimits(typeRules, { state: 'NSW', buildingType: 'dwelling' }), null);
});

test('limits: secondary and unverified values are used with the guidance popup', () => {
  const clarence = pickLimits(typeRules, { state: 'NSW', buildingType: 'secondary_dwelling', zone: 'R1', lotAreaM2: 800, councilSlug: 'clarence-valley-council' });
  assert.equal(clarence.floorAreaMaxM2, 60);
  assert.equal(clarence.flagged, true);
  assert.ok(clarence.popups.some((p) => p.text === GUIDANCE_POPUP));
  assert.equal(GUIDANCE_POPUP, 'From council guidance, not the planning scheme. Check with council.');
  const gunnedah = pickLimits(typeRules, { state: 'NSW', buildingType: 'secondary_dwelling', zone: 'R1', lotAreaM2: 800, councilSlug: 'gunnedah-shire-council' });
  assert.ok(gunnedah.popups.some((p) => p.id === 'guidance'));
  assert.match(gunnedah.label, /check with council/);
});

test('limits: QLD default 70 m2 with a check with council popup, and QLD council figures by LGA', () => {
  const dflt = pickLimits(typeRules, { state: 'QLD', buildingType: 'secondary_dwelling', lotAreaM2: 600, councilSlug: null });
  assert.equal(dflt.floorAreaMaxM2, 70);
  assert.equal(DEFAULT_CAP_M2.QLD, 70);
  assert.equal(dflt.floorAreaDefault, true);
  assert.ok(dflt.popups.some((p) => p.id === 'default-cap' && /Check with council/.test(p.text)));
  assert.equal(pickLimits(typeRules, { state: 'NSW', buildingType: 'secondary_dwelling', zone: 'R2', lotAreaM2: 600, councilSlug: 'no-such-council' }).floorAreaMaxM2, 60);
  const logan = pickLimits(typeRules, { state: 'QLD', buildingType: 'secondary_dwelling', lotAreaM2: 800, councilSlug: 'logan' });
  assert.equal(logan.floorAreaMaxM2, 70);
  assert.equal(logan.maxDistanceFromHouseM, 20);
  assert.equal(logan.flagged, false, 'Logan is verified scheme text');
  assert.equal(pickLimits(typeRules, { state: 'QLD', buildingType: 'secondary_dwelling', lotAreaM2: 1200, councilSlug: 'logan' }).floorAreaMaxM2, 100);
  const mb = pickLimits(typeRules, { state: 'QLD', buildingType: 'secondary_dwelling', lotAreaM2: 600, councilSlug: 'moreton-bay' });
  assert.equal(mb.floorAreaMaxM2, 45);
  assert.ok(mb.popups.some((p) => p.id === 'guidance'), 'a fact sheet value shows the popup');
  assert.equal(pickLimits(typeRules, { state: 'QLD', buildingType: 'secondary_dwelling', lotAreaM2: 600, councilSlug: 'townsville' }).floorAreaMaxM2, 90);
  // QLD council index covers the researched LGAs
  const slugs = typeRules.index.QLD.map((c) => c.lga_slug);
  for (const s of ['townsville', 'logan', 'gympie', 'fraser-coast', 'bundaberg', 'mackay', 'lockyer-valley', 'moreton-bay', 'cairns', 'ipswich', 'sunshine-coast']) assert.ok(slugs.includes(s), s);
  assert.equal(limitZoneMatch({ zones: ['Low density residential'] }, { zone: 'QLD', zoneName: null, state: 'QLD' }).assumed, true);
});

test('limits: a NSW lot under 450 m2 with a granny flat is allowed, with the council DA popup', () => {
  const l = pickLimits(typeRules, { state: 'NSW', buildingType: 'secondary_dwelling', zone: 'R2', lotAreaM2: 420, councilSlug: 'penrith-city-council' });
  assert.equal(l.under450, true);
  assert.ok(l.popups.some((p) => p.text === UNDER_450_POPUP));
  assert.equal(UNDER_450_POPUP, 'Under 450 m2, no fast-track certificate. Council DA needed.');
  assert.ok(planSetNotes(l).notes.includes(UNDER_450_POPUP));
  const ok = pickLimits(typeRules, { state: 'NSW', buildingType: 'secondary_dwelling', zone: 'R2', lotAreaM2: 450, councilSlug: 'penrith-city-council' });
  assert.equal(ok.under450, undefined);
  assert.equal(pickLimits(typeRules, { state: 'QLD', buildingType: 'secondary_dwelling', lotAreaM2: 400, councilSlug: 'logan' }).under450, undefined, 'a NSW rule only');
});

test('limit checks: over the floor area limit names the rule and the figure, offers a smaller design or the spot that fits, and the plan set carries a note', () => {
  const l = pickLimits(typeRules, { state: 'NSW', buildingType: 'secondary_dwelling', zone: 'R2', lotAreaM2: 700, councilSlug: 'penrith-city-council' });
  const checks = limitChecks(l, { floorAreaM2: 72, distanceFromHouseM: 4 });
  assert.equal(checks.length, 1);
  assert.match(checks[0].text, /72 m2/);
  assert.match(checks[0].text, /60 m2/);
  assert.match(checks[0].text, /Housing SEPP/);
  assert.match(checks[0].text, /smaller design/);
  assert.match(checks[0].text, /spot that fits/);
  assert.deepEqual(checks[0].offers, ['smaller', 'spot']);
  const notes = planSetNotes(l, checks);
  assert.match(notes.notes[0], /^Limit not met: /);
  assert.equal(notes.limitLine, '60 m2 limit (Housing SEPP)');
  assert.match(notes.sourceLine, /Housing\) 2021, s 52\(2\)\(c\)/);
  assert.equal(limitChecks(l, { floorAreaM2: 59.5 }).length, 0);
  const tam = pickLimits(typeRules, { state: 'NSW', buildingType: 'secondary_dwelling', zone: 'RU1', lotAreaM2: 40000, councilSlug: 'tamworth-regional-council' });
  assert.equal(limitChecks(tam, { distanceFromHouseM: 130 })[0].kind, 'distance');
  const none = limitChecks({ ...l, floorAreaMaxM2: 60 }, { floorAreaM2: 100 }).map((c) => c.text).join(' ');
  assert.ok(!/[–—]/.test(none) && !/compliant/i.test(none), 'no dashes, never the word compliant');
});

// Placement ------------------------------------------------------------------------------------------------------------------------
const P = (x, y) => ({ x, y });
const lot = [P(0, 0), P(15000, 0), P(15000, 40000), P(0, 40000)];
const env = [P(900, 4500), P(14100, 4500), P(14100, 37000), P(900, 37000)];
const house = [P(2500, 6000), P(12500, 6000), P(12500, 18000), P(2500, 18000)];
const inside = (R, poly) => R.every((p) => p.x >= Math.min(...poly.map((q) => q.x)) - 1 && p.x <= Math.max(...poly.map((q) => q.x)) + 1 && p.y >= Math.min(...poly.map((q) => q.y)) - 1 && p.y <= Math.max(...poly.map((q) => q.y)) + 1);

test('placement: lands in the rear yard behind the house, clear of it and of existing buildings, longest side along the lot', () => {
  const shed = [P(1500, 30000), P(5500, 30000), P(5500, 33000), P(1500, 33000)];
  const r = planRearPlacement({ boundary: lot, envelope: env, frontEdge: { a: lot[0], b: lot[1] }, house, obstacles: [shed], widthMm: 9600, depthMm: 6200, floorAreaMaxM2: 60 });
  assert.equal(r.ok && r.fits, true);
  assert.ok(r.polygon.every((p) => p.y >= 6000), 'behind the main house building line');
  assert.ok(r.polygon.every((p) => p.y > 18000 + 1799), 'in the rear yard, clear of the house by the 1.8 m separation');
  assert.ok(polyDistance(r.polygon, house) >= 1799);
  assert.ok(polyDistance(r.polygon, shed) >= 1799, 'clear of the existing building');
  assert.ok(inside(r.polygon, env), 'inside the setbacks for its own type');
  assert.ok(r.polygon.every((p) => p.x >= 0 && p.x <= 15000 && p.y >= 0 && p.y <= 40000), 'never over a boundary');
  assert.equal(Math.abs(r.longAxis.y), 1, 'the lot is deeper than wide: the long side runs along the lot');
  assert.equal(r.widthMm, 6200);
  assert.equal(r.depthMm, 9600);
  assert.ok(r.largestRect && r.largestRect.areaM2 > 100, 'the largest clear rectangle was searched');
  // not simply centred on the lot: it sits in the clear space, not on the house
  assert.ok(r.centre.y > 20000);
});

test('placement: a distance from the house limit keeps it close, a custom separation is honoured', () => {
  const near = planRearPlacement({ boundary: lot, envelope: env, frontEdge: { a: lot[0], b: lot[1] }, house, widthMm: 9600, depthMm: 6200, maxDistanceFromHouseMm: 10000, separationMm: 3000 });
  assert.equal(near.fits, true);
  assert.ok(near.distanceFromHouseMm <= 10000 && near.distanceFromHouseMm >= 2999);
});

test('placement: nothing fits, so it offers the largest design that fits or a custom size, and never places over a boundary', () => {
  const r = planRearPlacement({ boundary: lot, envelope: env, frontEdge: { a: lot[0], b: lot[1] }, house, widthMm: 14000, depthMm: 20000, floorAreaMaxM2: 60 });
  assert.equal(r.ok, true);
  assert.equal(r.fits, false);
  assert.equal(r.polygon, undefined, 'no position is given');
  assert.ok(r.largestRect.widthMm > 10000);
  assert.ok(r.customSizeMm.widthMm * r.customSizeMm.depthMm <= 60e6, 'the custom size stays inside the floor area limit');
  const designs = [{ id: 'big', name: 'Big', widthMm: 14000, depthMm: 12000 }, { id: 'mid', name: 'Mid', widthMm: 9600, depthMm: 6200 }, { id: 'small', name: 'Small', widthMm: 6000, depthMm: 4000 }];
  assert.equal(largestDesignThatFits(designs, r.largestRect, 60).id, 'mid', 'the largest design that fits and meets the 60 m2 limit');
  assert.equal(largestDesignThatFits(designs, { widthMm: 3000, depthMm: 3000 }, 60), null);
  assert.deepEqual(customSizeFor({ widthMm: 10000, depthMm: 10000 }, 60), { widthMm: 7700, depthMm: 7700 });
  // a house that fills the width: no clear rear access path
  const wide = [P(900, 6000), P(14100, 6000), P(14100, 18000), P(900, 18000)];
  const blocked = planRearPlacement({ boundary: lot, envelope: env, frontEdge: { a: lot[0], b: lot[1] }, house: wide, widthMm: 6000, depthMm: 4000 });
  assert.equal(blocked.fits, false);
  assert.equal(blocked.reason, 'no_access');
  assert.equal(planRearPlacement({ boundary: lot, envelope: null, frontEdge: { a: lot[0], b: lot[1] }, widthMm: 5000, depthMm: 5000 }).ok, false);
});

// The project level wrapper ---------------------------------------------------------------------------------------------------------
function grannyOnLot() {
  const store = createStore(normalLot(), { autosave: false });
  const gf = catalogue.createFromTemplate('granny_flat');
  store.apply('Place', (p) => { p.levels = []; placeHouse(p, gf, { x: 10000, y: 6000, rotation: 0 }); p.placedHouse = { id: 'granny_flat', name: 'Granny flat, 2 bedroom' }; addExistingBuilding(p, { name: 'EXISTING DWELLING', x: 10000, y: 11500, widthMm: 12000, depthMm: 9000 }); });
  return store;
}

test('project: a granny flat design is a secondary dwelling, a shed an outbuilding, and the spot is in the rear yard', () => {
  const store = grannyOnLot();
  const p = store.project;
  assert.equal(buildingTypeOf(p), 'secondary_dwelling');
  assert.equal(buildingTypeOf({ type: 'shed', levels: [] }), 'outbuilding');
  assert.equal(buildingTypeOf({ type: 'house', levels: [] }), 'dwelling');
  const f = fitHouse(p);
  assert.equal(f.ok && f.fits, true, f.message);
  assert.match(f.message, /rear yard/);
  const t = structuredClone(p);
  if (f.rotateDeg) rotateHouse(t, f.rotateDeg, houseCentre(t));
  translateHouse(t, f.dx, f.dy);
  const hull = buildingHull(t);
  const ex = existingBuildingsOf(t)[0].poly;
  assert.ok(polyDistance(hull, ex) >= 1799, 'clear of the main house by the separation');
  assert.ok(hull.every((q) => q.y > ex[2].y), 'behind the main house');
  assert.ok(hull.every((q) => q.x >= 900 - 2 && q.x <= 19100 + 2 && q.y <= 37000 + 2), 'inside the setbacks');
});

test('project: type checks read the lot limits and flag a design over the floor area limit', () => {
  const store = grannyOnLot();
  const p = store.project;
  p.site.lot.typeLimits = pickLimits(typeRules, { state: 'NSW', buildingType: 'secondary_dwelling', zone: 'R2', lotAreaM2: 800, councilSlug: 'penrith-city-council' });
  const c = typeChecks(p);
  assert.equal(c.buildingType, 'secondary_dwelling');
  assert.equal(c.limits.floorAreaMaxM2, 60);
  assert.equal(c.checks.filter((x) => x.kind === 'floorArea').length, 0, 'the 59.5 m2 catalogue granny flat meets the limit');
  p.site.lot.typeLimits = { ...p.site.lot.typeLimits, floorAreaMaxM2: 40, label: limitLabel({ ...p.site.lot.typeLimits, floorAreaMaxM2: 40 }) };
  const c2 = typeChecks(p);
  assert.equal(c2.checks[0].kind, 'floorArea');
  assert.match(c2.notes.notes[0], /^Limit not met: /);
  assert.ok(c2.popups.some((x) => x.id === 'limit-floorArea'));
  // the real fit when nothing fits: the largest clear rectangle is reported
  const tiny = fitRearBuilding({ ...structuredClone(p), site: { ...p.site, lot: { ...p.site.lot, envelope: [P(900, 4500), P(5000, 4500), P(5000, 9000), P(900, 9000)] } } });
  assert.equal(tiny.ok, true);
  assert.equal(tiny.fits, false);
  assert.match(tiny.message, /smaller granny flat or a custom size/);
});

// The setback stage: building type through loadRuleSet, siteLotSetbacks and computeSetbacks ----------------------------------------------
import { computeSetbacks, setbackInputsFor } from '../src/site/setback-stage.js';
import { loadRuleSet } from '../src/site/setback-data.js';
const fetchImpl = async (url) => {
  const f = decodeURIComponent(String(url).split('/').pop());
  try { const j = JSON.parse(fs.readFileSync(new URL(f, D), 'utf8')); return { ok: true, status: 200, json: async () => j }; } catch { return { ok: false, status: 404, json: async () => ({}) }; }
};

test('setback stage: a granny flat on a NSW lot gets its own rules, limits and source text', async () => {
  const store = grannyOnLot();
  const p = store.project;
  p.site.lot.state = 'NSW'; p.site.lot.lga = 'PENRITH'; p.site.lot.zoning = { code: 'R2', name: 'Low Density Residential' }; p.site.lot.areaM2 = 800;
  assert.equal(setbackInputsFor(p, p.site.lot).buildingType, 'secondary_dwelling');
  const r = await computeSetbacks(p, p.site.lot, { fetchImpl, base: 'http://localhost/data/setbacks/' });
  assert.ok(r.setbacks, JSON.stringify(r.attempts));
  assert.equal(r.setbacks.buildingType, 'secondary_dwelling');
  assert.equal(r.limits.label, '60 m2 limit (Housing SEPP)');
  assert.ok(r.setbacks.ruleSourceText.length > 20);
  assert.ok(Array.isArray(r.envelope) && r.envelope.length >= 3);
  // the dwelling path loads no type rules and carries no limits
  p.placedHouse = { id: 'house_double', name: 'House' }; p.name = 'House';
  assert.equal(setbackInputsFor(p, p.site.lot).buildingType, 'dwelling');
  const rs = await loadRuleSet(p.site.lot, { fetchImpl, base: 'http://localhost/data/setbacks/' });
  assert.equal(rs.typeRules, null);
});

test('setback stage: a QLD lot is keyed by LGA and gets the QLD granny flat limit', async () => {
  const store = grannyOnLot();
  const p = store.project;
  p.site.lot.state = 'QLD'; p.site.lot.lga = 'LOGAN CITY'; p.site.lot.zoning = null; p.site.lot.areaM2 = 800;
  const rs = await loadRuleSet(p.site.lot, { fetchImpl, base: 'http://localhost/data/setbacks/', buildingType: 'secondary_dwelling' });
  assert.equal(rs.councils[0].lga_slug, 'logan');
  const r = await computeSetbacks(p, p.site.lot, { fetchImpl, base: 'http://localhost/data/setbacks/' });
  assert.equal(r.limits.floorAreaMaxM2, 70);
  assert.equal(r.limits.maxDistanceFromHouseM, 20);
  p.site.lot.lga = 'SOME UNKNOWN COUNCIL';
  const r2 = await computeSetbacks(p, p.site.lot, { fetchImpl, base: 'http://localhost/data/setbacks/' });
  assert.equal(r2.limits.floorAreaMaxM2, 70);
  assert.equal(r2.limits.floorAreaDefault, true);
  assert.ok(r2.limits.popups.some((x) => /Check with council/.test(x.text)));
});

test('check step: the popup list comes from the project and a house has none', async () => {
  const { typePopupsOf } = await import('../src/flow/type-popups.js');
  const p = grannyOnLot().project;
  p.site.lot.typeLimits = pickLimits(typeRules, { state: 'NSW', buildingType: 'secondary_dwelling', zone: 'R2', lotAreaM2: 400, councilSlug: 'clarence-valley-council' });
  const ids = typePopupsOf(p).map((x) => x.id);
  assert.ok(ids.includes('guidance') && ids.includes('under-450'));
  p.placedHouse = { id: 'house_double', name: 'House' }; p.name = 'House';
  assert.deepEqual(typePopupsOf(p), []);
});

test('review fixes: SEPP band edges are inclusive at 900 m2 and 1500 m2', () => {
  const rear = (areaM2, h) => pickRulesDetailed(null, { ...base, lotAreaM2: areaM2, buildingHeightM: h, buildingType: 'secondary_dwelling' }, { fallbacks }).picked.rear.minM;
  assert.equal(rear(900, 3.5), 3, 'a 900 m2 lot is in the "450 to 900 m2" band');
  assert.equal(rear(900, 6.5), 8, 'capped at 8 m on a 900 m2 lot');
  assert.equal(rear(900.5, 3.5), 5);
  assert.equal(rear(1500, 3.5), 5, 'a 1500 m2 lot is in the "over 900 to 1500 m2" band');
  assert.equal(rear(1500.5, 3.5), 10);
});

test('review fixes: the 4.8 m shed height (secondary dwelling CDC only) is not a general shed limit; exempt shed thresholds say approval needed', () => {
  assert.ok(!typeRules.limits.some((l) => l.buildingType === 'outbuilding' && l.limit === 4.8), 'not in the data');
  const withCdc = { limits: [{ state: 'NSW', council: 'STATE', buildingType: 'outbuilding', field: 'heightMaxM', limit: 4.8, zones: ['R2'], conditions: {}, pathway: 'complying (with secondary dwelling CDC)', status: 'verified', source: {} }] };
  assert.equal(pickLimits(withCdc, { state: 'NSW', buildingType: 'outbuilding', zone: 'R2', lotAreaM2: 600 }).heightMaxM, undefined, 'ignored even if present');
  const shed = pickLimits(typeRules, { state: 'NSW', buildingType: 'outbuilding', zone: 'R2', lotAreaM2: 600 });
  assert.equal(shed.floorAreaMaxM2, 20);
  assert.equal(shed.advisoryFloorArea, true);
  assert.match(shed.label, /^20 m2 without approval/);
  const ck = limitChecks(shed, { floorAreaM2: 36, heightM: 3.6 });
  assert.deepEqual(ck.map((c) => c.kind).sort(), ['approvalFloorArea', 'approvalHeight']);
  for (const c of ck) { assert.match(c.text, /needs council approval/); assert.ok(!/[–—]|compliant/i.test(c.text)); }
  const notes = planSetNotes(shed, ck).notes;
  assert.ok(notes.every((n) => !/^Limit not met/.test(n)), 'an exempt threshold is not a limit not met');
});
