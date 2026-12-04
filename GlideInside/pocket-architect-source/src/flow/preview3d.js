// A 3D preview with orbit for the Check it step: a second viewer on the same project, in its own element. WebGL missing: a plain note.
import { h } from '../ui/dom.js';
import { isPhoneMode } from '../phone/mode.js';

export const SNAP_TIMEOUT_MS = 4000;
/** Await `p` for at most `ms`; the answer is then undefined. */
export function within(p, ms) { return Promise.race([Promise.resolve(p).catch(() => undefined), new Promise((r) => setTimeout(r, ms))]); }

export async function mount3dPreview(host, store, catalogue) {
  host.replaceChildren(h('div', { class: 'gf-empty', dataset: { ps: 'flow-3d-loading' } }, 'Loading the 3D view'));
  try {
    const m = await import('../viewer3d/viewer.js');
    host.replaceChildren();
    const v = m.createViewer3D(host, store, { catalogue });
    if (v.unavailable) return v;
    v.setMode?.('orbit');
    v.setActive?.(true);
    // Never wait on the framing: a snap that does not settle left the pane grey (live 01/12/2026). It is bounded, and the viewer is told its pane size again once laid out.
    try { await Promise.race([v.snapToRoom?.('aerial', { duration: 0.01, site: true }), new Promise((r) => setTimeout(r, SNAP_TIMEOUT_MS))]); } catch { /* the viewer keeps its own framing */ }
    try { requestAnimationFrame(() => window.dispatchEvent(new Event('resize'))); } catch { /* no window */ }
    host.append(h('div', { class: 'gf-note', style: { position: 'absolute', left: '10px', bottom: '6px', top: 'auto', right: 'auto', margin: '0', color: '#fff', background: 'rgba(18,38,58,.78)', padding: '2px 8px', borderRadius: '999px', fontSize: '12px', pointerEvents: 'none' } }, isPhoneMode() ? 'Drag to orbit. Pinch to zoom.' : 'Drag to orbit, scroll to zoom'));
    return v;
  } catch (e) {
    console.warn('[flow] 3D preview unavailable', e);
    host.replaceChildren(h('div', { class: 'gf-empty' }, 'The 3D preview could not be loaded. The editor still has the 3D view.'));
    return null;
  }
}
