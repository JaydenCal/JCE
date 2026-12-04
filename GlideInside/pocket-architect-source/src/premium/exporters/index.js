// One entry point for every paid export. Used by the server (after an entitlement check) and by the
// local dev unlock path in the browser. Each exporter is imported on demand, so a missing 3D builder
// only affects the 3D formats. Pure of DOM access, Node compatible.

import { slugify } from './shared.js';
import { yieldToMain } from '../../lib/idle.js';
import { trialJsPDF, internalJsPDF } from './watermark.js';

export const EXPORT_TYPES = {
  pdf: { mime: 'application/pdf', label: 'PDF plans' },
  dxf: { mime: 'application/dxf', label: 'DXF' },
  glb: { mime: 'model/gltf-binary', label: '3D model (GLB)' },
  obj: { mime: 'application/zip', label: '3D model (OBJ)' },
  html: { mime: 'text/html; charset=utf-8', label: 'Interactive HTML (plan + 3D)' },
};

/** The street address of the lot for a file name: "27 Thorold Way, Junction Hill NSW 2460" -> "27 Thorold Way". '' when there is none. */
export function streetAddressOf(project) {
  const raw = String(project?.titleBlock?.address || project?.site?.lot?.address || '').trim();
  return raw.split(',')[0].trim();
}

/** DD-MM-YYYY in Sydney time (the server runs in UTC, so the local day is worked out here). */
export function fileDate(date = new Date()) {
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Sydney', day: '2-digit', month: '2-digit', year: 'numeric' }).formatToParts(date).map((q) => [q.type, q.value]));
    return `${parts.day}-${parts.month}-${parts.year}`;
  } catch {
    const p = (n) => String(n).padStart(2, '0');
    return `${p(date.getDate())}-${p(date.getMonth() + 1)}-${date.getFullYear()}`;
  }
}

/**
 * PDF plans are named <design>-<street address>-<DD-MM-YYYY>-plans.pdf (e.g. fischer-27-thorold-way-30-11-2026-plans.pdf), lower case letters,
 * digits and hyphens only. A design with no lot address drops that part. The other formats keep <design>.<ext>.
 */
export const exportFilename = (type, project, date = new Date()) => {
  const slug = slugify(project?.name);
  const addr = slugify(streetAddressOf(project), '');
  const stem = [slug, addr, fileDate(date)].filter(Boolean).join('-');
  return { pdf: project?.mode === 'commercial' ? `${stem}-commercial-plan-set.pdf` : `${stem}-plans.pdf`, dxf: `${slug}.dxf`, glb: `${slug}.glb`, obj: `${slug}-obj.zip`, html: `${slug}.html` }[type];
};

// Base64 without Buffer, so this also runs on edge runtimes.
function base64Of(bytes) {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/** The GLB as base64 text for the page. Deflated (raw) when the runtime can and it helps; the viewer inflates it. */
async function packGlb(bytes) {
  if (typeof CompressionStream === 'function') {
    try {
      const packed = new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer());
      if (packed.length < bytes.length * 0.9) return { glb: base64Of(packed), glbEncoding: 'deflate-raw' };
    } catch {
      // fall back to the plain bytes
    }
  }
  return { glb: base64Of(bytes), glbEncoding: '' };
}

/**
 * The PDF plan set. Engineering style (cover, site plan, floor plans, roof plan, elevations, section, site analysis, schedules) is
 * the default; style 'legacy' gives the earlier plan sheets, and is also the fallback if the engineering builder cannot run.
 */
export async function buildPdfBytes(project, o) {
  await yieldToMain(); // the page gets a turn before the heavy build starts (and again between its stages)
  if (project?.mode === 'commercial' && project.commercial) {
    // Commercial layouts: the commercial plan set (C000 to C104). The same gating applies as for any PDF (trial watermark via o.jsPDF, Plan Pack on the server).
    const { exportPlanSet } = await import('./planset/index.js');
    const out = await exportPlanSet({ project, kind: 'commercial', download: false, jsPDF: o.jsPDF, aerial: o.aerial || null, views3d: o.views3d || undefined, includeAerial: o.includeAerial !== false && project.drawing?.includeAerial !== false, builderName: o.builder?.name || '', builder: o.builder || null, terms: o.terms || null });
    return new Uint8Array(await out.blob.arrayBuffer());
  }
  if (o.style !== 'legacy') {
    try {
      const { toEngineeringPDF } = await import('./eng/index.js');
      return await toEngineeringPDF(project, o);
    } catch (e) {
      if (o.style === 'engineering') throw e;
      console.warn('[pdf] engineering plan set failed, using the standard sheets', e?.message);
    }
  }
  const { toPDF } = await import('./pdf.js');
  return toPDF(project, o);
}

/**
 * Build one export. options: { jsPDF, loadJsPDF, image, config, catalogue, layerMap, scale }.
 * Returns { bytes: Uint8Array, mime, filename }.
 */
export async function buildExport(type, project, options = {}) {
  if (!EXPORT_TYPES[type]) throw new Error(`Unknown export type ${type}`);
  const { catalogue = null, config = {} } = options;
  // Free trial mark. Only the server sets this, from the org account state; Plan Pack exports never do.
  const trial = options.watermark === true;
  let bytes;
  if (type === 'dxf') {
    const { toDXF } = await import('./dxf.js');
    bytes = new TextEncoder().encode(toDXF(project, { layerMap: options.layerMap, catalogue, notes: config.disclaimer ? [config.disclaimer] : [], terms: options.terms || null, trial, trialText: options.watermarkTitle || null }));
  } else if (type === 'pdf') {
    const baseJsPDF = options.jsPDF || (await options.loadJsPDF?.());
    const jsPDF = trial && typeof baseJsPDF === 'function' ? trialJsPDF(baseJsPDF, options.watermarkTitle || undefined, options.watermarkTitle || undefined) : options.internalTest === true && typeof baseJsPDF === 'function' ? internalJsPDF(baseJsPDF) : baseJsPDF;
    bytes = await buildPdfBytes(project, { jsPDF, image: options.image || null, config, catalogue, scale: options.scale || null, style: options.style, builder: options.builder, aerial: options.aerial || null, views3d: options.views3d, terms: options.terms || null, onSheet: options.onSheet, onStage: options.onStage, ...(options.rasterUnderlays === false ? { rasterUnderlays: false } : {}) });
  } else if (type === 'html') {
    const { toHTML } = await import('./html.js');
    let model = { glb: '', glbEncoding: '' };
    let viewerJs = '';
    if (options.model !== false) {
      // The 3D tab is part of the product: a failure here is an error, not a file that quietly lacks the model.
      const { toGLB } = await import('./model3d.js');
      ({ VIEWER_JS: viewerJs } = await import('./html-viewer.generated.js'));
      model = await packGlb(new Uint8Array(await toGLB(project, { catalogue, trial })));
    }
    bytes = new TextEncoder().encode(toHTML(project, { catalogue, config, viewerJs, logo: options.logo, date: options.date, trial, ...model }));
  } else if (type === 'glb') {
    const { toGLB } = await import('./model3d.js');
    bytes = new Uint8Array(await toGLB(project, { catalogue, trial }));
  } else {
    const { toOBJBundle } = await import('./model3d.js');
    const { zipStore } = await import('./zip.js');
    const { obj, mtl } = toOBJBundle(project, { catalogue, trial });
    const slug = slugify(project?.name);
    bytes = zipStore([
      { name: `${slug}.obj`, data: obj.replace('mtllib model.mtl', `mtllib ${slug}.mtl`) },
      { name: `${slug}.mtl`, data: mtl },
    ]);
  }
  return { bytes, mime: EXPORT_TYPES[type].mime, filename: exportFilename(type, project, options.date instanceof Date ? options.date : new Date()) };
}
