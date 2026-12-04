// The design name follows the house placed on the lot. When a house is placed or replaced, the design name (top bar, saved file, cover) and the
// title block project name (cover and every sheet) take the new house's name when the current one is empty, a default, the previous house's name,
// or the name of ANY library or builder house (compared ignoring case and spaces). A name that matches no house is genuinely the person's own and is kept.
import { catalogue } from '../catalogue/index.js';

const key = (s) => String(s || '').toLowerCase().replace(/\s+/g, '');
const known = new Set();
/** Remember the names of the library and builder houses seen so far (the house picker, the lot card carousel). */
export function registerHouseNames(names) { for (const n of names || []) { const k = key(n); if (k) known.add(k); } }
/** True when `name` is empty, a default, or the name of a library, catalogue or builder house (or one of `extra`). */
export function isHouseLikeName(name, extra = []) {
  const k = key(name);
  if (!k || k === 'untitleddesign' || k === 'untitled' || k === 'newdesign' || k === 'myhouse') return true;
  if (known.has(k) || extra.some((n) => key(n) === k)) return true;
  return (catalogue?.templates || []).some((t) => key(t.name) === k);
}

/**
 * followHouseName(project, newName, oldNames) mutates `project` (call it inside store.apply). `oldNames` are [the design name before the change, the replaced house's placed name]; the title block follows either. Each of the design name and the title block project name follows when isHouseLikeName says it is not a custom name (or it equals
 * a name the app filled in itself). nameEdited alone no longer pins a name that is a house name (a hand typed "FISCHER" still follows).
 */
export function followHouseName(p, newName, oldNames = []) {
  const name = String(newName || '').trim().slice(0, 80);
  if (!name) return false;
  const rawOlds = oldNames.map((n) => String(n || '').trim());
  const olds = rawOlds.filter(Boolean);
  const tb = p.titleBlock || (p.titleBlock = {});
  const follows = (cur, auto) => isHouseLikeName(cur, [...olds, name]) || (auto && key(cur) === key(auto));
  const nameFollows = isHouseLikeName(p.name, [...rawOlds.slice(1), name]) || key(p.name) === key(name); // olds[0] is the design name itself: it is not evidence it is a house name
  if (p.nameEdited && !nameFollows) { // a genuinely custom design name: keep it, the title block may still follow (but not when it repeats that custom name)
    const customTb = key(tb.projectName) === key(p.name) && key(tb.projectName) !== key(tb.projectNameAuto);
    if (!customTb && follows(tb.projectName, tb.projectNameAuto)) { tb.projectName = name; tb.projectNameAuto = name; }
    return false;
  }
  p.name = name;
  if (nameFollows) delete p.nameEdited;
  if (follows(tb.projectName, tb.projectNameAuto)) { tb.projectName = name; tb.projectNameAuto = name; }
  return true;
}
