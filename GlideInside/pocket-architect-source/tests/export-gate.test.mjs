import test from 'node:test';
import assert from 'node:assert/strict';
import { exportGate, assertExportable, unmetSetbackLines, NO_LOT_MESSAGE, OVER_BOUNDARY_MESSAGE } from '../src/premium/export-gate.js';
import { runExport } from '../src/premium/export-client.js';
import { commonPropertyInfo, strataLotInfo, COMMON_PROPERTY_MESSAGE, STRATA_LOT_MESSAGE } from '../src/site/common-property.js';
import { buildSiteLot } from '../src/site/model.js';
import { siteNotes } from '../src/premium/exporters/eng/siteplan.js';
import { aerialDateLabel } from '../src/site/credits.js';
import { lotChecks, setbackStatusLine } from '../src/site/lot-checks.js';
import { commercialProject } from './helpers/commercial-fixture.mjs';

const noLot = () => { const p = commercialProject({ rows: 'none', width: 20000, depth: 40000, plain: false }); p.site.lot = null; return p; };

test('no lot loaded blocks the plan set with a clear message', async () => {
  const p = noLot();
  assert.deepEqual(exportGate(p, 'pdf').blocks, [NO_LOT_MESSAGE]);
  assert.throws(() => assertExportable(p, 'pdf'), (e) => e.code === 'EXPORT_BLOCKED' && /load|Find your address/i.test(e.message));
  let saved = false;
  await assert.rejects(runExport('pdf', p, { devUnlock: true, save: () => { saved = true; } }), (e) => e.code === 'EXPORT_BLOCKED');
  assert.equal(saved, false);
});

test('3D files are not gated', () => {
  assert.equal(exportGate(noLot(), 'glb').blocks.length, 0);
});

test('lot with a building over the boundary is blocked, a clear lot is not', () => {
  const p = commercialProject({ rows: 'none', width: 20000, depth: 40000, plain: false });
  const c = lotChecks(p);
  const g = exportGate(p, 'pdf');
  if (c.crossesBoundary) assert.deepEqual(g.blocks, [OVER_BOUNDARY_MESSAGE]);
  else assert.equal(g.blocks.length, 0);
  // push the lot boundary in so the building is outside it
  const q = structuredClone(p);
  const xs = q.site.lot.boundary.map((b) => b.x);
  const mid = (Math.min(...xs) + Math.max(...xs)) / 2;
  for (const b of q.site.lot.boundary) b.x = mid + (b.x - mid) * 0.01;
  if (lotChecks(q).crossesBoundary) assert.equal(exportGate(q, 'pdf').blocks[0], OVER_BOUNDARY_MESSAGE);
});

test('unmet setbacks warn (not block) and appear as a plan set note line', () => {
  const p = commercialProject({ rows: 'none', width: 200000, depth: 200000, plain: false });
  const lot = p.site.lot;
  const xs = lot.boundary.map((b) => b.x); const ys = lot.boundary.map((b) => b.y);
  lot.setbacks = { front: 500, side: 500, rear: 500, secondaryFront: 500 }; // a rule far larger than the lot allows, so every edge is short without the building crossing
  const c = lotChecks(p);
  const g = exportGate(p, 'pdf');
  assert.equal(g.blocks.length, 0, 'not blocked');
  const unmet = c.messages.filter((m) => m.kind === 'envelope');
  assert.ok(unmet.length > 0, 'fixture has unmet setbacks');
  assert.equal(g.warnings.length, 1);
  assert.match(g.warnings[0], /not met/);
  assert.equal(unmetSetbackLines(p).length, unmet.length);
  for (const t of unmetSetbackLines(p)) assert.ok(!/[\u2013\u2014]|compliant/i.test(t));
});

test('common property detection: QLD BUP and GTP lot 0, NSW CP on an SP, flagged', () => {
  assert.equal(commonPropertyInfo({ state: 'QLD', lotNumber: '0', planLabel: 'BUP 70636' }).kind, 'qld-common');
  assert.equal(commonPropertyInfo({ state: 'QLD', lotNumber: '0', planLabel: 'GTP 1234' }).message, COMMON_PROPERTY_MESSAGE);
  assert.ok(commonPropertyInfo({ state: 'QLD', lotNumber: '0', planLabel: 'SP 223344' }));
  assert.equal(commonPropertyInfo({ state: 'NSW', lotNumber: 'CP', planLabel: 'SP 12345', lotLabel: 'Lot CP SP 12345' }).kind, 'nsw-common');
  assert.ok(commonPropertyInfo({ state: 'NSW', lotNumber: '', planLabel: 'SP 12345', lotPlan: 'CP//SP12345' }), 'lotidstring CP//SP');
  // a numbered lot on a NSW SP is an individual strata lot (unit or townhouse), not common property
  assert.equal(commonPropertyInfo({ state: 'NSW', lotNumber: '1', planLabel: 'SP 12345', lotLabel: 'Lot 1 SP 12345' }), null);
  assert.equal(commonPropertyInfo({ state: 'NSW', lotNumber: '', planLabel: 'SP 12345' }), null);
  assert.ok(commonPropertyInfo({ state: 'QLD', lotNumber: '5', planLabel: 'RP 1', commonProperty: true }));
  assert.equal(commonPropertyInfo({ state: 'QLD', lotNumber: '12', planLabel: 'RP 12345' }), null);
  assert.equal(commonPropertyInfo({ state: 'NSW', lotNumber: '24', planLabel: 'DP 1234567' }), null);
  assert.equal(commonPropertyInfo({ state: 'QLD', lotNumber: '3', planLabel: 'BUP 70636' }), null);
  assert.ok(!/[–—]|compliant/i.test(COMMON_PROPERTY_MESSAGE));
});

test('common property lot: no setback checks, a warning at export, never a block', () => {
  const p = commercialProject({ rows: 'none', width: 20000, depth: 40000, plain: false });
  Object.assign(p.site.lot, { state: 'QLD', lotNumber: '0', planLabel: 'BUP 70636', setbacks: null, envelope: null });
  assert.equal(lotChecks(p).status, 'common-property');
  assert.match(setbackStatusLine(p).text, /common property/);
  const g = exportGate(p, 'pdf');
  assert.deepEqual(g.warnings, [COMMON_PROPERTY_MESSAGE]);
  assert.equal(unmetSetbackLines(p).length, 0);
});

test('aerial date label', () => {
  assert.equal(aerialDateLabel({ aerial: { captureDate: '2014-06-03' } }), 'Aerial 2014');
  assert.equal(aerialDateLabel({ aerial: { captureDate: null } }), '');
  assert.equal(aerialDateLabel({ aerial: null }), '');
});

test('NSW strata lot (numbered lot on an SP): gentler note, setback checks still run, export not asked', () => {
  assert.equal(strataLotInfo({ state: 'NSW', lotNumber: '4', planLabel: 'SP 12345', lotLabel: 'Lot 4 SP 12345' }).message, STRATA_LOT_MESSAGE);
  assert.equal(strataLotInfo({ state: 'NSW', lotNumber: 'CP', planLabel: 'SP 12345' }), null, 'common property is not a strata lot note');
  assert.equal(strataLotInfo({ state: 'NSW', lotNumber: '4', planLabel: 'DP 12345' }), null);
  assert.equal(strataLotInfo({ state: 'QLD', lotNumber: '4', planLabel: 'SP 12345' }), null, 'a QLD SP lot is an ordinary lot');
  assert.ok(!/[\u2013\u2014]|compliant/i.test(STRATA_LOT_MESSAGE));
  assert.match(STRATA_LOT_MESSAGE, /owners corporation and council/);
  const p = commercialProject({ rows: 'none', width: 20000, depth: 40000, plain: false });
  Object.assign(p.site.lot, { state: 'NSW', lotNumber: '4', planLabel: 'SP 12345', lotLabel: 'Lot 4 SP 12345' });
  assert.notEqual(lotChecks(p).status, 'common-property');
  const g = exportGate(p, 'pdf');
  assert.ok(!g.warnings.includes(COMMON_PROPERTY_MESSAGE));
  assert.deepEqual(g.notes, [STRATA_LOT_MESSAGE]);
  assert.ok(siteNotes(p).includes(STRATA_LOT_MESSAGE), 'the plan set carries the strata lot note');
});

test('buildSiteLot labels the server payload: CP/SP is common property, 4/SP is a strata lot, both with a lot warning', () => {
  const resp = (lotNumber, planLabel) => ({ state: 'NSW', srid: 7856, zone: 56, origin: { e: 0, n: 0 }, lga: 'X', lot: { lotNumber, section: '', planLabel, lotLabel: `Lot ${lotNumber} ${planLabel}`, lotPlan: `${lotNumber}//${planLabel.replace(' ', '')}`, areaM2: 400, polygons: [{ outer: [[0, 0], [20, 0], [20, 20], [0, 20], [0, 0]], holes: [] }] } });
  let lot;
  lot = buildSiteLot({ lot: resp('CP', 'SP 12345') });
  assert.equal(lot.commonProperty.kind, 'nsw-common');
  assert.ok(lot.warnings.includes(COMMON_PROPERTY_MESSAGE));
  const s = buildSiteLot({ lot: resp('4', 'SP 12345') });
  assert.equal(s.commonProperty, null);
  assert.equal(s.strataLot.kind, 'nsw-strata-lot');
  assert.ok(s.warnings.includes(STRATA_LOT_MESSAGE));
});
