// Plain text for where the setbacks came from, shared by the Check step, the lot card and the PDF so they read the same. Pure, no DOM.
//   setbackMode(lot)            'council' (a rule set is loaded) | 'default' (only the default indicative envelope) | 'envelope' (an envelope with no rule set) | 'none'
//   ruleSetLine(lot)            "Rule set: Bundaberg, QDC MP1.2 (default). Source name (edition)." built from non-empty parts only
//   sideSource(lot, kind, src)  the source of one side's setback: the clause, else the rule set basis, else the State default; never blank
//   joinParts(parts, sep)       non-empty parts only; empty brackets are never printed

import { DEFAULT_SETBACKS } from './default-setbacks.js';

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const slotM = (v) => (isNum(v) ? v : isNum(v?.minM) ? v.minM : null);
const str = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();

/** Non-empty parts joined; an empty string, null or "()" never appears in the result. */
export const joinParts = (parts, sep = ', ') => parts.map(str).filter((p) => p && !/^\(\s*\)$/.test(p)).join(sep);
/** Remove "()" and tidy the spaces and commas it leaves. */
export const noEmptyBrackets = (t) => String(t ?? '').replace(/\s*\(\s*\)/g, '').replace(/\s+,/g, ',').replace(/\s{2,}/g, ' ').trim();

export function setbackMode(lot) {
  const sb = lot?.setbacks;
  if (sb && ['front', 'side', 'rear', 'secondaryFront'].some((k) => slotM(sb[k]) != null)) return 'council';
  if (lot?.setbacksDefault) return 'default'; // council rules could not be loaded: the default indicative envelope stands in
  if (Array.isArray(lot?.envelope) && lot.envelope.length >= 3) return 'envelope'; // an envelope given with no rule set (a design's own envelope)
  return 'none';
}

const titleCase = (t) => str(t).toLowerCase().replace(/\b([a-z])/g, (m) => m.toUpperCase());

/** The council name for the rule set line: the rule set's council, else the LGA of the lot, else ''. Never blank text such as "null". */
export function councilNameOf(lot) {
  const c = str(lot?.setbacks?.council);
  if (c && !/^(null|undefined)$/i.test(c)) return c;
  const l = str(lot?.lga);
  return l && !/^(null|undefined)$/i.test(l) ? titleCase(l) : '';
}

export function stateDefaultSource(lot) {
  const st = String(lot?.state || lot?.setbacks?.state || '').toUpperCase();
  const sz = Number(lot?.areaM2);
  if (st === 'QLD') return Number.isFinite(sz) && sz >= 450 ? 'QDC MP1.2 (State default, council planning scheme may vary)' : Number.isFinite(sz) && sz > 0 ? 'QDC MP1.1 (State default, council planning scheme may vary)' : 'QDC MP1.1 and MP1.2 (State default, council planning scheme may vary)';
  if (st === 'NSW') return 'Codes SEPP Housing Code (State default)';
  return 'Default indicative setback';
}

/** One line: "Rule set: Council, basis. Source name (edition)." Empty parts and empty brackets are left out. */
export function ruleSetLine(lot) {
  const sb = lot?.setbacks;
  if (!sb) return '';
  const first = joinParts([councilNameOf(lot), sb.basis]);
  const src = sb.source || {};
  const name = /^[A-Z]{2,3}$/.test(str(src.name)) ? '' : str(src.name); // "QLD" alone is not a source name
  const edition = str(src.edition);
  const second = name ? `${name}${edition ? ` (${edition})` : ''}` : edition;
  const line = joinParts([first ? `Rule set: ${first}` : '', second], '. ');
  return line ? line.replace(/\.?$/, '.') : '';
}

/** The source of one side's setback (front, side, rear, secondaryFront). Never blank. src: the row's own source text when it has one. */
export function sideSource(lot, kind, src = '') {
  const own = str(src);
  if (own) return own;
  const sb = lot?.setbacks;
  const slot = sb && typeof sb[kind] === 'object' ? sb[kind] : null;
  const clause = str(slot?.clause);
  const basis = str(slot?.basis || slot?.dcp || sb?.basis);
  if (clause || basis) return joinParts([basis || stateDefaultSource(lot), clause ? `cl ${clause.replace(/^cl\.?\s+/i, '')}` : ''], ' ');
  const sname = str(sb?.source?.name);
  if (sname && !/^[A-Z]{2,3}$/.test(sname)) return sname;
  return stateDefaultSource(lot);
}

/** The default indicative setback for a side, when only the default envelope is in use. */
export const defaultSetbackM = (kind) => DEFAULT_SETBACKS[kind] ?? null;
export const DEFAULT_ENVELOPE_TEXT = 'No council rule is loaded for this lot. A default indicative envelope is used (6 m front, 0.9 m side, 3 m rear). Check with council.';

/** Why no rule set is loaded, in plain words, from the setback attempts ('' when unknown). */
export function missingInputHint(lot) {
  const reasons = (lot?.setbacksAttempts || []).map((a) => String(a?.reason || '')).join(' ');
  if (/streetType/.test(reasons)) return 'The street type is not chosen for this lot, so the Queensland setbacks could not be worked out.';
  if (/buildingHeightM|storeys|wallHeightM/.test(reasons)) return 'The building height is not known yet, so the setbacks could not be worked out.';
  return '';
}
