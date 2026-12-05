// Unit and strata complexes. The cadastre returns the shared common property parcel for an address inside a complex (QLD: lot 0 on a BUP,
// GTP or SP; NSW: lot CP on a strata plan, e.g. CP/SP12345, or a building format plan flagged as such). House setbacks and placement do not
// apply to it. A numbered lot on a NSW SP (e.g. 4/SP12345) is an individual strata lot (a unit or townhouse), not common property: it gets
// the gentler STRATA_LOT_MESSAGE (strataLotInfo) and the setback checks still run. Pure: no DOM.
// Server payload (server/lib/site.js): lot.lotNumber ('CP', '0', '4' or ''), lot.planLabel ('SP 12345', 'BUP 70636'), lot.lotLabel ('Lot CP SP 12345').

export const STRATA_LOT_MESSAGE = 'This lot is a strata lot (a unit or townhouse). Setbacks may not apply. Check with the owners corporation and council.';
export const COMMON_PROPERTY_MESSAGE = 'This address is in a unit or strata complex. The lot shown is shared common property, so setbacks and placement do not apply. Check with the owners corporation or body corporate, and council.';

const plan = (lot) => String(lot?.planLabel || lot?.plan || '').toUpperCase().trim();
const num = (lot) => String(lot?.lotNumber ?? lot?.lot ?? '').toUpperCase().trim();

/**
 * commonPropertyInfo(lot) -> { kind, plan, message } or null.
 * kind: 'qld-common' (lot 0, or plan type BUP or GTP in QLD, or SP with lot 0), 'nsw-common' (lot CP on a strata plan, or a building format plan),
 * 'flagged' (the lot data says so). Reads the lot as the client receives it (lotNumber, planLabel, lotLabel, state) or site.lot.
 */
export function commonPropertyInfo(lot) {
  if (!lot) return null;
  const p = plan(lot);
  const n = num(lot);
  const label = String(lot.lotLabel || '').toUpperCase();
  const state = String(lot.state || '').toUpperCase();
  const planType = (p.match(/^([A-Z]{2,4})\s?\d/) || label.match(/\b(BUP|GTP|SP|BFP)\s?\d/) || [])[1] || '';
  const lotZero = n === '0' || n === '00' || /^LOT\s+0\b/.test(label);
  const info = (kind) => ({ kind, plan: p || (label.match(/\b(?:BUP|GTP|SP|BFP)\s?\d+[A-Z]?/) || [''])[0], message: COMMON_PROPERTY_MESSAGE });
  if (lot.commonProperty === true || lot.isCommonProperty === true || /common/i.test(String(lot.lotType || lot.parcelType || ''))) return info('flagged');
  if (state === 'NSW') {
    // Only lot CP is common property. A numbered (or unnumbered) lot on an SP is a strata lot: see strataLotInfo.
    if (n === 'CP' || /^LOT\s+CP\b/.test(label) || /^CP\//.test(String(lot.lotPlan || '').toUpperCase())) return info('nsw-common'); // lotidstring 'CP//SP12345'
    if (planType === 'BFP' || /BUILDING FORMAT/.test(p)) return info('nsw-common');
    return null;
  }
  if (state === 'QLD' || !state) {
    if (lotZero && (planType === 'BUP' || planType === 'GTP' || planType === 'SP' || !planType)) return info('qld-common');
    if (planType === 'BUP' || planType === 'GTP') return n && !lotZero && n !== 'CP' ? null : info('qld-common'); // a numbered unit lot on a BUP is not common property
    if (n === 'CP') return info('qld-common');
  }
  return null;
}

/** strataLotInfo(lot) -> { kind: 'nsw-strata-lot', plan, message } for a NSW lot on a strata plan that is not common property, or null. */
export function strataLotInfo(lot) {
  if (!lot || commonPropertyInfo(lot)) return null;
  if (String(lot.state || '').toUpperCase() !== 'NSW') return null;
  const p = plan(lot);
  const label = String(lot.lotLabel || '').toUpperCase();
  const lp = String(lot.lotPlan || '').toUpperCase(); // lotidstring as the NSW cadastre gives it: '12//SP86886'
  const planType = (p.match(/^([A-Z]{2,4})\s?\d/) || label.match(/\b(SP)\s?\d/) || lp.match(/\/(SP)\s?\d/) || [])[1] || '';
  return planType === 'SP' ? { kind: 'nsw-strata-lot', plan: p || (label.match(/\bSP\s?\d+[A-Z]?/) || lp.match(/SP\s?\d+[A-Z]?/) || [''])[0], message: STRATA_LOT_MESSAGE } : null;
}

export const isCommonProperty = (lot) => !!commonPropertyInfo(lot);

/** The persistent note for a strata lot or shared common property (lot card, Check step, site panel, PDF), or ''. Never only a toast. */
export function lotStrataNote(lot) {
  const cp = commonPropertyInfo(lot);
  if (cp) return cp.message;
  const st = strataLotInfo(lot);
  return st ? st.message : '';
}
