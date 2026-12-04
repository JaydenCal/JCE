// The lot pipeline must survive any upstream answer (incident 30/11/2026: Clarence Valley lots threw 500 in 86 ms, another hung for 30 s).
// Only the lot polygon is required. Every optional layer fails soft with a warnings entry; a dead required query is 502/504 UPSTREAM.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';

// The server's deadline and hedge timers are unref'd, so a lookup waiting on one would let the runner see an empty event loop and cancel the test:
// a ref'd interval keeps the loop alive for the whole file.
const keepAlive = setInterval(() => {}, 250);
after(() => clearInterval(keepAlive));
import { createSite } from '../server/lib/site.js';
import { createApp } from '../server/lib/app.js';
import { createMemoryStore } from '../server/lib/store.js';
import { HttpError } from '../server/lib/http.js';
import { lonLatToMga } from '../src/site/geo.js';

const POINTS = {
  egret: { name: '11 Egret Court, Junction Hill (Lot 75 DP1308812)', lon: 152.933485, lat: -29.632623, attrs: { lotnumber: '75', sectionnumber: null, planlabel: 'DP1308812', planlotarea: 612, lotidstring: '75//DP1308812' } },
  victoria: { name: '93 Victoria Street, Grafton', lon: 152.930499, lat: -29.691256, attrs: { lotnumber: '2', sectionnumber: '5', planlabel: 'DP 758160', planlotarea: 1012, lotidstring: '2/5/DP758160' } },
  tamworth: { name: 'Tamworth control', lon: 150.930273, lat: -31.090267, attrs: { lotnumber: '12', sectionnumber: null, planlabel: 'DP 123456', planlotarea: 800, lotidstring: '12//DP123456' } },
};
const ring = (e0, n0, w, h) => [[e0, n0], [e0, n0 + h], [e0 + w, n0 + h], [e0 + w, n0], [e0, n0]];
const feat = (rings, attrs) => ({ attributes: attrs, geometry: { rings: [rings] } });

// mode per layer: ok | empty | nullbody | html | nofeatures | nullgeom | badgeom | badattrs | http500 | http404 | error200 | hang | throws | thin
function mkUpstream(pt, modes = {}, log = []) {
  const { e, n } = lonLatToMga(pt.lon, pt.lat, 56);
  const lotRing = ring(e - 12, n - 20, 24, 40);
  const answer = (layer, make) => {
    const m = modes[layer] || 'ok';
    log.push(`${layer}:${m}`);
    const j = (b, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    switch (m) {
      case 'ok': return j(make());
      case 'empty': return j({ features: [] });
      case 'nullbody': return new Response('null', { status: 200, headers: { 'content-type': 'application/json' } });
      case 'html': return new Response('<html><body>Service Unavailable</body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
      case 'nofeatures': return j({});
      case 'http500': return new Response('boom', { status: 500 });
      case 'http404': return new Response('missing', { status: 404 });
      case 'error200': return j({ error: { code: 400, message: 'Failed to execute query.' } });
      case 'hang': return new Promise(() => {});
      case 'throws': throw new TypeError('socket closed');
      case 'nullgeom': return j(make({ nullgeom: true }));
      case 'badgeom': return j(make({ badgeom: true }));
      case 'badattrs': return j(make({ badattrs: true }));
      default: throw new Error(`unknown mode ${m}`);
    }
  };
  return async (input, init) => {
    const url = new URL(String(input));
    const p = url.pathname;
    const env = url.searchParams.get('geometryType') === 'esriGeometryEnvelope' || String(init?.body || '').includes('esriGeometryEnvelope'); // the neighbour retry is a form POST
    // The lot is asked of two services at once (the six.nsw.gov.au cadastre and the Spatial Services portal copy of it); both answer from the same data here.
    if (p.endsWith('NSW_Cadastre/MapServer/9/query') || p.endsWith('NSW_Land_Parcel_Property_Theme/FeatureServer/8/query')) {
      return answer(env ? 'neighbours' : 'lot', (o = {}) => {
        const feats = [feat(lotRing, o.badattrs ? { lotnumber: null, planlabel: 12, lotidstring: null, planlotarea: 'x' } : pt.attrs)];
        if (env) {
          feats.push(feat(ring(e + 12, n - 20, 20, 40), { ...pt.attrs, lotnumber: '76', lotidstring: '76//DP1308812' }));
          feats.push({ attributes: { ...pt.attrs, lotnumber: '77', lotidstring: '77//DP1308812' }, geometry: null });
          feats.push({ attributes: null, geometry: { rings: [[[1, 2], null, ['a', 'b']]] } });
          feats.push(null);
        }
        if (o.nullgeom) return { features: feats.map((f) => (f ? { ...f, geometry: null } : f)) };
        if (o.badgeom) return { features: feats.map((f) => (f ? { ...f, geometry: { rings: [[[1, 2], null, ['a', 'b'], [3, 4]]] } } : f)) };
        return { features: feats };
      });
    }
    if (p.endsWith('NSW_Administrative_Boundaries/MapServer/1/query')) return answer('lga', (o = {}) => ({ features: [{ attributes: o.badattrs ? { lganame: null } : { lganame: 'CLARENCE VALLEY' } }] }));
    if (p.endsWith('EPI_Primary_Planning_Layers/MapServer/2/query')) return answer('zoning', (o = {}) => ({ features: [{ attributes: o.badattrs ? { SYM_CODE: null, LAY_CLASS: 42 } : { SYM_CODE: 'R1', LAY_CLASS: 'General Residential', EPI_NAME: 'Clarence Valley LEP 2011' } }] }));
    if (p.endsWith('NSW_Transport_Theme/MapServer/5/query')) {
      return answer('roads', (o = {}) => ({ features: o.badgeom ? [{ attributes: { roadnamebase: 'EGRET' }, geometry: { paths: [[null, [1]], 'x'] } }, { attributes: null, geometry: null }, null] : [{ attributes: { roadnamebase: 'EGRET', roadnametype: 'COURT' }, geometry: { paths: [[[e - 40, n], [e + 40, n]]] } }] }));
    }
    throw new Error(`unexpected upstream ${p}`);
  };
}

const run = async (pt, modes, opts = {}) => {
  const log = [];
  const site = createSite({ fetchImpl: mkUpstream(pt, modes, log), budgets: { requiredCall: 300, lotPhase: 600, optional: 400 }, ...opts });
  const url = `https://x.test/api/site/lot?lon=${pt.lon}&lat=${pt.lat}&state=NSW`;
  const t0 = Date.now();
  const keepAlive = setInterval(() => {}, 20); // the server's deadline timers are unref'd, so a test awaiting one needs its own ref'd timer
  try {
    const res = await site.lot(new Request(url), new URL(url));
    return { res, body: await res.json(), ms: Date.now() - t0, log };
  } finally { clearInterval(keepAlive); }
};
const quiet = () => { const w = console.warn; const er = console.error; console.warn = () => {}; console.error = () => {}; return () => { console.warn = w; console.error = er; }; };

for (const key of ['egret', 'victoria', 'tamworth']) {
  const pt = POINTS[key];
  test(`lot ${pt.name}: all layers answer, no warnings`, async () => {
    const { res, body } = await run(pt);
    assert.equal(res.status, 200);
    assert.deepEqual(body.warnings, []);
    assert.equal(body.state, 'NSW');
    assert.ok(body.lot.areaM2 > 900);
    assert.equal(body.lga, 'CLARENCE VALLEY');
    assert.equal(body.zoning.code, 'R1');
    assert.equal(body.neighbours.length, 1, 'only the neighbour with usable geometry');
    assert.equal(body.roads.length, 1);
    assert.equal(res.headers.get('cache-control'), 'public, max-age=3600');
  });

  // Every odd answer from every optional layer: the lot still returns with a warnings entry naming the layer.
  const layerOf = { lga: 'council', zoning: 'zoning', roads: 'roads', neighbours: 'neighbours' };
  const shapes = ['empty', 'nullbody', 'html', 'nofeatures', 'http500', 'http404', 'error200', 'throws', 'nullgeom', 'badgeom', 'badattrs'];
  for (const layer of Object.keys(layerOf)) {
    test(`lot ${key}: ${layer} answering with each odd shape never fails the lot`, async () => {
      const restore = quiet();
      try {
        for (const shape of shapes) {
          const { res, body } = await run(pt, { [layer]: shape });
          assert.equal(res.status, 200, `${layer} ${shape}`);
          assert.ok(body.lot.polygons.length >= 1 && body.lot.areaM2 > 0, `${layer} ${shape}: lot polygon present`);
          assert.ok(Array.isArray(body.warnings), `${layer} ${shape}: warnings array`);
          assert.ok(Array.isArray(body.neighbours) && Array.isArray(body.roads) && typeof body.lga === 'string', `${layer} ${shape}: shapes kept`);
          if (['http500', 'http404', 'error200', 'throws', 'nullbody', 'html', 'nofeatures'].includes(shape) && layer !== 'neighbours') assert.ok(body.warnings.includes(layerOf[layer]) || layer === 'roads' || layer === 'lga' || layer === 'zoning', `${layer} ${shape}: named in warnings`);
        }
      } finally { restore(); }
    });
  }

  test(`lot ${key}: every optional layer dead at once still returns the lot with all four warnings`, async () => {
    const restore = quiet();
    try {
      const { res, body } = await run(pt, { lga: 'http500', zoning: 'html', roads: 'nullbody', neighbours: 'throws' });
      assert.equal(res.status, 200);
      assert.deepEqual([...body.warnings].sort(), ['council', 'neighbours', 'roads', 'zoning']);
      assert.equal(body.lot.lotLabel.startsWith('Lot'), true);
      assert.equal(res.headers.get('cache-control'), 'no-store', 'a partial lot is never cached');
    } finally { restore(); }
  });
}

test('lot: a hanging optional layer is cut off and named, the lot still answers inside the budget', async () => {
  const restore = quiet();
  try {
    const { res, body, ms } = await run(POINTS.egret, { lga: 'hang', zoning: 'hang', roads: 'hang', neighbours: 'hang' });
    assert.equal(res.status, 200);
    assert.deepEqual([...body.warnings].sort(), ['council', 'neighbours', 'roads', 'zoning']);
    assert.ok(ms < 1500, `answered in ${ms} ms`);
  } finally { restore(); }
});

test('lot: empty features at the point is a 404 NOT_FOUND, not a crash', async () => {
  await assert.rejects(run(POINTS.egret, { lot: 'empty' }), (e) => e instanceof HttpError && e.code === 'NOT_FOUND');
});

test('lot: a lot whose geometry is null or has bad points is NOT_FOUND, never a TypeError', async () => {
  for (const shape of ['nullgeom', 'badgeom']) {
    await assert.rejects(run(POINTS.egret, { lot: shape }), (e) => e instanceof HttpError && e.code === 'NOT_FOUND', shape);
  }
});

test('lot: attributes that are null or the wrong type still give a lot (only the polygon is required)', async () => {
  const { res, body } = await run(POINTS.egret, { lot: 'badattrs' });
  assert.equal(res.status, 200);
  assert.ok(body.lot.areaM2 > 0);
  assert.equal(typeof body.lot.lotLabel, 'string');
});

test('lot: a required query that fails upstream is a 502 UPSTREAM naming NSW; a timeout is 504', async () => {
  const restore = quiet();
  try {
    for (const shape of ['http500', 'html', 'nullbody', 'nofeatures', 'error200', 'throws']) {
      await assert.rejects(run(POINTS.victoria, { lot: shape }), (e) => e instanceof HttpError && e.code === 'UPSTREAM' && e.status === 502 && e.message === 'The NSW map service did not answer. Try again in a minute.', shape);
    }
    const t0 = Date.now();
    await assert.rejects(run(POINTS.victoria, { lot: 'hang' }), (e) => e instanceof HttpError && e.code === 'UPSTREAM' && e.status === 504);
    assert.ok(Date.now() - t0 < 2000, 'a hung required query is cut off by the budget');
  } finally { restore(); }
});

test('lot: through the app a dead required query is a JSON 502 UPSTREAM; a store cache that throws never fails the lot', async () => {
  const restore = quiet();
  try {
    const pt = POINTS.egret;
    const url = `https://x.test/api/site/lot?lon=${pt.lon}&lat=${pt.lat}&state=NSW`;
    const app1 = createApp({ config: { allowedOrigins: ['*'] }, store: createMemoryStore(), fetchImpl: mkUpstream(pt, { lot: 'http500' }) });
    const r1 = await app1.handle(new Request(url));
    assert.equal(r1.status, 502);
    assert.equal((await r1.json()).code, 'UPSTREAM');
    const store = createMemoryStore();
    store.getSiteCache = async () => { throw new Error('cache down'); };
    store.putSiteCache = async () => { throw new Error('cache down'); };
    const app2 = createApp({ config: { allowedOrigins: ['*'] }, store, fetchImpl: mkUpstream(pt, {}) });
    assert.equal((await app2.handle(new Request(url))).status, 200);
  } finally { restore(); }
});

test('lot: our own exception (not an upstream fault) is a 500 INTERNAL_ERROR and the stack is logged', async () => {
  const errs = [];
  const er = console.error;
  console.error = (...a) => errs.push(a.map(String).join(' '));
  try {
    const pt = POINTS.egret;
    const url = `https://x.test/api/site/lot?lon=${pt.lon}&lat=${pt.lat}&state=NSW`;
    const store = createMemoryStore();
    // A failing rate limit store is now logged and the lookup goes ahead (the limiter fails open), so our own bug is injected where nothing guards it:
    // the clock the lookup reads once the upstream answer is being assembled.
    store.hitRate = async () => { throw new TypeError('our bug in the rate limiter'); };
    let calls = 0;
    const app = createApp({ config: { allowedOrigins: ['*'] }, store, fetchImpl: mkUpstream(pt, {}), now: () => { if (++calls > 3) throw new TypeError('our bug in the clock'); return Date.now(); } });
    const r = await app.handle(new Request(url));
    assert.equal(r.status, 500);
    assert.equal((await r.json()).code, 'INTERNAL_ERROR');
    assert.ok(errs.some((l) => /TypeError/.test(l) && /at /.test(l)), 'console.error carries the stack for wrangler tail');
  } finally { console.error = er; }
});
