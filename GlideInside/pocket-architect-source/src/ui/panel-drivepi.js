// The Driveway PIs panel (right panel while the tool is armed): what the tool does, the selected PI, the bend radius, delete and Reset to auto.

import { h, clear } from './dom.js';
import { button } from './panel-forms.js';
import { setTool } from './toolstate.js';
import { driveEditState, driveEditBlock } from '../site/drivepi.js';
import { drivewaysOff, setDrivewaysOff } from '../site/driveway-switch.js';

/** The Driveway switch (default ON): off removes the driveway and crossover from the plan, 3D, plan sets, quantities and cost. data-ps drive-switch. */
export function driveSwitch(ctx, { onChange = null } = {}) {
  const { store } = ctx;
  const input = h('input', { type: 'checkbox', role: 'switch', checked: !drivewaysOff(store.project), dataset: { ps: 'drive-switch' }, 'aria-label': 'Driveway' });
  input.checked = !drivewaysOff(store.project);
  input.addEventListener('change', () => { store.apply(input.checked ? 'Driveway on' : 'Driveway off', (p) => { setDrivewaysOff(p, !input.checked); }); onChange?.(input.checked); });
  const el = h('label', { class: 'ps-check', style: { display: 'flex', gap: '6px', alignItems: 'center' }, title: 'Off: no driveway or crossover on the plan, in 3D, on the plan sets, in site coverage or in the cost. Use it when a shed uses the existing driveway, or the client does not want one.' }, input, h('strong', null, 'Driveway'), h('span', { class: 'ps-hint', style: { margin: 0 } }, 'on / off'));
  return { el, input, refresh: () => { input.checked = !drivewaysOff(store.project); } };
}
import { DRIVEPI_HINT } from '../editor2d/drivepi-controller.js';

const RADII = [3, 6, 10];
const m1 = (v) => `${(Math.round(v * 10) / 10).toFixed(1)} m`;

export function drivePIPanel(ctx) {
  const { store, editor } = ctx;
  const root = h('div', { class: 'ps-form ps-drivepi-panel', dataset: { ps: 'drivepi-panel' } });
  const ctl = () => editor?.drivepi || null;

  function render() {
    clear(root);
    const st = driveEditState(store.project);
    root.append(h('div', { class: 'ps-sel-title' }, h('strong', null, 'Driveway PIs')));
    root.append(h('div', { class: 'ps-sec' }, driveSwitch(ctx, { onChange: () => render() }).el));
    if (!st.ok) {
      root.append(h('p', { class: 'ps-hint', dataset: { ps: 'drivepi-block' } }, driveEditBlock(st)));
      if (st.canDraw) root.append(h('div', { class: 'ps-sec' }, h('div', { class: 'ps-row', style: { gap: '6px', flexWrap: 'wrap' } },
        button('Finish driveway', () => { ctl()?.finishDrawing(); render(); }, { title: 'Finish at the last point you clicked (or double click, or press Enter).', dataset: { ps: 'drivepi-finish' } }))));
      return;
    }
    root.append(h('div', { class: 'ps-sec' },
      h('div', { class: 'ps-sec-title' }, st.drawn ? 'Drawn driveway' : st.edited ? 'Edited driveway' : 'Automatic driveway'),
      h('p', { class: 'ps-hint', style: { margin: 0 } }, `${m1(st.d.lengthMm / 1000)} long, ${m1(st.d.widthMm / 1000)} wide, ${st.pis.length} PI${st.pis.length === 1 ? '' : 's'}.${st.drawn ? ' Drawn by you; it stays attached to the building.' : ''}`)));
    root.append(h('div', { class: 'ps-sec' },
      h('div', { class: 'ps-row', style: { gap: '6px', flexWrap: 'wrap' } },
        button('Delete PI', () => { ctl()?.deleteSelected(); render(); }, { title: 'Delete the selected PI (Delete or Backspace). A right click on a PI does the same.', dataset: { ps: 'drivepi-delete' } }),
        ...(st.drawn
          ? [button('Delete driveway', () => { ctl()?.deleteDriveway(); render(); }, { title: 'Remove this drawn driveway. You can draw another one.', dataset: { ps: 'drivepi-delete-driveway' } })]
          : [button('Reset to auto', () => { ctl()?.reset(); render(); }, { title: 'Drop your changes and bring the automatic driveway route back. The garage door and kerb ends stay attached either way.', dataset: { ps: 'drivepi-reset' } })]))));
    const radius = h('div', { class: 'ps-chips', role: 'group', 'aria-label': 'Bend radius', dataset: { ps: 'drivepi-radius' } });
    for (const r of RADII) radius.append(h('button', { class: 'ps-chip', type: 'button', 'aria-pressed': String(Math.abs((st.radiusM || 6) - r) < 0.01 && st.edited), dataset: { value: r }, onclick: () => { ctl()?.setRadius(r); render(); } }, `${r} m`));
    root.append(h('div', { class: 'ps-sec' }, h('div', { class: 'ps-sec-title' }, 'Bend radius at every PI'), radius));
    root.append(h('p', { class: 'ps-hint', dataset: { ps: 'drivepi-hint' } }, DRIVEPI_HINT));
  }

  render();
  return { el: root, refresh: render, key: 'tool:drivepi' };
}

/** A small card for the Site panel: opens the tool, or resets to auto. */
export function driveSiteCard(ctx) {
  const { store } = ctx;
  return h('div', { class: 'ps-sec', dataset: { ps: 'drivepi-site-card' } },
    h('div', { class: 'ps-sec-title' }, 'Driveway'),
    driveSwitch(ctx).el,
    h('div', { class: 'ps-row', style: { gap: '6px', flexWrap: 'wrap' } },
      button('Edit driveway PIs', () => setTool(store, 'drivepi'), { title: 'Add, move or delete the bend points (PIs) of the driveway. The garage door and kerb ends stay attached.' }),
      button('Reset to auto', () => { if (store.project.site?.driveway) store.apply('Reset driveway to auto', (p) => { delete p.site.driveway; }); }, { title: 'Drop your changes and bring the automatic driveway route back.' })));
}
