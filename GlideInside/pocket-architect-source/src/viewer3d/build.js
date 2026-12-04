// 3D model build: turns a project into a THREE.Group. No DOM access, so it also runs in Node for
// tests and server exports. Plan x,y (mm) map to world X = x / 1000, Z = y / 1000, Y = elevation / 1000.
//
// Every pickable mesh carries userData { kind, id, levelId, face? }. kind is one of
// wall, roof, opening, floor, tank, furniture, stair, deck.

import { applySchemeToFinishes, effectiveSchemeId } from '../model/colour-schemes.js';
import * as THREE from 'three';
import { liftDarkHex } from '../model/colour-lift.js';
import * as G from '../model/geometry.js';
import { DEFAULT_FINISHES } from '../model/schema.js';
import { createMaterialLibrary, resolveHex } from './materials.js';
import { GeoBuilder } from './mesh-builder.js';
import { buildWallBody, buildOpeningFittings, computeJoins } from './walls.js';
import { buildLevelRoof } from './roof.js';
import { derivedRoof, isOrphanCatalogue } from '../model/derived-roof.js';
import * as F from './footprint.js';
import { makeMesh, modelBounds } from './model-util.js';
import { addSiteTerrain } from './terrain.js';
import { addBuildingTrim } from './trim.js';
import { siteReady } from './site-geom.js';
import { rotateHouse } from '../model/placement.js';
import { addCatalogue3D } from '../commercial/catalogue/three.js';
import { buildPanelWall, panelEnds, openingsAbove, PANEL_SLOTS } from './panels3d.js';
import { hexOfCladding } from '../commercial/catalogue/construction.js';
import { addFloorPoly, addGround, addDeck, addRoomBalustrade, addStair, addTank, addFurniture, shade } from './site.js';

// The commercial default roller door colour (Dark grey, the default door in src/commercial/finishes.js), used when a layout names none.
const ROLLER_DEFAULT_HEX = '#5b6064';

export { disposeModel, modelBounds } from './model-util.js';

export const SLAB = { ground: 0.15, upper: 0.3 };
const FACE_OF_SLOT = { out: 'outside', in: 'inside', edge: 'edge', roof: 'roof', fascia: 'fascia', gable: 'gable' };
const PANEL_FACE_OF_SLOT = { face: 'outside', accent: 'outside', back: 'inside', edge: 'edge', cap: 'edge', joint: 'edge', sign: 'outside' };
const CONCRETE_PANELS = new Set(['tilt_up', 'precast', 'tilt_up_metal_upper']);
const FINISH_TEXTURE = { offform: 'tilt_offform', aggregate: 'tilt_aggregate', honed: 'tilt_honed' };
const FINISH_GREY = { offform: '#aeafab', aggregate: '#a8a7a1', honed: '#bbbab4' };

// A face that is built but never drawn (the outside of a wall lining that sits behind concrete panels).
const HIDDEN_FACE = new THREE.MeshBasicMaterial({ visible: false });
HIDDEN_FACE.userData.shared = true;

/** Materials of a concrete panel wall mesh (see panels3d.js): crisp, no blur. Colours follow the finish: painted takes the chosen colour. */
function panelMaterials(lib, hex, fin, spec, int, tintId) {
  const wallHex = hex(fin.externalWalls.colour);
  const colourOf = (id) => (id === 'project' ? wallHex : hexOfCladding(id, wallHex));
  const faceHex = liftDark(spec.finish === 'painted' ? colourOf(spec.colour) : FINISH_GREY[spec.finish] || '#aeafab', 0.27);
  const accHex = liftDark(hexOfCladding(spec.accentColour, '#464a4f'), 0.27);
  const tex = FINISH_TEXTURE[spec.finish];
  const surface = (h) => (tex ? lib.get(tex, h, { tint: tintId }) : lib.plain(h, { rough: 0.9, tint: tintId }));
  return {
    face: surface(faceHex),
    accent: surface(accHex),
    back: lib.get(int.material || 'paint', hex(int.colour), { tint: tintId }),
    edge: lib.plain(shade(faceHex, 0.74), { rough: 0.95, tint: tintId }),
    cap: lib.plain(shade(faceHex, 0.9), { rough: 0.95, tint: tintId }),
    joint: lib.plain('#2d3034', { rough: 0.98, tint: tintId }),
    sign: lib.plain('#8a8f94', { rough: 0.8, tint: tintId }),
  };
}

const merge = (base, over) => ({ material: over?.material ?? base?.material, colour: over?.colour ?? base?.colour });

// Interior or exterior for the rooms shown in this view. A wall between a shown room and a hidden
// one (demolished work in the proposed view, new work in the existing view) faces outdoors.
function viewClass(w, shownIndoor) {
  if (w.kind !== 'interior') return { kind: w.kind, outside: w.outside || 0 };
  const n = G.wallNormal(w);
  const m = G.wallMid(w);
  const off = (w.thickness || 100) / 2 + 60;
  const plus = shownIndoor.some((r) => G.pointInPolygon(G.add(m, G.mul(n, off)), r.polygon));
  const minus = shownIndoor.some((r) => G.pointInPolygon(G.add(m, G.mul(n, -off)), r.polygon));
  if (plus && !minus) return { kind: 'exterior', outside: -1 };
  if (minus && !plus) return { kind: 'exterior', outside: 1 };
  return { kind: 'interior', outside: 0 };
}

export function floorTypeDefault(room) {
  switch (room.type) {
    case 'garage':
    case 'carport':
    case 'patio':
    case 'workshop':
      return 'polished_concrete';
    case 'deck':
    case 'verandah':
    case 'alfresco':
      return 'decking';
    default:
      return null;
  }
}

// The floor finish a room shows: its own choice, else the default for its type, else the house floors.
// Colour follows the material: the house colour only applies while the house material is used.
export function resolveFloorFinish(room, base, catalogue = null) {
  const material = room.floor?.material ?? floorTypeDefault(room) ?? base.material;
  let colour = room.floor?.colour;
  if (!colour) {
    if (material === base.material) colour = base.colour;
    else {
      let pick = null;
      try {
        pick = catalogue?.finishes?.defaultColour?.(material) || catalogue?.finishes?.coloursFor?.(material)?.[0];
      } catch {
        pick = null;
      }
      colour = pick?.id || pick || (material === 'polished_concrete' ? '#b3b2ad' : material === 'decking' ? '#a47c55' : base.colour);
    }
  }
  return { material, colour };
}

const RAD = Math.PI / 180;

/**
 * The turn (degrees clockwise on the plan) that puts the building's walls on the plan axes, or null when they already are. Roofs and
 * slabs are built on an axis aligned grid, so a house that was turned on its lot is built in its own frame and the roof and slab
 * meshes are turned back into place (crisp roof edges at any angle). Length weighted, so short odd walls do not matter.
 */
export function dominantWallAngle(project) {
  let sx = 0;
  let sy = 0;
  const pts = [];
  for (const l of project.levels || []) {
    for (const w of l.walls || []) {
      const dx = w.b.x - w.a.x;
      const dy = w.b.y - w.a.y;
      const len = Math.hypot(dx, dy);
      if (len < 200 || !Number.isFinite(len)) continue;
      const a = Math.atan2(dy, dx) * 4;
      sx += Math.cos(a) * len;
      sy += Math.sin(a) * len;
      pts.push(w.a, w.b);
    }
  }
  if (!pts.length || Math.hypot(sx, sy) < 1e-6) return null;
  const deg = (Math.atan2(sy, sx) / 4) / RAD;
  if (Math.abs(deg) < 0.25) return null;
  const xs = pts.map((q) => q.x);
  const ys = pts.map((q) => q.y);
  return { deg, c: { x: (Math.min(...xs) + Math.max(...xs)) / 2, y: (Math.min(...ys) + Math.max(...ys)) / 2 } };
}

/** Very dark finishes (Monument, charcoal) go black under tone mapping and hide the roof form: keep their lightness above a floor. */
function liftDark(hexStr, minL) {
  try { return liftDarkHex(hexStr, minL); } catch { return hexStr; }
}

export function buildModel(project, opts = {}) {
  const { levelFilter = 'all', showRoof = true, statusView = 'proposed', catalogue = null, walk = false, detail = 'full' } = opts;
  const lib = opts.materials || createMaterialLibrary({ textures: false, catalogue });
  const root = new THREE.Group();
  root.name = 'plan-model';
  const fin = {
    externalWalls: merge(DEFAULT_FINISHES.externalWalls, project.finishes?.externalWalls),
    internalWalls: merge(DEFAULT_FINISHES.internalWalls, project.finishes?.internalWalls),
    roof: merge(DEFAULT_FINISHES.roof, project.finishes?.roof),
    fascia: merge(DEFAULT_FINISHES.fascia, project.finishes?.fascia),
    frames: merge(DEFAULT_FINISHES.frames, project.finishes?.frames),
    floors: merge(DEFAULT_FINISHES.floors, project.finishes?.floors),
  };
  Object.assign(fin, applySchemeToFinishes(fin, effectiveSchemeId(project)));
  const hex = (id) => (lib.hex ? lib.hex(id) : resolveHex(catalogue, id));
  const levels = [...project.levels].sort((a, b) => a.elevation - b.elevation);
  const filterIdx = levelFilter === 'all' ? levels.length : levels.findIndex((l) => l.id === levelFilter);
  const cutIdx = filterIdx < 0 ? levels.length : filterIdx; // levels with index <= cutIdx are shown
  const levelShown = (i) => levelFilter === 'all' || filterIdx < 0 || i <= filterIdx;
  const vis = (status) => {
    const s = status || 'new';
    if (statusView === 'both') return true;
    if (statusView === 'existing') return s !== 'new';
    return s !== 'demolish';
  };
  const tint = (status) => {
    if (statusView !== 'both') return null;
    const s = status || 'new';
    return s === 'new' ? 'new' : s === 'demolish' ? 'demolish' : null;
  };

  const groundY = (levels[0] ? levels[0].elevation / 1000 : 0) - SLAB.ground;
  // Grid work (slabs, roofs, the leftover floor) happens in the building's own frame when it is turned on the lot.
  const align = dominantWallAngle(project);
  let frameProject = project;
  if (align) {
    const lv = structuredClone(project.levels);
    rotateHouse({ levels: lv }, -align.deg, align.c);
    frameProject = { ...project, levels: lv };
  }
  const frameLevels = new Map(frameProject.levels.map((l) => [l.id, l]));
  const toFrame = (p) => (align ? G.rotatePoint(p, align.c, -align.deg) : p);
  // Put a mesh built in the building's frame back where it belongs (rotation about the vertical axis through align.c).
  const unframe = (mesh) => {
    if (!align || !mesh) return mesh;
    const phi = -align.deg * RAD;
    const cx = align.c.x / 1000;
    const cz = align.c.y / 1000;
    mesh.rotation.y = phi;
    mesh.position.x += cx - (cx * Math.cos(phi) + cz * Math.sin(phi));
    mesh.position.z += cz - (-cx * Math.sin(phi) + cz * Math.cos(phi));
    return mesh;
  };
  const grid = F.makeGrid(frameProject);
  const fpCache = new Map();
  const fpOf = (level) => {
    if (!fpCache.has(level.id)) fpCache.set(level.id, F.rasteriseLevel(grid, frameLevels.get(level.id) || level, vis));
    return fpCache.get(level.id);
  };

  const floorFinish = (room) => {
    const f = resolveFloorFinish(room, fin.floors, catalogue);
    return { ...f, hex: hex(f.colour) };
  };

  const ctx = {
    THREE, project, lib, catalogue, walk, statusView, groundY, grid, fin, hex, vis, tint, floorFinish,
  };

  // The top level of each building (or of the strata rows) that has panel walls: only its walls take the parapet.
  const panelTopLi = new Map();
  levels.forEach((lv, i) => { for (const w of lv.walls) if (w.panel) panelTopLi.set(w.building || '_rows', Math.max(panelTopLi.get(w.building || '_rows') ?? -1, i)); });

  const trimEntries = [];

  // Level by level -----------------------------------------------------------------------------
  levels.forEach((level, li) => {
    if (!levelShown(li)) return;
    const upper = levels[li + 1] || null;
    const group = new THREE.Group();
    group.name = `level:${level.name}`;
    group.userData = { levelId: level.id, decor: true };
    const elev = level.elevation / 1000;
    const fp = fpOf(level);
    const upperFp = upper ? fpOf(upper) : null;
    // floor voids (stair wells): cells of the slab and the default floor that are cut away
    const voidMask = level.voids?.length ? new Uint8Array(grid.nx * grid.ny) : null;
    if (voidMask) for (const v of level.voids) if (vis(v.status) && v.polygon?.length >= 3) F.rasterPolygon(grid, voidMask, v.polygon.map((q) => toFrame(q)));
    const slabMask = voidMask ? F.maskMinus(fp.footprint, voidMask) : fp.footprint;
    const rooms = level.rooms.filter((r) => vis(r.status));
    const walls = level.walls.filter((w) => vis(w.status) && G.wallLength(w) >= 10 && Number.isFinite(w.a.x + w.a.y + w.b.x + w.b.y));
    const shownIndoor = rooms.filter((r) => !r.outdoor && r.polygon.length >= 3);

    // slab body under the level footprint
    if (fp.any) {
      const isGround = li === 0;
      const b = new GeoBuilder();
      const rects = F.disjointRects(grid, slabMask);
      const y1 = elev - 0.003;
      const y0 = isGround ? groundY - 0.12 : elev - SLAB.upper;
      for (const r of rects) {
        const X0 = r.x0 / 1000;
        const X1 = r.x1 / 1000;
        const Z0 = r.y0 / 1000;
        const Z1 = r.y1 / 1000;
        b.quad('slab', [X0, y1, Z0], [X1, y1, Z0], [X1, y1, Z1], [X0, y1, Z1], [[X0, Z0], [X1, Z0], [X1, Z1], [X0, Z1]], [0, 1, 0]);
        if (!isGround) b.quad('slab', [X0, y0, Z0], [X1, y0, Z0], [X1, y0, Z1], [X0, y0, Z1], [[X0, Z0], [X1, Z0], [X1, Z1], [X0, Z1]], [0, -1, 0]);
        slabSides(b, grid, slabMask, r, y0, y1);
      }
      const mesh = makeMesh(b.build(), { slab: lib.get('concrete', '#b9b7b1') }, { decor: true, levelId: level.id }, { name: 'slab' });
      if (mesh) group.add(unframe(mesh));
    }

    // floors: one mesh per room, plus a default floor on wall-enclosed area with no room
    rooms.forEach((room, ri) => {
      if (room.outdoor && !room.roofed) return;
      if (room.polygon.length < 3) return;
      const f = floorFinish(room);
      const b = new GeoBuilder();
      const holes = (level.voids || []).filter((v) => v.polygon?.length >= 3 && v.polygon.every((q) => G.pointInPolygon(q, room.polygon))).map((v) => v.polygon);
      addFloorPoly(b, 'floor', room.polygon, elev + 0.0004 * (ri % 8), true, holes);
      const mesh = makeMesh(b.build(), { floor: lib.get(f.material, f.hex, { tint: tint(room.status) }) }, { kind: 'floor', id: room.id, levelId: level.id, finish: { material: f.material, colour: f.colour } }, { cast: false, name: `floor:${room.id}` });
      if (mesh) group.add(mesh);
      if (room.balustrade && !room.outdoor) addRoomBalustrade(ctx, group, level, room, levels.flatMap((l) => l.walls));
    });
    if (fp.any) {
      const leftover = new Uint8Array(grid.nx * grid.ny);
      let count = 0;
      for (let k = 0; k < leftover.length; k++) {
        if (fp.enclosed[k] && !fp.rooms[k] && !(voidMask && voidMask[k])) {
          leftover[k] = 1;
          count++;
        }
      }
      if (count > 2) {
        const b = new GeoBuilder();
        for (const r of F.disjointRects(grid, leftover)) {
          const X0 = r.x0 / 1000;
          const X1 = r.x1 / 1000;
          const Z0 = r.y0 / 1000;
          const Z1 = r.y1 / 1000;
          b.quad('floor', [X0, elev, Z0], [X1, elev, Z0], [X1, elev, Z1], [X0, elev, Z1], [[X0, Z0], [X1, Z0], [X1, Z1], [X0, Z1]], [0, 1, 0]);
        }
        const f = floorFinish({ type: 'other', floor: null });
        const mesh = makeMesh(b.build(), { floor: lib.get(f.material, f.hex) }, { kind: 'floor', id: `${level.id}:floor`, levelId: level.id, finish: { material: f.material, colour: f.colour } }, { cast: false, name: 'floor:default' });
        if (mesh) group.add(unframe(mesh));
      }
    }

    // walls and openings
    const joins = computeJoins(walls);
    const pEnds = walls.some((x) => x.panel) ? panelEnds(walls) : new Map();
    for (const w of walls) {
      let H = (w.height ?? level.height) / 1000;
      if (w.height == null && upper && upperFp?.any) {
        const target = (upper.elevation - level.elevation) / 1000 - SLAB.upper;
        if (target > H + 0.001) {
          const m = G.wallMid(w);
          const n = G.wallNormal(w);
          const off = (w.thickness || 100) / 2 + 150;
          if ([0, off, -off].some((o) => { const q = toFrame({ x: m.x + n.x * o, y: m.y + n.y * o }); return F.sampleMask(grid, upperFp.footprint, q.x, q.y); })) H = target;
        }
      }
      const cls = statusView === 'both' ? { kind: w.kind, outside: w.outside || 0 } : viewClass(w, shownIndoor);
      const outSide = cls.kind === 'interior' ? 0 : cls.outside;
      const wallOpenings = level.openings.filter((o) => o.wallId === w.id && vis(o.status));
      if (outSide && cls.kind !== 'interior' && tint(w.status) !== 'demolish') trimEntries.push({ w, elev, H, outSide, ops: wallOpenings, li });
      // Construction system: concrete panels are built by panels3d.js (real joints and openings); blockwork is a block textured wall with a parapet.
      const pSys = w.panel && cls.kind !== 'interior' && outSide ? w.panel.system : null;
      const topLevel = (panelTopLi.get(w.building || '_rows') ?? li) === li;
      let wallH = H;
      let skipBody = false;
      if (CONCRETE_PANELS.has(pSys)) {
        const pr = buildPanelWall(w, { baseY: elev, wallHeightMm: H * 1000, outSide, openings: wallOpenings, ends: pEnds.get(w.id), topLevel });
        const pmesh = makeMesh(pr.builder.build(PANEL_SLOTS), panelMaterials(lib, hex, fin, w.panel, merge(fin.internalWalls, null), tint(w.status)), {
          kind: 'wall', id: w.id, levelId: level.id, face: 'outside', panels: true,
        }, { name: `panels:${w.id}`, cast: tint(w.status) !== 'demolish', faceOf: PANEL_FACE_OF_SLOT });
        if (pmesh) group.add(pmesh);
        skipBody = pSys !== 'tilt_up_metal_upper';
        if (!skipBody) {
          // Metal cladding above the concrete: the standard wall body from the top of the panels, with the openings clipped to it.
          const dado = Math.min(w.panel.dadoMm, H * 1000 - 100);
          const ub = buildWallBody(w, { baseY: elev + dado / 1000, H: H - dado / 1000, outSide, openings: openingsAbove(wallOpenings, dado), join: joins.get(w.id) });
          const uext = merge(fin.externalWalls, w.finish);
          const uint = merge(fin.internalWalls, null);
          const ut = tint(w.status);
          const uExt = lib.get(uext.material || 'paint', hex(uext.colour), { tint: ut });
          const uInt = lib.get(uint.material || 'paint', hex(uint.colour), { tint: ut });
          const ures = ub.build(['out', 'in', 'edge']);
          const um = makeMesh(ures, { out: uExt, in: uInt, edge: uInt.map ? lib.get('paint', hex(uint.colour), { tint: ut, flat: true }) : uInt }, { kind: 'wall', id: w.id, levelId: level.id, face: 'outside' }, { name: `wall-upper:${w.id}`, cast: ut !== 'demolish', faceOf: FACE_OF_SLOT });
          if (um) group.add(um);
          // Below the dado only the inside lining of the wall is drawn (the concrete panels are the outside): a second full height
          // outside face would lie in the same plane as the panels and flicker against them.
          const lowOps = wallOpenings.filter((op) => (op.sill || 0) < dado - 50).map((op) => ({ ...op, height: Math.min((op.sill || 0) + op.height, dado) - (op.sill || 0) }));
          const lb = buildWallBody(w, { baseY: elev, H: dado / 1000, outSide, openings: lowOps, join: joins.get(w.id) });
          const lm = makeMesh(lb.build(['out', 'in', 'edge']), { out: HIDDEN_FACE, in: uInt, edge: HIDDEN_FACE }, { kind: 'wall', id: w.id, levelId: level.id, face: 'inside' }, { name: `wall-lining:${w.id}`, cast: false, faceOf: FACE_OF_SLOT });
          if (lm) group.add(lm);
          skipBody = true;
        }
      } else if (pSys === 'blockwork') wallH = H + (topLevel ? (w.panel.parapetMm || 0) / 1000 : 0);
      if (!skipBody) {
        const body = buildWallBody(w, { baseY: elev, H: wallH, outSide, openings: wallOpenings, join: joins.get(w.id) });
        const ext = merge(fin.externalWalls, cls.kind === 'interior' ? null : w.finish);
        const int = merge(fin.internalWalls, cls.kind === 'interior' ? w.finish : null);
        const t = tint(w.status);
        const extMat = pSys === 'blockwork' ? lib.get('blockwork', hex(ext.colour), { tint: t }) : lib.get(ext.material || 'paint', hex(ext.colour), { tint: t });
        const intMat = lib.get(int.material || 'paint', hex(int.colour), { tint: t });
        const edgeMat = intMat.map ? lib.get('paint', hex(int.colour), { tint: t, flat: true }) : intMat;
        const res = body.build(['out', 'in', 'edge']);
        const mesh = makeMesh(res, { out: extMat, in: intMat, edge: edgeMat }, {
          kind: 'wall', id: w.id, levelId: level.id, face: outSide ? 'outside' : 'inside',
        }, { name: `wall:${w.id}`, cast: t !== 'demolish', faceOf: FACE_OF_SLOT });
        if (mesh) group.add(mesh);
      }
      const t = tint(w.status);

      for (const o of wallOpenings) {
        const fit = buildOpeningFittings(w, o, { baseY: elev, H });
        if (!fit) continue;
        const ot = tint(o.status) || (t === 'demolish' ? 'demolish' : null);
        const frameHex = hex(fin.frames.colour);
        const fasciaHex = hex(fin.fascia.colour);
        const exterior = cls.kind !== 'interior';
        // Door leaves and the garage door are never left black: a dark frame colour gives a timber leaf, and the garage door takes a
        // lifted tone of the fascia so its panel lines read, with matt paint and no metal sheen to mirror a dark sky.
        const lum = (h) => { const c = new THREE.Color(h); return 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b; };
        // A commercial personnel door is a painted steel door in the roller door colour (never a timber leaf).
        const leafHex = project.mode === 'commercial'
          ? (project.finishes?.rollerDoor?.colour ? hex(project.finishes.rollerDoor.colour) : '#4b5158')
          : lum(frameHex) < 0.2 ? '#7a5233' : frameHex;
        // A commercial layout names its roller door colour (finishes.rollerDoor); otherwise the door follows the fascia.
        // A commercial roller door with no named colour (a strata layout straight off the card) takes the default door colour, and it
        // keeps its own colour (no lift) so it never reads as the wall. If it still sits too close to the wall colour it is darkened.
        const commercialRoller = o.kind === 'roller_door' && project.mode === 'commercial';
        const doorBase = o.kind === 'roller_door' && project.finishes?.rollerDoor?.colour
          ? hex(project.finishes.rollerDoor.colour)
          : commercialRoller ? ROLLER_DEFAULT_HEX : fasciaHex;
        let garageHex = commercialRoller ? doorBase : lum(doorBase) < 0.35 ? shade(doorBase, 0.35 / Math.max(0.05, lum(doorBase))) : doorBase;
        if (commercialRoller && fin.externalWalls?.colour) {
          const wallLum = lum(hex(fin.externalWalls.colour));
          if (Math.abs(lum(garageHex) - wallLum) < 0.18) garageHex = wallLum > 0.4 ? shade(garageHex, 0.55) : shade(garageHex, 1.6);
        }
        const mats = {
          frame: o.kind === 'garage_door' || o.kind === 'roller_door' ? lib.plain(garageHex, { tint: ot, rough: 0.55, metal: 0 }) : lib.frame(frameHex, { tint: ot }),
          glass: lib.glass({ tint: ot }),
          leaf: exterior ? lib.plain(leafHex, { tint: ot, rough: 0.55, metal: 0 }) : lib.plain('#e9e5dd', { tint: ot, rough: 0.6 }),
          handle: lib.plain('#b9bcc2', { tint: ot, rough: 0.35, metal: 0.8 }),
          panel: lib.plain(garageHex, { tint: ot, rough: 0.55, metal: 0 }),
          roller: lib.get('roller', garageHex, { tint: ot }),
          groove: lib.plain(shade(garageHex, 0.6), { tint: ot }),
        };
        const SLOTS = ['frame', 'leaf', 'panel', 'handle', 'roller', 'groove', 'glass'];
        const om = makeMesh(fit.build(SLOTS), mats, { kind: 'opening', id: o.id, levelId: level.id, openingKind: o.kind, wallId: w.id }, { name: `opening:${o.id}` });
        if (om) group.add(om);
        // The moving part (door leaf, sliding sash, rolling panel) is its own mesh so the walk-through can animate it.
        const mres = fit.moving?.build(SLOTS);
        if (mres && fit.motion) {
          const mo = fit.motion;
          const pivot = mo.pivot || [0, 0, 0];
          if (mo.pivot) mres.geometry.translate(-pivot[0], -pivot[1], -pivot[2]);
          const lm = makeMesh(mres, mats, { kind: 'opening', id: o.id, levelId: level.id, openingKind: o.kind, wallId: w.id, leaf: true, motion: { ...mo } }, { name: `leaf:${o.id}` });
          if (lm) {
            lm.position.set(pivot[0], pivot[1], pivot[2]);
            group.add(lm);
          }
        } else if (mres) {
          const lm = makeMesh(mres, mats, { kind: 'opening', id: o.id, levelId: level.id, openingKind: o.kind, wallId: w.id, leaf: true }, { name: `leaf:${o.id}` });
          if (lm) group.add(lm);
        }
      }
    }

    // edge protection round floor voids: glass and rail on the open edges (half walls are real walls)
    for (const v of level.voids || []) if (v.rail === 'balustrade' && vis(v.status) && v.polygon?.length >= 3) addRoomBalustrade(ctx, group, level, { polygon: v.polygon, id: v.id, status: v.status }, levels.flatMap((l) => l.walls));

    // decks, stairs, furniture
    for (const room of rooms) if (room.outdoor && !room.roofed && room.polygon.length >= 3) addDeck(ctx, group, level, room, walls);
    for (const s of level.stairs) {
      const rise = upper ? (upper.elevation - level.elevation) / 1000 : (project.settings?.floorToFloor || 3000) / 1000;
      addStair(ctx, group, level, s, rise);
    }
    for (const f of level.furniture) addFurniture(ctx, group, level, f);

    // ceilings in walk mode only
    if (walk || (showRoof && levelFilter === 'all')) {
      const b = new GeoBuilder();
      for (const room of rooms) {
        if (room.outdoor) continue;
        addFloorPoly(b, 'ceil', room.polygon, elev + (room.ceilingMm ?? level.height) / 1000, false);
      }
      const mesh = makeMesh(b.build(), { ceil: lib.plain('#f4f2ee', { rough: 0.95 }) }, { decor: true, levelId: level.id }, { cast: false, name: 'ceiling' });
      if (mesh) group.add(mesh);
    }
    root.add(group);
  });

  // trim: base course, downpipes, awnings, porch, sills, signage
  try { addBuildingTrim(ctx, root, trimEntries, { detail }); } catch (e) { console.warn('[trim]', e?.message); }

  // tanks (site items, shown with the ground level)
  for (const tank of project.site?.tanks || []) {
    if (!vis(tank.status)) continue;
    addTank(ctx, root, tank, levels[0]?.id);
  }

  // roofs
  if (showRoof) {
    levels.forEach((level, li) => {
      if (!levelShown(li)) return;
      if (levelFilter !== 'all' && filterIdx >= 0 && li >= filterIdx) return; // cutaway: no roof on the cut level or above
      if (level.roof?.enabled === false) return;
      // Catalogue buildings (bldg) are roofed by the catalogue 3D module, with their own heights and roof forms. A catalogue building whose record is
      // not in this project (a shed placed on a lot as a residential design) has no such module: it gets a derived roof (src/model/derived-roof.js).
      const fl = frameLevels.get(level.id) || level;
      const derived = derivedRoof(project, fl, project.placedHouse?.name || project.titleBlock?.projectName || project.name || '');
      const isRecorded = (e) => e.bldg && !isOrphanCatalogue(project, e);
      const hasCat = level.walls.some(isRecorded) || level.rooms.some(isRecorded);
      const fp = hasCat ? F.rasteriseLevel(grid, { ...fl, walls: fl.walls.filter((w) => !isRecorded(w)), rooms: fl.rooms.filter((r) => !isRecorded(r)) }, vis) : fpOf(level);
      if (!fp.any) return;
      // An upper level with its own roof turned off (a mezzanine inside a shed) sits under this roof, so it does not cut a hole in it.
      const upper = levels[li + 1] && levels[li + 1].roof?.enabled !== false ? levels[li + 1] : null;
      const upperFp = upper ? fpOf(upper) : null;
      const { builder } = buildLevelRoof({
        grid, footprint: fp.footprint, above: upperFp?.any ? upperFp.footprint : null,
        H0: (level.elevation + level.height) / 1000,
        // Concrete walls with a parapet hide the roof: it stops at the wall (no overhang).
        roof: (() => {
          const own = derived ? derived.roof : level.roof || {};
          const rf = level.walls.some((w) => w.panel && !w.bldg && w.panel.parapetMm > 0) ? { ...own, overhang: 0 } : own;
          return rf.gablets?.length ? { ...rf, gablets: rf.gablets.map((g) => ({ ...g, ...toFrame({ x: g.x, y: g.y }) })) } : rf;
        })(),
      });
      const res = builder.build();
      if (!res) return;
      const ext = fin.externalWalls;
      const mats = {
        roof: lib.get(fin.roof.material || 'corrugated', liftDark(hex(fin.roof.colour), 0.27), { side: 'double' }),
        fascia: lib.plain(hex(fin.fascia.colour), { rough: 0.5, metal: 0.3 }),
        gable: lib.get(ext.material || 'paint', hex(ext.colour)),
      };
      const mesh = makeMesh(res, mats, {
        kind: 'roof', id: `${level.id}:roof`, levelId: level.id,
      }, { name: `roof:${level.name}`, cast: !walk, faceOf: FACE_OF_SLOT });
      if (mesh) root.add(unframe(mesh));
    });
  }

  // catalogue buildings: roofs and the extras each type draws (dock levellers, canopies, skylights)
  if (showRoof || project.commercial?.buildings?.length) { try { addCatalogue3D(ctx, root, project, { showRoof, detail }); } catch (e) { console.warn('[catalogue 3D]', e?.message); } }

  // ground last so it can size itself to the model
  const bounds = modelBounds(root);
  // Whenever a lot is loaded the site is built: terrain with the aerial (when present), boundary, neighbours, labels and envelope.
  // The elevation grid is optional (flat ground at slab level without it). Without a lot the old flat disc stays.
  const terrain = siteReady(project) ? addSiteTerrain(ctx, root, project, { texture: opts.siteTexture || null, edgeColour: opts.siteEdgeColour || null, wideTexture: opts.siteWideTexture || null, wideEdgeColour: opts.siteWideEdgeColour || null, showContours: !!opts.showContours, bakeGround: !!opts.bakeGround, detail }) : null;
  const groundR = terrain ? terrain.outerR : addGround(ctx, root, bounds, null);
  root.userData = { groundY, groundR, levelIds: levels.map((l) => l.id), cutIdx };
  return root;
}

// Side faces of a slab rectangle where the neighbouring cell is outside the footprint.
function slabSides(b, grid, mask, r, y0, y1) {
  const out = (i, j) => {
    if (i < 0 || j < 0 || i >= grid.nx || j >= grid.ny) return true;
    return !mask[j * grid.nx + i];
  };
  const runs = (count, test) => {
    const res = [];
    let s = -1;
    for (let k = 0; k <= count; k++) {
      const hit = k < count && test(k);
      if (hit && s < 0) s = k;
      if (!hit && s >= 0) {
        res.push([s, k]);
        s = -1;
      }
    }
    return res;
  };
  const c = grid.cell;
  const nI = r.i1 - r.i0 + 1;
  const nJ = r.j1 - r.j0 + 1;
  for (const [s, e] of runs(nI, (k) => out(r.i0 + k, r.j0 - 1))) {
    const xa = (r.x0 + s * c) / 1000;
    const xb = (r.x0 + e * c) / 1000;
    const z = r.y0 / 1000;
    b.quad('slab', [xa, y0, z], [xb, y0, z], [xb, y1, z], [xa, y1, z], [[xa, y0], [xb, y0], [xb, y1], [xa, y1]], [0, 0, -1]);
  }
  for (const [s, e] of runs(nI, (k) => out(r.i0 + k, r.j1 + 1))) {
    const xa = (r.x0 + s * c) / 1000;
    const xb = (r.x0 + e * c) / 1000;
    const z = r.y1 / 1000;
    b.quad('slab', [xa, y0, z], [xb, y0, z], [xb, y1, z], [xa, y1, z], [[xa, y0], [xb, y0], [xb, y1], [xa, y1]], [0, 0, 1]);
  }
  for (const [s, e] of runs(nJ, (k) => out(r.i0 - 1, r.j0 + k))) {
    const za = (r.y0 + s * c) / 1000;
    const zb = (r.y0 + e * c) / 1000;
    const x = r.x0 / 1000;
    b.quad('slab', [x, y0, za], [x, y0, zb], [x, y1, zb], [x, y1, za], [[za, y0], [zb, y0], [zb, y1], [za, y1]], [-1, 0, 0]);
  }
  for (const [s, e] of runs(nJ, (k) => out(r.i1 + 1, r.j0 + k))) {
    const za = (r.y0 + s * c) / 1000;
    const zb = (r.y0 + e * c) / 1000;
    const x = r.x1 / 1000;
    b.quad('slab', [x, y0, za], [x, y0, zb], [x, y1, zb], [x, y1, za], [[za, y0], [zb, y0], [zb, y1], [za, y1]], [1, 0, 0]);
  }
}
