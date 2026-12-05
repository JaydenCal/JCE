// Building type rules: granny flat (secondary dwelling) and shed (outbuilding) limits, the popups they raise and the checks against them.
// Pure, no DOM. Data: data/setbacks/type-rules.json (built by tools/build-type-rules.mjs from the reviewed research; rejected entries are not in it).
//
//   (buildingTypeOf(project) is in building-type-of.js, which reads the project and so imports the model)
//   pickLimits(typeRules, input)                  the limits for one lot and building type, with source text and the popups to show
//   limitChecks(limits, actual)                   what the design exceeds: floor area, distance from the house, lot size
//   limitLabel(limits)                            "60 m2 limit (Housing SEPP)" or the council figure, for the Check step and the schedule
//   planSetNotes(limits, checks)                  the lines the PDF plan set carries (limit not met note, source)
//
// Decisions (Jayden, 04/12/2026): secondary and unverified research values are used with the popup GUIDANCE_POPUP; a default cap applies
// where no trusted figure exists (NSW 60 m2, QLD 70 m2) with a check with council popup; a NSW lot under 450 m2 is allowed with
// UNDER_450_POPUP; a design over a limit warns and offers a smaller design or the spot that fits, and export stays allowed.

export const BUILDING_TYPES = Object.freeze(['dwelling', 'secondary_dwelling', 'outbuilding']);
export const GUIDANCE_POPUP = 'From council guidance, not the planning scheme. Check with council.';
export const UNDER_450_POPUP = 'Under 450 m2, no fast-track certificate. Council DA needed.';
export const DEFAULT_CAP_M2 = Object.freeze({ NSW: 60, QLD: 70 });
export const DEFAULT_SEPARATION_M = 1.8;
const TYPE_WORD = { secondary_dwelling: 'granny flat', outbuilding: 'shed', dwelling: 'house' };
export const typeWord = (t) => TYPE_WORD[t] || 'building';

const norm = (s) => String(s || '').trim().toLowerCase();
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const RANK = { verified: 3, secondary: 2, unverified: 1 };

/** Does a limit's zone list cover this lot? Returns { match, specific, assumed } or null. */
export function limitZoneMatch(limit, { zone, zoneName, state }) {
  const code = String(zone || '').trim().toUpperCase();
  const name = norm(zoneName);
  const texts = (limit.zones && limit.zones.length ? limit.zones : ['all']).map((z) => norm(z));
  let generic = false;
  for (const t of texts) {
    if (!t || t === 'all' || t === '*' || /^all( other)?( cases| zones)?\b/.test(t) || /^zones where/.test(t)) { generic = true; continue; }
    if (/^r[1-5]$|^ru[1-6]$|^e[1-5]$|^c[1-4]$/.test(t)) { if (code && t.toUpperCase() === code) return { specific: true, assumed: false }; continue; }
    if (/non-rural/.test(t)) { if (!code || !/^RU/.test(code)) return { specific: false, assumed: !code }; continue; }
    if (/^rural zones/.test(t)) { if (/^RU/.test(code) || /rural/.test(name)) return { specific: true, assumed: false }; continue; }
    if (name) { if (name.includes(t) || t.includes(name)) return { specific: true, assumed: false }; continue; }
    // zone not known (Queensland lots carry no zone): a residential named zone is assumed, and the result says so
    // (a rural or rural residential rule is not assumed: the urban residential rule, or the default, is used instead)
    if (state === 'QLD' && /residential|living|township|choice|character/.test(t) && !/rural/.test(t)) return { specific: true, assumed: true };
  }
  return generic ? { specific: false, assumed: false } : null;
}

function condOk(c, area) {
  if (!c) return true;
  const lo = c.lotAreaMinM2; const hi = c.lotAreaMaxM2;
  if (lo == null && hi == null) return true;
  if (!isNum(area)) return false;
  return (lo == null || area >= lo) && (hi == null || area <= hi);
}

const srcName = (l) => (l.council === 'STATE' ? (l.source.document || 'State rule') : (l.source.document || l.council));
const shortSource = (l) => {
  const d = String(l.source.document || '');
  if (/Housing\) 2021/.test(d)) return 'Housing SEPP';
  if (/Exempt and Complying/.test(d)) return 'Codes SEPP';
  return d || l.council;
};
export const sourceText = (l) => (l ? `${srcName(l)}${l.source.clause ? `, ${l.source.clause}` : ''}${l.source.version ? ` (${l.source.version})` : ''}` : '');
/** Short rule name for a warning: "Housing SEPP s 52(2)(c)", "Logan Planning Scheme 2015 AO8". */
export const ruleName = (l) => {
  if (!l) return '';
  const doc = shortSource(l) === (l.source.document || l.council) ? String(l.source.document || l.council).replace(/,.*$/, '') : shortSource(l);
  return `${doc}${l.source.clause ? ` ${l.source.clause}` : ''}`;
};

/**
 * pickLimits(typeRules, { state, lga, councilSlug, zone, zoneName, lotAreaM2, buildingType, principalFloorAreaM2, councilName })
 * typeRules: the parsed type-rules.json (or null). Returns null for a dwelling. Otherwise
 * { buildingType, state, floorAreaMaxM2, floorAreaPercentOfPrincipal, floorAreaDefault, floorAreaRule, maxDistanceFromHouseM, distanceRule, lotAreaMinM2, lotRule,
 *   fastTrackLotAreaMinM2, heightMaxM, separationM, separationDefault, popups: [{ id, text }], flagged, ruleSourceText, label, advisoryFloorArea }
 */
export function pickLimits(typeRules, input = {}) {
  const bt = input.buildingType;
  if (!bt || bt === 'dwelling' || !BUILDING_TYPES.includes(bt)) return null;
  const state = String(input.state || 'NSW').toUpperCase();
  const area = isNum(input.lotAreaM2) ? input.lotAreaM2 : null;
  const slug = input.councilSlug || null;
  const all = (typeRules && Array.isArray(typeRules.limits) ? typeRules.limits : []).filter((l) => l.state === state && l.buildingType === bt && l.status !== 'rejected' && !/with secondary dwelling/i.test(String(l.pathway || '')));
  const pick = (field) => {
    const cands = [];
    for (const l of all) {
      if (l.field !== field) continue;
      if (l.council !== 'STATE' && l.council !== slug) continue;
      const zm = limitZoneMatch(l, input);
      if (!zm || !condOk(l.conditions, area)) continue;
      cands.push({ l, zm });
    }
    // a tighter lot size band wins over a wider one (Moreton Bay 55 m2 from 800 m2 over 45 m2 from 450 m2)
    cands.sort((a, b) => (b.l.council !== 'STATE') - (a.l.council !== 'STATE') || (b.zm.specific - a.zm.specific) || (RANK[b.l.status] || 0) - (RANK[a.l.status] || 0)
      || ((b.l.conditions && b.l.conditions.lotAreaMinM2) || 0) - ((a.l.conditions && a.l.conditions.lotAreaMinM2) || 0));
    return cands[0] || null;
  };
  const out = { buildingType: bt, state, popups: [], flagged: false, floorAreaMaxM2: null, floorAreaDefault: false, advisoryFloorArea: false, separationM: DEFAULT_SEPARATION_M, separationDefault: true };
  const addPopup = (id, text) => { if (!out.popups.some((p) => p.id === id)) out.popups.push({ id, text }); };
  const used = [];

  let fa = pick('floorAreaMaxM2');
  // a percentage only rule (Cook, 50 percent of the house) needs the main house floor area; without it the default cap is used
  if (fa && !isNum(fa.l.limit) && !(fa.l.percentOfPrincipal != null && isNum(input.principalFloorAreaM2))) fa = null;
  if (fa) {
    const pct = fa.l.percentOfPrincipal ?? null;
    const principal = isNum(input.principalFloorAreaM2) ? input.principalFloorAreaM2 : null;
    const pctM2 = pct != null && principal != null ? Math.round((principal * pct) / 100 * 10) / 10 : null;
    out.floorAreaMaxM2 = isNum(fa.l.limit) ? (pctM2 != null ? Math.max(fa.l.limit, pctM2) : fa.l.limit) : pctM2;
    out.floorAreaBaseM2 = isNum(fa.l.limit) ? fa.l.limit : pctM2;
    out.floorAreaPercentOfPrincipal = pct;
    out.floorAreaRule = fa.l;
    out.floorAreaAssumedZone = fa.zm.assumed;
    out.advisoryFloorArea = !!fa.l.advisory;
    used.push(fa.l);
  } else if (bt === 'secondary_dwelling') {
    out.floorAreaMaxM2 = DEFAULT_CAP_M2[state] ?? 60;
    out.floorAreaDefault = true;
    addPopup('default-cap', `No confirmed council figure for this lot. A default floor area limit of ${out.floorAreaMaxM2} m2 is used. Check with council.`);
  }
  const assumedUsed = [];
  if (fa && fa.zm.assumed) assumedUsed.push(fa.l);
  const dist = pick('maxDistanceFromHouseM');
  if (dist) { out.maxDistanceFromHouseM = dist.l.limit; out.distanceRule = dist.l; used.push(dist.l); if (dist.zm.assumed) assumedUsed.push(dist.l); }
  const lotMin = pick('lotAreaMinM2');
  if (lotMin) { out.lotAreaMinM2 = lotMin.l.limit; out.lotRule = lotMin.l; used.push(lotMin.l); if (lotMin.zm.assumed) assumedUsed.push(lotMin.l); }
  const ft = pick('fastTrackLotAreaMinM2');
  if (ft) { out.fastTrackLotAreaMinM2 = ft.l.limit; out.fastTrackRule = ft.l; }
  const ht = pick('heightMaxM');
  if (ht) { out.heightMaxM = ht.l.limit; out.heightRule = ht.l; out.advisoryHeight = !!ht.l.advisory; used.push(ht.l); if (ht.zm.assumed) assumedUsed.push(ht.l); }

  // Secondary and unverified values are used, with the popup
  if (used.some((l) => l.status === 'secondary' || l.status === 'unverified')) { out.flagged = true; addPopup('guidance', GUIDANCE_POPUP); }
  if (out.floorAreaAssumedZone || assumedUsed.length) out.zoneAssumed = true;
  if (out.floorAreaDefault) out.flagged = true;
  // NSW lot under 450 m2 with a granny flat: allowed, no fast track
  if (bt === 'secondary_dwelling' && state === 'NSW' && area != null && area < (out.fastTrackLotAreaMinM2 || 450)) { out.under450 = true; addPopup('under-450', UNDER_450_POPUP); }
  if (bt === 'secondary_dwelling' && out.lotAreaMinM2 != null && area != null && area < out.lotAreaMinM2) {
    out.lotBelowMinimum = true;
  }

  out.label = limitLabel(out);
  out.ruleSourceText = limitSourceText(out);
  return out;
}

/** "60 m2 limit (Housing SEPP)", or the council figure, or the default with "check with council". Empty when there is no floor area limit. */
export function limitLabel(limits) {
  if (!limits || !isNum(limits.floorAreaMaxM2)) return '';
  const fig = `${fmtNum(limits.floorAreaMaxM2)} m2`;
  if (limits.floorAreaDefault) return `${fig} default limit, check with council`;
  const l = limits.floorAreaRule;
  const who = l ? (l.council === 'STATE' ? shortSource(l) : `${councilWord(l.council)} Council`) : '';
  if (limits.advisoryFloorArea) return `${fig} without approval (${who}, check with council)`; // an exempt development threshold: over it needs approval, it is not a cap
  const tag = limits.flagged && l && l.status !== 'verified' ? ', check with council' : '';
  const pct = limits.floorAreaPercentOfPrincipal != null && limits.floorAreaMaxM2 === limits.floorAreaBaseM2 ? ` (or ${limits.floorAreaPercentOfPrincipal} percent of the main house)` : '';
  return `${fig} limit${pct} (${who}${tag})`;
}

const councilWord = (slug) => String(slug || '').replace(/-council$/, '').split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
const fmtNum = (v) => (Math.round(v * 10) / 10).toString();

/** The rule source line for the site analysis sheet: the council DCP and clause, or the SEPP, or the QDC. */
export const ZONE_ASSUMED_TEXT = 'The zone is not known for this lot, so the residential zone rule is used.';
export function limitSourceText(limits) {
  if (!limits) return '';
  const parts = [];
  if (limits.floorAreaRule) parts.push(`Floor area: ${sourceText(limits.floorAreaRule)}`);
  else if (limits.floorAreaDefault) parts.push(`Floor area: default ${limits.floorAreaMaxM2} m2 (no confirmed council figure)`);
  if (limits.distanceRule) parts.push(`Distance from the house: ${sourceText(limits.distanceRule)}`);
  if (limits.lotRule) parts.push(`Lot size: ${sourceText(limits.lotRule)}`);
  if (limits.heightRule && limits.state !== 'NSW') parts.push(`Height: ${sourceText(limits.heightRule)}`);
  if (limits.zoneAssumed) parts.push(ZONE_ASSUMED_TEXT.replace(/\.$/, ''));
  return parts.join('. ');
}

/**
 * Checks a design against the limits. actual: { floorAreaM2, distanceFromHouseM, lotAreaM2, setbackShortM: [{ side, shortByM, requiredM }], heightM }.
 * Returns [{ kind, ruleName, limit, actual, text, offers }]. A warning only: export stays allowed.
 */
export function limitChecks(limits, actual = {}) {
  if (!limits) return [];
  const out = [];
  const word = typeWord(limits.buildingType);
  const offers = 'Choose a smaller design, or move it to the spot that fits.';
  if (isNum(limits.floorAreaMaxM2) && isNum(actual.floorAreaM2) && actual.floorAreaM2 > limits.floorAreaMaxM2 + 0.05 && !limits.advisoryFloorArea) {
    const rule = limits.floorAreaRule ? ruleName(limits.floorAreaRule) : 'default limit, check with council';
    out.push({ kind: 'floorArea', ruleName: rule, limit: limits.floorAreaMaxM2, actual: actual.floorAreaM2, offers: ['smaller', 'spot'],
      text: `This ${word} is ${fmtNum(actual.floorAreaM2)} m2. The floor area limit is ${fmtNum(limits.floorAreaMaxM2)} m2 (${rule}). ${offers}` });
  }
  if (isNum(limits.maxDistanceFromHouseM) && isNum(actual.distanceFromHouseM) && actual.distanceFromHouseM > limits.maxDistanceFromHouseM + 0.05) {
    const rule = limits.distanceRule ? ruleName(limits.distanceRule) : '';
    out.push({ kind: 'distance', ruleName: rule, limit: limits.maxDistanceFromHouseM, actual: actual.distanceFromHouseM, offers: ['spot'],
      text: `This ${word} is ${fmtNum(actual.distanceFromHouseM)} m from the main house. The limit is ${fmtNum(limits.maxDistanceFromHouseM)} m (${rule}). ${offers}` });
  }
  if (isNum(limits.lotAreaMinM2) && isNum(actual.lotAreaM2) && actual.lotAreaM2 < limits.lotAreaMinM2) {
    out.push({ kind: 'lot', ruleName: ruleName(limits.lotRule), limit: limits.lotAreaMinM2, actual: actual.lotAreaM2, offers: [],
      text: `The lot is ${Math.round(actual.lotAreaM2)} m2. The minimum lot size for a ${word} is ${fmtNum(limits.lotAreaMinM2)} m2 (${ruleName(limits.lotRule)}). Check with council.` });
  }
  // Exempt development thresholds (NSW Codes SEPP sheds): over them the building needs council approval. A note, not a limit not met.
  if (limits.advisoryFloorArea && isNum(limits.floorAreaMaxM2) && isNum(actual.floorAreaM2) && actual.floorAreaM2 > limits.floorAreaMaxM2 + 0.05) {
    const rule = limits.floorAreaRule ? ruleName(limits.floorAreaRule) : '';
    out.push({ kind: 'approvalFloorArea', ruleName: rule, limit: limits.floorAreaMaxM2, actual: actual.floorAreaM2, offers: [],
      text: `This ${word} is ${fmtNum(actual.floorAreaM2)} m2. Over ${fmtNum(limits.floorAreaMaxM2)} m2 it needs council approval${rule ? ` (${rule})` : ''}. Check with council.` });
  }
  if (limits.advisoryHeight && isNum(limits.heightMaxM) && isNum(actual.heightM) && actual.heightM > limits.heightMaxM + 0.05) {
    const rule = ruleName(limits.heightRule);
    out.push({ kind: 'approvalHeight', ruleName: rule, limit: limits.heightMaxM, actual: actual.heightM, offers: [],
      text: `This ${word} is ${fmtNum(actual.heightM)} m high. Over ${fmtNum(limits.heightMaxM)} m it needs council approval${rule ? ` (${rule})` : ''}. Check with council.` });
  }
  if (!limits.advisoryHeight && isNum(limits.heightMaxM) && isNum(actual.heightM) && actual.heightM > limits.heightMaxM + 0.05) {
    out.push({ kind: 'height', ruleName: ruleName(limits.heightRule), limit: limits.heightMaxM, actual: actual.heightM, offers: ['smaller'],
      text: `This ${word} is ${fmtNum(actual.heightM)} m high. The height limit is ${fmtNum(limits.heightMaxM)} m (${ruleName(limits.heightRule)}). ${offers}` });
  }
  for (const s of actual.setbackShortM || []) {
    out.push({ kind: 'setback', ruleName: s.ruleName || 'setback for this building type', limit: s.requiredM ?? null, actual: s.shortByM, offers: ['spot'],
      text: `This ${word} is ${s.shortByM.toFixed(2)} m inside the ${s.side} setback${s.requiredM != null ? ` of ${fmtNum(s.requiredM)} m` : ''}${s.ruleName ? ` (${s.ruleName})` : ''}. ${offers}` });
  }
  return out;
}

/** The lines the PDF plan set carries: the limit, its source, the popups' guidance and a "limit not met" note per breach. */
export function planSetNotes(limits, checks = []) {
  if (!limits) return { limitLine: '', sourceLine: '', notes: [] };
  const notes = [];
  for (const c of checks) notes.push(/^approval/.test(c.kind) ? c.text : `Limit not met: ${c.text.replace(/ Choose a smaller design, or move it to the spot that fits\.$/, '')}`);
  if (limits.flagged) notes.push(GUIDANCE_POPUP);
  if (limits.under450) notes.push(UNDER_450_POPUP);
  return { limitLine: limits.label || '', sourceLine: limits.ruleSourceText || '', notes };
}

/**
 * The limits as a schedule: one row per limit the rule set holds, each with the figure, the measured value and Met or Not met.
 * [{ key, label, limitText, measuredText, met: true | false | null, resultText, source }]. met is null when it cannot be measured yet
 * (no main house to measure the distance from). Used by the Check step and the PDF schedule (the figure is always shown, never only the rule name).
 */
export function limitRows(limits, actual = {}) {
  if (!limits) return [];
  const rows = [];
  const word = typeWord(limits.buildingType);
  const row = (key, label, limitText, measured, unit, met, rule) => {
    const measuredText = isNum(measured) ? `${fmtNum(measured)} ${unit}` : 'not measured';
    const resultText = met === true ? 'Met' : met === false ? 'Not met' : 'Not checked';
    rows.push({ key, label, limitText, measuredText, met, resultText, source: rule ? sourceText(rule) : '' });
  };
  if (isNum(limits.floorAreaMaxM2)) {
    const adv = limits.advisoryFloorArea;
    const rule = limits.floorAreaRule || null;
    row('floorArea', adv ? 'Floor area without approval' : 'Floor area', `not more than ${fmtNum(limits.floorAreaMaxM2)} m2`, actual.floorAreaM2, 'm2',
      isNum(actual.floorAreaM2) ? actual.floorAreaM2 <= limits.floorAreaMaxM2 + 0.05 : null, rule);
    if (!rule && limits.floorAreaDefault) rows[rows.length - 1].source = `Default limit, no confirmed council figure. Check with council`;
  }
  if (isNum(limits.maxDistanceFromHouseM)) {
    row('distance', `Distance of the ${word} from the house`, `not more than ${fmtNum(limits.maxDistanceFromHouseM)} m`, actual.distanceFromHouseM, 'm',
      isNum(actual.distanceFromHouseM) ? actual.distanceFromHouseM <= limits.maxDistanceFromHouseM + 0.05 : null, limits.distanceRule);
  }
  if (isNum(limits.lotAreaMinM2)) {
    row('lot', 'Lot area', `at least ${fmtNum(limits.lotAreaMinM2)} m2`, actual.lotAreaM2, 'm2', isNum(actual.lotAreaM2) ? actual.lotAreaM2 >= limits.lotAreaMinM2 : null, limits.lotRule);
  }
  if (isNum(limits.heightMaxM)) {
    row('height', 'Height', `not more than ${fmtNum(limits.heightMaxM)} m`, actual.heightM, 'm', isNum(actual.heightM) ? actual.heightM <= limits.heightMaxM + 0.05 : null, limits.heightRule);
  }
  return rows;
}

/** One plain line per limit row: "Distance of the granny flat from the house: 12.4 m, limit not more than 20 m. Met." */
export const limitRowLine = (r) => `${r.label}: ${r.measuredText}, limit ${r.limitText}. ${r.resultText}.`;
