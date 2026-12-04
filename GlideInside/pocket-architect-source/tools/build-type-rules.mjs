// Builds website-live/plan-studio/data/setbacks/type-rules.json (granny flat and shed limits, NSW and QLD) from the reviewed research
// (rules-consolidated.json for NSW, rules-consolidated-r2.json for QLD), and adds the building type setback rules (Housing SEPP 2021 Sch 1 secondary dwelling, Codes SEPP cl 2.18 sheds)
// to the NSW and NSW_INLAND fallback sets. Rejected research entries are never used. Idempotent: run again to rebuild.
//
//   node tools/build-type-rules.mjs [/home/claude/research] [/home/claude/research/round2/rules-consolidated-r2.json]
//
// Queensland data comes from the round 2 review (rules-consolidated-r2.json): granny flat and shed limits for every QLD council, the council
// alternative provisions for dwellings and sheds (qldRules, by LGA slug) and the legacy QDC MP1.2 default rules (fallbacks.json, QLD set).
// Rejected entries and pathway "QHC_future" entries are never used. Occupancy (same household) conditions are never coded.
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
const r2Path = path.resolve(process.argv[3] || path.join(root, 'round2/rules-consolidated-r2.json'));
const r2 = JSON.parse(fs.readFileSync(r2Path, 'utf8'));
const qldSlug = (name) => String(name).toLowerCase().replace(/\s+/g, '-');
const usable = (r) => r.status !== 'rejected' && !(r.conditions && r.conditions.pathway === 'QHC_future') && r.pathway !== 'QHC_future';
// NSW from round 1, QLD from round 2 (round 2 carries the verified round 1 QLD rules)
const ALL_RULES = [...consolidated.rules.filter((r) => r.state === 'NSW'), ...r2.rules.filter((r) => r.state === 'QLD' && usable(r))];

const SLUGS = {
  'NSW|Tamworth Regional': 'tamworth-regional-council', 'NSW|Clarence Valley': 'clarence-valley-council', 'NSW|Gunnedah': 'gunnedah-shire-council',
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

const GUIDANCE = 'From council guidance, not the planning scheme. Check with council.';
const GENERIC_ZONE = /^(all\b|zones? (to which|where|not stated|not listed)|residential zone category$)/i;
const URBAN_RES = /low density|low-medium|medium density|general residential|township|residential (living|choice|zone)|character residential|^residential\b/i;
const zonesOf = (r) => (Array.isArray(r.zones) ? r.zones : String(r.zones || 'all').split(',').map((x) => x.trim())).filter(Boolean);
// QLD zone texts as the reviewers wrote them ("Zones to which 9.3.10 applies (all)") become "all" so the limit matches every zone
const normZones = (r) => (r.state === 'QLD' ? [...new Set(zonesOf(r).map((z) => (GENERIC_ZONE.test(z) ? 'all' : z)))] : zonesOf(r));
const FIELDS2 = { ...FIELDS, gfaMaxPctOfPrincipal: 'floorAreaMaxM2' };
// Council limits that are referral triggers, not caps (Gympie sheds: council resolution PLPOL001): going over means a council referral
const ADVISORY_COUNCILS = new Set(['gympie']);
const trimQuote = (q) => String(q || '').replace(/\s+/g, ' ').trim().slice(0, 400) || null;

const limits = [];
let n = 0;
for (const r of ALL_RULES) {
  if (!['secondary_dwelling', 'outbuilding'].includes(r.use)) continue;
  const council = r.council === 'STATE' ? 'STATE' : (r.state === 'QLD' ? qldSlug(r.council) : SLUGS[`${r.state}|${r.council}`]);
  if (!council) continue;
  // Fast track (CDC) minimum lot size is kept apart: the 450 m2 minimum only applies to the CDC pathway (Housing SEPP s 54(2)(c)).
  let field = FIELDS2[r.field];
  if (r.state === 'NSW' && council === 'STATE' && r.field === 'lotAreaMin' && r.pathway === 'complying') field = 'fastTrackLotAreaMinM2';
  if (!field) continue;
  if (r.state === 'NSW' && council === 'STATE' && r.field === 'gfaMax' && r.pathway === 'complying') continue; // same 60 m2 as the DA pathway rule
  let v = parseValue(r);
  if (r.field === 'gfaMaxPctOfPrincipal' && typeof r.value === 'number') v = { value: null, percentOfPrincipal: r.value }; // Cook: 50 percent of the house, no m2 figure
  if (!v) continue;
  if (r.field === 'totalFloorAreaMax' && r.use === 'secondary_dwelling') continue;
  if (/with secondary dwelling/i.test(String(r.pathway || ''))) continue; // e.g. the 4.8 m shed height: only for a shed in a secondary dwelling CDC, not a general shed limit // principal dwelling totals, not a granny flat limit
  if (r.conditions && r.conditions.totalFloorAreaOverM2) continue; // the over 150 m2 route (Logan 300 m2) is not the default limit
  const zones = normZones(r);
  const c = r.conditions || {};
  limits.push({
    id: `type-${r.state.toLowerCase()}-${n++}`,
    state: r.state, council, buildingType: r.use, field, ...v,
    zones, zoneText: String(Array.isArray(r.zones) ? r.zones.join(', ') : r.zones || 'all'),
    conditions: { lotAreaMinM2: c.lotAreaMinM2 ?? null, lotAreaMaxM2: c.lotAreaMaxM2 ?? null },
    pathway: r.pathway || null, status: r.status,
    // exempt shed thresholds are advisory: going over means a DA or CDC rather than a limit breach
    advisory: (r.pathway === 'exempt' || (r.state === 'QLD' && r.use === 'outbuilding' && ADVISORY_COUNCILS.has(council))) || undefined,
    source: { url: r.source?.url || null, document: r.source?.document || null, version: r.source?.version || null, clause: r.source?.clause || null, quote: r.state === 'QLD' ? trimQuote(r.source?.quote) : quoteFor(r) },
  });
}
// Scenic Rim 9.3.5 AO5 states the shed floor area as text: "55 m2 on lot 600 m2 or smaller; 110 m2 on lot over 600 up to 2000 m2; 200 m2 over 2000 m2" (read from the reviewed value, not typed)
for (const r of r2.rules) {
  if (!(r.state === 'QLD' && r.use === 'outbuilding' && r.field === 'textRule' && usable(r) && r.council === 'Scenic Rim')) continue;
  const m = /(\d+) m2 on lot (\d+) m2 or smaller; (\d+) m2 on lot over \d+ up to (\d+) m2; (\d+) m2 over/i.exec(String(r.value));
  if (!m) { console.warn('Scenic Rim shed text not parsed'); continue; }
  const [, a1, t1, a2, t2, a3] = m.map(Number);
  const base = { state: 'QLD', council: 'scenic-rim', buildingType: 'outbuilding', field: 'floorAreaMaxM2', zones: zonesOf(r), zoneText: zonesOf(r).join(', '), pathway: null, status: r.status,
    source: { url: r.source?.url || null, document: r.source?.document || null, version: r.source?.version || null, clause: r.source?.clause || null, quote: trimQuote(r.source?.quote) } };
  limits.push({ id: `type-qld-${n++}`, ...base, value: a1, conditions: { lotAreaMinM2: null, lotAreaMaxM2: t1 } },
    { id: `type-qld-${n++}`, ...base, value: a2, conditions: { lotAreaMinM2: t1 + 0.01, lotAreaMaxM2: t2 } },
    { id: `type-qld-${n++}`, ...base, value: a3, conditions: { lotAreaMinM2: t2 + 0.01, lotAreaMaxM2: null } });
}
// QLD minimum lot size for a granny flat: where every floor area rule of a council and zone group carries a minimum lot size, that is the minimum
// (Banana, Bundaberg, Goondiwindi, Western Downs, Cairns, Ipswich, Moreton Bay). A single rule's minimum is moved out of the floor area condition so the
// cap still shows for a smaller lot and the lot size warning is raised instead. Redland's 6,000 m2 tier is a size band, not a minimum.
{
  const TIERED = new Set(['moreton-bay']);
  const groups = new Map();
  for (const l of limits) if (l.state === 'QLD' && l.buildingType === 'secondary_dwelling' && l.field === 'floorAreaMaxM2' && l.council !== 'STATE' && l.council !== 'redland' && !(TIERED.has(l.council) && (l.conditions.lotAreaMinM2 == null || !/^General residential/.test(l.zoneText)))) {
    const k = TIERED.has(l.council) ? l.council : `${l.council}|${l.zoneText}`; // size tiers of one council collapse to one group: the lowest is the minimum
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(l);
  }
  for (const [, g] of groups) {
    if (!g.every((l) => l.conditions.lotAreaMinM2 != null)) continue;
    const min = Math.min(...g.map((l) => l.conditions.lotAreaMinM2));
    const lo = Math.round(min);
    const src = g.find((l) => l.conditions.lotAreaMinM2 === min);
    limits.push({ id: `type-qld-${n++}`, state: 'QLD', council: src.council, buildingType: 'secondary_dwelling', field: 'lotAreaMinM2', value: lo, zones: src.zones, zoneText: src.zoneText,
      conditions: { lotAreaMinM2: null, lotAreaMaxM2: null }, pathway: null, status: src.status, source: { ...src.source } });
    if (g.length === 1) g[0].conditions.lotAreaMinM2 = null;
  }
}
// the numeric value is stored as `limit` (the field name already says what it is)
for (const l of limits) { l.limit = l.value; delete l.value; }

const index = { NSW: [], QLD: [] };
const qldDir = path.join(root, 'research-qld/councils');
const qldIdx = new Map();
const addIdx = (slug, council, scheme, schemeVersion) => {
  const up = slug.replace(/-/g, ' ').toUpperCase();
  const lgaNames = [...new Set([String(council).toUpperCase(), up, `${up} REGIONAL`, `${up} CITY`, `${up} SHIRE`])];
  qldIdx.set(slug, { lga_slug: slug, council, lgaNames, scheme: scheme || null, schemeVersion: schemeVersion || null });
};
if (fs.existsSync(qldDir)) for (const f of fs.readdirSync(qldDir)) {
  const j = JSON.parse(fs.readFileSync(path.join(qldDir, f), 'utf8'));
  addIdx(j.lga_slug, j.council, j.scheme?.name, j.scheme?.version);
}
for (const [name, c] of Object.entries(r2.councils || {})) addIdx(c.slug || qldSlug(name), name, c.scheme?.name, c.scheme?.version);
for (const r of r2.rules) if (r.state === 'QLD' && r.council !== 'STATE' && !qldIdx.has(qldSlug(r.council))) addIdx(qldSlug(r.council), r.council, null, null);
// the index lists every QLD council; hasRules says whether any granny flat or shed limit (or council setback rule) exists for it
// (hasRules is filled in below once the QLD setback rules are built)

// ---- QLD council alternative provisions (dwelling setbacks by zone) and shed front setbacks, built from the reviewed rules
// Councils where the review says the alternative provisions are ready to code. Banana (conditional on a secondary dwelling or overlay), Burdekin,
// Hinchinbrook and Mount Isa side/rear (rejected), Somerset General residential and other cells that are not for a dwelling house are left to the State default.
const SETBACK_COUNCILS = new Set(['Cairns', 'Cassowary Coast', 'Livingstone', 'Mackay', 'Toowoomba', 'Scenic Rim', 'Somerset', 'Western Downs', 'Mount Isa']);
const SHED_FRONT_COUNCILS = new Set(['Gympie', 'Livingstone', 'Sunshine Coast']);
// cells the review leaves out of the "ready" list
const SKIP_CELL = (r) => (r.council === 'Scenic Rim' && /^(side|rear)Setback$/.test(r.field) && r.status !== 'verified')
  || (r.council === 'Toowoomba' && r.status === 'secondary') || (r.council === 'Western Downs' && r.status !== 'verified');
const SLOT_OF = { frontSetback: 'front', secondaryFrontSetback: 'secondaryFront', sideSetback: 'side', rearSetback: 'rear', garageFrontSetback: 'garage' };
const ZONE_NAMES = (t) => {
  const m = /^Other zones \((.*)\)$/.exec(t);
  if (m) return m[1].split(',').map((x) => x.replace(/\betc\.?$/i, '').trim()).filter(Boolean);
  return [t.replace(/\s*\(.*$/, '').trim()].filter(Boolean);
};
function buildQldRules() {
  const out = {};
  const groups = new Map();
  for (const r of r2.rules) {
    if (r.state !== 'QLD' || !usable(r) || r.council === 'STATE') continue;
    const dwelling = r.use === 'dwelling' && SETBACK_COUNCILS.has(r.council);
    const shed = r.use === 'outbuilding' && r.field === 'frontSetback' && SHED_FRONT_COUNCILS.has(r.council);
    if (!(dwelling || shed) || !SLOT_OF[r.field] || typeof r.value !== 'number' || SKIP_CELL(r)) continue;
    const zt = zonesOf(r).join(', ');
    const k = [r.council, r.use, zt, JSON.stringify(r.conditions || {})].join('|');
    if (!groups.has(k)) groups.set(k, { council: r.council, use: r.use, zt, zones: zonesOf(r), cond: r.conditions || {}, rules: [] });
    groups.get(k).rules.push(r);
  }
  const residentialTaken = new Set(); // one group per council and use stands in for "zone not known" (the first urban residential group in the file)
  let seq = 0;
  for (const g of groups.values()) {
    const slug = qldSlug(g.council);
    const generic = g.zones.some((z) => GENERIC_ZONE.test(z));
    const urban = g.zones.some((z) => URBAN_RES.test(z) && !/rural/i.test(z)) || generic;
    const tk = `${g.council}|${g.use}`;
    const assumed = urban && (generic || !residentialTaken.has(tk)); // a generic (all zones) group is told apart by lot size, not zone
    if (assumed) residentialTaken.add(tk);
    const names = generic ? [] : g.zones.flatMap(ZONE_NAMES);
    const zoneList = [...(assumed ? ['*'] : []), ...names];
    if (!zoneList.length) continue;
    const first = g.rules[0];
    const bad = g.rules.some((r) => r.status !== 'verified');
    const slots = {};
    for (const r of g.rules) {
      const slot = SLOT_OF[r.field];
      slots[slot] = { minM: r.value, basis: 'fixed', note: `${g.zt}: ${slot === 'garage' ? 'garage and carport' : slot === 'secondaryFront' ? 'secondary road frontage' : slot} ${r.value} m (${r.source.clause}).` };
    }
    // an unknown zone uses the residential zone rule, and the source text says so
    const zoneNote = assumed ? ' The zone is not known for Queensland lots, so the residential zone rule is used; check the zone with council.' : '';
    for (const sl of Object.values(slots)) sl.note += zoneNote;
    const c = g.cond;
    const sources = [...new Set(g.rules.map((r) => r.source.url).filter(Boolean))];
    const clause = [...new Set(g.rules.map((r) => r.source.clause).filter(Boolean))].join('; ');
    const rule = {
      id: `qld-${slug}-${g.use === 'outbuilding' ? 'shed' : 'dwelling'}-${seq++}`,
      zones: zoneList, appliesTo: [g.use === 'outbuilding' ? 'outbuilding' : 'dwelling'],
      conditions: { ...(c.lotAreaMinM2 != null ? { lotAreaMinM2: c.lotAreaMinM2 } : {}), ...(c.lotAreaMaxM2 != null ? { lotAreaMaxM2: c.lotAreaMaxM2 } : {}) },
      ...slots,
      clause, quote: trimQuote(g.rules.map((r) => r.source.quote).find(Boolean)),
      dcp: `${first.source.document || g.council}`, edition: first.source.version || null, sourceUrl: first.source.url || null, sourceUrls: sources,
      source_file: first.source.url || null, confidence: bad ? 'medium' : 'high',
      pathway: 'council_alternative', status: bad ? 'secondary' : 'verified',
    };
    if (g.zt && c.note) rule.conditionNote = c.note;
    // other values of the same table that the setback slots do not carry, kept for the plan set and the checks
    const extra = {};
    for (const r of r2.rules) {
      if (r.state === 'QLD' && usable(r) && r.council === g.council && r.use === g.use && r.field === 'siteCoverMax' && JSON.stringify(zonesOf(r)) !== '[]' && zonesOf(r).some((z) => g.zones.includes(z)) && typeof r.value === 'number') extra.siteCoverMaxPercent = r.value;
      if (r.state === 'QLD' && usable(r) && r.council === g.council && r.use === g.use && r.field === 'heightMax' && typeof r.value === 'number' && zonesOf(r).some((z) => g.zones.includes(z))) extra.heightMaxM = r.value;
    }
    Object.assign(rule, extra);
    if (bad) { rule.flag = 'check_with_council'; rule.flagReason = GUIDANCE; }
    (out[slug] ||= []).push(rule);
  }
  return out;
}
const qldRules = buildQldRules();
for (const [slug, e] of qldIdx) index.QLD.push({ ...e, hasRules: limits.some((l) => l.council === slug) || !!qldRules[slug] });
index.QLD.sort((a, b) => a.lga_slug.localeCompare(b.lga_slug));

// ---- legacy QDC MP1.2 (lots over 450 m2), the State default; and MP1.1 limited to lots under 450 m2
const mp12Rules = () => {
  const st = (field, extra = {}) => r2.rules.find((r) => r.state === 'QLD' && r.council === 'STATE' && r.field === field && usable(r) && (r.conditions || {}).pathway === 'QDC_legacy_current' && (r.conditions.lotAreaMinM2 === 450) && Object.entries(extra).every(([k, v]) => r.conditions[k] === v)) || null;
  const front = st('frontSetback');
  const sideRear = st('sideRearSetback');
  const c10a = st('class10aInClearance');
  const cover = st('siteCoverMax');
  if (!front || !sideRear || !c10a) throw new Error('legacy MP1.2 rules missing from the reviewed file');
  const label = 'QDC MP1.2 (default, council planning scheme may vary)';
  const docOf = (r) => r.source.document;
  const mk = (id, r, fields) => ({
    id, basisLabel: 'QDC', basisText: label, zones: ['*'], appliesTo: ['dwelling'], conditions: { lotAreaMinM2: 450 },
    ...fields, sourceUrl: r.source.url, document: docOf(r), clause: r.source.clause, page: null, quote: trimQuote(r.source.quote || r.reviewNote.match(/"([^"]{25,})"/)?.[1] || r.reviewNote.replace(/^Spot-checked[^.]*\.\s*/i, '').slice(0, 300)),
    confidence: r.status === 'verified' ? 'high' : 'medium', needsReview: null, dcp: label, edition: r.source.version, source_file: r.source.url, sources: [], pathway: 'QDC_legacy_current', status: r.status,
    ...(r.status === 'verified' ? {} : { flag: 'check_with_council', flagReason: GUIDANCE }),
  });
  // height bands: 1.5 m up to 4.5 m, 2 m to 7.5 m, then 2 m plus 0.5 m for each 3 m or part above 7.5 m
  const sbands = [{ buildingHeightMaxM: 4.5, minM: 1.5, basis: 'fixed' }, { buildingHeightMinM: 4.51, buildingHeightMaxM: 7.5, minM: 2, basis: 'fixed' },
    { buildingHeightMinM: 7.51, buildingHeightMaxM: 10.5, minM: 2.5, basis: 'fixed' }, { buildingHeightMinM: 10.51, buildingHeightMaxM: 13.5, minM: 3, basis: 'fixed' },
    { buildingHeightMinM: 13.51, buildingHeightMaxM: 16.5, minM: 3.5, basis: 'fixed' }, { buildingHeightMinM: 16.51, minM: 4, basis: 'fixed' }];
  const sideNote = 'MP1.2 A2(a): 1.5 m for the part up to 4.5 m high, 2 m for 4.5 m to 7.5 m, then 2 m plus 0.5 m for each 3 m or part above 7.5 m. Narrow lot Table A2 values are not coded, so this is the cautious value. Site cover 50 percent (A3, secondary).';
  const frontRule = mk('qld-qdc-mp12-001', front, {
    front: { minM: 6, basis: 'fixed', note: 'MP1.2 A1(a)(i): 6 m to the road boundary for a dwelling, garage or carport. No 4.5 m option is coded (none found in MP1.2). Averaging between adjoining dwellings (A1(a)(ii)) is not applied.' },
    garage: null,
  });
  const cornerRule = mk('qld-qdc-mp12-002', r2.rules.find((r) => r.council === 'STATE' && r.field === 'cornerTruncation' && usable(r)) || front, {
    secondaryFront: { minM: 6, basis: 'fixed', note: 'Corner lot secondary road frontage: 6 m, an estimate from council guides that quote MP1.2 A1 (Townsville, Goondiwindi Info Sheet 2, Rockhampton): 6 m to every road boundary, and to both roads on a corner lot 24 m wide or more. On a corner lot less than 24 m wide the second road uses MP1.2 Table A1, which was not read (Fraser Coast quotes 3 m), so a smaller setback may be allowed. Check with council.' },
    garage: null,
  });
  // MP1.2 Table A1 was not read: the 6 m is the general road setback that council guides apply to all road boundaries; always a check with council value
  Object.assign(cornerRule, {
    status: 'secondary', confidence: 'medium', flag: 'check_with_council', flagReason: 'Corner lot second road setback is an estimate (MP1.2 Table A1 not read). Check with council.',
    document: 'Council guides quoting QDC MP1.2 A1: Townsville City Council (building near a boundary), Goondiwindi Regional Council Info Sheet 2, Rockhampton Regional Council siting fact sheet, Fraser Coast Regional Council building setbacks',
    sourceUrl: 'https://www.tr.qld.gov.au/Plan-and-build/Building-and-home-improvements/Building-renovations-and-improvements/Building-near-a-boundary-or-infrastructure',
    source_file: 'https://www.tr.qld.gov.au/Plan-and-build/Building-and-home-improvements/Building-renovations-and-improvements/Building-near-a-boundary-or-infrastructure',
    clause: 'MP1.2 A1 (corner lots), Table A1 not read', quote: 'be 6m from all road boundaries, including corner lots and lots with multiple road or laneway frontages', edition: 'council guides read 05/12/2026; MP1.2 text 11/03/2010 not readable',
  });
  const sideRule = mk('qld-qdc-mp12-003', sideRear, {
    side: { minM: null, basis: 'fixed', note: sideNote, bands: sbands },
    rear: { minM: null, basis: 'fixed', note: sideNote, bands: sbands },
    garage: null, siteCoverMaxPercent: cover ? cover.value : null, siteCoverStatus: cover ? cover.status : null,
  });
  const c10aRule = mk('qld-qdc-mp12-004', c10a, {
    garage: { minM: null, note: 'No street setback reduction for garages: this class 10a note applies to side and rear boundaries only. Class 10a building may sit within the A2 side and rear clearances if the part within it is 4.5 m high or less with a mean height of 3.5 m or less, no more than 9 m long along any one boundary, and not closer than 1.5 m to a required window of a habitable room of an adjoining dwelling. Does not apply to a granny flat.' },
  });
  return [frontRule, cornerRule, sideRule, c10aRule];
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
// QLD: MP1.1 for lots under 450 m2 (the 449.99 bound stops it overlapping MP1.2 at exactly 450 m2), MP1.2 for lots 450 m2 and over
fb.QLD.rules = fb.QLD.rules.filter((r) => !/^qld-qdc-mp12-/.test(r.id || ''));
for (const r of fb.QLD.rules) if (/^qld-qdc-00[1-4]$/.test(r.id) && r.conditions && r.conditions.lotAreaMaxM2 === 450) r.conditions.lotAreaMaxM2 = 449.99;
fb.QLD.rules.push(...mp12Rules());
delete fb.QLD.mp12NotVerified;
fb.QLD.mp12Status = 'Legacy QDC MP1.2 (lots 450 m2 and over): road setback 6 m verified (tribunal quotes of the in-force text); side and rear by height, class 10a exception and 50 percent site cover are secondary and show the check with council badge. Source: rules-consolidated-r2.json (review 05/12/2026). QHC values (pathway QHC_future) are never used.';
fs.writeFileSync(fbPath, `${JSON.stringify(fb)}\n`);

const out = {
  meta: {
    generated: '2026-12-05', reviewer: consolidated.reviewer || null, statusKey: consolidated.statusKey, qldSource: 'rules-consolidated-r2.json (reviewed 05/12/2026)',
    note: 'Granny flat (secondary_dwelling) and shed (outbuilding) limits. Rejected research entries are never included. NSW State limits are the Housing SEPP 2021 and Codes SEPP.',
    defaults: { NSW: { secondary_dwelling: { floorAreaMaxM2: 60 } }, QLD: { secondary_dwelling: { floorAreaMaxM2: 70 } } },
    transition: 'QDC MP1.1 and MP1.2 apply until a council scheme is amended or 01/09/2029 (SL 2026 No 115). No State secondary dwelling code is in force.',
  },
  index, limits, qldRules,
};
fs.writeFileSync(path.join(dataDir, 'type-rules.json'), `${JSON.stringify(out)}\n`);
console.log(`QLD council setback rules ${Object.values(qldRules).reduce((a, x) => a + x.length, 0)} in ${Object.keys(qldRules).length} councils`);
console.log(`limits ${limits.length}, QLD councils ${index.QLD.length}, with rules ${index.QLD.filter((c) => c.hasRules).length}`);
