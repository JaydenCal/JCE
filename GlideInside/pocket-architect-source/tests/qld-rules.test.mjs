// Queensland setbacks and limits: the State default (QDC MP1.1 under 450 m2, MP1.2 from 450 m2), the council alternative provisions,
// granny flat and shed limits by council, and a scan of the built data (no rejected rule, no QHC_future rule).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { pickRulesDetailed } from '../src/site/setbacks.js';
import { pickLimits } from '../src/site/building-type.js';
import { loadRuleSet, clearSetbackCache } from '../src/site/setback-data.js';
import { siteLotSetbacks } from '../src/site/setbacks.js';

const D = new URL('../../website-live/plan-studio/data/setbacks/', import.meta.url);
const rd = (f) => JSON.parse(fs.readFileSync(new URL(f, D), 'utf8'));
const fallbacks = { QLD: rd('fallbacks.json').QLD };
const typeRules = rd('type-rules.json');
const council = (slug) => (typeRules.qldRules[slug] ? { lga_slug: slug, council: slug, status: 'ready', rules: typeRules.qldRules[slug], dcp: slug } : null);
const base = { state: 'QLD', zone: 'QLD', storeys: 1, lotWidthM: 15, cornerLot: false, buildingHeightM: 4.5, streetType: 'access' };
const pick = (slug, extra = {}) => pickRulesDetailed(slug ? council(slug) : null, { ...base, ...extra }, { fallbacks }).picked;
const MP12 = 'QDC MP1.2 (default, council planning scheme may vary)';

test('QLD 600 m2 lot in an unknown council gets MP1.2 with the check with council flag', () => {
  const p = pick(null, { lotAreaM2: 600 });
  assert.ok(p, 'a lot over 450 m2 now has setbacks (GAP-01)');
  assert.equal(p.basis, MP12);
  assert.equal(p.front.minM, 6);
  assert.equal(p.side.minM, 1.5);
  assert.equal(p.rear.minM, 1.5);
  assert.equal(p.flag, 'check_with_council');
  assert.ok(!p.front.flag, 'the 6 m road setback is verified');
  assert.equal(p.side.flag, 'check_with_council', 'side and rear are secondary values');
  assert.match(p.side.clause, /MP1\.2/);
  assert.ok(p.side.quote && p.side.quote.length > 20, 'the quote stays available');
  assert.ok(p.side.sourceUrl, 'the source URL stays available for the rule source line');
  assert.ok(p.garage && p.garage.minM == null && /side and rear boundaries only/.test(p.garage.note), 'class 10a exception noted, no 0 m garage street setback');
});

test('QLD MP1.2 side and rear grow with the building height, and no 4.5 m road setback option is coded', () => {
  const at = (h) => pick(null, { lotAreaM2: 700, buildingHeightM: h });
  assert.equal(at(4.5).side.minM, 1.5);
  assert.equal(at(6).side.minM, 2);
  assert.equal(at(8.5).rear.minM, 2.5);
  assert.equal(at(11).side.minM, 3);
  for (const h of [4.5, 8.5]) assert.equal(at(h).front.minM, 6, 'road setback 6 m at every height');
  const all = JSON.stringify(rd('fallbacks.json').QLD.rules.filter((r) => /mp12/.test(r.id)).map((r) => [r.front, r.secondaryFront]));
  assert.ok(!/"minM":4\.5/.test(all));
  const c = pick(null, { lotAreaM2: 700, cornerLot: true });
  assert.equal(c.secondaryFront.minM, 6);
  assert.equal(c.secondaryFront.flag, 'check_with_council');
});

test('QLD 300 m2 lot keeps MP1.1, and 450 m2 is the first MP1.2 lot', () => {
  const small = pick(null, { lotAreaM2: 300 });
  assert.match(small.basis, /^QDC MP1\.1/);
  assert.equal(small.front.minM, 3);
  assert.equal(pick(null, { lotAreaM2: 449.9 }).basis.slice(0, 12), 'QDC MP1.1 (d');
  const edge = pick(null, { lotAreaM2: 450 });
  assert.equal(edge.basis, MP12);
});

test('QLD council alternative provisions: Cairns (by zone), Mackay, Toowoomba under 450 m2, Livingstone, Cassowary Coast', () => {
  const cairnsRR = pick('cairns', { lotAreaM2: 8000, zoneName: 'Rural residential' });
  assert.equal(cairnsRR.basis, 'Council planning scheme (alternative provisions to the QDC)');
  assert.deepEqual([cairnsRR.front.minM, cairnsRR.side.minM, cairnsRR.rear.minM], [6, 3, 3]);
  assert.match(cairnsRR.front.clause, /Table 1\.6\.b/);
  assert.ok(cairnsRR.front.sourceUrl);
  assert.equal(pick('cairns', { lotAreaM2: 8000, zoneName: 'Conservation' }).front.minM, 20);
  assert.equal(pick('cairns', { lotAreaM2: 600 }).basis, MP12, 'Cairns urban zones follow the QDC');
  // Mackay: the residential zone rule stands in for the unknown zone: 4.5 m road setback, side and rear from the State default
  const mk = pick('mackay', { lotAreaM2: 600 });
  assert.equal(mk.front.minM, 4.5);
  assert.match(mk.front.note, /zone is not known/);
  assert.equal(mk.side.basis, MP12);
  assert.ok(mk.councilSlots.includes('front'));
  assert.equal(pick('mackay', { lotAreaM2: 20000, zoneName: 'Rural' }).side.minM, 10);
  // Toowoomba: small lot code under 450 m2 only
  const tw = pick('toowoomba', { lotAreaM2: 300 });
  assert.deepEqual([tw.front.minM, tw.side.minM, tw.rear.minM], [4, 1.2, 1.2]);
  assert.equal(pick('toowoomba', { lotAreaM2: 600 }).basis, MP12);
  const lv = pick('livingstone', { lotAreaM2: 600 });
  assert.deepEqual([lv.front.minM, lv.side.minM, lv.rear.minM], [3, 1.5, 1.5]);
  assert.equal(lv.flag, null, 'verified council values carry no badge');
  assert.equal(pick('cassowary-coast', { lotAreaM2: 600 }).front.minM, 6);
  assert.equal(pick('scenic-rim', { lotAreaM2: 800 }).secondaryFront, null, 'not a corner lot');
  assert.equal(pick('somerset', { lotAreaM2: 800, zoneName: 'Rural' }).side.minM, 15);
  assert.equal(pick('western-downs', { lotAreaM2: 5000, zoneName: 'Rural residential' }).front.minM, 15);
  assert.equal(pick('mount-isa', { lotAreaM2: 700 }).front.minM, 6);
});

const lim = (slug, bt, area, extra = {}) => pickLimits(typeRules, { state: 'QLD', buildingType: bt, councilSlug: slug, lotAreaM2: area, zone: 'QLD', ...extra });

test('QLD granny flat limits: Mareeba distance by lot size, council caps, default 70 m2 with popup', () => {
  assert.equal(lim('mareeba', 'secondary_dwelling', 15000).maxDistanceFromHouseM, 10);
  assert.equal(lim('mareeba', 'secondary_dwelling', 20000).maxDistanceFromHouseM, 10, '2 ha or less');
  assert.equal(lim('mareeba', 'secondary_dwelling', 25000).maxDistanceFromHouseM, 20, 'over 2 ha');
  assert.equal(lim('mareeba', 'secondary_dwelling', 25000).floorAreaMaxM2, 100);
  assert.equal(lim('mareeba', 'secondary_dwelling', 25000).flagged, true);
  const want = { 'cassowary-coast': [60, 10], livingstone: [80, null], 'scenic-rim': [60, 20], douglas: [80, null], gympie: [70, 20], townsville: [90, 20], logan: [70, 20], isaac: [80, 10] };
  for (const [slug, [fa, dist]] of Object.entries(want)) {
    const l = lim(slug, 'secondary_dwelling', 600);
    assert.equal(l.floorAreaMaxM2, fa, `${slug} floor area`);
    if (dist != null) assert.equal(l.maxDistanceFromHouseM, dist, `${slug} distance`);
    assert.equal(l.floorAreaDefault, false, `${slug} has a council figure`);
  }
  const g = lim('goondiwindi', 'secondary_dwelling', 900);
  assert.equal(g.floorAreaMaxM2, 50);
  assert.equal(g.lotAreaMinM2, 800);
  assert.equal(lim('goondiwindi', 'secondary_dwelling', 600).lotBelowMinimum, true);
  // no figure: the QLD default stays, with the popup
  for (const slug of ['toowoomba', 'somerset', 'mount-isa', 'unknown-council']) {
    const d = lim(slug, 'secondary_dwelling', 600);
    assert.equal(d.floorAreaMaxM2, 70, slug);
    assert.equal(d.floorAreaDefault, true);
    assert.ok(d.popups.some((p) => p.id === 'default-cap'));
  }
  // Cook: 50 percent of the house, only when the house floor area is known
  assert.equal(lim('cook', 'secondary_dwelling', 600).floorAreaDefault, true);
  assert.equal(lim('cook', 'secondary_dwelling', 600, { principalFloorAreaM2: 180 }).floorAreaMaxM2, 90);
  // Cairns: lot size minimum and the zone assumption said in the source line
  const c = lim('cairns', 'secondary_dwelling', 600);
  assert.equal(c.floorAreaMaxM2, 70);
  assert.match(c.ruleSourceText, /zone is not known/);
});

test('QLD shed limits: area and height by council', () => {
  const gy = lim('gympie', 'outbuilding', 500);
  assert.equal(gy.floorAreaMaxM2, 36);
  assert.equal(gy.heightMaxM, 3.5);
  assert.equal(gy.advisoryFloorArea, true, 'a referral trigger, not a cap');
  assert.equal(lim('gympie', 'outbuilding', 3000).floorAreaMaxM2, 100);
  assert.equal(lim('scenic-rim', 'outbuilding', 500).floorAreaMaxM2, 55);
  assert.equal(lim('scenic-rim', 'outbuilding', 1500).floorAreaMaxM2, 110);
  assert.equal(lim('scenic-rim', 'outbuilding', 3000).floorAreaMaxM2, 200);
  assert.equal(lim('mount-isa', 'outbuilding', 700).floorAreaMaxM2, 100);
  assert.equal(lim('mount-isa', 'outbuilding', 700).heightMaxM, 4.5);
  assert.equal(lim('mackay', 'outbuilding', 300).heightMaxM, 2.7);
  assert.equal(lim('mackay', 'outbuilding', 500).heightMaxM, 5);
  assert.equal(lim('livingstone', 'outbuilding', 600).heightMaxM, 5);
  const shedSetback = pickRulesDetailed(council('gympie'), { ...base, lotAreaM2: 500, buildingType: 'outbuilding' }, { fallbacks }).picked;
  assert.equal(shedSetback.front.minM, 6);
  assert.equal(shedSetback.typeRules.slots.front.used, 'outbuilding');
});

test('built data: no rejected rule and no QHC_future rule is ever used', () => {
  const fb = rd('fallbacks.json');
  const tr = typeRules;
  const bad = (o) => /QHC_future/.test(JSON.stringify(o.conditions || '')) || o.pathway === 'QHC_future' || o.status === 'rejected' || /queensland-housing-code/i.test(JSON.stringify(o.source || o.sourceUrl || ''));
  assert.ok(!tr.limits.some(bad), 'limits');
  for (const rules of Object.values(tr.qldRules)) assert.ok(!rules.some((r) => bad(r) || /queensland-housing-code/i.test(r.sourceUrl || '')), 'qldRules');
  assert.ok(!fb.QLD.rules.some((r) => bad(r) || /queensland-housing-code|housing\.qld\.gov\.au/i.test(r.sourceUrl || '')), 'fallbacks QLD');
  // the QHC figures (5 m front, 5.6 m garage) are not the default: MP1.2 is 6 m
  assert.equal(pick(null, { lotAreaM2: 800 }).front.minM, 6);
  // and against the reviewed file itself
  const r2File = '/home/claude/research/round2/rules-consolidated-r2.json';
  if (fs.existsSync(r2File)) {
    const r2 = JSON.parse(fs.readFileSync(r2File, 'utf8'));
    const slugOf = (n) => String(n).toLowerCase().replace(/\s+/g, '-');
    for (const r of r2.rejected) {
      const council = slugOf(r.council);
      if (typeof r.value !== 'number') continue;
      const hit = tr.limits.find((l) => l.council === council && l.buildingType === r.use && l.limit === r.value && l.source.clause === r.source.clause);
      assert.ok(!hit, `rejected rule used: ${r.council} ${r.field} ${r.value}`);
    }
    for (const r of r2.rules.filter((x) => x.state === 'QLD' && x.council === 'STATE' && x.conditions && x.conditions.pathway === 'QHC_future')) {
      const hit = tr.limits.find((l) => l.council === 'STATE' && l.state === 'QLD' && l.source.url === r.source.url);
      assert.ok(!hit, 'QHC_future rule in limits');
    }
  }
});

test('QLD text rules: no em or en dash and never the word compliant in the user facing rule text', () => {
  const texts = [];
  const walk = (o) => { if (typeof o === 'string') texts.push(o); else if (o && typeof o === 'object') Object.values(o).forEach(walk); };
  walk(Object.values(typeRules.qldRules)); walk(rd('fallbacks.json').QLD.rules); walk(typeRules.limits.filter((l) => l.state === 'QLD'));
  for (const t of texts) {
    assert.ok(!/[–—]/.test(t), `dash in: ${t.slice(0, 60)}`);
    assert.ok(!/compliant/i.test(t), `compliant in: ${t.slice(0, 60)}`);
  }
});

test('QLD lot end to end: rule set loads the council provisions and the State default, and the envelope is built', async () => {
  const fetchImpl = async (url) => {
    const f = String(url).split('/data/setbacks/')[1];
    return fs.existsSync(new URL(f, D)) ? { ok: true, status: 200, json: async () => rd(f) } : { ok: false, status: 404 };
  };
  const sq = (w, d) => [{ x: 0, y: 0 }, { x: w, y: 0 }, { x: w, y: d }, { x: 0, y: d }];
  const lot = (lga, areaM2, w, d) => ({ state: 'QLD', lga, boundary: sq(w, d), frontEdges: [0], frontageConfirmed: true, areaM2, origin: { e: 1, n: 2 }, lotLabel: 'Lot 1' });
  clearSetbackCache();
  const big = lot('SOMEWHERE ELSE', 600, 15000, 40000);
  const rs = await loadRuleSet(big, { fetchImpl, base: 'http://x/data/setbacks/' });
  const r = siteLotSetbacks(big, rs, { buildingHeightM: 4.5, storeys: 1, streetType: 'access' });
  assert.equal(r.setbacks.basis, MP12);
  assert.equal(r.setbacks.flag, 'check_with_council');
  assert.ok(r.envelope && r.envelope.length >= 3, 'a lot over 450 m2 now has an envelope');
  const mk = lot('MACKAY REGIONAL', 600, 15000, 40000);
  const rs2 = await loadRuleSet(mk, { fetchImpl, base: 'http://x/data/setbacks/' });
  assert.equal(rs2.councils.length, 1);
  assert.equal(siteLotSetbacks(mk, rs2, { buildingHeightM: 4.5, storeys: 1 }).setbacks.front.minM, 4.5);
});

test('QLD corner lot: the second road is never set back further than a council road setback, and the State value stays a check with council estimate', () => {
  const liv = pick('livingstone', { lotAreaM2: 600, cornerLot: true });
  assert.equal(liv.front.minM, 3);
  assert.equal(liv.secondaryFront.minM, 3, 'the scheme road setback replaces the QDC road setback for the second road');
  assert.equal(liv.secondaryFront.flag, 'check_with_council');
  assert.equal(pick('mackay', { lotAreaM2: 700, cornerLot: true }).secondaryFront.minM, 4.5);
  assert.equal(pick('scenic-rim', { lotAreaM2: 800, cornerLot: true }).secondaryFront.minM, 3, 'a council corner value is kept');
  const state = pick(null, { lotAreaM2: 700, cornerLot: true }).secondaryFront;
  assert.equal(state.minM, 6);
  assert.equal(state.flag, 'check_with_council');
  assert.match(state.note, /estimate/);
  assert.match(state.note, /24 m wide/);
  assert.ok(!/[–—]/.test(state.note) && !/compliant/i.test(state.note));
});
