// Client side of the exports. Paid files come from the server (POST /api/export/:type with the bearer token).
// The local path exists only for the development unlock on localhost: it loads the exporters on demand.
// Nothing here imports the exporters statically, so a normal page load never carries them.

import { withoutAerial } from '../site/aerial-pref.js';
import { blobToDataUrl, downloadBlob } from './util.js';
import { ApiError } from './api.js';
import { termsForExport } from '../legal/terms-gate.js';
import { aerialPayload } from './aerial-payload.js';
import { assertExportable, confirmExportWarnings, ExportBlockedError } from './export-gate.js';

export const EXPORT_ITEMS = [
  { type: 'pdf', label: 'PDF plans', hint: 'A3 sheets to scale, with schedules' },
  { type: 'dxf', label: 'DXF drawing', hint: 'Layered, for CAD software' },
  { type: 'glb', label: '3D model (GLB)', hint: 'Blender, Windows 3D Viewer, game engines' },
  { type: 'obj', label: '3D model (OBJ)', hint: 'With materials, in a zip' },
  { type: 'html', label: 'Interactive HTML', hint: 'Plan and 3D model in one file that opens offline' },
];

/** True on localhost only. The development unlock is never honoured anywhere else. */
export function isLocalHost(host = typeof window !== 'undefined' ? window.location?.hostname : '') {
  return ['localhost', '127.0.0.1', '[::1]', '::1'].includes(String(host || '').toLowerCase());
}

export const exportLabel = (type) => EXPORT_ITEMS.find((i) => i.type === type)?.label || type;

/** The project as sent to the server: the tracing underlay (a large image) is not needed for any export. */
export function exportPayload(project) {
  // "Include aerial underlay" (drawing setup, default on): unticked prints the sheets without the picture, everything else as it is.
  const p = project.drawing?.includeAerial === false ? withoutAerial(project) : project;
  return { ...p, site: { ...(p.site || {}), underlay: null } };
}

const DEFAULT_JSPDF = new URL('../../vendor/jspdf/dist/jspdf.umd.min.js', import.meta.url).href;
let jspdfLoading = null;
const jspdfUrl = () => (typeof window !== 'undefined' && window.__PS_JSPDF__) || DEFAULT_JSPDF; // set by the page when jsPDF is a sibling file (tools/build-single.mjs)

/** Inject the jsPDF UMD build once and resolve the jsPDF class (window.jspdf.jsPDF). */
export function loadJsPDF(src = jspdfUrl()) {
  if (window.jspdf?.jsPDF) return Promise.resolve(window.jspdf.jsPDF);
  if (!jspdfLoading) {
    jspdfLoading = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = src;
      script.async = true;
      script.onload = () => (window.jspdf?.jsPDF ? resolve(window.jspdf.jsPDF) : reject(new Error('jsPDF loaded but did not register.')));
      script.onerror = () => reject(new Error('jsPDF could not be loaded.'));
      document.head.append(script);
    }).catch((e) => {
      jspdfLoading = null;
      throw e;
    });
  }
  return jspdfLoading;
}

/**
 * A PNG of the 3D model for the PDF cover, as a data URL, or null. Uses the viewer when one exists; never creates one
 * that is not already there unless the host offers getViewer.ensure(). Any failure just means no cover image.
 */
export async function coverImage(getViewer, { width = 1280, height = 800, maxChars = 1_500_000, timeoutMs = 5000 } = {}) {
  try {
    let viewer = getViewer?.() || null;
    if (!viewer && typeof getViewer?.ensure === 'function') {
      viewer = await Promise.race([getViewer.ensure(), new Promise((r) => setTimeout(() => r(null), timeoutMs))]);
    }
    if (!viewer || typeof viewer.snapshot !== 'function') return null;
    const blob = await Promise.race([viewer.snapshot({ width, height }), new Promise((r) => setTimeout(() => r(null), timeoutMs))]);
    const url = await blobToDataUrl(blob);
    return url && url.length <= maxChars ? url : null;
  } catch {
    return null;
  }
}

/** Build a file in this browser (development unlock only). Returns { blob, filename }. */
export async function buildLocal(type, project, { config, catalogue, image = null, jspdfUrl, watermark = false, terms = null, onSheet, onStage } = {}) {
  const { buildExport } = await import('./exporters/index.js');
  const file = await buildExport(type, project, {
    config,
    catalogue,
    image,
    watermark: watermark === true,
    terms,
    onSheet,
    onStage,
    loadJsPDF: type === 'pdf' ? () => loadJsPDF(jspdfUrl) : undefined,
  });
  return { blob: new Blob([file.bytes], { type: file.mime }), filename: file.filename };
}

/**
 * Produce one export and save it. Resolves { filename, bytes, source: 'server' | 'local' }.
 * options: { api, token, devUnlock, config, catalogue, getViewer, save }
 * `save(blob, filename)` defaults to a browser download and can be replaced in tests.
 */
export async function runExport(type, project, { api, token, devUnlock = false, config, catalogue, getViewer = null, save = downloadBlob, portalServer = false, watermark = false, terms = null, onStage = null, confirmWarnings = confirmExportWarnings } = {}) {
  // Not entitled at all: say so first (no point asking about the lot or setbacks for a file that cannot be made here).
  if (!(portalServer && api?.portalExportFile) && !token && !devUnlock) throw new ApiError('NOT_ENTITLED', project?.mode === 'commercial' ? 'A Commercial Developer subscription is needed for exports.' : 'Your details are needed first, then exports are free.');
  // The one gate for every plan set export path: no lot or a building over the boundary stops here (ExportBlockedError); setbacks not met ask first.
  // The council setbacks load asynchronously: wait for them, so the plan set reads the same resolved setbacks as the panel (a PDF that says
  // "no rule loaded" while the panel says the house meets the setbacks was exported before they arrived).
  project = await import('../site/setback-stage.js').then((m) => m.ensureSetbacksResolved(project)).catch(() => project);
  const gate = assertExportable(project, type);
  if (gate.warnings.length && !(await confirmWarnings(gate.warnings))) throw new ExportBlockedError('The export was cancelled.', 'EXPORT_CANCELLED');
  const stage = (t) => { try { onStage?.(t); } catch { /* progress is only a label */ } };
  stage('Taking the 3D picture');
  const image = type === 'pdf' ? await coverImage(getViewer) : null;
  stage('Gathering the site aerial');
  // The server cannot read this browser's stored aerial: send it with the PDF request so every site sheet prints on it (src/premium/aerial-payload.js).
  const aerial = type === 'pdf' && (portalServer || token) ? await aerialPayload(project).catch(() => null) : null;
  // The server has no WebGL: a residential, commercial or outbuilding plan set built there gets the 3D renders from this browser, drawn offscreen from the app's 3D scene.
  const views3d = type === 'pdf' && (portalServer || token) ? await import('./exporters/planset/views3d.js').then((m) => m.renderSetViews(project, { catalogue })).catch(() => null) : null;
  let file;
  let source;
  stage('Building the file. Large plan sets can take up to a minute');
  if (portalServer && api?.portalExportFile) {
    // Free trial builder login: the server builds the file and decides the watermark from the account state.
    const body = { project: exportPayload(project) };
    if (image) body.image = image;
    if (aerial) body.aerial = aerial;
    if (views3d) body.views3d = views3d;
    file = await api.portalExportFile(type, body, `${project.name || 'design'}.${type}`);
    source = 'server';
  } else if (token) {
    // A Plan Pack token (bought, restored or the local development grant) always uses the server.
    const body = { project: exportPayload(project) };
    if (image) body.image = image;
    if (aerial) body.aerial = aerial;
    if (views3d) body.views3d = views3d;
    file = await api.exportFile(token, type, body, `${project.name || 'design'}.${type}`);
    source = 'server';
  } else if (devUnlock) {
    // Localhost with ?dev and no token: build in this browser so the exporters can be tried without a server.
    const levelled = type === 'pdf' ? await import('./levels-client.js').then((m) => m.withServerLevels(project)).catch(() => project) : project; // 1 m LiDAR levels, as the server build has them
    // Progress per sheet and a turn for the page between sheets, as the preview has (src/premium/pdf-preview.js): the tab stays alive while the set is drawn.
    const onSheet = async ({ n, total, phase }) => { stage(phase === 'prepare' ? 'Preparing the site images' : `Drawing sheet ${n} of ${total}`); await new Promise((r) => setTimeout(r, 0)); };
    file = await buildLocal(type, exportPayload(levelled), { config, catalogue, image, watermark, terms: terms || termsForExport(), onSheet, onStage: stage });
    source = 'local';
  } else {
    throw new ApiError('NOT_ENTITLED', project?.mode === 'commercial' ? 'A Commercial Developer subscription is needed for exports.' : 'Your details are needed first, then exports are free.');
  }
  stage('Starting the download');
  save(file.blob, file.filename);
  return { filename: file.filename, bytes: file.blob.size, source };
}
