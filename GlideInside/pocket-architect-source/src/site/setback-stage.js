// The setback stage: once the person has confirmed the street frontage, work out the indicative setbacks and the buildable
// envelope for the lot and keep them current as the design changes. Results go on site.lot.setbacks and site.lot.envelope
// (docs/SITE_LOOKUP.md). They are derived data: they are written without an undo step and recomputed after undo or a design change.

import { commonPropertyInfo } from './common-property.js';
import { defaultEnvelope } from './default-setbacks.js';
import { siteLotSetbacks } from './setbacks.js';
import { loadRuleSet } from './setback-data.js';
import { computeCommercialSetbacks } from '../commercial/setbacks.js';
import { effectiveClass } from '../commercial/zones.js';
import { customRulesOn, CUSTOM_BASIS } from './custom-rules.js';
import { classifyEdges, buildEnvelope } from './setbacks.js';
import { addressedFrontEdge } from './frontage.js';
import { buildingTypeOf } from './building-type-of.js';

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const r2 = (v) => Math.round(v * 100) / 100;

// Bounding box of a level's walls, plan mm.
function wallBox(level) {
  const xs = [];
  const ys = [];
  for (const w of level.walls || []) xs.push(w.a.x, w.b.x), ys.push(w.a.y, w.b.y);
  if (!xs.length) return null;
  return { w: Math.max(...xs) - Math.min(...xs), d: Math.max(...ys) - Math.min(...ys) };
}

/**
 * What the design says about itself: storeys, top of wall height and an estimated overall height (top of wall plus the roof rise).
 * Returns { storeys, wallHeightM, buildingHeightM, roofNote } or null when nothing is drawn yet.
 */
export function designHeights(project) {
  const levels = (project.levels || []).filter((l) => (l.walls || []).length);
  if (!levels.length) return null;
  const top = levels.reduce((a, b) => ((b.elevation || 0) > (a.elevation || 0) ? b : a));
  const wallMm = (top.elevation || 0) + (top.height || 2550);
  const box = wallBox(top);
  const roof = top.roof || {};
  let riseMm = 0;
  if (box && roof.enabled !== false && roof.type !== 'flat') {
    const span = Math.min(box.w, box.d);
    const tan = Math.tan(((num(roof.pitch) ?? 22.5) * Math.PI) / 180);
    riseMm = roof.type === 'skillion' ? span * tan : (span / 2) * tan;
  }
  return { storeys: levels.length, wallHeightM: r2(wallMm / 1000), buildingHeightM: r2((wallMm + riseMm) / 1000), roofNote: 'estimated from the drawn roof' };
}

/** The inputs used: the design's own values, replaced field by field by anything the person typed in lot.setbackInputs. */
export function setbackInputsFor(project, lot) {
  const auto = designHeights(project) || {};
  const ov = lot.setbackInputs || {};
  const pick = (k) => (num(ov[k]) != null ? { value: ov[k], auto: false } : { value: auto[k] ?? null, auto: true });
  const storeys = pick('storeys');
  const wall = pick('wallHeightM');
  const height = pick('buildingHeightM');
  return {
    storeys: storeys.value, wallHeightM: wall.value, buildingHeightM: height.value, streetType: ov.streetType || null,
    buildingType: buildingTypeOf(project),
    auto: { storeys: storeys.auto, wallHeightM: wall.auto, buildingHeightM: height.auto },
    // Commercial mode uses its own rule path (never the housing fallbacks); the key follows the mode and the zone class in use.
    mode: project.mode === 'commercial' ? `commercial:${effectiveClass(project) || ''}` : null,
  };
}

// Change key: when this is the same, the stored setbacks are still right.
export function setbackKey(lot, inputs) {
  return JSON.stringify([lot.origin?.e, lot.origin?.n, lot.lotLabel, lot.lga, lot.state, lot.zoning?.code || null, lot.frontEdges || [], addressedFrontEdge(lot), !!lot.frontageConfirmed,
    inputs.storeys, inputs.wallHeightM, inputs.buildingHeightM, inputs.streetType, lot.boundary?.length || 0, inputs.mode, inputs.buildingType || 'dwelling', lot.zoning?.name || null,
    customRulesOn(lot) ? ['front', 'secondaryFront', 'side', 'rear'].map((k) => lot.customRules[k]) : null]);
}

/** Setbacks from the person's own values (custom rules): no council lookup. Housing mode only; commercial has its own path. */
export function customSetbacks(lot) {
  const c = lot.customRules;
  const kinds = classifyEdges(lot.boundary, lot.frontEdges || [], null, addressedFrontEdge(lot));
  const slot = (v) => (Number.isFinite(v) ? { minM: v, basis: CUSTOM_BASIS, flag: 'user_rule' } : null);
  const picked = { basis: CUSTOM_BASIS, state: lot.state || '', council: null, source: { kind: 'custom', name: 'Custom rules' }, front: slot(c.front), secondaryFront: slot(c.secondaryFront), side: slot(c.side), rear: slot(c.rear),
    sources: { front: 'custom', secondaryFront: 'custom', side: 'custom', rear: 'custom' }, flag: 'user_rule', flagReason: 'Setbacks are the values you entered, check them against the local rule', warnings: [], ruleIds: [], edgeKinds: kinds };
  if (!lot.cornerLot && !kinds.includes('secondaryFront')) picked.secondaryFront = null;
  return { setbacks: picked, envelope: buildEnvelope(lot.boundary, lot.frontEdges || [], picked, { primaryEdge: addressedFrontEdge(lot) }), attempts: [{ basis: picked.basis, reason: 'used' }] };
}

/** Compute for one lot. Returns { setbacks, envelope, attempts, key, error? }. Never throws. */
export const SETBACK_TIMEOUT_MS = 20000;
/** computeSetbacks with a hard stop: past `timeoutMs` the answer is an error result (setbacks null), never a wait that does not end. */
export async function computeSetbacks(project, lot, opts = {}) {
  const { timeoutMs = SETBACK_TIMEOUT_MS } = opts;
  let timer = 0;
  const late = new Promise((r) => { timer = setTimeout(() => r({ setbacks: null, envelope: null, attempts: [{ basis: null, reason: 'The council rules took too long to load.' }], key: setbackKey(lot, setbackInputsFor(project, lot)), error: 'timeout' }), timeoutMs); });
  try { return await Promise.race([computeSetbacksNow(project, lot, opts), late]); } finally { clearTimeout(timer); }
}

async function computeSetbacksNow(project, lot, { fetchImpl = null, base = null } = {}) {
  const inputs = setbackInputsFor(project, lot);
  const key = setbackKey(lot, inputs);
  if (customRulesOn(lot) && project.mode !== 'commercial') {
    try {
      const r = customSetbacks(lot);
      return { setbacks: { ...r.setbacks, designInputs: null }, envelope: r.envelope, attempts: r.attempts, key };
    } catch (e) {
      return { setbacks: null, envelope: null, attempts: [{ basis: null, reason: e?.message || 'The setbacks could not be worked out.' }], key, error: e?.message || 'failed' };
    }
  }
  if (project.mode === 'commercial') {
    try {
      const r = await computeCommercialSetbacks(project, lot, { fetchImpl, base });
      return { setbacks: r.setbacks ? { ...r.setbacks, designInputs: null } : null, envelope: r.envelope, attempts: r.attempts || [], key, councilNotFound: r.councilNotFound };
    } catch (e) {
      return { setbacks: null, envelope: null, attempts: [{ basis: null, reason: e?.message || 'Setback data could not be loaded.' }], key, error: e?.message || 'failed' };
    }
  }
  try {
    const buildingType = inputs.buildingType || 'dwelling';
    const ruleSet = await loadRuleSet(lot, { fetchImpl, base, buildingType });
    const design = { storeys: inputs.storeys ?? undefined, wallHeightM: inputs.wallHeightM ?? undefined, buildingHeightM: inputs.buildingHeightM ?? undefined, buildingType };
    if (inputs.streetType) design.streetType = inputs.streetType;
    const r = siteLotSetbacks(lot, ruleSet, design);
    const setbacks = r.setbacks ? { ...r.setbacks, designInputs: { storeys: inputs.storeys, wallHeightM: inputs.wallHeightM, buildingHeightM: inputs.buildingHeightM, streetType: inputs.streetType, auto: inputs.auto } } : null;
    return { setbacks, envelope: r.envelope, attempts: r.attempts || [], key, councilNotFound: ruleSet.councilNotFound || null, limits: r.limits || null };
  } catch (e) {
    return { setbacks: null, envelope: null, attempts: [{ basis: null, reason: e?.message || 'Setback data could not be loaded.' }], key, error: e?.message || 'failed' };
  }
}


/**
 * Write a setback result onto a lot object (the one place this is done: the stage and the export both use it, so the panel and the PDF read the
 * same resolved setbacks). A default indicative envelope (no council rule loaded, see site/default-setbacks.js) stays while there are still no setbacks.
 */
export function applySetbackResult(lot, { setbacks, envelope, key, attempts, error = null, limits = null }) {
  const keepDefault = !setbacks && lot.setbacksDefault && key != null && Array.isArray(lot.envelope);
  // A failed or timed out lookup falls back to the default indicative envelope (6 m front, 0.9 m sides, 3 m rear), labelled as not confirmed.
  const fallback = !setbacks && !keepDefault && error && !(Array.isArray(envelope) && envelope.length >= 3) ? defaultEnvelope(lot) : null;
  lot.setbacksDefault = keepDefault || !!fallback;
  lot.setbacks = setbacks;
  lot.typeLimits = limits; // granny flat and shed limits (building-type.js), kept even when no setbacks could be worked out
  if (fallback) lot.envelope = fallback;
  else if (!keepDefault) lot.envelope = envelope;
  lot.setbacksKey = key;
  lot.setbacksStatus = setbacks ? 'ok' : error ? 'error' : 'none';
  lot.setbacksAttempts = setbacks ? [] : (attempts || []).map((a) => ({ basis: a.basis || null, reason: String(a.reason || '').slice(0, 400) }));
  return lot;
}

/**
 * The project with its setbacks resolved, for an export or preview: waits for the council rules when the lot has none yet (or they are stale for the
 * current design), so the PDF never says "no rule loaded" while the panel, a moment later, says the house meets them. Never throws, never mutates
 * `project`; returns it unchanged when there is nothing to resolve.
 */
export async function ensureSetbacksResolved(project, { fetchImpl = null, base = null, timeoutMs = SETBACK_TIMEOUT_MS } = {}) {
  try {
    const lot = project?.site?.lot;
    if (!lot || commonPropertyInfo(lot) || project.mode === 'commercial') return project;
    if (!lot.frontageConfirmed || !(lot.frontEdges || []).length) return project;
    if (customRulesOn(lot) || (lot.source === 'builder' && (lot.setbacks || lot.envelope))) return project;
    const key = setbackKey(lot, setbackInputsFor(project, lot));
    if (lot.setbacks && lot.setbacksKey === key) return project; // already resolved for this design
    // Already looked up for this design with no rule (none, or failed and on the default envelope): the panel shows the same, so the export does not
    // wait again (a council lookup that timed out would otherwise hold every export for the full timeout).
    if (!lot.setbacks && lot.setbacksKey === key && (lot.setbacksStatus === 'none' || lot.setbacksStatus === 'error')) return project;
    const res = await computeSetbacks(project, lot, { fetchImpl, base, timeoutMs });
    const next = applySetbackResult({ ...lot }, { setbacks: res.setbacks, envelope: res.envelope, key: res.key, attempts: res.attempts, error: res.error || (res.councilNotFound ? `council not found: ${res.councilNotFound}` : null), limits: res.limits || null });
    return { ...project, site: { ...project.site, lot: next } };
  } catch { return project; }
}

/**
 * Keep site.lot.setbacks current. Call once with the store. Recomputes (debounced) whenever the frontage, the lot, the design heights or
 * the typed inputs change, and after undo or redo. Returns { refresh, dispose }.
 */
export function attachSetbacks(store, { fetchImpl = null, base = null, delayMs = 250 } = {}) {
  let timer = null;
  let seq = 0;
  let disposed = false;

  async function run() {
    timer = null;
    const lot = store.project.site?.lot;
    if (lot && commonPropertyInfo(lot)) { // shared common property: house setbacks do not apply, and no default envelope is drawn
      if (lot.setbacks || lot.envelope || lot.setbacksStatus !== 'common-property') { lot.setbacks = null; lot.envelope = null; lot.setbacksDefault = false; lot.setbacksKey = null; lot.setbacksStatus = 'common-property'; lot.setbacksAttempts = []; store.emit('project', { label: 'setbacks' }); }
      return;
    }
    if (lot?.source === 'builder' && (lot.setbacks || lot.envelope)) return; // the builder's own setbacks for this lot are never replaced by the council lookup
    if (!lot || !lot.frontageConfirmed || !(lot.frontEdges || []).length) {
      if (lot && (lot.setbacks || lot.envelope) && !lot.frontageConfirmed) setSilently(null, null, null, []);
      if (lot && lot.setbacksStatus == null) { lot.setbacksStatus = 'needs-frontage'; store.emit('project', { label: 'setbacks' }); } // not "working": it waits for the street frontage
      return;
    }
    const my = ++seq;
    const inputs = setbackInputsFor(store.project, lot);
    const key = setbackKey(lot, inputs);
    if (lot.setbacksKey === key) return;
    const res = await computeSetbacks(store.project, lot, { fetchImpl, base });
    if (disposed || my !== seq) return;
    const cur = store.project.site?.lot;
    if (!cur || setbackKey(cur, setbackInputsFor(store.project, cur)) !== res.key) return; // changed while loading: a newer run follows
    setSilently(res.setbacks, res.envelope, res.key, res.attempts, res.error || (res.councilNotFound ? `council not found: ${res.councilNotFound}` : null), res.limits || null);
  }

  function setSilently(setbacks, envelope, key, attempts, error = null, limits = null) {
    const lot = store.project.site?.lot;
    if (!lot) return;
    applySetbackResult(lot, { setbacks, envelope, key, attempts, error, limits });
    store.emit('project', { label: 'setbacks' });
  }

  const schedule = () => {
    if (disposed) return;
    clearTimeout(timer);
    timer = setTimeout(run, delayMs);
  };
  const off = store.on('project', (e) => { if (e?.label !== 'setbacks') schedule(); });
  schedule();
  return { refresh: schedule, dispose() { disposed = true; clearTimeout(timer); off(); } };
}
