// The builder the page may brand sheets as when the caller passes none: window.__ps.builder, but ONLY while a portal login is live on this page
// (window.__ps.portal.me.user). Stale builder state in a browser (after a sign out, an expired session or a shared computer) is ignored, so the
// public homeowner flow always prints Glide Inside branding. The server never uses this: it derives the builder from the signed in session.
export function sessionBuilder() {
  try {
    const ps = typeof window !== 'undefined' ? window.__ps : null;
    return ps?.portal?.me?.user && ps.builder ? ps.builder : null;
  } catch { return null; }
}

/** The user's own logo (title block form) for the page, never a builder's logo outside a live portal login. */
export function sessionLogo() {
  try {
    const ps = typeof window !== 'undefined' ? window.__ps : null;
    const f = ps?.getLogo;
    if (!f) return null;
    if (f.__builder && !(ps.portal?.me?.user)) return typeof f.__orig === 'function' ? f.__orig() : null;
    return f();
  } catch { return null; }
}
