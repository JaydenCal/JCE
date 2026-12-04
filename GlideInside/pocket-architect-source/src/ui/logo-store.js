// The homeowner's own title block logo, kept in this browser. No DOM here, so exporters and tests can import it.
const LOGO_KEY = 'ps.logo';

export const LOGO_SRC_KEY = 'ps.logo.src'; // 'user' only when this person uploaded the logo themselves (Title block form)
export function getLogo() {
  try {
    const v = localStorage.getItem(LOGO_KEY);
    if (v && localStorage.getItem(LOGO_SRC_KEY) !== 'user') { localStorage.removeItem(LOGO_KEY); return null; } // an older build stored a builder's logo here: never printed for a homeowner
    return v && v.startsWith('data:image/') ? v : null;
  } catch {
    return null;
  }
}

export function setLogo(url) {
  try {
    if (url) { localStorage.setItem(LOGO_KEY, url); localStorage.setItem(LOGO_SRC_KEY, 'user'); }
    else { localStorage.removeItem(LOGO_KEY); localStorage.removeItem(LOGO_SRC_KEY); }
    return true;
  } catch {
    return false;
  }
}

