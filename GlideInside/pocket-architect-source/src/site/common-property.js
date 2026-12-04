// Unit and strata complexes. The cadastre returns the shared common property parcel for an address inside a complex (QLD: lot 0 on a BUP,
// GTP or SP; NSW: a strata plan SP parcel, or a building format plan). House setbacks and placement do not apply to it. Pure: no DOM.

export const COMMON_PROPERTY_MESSAGE = 'This address is in a unit or strata complex. The lot shown is shared common property, so setbacks and placement do not apply. Check with the body corporate and council.';

const plan = (lot) => String(lot?.planLabel || lot?.plan || '').toUpperCase().trim();
const num = (lot) => String(lot?.lotNumber ?? lot?.lot ?? '').toUpperCase().trim();

/**
 * commonPropertyInfo(lot) -> { kind, plan, message } or null.
 * kind: 'qld-common' (lot 0, or plan type BUP or GTP in QLD, or SP with lot 0), 'nsw-strata' (strata plan SP, or building format plan),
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
    if (planType === 'SP' || planType === 'BFP' || /BUILDING FORMAT/.test(p)) return info('nsw-strata');
    if (n === 'CP' || /\bCP\b/.test(label)) return info('nsw-strata');
    return null;
  }
  if (state === 'QLD' || !state) {
    if (lotZero && (planType === 'BUP' || planType === 'GTP' || planType === 'SP' || !planType)) return info('qld-common');
    if (planType === 'BUP' || planType === 'GTP') return n && !lotZero && n !== 'CP' ? null : info('qld-common'); // a numbered unit lot on a BUP is not common property
    if (n === 'CP') return info('qld-common');
  }
  return null;
}

export const isCommonProperty = (lot) => !!(lot?.commonProperty && lot.commonProperty !== false) || !!commonPropertyInfo(lot);
