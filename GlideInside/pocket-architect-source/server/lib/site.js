// Site lookup API: address search, lot (cadastre), aerial, contours, health. Web-standard fetch only, injectable fetchImpl.
//
//   GET /api/site/search?q=                          { results: [{ label, state, lon, lat }] }       up to 8, NSW and QLD
//   GET /api/site/lot?lon=&lat=&state=               the parcel at the point, neighbours within about 60 m, LGA, zone, road lines
//   GET /api/site/aerial?state=&srid=&bbox=[&res=][&maxpx=]  image bytes (JPEG) with georeference in the x-site-meta header (URL encoded JSON)
//   GET /api/site/contours?state=&srid=&bbox=&origin= elevation grid and contour lines (JSON)
//   GET /api/site/overlays?state=&srid=&bbox=&origin= constraint overlays (flood, bushfire, heritage, easements) clipped to the box; partial results with warnings, never a 5xx for one dead service
//   GET /api/site/health                             probes every upstream service
//
// UPSTREAM SERVICES. Each line says what was confirmed by reading the service's ?f=json description on 11/11/2026 (WebFetch, because the build
// sandbox cannot reach the government hosts directly). "NOT CONFIRMED" means the query itself could not be run from the sandbox and has to be
// checked on the first live call (GET /api/site/health only proves the service answers, not that a query returns data).
//
//  NSW cadastre lots   https://maps.six.nsw.gov.au/arcgis/rest/services/public/NSW_Cadastre/MapServer/9   CONFIRMED layer "Lot", polygon, maxRecordCount 1000,
//                      fields lotnumber, sectionnumber, planlabel, planlotarea, lotidstring, stratumlevel, hasstratum. Layer SR 102100.
//                      NOT CONFIRMED: outSR=7854/7855/7856 and inSR=7844 accepted (the earlier JCE Python client used inSR/outSR 7844 on this layer).
//  NSW address points  https://portal.spatial.nsw.gov.au/server/rest/services/NSW_Geocoded_Addressing_Theme/FeatureServer/1 (AddressPoint) CONFIRMED LIVE 11/11/2026:
//                      fields address, housenumber, urbanity; address is UPPER CASE ("756 QUIA ROAD GUNNEDAH", "2/454 PEEL STREET TAMWORTH"). address LIKE 'q%'
//                      answers in about 100 ms, address LIKE '%WORD%' per word in about 600 ms; returnGeometry with outSR=4326 gives x/y as lon/lat.
//                      (NSW_Property/MapServer layers 1 to 4 reject attribute-only queries live, so they are no longer used for search.)
//  NSW LGA             .../public/NSW_Administrative_Boundaries/MapServer/1  CONFIRMED layer LocalGovernmentArea, field lganame.
//  NSW zoning          https://mapprod3.environment.nsw.gov.au/arcgis/rest/services/Planning/EPI_Primary_Planning_Layers/MapServer/2  CONFIRMED "Land Zoning",
//                      fields SYM_CODE, LAY_CLASS, EPI_NAME, LGA_NAME.
//  NSW roads           https://portal.spatial.nsw.gov.au/server/rest/services/NSW_Transport_Theme/MapServer/5  CONFIRMED RoadSegment, polyline, fields roadnamebase, roadnametype.
//  NSW imagery         https://maps.six.nsw.gov.au/arcgis/rest/services/public/NSW_Imagery/MapServer  CONFIRMED SR 102100, max 4096 x 4096, JPG and PNG, copyright
//                      "(c) Department of Customer Service 2020". NOT CONFIRMED: /export in an MGA imageSR (a web mercator fallback is built in).
//  NSW imagery dates   .../public/NSW_Imagery_Dates/MapServer/0  CONFIRMED BestImageryDates, fields BlockStartDate, Resolution_cm.
//  NSW 5 m DEM         .../public/NSW_5M_Elevation/ImageServer  CONFIRMED F32, SR 102100, 5 m pixels, max 15000 x 4100, Image capability, orthometric heights,
//                      copyright "DFSI 2019". NOT CONFIRMED: exportImage format=tiff output (the earlier client read it with PIL and it worked, 30 to 60 s for big areas).
//  QLD parcels         https://spatial-gis.information.qld.gov.au/arcgis/rest/services/PlanningCadastre/LandParcelPropertyFramework/MapServer/4  CONFIRMED "Cadastral
//                      parcels", polygon, maxRecordCount 4000, fields lot, plan, lotplan, lot_area, tenure, parcel_typ, locality, shire_name. NOT CONFIRMED: queries.
//  QLD addresses       same MapServer layer 0 "Addresses" CONFIRMED (point, fields address, street_full, locality, latitude, longitude, lotplan). Used for search.
//                      No separate GeocodeServer was found: the LocationsAndAddresses folder needs a token (code 499), so layer 0 is used instead.
//  QLD LGA             same MapServer layer 20 "Local Government Areas" CONFIRMED, field lga.
//  QLD imagery         https://spatial-img.information.qld.gov.au/arcgis/rest/services/Basemaps/LatestStateProgram_AllUsers/ImageServer  CONFIRMED U8 x 3,
//                      SR 102100, max 4096 x 2048, Catalog capability. LICENCE: includes Planet satellite fill that is not open, so only aerial three years or
//                      older is used (see openAerialItems). NOT CONFIRMED: catalog item field names beyond those in the earlier client (name, capturestart, captureend).
//  QLD DEM             https://spatial-img.information.qld.gov.au/arcgis/rest/services/Elevation/QldDem/ImageServer  CONFIRMED F32, SR 102100, 0.5 m pixels, max 4096 x 2048.
//  QLD LiDAR extents   https://spatial-gis.information.qld.gov.au/arcgis/rest/services/Elevation/ElevationProjectExtents/MapServer/100  CONFIRMED "LiDAR tile footprints",
//                      fields tile_name, project_name, start_date, end_date, geotif_dem, horiz_acc, vert_acc.
//
// RASTER FORMAT. exportImage is asked for format=tiff, pixelType=F32, noData=-9999, in web mercator (the services' native grid) and read with the TIFF
// reader in src/site/tiff.js (uncompressed, LZW or Deflate, strips or tiles, with predictors). LERC needs a codec, and getSamples was far too slow for grids.
// The cells are then re-sampled bilinearly onto an MGA grid here, so the elevation grid and contours are in MGA metres like everything else.
// Fallback if the TIFF cannot be decoded: the request fails with 502 and the app carries on without contours (no point-by-point fallback).

import { HttpError, json, clientIp } from './http.js';
import {
  mgaZoneForLon, mgaSrid, zoneForSrid, lonLatToMga, mgaToLonLat, lonLatToWeb, mgaBoxToWebBox,
  ringsToPolygons, polygonArea, ringCentroid, interiorPoint, bboxOf, formatPlan, formatLotLabel, round, mgaToWeb,
} from '../../src/site/geo.js';
import { readTiff } from '../../src/site/tiff.js';
import { dedupeRaster } from '../../src/site/dem-dedupe.js';
import { contourLines, fillGaps, gridRange, smoothTerraces } from '../../src/site/contours.js';
import { clipPolygonsToBox } from '../../src/site/overlays.js';
import { overlaySourcesFor } from './site-overlay-sources.js';
import { createAerialTiles } from './aerial-tiles.js';
import { planMosaic, MAX_ZOOM } from '../../src/site/tile-math.js';

export const SERVICES = {
  nswLot: 'https://maps.six.nsw.gov.au/arcgis/rest/services/public/NSW_Cadastre/MapServer/9',
  // The same NSW lot layer (same fields) on the Spatial Services portal. maps.six left about 3 in 4 point queries hanging past 15 s on 02/12/2026
  // while a repeat of the same query answered in 0.1 s: lot and neighbour queries are raced across both hosts (hedged, below).
  nswLotAlt: 'https://portal.spatial.nsw.gov.au/server/rest/services/NSW_Land_Parcel_Property_Theme/FeatureServer/8',
  nswProperty: 'https://maps.six.nsw.gov.au/arcgis/rest/services/public/NSW_Property/MapServer', // no longer used for search (its layers reject attribute queries); health probe only
  nswAddresses: 'https://portal.spatial.nsw.gov.au/server/rest/services/NSW_Geocoded_Addressing_Theme/FeatureServer/1',
  // Two more NSW address sources on other systems (03/12/2026), raced with the AddressPoint layer when it is slow or failing (see searchNsw):
  // the Spatial Services Address Location web service (structured: number, road, type, suburb; answers with coordinates, GDA94) and the
  // NSW Planning Portal address typeahead (address text and property id; the property boundary gives the point). Neither needs a key.
  nswAddressLocation: 'https://maps.six.nsw.gov.au/services/public/Address_Location',
  nswPlanningAddress: 'https://api.apps1.nsw.gov.au/planning/viewersf/V1/ePlanningApi/address',
  nswPlanningBoundary: 'https://api.apps1.nsw.gov.au/planning/viewersf/V1/ePlanningApi/boundary',
  nswLga: 'https://maps.six.nsw.gov.au/arcgis/rest/services/public/NSW_Administrative_Boundaries/MapServer/1',
  nswZoning: 'https://mapprod3.environment.nsw.gov.au/arcgis/rest/services/Planning/EPI_Primary_Planning_Layers/MapServer/2',
  nswRoads: 'https://portal.spatial.nsw.gov.au/server/rest/services/NSW_Transport_Theme/MapServer/5',
  nswImagery: 'https://maps.six.nsw.gov.au/arcgis/rest/services/public/NSW_Imagery/MapServer',
  nswImageryDates: 'https://maps.six.nsw.gov.au/arcgis/rest/services/public/NSW_Imagery_Dates/MapServer/0',
  nswDem: 'https://maps.six.nsw.gov.au/arcgis/rest/services/public/NSW_5M_Elevation/ImageServer',
  qldRoot: 'https://spatial-gis.information.qld.gov.au/arcgis/rest/services/PlanningCadastre/LandParcelPropertyFramework/MapServer',
  qldLot: 'https://spatial-gis.information.qld.gov.au/arcgis/rest/services/PlanningCadastre/LandParcelPropertyFramework/MapServer/4',
  qldGeocoder: 'https://spatial-gis.information.qld.gov.au/arcgis/rest/services/Location/QldCompositeLocator/GeocodeServer',
  qldAddresses: 'https://spatial-gis.information.qld.gov.au/arcgis/rest/services/PlanningCadastre/LandParcelPropertyFramework/MapServer/0',
  qldLga: 'https://spatial-gis.information.qld.gov.au/arcgis/rest/services/PlanningCadastre/LandParcelPropertyFramework/MapServer/20',
  qldImagery: 'https://spatial-img.information.qld.gov.au/arcgis/rest/services/Basemaps/LatestStateProgram_AllUsers/ImageServer',
  qldDem: 'https://spatial-img.information.qld.gov.au/arcgis/rest/services/Elevation/QldDem/ImageServer',
  qldLidar: 'https://spatial-gis.information.qld.gov.au/arcgis/rest/services/Elevation/ElevationProjectExtents/MapServer/100',
};

const TTL = { search: 86400, lot: 7 * 86400, aerial: 7 * 86400, contours: 7 * 86400, overlays: 86400, health: 60 };
const LIMITS = { search: [60, 60], lot: [20, 60], aerial: [20, 60], aerialTiles: [30, 60], contours: [12, 60], overlays: [12, 60], health: [10, 60] }; // [hits, window seconds] per IP
// Search is the one endpoint shared offices hit in bursts, so it gets a second, short window on top of the 60 per minute: a burst of
// up to 30 requests in any 10 second window (approximating a token bucket of 60 per minute, burst 30), then at most 60 per minute.
// Requests answered from a cache cost the upstream nothing and are not counted at all. Abuse protection stays: 60 per minute and the
// per IP daily cap (counted for upstream bound searches only) apply as before.
export const SEARCH_BURST = [30, 10]; // [hits, window seconds] per IP
const DAY_LIMIT = 800;
// H1 (final pre-launch report): the council and zone lookups are extras to the lot, so they get a short timeout and no retry (they used 25 s and a
// retry, which made a new address take 25 to 50 s). A lookup that failed is never stored, so a later request tries again.
const ENRICH_TIMEOUT_MS = 5000;
const NEIGHBOUR_TIMEOUT_MS = 4500; // per attempt (a GET, then a form POST), inside OPTIONAL_LAYER_MS
// Lot budget (30/11/2026 incident: a lot lookup hung for 30 s and another threw in about 86 ms). The required parcel query gets REQUIRED_CALL_MS per
// attempt and LOT_PHASE_MS in total; every optional layer (neighbours, roads, zoning, council) then runs in parallel and is cut off at
// OPTIONAL_LAYER_MS, so /api/site/lot always answers inside about 26 s, with warnings naming whatever is missing.
export const REQUIRED_CALL_MS = 14000; // the whole hedged lot query (see HEDGE_*), not one attempt
export const HEDGE_ATTEMPT_MS = 6000; // one attempt of a hedged query
export const HEDGE_STAGGER_MS = 2000; // a fresh attempt starts this often, alternating hosts, until one answers // per attempt, always below LOT_PHASE_MS (NSW answered in 12.6 s for 11 Egret Court on 30/11/2026)
export const LOT_PHASE_MS = 18000;
export const OPTIONAL_LAYER_MS = 8000;
export const SEARCH_MEM_MAX = 300; // per isolate LRU entries
const NEIGHBOUR_M = 60;
const NEIGHBOUR_MAX_M = 400;
export const RADIUS_MAX_M = 300;

/** Neighbour search distance in metres: the request's neighbourM (0 to 400) or, when absent, max(60, 15 percent of the lot's bounding box diagonal) capped at 400. */
export function neighbourDistance(requested, diagonalM) {
  if (requested !== null && requested !== undefined && requested !== '' && Number.isFinite(Number(requested))) return Math.min(NEIGHBOUR_MAX_M, Math.max(0, Number(requested)));
  return Math.min(NEIGHBOUR_MAX_M, Math.max(NEIGHBOUR_M, Math.round(0.15 * (Number.isFinite(diagonalM) ? diagonalM : 0))));
}
const MAX_SPAN_M = 2000;
// A coarse picture (0.5 m per pixel or coarser, the plan set locality map) may cover up to 2,600 m: the locality box for a mid size lot came to
// 2,073 m and was refused (Bathurst, 04/12/2026). The pixel count is still capped by the size limits.
export const COARSE_MAX_SPAN_M = 2600;
export const spanFor = (url) => (Number(url.searchParams.get('res')) >= 0.5 ? COARSE_MAX_SPAN_M : MAX_SPAN_M);
const NODATA = -9999;
const UA = 'PlanStudio-SiteLookup/1.0';

const NSW_CADASTRE_ATTR = 'Spatial Services, NSW Department of Customer Service (cadastre), CC BY 3.0 AU';
const QLD_CADASTRE_ATTR = 'State of Queensland (Department of Resources), cadastral parcels, CC BY 4.0';

const num = (v, name) => {
  const n = Number(v);
  if (v === null || v === undefined || v === '' || !Number.isFinite(n)) throw new HttpError('BAD_REQUEST', `${name} is missing or not a number.`);
  return n;
};
/** Race a promise against a timer. Rejects with an Error flagged timedOut; the loser is left to finish quietly (no unhandled rejection). */
const deadline = (p, ms, what = 'upstream') => new Promise((resolve, reject) => {
  const t = setTimeout(() => reject(Object.assign(new Error(`${what} took longer than ${ms} ms`), { timedOut: true })), ms);
  t.unref?.(); // never keeps a Node process alive (AbortSignal.timeout is unref'd the same way)
  Promise.resolve(p).then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  Promise.resolve(p).catch(() => {});
});
/**
 * GDA94 to GDA2020 (ICSM conformal 7 parameter transformation, GRS80), so a point from a GDA94 service lands on the right lot in a GDA2020
 * (EPSG:7844) lot query. The shift is about 1.8 m north east in NSW; on a narrow terrace lot that is the difference between two lots.
 */
export function gda94to2020(lon, lat) {
  const a = 6378137, f = 1 / 298.257222101, e2 = f * (2 - f);
  const rad = Math.PI / 180, sec = rad / 3600;
  const ph = lat * rad, la = lon * rad;
  const N = a / Math.sqrt(1 - e2 * Math.sin(ph) ** 2);
  const X = N * Math.cos(ph) * Math.cos(la), Y = N * Math.cos(ph) * Math.sin(la), Z = N * (1 - e2) * Math.sin(ph);
  const tx = 0.06155, ty = -0.01087, tz = -0.04019, rx = -0.0394924 * sec, ry = -0.0327221 * sec, rz = -0.0328979 * sec, sc = -0.009994e-6;
  const k = 1 + sc;
  const X2 = tx + k * (X + rz * Y - ry * Z), Y2 = ty + k * (-rz * X + Y + rx * Z), Z2 = tz + k * (ry * X - rx * Y + Z); // coordinate frame rotation convention (ICSM)
  const p = Math.hypot(X2, Y2);
  let ph2 = Math.atan2(Z2, p * (1 - e2));
  for (let i = 0; i < 5; i++) { const N2 = a / Math.sqrt(1 - e2 * Math.sin(ph2) ** 2); ph2 = Math.atan2(Z2 + e2 * N2 * Math.sin(ph2), p); }
  return { lon: Math.atan2(Y2, X2) / rad, lat: ph2 / rad };
}
const featuresOf = (body) => (Array.isArray(body?.features) ? body.features : []);
const cleanRing = (r) => (Array.isArray(r) ? r.filter((q) => Array.isArray(q) && Number.isFinite(Number(q[0])) && Number.isFinite(Number(q[1]))).map((q) => [Number(q[0]), Number(q[1])]) : []);
const sqlText = (s) => String(s).replace(/'/g, "''");
const pad2 = (n) => String(n).padStart(2, '0');
const ddmmyyyy = (ms) => {
  const d = new Date(ms);
  return `${pad2(d.getUTCDate())}/${pad2(d.getUTCMonth() + 1)}/${d.getUTCFullYear()}`;
};
const titleCase = (s) => String(s || '').toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase());

const ABBREV = { ST: 'STREET', RD: 'ROAD', AVE: 'AVENUE', AV: 'AVENUE', DR: 'DRIVE', CRES: 'CRESCENT', PL: 'PLACE', CT: 'COURT', LN: 'LANE', HWY: 'HIGHWAY', PDE: 'PARADE', TCE: 'TERRACE' };

/** Search words: upper case, state names and a trailing postcode dropped, street type abbreviations expanded ("St" stays when it starts the address or follows a number, as in "5 St Johns Rd"). */
export function searchWords(tokens, state) {
  // State names and codes never belong in the upstream where clause: "756 Quia Road Gunnedah NSW" must query exactly like "756 Quia Road Gunnedah".
  let t = [];
  for (let i = 0; i < tokens.length; i++) {
    const x = tokens[i];
    if (x === 'NEW' && tokens[i + 1] === 'SOUTH' && tokens[i + 2] === 'WALES') { i += 2; continue; }
    if (x === 'AUSTRALIA' || x === 'NSW' || x === 'QLD' || x === 'QUEENSLAND') continue;
    t.push(x);
  }
  if (t.length >= 3 && /^\d{4}$/.test(t[t.length - 1])) t = t.slice(0, -1);
  return t.map((x, i) => (ABBREV[x] && !(x === 'ST' && (i === 0 || /^\d/.test(t[i - 1]))) ? ABBREV[x] : x)).filter(Boolean);
}

/**
 * The state a search clearly names: 'NSW' or 'QLD', else null (query both). Looks for the state name or code and a trailing postcode
 * (NSW 2000 to 2599, 2619 to 2899, 2921 to 2999; QLD 4000 to 4999 and 9000 to 9999). Pure.
 */
export function inferState(tokens) {
  const t = tokens.map((x) => String(x).toUpperCase());
  const qld = t.includes('QLD') || t.includes('QUEENSLAND');
  const nsw = t.includes('NSW') || (t.includes('NEW') && t.includes('WALES'));
  if (qld && !nsw) return 'QLD';
  if (nsw && !qld) return 'NSW';
  if (qld || nsw) return null;
  const pc = t.length >= 3 && /^\d{4}$/.test(t[t.length - 1]) ? Number(t[t.length - 1]) : null;
  if (pc != null) {
    if ((pc >= 4000 && pc <= 4999) || (pc >= 9000 && pc <= 9999)) return 'QLD';
    if ((pc >= 2000 && pc <= 2599) || (pc >= 2619 && pc <= 2899) || (pc >= 2921 && pc <= 2999)) return 'NSW';
  }
  return null;
}

/** NSW AddressPoint where clauses: { prefix, words } or null. */
export function buildNswWhere(tokens) {
  const w = searchWords(tokens, 'NSW');
  if (!w.length) return null;
  const prefix = `address LIKE '${sqlText(w.join(' '))}%'`;
  const words = w.map((x) => `address LIKE '%${sqlText(x)}%'`).join(' AND ');
  return { prefix, words };
}

const NSW_ROAD_TYPE = /^(?:STREET|ROAD|AVENUE|DRIVE|COURT|LANE|PLACE|CRESCENT|PARADE|TERRACE|HIGHWAY|BOULEVARD|BOULEVARDE|CLOSE|WAY|CIRCUIT|ESPLANADE|TRACK|GROVE|CIRCLE|MEWS|SQUARE|PARKWAY|PROMENADE|QUAY|ARCADE|FREEWAY|MOTORWAY|RISE|WALK)$/;
/**
 * Search words (see searchWords) split for the NSW Address Location service: { number, road, type, suburb } or null when the text is not a
 * plain "number road type suburb" address. A unit ("2/10", "Unit 2 10") keeps the house number only; number is '' for a street on its own. Pure.
 */
export function parseNswAddress(words) {
  let w = (Array.isArray(words) ? words : []).map((x) => String(x).toUpperCase());
  if (/^(?:UNIT|U|FLAT|SHOP|APT|SUITE)$/.test(w[0] || '') && w.length > 2) w = w.slice(2);
  let number = '';
  if (/^\d/.test(w[0] || '')) { number = w[0].split('/').pop(); w = w.slice(1); }
  if (number && !/^\d{1,5}[A-Z]?(?:-\d{1,5}[A-Z]?)?$/.test(number)) return null;
  const ti = w.findIndex((x, i) => i >= 1 && NSW_ROAD_TYPE.test(x));
  if (ti < 1 || ti === w.length - 1) return null; // a road name, a road type and a suburb are all needed
  const plain = (xs) => xs.every((x) => /^[A-Z][A-Z'-]*$/.test(x));
  const road = w.slice(0, ti);
  const suburb = w.slice(ti + 1);
  if (!plain(road) || !plain(suburb)) return null;
  return { number, road: road.join(' '), type: w[ti], suburb: suburb.join(' ') };
}

/** QLD Addresses where clause (mixed case address, so UPPER()), or null. */
export function buildQldWhere(tokens) {
  const w = searchWords(tokens, 'QLD');
  if (!w.length) return null;
  return w.map((t) => (/^\d+[A-Z]?$/.test(t) ? `(UPPER(address) LIKE '${sqlText(t)} %' OR UPPER(address) LIKE '% ${sqlText(t)} %' OR UPPER(address) LIKE '%/${sqlText(t)} %')` : `UPPER(address) LIKE '%${sqlText(t)}%'`)).join(' AND ');
}

export function parseBbox(text, maxSpan = MAX_SPAN_M) {
  const p = String(text || '').split(',').map(Number);
  if (p.length !== 4 || p.some((v) => !Number.isFinite(v))) throw new HttpError('BAD_REQUEST', 'bbox must be minE,minN,maxE,maxN in metres.');
  const [minE, minN, maxE, maxN] = p;
  if (!(maxE > minE) || !(maxN > minN)) throw new HttpError('BAD_REQUEST', 'bbox is empty.');
  if (maxE - minE > maxSpan || maxN - minN > maxSpan) throw new HttpError('BAD_REQUEST', `That area is larger than ${maxSpan} m. Site lookup is for single lots.`);
  return { minE, minN, maxE, maxN };
}

function srsFor(url) {
  const zoneParam = url.searchParams.get('srid');
  const srid = Number(zoneParam);
  const zone = zoneForSrid(srid);
  if (!zone) throw new HttpError('BAD_REQUEST', 'srid must be 7854, 7855 or 7856 (GDA2020 / MGA zone 54 to 56).');
  return { srid: 7800 + zone, zone };
}

function stateParam(url, { required = false } = {}) {
  const s = (url.searchParams.get('state') || '').toUpperCase();
  if (!s) {
    if (required) throw new HttpError('BAD_REQUEST', 'state must be NSW or QLD.');
    return null;
  }
  if (s !== 'NSW' && s !== 'QLD') throw new HttpError('UNSUPPORTED_AREA', 'Site lookup covers NSW and Queensland only.');
  return s;
}

// A Cache API wrapper (Workers) with an in-memory fallback. Values are Response-like { body: ArrayBuffer | string, headers }.
export function createCache({ now = () => Date.now(), max = 200 } = {}) {
  const mem = new Map();
  const api = typeof caches !== 'undefined' && caches?.default ? caches.default : null;
  const keyUrl = (key) => `https://site-cache.invalid/${encodeURIComponent(key)}`;
  return {
    async get(key) {
      const hit = mem.get(key);
      if (hit && hit.expires > now()) return hit.value;
      if (hit) mem.delete(key);
      if (api) {
        try {
          const res = await api.match(keyUrl(key));
          if (res) return { body: await res.arrayBuffer(), headers: Object.fromEntries(res.headers) };
        } catch {
          /* cache unavailable */
        }
      }
      return null;
    },
    async put(key, value, ttlSec) {
      mem.set(key, { value, expires: now() + ttlSec * 1000 });
      if (mem.size > max) mem.delete(mem.keys().next().value);
      if (api) {
        try {
          await api.put(keyUrl(key), new Response(value.body, { headers: { ...value.headers, 'cache-control': `public, max-age=${ttlSec}` } }));
        } catch {
          /* cache unavailable */
        }
      }
    },
  };
}

/** Normalised search query: trimmed, punctuation stripped (keeping ' / -), spaces collapsed, uppercase. Equal queries share one cache entry. */
export function normalizeQuery(q) {
  return String(q ?? '').toUpperCase().replace(/[,.]/g, ' ').replace(/[^A-Z0-9'/\- ]/g, ' ').replace(/\s+/g, ' ').trim();
}

export function createSite({ store = null, fetchImpl, now = () => Date.now(), cache = null, searchMs = null, budgets = null } = {}) {
  const B = { requiredCall: REQUIRED_CALL_MS, lotPhase: LOT_PHASE_MS, optional: OPTIONAL_LAYER_MS, hedgeAttempt: HEDGE_ATTEMPT_MS, hedgeStagger: HEDGE_STAGGER_MS, ...(budgets || {}) }; // tests shorten these
  const doFetch = fetchImpl || ((...a) => globalThis.fetch(...a));
  const bytesCache = cache || createCache({ now });
  const iso = () => new Date(now()).toISOString();

  // Upstream calls ----------------------------------------------------------------------------------------------------------------
  async function upstream(url, params, { as = 'json', timeoutMs = 25000, retries = 1, post = false, signal: outer = null } = {}) {
    const full = params && !post ? `${url}?${new URLSearchParams(params)}` : url;
    let last = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await deadline(doFetch(full, { ...(post ? { method: 'POST', body: new URLSearchParams(params).toString() } : {}), headers: { 'user-agent': UA, accept: as === 'json' ? 'application/json' : '*/*', ...(post ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) }, signal: (() => { const t = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined; return outer && t && typeof AbortSignal.any === 'function' ? AbortSignal.any([t, outer]) : outer || t; })() }), timeoutMs + 1000, 'upstream fetch'); // a fetch that ignores its abort signal still cannot hang the request
        if (!res.ok) {
          last = new Error(`HTTP ${res.status}`);
          if (res.status < 500 && res.status !== 429) break;
          continue;
        }
        if (as === 'bytes') {
          const type = res.headers.get('content-type') || '';
          const bytes = new Uint8Array(await deadline(res.arrayBuffer(), timeoutMs + 1000, 'upstream body'));
          if (/json|text/i.test(type)) {
            // ArcGIS reports many failures as HTTP 200 with a JSON or text body: keep the message for the log and treat it as a failure.
            last = new Error(`HTTP ${res.status} ${type.split(';')[0]}: ${new TextDecoder().decode(bytes.subarray(0, 300))}`);
            break;
          }
          return { bytes, type };
        }
        const body = await deadline(res.json(), timeoutMs + 1000, 'upstream body');
        if (body === null || typeof body !== 'object') { last = new Error('empty or unexpected JSON body'); continue; }
        if (body?.error) {
          const code = body.error.code;
          last = new Error(`service error ${code}: ${body.error.message || ''}`);
          if ([500, 502, 503, 504, 429].includes(code)) continue;
          break;
        }
        return body;
      } catch (e) {
        last = e;
      }
    }
    // L17: log the host and path only. The query string carries the visitor's address search text, which is personal data and stays out of the logs.
    console.warn(`[site] upstream failed ${(() => { try { const u = new URL(url); return `${u.host}${u.pathname}`; } catch { return 'upstream'; } })()}: ${String(last?.message || last).slice(0, 120).replace(/https?:\/\/\S+/g, '[url]')}`);
    const timedOut = last?.name === 'TimeoutError' || last?.name === 'AbortError' || last?.timedOut === true;
    throw new HttpError('SITE_UPSTREAM', 'A government map service did not answer. Try again soon, or keep drawing without a lot.', { detail: String(last?.message || last).slice(0, 200), timedOut });
  }

  /**
   * Hedged query: the government layers sometimes leave a request hanging while an identical one answers at once (maps.six, 02/12/2026). A fresh
   * attempt starts every staggerMs, alternating over `urls` (mirrors of one layer), each with its own attemptMs; the first good answer wins and the
   * call fails only when every attempt has failed or totalMs has passed. The losers finish quietly on their own timeouts.
   */
  // `needFeatures`: an answer with an empty features array only wins once every mirror has said so (a lagging mirror must not hide a real lot).
  function hedged(urls, params, { totalMs = B.requiredCall, attemptMs = B.hedgeAttempt, staggerMs = B.hedgeStagger, post = false, needFeatures = false, as = 'json' } = {}) {
    return new Promise((resolve, reject) => {
      const t0 = Date.now();
      let done = false;
      let running = 0;
      let started = 0;
      let quick = 0; // immediate relaunches after fast failures, capped so a failing service is never hammered
      let last = null;
      const emptyFrom = new Set();
      // A request the service rejects outright (HTTP 4xx other than 429, or an ArcGIS error code other than 5xx/429) fails the same way every time.
      const fatal = (e) => /\b(?:HTTP|service error) (?!429)4\d\d\b/.test(String(e?.extra?.detail || e?.message || ''));
      const timers = [];
      const ctls = []; // the losers are aborted when one attempt wins, so a large body (a DEM TIFF) is never downloaded twice
      const finish = (fn, v) => { if (done) return; done = true; timers.forEach(clearTimeout); for (const c of ctls) { try { c.abort(); } catch { /* gone */ } } fn(v); };
      const launch = () => {
        if (done) return;
        const left = totalMs - (Date.now() - t0);
        if (left < 300) return;
        const url = urls[started % urls.length];
        started += 1;
        running += 1;
        const ctl = typeof AbortController === 'function' ? new AbortController() : null;
        if (ctl) ctls.push(ctl);
        upstream(url, params, { timeoutMs: Math.min(attemptMs, left), retries: 0, post, as, signal: ctl?.signal || null }).then((body) => {
          running -= 1;
          if (needFeatures && Array.isArray(body?.features) && !body.features.length) {
            emptyFrom.add(url);
            if (emptyFrom.size >= new Set(urls).size) finish(resolve, body);
            else if (!done && running === 0 && quick < urls.length) { quick += 1; launch(); }
            return;
          }
          finish(resolve, body);
        }, (e) => {
          last = e;
          running -= 1;
          if (done) return;
          if (fatal(e)) { finish(reject, e); return; }
          if (running === 0 && totalMs - (Date.now() - t0) < 300) finish(reject, last);
          else if (running === 0 && quick < urls.length) { quick += 1; launch(); } // failed fast: one more try now, then only on the stagger
        });
      };
      launch();
      for (let k = staggerMs; k < totalMs; k += staggerMs) { const t = setTimeout(launch, k); t.unref?.(); timers.push(t); }
      const end = setTimeout(() => finish(reject, last || Object.assign(new Error(`hedged query took longer than ${totalMs} ms`), { timedOut: true })), totalMs);
      end.unref?.();
      timers.push(end);
    });
  }

  async function rateLimit(request, kind) {
    if (!store?.hitRate) return;
    try { await rateLimitInner(request, kind); } catch (e) {
      if (e instanceof HttpError) throw e;
      // The limit store failing (D1 busy) never fails the lookup itself: the request goes ahead unlimited and the failure is logged.
      console.warn(`[site] rate limit store failed: ${String(e?.message || e).slice(0, 120)}`);
    }
  }

  async function rateLimitInner(request, kind) {
    const ip = clientIp(request);
    const [max, win] = LIMITS[kind];
    const nowMs = now();
    if (kind === 'search') {
      const [bMax, bWin] = SEARCH_BURST;
      const b = await store.hitRate(`site:searchburst:${ip}`, bWin, nowMs);
      if (b > bMax) throw new HttpError('RATE_LIMITED', 'Too many lookups. Wait a few seconds and try again.', { retryAfter: bWin });
    }
    const n = await store.hitRate(`site:${kind}:${ip}`, win, nowMs);
    if (n > max) throw new HttpError('RATE_LIMITED', 'Too many lookups. Wait a minute and try again.', { retryAfter: win });
    const day = await store.hitRate(`site:day:${ip}`, 86400, nowMs);
    if (day > DAY_LIMIT) throw new HttpError('RATE_LIMITED', 'Daily lookup limit reached. Try again tomorrow.', { retryAfter: 3600 });
  }

  // JSON results cached in the store (D1 table site_cache) so they survive Worker restarts and are shared by all Workers.
  async function jsonCached(key, ttl, compute, { ttlFor = null, accept = null } = {}) {
    const nowMs = now();
    if (store?.getSiteCache) {
      try {
        const hit = await store.getSiteCache(key, nowMs);
        if (hit) {
          const v = JSON.parse(hit);
          if (!accept || accept(v)) return { value: v, cached: true }; // e.g. an empty search answer cached by an older build is ignored
        }
      } catch {
        /* a cache failure never fails the request */
      }
    }
    const value = await compute();
    if (store?.putSiteCache) {
      try {
        const t = ttlFor ? ttlFor(value, ttl) : ttl;
        if (t > 0) await store.putSiteCache(key, JSON.stringify(value), t, nowMs);
      } catch {
        /* ignore */
      }
    }
    return { value, cached: false };
  }

  // Search --------------------------------------------------------------------------------------------------------------------------
  // Obvious suburb hints when the search names no state or postcode: only unambiguous major localities.
  const QLD_PLACES = new Set(['TOWNSVILLE', 'BRISBANE', 'CAIRNS', 'YANDINA', 'MACKAY', 'ROCKHAMPTON', 'BUNDABERG', 'TOOWOOMBA', 'IPSWICH', 'MAROOCHYDORE', 'NOOSA', 'HERVEY', 'GLADSTONE', 'KIRWAN', 'PORT DOUGLAS', 'MOUNT ISA', 'REDCLIFFE', 'CABOOLTURE', 'LOGAN']);
  const NSW_PLACES = new Set(['SYDNEY', 'NEWCASTLE', 'WAUCHOPE', 'TAMWORTH', 'GUNNEDAH', 'WOLLONGONG', 'GRAFTON', 'PARRAMATTA', 'DUBBO', 'ARMIDALE', 'KEMPSEY', 'NARRABRI', 'MACKSVILLE', 'PORT MACQUARIE', 'COFFS HARBOUR', 'WAGGA', 'ORANGE', 'BATHURST']);
  function softState(tokens) {
    const t = tokens.map((x) => String(x).toUpperCase());
    const hit = (set) => t.some((x, i) => set.has(x) || set.has(`${x} ${t[i + 1] || ''}`.trim()));
    const q = hit(QLD_PLACES);
    const n = hit(NSW_PLACES);
    return q && !n ? 'QLD' : n && !q ? 'NSW' : null;
  }
  function searchTokens(q) {
    return q.toUpperCase().replace(/[,.]/g, ' ').replace(/[^A-Z0-9'/\- ]/g, ' ').split(/\s+/).filter(Boolean);
  }

  // Timing (the NSW layer only has an index on the full address string, so only "starts with" queries are fast):
  //   1. exact prefix query, up to 4 s; a hit is returned straight away;
  //   2. otherwise, in parallel for up to 3.5 s: the same street with the nearest house numbers (prefix queries, two at a time)
  //      and the slow every-word query; nearest numbers come first.
  // Once either state has results the other only gets SEARCH_GRACE_MS more.
  const SEARCH_GRACE_MS = 1200;
  const byLen = (x, y) => x.label.length - y.label.length || x.label.localeCompare(y.label); // shortest first: closest to what was typed
  // The NSW addressing service is slow on a cold prefix query (7 s seen live), so the prefix gets a long budget and one retry.
  const SEARCH_TIMEOUT_MS = searchMs?.prefix ?? 2000;
  const SEARCH_FALLBACK_MS = searchMs?.fallback ?? 2500; // 2500 (03/12/2026, was 1200): the near number probes missed the budget live and the search said "slow"
  // 12000 (03/12/2026; 8000 on 03/12, 4000 before): the browser waits 16 s (SEARCH_TIMEOUT_MS in src/site/client.js), so the whole search may use
  // 12 s of it. That is only reached when every NSW source is slow at once: the sources are raced and the first exact answer is returned.
  const SEARCH_BUDGET_MS = searchMs?.budget ?? 12000;
  const SEARCH_HEDGE_MS = searchMs?.hedge ?? 400; // the AddressPoint layer answers in about 0.1 s when it is well; past this the other NSW sources start
  const NSW_ALT_ATTEMPT_MS = searchMs?.altAttempt ?? 5000; // one attempt at a secondary source (a fresh attempt starts every 1.5 s)
  const STREET_PROBES = [1, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 25, 30, 40, 50, 60, 80, 100];
  const NEAR_STEPS = 8;
  async function searchNsw(tokens, st) {
    const t0nsw = Date.now();
    // A fallback never runs past the whole search budget (less a margin), however long the prefix query took: a late answer would be cut off as "failed".
    const fb = () => Math.max(300, Math.min(SEARCH_FALLBACK_MS, SEARCH_BUDGET_MS - (Date.now() - t0nsw) - 250));
    const w = buildNswWhere(tokens);
    if (!w) return [];
    let settled = false; // set once this search has its answer: a primary attempt that fails later must not mark the answer as partial
    // Hedged (see hedged()): the addressing service leaves some queries hanging while a repeat answers in about 0.1 s (02/12/2026). The prefix query
    // (retries 1) gets most of the search budget with a fresh attempt every 0.7 s; the short fallbacks get a second attempt halfway through.
    const run = (where, timeoutMs = SEARCH_TIMEOUT_MS, n = '8', retries = 0) => hedged([`${SERVICES.nswAddresses}/query`], {
      f: 'json', where, outFields: 'address', returnGeometry: 'true', outSR: '4326', resultRecordCount: n,
    }, retries ? { totalMs: Math.max(timeoutMs, SEARCH_BUDGET_MS - 600), attemptMs: Math.max(timeoutMs, SEARCH_BUDGET_MS - 600), staggerMs: 1500 } : { totalMs: timeoutMs, attemptMs: timeoutMs, staggerMs: Math.max(300, Math.round(timeoutMs / 2)) })
      // Only the main prefix query failing means the service is not answering ("slow, try again"). A slow fallback (the every-word LIKE scans)
      // is not a failure of the search: when nothing else turned up, the answer is "no match" (live 03/12/2026: three missing addresses said "slow").
      .catch(() => { if (retries && !settled) st.nswPartial = true; return { features: [], failed: true }; });
    const toRows = (body) => (Array.isArray(body?.features) ? body.features : []).filter((f) => f && f.geometry && inNsw(Number(f.geometry.x), Number(f.geometry.y)) && typeof f.attributes?.address === 'string' && f.attributes.address).map((f) => ({
      label: `${titleCase(f.attributes.address)} NSW`, state: 'NSW', lon: round(Number(f.geometry.x), 6), lat: round(Number(f.geometry.y), 6),
    }));
    const words = searchWords(tokens, 'NSW');
    const streetOnly = !/^\d/.test(words[0] || '') && words.length >= 2;
    if (streetOnly) st.streetOnly = true;
    // A prefix query that times out is tried once more (the service is usually warm by then).
    // THREE SOURCES, RACED (03/12/2026). The AddressPoint layer alone was a single point of failure: it hangs, takes 4 to 21 s cold, and at times
    // answers every query with error 500 "Error performing query operation" (seen live 03/12/2026 for LIKE, = and range queries alike). When it has
    // not answered well within SEARCH_HEDGE_MS, the Address Location service and the Planning Portal typeahead are asked too; the first source with
    // an exact (validated) address wins. A healthy AddressPoint answer (rows or none) is final and keeps the fallbacks below exactly as before.
    const firstP = run(w.prefix, SEARCH_TIMEOUT_MS, '8', 1);
    let first = null; // the primary's body once it has answered
    let loc = null; // the Address Location answer once it has arrived
    firstP.then((b) => { first = b; });
    const none = { rows: [], failed: true };
    const gate = Promise.race([firstP, new Promise((res) => { const t = setTimeout(res, SEARCH_HEDGE_MS); t.unref?.(); })]).then((b) => !b || !!b.failed);
    const left = () => Math.max(500, SEARCH_BUDGET_MS - (Date.now() - t0nsw) - 700);
    const locP = gate.then((go) => (go ? nswLocation(words, left()) : none)).catch(() => none);
    const planP = gate.then((go) => (go ? nswPlanning(words, left()) : none)).catch(() => none);
    locP.then((v) => { loc = v; });
    const won = await new Promise((res) => {
      let open = 3;
      const seen = (v) => { if (v.rows.length) res(v); else if (--open === 0) res(null); };
      firstP.then((b) => { const rows = toRows(b).sort(byLen); if (rows.length) res({ rows, src: 'addresspoint' }); else if (!b.failed) res(null); else seen(none); });
      locP.then(seen);
      planP.then(seen);
      // Address Location found the street in the typed suburb but not the number: the primary gets a short grace only, then the street is offered.
      locP.then((v) => { if (v.street) { const t = setTimeout(() => res(null), SEARCH_GRACE_MS); t.unref?.(); } });
    });
    if (won) { settled = true; st.nswPartial = false; st.nswSource = won.src; return won.rows.slice(0, 8); }
    if (!first || first.failed) {
      settled = true;
      // The primary is not answering. A street the Address Location service confirmed is offered as a street row (never cached: st.nswPartial);
      // otherwise the caller reports "slow", not "not found".
      if (loc?.street) { st.nswPartial = true; st.nswSource = 'location'; return [loc.street]; }
      st.nswFailed = true;
      return [];
    }
    // Every fallback runs at once (never chained) and all of them are short; the overall search budget caps the lot.
    const TYPES = new Set(Object.values(ABBREV));
    const core = words.filter((x) => !/^\d/.test(x) && !TYPES.has(x));
    // The indexed fallbacks (near numbers, street probe, number and street alone) normally answer in well under a second. When one of them
    // times out and nothing was found, the service is overloaded (22 searches at once gave 6 false "no match", 04/12/2026): say "slow", not "no match".
    let fastFail = false;
    const runFast = (...a) => run(...a).then((b) => { if (b?.failed) fastFail = true; return b; });
    const nearP = streetOnly ? streetProbe(words, runFast, fb) : nearNumbers(words, runFast, fb);
    const anyP = w.words !== w.prefix ? run(w.words, fb()).then(toRows) : Promise.resolve([]);
    const looseP = core.length >= 2 ? run(core.map((x) => `address LIKE '%${sqlText(x)}%'`).join(' AND '), fb(), '8').then(toRows) : Promise.resolve([]);
    // The typed suburb is often not the address's own locality ("32 Henrys Lane Tamworth" is in Hallsville): the number and street alone is a fast
    // prefix (indexed) query, answers in the typed suburb come first. The every-word fallbacks above are slow LIKE scans that often miss the budget.
    const ti = words.findIndex((x) => STREET_WORD.test(x));
    const place = ti >= 0 ? words.slice(ti + 1).map((x) => String(x).toUpperCase()) : [];
    const streetP = ti >= 1 && place.length && /^\d/.test(words[0])
      ? runFast(`address LIKE '${sqlText(words.slice(0, ti + 1).join(' '))} %'`, fb(), '8').then(toRows)
        .then((rows) => {
          // Answers in the typed suburb only; when there are none, the street is accepted only if it exists in one suburb alone ("32 Henrys Lane
          // Tamworth" is Hallsville). A street in many suburbs is not guessed at (15 Bridge Street Wauchope offered Lake Tabourie and Tempe, 03/12/2026).
          const inPlace = rows.filter((r) => place.every((x) => r.label.toUpperCase().includes(x)));
          if (inPlace.length) return inPlace;
          const locality = (r) => r.label.toUpperCase().replace(/\s+NSW$/, '').split(String(words[ti]).toUpperCase()).slice(1).join(' ').trim();
          return new Set(rows.map(locality)).size === 1 ? rows : [];
        })
      : Promise.resolve([]);
    const [street0, near, any, loose] = await Promise.all([streetP, nearP.then((b) => b.flatMap(toRows)), anyP, looseP]);
    const seen = new Set();
    // The every-word scans match the number anywhere ("25" in "295A Beardy Street" or a unit number): keep only rows whose house number is the
    // one typed, so "25 Beardy Street Armidale" never offers 92 or 295A Beardy Street (live 03/12/2026).
    const num = /^\d/.test(words[0] || '') ? String(words[0]).toUpperCase() : null;
    const sameNum = (r) => !num || new RegExp(`^(?:[^,]*/)?${num.replace(/[^0-9A-Z]/g, '')}\\b`, 'i').test(r.label);
    const all = [...street0, ...near, ...any.filter(sameNum), ...loose.filter(sameNum)].filter((r) => !seen.has(r.label) && seen.add(r.label)).slice(0, 8);
    if (!all.length) { if (fastFail) st.nswPartial = true; return []; }
    // A street level result next to the real neighbouring addresses: "Bridge Street Wauchope NSW (pick your block on the map)".
    const street = all[0].label.replace(/^(?:(?:unit|u|flat|shop|lot)\s*\S+\s*,?\s*)?(?:\d+[a-z]?\/)?\d+[a-z]?(?:-\d+[a-z]?)?\s+/i, '');
    const streetRow = { ...all[0], label: `${street} (pick your block on the map)`, street: true };
    return streetOnly ? [streetRow, ...all].slice(0, 8) : [...all, streetRow].slice(0, 8);
  }

  const inNsw = (lon, lat) => Number.isFinite(lon) && Number.isFinite(lat) && lon > 140.5 && lon < 160 && lat > -38 && lat < -28;
  const upText = (v) => String(v ?? '').toUpperCase().replace(/\s+/g, ' ').trim();

  /**
   * NSW Address Location web service (maps.six, not ArcGIS): one structured request, coordinates in the answer (GDA94, within 2 m of GDA2020).
   * The service is fuzzy (it returns the closest house number, or another suburb with the same postcode), so every row is checked here: same road
   * name and type, the same house number, and the typed suburb unless the service says it fell back to the suburb's postcode (the label always
   * carries the real suburb). Answers { rows, street?, failed }: `street` is a street row when the road exists in the typed suburb. Never throws.
   */
  async function nswLocation(words, totalMs) {
    const p = parseNswAddress(words);
    if (!p) return { rows: [], failed: true };
    let body;
    try {
      body = await hedged([SERVICES.nswAddressLocation], { houseNumber: p.number, roadName: p.road, roadType: p.type, suburb: p.suburb, postCode: '', projection: 'EPSG:4326' },
        { totalMs, attemptMs: Math.min(totalMs, NSW_ALT_ATTEMPT_MS), staggerMs: 1500 });
    } catch { return { rows: [], failed: true }; }
    const res = body?.addressResult;
    if (!res || typeof res !== 'object') return { rows: [], failed: true };
    const viaPostcode = (Array.isArray(res.searchMethod?.methodDescriptions) ? res.searchMethod.methodDescriptions : []).some((x) => /postcode/i.test(String(x)));
    const list = (Array.isArray(res.addresses) ? res.addresses : []).map((a) => {
      if (!a || typeof a !== 'object') return null;
      const r = { num: upText(a.houseNumberString).replace(/ /g, ''), road: upText(a.roadName), type: upText(a.roadType), suburb: upText(a.suburbName), lon: Number(a.addressPoint?.centreX), lat: Number(a.addressPoint?.centreY) };
      return r.road === p.road && r.type === p.type && r.suburb && inNsw(r.lon, r.lat) ? r : null;
    }).filter(Boolean);
    const row = (a) => { const g = gda94to2020(a.lon, a.lat); return { label: `${titleCase([a.num, a.road, a.type, a.suburb].filter(Boolean).join(' '))} NSW`, state: 'NSW', lon: round(g.lon, 6), lat: round(g.lat, 6) }; };
    const here = list.find((a) => a.suburb === p.suburb);
    const street = here ? { ...row({ ...here, num: '' }), label: `${titleCase(`${here.road} ${here.type} ${here.suburb}`)} NSW (pick your block on the map)`, street: true } : null;
    const seen = new Set();
    const uniq = (rows) => rows.filter((r) => !seen.has(r.label) && seen.add(r.label));
    if (!p.number) { // a street on its own: the street row, then the first addresses on it
      const rows = uniq(list.filter((a) => a.suburb === p.suburb && a.num).map(row)).slice(0, 6);
      return { rows: street ? [street, ...rows] : [], street, failed: false, src: 'location' };
    }
    const rows = uniq(list.filter((a) => a.num === p.number && (a.suburb === p.suburb || viaPostcode)).map(row)).sort(byLen);
    return { rows, street, failed: false, src: 'location' };
  }

  /**
   * NSW Planning Portal address typeahead (api.apps1.nsw.gov.au, a different system again): address text and a property id; the point is an
   * interior point of the property boundary (a second request per property, web mercator). The typeahead is fuzzy, so only addresses that START
   * with the typed words are kept (the same rule as the AddressPoint prefix query). Answers { rows, failed }. Never throws.
   */
  async function nswPlanning(words, totalMs) {
    const flat = (t) => upText(String(t).replace(/[,/]/g, ' '));
    const typed = flat(words.join(' '));
    if (typed.length < 5 || !typed.includes(' ')) return { rows: [], failed: true };
    const t0 = Date.now();
    let list;
    try {
      list = await hedged([SERVICES.nswPlanningAddress], { a: words.join(' '), noOfRecords: '8' }, { totalMs: Math.max(500, Math.round(totalMs * 0.6)), attemptMs: Math.min(totalMs, NSW_ALT_ATTEMPT_MS), staggerMs: 1500 });
    } catch { return { rows: [], failed: true }; }
    if (!Array.isArray(list)) return { rows: [], failed: true };
    const hits = [];
    for (const it of list) {
      const text = upText(it?.address).replace(/\s+\d{4}$/, '');
      const id = Number(it?.propId);
      if (text && Number.isInteger(id) && id > 0 && flat(text).startsWith(typed) && !hits.some((h) => h.text === text)) hits.push({ text, id });
      if (hits.length >= 4) break;
    }
    if (!hits.length) return { rows: [], failed: false, src: 'planning' };
    const pointOf = async (id) => {
      const body = await upstream(SERVICES.nswPlanningBoundary, { id: String(id), Type: 'property' }, { timeoutMs: Math.max(500, Math.min(NSW_ALT_ATTEMPT_MS, totalMs - (Date.now() - t0))), retries: 1 });
      const g = (Array.isArray(body) ? body : [])[0]?.geometry;
      const wkid = Number(g?.spatialReference?.wkid ?? g?.spatialReference?.latestWkid);
      if (!g || ![3857, 102100, 900913].includes(wkid)) return null;
      const polys = ringsToPolygons((Array.isArray(g.rings) ? g.rings : []).map(cleanRing).filter((r) => r.length >= 4));
      if (!polys.length) return null;
      polys.sort((x, y) => polygonArea(y) - polygonArea(x));
      const pt = interiorPoint(polys[0].outer, polys[0].holes);
      if (!pt || !Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) return null;
      const lon = (pt[0] / 6378137) * (180 / Math.PI);
      const lat = (2 * Math.atan(Math.exp(pt[1] / 6378137)) - Math.PI / 2) * (180 / Math.PI);
      return inNsw(lon, lat) ? { lon, lat } : null;
    };
    const ids = [...new Set(hits.map((h) => h.id))];
    const pts = new Map(await Promise.all(ids.map((id) => pointOf(id).catch(() => null).then((pt) => [id, pt]))));
    const rows = hits.filter((h) => pts.get(h.id)).map((h) => ({ label: `${titleCase(h.text)} NSW`, state: 'NSW', lon: round(pts.get(h.id).lon, 6), lat: round(pts.get(h.id).lat, 6) })).sort(byLen);
    return { rows, failed: !rows.length, src: 'planning' };
  }

  // Street name only (no house number): the layer is only indexed on the start of the address, so probe common numbers on that street.
  async function streetProbe(words, run, fb = () => SEARCH_FALLBACK_MS) {
    const rest = sqlText(words.join(' '));
    const found = [];
    const t0 = Date.now();
    let i = 0;
    const worker = async () => {
      while (i < STREET_PROBES.length && found.length < 6 && Date.now() - t0 < fb()) {
        const k = STREET_PROBES[i++];
        const body = await run(`address LIKE '${k} ${rest}%'`, fb(), '1');
        if (Array.isArray(body?.features) && body.features.length) found.push({ k, body });
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    return found.sort((a, b) => a.k - b.k).map((x) => x.body);
  }

  // Same street, nearest house numbers first (an address that does not exist, e.g. 30 Henrys Lane, shows 29 and 31).
  async function nearNumbers(words, run, fb = () => SEARCH_FALLBACK_MS) {
    if (words.length < 2 || !/^\d+$/.test(words[0])) return [];
    const n = Number(words[0]);
    const rest = sqlText(words.slice(1).join(' '));
    const order = [];
    for (let d = 1; d <= NEAR_STEPS; d++) {
      if (n - d > 0) order.push(n - d);
      order.push(n + d);
    }
    const found = [];
    const t0 = Date.now();
    let i = 0;
    const worker = async () => {
      while (i < order.length && found.length < 4 && Date.now() - t0 < fb()) {
        const k = order[i++];
        const body = await run(`address LIKE '${k} ${rest}%'`, fb(), '2');
        if (Array.isArray(body?.features) && body.features.length) found.push({ k, body });
      }
    };
    await Promise.all([worker(), worker()]);
    return found.sort((a, b) => Math.abs(a.k - n) - Math.abs(b.k - n)).map((x) => x.body);
  }

  // QLD search uses the state composite geocoder (about 0.1 s, no token). The Addresses layer LIKE queries took 6 to 25 s live and are not used.
  const QLD_PREFIX_MS = searchMs?.qldPrefix ?? 3000;
  const QLD_MIN_SCORE = 80;
  const QLD_STREET_SCORE = 70;
  const STREET_WORD = /\b(street|road|avenue|drive|court|lane|place|crescent|parade|terrace|highway|boulevard|close|way|circuit|esplanade|track)\b/i;
  async function searchQld(tokens, st, { timeoutMs = QLD_PREFIX_MS } = {}) {
    const w = searchWords(tokens, 'QLD'); // street type abbreviations expanded ("St" to "Street")
    if (!w.length) return [];
    const ask = async (parts, extra = {}) => {
      const body = await upstream(`${SERVICES.qldGeocoder}/findAddressCandidates`, {
        SingleLine: parts.join(' '), maxLocations: '8', outFields: 'Match_addr,Addr_type,Score', outSR: '4326', f: 'json', ...extra,
      }, { timeoutMs, retries: 0 });
      return Array.isArray(body.candidates) ? body.candidates : [];
    };
    const norm = (c) => {
      const a = c.attributes || {};
      const score = Number(c.score ?? a.Score);
      const lon = Number(c.location?.x);
      const lat = Number(c.location?.y);
      const addr = String(c.address || a.Match_addr || '').trim();
      if (!addr || !Number.isFinite(score) || !Number.isFinite(lon) || !Number.isFinite(lat)) return null;
      return { addr, score, lon, lat, type: String(a.Addr_type || '') };
    };
    const rank = (t) => (t === 'PointAddress' ? 0 : t === 'StreetAddress' ? 1 : 2);
    // The composite locator scores fuzzy matches highly ("10 Smith Street Townsville" scored 10 Smith Crescent, Paluma; "1 Ogden Street Townsville
    // City" scored 1 Olden Court, Bushland Beach; live test 02/12/2026). A candidate must carry the typed street name words and, when one was typed,
    // the same street type; one in the typed locality is listed first.
    const lw = w.map((x) => String(x).toLowerCase());
    const ti = lw.findIndex((x) => STREET_WORD.test(x));
    // Unit, flat, shop and lot prefixes and anything with a digit (2, 10, 2/10, u2) are not street name words.
    const typed = ti >= 0 ? { name: lw.slice(0, ti).filter((x) => !/\d/.test(x) && !/^(?:unit|u|flat|shop|lot|apt|suite)$/.test(x)), type: lw[ti], place: lw.slice(ti + 1).filter((x) => x !== 'qld' && !/^\d{4}$/.test(x)) } : null;
    const wordsOf = (t) => String(t).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    const sameStreet = (addr) => {
      if (!typed || !typed.name.length) return true;
      const segs = String(addr).split(',').map(wordsOf);
      const first = segs.find((x) => x.includes(typed.type)) || segs[0] || []; // "Unit 2, 10 Smith Street, ..." keeps the street in its second part
      return typed.name.every((x) => first.includes(x)) && first.includes(typed.type);
    };
    const inPlace = (addr) => { if (!typed || !typed.place.length) return true; const segs = String(addr).split(','); const k = segs.findIndex((x) => wordsOf(x).includes(typed.type)); return typed.place.every((x) => wordsOf(segs.slice(k + 1).join(' ')).includes(x)); };
    const exactOf = (cs) => cs.map(norm).filter((c) => c && c.score >= QLD_MIN_SCORE && /^\s*(?:[a-z]+\s*)?(?:\d+[a-z]?\/)?\d/i.test(c.addr) && sameStreet(c.addr))
      .sort((x, y) => Number(inPlace(y.addr)) - Number(inPlace(x.addr)) || rank(x.type) - rank(y.type) || y.score - x.score)
      .map((c) => ({ label: /\bQLD\b/i.test(c.addr) ? c.addr : `${c.addr}, QLD`, state: 'QLD', lon: round(c.lon, 6), lat: round(c.lat, 6) }));
    const streetOf = (cs) => {
      const seen = new Set();
      return cs.map(norm).filter((c) => c && c.score >= QLD_STREET_SCORE && !/^\s*\d/.test(c.addr) && sameStreet(c.addr) && inPlace(c.addr) && (c.type === 'StreetName' || c.type === 'StreetAddress' || STREET_WORD.test(c.addr.split(',')[0] || '')) )
        .sort((x, y) => y.score - x.score)
        .map((c) => {
          const parts = c.addr.split(',').map((x) => x.trim()).filter((x) => x && !/^QLD$/i.test(x));
          return { label: `${parts[0]}${parts[1] ? `, ${parts[1]}` : ''} QLD (pick your block on the map)`, state: 'QLD', lon: round(c.lon, 6), lat: round(c.lat, 6), street: true };
        }).filter((r) => !seen.has(r.label) && seen.add(r.label));
    };
    try {
      const first = await ask(w);
      const exact = exactOf(first);
      if (exact.length) return exact.slice(0, 8);
      // The locator matches a number only with its own suburb name ("12 Sheridan Street Cairns" finds nothing, "... Cairns City" does;
      // live test 04/12/2026). Ask again without the typed place, addresses only, and keep the ones in the typed town (suburb or council).
      const noPlace = typed && typed.place.length ? w.slice(0, ti + 1) : null;
      if (noPlace && /^\d/.test(w[0])) {
        // Two guesses at once: the street anywhere in Queensland, and the typed town as "<town> City" (Toowoomba City, Rockhampton City).
        const tries = await Promise.allSettled([ask(noPlace, { category: 'Point Address,Subaddress', maxLocations: '20' }), ask([...w, 'CITY'], { category: 'Point Address,Subaddress' })]);
        const seenA = new Set();
        const again = exactOf(tries.flatMap((r) => (r.status === 'fulfilled' ? r.value : []))).filter((r) => inPlace(r.label) && !seenA.has(r.label) && seenA.add(r.label));
        if (again.length) return again.slice(0, 8);
      }
      let street = streetOf(first);
      // A street with no number in a town whose suburb is named differently: find any address on that street in the typed town.
      if (!street.length && noPlace && !/^\d/.test(w[0])) {
        const seen = new Set();
        street = (await ask(['1', ...w], { category: 'Point Address' })).map(norm)
          .filter((c) => c && c.score >= QLD_STREET_SCORE && sameStreet(c.addr) && inPlace(c.addr))
          .map((c) => {
            const parts = c.addr.split(',').map((x) => x.trim()).filter((x) => x && !/^QLD$/i.test(x));
            const name = parts[0].replace(/^\s*(?:[a-z]+\s*)?(?:\d+[a-z]?\/)?\d+[a-z]?\s+/i, '');
            return { label: `${name}${parts[1] ? `, ${parts[1]}` : ''} QLD (pick your block on the map)`, state: 'QLD', lon: round(c.lon, 6), lat: round(c.lat, 6), street: true };
          }).filter((r) => !seen.has(r.label) && seen.add(r.label));
      }
      // No such number: ask again for the street alone (one more quick call, still inside the overall budget).
      if (!street.length && /^\d/.test(w[0]) && w.length > 2) street = streetOf(await ask(w.slice(1)));
      return street.slice(0, 3);
    } catch { st.qldFailed = true; return []; }
  }

  // Per isolate LRU (Map insertion order) of finished searches, and the in flight searches by normalised query.
  const searchMem = new Map(); // key -> { value, expires }
  const searchInflight = new Map(); // key -> Promise<{ value, partial }>
  const memGet = (key) => {
    const hit = searchMem.get(key);
    if (!hit) return null;
    if (hit.expires <= now()) { searchMem.delete(key); return null; }
    searchMem.delete(key);
    searchMem.set(key, hit); // refresh recency
    return hit.value;
  };
  const memPut = (key, value, ttlSec) => {
    searchMem.delete(key);
    searchMem.set(key, { value, expires: now() + ttlSec * 1000 });
    while (searchMem.size > SEARCH_MEM_MAX) searchMem.delete(searchMem.keys().next().value);
  };
  const edgeApi = () => (typeof caches !== 'undefined' && caches?.default ? caches.default : null);
  const searchHeaders = (tag) => ({ 'cache-control': 'public, max-age=300', 'x-search-cache': tag });
  const usable = (v) => Array.isArray(v?.results) && v.results.length > 0;

  async function runSearch(key, tokens, only, st = { partial: false }) {
    const wantNsw = only !== 'QLD';
    const wantQld = only !== 'NSW';
    const { value, cached } = await jsonCached(key, TTL.search, async () => {
      // Each provider has its own short timeout and never takes the other down. Once one state has answered with results, the other
      // gets SEARCH_GRACE_MS more and is then left out of this answer.
      const pa = wantNsw ? searchNsw(tokens, st).catch(() => { st.nswFailed = true; return []; }) : Promise.resolve([]);
      const pb = wantQld ? searchQld(tokens, st, { timeoutMs: only === 'QLD' ? 5000 : QLD_PREFIX_MS }).catch(() => { st.qldFailed = true; return []; }) : Promise.resolve([]);
      const graceAfter = (p) => p.then((r) => (r.length ? new Promise((res) => setTimeout(() => res(null), SEARCH_GRACE_MS)) : new Promise(() => {})));
      const cut = Promise.race([graceAfter(pa), graceAfter(pb)]).then(() => []);
      // Overall budget: whatever has arrived when it runs out is the answer; a provider that has not answered counts as failed.
      const box = { a: [], b: [], aDone: false, bDone: false };
      pa.then((r) => { box.a = r; box.aDone = true; });
      pb.then((r) => { box.b = r; box.bDone = true; });
      let budgetTimer;
      const budget = new Promise((res) => { budgetTimer = setTimeout(() => res('budget'), SEARCH_BUDGET_MS); budgetTimer.unref?.(); });
      const both = Promise.all([Promise.race([pa, cut]), Promise.race([pb, cut])]);
      const outcome = await Promise.race([both, budget]);
      clearTimeout(budgetTimer);
      // NSW was left out because the other state answered first (grace): the answer is served but never cached, or a slow NSW service would
      // hide the NSW address behind a Queensland one for a day.
      if (outcome !== 'budget' && !box.aDone && wantNsw && !only) st.nswPartial = true;
      if (outcome === 'budget') { // out of time: a provider that has not answered is treated as failed (never as no match)
        if (!box.aDone && wantNsw) st.nswFailed = true;
        if (!box.bDone && wantQld) st.qldFailed = true;
      }
      const a = box.a;
      const b = box.b;
      // Interleave so both states show; each state's list is already in best-first order.
      const seen = new Set();
      const merged = [];
      for (let i = 0; merged.length < 8 && (i < a.length || i < b.length); i++) {
        for (const r of [a[i], b[i]]) {
          if (r && !seen.has(r.label)) {
            seen.add(r.label);
            merged.push(r);
          }
        }
      }
      return { results: merged.slice(0, 8) };
    }, { ttlFor: (v, ttl) => (st.nswPartial || st.nswFailed || st.qldFailed || !v.results.length ? 0 : ttl), accept: usable });
    const partial = !cached && !!(st.nswPartial || st.nswFailed || st.qldFailed);
    // Only a successful, complete, non-empty answer is ever cached (in memory, the Workers cache and the store above); empty never is.
    if (usable(value) && !partial) {
      memPut(key, value, TTL.search);
      const edge = edgeApi();
      if (edge && !cached) {
        try { await edge.put(`https://site-cache.invalid/${encodeURIComponent(key)}`, new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${TTL.search}` } })); } catch { /* ignore */ }
      }
    }
    return { value, cached, st };
  }

  async function search(request, url) {
    const q = (url.searchParams.get('q') || '').trim();
    if (q.length < 3) { await rateLimit(request, 'search'); return json({ results: [] }); }
    if (q.length > 120) { await rateLimit(request, 'search'); throw new HttpError('BAD_REQUEST', 'q is too long.'); }
    const tokens = searchTokens(q);
    const only = inferState(tokens);
    // The cache key is the words that reach the upstream (state, postcode and punctuation removed, street types expanded), so
    // "756 Quia Road Gunnedah NSW" and "756 quia rd, gunnedah" share one entry with "756 Quia Road Gunnedah".
    const words = searchWords(tokens, only).join(' ');
    if (words.length < 3) { await rateLimit(request, 'search'); return json({ results: [] }); }
    const scope = only || 'ANY';
    const key = `search:v5:${scope}:${words}`; // v4 (03/12/2026): NSW answers may come from the Address Location or Planning Portal sources; v2/v3 (03/12/2026): QLD street matching, NSW street prefix fallback
    const readKeys = only ? [key, `search:v5:ANY:${words}`] : [key];
    const fit = (v) => (only ? { results: v.results.filter((r) => r.state === only), ...(v.hint ? { hint: v.hint } : {}) } : v);
    const okFit = (v) => usable(v) && fit(v).results.length > 0;
    // 1. per isolate LRU, 2. Workers Cache API (24 h): both skip the rate limit, they cost the upstream nothing.
    for (const k of readKeys) {
      const mem = memGet(k);
      if (mem && okFit(mem)) return json(fit(mem), 200, searchHeaders('memory'));
    }
    const edge = edgeApi();
    if (edge) {
      for (const k of readKeys) {
        try {
          const hit = await edge.match(`https://site-cache.invalid/${encodeURIComponent(k)}`);
          if (hit) {
            const v = await hit.json();
            if (okFit(v)) { memPut(k, v, TTL.search); return json(fit(v), 200, searchHeaders('edge')); }
          }
        } catch {
          /* cache unavailable */
        }
      }
    }
    await rateLimit(request, 'search');
    // 3. identical in flight searches share one upstream request (per isolate).
    let p = searchInflight.get(key);
    const joined = !!p;
    if (!p) {
      p = runSearch(key, tokens, only, { partial: false }).finally(() => searchInflight.delete(key));
      searchInflight.set(key, p);
    }
    let done;
    try { done = await p; } catch (e) {
      if (e instanceof HttpError) throw e;
      // Our own exception in the search path: logged (no query text), and the browser gets "slow, try again" (which it retries), never a 500.
      console.error(`[site] search failed: ${String(e?.stack || e?.message || e).split('\n').slice(0, 3).join(' | ').slice(0, 300)}`);
      return json({ results: [], unavailable: true }, 200, { 'cache-control': 'no-store', 'x-search-cache': 'error' });
    }
    const { value, cached, st } = done;
    const streetOnly = !!st?.streetOnly;
    const out = { ...value };
    if (streetOnly) out.hint = 'number';
    // The upstream timed out: say so (never "not found"), and never cache or let a browser cache the answer.
    if (!value.results.length && (st?.nswFailed || st?.qldFailed || st?.nswPartial)) {
      return json({ results: [], unavailable: true }, 200, { 'cache-control': 'no-store', 'x-search-cache': 'unavailable' });
    }
    return json(out, 200, searchHeaders(joined ? 'coalesced' : cached ? 'store' : 'miss'));
  }

  // Lot ----------------------------------------------------------------------------------------------------------------------------
  const point = (lon, lat) => ({ geometry: `${lon},${lat}`, geometryType: 'esriGeometryPoint', inSR: '7844', spatialRel: 'esriSpatialRelIntersects' });
  const envelope = (b, srid) => ({
    geometry: JSON.stringify({ xmin: b.minE, ymin: b.minN, xmax: b.maxE, ymax: b.maxN, spatialReference: { wkid: srid } }),
    geometryType: 'esriGeometryEnvelope', inSR: String(srid), spatialRel: 'esriSpatialRelIntersects',
  });

  function parcelOf(state, f) {
    if (!f || typeof f !== 'object') return null;
    const a = f.attributes && typeof f.attributes === 'object' ? f.attributes : {};
    const rings = Array.isArray(f.geometry?.rings) ? f.geometry.rings.map(cleanRing).filter((r) => r.length >= 4) : [];
    const polys = ringsToPolygons(rings);
    if (!polys.length) return null;
    polys.sort((x, y) => polygonArea(y) - polygonArea(x)); // every part of a multipart lot kept, the largest first
    if (state === 'NSW') {
      const lotNumber = String(a.lotnumber ?? '').trim();
      const section = String(a.sectionnumber ?? '').trim();
      const planLabel = formatPlan(a.planlabel);
      return { id: a.lotidstring || `${lotNumber}/${section}/${planLabel}`, lotNumber, section, planLabel, registered: Number(a.planlotarea) || null, lotPlan: a.lotidstring || '', isRoad: false, polys };
    }
    const lotNumber = String(a.lot ?? '').trim();
    const planLabel = formatPlan(a.plan);
    const road = /road/i.test(String(a.tenure || '')) || /road/i.test(String(a.parcel_typ || ''));
    return { id: a.lotplan || `${lotNumber}${planLabel}`, lotNumber, section: '', planLabel, registered: Number(a.lot_area) || null, lotPlan: a.lotplan || '', isRoad: road, polys, locality: a.locality, shire: a.shire_name };
  }

  async function lookupLotIn(state, lon, lat, srid) {
    const layer = state === 'NSW' ? SERVICES.nswLot : SERVICES.qldLot;
    const fields = state === 'NSW' ? 'lotnumber,sectionnumber,planlabel,planlotarea,lotidstring,stratumlevel,hasstratum' : 'lot,plan,lotplan,lot_area,tenure,parcel_typ,locality,shire_name';
    const urls = state === 'NSW' ? [`${layer}/query`, `${SERVICES.nswLotAlt}/query`] : [`${layer}/query`];
    const body = await hedged(urls, { f: 'json', ...point(lon, lat), outFields: fields, returnGeometry: 'true', outSR: String(srid) }, { totalMs: B.requiredCall, needFeatures: true });
    // An answer with no features array is the service failing (an error page, an empty body), not "no lot here".
    if (!Array.isArray(body?.features)) throw new HttpError('SITE_UPSTREAM', 'A government map service did not answer.', { detail: 'the lot query returned no features array' });
    const parcels = body.features.map((f) => { try { return parcelOf(state, f); } catch { return null; } }).filter(Boolean).filter((p) => !p.isRoad);
    if (!parcels.length) return null;
    // Strata and volumetric lots stack on one footprint: take the largest parcel at the point (the parent lot).
    const area = (p) => p.polys.reduce((s, q) => s + polygonArea(q), 0);
    return parcels.reduce((a, b) => (area(b) > area(a) ? b : a));
  }

  const toRel = (ring, o) => ring.map(([e, n]) => [round(e - o.e, 3), round(n - o.n, 3)]);
  const polysRel = (polys, o) => polys.map((p) => ({ outer: toRel(p.outer, o), holes: p.holes.map((h) => toRel(h, o)) }));

  const lotInflight = new Map(); // key -> Promise<{ value, cached }>: identical lookups in flight at once share one set of upstream calls (per isolate)

  function parseLotParams(url) {
    const lon = num(url.searchParams.get('lon'), 'lon');
    const lat = num(url.searchParams.get('lat'), 'lat');
    let zone;
    try {
      zone = mgaZoneForLon(lon);
    } catch {
      throw new HttpError('UNSUPPORTED_AREA', 'That location is outside NSW and Queensland. Site lookup only covers those two states.');
    }
    if (lat > -9 || lat < -38) throw new HttpError('UNSUPPORTED_AREA', 'That location is outside NSW and Queensland. Site lookup only covers those two states.');
    const wanted = stateParam(url);
    const srid = mgaSrid(zone);
    // `radius` (metres, 0 to 300) is the locality plan's name for the same thing; neighbourM wins when both are sent.
    const radiusParam = url.searchParams.get('radius');
    if (radiusParam !== null && radiusParam !== '' && !Number.isFinite(Number(radiusParam))) throw new HttpError('BAD_REQUEST', 'radius must be a number of metres.');
    const radiusClamped = radiusParam === null || radiusParam === '' ? null : Math.min(RADIUS_MAX_M, Math.max(0, Math.round(Number(radiusParam))));
    const nbRaw = url.searchParams.get('neighbourM');
    const neighbourParam = nbRaw !== null && nbRaw !== '' ? nbRaw : radiusClamped;
    if (nbRaw !== null && nbRaw !== '' && !Number.isFinite(Number(nbRaw))) throw new HttpError('BAD_REQUEST', 'neighbourM must be a number of metres.');
    const nbKey = neighbourParam === null || neighbourParam === '' ? 'auto' : String(Math.min(NEIGHBOUR_MAX_M, Math.max(0, Math.round(Number(neighbourParam)))));
    return { lon, lat, zone, wanted, srid, neighbourParam, nbKey };
  }

  async function lot(request, url) {
    // Parameter errors still count against the IP limit (they cost nothing upstream but are cheap to spam).
    let P;
    try {
      P = parseLotParams(url);
    } catch (e) {
      await rateLimit(request, 'lot');
      throw e;
    }
    const { lon, lat, zone, wanted, srid, neighbourParam, nbKey } = P;
    const lotKey = `lot3:${wanted || 'auto'}:${round(lon, 5)}:${round(lat, 5)}:${nbKey}`;
    // F4 (load test): a lookup already stored costs the upstream nothing, so it is answered before the per IP limit is charged.
    if (store?.getSiteCache) {
      try {
        const hit = await store.getSiteCache(lotKey, now());
        if (hit) return lotResponse(JSON.parse(hit));
      } catch {
        /* a cache failure never fails the request */
      }
    }
    await rateLimit(request, 'lot');
    let flight = lotInflight.get(lotKey);
    if (!flight) {
      flight = runLot(lotKey, { lon, lat, zone, wanted, srid, neighbourParam }).finally(() => lotInflight.delete(lotKey));
      lotInflight.set(lotKey, flight);
    }
    const { value } = await flight;
    return lotResponse(value);
  }

  // A result with a missing part (neighbours, zoning or council failed) is never stored and never cached by the browser or edge, so the next lookup retries it.
  const isPartialLot = (v) => (Array.isArray(v.warnings) && v.warnings.length > 0) || (v.notes || []).some((n) => /Neighbouring lots could not be loaded|Zoning could not be looked up|Council not found/.test(n)) || v.zoningPending === true || v.councilPending === true;
  const lotResponse = (value) => {
    const partial = isPartialLot(value);
    return json(value, 200, { 'cache-control': partial ? 'no-store' : 'public, max-age=3600' });
  };

  function runLot(lotKey, { lon, lat, zone, wanted, srid, neighbourParam }) {
    return jsonCached(lotKey, TTL.lot, async () => {      const order = wanted ? [wanted] : lat < -29 ? ['NSW', 'QLD'] : ['QLD', 'NSW'];
      let state = null;
      let parcel = null;
      let failure = null;
      const phaseEnd = Date.now() + B.lotPhase;
      for (const s of order) {
        const left = phaseEnd - Date.now();
        if (left < 500) { failure = failure || Object.assign(new Error('lot phase out of time'), { timedOut: true }); break; }
        try {
          parcel = await deadline(lookupLotIn(s, lon, lat, srid), left, 'lot query');
        } catch (e) {
          failure = e;
          continue;
        }
        if (parcel) {
          state = s;
          break;
        }
      }
      if (!parcel) {
        if (failure) {
          if (!(failure instanceof HttpError) && failure.timedOut !== true) throw failure; // our own exception: a 500 INTERNAL_ERROR with the stack logged
          const timedOut = failure.timedOut === true || failure.extra?.timedOut === true;
          console.error(JSON.stringify({ event: 'lot_upstream_failed', message: String(failure?.message || failure).slice(0, 200), detail: failure?.extra?.detail, stack: failure?.stack?.split('\n').slice(0, 4) }));
          const where = (state || order[0]) === 'QLD' ? 'Queensland' : 'NSW';
          throw new HttpError('UPSTREAM', `The ${where} map service did not answer. Try again in a minute.`, { timedOut }, timedOut ? 504 : 502);
        }
        throw new HttpError('NOT_FOUND', 'No lot was found at that address.');
      }
      // One parcel supplies the area, label, outline and origin. A multipart lot keeps every part (largest first); the area is their sum.
      const parts = parcel.polys.filter((q) => polygonArea(q) > 0.5);
      const biggest = parts[0] || parcel.polys[0];
      const allBoxes = (parts.length ? parts : [biggest]).map((q) => bboxOf(q.outer));
      const lotBboxAll = { minX: Math.min(...allBoxes.map((q) => q.minX)), minY: Math.min(...allBoxes.map((q) => q.minY)), maxX: Math.max(...allBoxes.map((q) => q.maxX)), maxY: Math.max(...allBoxes.map((q) => q.maxY)) };
      const c = ringCentroid(biggest.outer);
      // A concave lot can have its centroid outside: keep the centroid as the origin anyway (it is only a reference) but report it.
      const origin = { e: round(c[0], 3), n: round(c[1], 3) };
      const lotBox = { minE: lotBboxAll.minX, minN: lotBboxAll.minY, maxE: lotBboxAll.maxX, maxN: lotBboxAll.maxY };
      const nbM = neighbourDistance(neighbourParam, Math.hypot(lotBox.maxE - lotBox.minE, lotBox.maxN - lotBox.minN));
      const around = { minE: lotBox.minE - nbM, minN: lotBox.minN - nbM, maxE: lotBox.maxE + nbM, maxN: lotBox.maxN + nbM };
      const layer = state === 'NSW' ? SERVICES.nswLot : SERVICES.qldLot;
      const fields = state === 'NSW' ? 'lotnumber,sectionnumber,planlabel,planlotarea,lotidstring,stratumlevel,hasstratum' : 'lot,plan,lotplan,lot_area,tenure,parcel_typ,locality,shire_name';
      const soft = (name, make, fallback, note) => deadline(Promise.resolve().then(make), B.optional, name).catch((e) => {
        if (!warnings.includes(name)) warnings.push(name);
        if (note && !notes.includes(note)) notes.push(note);
        console.warn(`[site] lot layer ${name} skipped: ${String(e?.message || e).slice(0, 120).replace(/https?:\/\/\S+/g, '[url]')}`);
        return fallback;
      });
      const warnings = [];
      const notes = [];
      const pending = { lga: false, zoning: false };
      const nsw = state === 'NSW';
      const q = (url, params, opts) => upstream(url, params, opts);
      const lgaName = (b) => String(b?.features?.[0]?.attributes?.[nsw ? 'lganame' : 'lga'] ?? '').trim();
      const zoneOf = (b) => {
        const a = b?.features?.[0]?.attributes;
        return a && typeof a === 'object' ? { code: String(a.SYM_CODE ?? ''), name: String(a.LAY_CLASS ?? ''), instrument: String(a.EPI_NAME ?? '') } : null;
      };
      const [lgaRaw, zoning, roadsBody, nbBody] = await Promise.all([
        soft('council', async () => lgaName(await q(`${nsw ? SERVICES.nswLga : SERVICES.qldLga}/query`, { f: 'json', ...point(lon, lat), outFields: nsw ? 'lganame' : 'lga', returnGeometry: 'false' }, { timeoutMs: ENRICH_TIMEOUT_MS, retries: 0 })), '', 'Council not found.').then((v) => { if (warnings.includes('council')) pending.lga = true; return v; }),
        nsw
          ? soft('zoning', async () => zoneOf(await q(`${SERVICES.nswZoning}/query`, { f: 'json', ...point(lon, lat), outFields: 'SYM_CODE,LAY_CLASS,EPI_NAME,LGA_NAME', returnGeometry: 'false' }, { timeoutMs: ENRICH_TIMEOUT_MS, retries: 0 })), null, 'Zoning could not be looked up.').then((v) => { if (warnings.includes('zoning')) pending.zoning = true; return v; })
          : Promise.resolve(null),
        nsw
          ? soft('roads', () => q(`${SERVICES.nswRoads}/query`, { f: 'json', ...envelope({ minE: lotBox.minE - Math.min(nbM, 40), minN: lotBox.minN - Math.min(nbM, 40), maxE: lotBox.maxE + Math.min(nbM, 40), maxN: lotBox.maxN + Math.min(nbM, 40) }, srid), outFields: 'roadnamebase,roadnametype,roadnamesuffix', returnGeometry: 'true', outSR: String(srid), resultRecordCount: '40' }, { retries: 0, timeoutMs: 6000 }), { features: [] })
          : Promise.resolve({ features: [] }),
        // The NSW cadastre layer rejects resultRecordCount ("Failed to execute query"), so no count is sent; it returns up to its own limit. Big lots
        // (rural) get simplified geometry so the response stays small; a failed GET is retried once as a form POST.
        soft('neighbours', () => {
          const bigLot = Math.max(lotBox.maxE - lotBox.minE + 2 * nbM, lotBox.maxN - lotBox.minN + 2 * nbM) > 600;
          const nbParams = { f: 'json', ...envelope(around, srid), outFields: fields, returnGeometry: 'true', outSR: String(srid), ...(bigLot ? { maxAllowableOffset: nbM > 150 ? '2' : '1', geometryPrecision: '1' } : {}), ...(state === 'QLD' ? { resultRecordCount: '300' } : {}) };
          const nbUrls = state === 'NSW' ? [`${layer}/query`, `${SERVICES.nswLotAlt}/query`] : [`${layer}/query`];
          return hedged(nbUrls, nbParams, { totalMs: B.optional - 200, attemptMs: NEIGHBOUR_TIMEOUT_MS, staggerMs: 1500 }).catch(() => q(`${layer}/query`, nbParams, { post: true, retries: 0, timeoutMs: NEIGHBOUR_TIMEOUT_MS }));
        }, { features: [] }, 'Neighbouring lots could not be loaded.'),
      ]);
      const lga = lgaRaw;
      const seen = new Set([parcel.id]);
      const neighbours = [];
      try {
        for (const f of featuresOf(nbBody)) {
          try {
            const p = parcelOf(state, f);
            if (!p || seen.has(p.id)) continue;
            seen.add(p.id);
            const polys = p.polys.filter((q2) => polygonArea(q2) > 1);
            if (!polys.length) continue;
            const big = polys.reduce((x, y) => (polygonArea(y) > polygonArea(x) ? y : x));
            neighbours.push({ lotNumber: p.lotNumber, planLabel: p.planLabel, lotLabel: formatLotLabel(p), areaM2: round(polygonArea(big), 1), isRoad: p.isRoad, polygons: polysRel([big], origin) });
          } catch { /* one odd neighbour never costs the rest */ }
        }
      } catch {
        if (!warnings.includes('neighbours')) warnings.push('neighbours');
      }
      const roads = [];
      try {
        for (const f of featuresOf(roadsBody)) {
          try {
            const name = [f?.attributes?.roadnamebase, f?.attributes?.roadnametype, f?.attributes?.roadnamesuffix].filter(Boolean).join(' ');
            for (const path of Array.isArray(f?.geometry?.paths) ? f.geometry.paths : []) {
              const pts = cleanRing(path);
              if (pts.length >= 2) roads.push({ name, points: pts.map(([e, n]) => [round(e - origin.e, 2), round(n - origin.n, 2)]) });
            }
          } catch { /* skip this road */ }
        }
      } catch {
        if (!warnings.includes('roads')) warnings.push('roads');
      }
      const usedParts = parts.length ? parts : [biggest];
      const area = round(usedParts.reduce((t, q2) => t + polygonArea(q2), 0), 1);
      return {
        state,
        srid,
        zone,
        origin,
        query: { lon, lat },
        lot: {
          lotNumber: parcel.lotNumber,
          section: parcel.section,
          planLabel: parcel.planLabel,
          lotLabel: formatLotLabel(parcel),
          lotPlan: parcel.lotPlan,
          areaM2: area,
          registeredAreaM2: parcel.registered,
          polygons: polysRel(usedParts, origin),
          bboxMga: { minE: round(lotBox.minE, 3), minN: round(lotBox.minN, 3), maxE: round(lotBox.maxE, 3), maxN: round(lotBox.maxN, 3) },
        },
        neighbours,
        roads: roads.slice(0, 40),
        lga: state === 'QLD' && !lga ? parcel.shire || '' : lga,
        zoning,
        zoneNote: state === 'QLD'
          ? 'Queensland planning schemes are made by each council, so the zone is not looked up here. Check the zoning with the local council.'
          : zoning ? null : 'No land zone was found for this lot.',
        notes,
        warnings,
        ...(pending.zoning || pending.lga ? { zoningPending: pending.zoning, councilPending: pending.lga } : {}),
        attribution: state === 'QLD' ? QLD_CADASTRE_ATTR : NSW_CADASTRE_ATTR,
        retrieved: iso(),
      };
    }, { ttlFor: (v, ttl) => (isPartialLot(v) ? 0 : ttl) }); // a partial result (neighbours failed) is never stored, so the next lookup retries
  }

  // Aerial -------------------------------------------------------------------------------------------------------------------------
  function pixelSize(box, res, maxW, maxH) {
    let w = (box.maxE - box.minE) / res;
    let h = (box.maxN - box.minN) / res;
    const k = Math.max(1, w / maxW, h / maxH);
    w = Math.max(16, Math.ceil(w / k));
    h = Math.max(16, Math.ceil(h / k));
    return { w, h };
  }

  async function nswCaptureDate(lon, lat) {
    try {
      const b = await upstream(`${SERVICES.nswImageryDates}/query`, { f: 'json', ...point(lon, lat), outFields: 'BlockStartDate,Resolution_cm', returnGeometry: 'false', orderByFields: 'BlockStartDate DESC' }, { retries: 0, timeoutMs: 8000 });
      const ms = b.features?.[0]?.attributes?.BlockStartDate;
      return ms ? ddmmyyyy(ms) : null;
    } catch {
      return null;
    }
  }

  // QLD: use the picture only where every sampled catalogue item is SISP aerial at least three years old (openly licensed). Planet satellite
  // fill and recent imagery are not open. Returns { ok, captureDate, reason }.
  // One catalogue query for the whole lot (12/2026: identify takes 8 s or more per point and fails from the Worker). Items whose
  // footprint holds the whole lot box are returned; Planet satellite fill sits under every lot and is ignored, the newest SISP item
  // on top is the picture shown. Returns null when the query itself fails, so the caller can fall back to identify.
  async function openAerialQuery(box, zone) {
    const sw = mgaToWeb(box.minE, box.minN, zone);
    const ne = mgaToWeb(box.maxE, box.maxN, zone);
    const env = { xmin: Math.min(sw.x, ne.x), ymin: Math.min(sw.y, ne.y), xmax: Math.max(sw.x, ne.x), ymax: Math.max(sw.y, ne.y), spatialReference: { wkid: 102100 } };
    let body;
    try {
      body = await upstream(`${SERVICES.qldImagery}/query`, { f: 'json', geometry: JSON.stringify(env), geometryType: 'esriGeometryEnvelope', inSR: '102100', spatialRel: 'esriSpatialRelWithin', outFields: 'objectid,name,capturestart,captureend', returnGeometry: 'false' }, { retries: 1, timeoutMs: 20000 });
    } catch {
      return null;
    }
    if (!Array.isArray(body?.features)) return null;
    const isFill = (t) => /planet|satellite|sentinel|landsat|qsat/i.test(`${t.name || ''}`);
    const aerials = body.features.map((f) => f.attributes || {}).filter((t) => !isFill(t));
    if (!aerials.length) return { ok: false, reason: 'No Queensland aerial imagery covers this whole lot (only satellite fill, which is not openly licensed).' };
    const when = (t) => t.captureend || t.capturestart || 0;
    const top = aerials.reduce((m, t) => (when(t) > when(m) ? t : m));
    if (!when(top) || when(top) > now() - 3 * 365.25 * 86400000) return { ok: false, reason: 'Only Queensland aerial imagery that is three years old or older is openly licensed, and none is available for this lot.' };
    const lo = top.capturestart || top.captureend;
    const hi = top.captureend || top.capturestart;
    return { ok: true, captureDate: ddmmyyyy(lo) === ddmmyyyy(hi) ? ddmmyyyy(lo) : `${ddmmyyyy(lo)} to ${ddmmyyyy(hi)}` };
  }

  async function openAerialItems(box, zone) {
    // The identify call often takes 8 to 12 s (12/2026). Ask for all five sample points at once, allow 20 s each with one retry, and
    // accept the lot when the centre and at least two corners answer. Any answer that shows non-open imagery still blocks the picture.
    const fx = [[0.5, 0.5], [0.1, 0.1], [0.9, 0.1], [0.1, 0.9], [0.9, 0.9]];
    const one = async ([a, b]) => {
      const e = box.minE + a * (box.maxE - box.minE);
      const n = box.minN + b * (box.maxN - box.minN);
      const w = mgaToWeb(e, n, zone);
      const body = await upstream(`${SERVICES.qldImagery}/identify`, { f: 'json', geometry: JSON.stringify({ x: w.x, y: w.y, spatialReference: { wkid: 102100 } }), geometryType: 'esriGeometryPoint', returnCatalogItems: 'true', returnGeometry: 'false', returnPixelValues: 'false' }, { retries: 1, timeoutMs: 20000 });
      const feats = body.catalogItems?.features || [];
      const top = feats.find((f) => f.attributes?.objectid === body.objectId) || feats[0];
      return top ? top.attributes || {} : null;
    };
    const settled = await Promise.allSettled(fx.map(one));
    if (settled[0].status !== 'fulfilled' || settled.filter((r) => r.status === 'fulfilled').length < 3) {
      return { ok: false, reason: 'The Queensland imagery service could not confirm what imagery covers this lot.' };
    }
    if (settled.some((r) => r.status === 'fulfilled' && r.value === null)) return { ok: false, reason: 'No Queensland aerial imagery was found at this lot.' };
    const items = settled.filter((r) => r.status === 'fulfilled').map((r) => r.value);
    const threeYears = now() - 3 * 365.25 * 86400000;
    const bad = items.find((t) => /planet|satellite|sentinel|landsat/i.test(`${t.name || ''} ${t.metalink || ''}`) || !(t.captureend || t.capturestart) || (t.captureend || t.capturestart) > threeYears);
    if (bad) return { ok: false, reason: 'Only Queensland aerial imagery that is three years old or older is openly licensed, and none is available for this lot.' };
    const starts = items.map((t) => t.capturestart || t.captureend);
    const ends = items.map((t) => t.captureend || t.capturestart);
    const lo = Math.min(...starts);
    const hi = Math.max(...ends);
    return { ok: true, captureDate: lo === hi || ddmmyyyy(lo) === ddmmyyyy(hi) ? ddmmyyyy(lo) : `${ddmmyyyy(lo)} to ${ddmmyyyy(hi)}` };
  }

  async function aerial(request, url, ctx = null) {
    await rateLimit(request, 'aerial');
    const state = stateParam(url, { required: true });
    const { srid, zone } = srsFor(url);
    const box = parseBbox(url.searchParams.get('bbox'), spanFor(url));
    const res = Math.min(2, Math.max(0.05, Number(url.searchParams.get('res')) || 0.1));
    // Optional cap on the longest side in pixels (the wide outer tile asks for 2048). Absent: the old limits (4096 NSW, 2048 QLD).
    const mp = Number(url.searchParams.get('maxpx'));
    const maxPx = Number.isFinite(mp) && mp > 0 ? Math.min(4096, Math.max(256, Math.round(mp))) : null;
    // NSW sharp inner picture: the export cannot go finer than about 0.2 m, the cached tiles reach about 0.13 m (level 20). Send the browser to
    // the tile mosaic (its existing fallback) while the tile cache is up. SITE_UPSTREAM is the code that makes the browser fall back.
    // Only when the box fits at the finest tile level (64 tiles); a big lot keeps the export, which is sharper there than a coarser tile level.
    const tplan = state === 'NSW' && url.searchParams.has('res') && res < 0.2 && !url.searchParams.has('export') ? planMosaic(box, zone, { res }) : null;
    const probeTiles = tplan && tplan.z >= MAX_ZOOM ? [tplan.tiles[0], tplan.tiles[Math.floor(tplan.tiles.length / 2)], tplan.tiles[tplan.tiles.length - 1]] : [];
    // Every probed tile (first, middle, last) must exist at level 20; a town without level 20 tiles keeps the export.
    if (probeTiles.length && (await tiles.healthy().catch(() => false)) && (await Promise.all(probeTiles.map((t) => tiles.hasTile(tplan.z, t.x, t.y).catch(() => false)))).every(Boolean)) {
      throw new HttpError('SITE_UPSTREAM', 'Use the tile aerial for the sharp picture.', { reason: 'USE_TILES' });
    }
    const key = `aerial:${state}:${srid}:${[box.minE, box.minN, box.maxE, box.maxN].map((v) => round(v, 1)).join(',')}:${res}${maxPx ? `:${maxPx}` : ''}`;
    let hit = await bytesCache.get(key);
    if (!hit) {
      // Build and cache even if the browser stops waiting (its wide picture gives up at 15 s; QLD sometimes takes 20 s): the Worker keeps
      // the build alive with waitUntil, so the next visit to the lot gets the picture from the cache at once.
      const job = buildAerial(state, srid, zone, box, res, maxPx).then(async (h) => { await bytesCache.put(key, h, TTL.aerial); return h; });
      if (ctx?.waitUntil) ctx.waitUntil(job.catch(() => {}));
      hit = await job;
    }
    return new Response(hit.body, { status: 200, headers: { ...hit.headers, 'cache-control': 'public, max-age=86400', 'x-content-type-options': 'nosniff' } });
  }

  async function buildAerial(state, srid, zone, box, res, maxPx = null) {
    const centre = mgaToLonLat((box.minE + box.maxE) / 2, (box.minN + box.maxN) / 2, zone);
    const nsw = state === 'NSW';
    const maxW = maxPx ? Math.min(4096, maxPx) : 4096;
    const maxH = maxPx ? Math.min(nsw ? 4096 : 2048, maxPx) : (nsw ? 4096 : 2048);
    const { w, h } = pixelSize(box, res, maxW, maxH);
    let capture = null;
    let source;
    let attribution;
    let licence;
    if (nsw) {
      source = 'NSW Imagery (NSW Spatial Services)';
      attribution = 'Imagery: NSW Spatial Services, (c) Department of Customer Service 2020. Includes third party imagery (AAM, Jacobs Group Ausimage, Landsat).';
      licence = 'CC BY 3.0 AU as listed by NSW LPI; service metadata states no licence and notes third party imagery. Verify terms before commercial use.';
      capture = await nswCaptureDate(centre.lon, centre.lat);
    } else {
      const open = (await openAerialQuery(box, zone)) || (await openAerialItems(box, zone));
      if (!open.ok) throw new HttpError('NOT_FOUND', open.reason, { reason: 'IMAGERY_NOT_OPEN' });
      capture = open.captureDate;
      source = 'Queensland latest state program imagery (aerial, three years or older)';
      attribution = 'Imagery: State of Queensland (Department of Natural Resources and Mines, Manufacturing and Regional and Rural Development), State Remotely Sensed Image Library, CC BY-SA. The State gives no warranty for this data and accepts no liability.';
      licence = 'CC BY-SA (as stated by the service) for SISP aerial three years or older. Planet satellite fill is not used.';
    }
    const exportUrl = nsw ? `${SERVICES.nswImagery}/export` : `${SERVICES.qldImagery}/exportImage`;
    const fmt = { format: 'jpg', f: 'image' };
    const baseMeta = { source, attribution, licence, captureDate: capture, retrieved: iso() };
    // First choice: draw directly in MGA so the picture is already north up in the grid.
    let direct = null;
    // NSW Imagery (from 11/2026) answers 500 for any export finer than about 0.15 m per pixel, so after the asked size and half size
    // also try 0.2 m and 0.3 m per pixel. The browser georeferences from widthPx/heightPx, so a coarser picture still lines up.
    const span = Math.max(box.maxE - box.minE, box.maxN - box.minN);
    const longest = Math.max(w, h);
    const factors = [1, 0.5];
    for (const r of [0.2, 0.3]) {
      const f = Math.min(1, span / r / longest);
      if (f < factors[factors.length - 1] - 0.01) factors.push(f);
    }
    for (const f of factors) {
      const dw = Math.max(64, Math.round(w * f));
      const dh = Math.max(64, Math.round(h * f));
      try {
        direct = await upstream(exportUrl, { bbox: `${box.minE},${box.minN},${box.maxE},${box.maxN}`, bboxSR: String(srid), imageSR: String(srid), size: `${dw},${dh}`, ...fmt }, { as: 'bytes', timeoutMs: 40000, retries: 0 });
        if (/^image\//i.test(direct.type) && direct.bytes.length >= 200) {
          direct.w = dw;
          direct.h = dh;
          break;
        }
      } catch {
        /* logged by upstream; try the smaller size, then web mercator */
      }
      direct = null;
    }
    if (direct) {
      const meta = { ...baseMeta, georef: 'mga', srid, zone, bbox: box, widthPx: direct.w, heightPx: direct.h, mmPerPx: round(((box.maxE - box.minE) / direct.w) * 1000, 3) };
      return { body: direct.bytes.buffer.slice(direct.bytes.byteOffset, direct.bytes.byteOffset + direct.bytes.byteLength), headers: { 'content-type': direct.type.split(';')[0], 'x-site-meta': encodeURIComponent(JSON.stringify(meta)) } };
    }
    // Fallback: web mercator over a box that covers the MGA box; the browser re-samples it north up (src/site/warp.js).
    const wb = mgaBoxToWebBox(box, zone);
    const k = 1 / Math.cos((centre.lat * Math.PI) / 180); // web units per ground metre
    let ww = 0;
    let wh = 0;
    let web = null;
    let lastErr = null;
    // Same resolution floor as above: asked resolution first, then at least 0.2 m and 0.3 m per ground pixel.
    for (const r of [res, Math.max(res, 0.2), Math.max(res, 0.3)].filter((v, i, a) => a.indexOf(v) === i)) {
      ww = Math.min(maxW, Math.ceil(((wb.maxX - wb.minX) / k) / r));
      wh = Math.min(maxH, Math.ceil(((wb.maxY - wb.minY) / k) / r));
      try {
        web = await upstream(exportUrl, { bbox: `${wb.minX},${wb.minY},${wb.maxX},${wb.maxY}`, bboxSR: '3857', imageSR: '3857', size: `${ww},${wh}`, ...fmt }, { as: 'bytes', timeoutMs: 40000, retries: 0 });
        if (/^image\//i.test(web.type) && web.bytes.length >= 200) break;
      } catch (e) {
        lastErr = e;
      }
      web = null;
    }
    if (!web) {
      if (lastErr) throw lastErr;
      throw new HttpError('SITE_UPSTREAM', 'The imagery service did not return a picture.');
    }
    const meta = { ...baseMeta, georef: 'web-mercator', srid, zone, bbox: box, webBbox: { minX: wb.minX, minY: wb.minY, maxX: wb.maxX, maxY: wb.maxY }, widthPx: ww, heightPx: wh, outWidthPx: w, outHeightPx: h, mmPerPx: round(((box.maxE - box.minE) / w) * 1000, 3) };
    return { body: web.bytes.buffer.slice(web.bytes.byteOffset, web.bytes.byteOffset + web.bytes.byteLength), headers: { 'content-type': web.type.split(';')[0], 'x-site-meta': encodeURIComponent(JSON.stringify(meta)) } };
  }

  const tiles = createAerialTiles({
    baseUrl: SERVICES.nswImagery, upstream, doFetch, bytesCache, now, iso, rateLimit,
    captureDate: (box, zone) => { const c = mgaToLonLat((box.minE + box.maxE) / 2, (box.minN + box.maxN) / 2, zone); return nswCaptureDate(c.lon, c.lat); },
    parseBbox, srsFor: (u) => srsFor(u), stateParam: (u, o) => stateParam(u, o),
    meta: (capture) => ({
      source: 'NSW Imagery (NSW Spatial Services), cached tiles',
      attribution: 'Imagery: NSW Spatial Services, (c) Department of Customer Service 2020. Includes third party imagery (AAM, Jacobs Group Ausimage, Landsat).',
      licence: 'CC BY 3.0 AU as listed by NSW LPI; service metadata states no licence and notes third party imagery. Verify terms before commercial use.',
      captureDate: capture, retrieved: iso(),
    }),
  });

  // Contours -----------------------------------------------------------------------------------------------------------------------
  // Bilinear sample of a raster (row 0 at the top) at fractional pixel position; NoData neighbours are skipped.
  function sampleRaster(r, fx, fy, nodata) {
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    const tx = fx - x0;
    const ty = fy - y0;
    const at = (x, y) => {
      const cx = Math.min(r.width - 1, Math.max(0, x));
      const cy = Math.min(r.height - 1, Math.max(0, y));
      const v = r.data[cy * r.width + cx];
      return Number.isFinite(v) && v > NODATA + 1 && v > -500 && (nodata == null || v !== nodata) ? v : null;
    };
    const v = [at(x0, y0), at(x0 + 1, y0), at(x0, y0 + 1), at(x0 + 1, y0 + 1)];
    const wgt = [(1 - tx) * (1 - ty), tx * (1 - ty), (1 - tx) * ty, tx * ty];
    let s = 0;
    let ws = 0;
    v.forEach((z, i) => {
      if (z != null) {
        s += z * wgt[i];
        ws += wgt[i];
      }
    });
    return ws > 0.0001 ? s / ws : null;
  }

  async function qldLidar(box, srid) {
    try {
      const b = await upstream(`${SERVICES.qldLidar}/query`, { f: 'json', ...envelope(box, srid), outFields: 'project_name,start_date,end_date,geotif_dem,horiz_acc,vert_acc', returnGeometry: 'false', resultRecordCount: '50' }, { retries: 0, timeoutMs: 10000 });
      const tiles = (b.features || []).map((f) => f.attributes).filter((a) => String(a.geotif_dem || '').trim());
      return { known: true, tiles };
    } catch {
      return { known: false, tiles: [] };
    }
  }

  async function contours(request, url) {
    await rateLimit(request, 'contours');
    const state = stateParam(url, { required: true });
    const { srid, zone } = srsFor(url);
    const lotBox = parseBbox(url.searchParams.get('bbox'));
    const buffer = Math.min(100, Math.max(0, Number(url.searchParams.get('buffer') ?? 10)));
    const minor = Math.min(5, Math.max(0.1, Number(url.searchParams.get('minor')) || 0.5));
    let major = Number(url.searchParams.get('major')) || 2.5;
    major = Math.max(minor, Math.round(major / minor) * minor);
    const [oe, on] = (url.searchParams.get('origin') || '').split(',').map(Number);
    const origin = Number.isFinite(oe) && Number.isFinite(on) ? { e: oe, n: on } : { e: round((lotBox.minE + lotBox.maxE) / 2, 3), n: round((lotBox.minN + lotBox.maxN) / 2, 3) };
    const key = `contours:v3:${state}:${srid}:${[lotBox.minE, lotBox.minN, lotBox.maxE, lotBox.maxN].map((v) => round(v, 1)).join(',')}:${buffer}:${minor}:${major}:${origin.e},${origin.n}:${url.searchParams.get('cell') || ''}`;
    const hit = await bytesCache.get(key);
    if (hit) return new Response(hit.body, { status: 200, headers: { ...hit.headers, 'cache-control': 'public, max-age=86400' } });
    const result = await buildContours({ state, srid, zone, lotBox, buffer, minor, major, origin, cellParam: Number(url.searchParams.get('cell')) || 0 });
    const body = JSON.stringify(result);
    const out = { body: new TextEncoder().encode(body).buffer, headers: { 'content-type': 'application/json; charset=utf-8' } };
    await bytesCache.put(key, out, TTL.contours);
    return new Response(out.body, { status: 200, headers: { ...out.headers, 'cache-control': 'public, max-age=86400' } });
  }

  async function buildContours({ state, srid, zone, lotBox, buffer, minor, major, origin, cellParam }) {
    const box = { minE: lotBox.minE - buffer, minN: lotBox.minN - buffer, maxE: lotBox.maxE + buffer, maxN: lotBox.maxN + buffer };
    const nsw = state === 'NSW';
    let cell = cellParam || (nsw ? 2 : 1);
    const cols0 = (b) => Math.floor((b.maxE - b.minE) / cell) + 1;
    const rows0 = (b) => Math.floor((b.maxN - b.minN) / cell) + 1;
    while (cols0(box) * rows0(box) > 160000) cell *= 1.25;
    cell = round(cell, 2);
    const cols = cols0(box);
    const rows = rows0(box);
    // Raster request in web mercator, a cell beyond the box on every side so edge nodes interpolate properly.
    const pad = cell * 3;
    const wb = mgaBoxToWebBox({ minE: box.minE - pad, minN: box.minN - pad, maxE: box.maxE + pad, maxN: box.maxN + pad }, zone);
    const mid = mgaToLonLat((box.minE + box.maxE) / 2, (box.minN + box.maxN) / 2, zone);
    const k = 1 / Math.cos((mid.lat * Math.PI) / 180);
    let px = nsw ? 5 : Math.max(0.3, cell * k); // web units per pixel: the native 5 unit cell for NSW, about the output cell for QLD
    const maxW = nsw ? 4096 : 4096;
    const maxH = nsw ? 4096 : 2048;
    let x0 = wb.minX;
    let y1 = wb.maxY;
    if (nsw) {
      x0 = Math.floor(wb.minX / px) * px; // align to the service's 5 unit grid so nearest neighbour returns native cells
      y1 = Math.ceil(wb.maxY / px) * px;
    }
    let w = Math.ceil((wb.maxX - x0) / px);
    let h = Math.ceil((y1 - wb.minY) / px);
    while (w > maxW || h > maxH) {
      px *= 1.25;
      w = Math.ceil((wb.maxX - x0) / px);
      h = Math.ceil((y1 - wb.minY) / px);
    }
    const bboxWeb = [x0, y1 - h * px, x0 + w * px, y1];
    const service = nsw ? SERVICES.nswDem : SERVICES.qldDem;
    const demParams = {
      bbox: bboxWeb.join(','), bboxSR: '102100', imageSR: '102100', size: `${w},${h}`, format: 'tiff', pixelType: 'F32', noData: String(NODATA),
      interpolation: nsw ? 'RSP_NearestNeighbor' : 'RSP_BilinearInterpolation', compression: 'None', f: 'image',
    };
    // maps.six (the NSW 5 m DEM) leaves some requests hanging while a repeat answers at once (03/12/2026: the app's 30 s contours request timed out on
    // NSW lots): hedged, inside the browser's 30 s wait. QLD keeps the single long request.
    const raster = nsw
      ? await hedged([`${service}/exportImage`], demParams, { as: 'bytes', totalMs: 26000, attemptMs: 12000, staggerMs: 6000 })
      : await upstream(`${service}/exportImage`, demParams, { as: 'bytes', timeoutMs: 90000, retries: 1 });
    let tif;
    try {
      tif = await readTiff(raster.bytes);
    } catch (e) {
      throw new HttpError('SITE_UPSTREAM', 'The elevation service did not return a readable raster.', { detail: String(e?.message).slice(0, 120), head: String(new TextDecoder().decode(raster.bytes.subarray(0, 100))).replace(/[^\x20-\x7e]/g, '') });
    }
    // NSW: the service repeats source rows and columns every few pixels (web mercator pixel narrower than the 5 m ground cell); repair them per pixel (runs of equal neighbours become one sample at the run centre).
    const dd = nsw ? dedupeRaster(tif, tif.nodata) : null;
    const sampleTif = dd && dd.changed ? dd : tif;
    // Resample onto the MGA grid. Column 0 is the west edge, row 0 the north edge.
    const values = new Array(cols * rows);
    let valid = 0;
    for (let j = 0; j < rows; j++) {
      for (let i = 0; i < cols; i++) {
        const e = box.minE + i * cell;
        const n = box.maxN - j * cell;
        const wxy = mgaToWeb(e, n, zone);
        const fx = (wxy.x - bboxWeb[0]) / px - 0.5;
        const fy = (bboxWeb[3] - wxy.y) / px - 0.5;
        const z = sampleRaster(sampleTif, fx, fy, tif.nodata);
        values[j * cols + i] = z;
        if (z != null) valid++;
      }
    }
    if (!valid) throw new HttpError('NOT_FOUND', 'No ground levels are available for this lot.');
    const grid = { cols, rows, cell, x0: round(box.minE - origin.e, 3), y0: round(box.maxN - origin.n, 3), values };
    fillGaps(grid);
    grid.values = smoothTerraces(grid).map((v) => round(v, 2)); // a stepped source (whole metre levels) becomes a smooth slope, not terraces
    const { min, max } = gridRange(grid);
    const lines = contourLines(grid, { minor, major });
    let provenance;
    if (nsw) {
      provenance = {
        source: 'NSW 5 m DEM (NSW_5M_Elevation, derived from stereo imagery)', service, resolutionM: 5, datum: 'AHD (orthometric, per the service heightModelInfo)',
        accuracy: 'not stated by the service', copyright: 'DFSI 2019', licence: 'not stated by the service', retrieved: iso(),
        note: 'NSW 5 m DEM, indicative only; detailed survey required',
      };
    } else {
      const lidar = await qldLidar(box, srid);
      const res = lidar.tiles.map((t) => t.geotif_dem).filter(Boolean);
      const projects = [...new Set(lidar.tiles.map((t) => t.project_name).filter(Boolean))];
      const acc = [...new Set(lidar.tiles.map((t) => t.vert_acc).filter(Boolean))];
      const covered = lidar.tiles.length > 0;
      provenance = {
        source: covered ? 'Queensland LiDAR DEM (QldDem mosaic)' : 'Queensland DEM (QldDem mosaic, no LiDAR coverage found: 30 m SRTM fill likely)', service,
        resolutionM: covered ? (/0\.5/.test(res.join(' ')) ? 0.5 : 1) : lidar.known ? 30 : null,
        datum: 'not stated by the service (AHD not confirmed)', accuracy: acc.length ? acc.join('; ') : 'not stated', lidarProjects: projects,
        copyright: 'State of Queensland and Commonwealth of Australia', licence: 'not stated by the service (CC BY-SA per the JCE owner instruction of 15/10/2026)', retrieved: iso(),
        note: covered ? 'Queensland LiDAR DEM, State of Queensland, CC BY-SA, indicative only; detailed survey required' : 'Queensland DEM without LiDAR coverage, State of Queensland, CC BY-SA, very coarse, indicative only; detailed survey required',
      };
    }
    return { srid, origin, minor, major, minRL: min, maxRL: max, grid, contours: lines, provenance };
  }

  // Health -------------------------------------------------------------------------------------------------------------------------
  const PROBES = [
    ['nsw-cadastre', SERVICES.nswLot, true], ['nsw-addresses', SERVICES.nswAddresses, true], ['nsw-property', SERVICES.nswProperty, false], ['nsw-lga', SERVICES.nswLga, false], ['nsw-zoning', SERVICES.nswZoning, false],
    ['nsw-roads', SERVICES.nswRoads, false], ['nsw-imagery', SERVICES.nswImagery, false], ['nsw-dem', SERVICES.nswDem, false],
    ['qld-parcels', SERVICES.qldLot, true], ['qld-addresses', SERVICES.qldAddresses, true], ['qld-lga', SERVICES.qldLga, false],
    ['qld-imagery', SERVICES.qldImagery, false], ['qld-dem', SERVICES.qldDem, false], ['qld-lidar-extents', SERVICES.qldLidar, false],
  ];
  // Constraint overlays ---------------------------------------------------------------------------------------------------------------
  // One envelope query per configured layer (server/lib/site-overlay-sources.js), in parallel, each with its own short timeout. A layer that
  // fails becomes status 'error' plus a warning; the response is still 200. Polygons come back in metres relative to `origin`, clipped to the box.
  async function overlays(request, url) {
    await rateLimit(request, 'overlays');
    const state = stateParam(url, { required: true });
    const { srid } = srsFor(url);
    const box = parseBbox(url.searchParams.get('bbox'));
    const [oe, on] = (url.searchParams.get('origin') || '').split(',').map(Number);
    const origin = Number.isFinite(oe) && Number.isFinite(on) ? { e: oe, n: on } : { e: round((box.minE + box.maxE) / 2, 3), n: round((box.minN + box.maxN) / 2, 3) };
    const key = `overlays1:${state}:${srid}:${[box.minE, box.minN, box.maxE, box.maxN].map((v) => round(v, 1)).join(',')}:${origin.e},${origin.n}`;
    const hit = await bytesCache.get(key);
    if (hit) return new Response(hit.body, { status: 200, headers: { ...hit.headers, 'cache-control': 'public, max-age=3600' } });
    const result = await buildOverlays({ state, srid, box, origin });
    const body = JSON.stringify(result.body);
    const headers = { 'content-type': 'application/json; charset=utf-8' };
    if (result.complete) {
      await bytesCache.put(key, { body: new TextEncoder().encode(body).buffer, headers }, TTL.overlays);
      return new Response(body, { status: 200, headers: { ...headers, 'cache-control': 'public, max-age=3600' } });
    }
    return new Response(body, { status: 200, headers: { ...headers, 'cache-control': 'no-store' } }); // a partial answer is never cached
  }

  async function buildOverlays({ state, srid, box, origin }) {
    const relBox = { minX: box.minE - origin.e, minY: box.minN - origin.n, maxX: box.maxE - origin.e, maxY: box.maxN - origin.n };
    const warnings = [];
    let complete = true;
    const layers = await Promise.all(overlaySourcesFor(state).map(async (src) => {
      const base = { id: src.id, label: src.label, source: src.source, attribution: src.attribution || '', date: null, status: 'ok', note: '', features: [] };
      if (!src.urls.length) return { ...base, status: 'unavailable', note: src.note || 'No open service is wired for this layer.' };
      let body = null;
      let lastErr = null;
      for (const layerUrl of src.urls) {
        try {
          body = await upstream(`${layerUrl}/query`, { f: 'json', ...envelope(box, srid), outFields: src.outFields, returnGeometry: 'true', outSR: String(srid), maxAllowableOffset: '0.5' }, { timeoutMs: 6000, retries: 0 });
          if (body && Array.isArray(body.features)) break;
          body = null;
          lastErr = new Error('unexpected response');
        } catch (e) {
          lastErr = e;
        }
      }
      if (!body) {
        complete = false;
        warnings.push(`${src.label}: the map service did not answer (${String(lastErr?.extra?.detail || lastErr?.message || 'failed').slice(0, 80)}).`);
        return { ...base, status: 'error', note: 'The government map service did not answer. Try again later.' };
      }
      let newest = null;
      const features = [];
      for (const f of body.features) {
        const polys = clipPolygonsToBox(polysRel(ringsToPolygons(f.geometry?.rings || []), origin), relBox);
        if (!polys.length) continue;
        const c = src.classify(f.attributes || {});
        if (c.dateMs && (!newest || c.dateMs > newest)) newest = c.dateMs;
        features.push({ label: c.label, detail: c.detail, polygons: polys });
      }
      if (body.exceededTransferLimit) { complete = false; warnings.push(`${src.label}: more features than the service returns at once, some are missing.`); }
      return { ...base, date: newest ? ddmmyyyy(newest) : null, features };
    }));
    return { complete, body: { state, srid, origin, retrieved: iso(), layers, warnings } };
  }

  let healthMemo = null;

  async function health(request) {
    await rateLimit(request, 'health');
    if (healthMemo && healthMemo.until > now()) return json(healthMemo.body, 200, { 'cache-control': 'no-store' });
    const checks = await Promise.all(PROBES.map(async ([id, url, required]) => {
      const t0 = Date.now();
      try {
        const body = await upstream(url, { f: 'json' }, { timeoutMs: 8000, retries: 0 });
        const ok = !!(body && (body.name || body.currentVersion || body.fields || body.layers || body.serviceDescription !== undefined || body.type));
        return { id, url, required, ok, ms: now() - t0, error: ok ? null : 'unexpected response' };
      } catch (e) {
        return { id, url, required, ok: false, ms: now() - t0, error: e?.extra?.detail || e?.message || 'failed' };
      }
    }));
    // H1: the service description answering says nothing about whether a zoning QUERY works (the live service described itself fine while queries timed out),
    // so run one real zoning query at a fixed point in Sydney and report it as its own, required check.
    const zt0 = Date.now();
    try {
      const zb = await upstream(`${SERVICES.nswZoning}/query`, { f: 'json', ...point(151.2093, -33.8688), outFields: 'SYM_CODE', returnGeometry: 'false' }, { timeoutMs: ENRICH_TIMEOUT_MS, retries: 0 });
      const ok = Array.isArray(zb?.features) && zb.features.length > 0;
      checks.push({ id: 'nsw-zoning-query', url: `${SERVICES.nswZoning}/query`, required: true, ok, ms: now() - zt0, error: ok ? null : 'the query returned no zone' });
    } catch (e) {
      checks.push({ id: 'nsw-zoning-query', url: `${SERVICES.nswZoning}/query`, required: true, ok: false, ms: now() - zt0, error: e?.extra?.detail || e?.message || 'failed' });
    }
    const body = { ok: checks.filter((c) => c.required).every((c) => c.ok), allOk: checks.every((c) => c.ok), checkedAt: iso(), upstreams: checks };
    healthMemo = { until: now() + TTL.health * 1000, body };
    return json(body, 200, { 'cache-control': 'no-store' });
  }

  // Router -------------------------------------------------------------------------------------------------------------------------
  async function handle(subpath, request, url, ctx = null) {
    if (request.method !== 'GET') throw new HttpError('BAD_REQUEST', 'Use GET for this endpoint.', {}, 405);
    if (subpath === '/search') return search(request, url);
    if (subpath === '/lot') return lot(request, url);
    if (subpath === '/aerial') return aerial(request, url, ctx);
    if (subpath === '/aerial-tiles') return tiles.plan(request, url); // NSW fallback when the dynamic export is down or slow
    if (subpath === '/tile') return tiles.tile(request, url);
    if (subpath === '/contours') return contours(request, url);
    if (subpath === '/overlays') return overlays(request, url);
    if (subpath === '/health') return health(request);
    throw new HttpError('NOT_FOUND', 'No such endpoint.');
  }

  return { handle, search, lot, aerial, contours, overlays, health, buildContours, sampleRaster };
}

export { zoneForSrid, lonLatToMga, lonLatToWeb };
