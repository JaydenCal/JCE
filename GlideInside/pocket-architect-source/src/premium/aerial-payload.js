// The lot's aerial pictures for a server built PDF. The picture lives in this browser (IndexedDB, or memory when the browser blocks it) under the key in
// site.lot.aerial / site.lot.aerialWide, so the server cannot see it: without this the server plan set printed no aerial on any site sheet. The sharp tile
// comes first (it covers the site sheets), then the wide one (it covers the locality plan). Never fatal: any failure just sends fewer pictures.

import { blobToDataUrl } from './util.js';

const MAX_CHARS = 2_300_000; // a data URL longer than this is re-encoded smaller (the server drops anything over 2.6 million)

async function shrink(blob, maxSide = 1800) {
  try {
    if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return null;
    const bmp = await createImageBitmap(blob);
    const k = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * k);
    c.height = Math.round(bmp.height * k);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    const out = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.82));
    return out || null;
  } catch { return null; }
}

async function encode(blobOrUrl) {
  let url = typeof blobOrUrl === 'string' ? blobOrUrl : await blobToDataUrl(blobOrUrl);
  if (url && url.length > MAX_CHARS && typeof blobOrUrl !== 'string') {
    const small = await shrink(blobOrUrl);
    if (small) url = await blobToDataUrl(small);
  }
  return url && url.length <= MAX_CHARS ? url : null;
}

/**
 * [{ image (data URL), extent (plan mm), attribution }] for the project's lot, or null when there is none or "Include aerial underlay" is off.
 * `loadBlob(key)` reads the stored picture (the browser image store by default).
 * The pictures are settled here, before the PDF is asked for: the lot's stored aerial (whatever way it was fetched, direct or by the NSW tile
 * fallback) is reused where it covers the locality plan and the site sheets, and anything it does not cover is fetched now at the extent the sheet
 * needs (fetchAerial, which falls back to the tiles when the export is slow), waiting for the answer. `fetchSite` replaces the browser fetch (tests);
 * null skips fetching. Never fatal: any failure just sends fewer pictures.
 */
export async function aerialPayload(project, { loadBlob = null, fetchSite = undefined, retryMs = 1500, log = (m) => console.warn(m) } = {}) {
  const lot = project?.site?.lot;
  if (!lot || project?.drawing?.includeAerial === false) return null;
  const get = loadBlob || (async (k) => (await import('../editor2d/underlay.js')).loadImageBlob(k));
  const out = [];
  const attrOf = (a) => lot.provenance?.aerial?.attribution || a.attribution || '';
  for (const a of [lot.aerial, lot.aerialWide]) {
    if (!a?.key || !a.extent) continue;
    try {
      const blob = await get(a.key);
      const url = blob && (await encode(blob));
      if (url) out.push({ image: url, extent: a.extent, attribution: attrOf(a) });
    } catch { /* this picture is left out */ }
  }
  const canFetch = fetchSite !== null && (typeof fetchSite === 'function' || typeof window !== 'undefined');
  if (canFetch && lot.origin && lot.boundary?.length >= 3) {
    try {
      const { resolveLocality, siteRect, coverage } = await import('./exporters/planset/locality.js');
      const { localityView } = await import('./exporters/planset/cover.js');
      const view = localityView(lot).view;
      const have = (r) => out.some((a) => coverage(a, r) >= 0.8);
      if (!have(view) || !have(siteRect(lot))) {
        const base = fetchSite === undefined ? (await import('./exporters/planset/locality.js')).browserFetchSite : fetchSite;
        const aerialOnly = (args) => base({ ...args, request: { ...args.request, need: { ...args.request?.need, cadastre: false } } });
        const r = await resolveLocality({ lot, aerial: out.map((a) => ({ image: a.image, extent: a.extent, attribution: a.attribution, state: lot.state })), fetchSite: aerialOnly, loadImage: async () => null, view, retryMs, log });
        for (const a of r.all || []) {
          if (out.some((o) => o.extent.x0 === a.extent.x0 && o.extent.x1 === a.extent.x1 && o.extent.y0 === a.extent.y0 && o.extent.y1 === a.extent.y1)) continue;
          const url = typeof a.data === 'string' ? await encode(a.data) : null;
          if (url) out.push({ image: url, extent: a.extent, attribution: a.attribution || '' });
        }
      }
    } catch (e) { log(`Plan set aerial: fetching the locality and site aerial failed (${e?.message || e}).`); }
  }
  return out.length ? out : null;
}
