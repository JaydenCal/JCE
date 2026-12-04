// The popups for a granny flat or shed on the Check step: council guidance, the default floor area, under 450 m2 (NSW), and a limit not met
// with the offer of a smaller design or the spot that fits. Export stays allowed: these warn, they never block.

import { h } from '../ui/dom.js';
import { applyOp } from '../model/ops.js';
import { checkSummary } from './res-logic.js';

/** The popup list for the project now: [{ id, text, offers? }] (empty for a house). Pure, for tests. */
export function typePopupsOf(project) {
  const s = checkSummary(project);
  return s && s.ok && s.type && s.type.limits ? s.type.popups : [];
}

/**
 * Show the popups not yet shown for this lot and design. `seen` is a Set kept by the caller; `ctx.go(n)` moves to a flow step (2 = choose a home).
 * Returns a promise of the modal handle, or null.
 */
export async function showTypePopups({ store, ctx, seen = new Set() }) {
  const list = typePopupsOf(store.project).filter((p) => !seen.has(`${store.project.site?.lot?.lotLabel || ''}|${store.project.placedHouse?.id || ''}|${p.id}|${p.text}`));
  if (!list.length) return null;
  for (const p of list) seen.add(`${store.project.site?.lot?.lotLabel || ''}|${store.project.placedHouse?.id || ''}|${p.id}|${p.text}`);
  const wantSmaller = list.some((p) => (p.offers || []).includes('smaller'));
  const wantSpot = list.some((p) => (p.offers || []).includes('spot'));
  const { openModal } = await import('../ui/modal.js'); // the modal host touches document at load, so it is loaded only when a popup shows
  return openModal({
    title: 'Check with council',
    body: h('div', { dataset: { ps: 'flow-type-popup' } }, ...list.map((p) => h('p', null, p.text))),
    footer: (close) => h('div', { class: 'gf-row', style: { gap: '8px', justifyContent: 'flex-end', flexWrap: 'wrap' } },
      wantSmaller ? h('button', { class: 'ps-btn', type: 'button', dataset: { ps: 'flow-type-smaller' }, onclick: () => { close('smaller'); ctx?.go?.(2); } }, 'Choose a smaller design') : null,
      wantSpot ? h('button', { class: 'ps-btn', type: 'button', dataset: { ps: 'flow-type-spot' }, onclick: () => { close('spot'); try { store.apply('Move to the spot that fits', (p) => { applyOp(p, 'suggest_site_position', { apply: true }); }); } catch { /* the Check card already says it does not fit */ } } }, 'Move to the spot that fits') : null,
      h('button', { class: 'ps-btn ps-btn--primary', type: 'button', dataset: { ps: 'flow-type-ok' }, onclick: () => close('ok') }, 'OK')),
  });
}
