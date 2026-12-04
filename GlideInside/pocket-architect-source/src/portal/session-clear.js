// Everything a builder or client login leaves in this browser, and how it is removed at sign out. Called from the portal api's signOut
// (every screen, every tab), from a 401 on /portal/me, and when another tab announces a sign out (BroadcastChannel, with a storage event fallback).
// Sign out is not finished until this has run: a shared computer must show the public app with no builder state.

export const CHANNEL = 'gi-portal-session';
export const EVENT_KEY = 'gi.portal.signout.event';
const LOCAL_KEYS = ['ps.logo', 'ps.logo.src', 'ps.portal.owner', 'gi.portal.hint', 'ps.autosave.v1', 'ps.autosave.v1.prev', 'ps.autosave.v1.meta'];
const LOCAL_PREFIXES = ['gi.portal.', 'gi.builder.', 'ps.portal.', 'ps.mock.', 'gi.designs.'];
const SESSION_PREFIXES = ['gi.portal.', 'gi.builder.', 'ps.portal.'];
const IDB_NAMES = ['gi-portal', 'gi-builder', 'ps-portal'];

function sweep(storage, keys, prefixes, keep = () => false) {
  if (!storage) return;
  try {
    const all = [];
    for (let i = 0; i < storage.length; i += 1) all.push(storage.key(i));
    for (const k of all) if (k && !keep(k) && (keys.includes(k) || prefixes.some((p) => k.startsWith(p)))) storage.removeItem(k);
  } catch { /* storage blocked */ }
  for (const k of keys) { try { storage.removeItem(k); } catch { /* blocked */ } }
}

/** Removes every client side trace of a builder login. Safe to call at any time, in any page. Never throws. */
export function clearBuilderState({ win = typeof window !== 'undefined' ? window : null } = {}) {
  const g = win || globalThis;
  let ls = null; let ss = null;
  try { ls = g.localStorage || null; } catch { ls = null; }
  try { ss = g.sessionStorage || null; } catch { ss = null; }
  sweep(ls, LOCAL_KEYS, LOCAL_PREFIXES, (k) => k === EVENT_KEY);
  sweep(ss, ['gi.portal.tab'], SESSION_PREFIXES);
  try { const ps = g.__ps; if (ps) { ps.builder = null; ps.portal = null; ps.siteCostDefaults = null; ps.lotDesigns = null; if (ps.getLogo && ps.getLogo.__builder) ps.getLogo = ps.getLogo.__orig || null; } } catch { /* no app */ }
  try { for (const n of IDB_NAMES) g.indexedDB?.deleteDatabase?.(n); } catch { /* no idb */ }
  try { g.caches?.keys?.().then((ks) => ks.filter((k) => /portal|builder/i.test(k)).forEach((k) => g.caches.delete(k))).catch(() => {}); } catch { /* no cache api */ }
}

/** Tells every other tab of this browser that the login ended. */
export function announceSignOut({ win = typeof window !== 'undefined' ? window : null } = {}) {
  const g = win || globalThis;
  try { const bc = new g.BroadcastChannel(CHANNEL); bc.postMessage({ type: 'signout', at: Date.now() }); bc.close(); } catch { /* no BroadcastChannel */ }
  try { g.localStorage?.setItem(EVENT_KEY, String(Date.now())); g.localStorage?.removeItem(EVENT_KEY); } catch { /* blocked */ } // fires 'storage' in the other tabs
}

/** Calls handler() when another tab signs out. Returns a function that stops listening. */
export function onRemoteSignOut(handler, { win = typeof window !== 'undefined' ? window : null } = {}) {
  const g = win || globalThis;
  let bc = null;
  try { bc = new g.BroadcastChannel(CHANNEL); bc.onmessage = (e) => { if (e?.data?.type === 'signout') handler(); }; } catch { bc = null; }
  const onStorage = (e) => { if (e?.key === EVENT_KEY && e.newValue) handler(); };
  try { g.addEventListener?.('storage', onStorage); } catch { /* no events */ }
  return () => { try { bc?.close(); } catch { /* closed */ } try { g.removeEventListener?.('storage', onStorage); } catch { /* none */ } };
}
