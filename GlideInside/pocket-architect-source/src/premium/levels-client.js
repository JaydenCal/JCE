// A PDF built in this browser (the development unlock, the lot card plan set) asks the server for the 1 m NSW LiDAR levels at export time, the way a
// server built PDF gets them in applyExportLevels (server/lib/export-levels.js). Never fatal: any failure keeps the 5 m levels, with the reason
// written to the lot's elevationSource so the sheet and the PDF subject say why ("dem-5m (no-keys)").

import { CONFIG } from '../config.js';

const base = () => String(CONFIG.apiBase || '/api').replace(/\/+$/, '');

/** A copy of the project whose lot carries the 1 m levels when the server has them, else the same project with the reason noted. */
export async function withServerLevels(project, { fetchImpl = globalThis.fetch, timeoutMs = 14000 } = {}) {
  const lot = project?.site?.lot;
  if (!lot || lot.state !== 'NSW' || !lot.terrain || typeof fetchImpl !== 'function') return project;
  const note = (reason, text) => ({ ...project, site: { ...project.site, lot: { ...lot, provenance: { ...(lot.provenance || {}), elevation: { ...(lot.provenance?.elevation || {}), elevationSource: { kind: 'dem-5m', reason, note: text } } } } } });
  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
  try {
    const { terrain, origin, state, zone, srid, contourInterval, floorRL, floorRLAuto } = lot;
    const res = await fetchImpl(`${base()}/export-levels`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-gi-request': '1' }, body: JSON.stringify({ lot: { terrain, origin, state, zone, srid, contourInterval, floorRL, floorRLAuto } }), ...(ctl ? { signal: ctl.signal } : {}) });
    if (!res.ok) return note(`levels-http-${res.status}`, `The 1 m levels request answered ${res.status}, 5 m DEM used`);
    const out = await res.json();
    if (out?.status !== 'lidar-1m' || !out.terrain) return note(out?.reason || 'dem-5m', out?.provenance?.elevationSource?.note || '5 m DEM used');
    return { ...project, site: { ...project.site, lot: { ...lot, terrain: out.terrain, contours: out.contours || lot.contours, ...(lot.floorRLAuto !== false && out.floorRL != null ? { floorRL: out.floorRL } : {}), provenance: { ...(lot.provenance || {}), elevation: out.provenance } } } };
  } catch (e) {
    return note(e?.name === 'AbortError' ? 'timeout' : 'network', `The 1 m levels request failed (${e?.name === 'AbortError' ? 'timeout' : 'network'}), 5 m DEM used`);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
