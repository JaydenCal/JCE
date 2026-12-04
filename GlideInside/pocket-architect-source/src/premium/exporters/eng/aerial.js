// Aerial underlay for the engineering style plan set. The aerial is composited onto a raster the size of a viewport (rotated and
// cropped exactly as the drawing is), reduced in resolution and compressed, and placed as one image. That keeps the PDF small, lets
// the plan be turned on the sheet, and needs no clipping through the scaled jsPDF proxy.
//   resolveAerial(project, options)  -> data URL | null    (options.aerial: data URL, Blob or bytes; else the browser's stored image)
//   renderUnderlay({ src, extent, planToSheet, rect, ... }) -> data URL (JPEG) | null
// Works in the browser (OffscreenCanvas or a canvas element) and, for the sample generator and tests, in Node with @napi-rs/canvas.

const MAX_SOURCE_CHARS = 24 * 1024 * 1024;

const isNode = () => typeof process !== 'undefined' && !!process.versions?.node && typeof document === 'undefined';

async function toBytes(src) {
  if (!src) return null;
  if (typeof src === 'string') {
    const m = /^data:image\/(?:png|jpe?g|webp);base64,(.*)$/s.exec(src);
    if (!m || src.length > MAX_SOURCE_CHARS) return null;
    const bin = atob(m[1]);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  if (src instanceof Uint8Array) return src;
  if (src instanceof ArrayBuffer) return new Uint8Array(src);
  if (typeof Blob !== 'undefined' && src instanceof Blob) return new Uint8Array(await src.arrayBuffer());
  return null;
}

/** One picture (data URL, Blob or bytes) as bytes, or null. */
export const aerialBytes = (src) => toBytes(src);

/** The aerial for this project as bytes, or null. options.aerial wins; else the image stored in the browser under lot.aerial.key. */
export async function resolveAerial(project, options = {}) {
  const lot = project?.site?.lot;
  if (!lot?.aerial?.extent) return null;
  if (lot.layers && lot.layers.aerial === false) return null;
  try {
    let bytes = await toBytes(options.aerial);
    if (!bytes && lot.aerial.key && typeof indexedDB !== 'undefined') {
      const { loadImageBlob } = await import('../../../editor2d/underlay.js');
      bytes = await toBytes(await loadImageBlob(lot.aerial.key));
    }
    return bytes;
  } catch {
    return null;
  }
}

async function makeCanvas(w, h) {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
  if (typeof document !== 'undefined') return Object.assign(document.createElement('canvas'), { width: w, height: h });
  if (isNode()) {
    const spec = '@napi-rs/canvas';
    const lib = await import(/* @vite-ignore */ spec);
    return lib.createCanvas(w, h);
  }
  return null;
}

async function decodeOnce(bytes) {
  if (typeof createImageBitmap === 'function') return createImageBitmap(new Blob([bytes]));
  if (isNode()) {
    const spec = '@napi-rs/canvas';
    const lib = await import(/* @vite-ignore */ spec);
    return lib.loadImage(Buffer.from(bytes));
  }
  return null;
}

// One decode per picture, shared by every sheet that draws it (the site plan, key plan, analysis and cover each used to decode the same
// multi megapixel aerial again, 4 or more times a set). Keyed by the bytes object, so a new picture is a new decode and the old one is freed with it.
const decoded = new WeakMap();
export const decodeStats = { decodes: 0, hits: 0 };
function decode(bytes) {
  if (bytes && typeof bytes === 'object') {
    const hit = decoded.get(bytes);
    if (hit) { decodeStats.hits += 1; return hit; }
    decodeStats.decodes += 1;
    const p = decodeOnce(bytes).catch((e) => { decoded.delete(bytes); throw e; });
    decoded.set(bytes, p);
    return p;
  }
  decodeStats.decodes += 1;
  return decodeOnce(bytes);
}

async function jpegDataUrl(canvas, quality) {
  if (typeof canvas.toBuffer === 'function') return `data:image/jpeg;base64,${Buffer.from(canvas.toBuffer('image/jpeg', Math.round(quality * 100))).toString('base64')}`;
  if (typeof canvas.convertToBlob === 'function') {
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
    const buf = new Uint8Array(await blob.arrayBuffer());
    let s = '';
    for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    return `data:image/jpeg;base64,${btoa(s)}`;
  }
  return canvas.toDataURL('image/jpeg', quality);
}

/**
 * Composite the aerial for one viewport. `planToSheet` maps plan mm to sheet mm (affine: a turn, a scale and a shift), `rect` is the
 * viewport in sheet mm. The result is a JPEG of `rect` at `pxPerMm`, washed back towards white by `wash` so linework reads over it.
 */
export async function renderUnderlay({ bytes, extent, planToSheet, rect, pxPerMm = 4.2, quality = 0.5, wash = 0.2, desat = 0.4 }) {
  try {
    if (!bytes || !extent) return null;
    const w = Math.max(8, Math.round((rect.x1 - rect.x0) * pxPerMm));
    const h = Math.max(8, Math.round((rect.y1 - rect.y0) * pxPerMm));
    const [canvas, img] = await Promise.all([makeCanvas(w, h), decode(bytes)]);
    if (!canvas || !img) return null;
    const g = canvas.getContext('2d');
    g.fillStyle = 'rgb(255,255,255)'; // plain white where the picture does not reach, never a synthetic texture
    g.fillRect(0, 0, w, h);
    const o = planToSheet({ x: 0, y: 0 });
    const ex = planToSheet({ x: 1, y: 0 });
    const ey = planToSheet({ x: 0, y: 1 });
    g.setTransform((ex.x - o.x) * pxPerMm, (ex.y - o.y) * pxPerMm, (ey.x - o.x) * pxPerMm, (ey.y - o.y) * pxPerMm, (o.x - rect.x0) * pxPerMm, (o.y - rect.y0) * pxPerMm);
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = 'low';
    g.drawImage(img, extent.x0, extent.y0, extent.x1 - extent.x0, extent.y1 - extent.y0);
    g.setTransform(1, 0, 0, 1, 0, 0);
    // Slightly desaturated, then lightened, so the linework reads over the photograph
    try {
      g.globalCompositeOperation = 'saturation';
      g.fillStyle = `rgba(128,128,128,${desat})`;
      g.fillRect(0, 0, w, h);
    } catch { /* a canvas without blend modes keeps its colour */ }
    g.globalCompositeOperation = 'source-over';
    g.fillStyle = `rgba(255,255,255,${wash})`;
    g.fillRect(0, 0, w, h);
    return await jpegDataUrl(canvas, quality);
  } catch {
    return null;
  }
}

/**
 * The picture itself as an underlay, for a host that cannot rasterise (a Cloudflare Worker has no canvas, no OffscreenCanvas and no
 * createImageBitmap, so renderUnderlay gives null there). placeUnderlay then embeds the source JPEG or PNG under an affine transform,
 * clipped to the viewport and washed with white: the sheet keeps its aerial on the live server too. `k` is the paper scale (A1 = 2).
 */
export function vectorUnderlay({ bytes, extent, planToSheet, k = 1, wash = 0.3 }) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 8 || !extent || typeof planToSheet !== 'function') return null;
  const fmt = bytes[0] === 0xff && bytes[1] === 0xd8 ? 'JPEG' : bytes[0] === 0x89 && bytes[1] === 0x50 ? 'PNG' : null;
  return fmt ? { vector: true, bytes, fmt, extent, T: planToSheet, k, wash } : null;
}

function placeVector(doc, u, rect) {
  const raw = doc.raw || doc;
  const it = raw.internal;
  const s = it.scaleFactor;
  const H = it.pageSize.getHeight();
  const k = u.k || 1;
  const f = (v) => (Math.round(v * 10000) / 10000).toString();
  const P = (q) => { const m = u.T(q); return { X: m.x * k * s, Y: (H - m.y * k) * s }; };
  const e = u.extent;
  const TL = P({ x: e.x0, y: e.y0 });
  const TR = P({ x: e.x1, y: e.y0 });
  const BL = P({ x: e.x0, y: e.y1 });
  if (![TL, TR, BL].every((q) => Number.isFinite(q.X) && Number.isFinite(q.Y))) return false;
  // jsPDF draws the image at (0, H - 1 mm) 1 mm square, i.e. the unit square scaled by s at the page origin; this cm moves that square onto the
  // picture's parallelogram on the sheet (top left, top right, bottom left corners).
  const cm = [(TR.X - TL.X) / s, (TR.Y - TL.Y) / s, (TL.X - BL.X) / s, (TL.Y - BL.Y) / s, BL.X, BL.Y];
  const x0 = rect.x0 * k; const y0 = rect.y0 * k; const w = (rect.x1 - rect.x0) * k; const h = (rect.y1 - rect.y0) * k;
  // The outer save and restore go through jsPDF so it forgets the wash's GState with the Q (a bare q/Q leaves jsPDF thinking the opacity is still
  // set, and the next wash on another sheet is then written without its gs operator: an opaque white sheet).
  raw.saveGraphicsState();
  let inner = false;
  try {
    it.write(`${f(x0 * s)} ${f((H - y0 - h) * s)} ${f(w * s)} ${f(h * s)} re W n`);
    it.write('q'); inner = true;
    it.write(`${cm.map(f).join(' ')} cm`);
    raw.addImage(u.bytes, u.fmt, 0, H - 1, 1, 1, undefined, 'FAST');
    it.write('Q'); inner = false;
    if (u.wash > 0 && typeof raw.GState === 'function') {
      raw.setGState(new raw.GState({ opacity: u.wash }));
      raw.setFillColor(255, 255, 255);
      raw.rect(x0, y0, w, h, 'F');
    }
    return true;
  } catch {
    if (inner) it.write('Q');
    return false;
  } finally {
    raw.restoreGraphicsState();
  }
}

/** Add a decoded underlay raster to the sheet, exactly filling `rect` (sheet mm). A vectorUnderlay object is embedded instead. */
export function placeUnderlay(doc, url, rect) {
  if (!url) return false;
  if (typeof url === 'object' && url.vector) return placeVector(doc, url, rect);
  try {
    doc.addImage(url, 'JPEG', rect.x0, rect.y0, rect.x1 - rect.x0, rect.y1 - rect.y0);
    return true;
  } catch {
    return false;
  }
}
