// Owner rule: all plan set text is black (notes, labels, RL tags, dimension strings, captions, legends, title block, concept stamp), and the
// dimension lines, arrows and stamp border are black. Red lot boundaries, setback lines and the aerial keep their colour.
import test from 'node:test';
import assert from 'node:assert/strict';
import { jsPDF } from 'jspdf';
import { exportPlanSet } from '../src/premium/exporters/planset/index.js';
import { catalogue } from '../src/catalogue/index.js';
import { commercialCase, residentialCase } from './helpers/planset-fixtures.mjs';
import { hvsShedProject, syntheticAerial } from './helpers/hvs-shed-fixture.mjs';

const ANNOTATION = [[0, 112, 140], [11, 122, 133], [20, 48, 74], [184, 26, 26]];
function colourRecorder() {
  const seen = { text: new Map(), annotationPens: 0, texts: 0 };
  class Rec extends jsPDF {
    constructor(...a) {
      super(...a);
      let tc = [0, 0, 0];
      const wrap = (name, fn) => { const o = this[name].bind(this); this[name] = (...args) => { fn(...args); return o(...args); }; };
      wrap('setTextColor', (...c) => { tc = c.length === 1 && Array.isArray(c[0]) ? c[0] : c; });
      const pen = (...c) => { if (ANNOTATION.some((a) => a[0] === c[0] && a[1] === c[1] && a[2] === c[2])) seen.annotationPens++; };
      wrap('setDrawColor', pen);
      wrap('setFillColor', pen);
      wrap('text', (t, x, y, o = {}) => {
        if (o.renderingMode === 'stroke') return; // the white halo under a label
        const key = tc.length === 1 ? `${tc[0]}` : tc.join(',');
        const black = tc.every((v) => v === 0) || (typeof tc[0] === 'string' && /^#?0+$/.test(tc[0]));
        seen.texts++;
        if (!black) seen.text.set(key, (seen.text.get(key) || '') + `${String(Array.isArray(t) ? t[0] : t).slice(0, 30)} | `);
      });
    }
  }
  return { Rec, seen };
}
const date = new Date(2026, 10, 18);

for (const [name, make] of [
  ['HVS shed set', (Rec) => exportPlanSet({ project: hvsShedProject(), kind: 'commercial', download: false, jsPDF: Rec, fetchSite: null, aerial: [syntheticAerial()], date })],
  ['house set', (Rec) => exportPlanSet({ project: residentialCase('mid'), kind: 'site', download: false, jsPDF: Rec, fetchSite: null, catalogue, date })],
  ['commercial set', (Rec) => exportPlanSet({ project: commercialCase('warehouse', 'mid'), kind: 'commercial', download: false, jsPDF: Rec, fetchSite: null, date })],
]) {
  test(`${name}: every text is black and no annotation colour reaches a dimension line, arrow or stamp box`, async () => {
    const { Rec, seen } = colourRecorder();
    await make(Rec);
    assert.ok(seen.texts > 100, `${seen.texts} texts drawn`);
    assert.deepEqual([...seen.text.entries()], [], `non black text: ${JSON.stringify([...seen.text.entries()])}`);
    assert.equal(seen.annotationPens, 0, 'no teal, navy, dimension blue or stamp red pen reached the page');
  });
}
