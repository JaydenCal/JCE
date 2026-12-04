// A roof for catalogue buildings (shed, garage, carport) whose catalogue record is no longer in the project. A shed made in the commercial catalogue
// is walls tagged bldg plus a record in project.commercial.buildings that the 3D catalogue module roofs. When that design is placed on a lot as a
// residential design (portal library, Design on a lot) only the walls travel: the standard level roof skips bldg walls and nothing roofed the shed
// (live 01/12/2026, Hastings Valley Sheds "Skillion Shed 15 x 9": roof plan "No roof is modelled", flat box elevations, no roof in the section).
// This derives the roof from what is left: the catalogue hint carried on the level roof, else the design name, else the wall heights. Pure, no DOM.

const NAME_SKILLION = /skillion|mono[\s-]?pitch|lean[\s-]?to|flat[\s-]?roof/i;
const NAME_GABLE = /gable|barn/i;
const NAME_HIP = /\bhip(ped)?\b/i;
export const SKILLION_DEFAULT_PITCH = 5;

/** True for a catalogue wall or room whose building record is not in this project (so the catalogue 3D module will not roof it). */
export function isOrphanCatalogue(project, e) {
  if (!e?.bldg) return false;
  const rec = project?.mode === 'commercial' ? project?.commercial?.buildings : null;
  return !(Array.isArray(rec) && rec.some((b) => b?.id === e.building));
}

/** The catalogue hint carried with a placed design: { type, pitchDeg } read from its buildings (light, no catalogue import). */
export function catalogueRoofHint(house) {
  const b = (house?.commercial?.buildings || []).find((x) => x && typeof x.type === 'string' && /shed|carport|garage/.test(x.type));
  if (!b) return null;
  const kind = b.type === 'skillion-shed' || b.type === 'carport' ? 'skillion' : /gable|barn/.test(b.type) ? 'gable' : null;
  if (!kind) return null;
  const pitch = Number(b.params?.roofPitchDeg);
  return { kind, buildingType: b.type, ...(Number.isFinite(pitch) && pitch > 0 ? { pitchDeg: pitch } : {}) };
}

const wallLen = (w) => Math.hypot(w.b.x - w.a.x, w.b.y - w.a.y);

/**
 * The side of the footprint that is high for a mono-pitch roof, in the grid frame ('n' = low y, 's', 'w', 'e'): the long wall that carries the roller
 * doors (the catalogue's front, high wall); else the north or west long wall, as the 3D roof generator picks when nothing says otherwise.
 */
export function highSideOf(level, walls) {
  const ext = walls.filter((w) => w.kind !== 'interior' && wallLen(w) > 300);
  if (!ext.length) return null;
  const xs = ext.flatMap((w) => [w.a.x, w.b.x]);
  const ys = ext.flatMap((w) => [w.a.y, w.b.y]);
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
  const cy = (Math.min(...ys) + Math.max(...ys)) / 2;
  const alongX = Math.max(...xs) - Math.min(...xs) >= Math.max(...ys) - Math.min(...ys);
  const longs = ext.filter((w) => (alongX ? Math.abs(w.b.y - w.a.y) < Math.abs(w.b.x - w.a.x) : Math.abs(w.b.x - w.a.x) < Math.abs(w.b.y - w.a.y)));
  const side = (w) => (alongX ? ((w.a.y + w.b.y) / 2 < cy ? 'n' : 's') : ((w.a.x + w.b.x) / 2 < cx ? 'w' : 'e'));
  const door = { n: 0, s: 0, w: 0, e: 0 };
  for (const o of level.openings || []) {
    if (o.kind !== 'roller_door' && o.kind !== 'garage_door') continue;
    const w = longs.find((x) => x.id === o.wallId);
    if (w) door[side(w)] += Number(o.width) || 1;
  }
  const order = alongX ? ['n', 's'] : ['w', 'e'];
  if (door[order[0]] !== door[order[1]]) return door[order[0]] > door[order[1]] ? order[0] : order[1];
  return order[0];
}

/**
 * The roof for a level when its catalogue walls have no record: { roof, walls } where walls are the level's (frame) orphan walls the roof covers,
 * or null when the level has none. `level` is the level in the grid frame (walls turned square), `name` the design name.
 */
export function derivedRoof(project, level, name = '') {
  const walls = (level?.walls || []).filter((w) => isOrphanCatalogue(project, w));
  if (!walls.length) return null;
  const base = level.roof || {};
  const hint = base.catalogue || null;
  const heights = [...new Set(walls.filter((w) => w.kind !== 'interior').map((w) => Math.round(Number(w.height) || 0)))];
  const own = base.type === 'skillion' && !base.derived; // a roof that was set (or restored) on the design wins over the guesses below
  let type = own ? 'skillion' : hint?.kind || (NAME_SKILLION.test(name) ? 'skillion' : NAME_GABLE.test(name) ? 'gable' : NAME_HIP.test(name) ? 'hip' : null);
  if (!type) type = base.type === 'skillion' || base.type === 'gable' || (base.type === 'hip' && base.derived) ? base.type : heights.length > 1 ? 'skillion' : 'gable';
  const pitch = type === 'skillion'
    ? (own && Number(base.pitch)) || Number(hint?.pitchDeg) || (base.type === 'skillion' && base.pitch ? base.pitch : SKILLION_DEFAULT_PITCH)
    : Number(hint?.pitchDeg) || ((base.type === 'gable' || base.type === 'hip') && base.pitch && (type === base.type) ? base.pitch : type === 'hip' ? 22.5 : 11);
  const roof = { ...base, enabled: true, type, pitch, overhang: Number.isFinite(base.overhang) ? base.overhang : 150, derived: true };
  if (type === 'skillion') roof.highSide = (!base.derived && base.highSide) || highSideOf(level, walls);
  else delete roof.highSide;
  return { roof, walls };
}

/**
 * The project with every level's derived roof written into level.roof (type, pitch, overhang), for the sheets that read the roof data (the roof plan panel,
 * the section's pitch note, the roof area). The high side is left to the 3D build, which works it out in the building's own frame.
 */
export function withDerivedRoofs(project) {
  if (!(project?.levels || []).some((l) => (l.walls || []).some((w) => w.bldg))) return project;
  const name = project.placedHouse?.name || project.titleBlock?.projectName || project.name || '';
  let changed = false;
  const levels = project.levels.map((l) => {
    const d = derivedRoof(project, l, name);
    if (!d || l.roof?.enabled === false) return l;
    changed = true;
    const { highSide, ...roof } = d.roof;
    return { ...l, roof };
  });
  return changed ? { ...project, levels } : project;
}

const RIDGED = new Set(['hip', 'gable', 'dutch']);

/**
 * The roof type of the design: the type of the top roofed level (the one the roof data and the roof plan state). Levels with ridged roofs (hip, gable,
 * dutch) all take it, so a ground floor roof left on the default hip never shows hips on a design whose roof data says gable. Skillion and flat roofs
 * (a lean-to, a flat roof over a garage) are left as they are.
 */
export function designRoofType(project) {
  const roofed = (project?.levels || []).filter((l) => l.roof && l.roof.enabled !== false && l.roof.type);
  return roofed.length ? roofed.at(-1).roof.type : null;
}

/** The project with every ridged level roof set to the design roof type (see designRoofType). The same object back when nothing changes. */
export function withDesignRoofType(project) {
  const t = designRoofType(project);
  if (!t || !RIDGED.has(t)) return project;
  let changed = false;
  const levels = project.levels.map((l) => {
    if (!l.roof || l.roof.enabled === false || l.roof.type === t || !RIDGED.has(l.roof.type)) return l;
    changed = true;
    return { ...l, roof: { ...l.roof, type: t } };
  });
  return changed ? { ...project, levels } : project;
}
