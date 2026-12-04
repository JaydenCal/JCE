// Sample plan sets for the Cole houses: each house on the app's synthetic sample lot, through the app's own placement and plan set exporter.
// Run from pocket-architect-source/src:  node <this> <import dir> <out dir>
import fs from 'node:fs'; import path from 'node:path'; import { pathToFileURL } from 'node:url';
const SRC = process.cwd(); const imp = (p) => import(pathToFileURL(path.join(SRC, p)).href);
const [inDir, outDir] = process.argv.slice(2);
const { createProject } = await imp('model/schema.js');
const { buildSiteLot } = await imp('site/model.js');
const { demoLotResponse } = await imp('site/demo-lot.js');
const { autoPose } = await imp('portal/auto-place.js');
const { placeHouse } = await imp('portal/place-house.js');
const { catalogue } = await imp('catalogue/index.js');
const { toEngineeringPDF } = await imp('premium/exporters/eng/index.js');
const { jsPDF } = await import(pathToFileURL(path.join(SRC, '../node_modules/jspdf/dist/jspdf.node.min.js')).href);
const widen = (res, W) => { // a wider sample lot for the duplex: same street, lots either side at the new width
  const sx = W / 24; const sc = (r) => r.map(([x, y]) => [x * sx, y]);
  res.lot.polygons = res.lot.polygons.map((p) => ({ ...p, outer: sc(p.outer) }));
  res.neighbours = res.neighbours.map((n) => ({ ...n, polygons: n.polygons.map((p) => ({ ...p, outer: sc(p.outer) })), areaM2: Math.round(n.areaM2 * sx) }));
  res.lot.areaM2 = res.lot.registeredAreaM2 = Math.round(res.lot.areaM2 * sx);
  res.roads = res.roads.map((r) => ({ ...r, points: r.points.map(([x, y]) => [x * sx, y]) }));
  return res;
};
for (const f of ['Fischer', 'Watters', 'Watson_Duplex', 'Keogh']) {
  const house = JSON.parse(fs.readFileSync(path.join(inDir, f + '.json'), 'utf8'));
  for (const W of f === 'Watson_Duplex' ? [24, 30, 36] : [24, 30]) {
    const res = W === 24 ? demoLotResponse() : widen(demoLotResponse(), W);
    const base = createProject({ name: house.name, type: 'house' });
    base.site.lot = buildSiteLot({ lot: res, contours: null, address: 'Sample Street', source: 'sample', warnings: [] });
    const ap = autoPose(base, house);
    if (!ap.pose || ap.fits === false) { console.log(f, W, 'm lot: does not fit', ap.reason || ''); continue; }
    const p = placeHouse(base, house, ap.pose).project || base;
    p.name = house.name; p.titleBlock = { ...(house.titleBlock || {}), projectName: house.name, company: 'Cole Building Group', address: `Sample lot, ${W} x 45 m` };
    const bytes = await toEngineeringPDF(p, { jsPDF, catalogue, includeAerial: false, date: new Date() });
    const out = path.join(outDir, `${f}_sample_plan_set.pdf`); fs.writeFileSync(out, bytes);
    console.log(f, W, 'm lot ok', bytes.length, bytes.layout?.pages?.join(','));
    break;
  }
}
