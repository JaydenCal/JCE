// 2D plan editor. Canvas 2D, DPR aware, redraws batched with requestAnimationFrame.
// createEditor2D(element, store, { catalogue }) -> { setActive, zoomToFit, dispose, ... }

import * as G from '../model/geometry.js';
import { applyOp, findEntity } from '../model/ops.js';
import * as M from './math.js';
import { readTheme } from './theme.js';
import { buildScene, drawGrid, drawWideAerial, wideAerialExtent, drawUnderlay, drawGhostLevel, drawRooms, drawRoomLabels, drawWalls } from './draw-plan.js';
import { drawOpenings, drawStairs, drawFurniture, drawTanks } from './draw-items.js';
import { drawSite, drawCredits } from './draw-site.js';
import { drawOverlayLegend, floatingPanelBoxes } from './draw-overlays.js';
import { drawArrangeOverlay, drawBreachWalls, drawSchemeTint } from './draw-lotplan.js';
import { nearestEdge, toggleEdge, isCorner } from '../site/frontage.js';
import { drawOverallDims, drawSelection, drawHover, drawNorthArrow, drawScaleBar } from './draw-annot.js';
import { loadBitmap, removeImage, registerUnderlayEditor, setUnderlayFromBlob, setUnderlayFromCanvas } from './underlay.js';
import { clashIds, createClashNotifier } from './clash.js';
import { KEY_TO_TOOL } from './tools-meta.js';
import { createSelectTool } from './tool-select.js';
import { createMoveHouseTool } from './tool-movehouse.js';
import { createRotateTool } from './tool-rotate.js';
import { createCommercialTool } from '../commercial/ui/tool-commercial.js';
import { drawCommercial, commercialExtents } from '../commercial/draw2d.js';
import { createHardstandTool, createCarparkTool } from '../commercial/ui/tool-hardstand.js';
import { createPaveTool } from './tool-pave.js';
import { createDrivePITool } from './tool-drivepi.js';
import { buildingHull, deriveDriveway, deriveDriveways } from '../site/lotplan.js';
import { createLabelLayer } from './label-layer.js';
import { createDrawTools } from './tool-draw.js';
import { createPlaceTools } from './tool-place.js';
import { createMiscTools } from './tool-misc.js';
import { createExistingTool } from './tool-existing.js';
import { toast } from '../ui/toast.js';
import { openPopover } from '../ui/popover.js';
import { h, isTyping } from '../ui/dom.js';
import { setTool } from '../ui/toolstate.js';
import { driveClick, DRIVE_ENTER_FROM, driveWorksPoints, allInView } from './drivepi-autoenter.js';

const RIGHT_DRAG_PX = 4;

export function createEditor2D(element, store, { catalogue } = {}) {
  const canvas = h('canvas', { class: 'ps-plan-canvas', tabindex: '0', 'aria-label': 'Floor plan canvas' });
  canvas.style.touchAction = 'none';
  const overlay = h('div', { class: 'ps-plan-overlay' });
  element.append(canvas, overlay);
  const g2 = canvas.getContext('2d');

  const state = {
    view: { scale: M.DEFAULT_SCALE, ox: 60, oy: 60 },
    size: { w: 0, h: 0 },
    autoFit: false,
    inset: { left: 0, right: 0, top: 0, bottom: 0 },
    dpr: 1,
    theme: readTheme(element),
    active: false,
    rev: 0,
    scene: null,
    sceneKey: '',
    pointer: null,
    hover: null,
    preview: null,
    space: false,
    pan: null,
    gesture: null,
    toolId: null,
    overlay: null,
    popover: null,
    underlayKey: null,
    underlayBitmap: null,
    underlayMissing: false,
    wideKey: null,
    wideBitmap: null,
    calibrating: false,
    rclick: null,
    rotAcc: 0,
    clashSet: new Set(),
    clashRev: -1,
    hadPreview: false,
    fitted: false,
    raf: 0,
    disposed: false,
  };
  const pointers = new Map();
  let current = null;
  let tools = {};

  // Context handed to every tool ------------------------------------------------------------------
  const ed = {
    store,
    catalogue,
    overlay,
    canvas,
    get view() {
      return state.view;
    },
    get size() {
      return state.size;
    },
    get theme() {
      return state.theme;
    },
    get state() {
      return state;
    },
    project: () => state.preview || store.project,
    level: () => store.level(),
    isGround: (level = store.level()) => M.groundLevel(store.project)?.id === level.id,
    visible: (status) => M.statusVisible(status, store.ui.statusView),
    def: (id) => catalogue?.getFurniture?.(id) || null,
    furnSize: (f) => M.furnitureSize(f, catalogue?.getFurniture?.(f.item)),
    toScreen: (p) => M.worldToScreen(state.view, p),
    toWorld: (s) => M.screenToWorld(state.view, s),
    snapOn: () => !!store.ui.snap,
    snapMm: () => store.project.settings?.snapMm || 50,
    // Snap a world point using grid, wall ends and extra points. Alt bypasses.
    snap(world, { alt = false, endpoints = true, extraPoints = [] } = {}) {
      return M.snapPoint(world, {
        level: store.level(),
        scale: state.view.scale,
        snapMm: ed.snapMm(),
        snapOn: ed.snapOn(),
        alt,
        endpoints,
        extraPoints,
        visible: (w) => ed.visible(w.status),
      });
    },
    hit(world, kinds) {
      return M.hitTest(store.project, store.level(), world, {
        scale: state.view.scale,
        kinds,
        visible: ed.visible,
        furnSize: ed.furnSize,
        tanks: ed.isGround(),
      });
    },
    // Run a registry operation; report failures in a toast instead of throwing.
    run(op, args, { quiet = false } = {}) {
      try {
        return store.run(op, args);
      } catch (e) {
        if (!quiet) toast(e?.message || 'That change was not possible', { kind: 'warn' });
        return null;
      }
    },
    apply(label, fn) {
      try {
        return store.apply(label, fn);
      } catch (e) {
        toast(e?.message || 'That change was not possible', { kind: 'warn' });
        return null;
      }
    },
    select: (id) => store.select(id),
    setHint(text) {
      store.emit('plan:hint', text || '');
    },
    draw: () => requestDraw(),
    setPreview(project) {
      state.preview = project;
      requestDraw();
    },
    // Show the result of `fn` on a copy of the project while a drag is in progress.
    previewFn(fn) {
      const copy = structuredClone(store.project);
      try {
        fn(copy);
        state.preview = copy;
      } catch {
        state.preview = null;
      }
      requestDraw();
      return state.preview;
    },
    previewOp(name, args) {
      return ed.previewFn((p) => applyOp(p, name, args, store.opContext()));
    },
    clearPreview() {
      if (state.preview) {
        state.preview = null;
        requestDraw();
      }
    },
    popover(opts) {
      state.popover?.close();
      state.popover = openPopover(overlay, { ...opts, onCancel: () => { state.popover = null; opts.onCancel?.(); } });
      return state.popover;
    },
    closePopover() {
      state.popover?.close();
      state.popover = null;
    },
    hasPopover: () => !!state.popover && !state.popover.closed,
    startPan(ev) {
      state.pan = { sx: ev.screen.x, sy: ev.screen.y, ox: state.view.ox, oy: state.view.oy };
      updateCursor();
    },
    setTool: (id, arg) => setTool(store, id, arg),
    toast,
    getUnderlayBitmap: () => state.underlayBitmap,
    startCalibration: () => api.startCalibration(),
  };

  // Rendering -------------------------------------------------------------------------------------------
  function requestDraw() {
    if (state.raf || state.disposed) return;
    state.raf = requestAnimationFrame(render);
  }

  function resize() {
    const w = element.clientWidth;
    const hgt = element.clientHeight;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    if (w === state.size.w && hgt === state.size.h && dpr === state.dpr) return;
    state.size = { w, h: hgt };
    state.dpr = dpr;
    canvas.width = Math.max(1, Math.round(w * dpr));
    canvas.height = Math.max(1, Math.round(hgt * dpr));
    // A view the person has not moved follows the stage size (window resize, bottom sheet opening).
    if (state.active && w > 0 && (!state.fitted || state.autoFit)) zoomToFit();
    requestDraw();
  }

  function sceneFor(project, level) {
    const key = `${state.rev}|${level.id}|${store.ui.statusView}`;
    if (project === store.project && state.scene && state.sceneKey === key) return state.scene;
    const scene = buildScene(project, level, store.ui.statusView);
    if (project === store.project) {
      state.scene = scene;
      state.sceneKey = key;
    }
    return scene;
  }

  // Furniture clashes ---------------------------------------------------------------------------------------
  const notifier = createClashNotifier();
  const nameOf = (project, id) => {
    for (const l of project.levels) {
      const f = l.furniture.find((x) => x.id === id);
      if (f) return catalogue?.getFurniture?.(f.item)?.name || String(f.item).replace(/[_-]+/g, ' ');
    }
    return 'Furniture';
  };
  function announce(project, ids) {
    if (ids.length === 1) toast(`${nameOf(project, ids[0])} clips a wall`, { kind: 'warn', timeout: 3600 });
    else toast(`${ids.length} items clip walls`, { kind: 'warn', timeout: 3600 });
  }
  // The clash set for what is on screen. A drag preview is checked live; a settled project is cached per revision.
  function currentClashes(project) {
    if (project !== store.project) {
      state.hadPreview = true;
      const live = clashIds(project, catalogue);
      notifier.notify(live, (ids) => announce(project, ids));
      return live;
    }
    if (state.clashRev !== state.rev) {
      state.clashSet = clashIds(project, catalogue);
      state.clashRev = state.rev;
    }
    if (state.hadPreview) {
      state.hadPreview = false;
      notifier.notify(state.clashSet, (ids) => announce(project, ids));
    }
    return state.clashSet;
  }
  ed.clashes = (project) => clashIds(project || store.project, catalogue);

  function render() {
    state.raf = 0;
    if (state.disposed || !state.active || !state.size.w || !state.size.h) return;
    const project = ed.project();
    const level = project.levels.find((l) => l.id === store.ui.activeLevelId) || project.levels[0];
    const scene = sceneFor(project, level);
    const ground = M.groundLevel(project)?.id === level.id;
    const tanks = (project.site?.tanks || []).filter((t) => ed.visible(t.status));
    const st = {
      view: state.view,
      size: state.size,
      theme: state.theme,
      project,
      level,
      statusView: store.ui.statusView,
      tool: store.ui.tool,
      underlayBitmap: state.underlayBitmap,
      wideBitmap: state.wideBitmap,
      frontageEdit: !!store.ui.frontageEdit,
      overlay: state.overlay,
      selectedRow: state.selectedRow || store.ui.commercialRow || null,
      selectedBuilding: store.ui.commercialBuilding || null,
      furnSize: ed.furnSize,
      scaleRight: !!document.querySelector('.lc-root:not([hidden])'),
      avoidBoxes: floatingPanelBoxes(canvas),
    };
    const clashes = currentClashes(project);
    // In a commercial layout every upright label is collected and placed clear of the others (src/editor2d/label-layer.js).
    const labels = project.mode === 'commercial' ? createLabelLayer(g2) : null;
    const ctx = labels ? labels.ctx : g2;
    ctx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);
    ctx.fillStyle = state.theme.c.canvas;
    ctx.fillRect(0, 0, state.size.w, state.size.h);
    drawGrid(ctx, st);
    drawWideAerial(ctx, st);
    drawUnderlay(ctx, st);
    drawSite(ctx, st);
    drawGhostLevel(ctx, st, M.levelBelow(project, level));
    drawRooms(ctx, st, scene);
    drawWalls(ctx, st, scene);
    drawSchemeTint(ctx, st);
    drawCommercial(ctx, st);
    drawOpenings(ctx, st, scene);
    drawStairs(ctx, st, level, M.levelBelow(project, level));
    drawFurniture(ctx, st, level, catalogue, clashes);
    drawTanks(ctx, st, tanks, { ghost: !ground });
    drawRoomLabels(ctx, st, scene);
    drawOverallDims(ctx, st, scene);
    const found = store.ui.selection ? findEntity(project, store.ui.selection) : null;
    const sel = found && found.kind !== 'level' ? { kind: found.kind, id: found.item.id, item: found.item } : null;
    if (state.hover && (!sel || state.hover.id !== sel.id) && !state.pan) drawHover(ctx, st, scene, state.hover);
    drawSelection(ctx, st, scene, sel);
    current?.draw?.(ctx, st, ed);
    drawBreachWalls(ctx, st);
    drawArrangeOverlay(ctx, st);
    if (labels) labels.flush({ w: state.size.w * state.dpr, h: state.size.h * state.dpr });
    drawOverlayLegend(g2, st); // after every plan layer: nothing can cover it
    drawNorthArrow(g2, st);
    drawScaleBar(g2, st);
    drawCredits(g2, st);
  }

  // View ---------------------------------------------------------------------------------------------------
  function fitBounds() {
    const project = store.project;
    const level = store.level();
    const pts = [...G.levelPoints(level)];
    if (ed.isGround(level)) for (const t of project.site?.tanks || []) pts.push({ x: t.x - t.diameter / 2, y: t.y - t.diameter / 2 }, { x: t.x + t.diameter / 2, y: t.y + t.diameter / 2 });
    if (!pts.length) pts.push(...project.levels.flatMap(G.levelPoints));
    pts.push(...commercialExtents(project));
    const lot = project.site?.lot;
    if (lot?.boundary?.length) {
      // With a lot, frame the lot (and the design) rather than the whole aerial image around it.
      const bb = G.bbox(lot.boundary);
      const m = Math.max(bb.w, bb.h) * 0.15;
      pts.push({ x: bb.minX - m, y: bb.minY - m }, { x: bb.maxX + m, y: bb.maxY + m });
      return G.bbox(pts);
    }
    const u = project.site?.underlay;
    if (u && state.underlayBitmap) pts.push(...M.underlayCorners(u, state.underlayBitmap.w, state.underlayBitmap.h));
    return G.bbox(pts);
  }

  // Frame the selected building (or the house) closely, or the whole development: buildings plus the driveway, not the lot.
  function zoomToRegion(pts, marginMm) {
    if (!pts.length || !state.size.w) return;
    const bb = G.bbox(pts);
    const v = M.fitView({ cx: (bb.minX + bb.maxX) / 2, cy: (bb.minY + bb.maxY) / 2, w: bb.w + 2 * marginMm, h: bb.h + 2 * marginMm }, state.size, { padding: 48, minScale: 1e-6 });
    state.autoFit = false;
    state.view = v;
    emitZoom();
    requestDraw();
  }
  function zoomToBuilding() {
    let pts = [];
    try { pts = buildingHull(store.project); } catch { pts = []; }
    if (!pts.length) pts = (store.level()?.walls || []).flatMap((w) => [w.a, w.b]);
    zoomToRegion(pts, 3000);
  }
  function zoomToDevelopment() {
    let pts = [];
    try { pts = buildingHull(store.project); } catch { pts = []; }
    if (!pts.length) pts = (store.level()?.walls || []).flatMap((w) => [w.a, w.b]);
    try { for (const d of deriveDriveways(store.project)) pts = [...pts, ...d.polygon, ...(d.crossover?.polygon || [])]; } catch { /* no driveway */ }
    for (const l of store.project.levels || []) for (const w of l.walls || []) pts.push(w.a, w.b);
    zoomToRegion(pts, 5000);
  }

  // The Driveway PI tool opens with the building and the street frontage both on screen: pan and zoom to them when either is off screen.
  function showDriveWorks() {
    if (!state.size.w || !state.active) return;
    let hull = [];
    try { hull = buildingHull(store.project); } catch { hull = []; }
    const pts = driveWorksPoints(store.project, hull);
    if (pts.length && !allInView(state.view, state.size, pts, { inset: state.inset })) zoomToRegion(pts, 4000);
  }

  function zoomToFit() {
    if (!state.size.w) {
      state.fitted = false;
      return;
    }
    // Margins that overlay cards cover (the lot card): frame the plan in the clear area.
    const ins = state.inset;
    const clear = { w: Math.max(40, state.size.w - ins.left - ins.right), h: Math.max(40, state.size.h - ins.top - ins.bottom) };
    const v = M.fitView(fitBounds(), clear, { padding: Math.min(84, Math.max(54, clear.w * 0.08)), minScale: 1e-6 });
    state.view = { ...v, ox: v.ox + ins.left, oy: v.oy + ins.top };
    state.fitted = true;
    state.autoFit = true;
    emitZoom();
    requestDraw();
  }

  function emitZoom() {
    store.emit('plan:zoom', { scale: state.view.scale });
  }

  // Zoom out as far as it takes to see the whole lot with a margin, and a bit beyond, on any lot size.
  function dynMinScale() {
    try {
      const v = M.fitView(fitBounds(), state.size, { padding: 40, minScale: 1e-6 });
      return Math.min(M.MIN_SCALE, v.scale * 0.5);
    } catch { return M.MIN_SCALE; }
  }

  function zoomBy(factor, about) {
    state.autoFit = false;
    state.view = M.zoomAt(state.view, about || { x: state.size.w / 2, y: state.size.h / 2 }, factor, dynMinScale());
    emitZoom();
    requestDraw();
  }

  function updateCursor() {
    canvas.style.cursor = state.pan ? 'grabbing' : state.space ? 'grab' : current?.cursor?.() || 'default';
  }

  // Pointer input ----------------------------------------------------------------------------------------------
  function evFrom(e) {
    const r = canvas.getBoundingClientRect();
    const screen = { x: e.clientX - r.left, y: e.clientY - r.top };
    return { world: M.screenToWorld(state.view, screen), screen, shift: e.shiftKey, alt: e.altKey, ctrl: e.ctrlKey || e.metaKey, button: e.button, type: e.pointerType, raw: e };
  }

  function setPointer(ev) {
    state.pointer = ev;
    store.emit('plan:cursor', { x: Math.round(ev.world.x), y: Math.round(ev.world.y) });
  }

  function beginGesture() {
    const pts = [...pointers.values()];
    const [a, b] = pts;
    state.gesture = { dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 };
    current?.cancel?.();
    state.pan = null;
    // A finger left over after a pinch must not act on the tool when it lifts.
    state.ignoreUntilUp = true;
  }

  function onPointerDown(e) {
    if (!state.active) return;
    canvas.focus({ preventScroll: true });
    const ev = evFrom(e);
    pointers.set(e.pointerId, ev.screen);
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {
      /* synthetic pointers have no capture */
    }
    if (pointers.size === 2) {
      const pts = [...pointers.values()].map((q) => ({ x: q.x, y: q.y, world: M.screenToWorld(state.view, q) }));
      if (e.pointerType === 'touch' && current?.twistStart?.(pts)) { state.twisting = true; state.ignoreUntilUp = true; state.pan = null; return; }
      beginGesture();
      return;
    }
    if (pointers.size > 2) return;
    setPointer(ev);
    if (e.button === 1 || (e.button === 0 && state.space)) {
      e.preventDefault();
      ed.startPan(ev);
      return;
    }
    if (e.button === 2) {
      // Right button: drag pans, a click without moving starts a quick measure.
      e.preventDefault();
      state.rclick = { sx: ev.screen.x, sy: ev.screen.y, moved: false };
      return;
    }
    if (e.button !== 0) return;
    if (store.ui.frontageEdit && store.project.site?.lot?.boundary?.length) {
      // "Confirm your street frontage": a click on a boundary edge toggles it as front or not.
      const lot = store.project.site.lot;
      const i = nearestEdge(lot.boundary, ev.world, 24 / state.view.scale);
      if (i >= 0) {
        store.apply('Toggle frontage edge', (p) => {
          p.site.lot.frontEdges = toggleEdge(p.site.lot.frontEdges || [], i);
          p.site.lot.cornerLot = isCorner(p.site.lot, p.site.lot.frontEdges);
          p.site.lot.frontageConfirmed = false;
        });
      }
      return;
    }
    if (ed.hasPopover()) {
      current?.cancel?.();
      ed.closePopover();
      return;
    }
    // Driveway PIs: a click on the driveway with Select or Move house switches to the Driveway PIs tool and counts as a centreline click there;
    // a click off the driveway returns to the tool the person was on, and is handled by it.
    if (store.ui.tool === 'drivepi' && state.drivePrev) {
      if (!driveClick(store.project, ev.world, state.view.scale)) { const back = state.drivePrev; state.drivePrev = null; setTool(store, back); }
    } else if (DRIVE_ENTER_FROM.includes(store.ui.tool)) {
      const dc = driveClick(store.project, ev.world, state.view.scale);
      if (dc) {
        const from = store.ui.tool;
        setTool(store, 'drivepi');
        if (store.ui.tool === 'drivepi') {
          state.drivePrev = from;
          if (dc.hit) current?.pointerDown?.(ev);
          return;
        }
      }
    }
    current?.pointerDown?.(ev);
  }

  function onPointerMove(e) {
    if (!state.active) return;
    const ev = evFrom(e);
    if (pointers.has(e.pointerId)) pointers.set(e.pointerId, ev.screen);
    if (state.twisting && pointers.size >= 2) { current?.twistMove?.([...pointers.values()]); requestDraw(); return; }
    if (state.gesture && pointers.size >= 2) {
      const [a, b] = [...pointers.values()];
      const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
      const cx = (a.x + b.x) / 2;
      const cy = (a.y + b.y) / 2;
      state.autoFit = false;
      state.view = M.panBy(state.view, cx - state.gesture.cx, cy - state.gesture.cy);
      state.view = M.zoomAt(state.view, { x: cx, y: cy }, dist / state.gesture.dist, dynMinScale());
      state.gesture = { dist, cx, cy };
      emitZoom();
      requestDraw();
      return;
    }
    if (state.ignoreUntilUp) return;
    setPointer(ev);
    if (state.rclick && !state.rclick.moved && !state.pan && Math.hypot(ev.screen.x - state.rclick.sx, ev.screen.y - state.rclick.sy) >= RIGHT_DRAG_PX) {
      state.rclick.moved = true;
      ed.startPan({ screen: { x: state.rclick.sx, y: state.rclick.sy } });
    }
    if (state.pan) {
      state.autoFit = false;
      state.view = { scale: state.view.scale, ox: state.pan.ox + (ev.screen.x - state.pan.sx), oy: state.pan.oy + (ev.screen.y - state.pan.sy) };
      requestDraw();
      return;
    }
    current?.pointerMove?.(ev);
    if (!e.buttons && store.ui.tool === 'select') {
      const hit = ed.hit(ev.world);
      if (hit?.id !== state.hover?.id) {
        state.hover = hit;
        updateCursor();
        requestDraw();
      }
    }
    requestDraw();
  }

  // A right click that did not drag: start the measure tool at that point. The next click finishes it.
  function quickMeasure(ev) {
    state.popover?.close();
    state.popover = null;
    if (store.ui.tool !== 'measure') setTool(store, 'measure');
    tools.measure?.startAt?.(ev);
  }

  function onPointerUp(e) {
    if (!state.active) return;
    const ev = evFrom(e);
    const had = pointers.delete(e.pointerId);
    try {
      canvas.releasePointerCapture(e.pointerId);
    } catch {
      /* not captured */
    }
    if (state.twisting) {
      if (pointers.size < 2) { state.twisting = false; current?.twistEnd?.(); }
      if (!pointers.size) state.ignoreUntilUp = false;
      return;
    }
    if (state.gesture) {
      if (pointers.size < 2) state.gesture = null;
      if (!pointers.size) state.ignoreUntilUp = false;
      return;
    }
    if (state.ignoreUntilUp) {
      if (!pointers.size) state.ignoreUntilUp = false;
      return;
    }
    if (!had) return;
    if (state.rclick && (e.button === 2 || e.type === 'pointercancel')) {
      const rc = state.rclick;
      state.rclick = null;
      if (rc.moved || e.type === 'pointercancel') {
        state.pan = null;
        updateCursor();
        requestDraw();
      } else if (!current?.rightClick?.(ev)) quickMeasure(ev); // the Driveway PI tool uses a right click on a PI to delete it
      return;
    }
    if (state.pan) {
      state.pan = null;
      updateCursor();
      requestDraw();
      return;
    }
    current?.pointerUp?.(ev);
    requestDraw();
  }

  function onPointerLeave() {
    state.hover = null;
    store.emit('plan:cursor', null);
    current?.pointerLeave?.();
    updateCursor();
    requestDraw();
  }

  function onWheel(e) {
    if (!state.active) return;
    e.preventDefault();
    const r = canvas.getBoundingClientRect();
    // Shift and scroll turns furniture (or stairs) while placing or selected, 15 degrees a notch.
    if (e.shiftKey && current?.canRotate?.()) {
      state.rotAcc += (e.deltaY || e.deltaX) * (e.deltaMode === 1 ? 16 : 1);
      if (Math.abs(state.rotAcc) >= 40) {
        current.rotateBy(state.rotAcc > 0 ? 15 : -15);
        state.rotAcc = 0;
      }
      return;
    }
    const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 300 : 1;
    // Owner 18/11/2026: scroll zoom was too slow on large lots (about 25 notches from 2% to 100%). About 1.35x a notch now, and a
    // larger step while zoomed far out, so a big lot reaches building scale in a handful of notches.
    const far = state.view && state.view.scale < 0.02 ? 1.5 : 1;
    const k = (e.ctrlKey ? 0.012 : 0.003) * far;
    zoomBy(Math.exp(-e.deltaY * scale * k), { x: e.clientX - r.left, y: e.clientY - r.top });
  }

  function onDblClick(e) {
    if (!state.active) return;
    current?.dblClick?.(evFrom(e));
  }

  // Keyboard -----------------------------------------------------------------------------------------------------------
  function onKeyDown(e) {
    if (!state.active || state.disposed || isTyping(e.target) || e.defaultPrevented) return;
    if (e.target.closest?.('.ps-modal, .ps-popover')) return;
    if (e.key === ' ') {
      if (!state.space) {
        state.space = true;
        updateCursor();
      }
      e.preventDefault();
      return;
    }
    if (e.ctrlKey || e.metaKey) return;
    if (e.key === 'Escape' && store.ui.tool === 'drivepi' && state.drivePrev) { // entered by clicking the driveway: Escape goes straight back
      const back = state.drivePrev;
      state.drivePrev = null;
      e.preventDefault();
      setTool(store, back);
      return;
    }
    if (current?.keyDown?.(e)) {
      e.preventDefault();
      return;
    }
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (key === 'Escape') {
      if (current?.cancel?.()) return;
      if (store.ui.tool !== 'select' && store.ui.tool !== 'movehouse') setTool(store, 'select');
      else if (store.ui.selection) store.select(null);
      return;
    }
    if (key === 'Delete' || key === 'Backspace') {
      const id = store.ui.selection;
      if (id && store.find(id)?.kind !== 'level') {
        e.preventDefault();
        ed.run('delete', { id });
      }
      return;
    }
    if (key === 'f' && e.shiftKey) {
      e.preventDefault();
      zoomToFit();
      return;
    }
    if (key === 'Home') {
      zoomToFit();
      return;
    }
    if (key === '+' || key === '=') return zoomBy(1.25);
    if (key === '-' || key === '_') return zoomBy(1 / 1.25);
    if (!e.altKey && KEY_TO_TOOL[key]) {
      e.preventDefault();
      setTool(store, KEY_TO_TOOL[key]);
    }
  }

  function onKeyUp(e) {
    if (e.key === ' ' && state.space) {
      state.space = false;
      updateCursor();
    }
    if (e.key === 'Shift' || e.key === 'Alt') current?.modifiersChanged?.();
  }

  // Store events ------------------------------------------------------------------------------------------------------------
  function syncTool() {
    const id = store.ui.tool;
    if (!tools[id]) {
      store.ui.tool = 'select';
      return syncTool();
    }
    if (id !== state.toolId) {
      state.popover?.close();
      state.popover = null;
      current?.deactivate?.();
      if (id !== 'drivepi') state.drivePrev = null; // the return target only lives while the tool is the one entered from a driveway click
      state.toolId = id;
      current = tools[id];
      current.activate?.();
      if (id === 'drivepi') showDriveWorks();
      state.hover = null;
      ed.clearPreview();
    }
    ed.setHint(current.hint?.() || '');
    updateCursor();
    requestDraw();
  }

  // The wide aerial is fetched after the sharp tile has been asked for, off the first paint, and the plan redraws when it arrives.
  function syncWide() {
    const key = wideAerialExtent(store.project) ? store.project.site.lot.aerialWide.key : null;
    if (key === state.wideKey) return;
    state.wideKey = key;
    state.wideBitmap = null;
    if (!key) return;
    loadBitmap(key).then((bmp) => {
      if (state.wideKey !== key || state.disposed) return;
      state.wideBitmap = bmp;
      requestDraw();
    });
  }

  function syncUnderlay() {
    syncWide();
    const u = store.project.site?.underlay;
    if (!u) {
      state.underlayKey = null;
      state.underlayBitmap = null;
      state.underlayMissing = false;
      return;
    }
    if (u.key === state.underlayKey) return;
    state.underlayKey = u.key;
    state.underlayBitmap = null;
    const key = u.key;
    loadBitmap(key).then((bmp) => {
      if (state.underlayKey !== key || state.disposed) return;
      state.underlayBitmap = bmp;
      state.underlayMissing = !bmp;
      store.emit('plan:underlay', { missing: !bmp });
      requestDraw();
    });
  }

  const offs = [];
  offs.push(
    store.on('project', ({ label } = {}) => {
      state.rev++;
      state.preview = null;
      state.hover = null;
      syncUnderlay();
      state.clashSet = clashIds(store.project, catalogue);
      state.clashRev = state.rev;
      state.hadPreview = false;
      if (label === 'Open project') notifier.silent(state.clashSet);
      else notifier.notify(state.clashSet, (ids) => announce(store.project, ids));
      if (label === 'Find my block' || label === 'Remove lot') {
        state.fitted = false;
        if (state.active) zoomToFit();
      }
      if (label === 'Open project') {
        state.fitted = false;
        state.calibrating = false;
        if (state.active) zoomToFit();
      }
      current?.projectChanged?.();
      requestDraw();
    }),
    store.on('ui', (patch = {}) => {
      if ('tool' in patch || 'toolArg' in patch) syncTool();
      if ('activeLevelId' in patch) {
        state.hover = null;
        ed.clearPreview();
        current?.cancel?.();
        state.rev++;
      }
      requestDraw();
    }),
    store.on('selection', () => {
      current?.selectionChanged?.();
      requestDraw();
    }),
  );

  // Underlay management ---------------------------------------------------------------------------------------------------------
  async function uploadUnderlay(file) {
    try {
      const res = await setUnderlayFromBlob(store, file, { calibrate: false });
      if (res.stored === false) toast('This browser would not store the image, so it is kept for this session only.', { kind: 'warn' });
      toast('Underlay added. Calibrate it by picking two points a known distance apart.', { kind: 'ok' });
    } catch (e) {
      toast(e?.message || 'That image could not be used', { kind: 'warn' });
    }
  }

  async function removeUnderlay() {
    const u = store.project.site.underlay;
    if (!u) return;
    store.apply('Remove underlay', (p) => {
      p.site.underlay = null;
    });
    await removeImage(u.key);
  }

  // Public API ----------------------------------------------------------------------------------------------------------------------
  const api = {
    setActive(on) {
      state.active = !!on;
      if (on) {
        state.theme = readTheme(element);
        resize();
        syncUnderlay();
        syncTool();
        if (!state.fitted) zoomToFit();
        requestDraw();
      } else {
        state.popover?.close();
        state.popover = null;
        current?.cancel?.();
        pointers.clear();
        state.pan = null;
        state.gesture = null;
        state.ignoreUntilUp = false;
      }
    },
    zoomToFit,
    zoomToBuilding,
    zoomToDevelopment,
    element,
    // Screen margins covered by overlay cards. A view the person has not moved is re-framed in the clear area.
    setInset(next = {}) {
      const n = { left: Math.max(0, next.left || 0), right: Math.max(0, next.right || 0), top: Math.max(0, next.top || 0), bottom: Math.max(0, next.bottom || 0) };
      const o = state.inset;
      if (n.left === o.left && n.right === o.right && n.top === o.top && n.bottom === o.bottom) return;
      state.inset = n;
      if (state.active && state.fitted && state.autoFit) zoomToFit();
    },
    zoomBy: (f) => zoomBy(f),
    getView: () => ({ ...state.view }),
    setView(v) {
      state.autoFit = false;
      state.view = { ...state.view, ...v };
      emitZoom();
      requestDraw();
    },
    // Client (page) coordinates of a plan point, for tests and tutorials.
    toClient(p) {
      const r = canvas.getBoundingClientRect();
      const s = M.worldToScreen(state.view, p);
      return { x: r.left + s.x, y: r.top + s.y };
    },
    uploadUnderlay,
    // Make a PNG or JPEG Blob or File the underlay and start calibration. See editor2d/underlay.js.
    setUnderlayFromBlob: (blob, opts) => setUnderlayFromBlob(store, blob, opts),
    setUnderlayFromCanvas: (canvasEl, opts) => setUnderlayFromCanvas(store, canvasEl, opts),
    removeUnderlay,
    previewProject: (fn) => ed.previewFn(fn),
    clearPreview: () => ed.clearPreview(),
    // Ephemeral drawing state for the house arranging mode: { arrange: true, rotation }. null clears it.
    setOverlay(o) {
      state.overlay = o || null;
      requestDraw();
    },
    startCalibration() {
      if (!store.project.site.underlay) {
        toast('Add an underlay image first', { kind: 'warn' });
        return;
      }
      setTool(store, 'underlay');
      state.calibrating = true;
      tools.underlay?.beginCalibration?.();
      store.emit('plan:calibrating', true);
    },
    cancelCalibration() {
      state.calibrating = false;
      tools.underlay?.cancel?.();
      store.emit('plan:calibrating', false);
    },
    isCalibrating: () => state.calibrating,
    getUnderlayStatus: () => ({ loaded: !!state.underlayBitmap, missing: state.underlayMissing, width: state.underlayBitmap?.w || 0, height: state.underlayBitmap?.h || 0 }),
    get canvas() {
      return canvas;
    },
    redraw: requestDraw,
    dispose() {
      state.disposed = true;
      cancelAnimationFrame(state.raf);
      offs.forEach((off) => off?.());
      unregisterUnderlay();
      ro.disconnect();
      mo.disconnect();
      mq?.removeEventListener?.('change', onThemeChange);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      canvas.remove();
      overlay.remove();
    },
  };
  ed.api = api;
  api.hardstand = null; // set below once the tools exist (the panel reads it)
  api.pave = null;
  api.drivepi = null;
  const unregisterUnderlay = registerUnderlayEditor(store, {
    centre: () => M.screenToWorld(state.view, { x: state.size.w / 2, y: state.size.h / 2 }),
    setBitmap(key, bitmap) {
      state.underlayKey = key;
      state.underlayBitmap = bitmap;
      state.underlayMissing = false;
    },
    calibrate: () => api.startCalibration(),
  });

  // Tools need `ed` and, for the underlay tool, the calibration hooks above.
  tools = {
    ...createSelectTool(ed),
    ...createMoveHouseTool(ed),
    ...createRotateTool(ed),
    ...createCommercialTool(ed),
    ...createHardstandTool(ed),
    ...createCarparkTool(ed),
    ...createPaveTool(ed),
    ...createDrivePITool(ed),
    ...createDrawTools(ed),
    ...createPlaceTools(ed),
    ...createExistingTool(ed),
    ...createMiscTools(ed, { onCalibrated: () => { state.calibrating = false; store.emit('plan:calibrating', false); } }),
  };

  api.hardstand = tools.hardstand?.controller || null;
  api.carpark = tools.carpark?.controller || null;
  api.pave = tools.pave?.controller || null;
  api.drivepi = tools.drivepi?.controller || null;

  // Listeners ---------------------------------------------------------------------------------------------------------------------------
  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerUp);
  canvas.addEventListener('pointerleave', onPointerLeave);
  canvas.addEventListener('wheel', onWheel, { passive: false });
  canvas.addEventListener('dblclick', onDblClick);
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  const ro = new ResizeObserver(() => resize());
  ro.observe(element);
  const onThemeChange = () => {
    state.theme = readTheme(element);
    requestDraw();
  };
  const mo = new MutationObserver(onThemeChange);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class'] });
  const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
  mq?.addEventListener?.('change', onThemeChange);

  state.clashSet = clashIds(store.project, catalogue);
  notifier.silent(state.clashSet);
  syncUnderlay();
  syncTool();
  return api;
}
