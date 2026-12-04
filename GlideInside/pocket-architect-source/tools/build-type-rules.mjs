// Builds website-live/plan-studio/data/setbacks/type-rules.json (granny flat and shed limits, NSW and QLD) from the reviewed research
// (rules-consolidated.json), and adds the building type setback rules (Housing SEPP 2021 Sch 1 secondary dwelling, Codes SEPP cl 2.18 sheds)
// to the NSW and NSW_INLAND fallback sets. Rejected research entries are never used. Idempotent: run again to rebuild.
//
//   node tools/build-type-rules.mjs [/home/claude/research]
//
// Status carried through: verified (re-read in the instrument), secondary (council fact sheet or older version), unverified (agent value).
// secondary and unverified rules raise the "From council guidance, not the planning scheme. Check with council." popup in the app.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(process.argv[2] || '/home/claude/research');
const dataDir = path.resolve(here, '../../website-live/plan-studio/data/setbacks');
const consolidated = JSON.parse(fs.readFileSync(path.join(root, 'rules-consolidated.json'), 'utf8'));

const SLUGS = {
  'NSW|Tamworth Regional': 'tamworth-regional-council', 'NSW|Clarence Valley': 'clarence-valley-council', 'NSW|Gunnedah': 'gunnedah-shire-council',
  'QLD|Townsville': 'townsville', 'QLD|Logan': 'logan', 'QLD|Gympie': 'gympie', 'QLD|Fraser Coast': 'fraser-coast', 'QLD|Bundaberg': 'bundaberg', 'QLD|Mackay': 'mackay',
  'QLD|Lockyer Valley': 'lockyer-valley', 'QLD|Moreton Bay': 'moreton-bay', 'QLD|Cairns': 'cairns', 'QLD|Ipswich': 'ipswich', 'QLD|Sunshine Coast': 'sunshine-coast',
  'QLD|Brisbane': 'brisbane',
};
const FIELDS = { gfaMax: 'floorAreaMaxM2', floorAreaMax: 'floorAreaMaxM2', roofedAreaMax: 'floorAreaMaxM2', totalFloorAreaMax: 'floorAreaMaxM2', maxDistanceFromPrincipal: 'maxDistanceFromHouseM',
  lotAreaMin: 'lotAreaMinM2', heightMax: 'heightMaxM' };

// Quotes: where the raw research carries one for the same clause (and field), keep it short.
function loadQuotes() {
  const quotes = [];
  const walk = (o, ctx) => {
    if (Array.isArray(o)) { o.forEach((x) => walk(x, ctx)); return; }
    if (!o || typeof o !== 'object') return;
    if (typeof o.quote === 'string' && (o.clause || ctx.clause)) quotes.push({ clause: String(o.clause || ctx.clause), field: o.field || null, quote: o.quote });
    for (const v of Object.values(o)) if (v && typeof v === 'object') walk(v, { clause: o.clause || ctx.clause });
  };
  try { walk(JSON.parse(fs.readFileSync(path.join(root, 'research-nsw/secondary-dwelling-rules.json'), 'utf8')), {}); } catch { /* optional */ }
  const dir = path.join(root, 'research-qld/councils');
  if (fs.existsSync(dir)) for (const f of fs.readdirSync(dir)) { try { walk(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')), { file: f }); } catch { /* optional */ } }
  return quotes;
}
const QUOTES = loadQuotes();
const short = (s) => String(s).replace(/^"|"$/g, '').replace(/\s+/g, ' ').trim().slice(0, 220);
function quoteFor(r) {
  const clause = r.source?.clause;
  if (!clause) return null;
  const hits = QUOTES.filter((q) => q.clause === clause);
  const exact = hits.find((q) => q.field && q.field === r.field) || hits[0];
  return exact ? short(exact.quote) : null;
}

function parseValue(r) {
  if (typeof r.value === 'number') return { value: r.value };
  const m = /(\d+(?:\.\d+)?)\s*m2.*?(\d+(?:\.\d+)?)%/i.exec(String(r.value || ''));
  if (m) return { value: Number(m[1]), percentOfPrincipal: Number(m[2]) };
  return null;
}

const limits = [];
let n = 0;
for (const r of consolidated.rules) {
  if (r.status === 'rejected' || !['secondary_dwelling', 'outbuilding'].includes(r.use)) continue;
  const council = r.council === 'STATE' ? 'STATE' : SLUGS[`${r.state}|${r.council}`];
  if (!council) continue;
  // Fast track (CDC) minimum lot size is kept apart: the 450 m2 minimum only applies to the CDC pathway (Housing SEPP s 54(2)(c)).
  let field = FIELDS[r.field];
  if (r.state === 'NSW' && council === 'STATE' && r.field === 'lotAreaMin' && r.pathway === 'complying') field = 'fastTrackLotAreaMinM2';
  if (!field) continue;
  if (r.state === 'NSW' && council === 'STATE' && r.field === 'gfaMax' && r.pathway === 'complying') continue; // same 60 m2 as the DA pathway rule
  const v = parseValue(r);
  if (!v) continue;
  if (r.field === 'totalFloorAreaMax' && r.use === 'secondary_dwelling') continue;
  if (/with secondary dwelling/i.test(String(r.pathway || ''))) continue; // e.g. the 4.8 m shed height: only for a shed in a secondary dwelling CDC, not a general shed limit // principal dwelling totals, not a granny flat limit
  if (r.conditions && r.conditions.totalFloorAreaOverM2) continue; // the over 150 m2 route (Logan 300 m2) is not the default limit
  const zones = Array.isArray(r.zones) ? r.zones : String(r.zones || 'all').split(',').map((s) => s.trim());
  const c = r.conditions || {};
  limits.push({
    id: `type-${r.state.toLowerCase()}-${n++}`,
    state: r.state, council, buildingType: r.use, field, ...v,
    zones: zones.filter(Boolean), zoneText: String(Array.isArray(r.zones) ? r.zones.join(', ') : r.zones || 'all'),
    conditions: { lotAreaMinM2: c.lotAreaMinM2 ?? null, lotAreaMaxM2: c.lotAreaMaxM2 ?? null },
    pathway: r.pathway || null, status: r.status,
    // exempt shed thresholds are advisory: going over means a DA or CDC rather than a limit breach
    advisory: r.pathway === 'exempt' || undefined,
    source: { url: r.source?.url || null, document: r.source?.document || null, version: r.source?.version || null, clause: r.source?.clause || null, quote: quoteFor(r) },
  });
}
// the numeric value is stored as `limit` (the field name already says what it is)
for (const l of limits) { l.limit = l.value; delete l.value; }

const index = { NSW: [], QLD: [] };
const qldDir = path.join(root, 'research-qld/councils');
for (const f of fs.readdirSync(qldDir)) {
  const j = JSON.parse(fs.readFileSync(path.join(qldDir, f), 'utf8'));
  const slug = j.lga_slug;
  const lgaNames = [String(j.council).toUpperCase(), slug.replace(/-/g, ' ').toUpperCase(), `${slug.replace(/-/g, ' ').toUpperCase()} REGIONAL`, `${slug.replace(/-/g, ' ').toUpperCase()} CITY`];
  index.QLD.push({ lga_slug: slug, council: j.council, lgaNames: [...new Set(lgaNames)], scheme: j.scheme?.name || null, schemeVersion: j.scheme?.version || null, hasRules: limits.some((l) => l.council === slug) });
}

// QLD building type setback rules (only where the research has a type specific value; everything else follows the dwelling rules)
const SC = limits.filter((l) => l.council === 'sunshine-coast' && l.buildingType === 'outbuilding');
const qldRules = {
  'sunshine-coast': [{
    id: 'qld-sunshine-coast-shed-front', zones: ['*'], appliesTo: ['outbuilding'], conditions: {},
    front: { minM: 6, basis: 'fixed', note: 'Shed, 6 m from the road (council web page)' },
    flag: 'check_with_council', flagReason: 'From council guidance, not the planning scheme. Check with council.',
    clause: 'Dwelling house code 9.3.6 (per web page)', confidence: 'medium', dcp: 'Sunshine Coast Planning Scheme 2014, sheds (council web page)',
    sourceUrl: (SC.find((l) => l.source.url) || { source: {} }).source.url || null,
  }],
};

// NSW fallback setback rules by building type
const lotBands = (vals, extra = {}) => [
  { lotAreaMaxM2: 900, minM: vals[0], ...extra }, { lotAreaMinM2: 900.01, lotAreaMaxM2: 1500, minM: vals[1], ...extra }, { lotAreaMinM2: 1500.01, minM: vals[2], ...extra },
];
const SEPP_URL = 'https://legislation.nsw.gov.au/view/whole/pdf/inforce/2025-12-04/epi-2021-0714';
const seppSecondary = {
  id: 'nsw-housing-sepp-sd', zones: ['R1', 'R2', 'R3', 'R4'], appliesTo: ['secondary_dwelling'], conditions: {},
  front: { minM: null, basis: 'fixed', note: 'Housing SEPP 2021 Sch 1 cl 7 (4.5 m under 900 m2, 6.5 m to 1500 m2, 10 m over), where fewer than 2 dwellings within 40 m on the same side', bands: lotBands([4.5, 6.5, 10]) },
  secondaryFront: { minM: null, basis: 'fixed', note: 'Housing SEPP 2021 Sch 1 cl 7 (2 m under 600 m2, 3 m to 1500 m2, 5 m over)', bands: [{ lotAreaMaxM2: 600, minM: 2 }, { lotAreaMinM2: 600.01, lotAreaMaxM2: 1500, minM: 3 }, { lotAreaMinM2: 1500.01, minM: 5 }] },
  side: { minM: null, basis: 'fixed', note: 'Housing SEPP 2021 Sch 1 cl 9: 0.9 m (under 900 m2), 1.5 m, 2.5 m, plus 0.25 m for each metre of height over 3.8 m', bands: lotBands([0.9, 1.5, 2.5], { heightFormula: { perM: 0.25, aboveM: 3.8 } }) },
  rear: { minM: null, basis: 'fixed', note: 'Housing SEPP 2021 Sch 1 cl 10: 3 m (under 900 m2), 5 m, 10 m, plus 3 m for each metre of height over 3.8 m, capped at 8 m, 12 m and 15 m', bands: [
    { lotAreaMaxM2: 900, minM: 3, heightFormula: { perM: 3, aboveM: 3.8, capM: 8 } }, // SEPP bands: 450 to 900 inclusive, over 900 to 1500, over 1500
    { lotAreaMinM2: 900.01, lotAreaMaxM2: 1500, minM: 5, heightFormula: { perM: 3, aboveM: 3.8, capM: 12 } },
    { lotAreaMinM2: 1500.01, minM: 10, heightFormula: { perM: 3, aboveM: 3.8, capM: 15 } }] },
  garage: null,
  quote: 'no more than 60m2', clause: 'Sch 1 cl 7, 9, 10 (complying development, lot 450 m2 or more; indicative for a DA)', sourceUrl: SEPP_URL,
  dcp: 'Housing SEPP 2021', edition: 'in force 04/12/2025 (PDF)', confidence: 'high',
};
const guidance = 'From council guidance, not the planning scheme. Check with council.';
const mkShed = (id, zones, m, label) => ({
  id, zones, appliesTo: ['outbuilding'], conditions: {},
  side: { minM: m, basis: 'fixed', note: label }, rear: { minM: m, basis: 'fixed', note: label },
  flag: 'check_with_council', flagReason: guidance, clause: 'cl 2.18(1)(d) (exempt development, shed)', sourceUrl: 'https://legislation.nsw.gov.au/view/html/inforce/current/epi-2008-0572',
  quote: 'boundary setback 0.9 m (5 m in rural and R5 zones)', dcp: 'Codes SEPP 2008', edition: 'cl 2.18 (2017 text, current text not re-read)', confidence: 'medium',
});
const seppShed = [
  mkShed('nsw-codes-shed-rural', ['RU1', 'RU2', 'RU3', 'RU4', 'RU6', 'R5'], 5, 'Shed, 5 m from each boundary in rural and R5 zones (Codes SEPP cl 2.18)'),
  mkShed('nsw-codes-shed-other', ['*'], 0.9, 'Shed, 0.9 m from each boundary (Codes SEPP cl 2.18)'),
];

const fbPath = path.join(dataDir, 'fallbacks.json');
const fb = JSON.parse(fs.readFileSync(fbPath, 'utf8'));
for (const key of ['NSW', 'NSW_INLAND']) {
  fb[key].rules = fb[key].rules.filter((r) => !/^nsw-(housing-sepp-sd|codes-shed)/.test(r.id || ''));
  fb[key].rules.push(structuredClone(seppSecondary), ...structuredClone(seppShed));
}
fs.writeFileSync(fbPath, `${JSON.stringify(fb)}\n`);

const out = {
  meta: {
    generated: '2026-12-04', reviewer: consolidated.reviewer || null, statusKey: consolidated.statusKey,
    note: 'Granny flat (secondary_dwelling) and shed (outbuilding) limits. Rejected research entries are never included. NSW State limits are the Housing SEPP 2021 and Codes SEPP.',
    defaults: { NSW: { secondary_dwelling: { floorAreaMaxM2: 60 } }, QLD: { secondary_dwelling: { floorAreaMaxM2: 70 } } },
    transition: 'QDC MP1.1 and MP1.2 apply until a council scheme is amended or 01/09/2029 (SL 2026 No 115). No State secondary dwelling code is in force.',
  },
  index, limits, qldRules,
};
fs.writeFileSync(path.join(dataDir, 'type-rules.json'), `${JSON.stringify(out)}\n`);
console.log(`limits ${limits.length}, QLD councils ${index.QLD.length}, with rules ${index.QLD.filter((c) => c.hasRules).length}`);
