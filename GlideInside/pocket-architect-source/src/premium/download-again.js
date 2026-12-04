// "Download again": every file the app downloads leaves a small link on screen for a while, so a download the browser blocked, lost or
// saved somewhere unexpected is one click away (live 01/12/2026: a slow download left people unsure whether anything had happened).
// The object URL stays alive while the link is shown, and the link is the only thing here that touches the page.

let current = null;
export const AGAIN_MS = 120000;

/** Show (or replace) the link for `blob`. Returns the anchor, or null with no document (server side, tests without a DOM). */
export function offerDownloadAgain(blob, filename, url, { doc = typeof document !== 'undefined' ? document : null, ms = AGAIN_MS } = {}) {
  if (!doc || !doc.body || !url) return null;
  clearDownloadAgain();
  const box = doc.createElement('div');
  box.setAttribute('data-ps', 'download-again');
  box.setAttribute('role', 'status');
  box.style.cssText = 'position:fixed;left:50%;bottom:18px;transform:translateX(-50%);z-index:99999;background:#12263a;color:#fff;padding:8px 14px;border-radius:999px;font:14px/1.3 system-ui,sans-serif;box-shadow:0 4px 18px rgba(0,0,0,.3);display:flex;gap:12px;align-items:center';
  const msg = doc.createElement('span');
  msg.textContent = `${filename} is downloading.`;
  const a = doc.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  a.textContent = 'Download again';
  a.style.cssText = 'color:#9fd0ff;text-decoration:underline;cursor:pointer';
  const x = doc.createElement('button');
  x.type = 'button';
  x.setAttribute('aria-label', 'Dismiss');
  x.textContent = '×';
  x.style.cssText = 'background:none;border:0;color:#fff;font-size:18px;cursor:pointer';
  x.addEventListener('click', () => clearDownloadAgain());
  box.append(msg, a, x);
  doc.body.appendChild(box);
  const timer = setTimeout(() => clearDownloadAgain(), ms);
  current = { box, url, timer };
  return a;
}

export function clearDownloadAgain() {
  if (!current) return;
  clearTimeout(current.timer);
  try { current.box.remove(); } catch { /* gone */ }
  try { URL.revokeObjectURL(current.url); } catch { /* gone */ }
  current = null;
}

/** Start the download now (a click on a temporary link) and leave the "Download again" link behind. */
export function startDownload(blob, filename, opts = {}) {
  const doc = opts.doc || (typeof document !== 'undefined' ? document : null);
  const url = URL.createObjectURL(blob);
  if (!doc || !doc.body) return { url, again: null };
  const a = doc.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  a.style.display = 'none';
  doc.body.appendChild(a);
  a.click();
  a.remove();
  const again = offerDownloadAgain(blob, filename, url, opts);
  if (!again) setTimeout(() => { try { URL.revokeObjectURL(url); } catch { /* gone */ } }, 30000);
  return { url, again };
}
