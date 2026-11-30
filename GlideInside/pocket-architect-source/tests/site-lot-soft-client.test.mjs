// Client side of the same incident: a lot that arrives with no council, no zone, an unknown council or odd setback data must still give a
// lot (with the default envelope), never an exception.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { findCouncil, siteLotSetbacks } from '../src/site/setbacks.js';
import { loadRuleSet, clearSetbackCache } from '../src/site/setback-data.js';
import { computeSetbacks } from '../src/site/setback-stage.js';
import { defaultEnvelope, zoneDwellingNote } from '../src/site/default-setbacks.js';
import { customRulesOn, needsCustomRules, effectiveRules } from '../src/site/custom-rules.js';

const dir = fileURLToPath(new URL('../../website-live/plan-studio/data/setbacks/', import.meta.url));
const have = existsSync(dir + 'index.json');
const sq = (w, d) => [{ x: 0, y: 0 }, { x: w, y: 0 }, { x: w, y: d }, { x: 0, y: d }];
const lot = (over) => ({ state: 'NSW', lga: 'CLARENCE VALLEY', boundary: sq(15000, 40000), frontEdges: [0], frontageConfirmed: true, areaM2: 600, zoning: { code: 'R1' }, origin: { e: 1, n: 2 }, lotLabel: 'Lot 75 DP 1308812', ...over });
const project = { levels: [{ elevation: 0, height: 2550, walls: [{ a: { x: 0, y: 0 }, b: { x: 10000, y: 0 } }, { a: { x: 10000, y: 0 }, b: { x: 10000, y: 8000 } }, { a: { x: 10000, y: 8000 }, b: { x: 0, y: 8000 } }, { a: { x: 0, y: 8000 }, b: { x: 0, y: 0 } }], roof: { enabled: true, type: 'hip', pitch: 22.5 } }] };
const json = (b, ok = true, status = 200) => async () => ({ ok, status, json: async () => b });

test('findCouncil: missing, odd or unknown council names give null, never a throw', () => {
  for (const name of [undefined, null, '', 42, {}, 'NOT A COUNCIL', 'CLARENCE VALLEY']) {
    assert.equal(findCouncil([{ lga_slug: 'tamworth-regional-council', council: 'Tamworth Regional Council' }], name), null);
  }
  assert.equal(findCouncil(undefined, 'X'), null);
  assert.equal(findCouncil([{}, { lga_slug: null }], 'X'), null);
});

test('siteLotSetbacks: no zone, no council or an unknown council never throws', () => {
  for (const over of [{ zoning: null }, { zoning: undefined }, { zoning: { code: null, name: null } }, { lga: undefined }, { lga: '' }, { lga: 'UNKNOWN SHIRE' }]) {
    const r = siteLotSetbacks(lot(over), { councils: [], fallbacks: {} });
    assert.ok('setbacks' in r && 'envelope' in r, JSON.stringify(over));
  }
  assert.doesNotThrow(() => siteLotSetbacks(lot(), null));
  assert.doesNotThrow(() => siteLotSetbacks(lot(), { councils: null, fallbacks: null }));
});

test('loadRuleSet: an index with no councils, an unknown LGA or a missing LGA gives an empty council list', async () => {
  clearSetbackCache();
  const f1 = async (url) => (String(url).endsWith('index.json') ? { ok: true, status: 200, json: async () => ({}) } : { ok: true, status: 200, json: async () => ({ NSW: {} }) });
  const a = await loadRuleSet(lot(), { fetchImpl: f1, base: 'http://x/a/' });
  assert.deepEqual(a.councils, []);
  clearSetbackCache();
  const f2 = async (url) => (String(url).endsWith('index.json') ? { ok: true, status: 200, json: async () => ({ councils: [{ lga_slug: 'tamworth-regional-council', council: 'Tamworth Regional Council' }] }) } : { ok: true, status: 200, json: async () => ({}) });
  const b = await loadRuleSet(lot({ lga: undefined }), { fetchImpl: f2, base: 'http://x/b/' });
  const c = await loadRuleSet(lot({ lga: 'CLARENCE VALLEY' }), { fetchImpl: f2, base: 'http://x/b/' });
  assert.deepEqual(b.councils, []);
  assert.deepEqual(c.councils, []);
  assert.equal(c.councilNotFound, 'CLARENCE VALLEY');
});

test('computeSetbacks: failed or odd setback data, an unknown council, no zone: resolves without throwing', async () => {
  for (const [label, fetchImpl, over] of [
    ['404 everywhere', json({}, false, 404), {}],
    ['html instead of json', async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <'); } }), {}],
    ['null json', json(null), {}],
    ['no zone', json({}), { zoning: null }],
    ['no council', json({}), { lga: undefined, zoning: null }],
  ]) {
    clearSetbackCache();
    const r = await computeSetbacks(project, lot(over), { fetchImpl, base: `http://x/${label.replace(/\W/g, '')}/` }).catch((e) => ({ threw: e }));
    assert.ok(!r.threw, `${label}: ${r.threw?.message}`);
  }
});

test('default envelope, zone note and custom rules cope with a lot that has no zone, no council and no frontage', () => {
  assert.doesNotThrow(() => defaultEnvelope(lot({ zoning: null })));
  assert.ok(defaultEnvelope(lot({ zoning: null, lga: undefined })));
  assert.equal(defaultEnvelope(lot({ frontEdges: [] })), null);
  assert.equal(zoneDwellingNote(lot({ zoning: null })), '');
  assert.equal(zoneDwellingNote(null), '');
  assert.doesNotThrow(() => { customRulesOn(lot({ zoning: null })); needsCustomRules(lot({ state: undefined })); effectiveRules({ site: { lot: lot({ lga: undefined }) } }); });
});

test('setback files, when present, still resolve the Tamworth control and give an unknown council the fallback', { skip: !have }, async () => {
  const fetchImpl = async (url) => {
    const f = dir + decodeURIComponent(String(url).split('/').pop());
    return existsSync(f) ? { ok: true, status: 200, json: async () => JSON.parse(readFileSync(f, 'utf8')) } : { ok: false, status: 404, json: async () => ({}) };
  };
  clearSetbackCache();
  const tam = await computeSetbacks(project, lot({ lga: 'TAMWORTH REGIONAL', zoning: { code: 'R2' } }), { fetchImpl, base: 'http://x/data/setbacks/' });
  assert.ok(tam.setbacks);
  clearSetbackCache();
  const cv = await computeSetbacks(project, lot(), { fetchImpl, base: 'http://x/data/setbacks/' });
  assert.ok(cv && 'setbacks' in cv);
});
