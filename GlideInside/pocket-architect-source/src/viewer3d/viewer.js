// 3D viewer: WebGL renderer, orbit camera, picking, finish picker and walk mode.
// createViewer3D(element, store, { catalogue }) -> { setActive, setMode, setEdit, resetCamera, getModel, snapshot, dispose }
// Edit in 3D (key B or the Edit toggle) is in edit.js; door animation for the walk-through is in doors.js.

import { createWatchdog, isColdBuild, detailNoteText } from './watchdog.js';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { buildModel, disposeModel, modelBounds } from './build.js';
import { addBreachOverlay } from './breach.js';
import { createMaterialLibrary } from './materials.js';
import { createPicker } from './picker.js';
import { createWalk } from './walk.js';
import { createDoors } from './doors.js';
import { createEdit } from './edit.js';
import { createAhead } from './ahead.js';
import { VIEWER_CSS } from './viewer-css.js';
import { loadBitmap } from '../editor2d/underlay.js';
import { maxAerialSide } from '../site/device-limits.js';
import { edgeColourOf } from './terrain.js';
import { createRoomEdit } from './room-edit.js';
import { snapToRoom as snapRoom, flyTo as flyToPose, enableRoomCutaway, createRoomBar, roomTabs as roomTabsOf } from './rooms.js';
import { isPhoneMode } from '../phone/mode.js';
import { createHouseDrag } from './house-drag.js';
import { clampOrbit, orbitLimits } from './camera-limits.js';

const SLOW_BUILD_MS = 1000; // a model that takes longer than this to build is rebuilt once per burst of events, not once per event
const SLOW_BUILD_WAIT_MAX_MS = 3000;

const STYLE_ID = 'ps3d-style';
const RAD = Math.PI / 180;
const SUN_DIR = new THREE.Vector3(-0.45, 0.78, 0.65).normalize();
// With a lot loaded plan up is grid north and the sun is in the northern sky (southern hemisphere), so a street frontage on the
// north side is lit. 'warm' is a low afternoon sun from the north west with longer shadows.
const SUN_PRESETS = {
  day: { dir: new THREE.Vector3(0.5, 0.72, -0.5).normalize(), color: '#fff4e4', intensity: 2.7, hemi: 1.5, exposure: 1.05, sky: '#f1f3f6', ground: '#b9b2a0' },
  // The default, and the look of the homepage hero render: a warm afternoon sun about 34 degrees up, long soft shadows from the trees,
  // houses and fences, and a gentle warm sky light. No fog and no haze.
  warm: { dir: new THREE.Vector3(-0.66, 0.56, -0.5).normalize(), color: '#fff0da', intensity: 2.6, hemi: 1.8, exposure: 1.08, sky: '#f6f3ea', ground: '#c4b98f' },
};
// Without a lot there is no north: the same warm afternoon light from the front left.
const NO_LOT_SUN = { dir: new THREE.Vector3(-0.56, 0.56, 0.61).normalize(), color: '#fff0da', intensity: 2.6, hemi: 1.8, exposure: 1.08, sky: '#f6f3ea', ground: '#c4b98f' };
// Sky and ground are tuned for the white app theme: the horizon is a clear blue grey rather than near white,
// so the edge of the view reads against a white page and white overlay chips stand out on it.
const SKY = { top: '#3d7fd9', horizon: '#cfe3f7', ground: '#9aa28f' };

function injectStyle() {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID)) return;
  const el = document.createElement('style');
  el.id = STYLE_ID;
  el.textContent = VIEWER_CSS;
  document.head.appendChild(el);
}

function makeSky() {
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    depthTest: false,
    fog: false,
    uniforms: {
      top: { value: new THREE.Color(SKY.top) },
      horizon: { value: new THREE.Color(SKY.horizon) },
      ground: { value: new THREE.Color(SKY.ground) },
    },
    vertexShader: 'varying vec3 vDir; void main(){ vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
    fragmentShader: `uniform vec3 top; uniform vec3 horizon; uniform vec3 ground; varying vec3 vDir;
      void main(){ float h = vDir.y; vec3 c = h > 0.0 ? mix(horizon, top, pow(h, 0.5)) : mix(horizon, ground, smoothstep(0.0, -0.3, h));
      gl_FragColor = vec4(c, 1.0);
      #include <tonemapping_fragment>
      #include <colorspace_fragment>
      }`,
  });
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(500, 24, 16), mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = -100;
  mesh.name = 'sky';
  return mesh;
}

export function createViewer3D(element, store, { catalogue = null, adaptive = true } = {}) {
  injectStyle();
  if (getComputedStyle(element).position === 'static') element.style.position = 'relative';
  const rootEl = document.createElement('div');
  rootEl.className = 'ps3d-root';
  element.appendChild(rootEl);
  const reduceMotion = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  } catch (e) {
    const note = document.createElement('div');
    note.className = 'ps3d-note';
    note.textContent = '3D view needs WebGL, which is not available in this browser. The 2D plan still works.';
    rootEl.appendChild(note);
    const noop = () => {};
    return { setActive: noop, setMode: noop, setEdit: noop, placeItemAhead: () => null, armItemAhead: () => false, armOpeningAhead: () => false, resetCamera: noop, getModel: () => null, snapshot: async () => null, snapToRoom: async () => null, roomTabs: () => [], dispose: () => rootEl.remove(), unavailable: true };
  }
  const canvas = renderer.domElement;
  canvas.className = 'ps3d-canvas';
  canvas.tabIndex = 0;
  canvas.setAttribute('role', 'application');
  canvas.setAttribute('aria-label', '3D view of the design. Drag to orbit, scroll to zoom, arrow keys to move the view.');
  rootEl.appendChild(canvas);
  // Phone mode keeps the frame rate reasonable: a lower pixel ratio, a smaller shadow map and plain (not soft) shadow filtering.
  const PHONE_3D = isPhoneMode();
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, PHONE_3D ? 1.5 : 2));
  canvas.dataset.perf = PHONE_3D ? 'phone' : 'desktop';
  canvas.dataset.pixelRatio = String(renderer.getPixelRatio());
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  // Neutral tone mapping keeps the chosen finish colours true and the picture clean (the filmic curve greyed and flattened them).
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.toneMappingExposure = 1.0;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = PHONE_3D ? THREE.PCFShadowMap : THREE.PCFSoftShadowMap;

  const scene = new THREE.Scene();
  const sky = makeSky();
  scene.add(sky);
  // No fog: the owner wants a sharp model. The site fades to the horizon colour by itself (terrain.js, fade ring).
  const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 2000);
  camera.position.set(14, 10, 16);

  // Image based lighting from the same sky gradient, so metal roofs, glass and gloss pick up the sky.
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envScene = new THREE.Scene();
  envScene.add(makeSky());
  const envTarget = pmrem.fromScene(envScene, 0, 0.1, 1000);
  scene.environment = envTarget.texture;
  scene.environmentIntensity = 0.45;
  envScene.traverse((o) => {
    o.geometry?.dispose?.();
    o.material?.dispose?.();
  });

  // Sky fill is near neutral so shaded concrete and white walls stay clean rather than turning blue; the ground bounce is warm.
  const hemi = new THREE.HemisphereLight('#eef3fb', '#a39d8e', 1.05);
  scene.add(hemi);
  const sun = new THREE.DirectionalLight('#fff3e0', 2.9);
  sun.castShadow = true;
  sun.shadow.mapSize.set(PHONE_3D ? 1536 : 3072, PHONE_3D ? 1536 : 3072);
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.04;
  sun.shadow.radius = 3.2; // soft edge, still a crisp shadow line
  scene.add(sun, sun.target);
  const headlight = new THREE.PointLight('#fff1dd', 0, 16, 1.6);
  scene.add(headlight);

  const lib = createMaterialLibrary({ textures: true, catalogue });
  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = true;
  controls.dampingFactor = 0.09;
  controls.maxPolarAngle = Math.PI / 2 - 0.02;
  controls.screenSpacePanning = true;
  controls.zoomToCursor = true;
  controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN };
  controls.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };
  controls.target.set(5, 1.2, 4);
  controls.keyPanSpeed = 14;
  controls.listenToKeyEvents(canvas); // arrow keys pan while the view has focus

  const picker = createPicker({ container: rootEl, store, catalogue });
  const doors = createDoors({ invalidate: () => invalidate() });
  const walk = createWalk({
    camera, canvas, container: rootEl, store, doors,
    onExit: () => store.setUI({ view: '3d' }),
    // the furniture, tank or stairs under the crosshair
    lookAt: () => {
      const r = canvas.getBoundingClientRect();
      return pickAt(r.left + r.width / 2, r.top + r.height / 2);
    },
  });

  const hints = document.createElement('div');
  hints.className = 'ps3d-hints';
  // No how-to panel over the model: one short chip that fades on its own. The view buttons sit at the bottom left.
  const touchOnly = (() => { try { return !!globalThis.matchMedia?.('(hover: none) and (pointer: coarse)').matches; } catch { return false; } })();
  const HINTS_DEFAULT = `<span class="ps3d-chip">${touchOnly ? 'Drag to orbit, pinch to zoom' : 'Drag to orbit, scroll to zoom'}</span>`;
  hints.innerHTML = HINTS_DEFAULT;
  rootEl.appendChild(hints);
  let hintTimer = null;
  const fadeHints = () => hints.classList.add('is-faded');

  // State -----------------------------------------------------------------------------------------
  // In the split view the plan editor and this viewer are on screen together: the viewer only takes keys while the pointer is over it
  // or it has focus, so a key press is never answered twice.
  const keysOk = () => store.ui.view !== 'split' || rootEl.matches(':hover') || rootEl.contains(document.activeElement);
  let active = false;
  let mode = store.ui.view === 'walk' ? 'walk' : 'orbit';
  let model = null;
  let bounds = null;
  let points = [];
  let housePoints = [];
  let developmentPoints = []; // buildings plus the driveway and site works, not the whole lot
  let dirtyModel = true;
  let framed = false;
  let lastProjectId = null;
  let rebuildTimer = null;
  let raf = 0;
  let needsRender = true;
  let anim = null;
  let savedOrbit = null;
  let disposed = false;
  let lastTime = performance.now();
  const perf = { ema: 0.016, slow: 0, frames: 0, shadows: true };
  const stats = { buildMs: 0, builds: 0, frames: 0 };
  // Watchdog: a rebuild over WATCHDOG_MS drops the detail level (no fine fittings, no contours) instead of freezing the page again.
  const WATCHDOG_MS = globalThis.__PS_WATCHDOG_MS || 2000;
  const watchdog = createWatchdog(WATCHDOG_MS);
  let detail = 'full';
  let detailNote = null;
  const raycaster = new THREE.Raycaster();
  const ndc = new THREE.Vector2();

  const invalidate = () => {
    needsRender = true;
  };
  controls.addEventListener('change', invalidate);

  function resize() {
    const w = rootEl.clientWidth;
    const h = rootEl.clientHeight;
    if (w < 2 || h < 2) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    applyInset();
    camera.updateProjectionMatrix();
    invalidate();
  }

  // Inset: screen margins that overlay cards cover (lot card, minimap). The lot is framed in the clear area: the projection is shifted
  // by half the difference and the camera pulled back so the whole lot fits inside what is left.
  let inset = { l: 0, r: 0, t: 0, b: 0 };
  let userMoved = false;
  let lastKind = null;
  function insetScale() {
    const w = rootEl.clientWidth;
    const h = rootEl.clientHeight;
    if (mode === 'walk' || w < 2 || h < 2) return 1;
    const fx = w / Math.max(w * 0.4, w - inset.l - inset.r);
    const fy = h / Math.max(h * 0.4, h - inset.t - inset.b);
    return Math.min(2.2, Math.max(1, fx, fy));
  }
  function applyInset() {
    const w = rootEl.clientWidth;
    const h = rootEl.clientHeight;
    const none = !inset.l && !inset.r && !inset.t && !inset.b;
    if (none || mode === 'walk' || w < 2 || h < 2) {
      if (camera.view) camera.clearViewOffset();
      return;
    }
    camera.setViewOffset(w, h, -(inset.l - inset.r) / 2, (inset.b - inset.t) / 2, w, h);
  }
  function setInset(next = {}, { reframe = true } = {}) {
    const n = { l: Math.max(0, next.left || 0), r: Math.max(0, next.right || 0), t: Math.max(0, next.top || 0), b: Math.max(0, next.bottom || 0) };
    if (n.l === inset.l && n.r === inset.r && n.t === inset.t && n.b === inset.b) return;
    inset = n;
    applyInset();
    camera.updateProjectionMatrix();
    if (reframe && !userMoved && framed && bounds) frameCamera(false, lastKind);
    invalidate();
  }
  controls.addEventListener('start', () => { userMoved = true; });
  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null;
  ro?.observe(rootEl);
  window.addEventListener('resize', resize);

  // Room edit mode (room-edit.js) fills in `impl`: while a room is being edited only its own walls, openings and fixtures can be touched.
  const roomGuard = {
    impl: null,
    canTouch(h) { return !this.impl || this.impl.canTouch(h); },
    onLocked(h) { this.impl?.onLocked?.(h); },
    lift(id) { return this.impl?.lift?.(id) || 0; },
    checkWallMove(...a) { return this.impl?.checkWallMove?.(...a); },
    checkItemMove(...a) { return this.impl?.checkItemMove?.(...a); },
  };
  let roomEdit = null;
  const edit = createEdit({
    guard: roomGuard,
    rootEl, canvas, scene, camera, controls, store, catalogue,
    getModel: () => model,
    pickAt: (x, y) => pickAt(x, y),
    invalidate,
    getMode: () => mode,
    isActive: () => active,
    suspended: () => !!ahead?.isArmed,
    keysOk: () => keysOk(),
  });
  walk.setItems(edit.items);
  // A finger on the house drags it, two fingers on the house turn it (phones only, see house-drag.js). Registered before the viewer's own pointer handlers.
  const houseDrag = createHouseDrag({
    canvas, rootEl, scene, camera, controls, store,
    pickAt: (x, y) => pickAt(x, y),
    getModel: () => model,
    isEnabled: () => mode === 'orbit' && active && !edit.enabled && !roomEdit?.busy && !ahead?.isArmed && !turntable && !anim,
    invalidate,
  });
  controls.addEventListener('change', () => houseDrag.reposition());
  const ahead = createAhead({
    scene, camera, canvas, rootEl, store, catalogue, controls, walk, edit,
    pickAt: (x, y) => pickAt(x, y),
    getMode: () => mode,
    isActive: () => active,
    keysOk: () => keysOk(),
    invalidate,
  });
  // Editing needs a clear view of the rooms, so the roof is hidden while Edit is on and restored after.
  let roofHiddenByEdit = false;
  edit.onChange = (on) => {
    picker.close();
    roomEdit?.onEditToggled(on);
    if (roomEdit?.busy) return; // room edit lifts the roof away itself and has its own hints
    if (on && store.ui.showRoof !== false) {
      roofHiddenByEdit = true;
      store.setUI({ showRoof: false });
    } else if (!on && roofHiddenByEdit) {
      roofHiddenByEdit = false;
      if (store.ui.showRoof === false) store.setUI({ showRoof: true });
    }
    hints.innerHTML = on
      ? '<span class="ps3d-chip">Edit is on: drag items and walls to move them, or draw walls, rooms and openings</span><span class="ps3d-chip">Comma and full stop rotate, Delete removes, B turns edit off</span>'
      : HINTS_DEFAULT;
    hints.classList.remove('is-faded');
    clearTimeout(hintTimer);
    hintTimer = setTimeout(fadeHints, 9000);
  };

  // Model ---------------------------------------------------------------------------------------------
  // Site layers the person can switch in the 3D view (a small chip at the bottom). Remembered per browser.
  const LAYERS_KEY = 'ps.view3d.layers';
  const layers = { contours: true }; // on by default whenever the lot has contours (owner 19/11/2026); a saved choice still wins
  try {
    const saved = JSON.parse(localStorage.getItem(LAYERS_KEY) || 'null');
    if (saved && typeof saved.contours === 'boolean') layers.contours = saved.contours;
  } catch {
    /* storage unavailable: defaults */
  }
  const contoursChip = document.createElement('button');
  contoursChip.type = 'button';
  contoursChip.className = 'ps3d-chip ps3d-chip--toggle';
  contoursChip.dataset.ps = 'contours-toggle';
  const syncContoursChip = () => {
    const lot = store.project.site?.lot;
    contoursChip.hidden = !lot?.contours?.length;
    contoursChip.setAttribute('aria-pressed', String(layers.contours));
    contoursChip.textContent = layers.contours ? 'Contours on' : 'Contours off';
  };
  contoursChip.addEventListener('click', () => {
    layers.contours = !layers.contours;
    try {
      localStorage.setItem(LAYERS_KEY, JSON.stringify(layers));
    } catch {
      /* ignore */
    }
    syncContoursChip();
    scheduleRebuild(10);
  });
  rootEl.appendChild(contoursChip);
  // View buttons (bottom left): fly to the street view, the front of the house or the whole lot, and switch the light.
  const viewBar = document.createElement('div');
  viewBar.className = 'ps3d-viewbar';
  const mkBtn = (label, key, title) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ps3d-chip ps3d-chip--btn';
    b.dataset.ps = `view3d-${key}`;
    b.textContent = label;
    b.title = title;
    return b;
  };
  const vbHero = mkBtn('Street view', 'hero', 'Three quarter view from the street');
  const vbFront = mkBtn('Front', 'front', 'Close up of the front');
  const vbAerial = mkBtn('Aerial', 'aerial', 'The whole lot from above');
  const vbBuilding = mkBtn('Zoom to building', 'building', 'Close up of the selected building, or the house');
  const vbDev = mkBtn('Zoom to development', 'development', 'All buildings, the driveway and site works together');
  const vbSun = mkBtn('Warm light', 'sun', 'Switch between midday and late afternoon light');
  vbSun.setAttribute('aria-pressed', 'false');
  // Roof off / Roof on: a large, labelled toggle (the same switch as the Roof button in the top bar). Pressed means the roof is hidden.
  const vbRoof = mkBtn('Roof off', 'roof', 'Hide the roof to see inside');
  vbRoof.classList.add('ps3d-chip--roof');
  vbRoof.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false"><path d="M3 12l9-7 9 7M6 10v9h12v-9" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg><span></span>';
  const syncRoofBtn = () => {
    const hidden = store.ui.showRoof === false;
    vbRoof.setAttribute('aria-pressed', String(hidden));
    vbRoof.querySelector('span').textContent = hidden ? 'Roof on' : 'Roof off';
    vbRoof.title = hidden ? 'Roof is hidden. Press to show it again' : 'Press to hide the roof and see inside';
  };
  vbRoof.addEventListener('click', () => store.setUI({ showRoof: store.ui.showRoof === false }));
  syncRoofBtn();
  viewBar.append(vbHero, vbFront, vbAerial, vbBuilding, vbDev, vbSun, vbRoof);
  rootEl.appendChild(viewBar);
  // Reset view (top right of the 3D area, every 3D view): back to the opening framing of the lot and house. Also a double tap on touch.
  const resetBtn = document.createElement('button');
  resetBtn.type = 'button';
  resetBtn.className = 'ps3d-reset';
  resetBtn.dataset.ps = 'view3d-reset';
  resetBtn.title = 'Back to the opening view of the lot and house';
  resetBtn.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false"><path d="M4 12a8 8 0 1 0 2.6-5.9M4 4v4.5h4.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg><span>Reset view</span>';
  resetBtn.addEventListener('click', () => resetView());
  rootEl.appendChild(resetBtn);
  let sunKey = 'warm'; // warm afternoon light unless the person switched it off
  try {
    sunKey = localStorage.getItem('ps.view3d.sun') === 'day' ? 'day' : 'warm';
  } catch {
    /* storage unavailable */
  }
  vbSun.setAttribute('aria-pressed', String(sunKey === 'warm'));
  // Aerial texture for the site terrain: loaded from the underlay store, rebuilt when the image changes.
  const site = { key: null, texture: null, edgeColour: null, loading: null, wideLoading: null, wideKey: null, wideTexture: null, wideEdgeColour: null };
  // The wide outer tile (about 2048 px): drawn on the ground ring beyond the sharp inner tile.
  function syncWideTexture() {
    const key = store.project.site?.lot?.aerialWide?.key || null;
    if (key === site.wideKey) return;
    site.wideKey = key;
    site.wideTexture?.dispose();
    site.wideTexture = null;
    site.wideEdgeColour = null;
    if (!key) return;
    site.wideLoading = loadBitmap(key).then((bmp) => {
      if (!bmp || site.wideKey !== key) return;
      const maxTex = Math.min(renderer.capabilities.maxTextureSize || 4096, maxAerialSide()); // a phone: 2048 px, so the canvas copy is never over the iOS limit
      const k = Math.min(1, maxTex / Math.max(bmp.w, bmp.h));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(bmp.w * k));
      c.height = Math.max(1, Math.round(bmp.h * k));
      const cg = c.getContext('2d');
      cg.imageSmoothingEnabled = true;
      cg.imageSmoothingQuality = 'high';
      cg.drawImage(bmp.img, 0, 0, c.width, c.height);
      site.wideEdgeColour = edgeColourOf(c);
      site.wideTexture = new THREE.CanvasTexture(c);
      site.wideTexture.anisotropy = renderer.capabilities.getMaxAnisotropy?.() || 8;
      scheduleRebuild(20);
    });
  }
  function syncSiteTexture() {
    syncWideTexture();
    const key = store.project.site?.lot?.aerial?.key || null;
    if (key === site.key) return;
    site.key = key;
    site.texture?.dispose();
    site.texture = null;
    site.edgeColour = null;
    if (!key) return;
    site.loading = loadBitmap(key).then((bmp) => {
      if (!bmp || site.key !== key) return;
      // A canvas copy keeps the usual flipY behaviour (an ImageBitmap cannot be flipped) and is drawn 1:1 for a sharp texture.
      // Full resolution, scaled down only when the GPU cannot take it. No smoothing beyond the resample itself.
      const maxTex = Math.min(renderer.capabilities.maxTextureSize || 4096, maxAerialSide()); // a phone: 2048 px, so the canvas copy is never over the iOS limit
      const k = Math.min(1, maxTex / Math.max(bmp.w, bmp.h));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(bmp.w * k));
      c.height = Math.max(1, Math.round(bmp.h * k));
      const cg = c.getContext('2d');
      cg.imageSmoothingEnabled = true;
      cg.imageSmoothingQuality = 'high';
      cg.drawImage(bmp.img, 0, 0, c.width, c.height);
      site.edgeColour = edgeColourOf(c);
      site.texture = new THREE.CanvasTexture(c);
      site.texture.anisotropy = renderer.capabilities.getMaxAnisotropy?.() || 8;
      scheduleRebuild(20);
    });
  }

  function uiOptions() {
    const ui = store.ui;
    return {
      materials: lib,
      catalogue,
      levelFilter: mode === 'walk' ? 'all' : ui.levelFilter || 'all',
      showRoof: ui.showRoof !== false,
      statusView: ui.statusView || 'proposed',
      walk: mode === 'walk',
      siteTexture: site.texture,
      siteEdgeColour: site.edgeColour,
      siteWideTexture: site.wideTexture,
      siteWideEdgeColour: site.wideEdgeColour,
      showContours: layers.contours && detail === 'full',
      detail,
    };
  }

  function lotRadiusM() {
    const bd = store.project.site?.lot?.boundary;
    if (!bd?.length) return 0;
    const xs = bd.map((q) => q.x);
    const ys = bd.map((q) => q.y);
    return Math.hypot(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) / 2000;
  }

  function fitSun() {
    if (!bounds) return;
    const hasLot = !!store.project.site?.lot?.boundary?.length;
    const preset = hasLot ? SUN_PRESETS[sunKey] : sunKey === 'warm' ? NO_LOT_SUN : { dir: SUN_DIR, color: '#fff4e4', intensity: 2.7, hemi: 1.5, exposure: 1.05, sky: '#f1f3f6', ground: '#b9b2a0' };
    hemi.color.set(preset.sky);
    if (mode !== 'walk') hemi.groundColor.set(preset.ground);
    sun.color.set(preset.color);
    sun.intensity = preset.intensity;
    hemi.intensity = mode === 'walk' ? 1.7 : preset.hemi;
    renderer.toneMappingExposure = preset.exposure;
    const sphere = bounds.getBoundingSphere(new THREE.Sphere());
    const r = Math.max(sphere.radius, 4);
    // The shadow box covers the house and, with a lot loaded, the lot itself (fences, trees and the neighbours' boundary sides),
    // so shadows stay sharp (about 4 cm per texel on a 2,000 m2 block) without a second light.
    const e = Math.min(70, Math.max(r * 1.25, lotRadiusM() * 1.02));
    sun.target.position.copy(sphere.center);
    sun.position.copy(sphere.center).addScaledVector(preset.dir, e * 3 + 20);
    const cam = sun.shadow.camera;
    cam.left = -e;
    cam.right = e;
    cam.top = e;
    cam.bottom = -e;
    cam.near = 1;
    cam.far = e * 7 + 60;
    cam.updateProjectionMatrix();
    sun.target.updateMatrixWorld();
  }

  // Room turntable (rooms.js snapToRoom): orbit around the room centre at eye height, no panning, zoom kept inside the room.
  let turntable = null;
  function setRoomTurntable(tt) {
    if (!tt) { clearRoomTurntable(); return; }
    turntable = { enablePan: controls.enablePan, minPolar: controls.minPolarAngle, maxPolar: controls.maxPolarAngle };
    controls.target.set(tt.pivot.x, tt.pivot.y, tt.pivot.z);
    controls.enablePan = false;
    controls.zoomToCursor = false;
    controls.minPolarAngle = Math.PI / 2 - 0.14;
    controls.maxPolarAngle = Math.PI / 2 + 0.1;
    controls.minDistance = tt.minDist;
    controls.maxDistance = tt.maxDist;
    controls.update();
    invalidate();
  }
  function clearRoomTurntable() {
    if (!turntable) return;
    controls.enablePan = true;
    controls.zoomToCursor = true;
    controls.minPolarAngle = 0;
    controls.maxPolarAngle = Math.PI / 2 - 0.02;
    turntable = null;
    applyLimits();
  }

  function applyLimits() {
    if (turntable) return;
    if (!bounds) return;
    const r = Math.max(bounds.getSize(new THREE.Vector3()).length() / 2, 3);
    const lim = orbitLimits(bounds);
    controls.minDistance = lim.minDist;
    controls.maxDistance = lim.maxDist;
  }

  function rebuild() {
    clearTimeout(rebuildTimer);
    rebuildTimer = null;
    showUpdating(false);
    const t0 = performance.now();
    let next;
    try {
      next = buildModel(store.project, uiOptions());
    } catch (e) {
      console.error('[viewer3d] model build failed', e);
      return;
    }
    if (model) {
      roomEdit?.onBeforeRebuild(); // hands the model its own materials back before they are disposed
      scene.remove(model);
      disposeModel(model);
    }
    model = next;
    try { addBreachOverlay(model, store.project); } catch (e) { console.warn('[viewer3d] breach overlay failed', e); }
    scene.add(model);
    houseDrag.onRebuild();
    doors.attach(model);
    bounds = modelBounds(model);
    points = collectPoints(model);
    housePoints = collectPoints(model, true);
    developmentPoints = housePoints.slice();
    {
      const v = new THREE.Vector3();
      model.traverse((o) => {
        if (!o.isMesh || o.name !== 'driveway' || !o.geometry?.attributes?.position) return;
        const pos = o.geometry.attributes.position;
        for (let i = 0; i < pos.count; i += Math.max(1, Math.floor(pos.count / 400))) { v.fromBufferAttribute(pos, i).applyMatrix4(o.matrixWorld); developmentPoints.push(v.x, v.y, v.z); }
      });
    }
    fitSun();
    applyLimits();
    if (!framed || lastProjectId !== store.project.id) {
      frameCamera(false);
      framed = true;
      if (lastProjectId && lastProjectId !== store.project.id) { detail = 'full'; stats.simplified = false; watchdog.reset(); }
      lastProjectId = store.project.id;
    }
    dirtyModel = false;
    edit.onRebuild();
    roomEdit?.onRebuild();
    stats.buildMs = performance.now() - t0;
    stats.builds++;
    const verdict = isColdBuild(stats.builds) ? null : watchdog.record(stats.buildMs, detail); // the first build of a session is never judged (cold start costs)
    if (verdict === 'degrade') {
      detail = 'low';
      stats.simplified = true;
      showDetailNote();
      dirtyModel = true;
      rebuildTimer = setTimeout(rebuild, 30); // the same view again, lighter
    } else if (verdict === 'recover') {
      detail = 'full'; // rebuilds are fast again: back to full detail (a slow one drops it again, see watchdog.js)
      stats.simplified = false;
      hideDetailNote();
      dirtyModel = true;
      rebuildTimer = setTimeout(rebuild, 30);
    }
    invalidate();
  }

  function showDetailNote() {
    try {
      if (!detailNote) {
        detailNote = document.createElement('div');
        detailNote.setAttribute('role', 'status');
        detailNote.dataset.ps = 'viewer-simplified';
        detailNote.style.cssText = 'position:absolute;left:50%;top:12px;transform:translateX(-50%);padding:8px 14px;border-radius:999px;background:rgba(20,24,28,.88);color:#fff;font:600 13px system-ui,sans-serif;z-index:5;pointer-events:none;transition:opacity .4s';
        rootEl.appendChild(detailNote);
      }
      detailNote.textContent = detailNoteText(store.project.site?.lot?.areaM2);
      detailNote.style.opacity = '1';
      setTimeout(() => { if (detailNote) detailNote.style.opacity = '0'; }, 4000);
    } catch { /* the note is a courtesy */ }
  }

  function hideDetailNote() {
    try { if (detailNote) detailNote.style.opacity = '0'; } catch { /* a courtesy */ }
  }

  function scheduleRebuild(delay = 120) {
    dirtyModel = true;
    if (!active) return;
    clearTimeout(rebuildTimer);
    // Debounce regrading while dragging: a slow rebuild (large lot, many footprints) waits proportionally longer between runs.
    if (delay >= 100 && stats.buildMs > 150) delay = Math.min(600, Math.round(stats.buildMs * 1.5));
    // A slow model (over a second to build): wait for the burst of events a house swap fires (placed, setbacks, overlays, contours) to finish
    // and build once, instead of once per event. The note says the view is catching up, so the page never looks stuck.
    if (stats.buildMs > SLOW_BUILD_MS) {
      delay = Math.min(SLOW_BUILD_WAIT_MAX_MS, Math.max(delay, Math.round(stats.buildMs * 1.2)));
      showUpdating(true);
    }
    rebuildTimer = setTimeout(rebuild, delay);
  }
  let updatingNote = null;
  function showUpdating(on) {
    try {
      if (on && !updatingNote) {
        updatingNote = document.createElement('div');
        updatingNote.setAttribute('role', 'status');
        updatingNote.dataset.ps = 'viewer-updating';
        updatingNote.textContent = 'Updating the 3D view...';
        updatingNote.style.cssText = 'position:absolute;left:50%;bottom:64px;transform:translateX(-50%);padding:6px 12px;border-radius:999px;background:rgba(20,24,28,.82);color:#fff;font:600 12px system-ui,sans-serif;z-index:5;pointer-events:none';
        rootEl.appendChild(updatingNote);
      }
      if (updatingNote) updatingNote.hidden = !on;
    } catch { /* a courtesy */ }
  }

  // Camera ------------------------------------------------------------------------------------------
  // World space vertices of the model (without the ground), used to frame the camera tightly.
  function collectPoints(group, houseOnly = false) {
    const out = [];
    const v = new THREE.Vector3();
    group.updateMatrixWorld(true);
    group.traverse((o) => {
      if (!o.isMesh || (o.userData?.ground && !o.userData?.frame) || !o.geometry?.attributes?.position) return;
      if (houseOnly && o.userData?.frame) return;
      const pos = o.geometry.attributes.position;
      const step = Math.max(1, Math.floor(pos.count / 4000));
      for (let i = 0; i < pos.count; i += step) {
        v.fromBufferAttribute(pos, i).applyMatrix4(o.matrixWorld);
        out.push(v.x, v.y, v.z);
      }
    });
    return out;
  }

  // Camera pose that frames the model points from a given azimuth and elevation (degrees). The target is
  // the middle of the projected extents and the distance comes from the extreme points, so wide, tall
  // and narrow (phone) viewports all fit the whole model with an even margin.
  function framedPose(cam, pts, box, azimuthDeg = 38, elevationDeg = 30) {
    const az = azimuthDeg * RAD;
    const el = elevationDeg * RAD;
    const dir = new THREE.Vector3(Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el));
    const right = new THREE.Vector3().crossVectors(dir.clone().negate(), new THREE.Vector3(0, 1, 0)).normalize();
    const up = new THREE.Vector3().crossVectors(right, dir.clone().negate()).normalize();
    const list = pts && pts.length >= 9 ? pts : [box.min.x, box.min.y, box.min.z, box.max.x, box.max.y, box.max.z];
    const c0 = box.getCenter(new THREE.Vector3());
    let minR = Infinity;
    let maxR = -Infinity;
    let minU = Infinity;
    let maxU = -Infinity;
    for (let i = 0; i < list.length; i += 3) {
      const x = list[i] - c0.x;
      const y = list[i + 1] - c0.y;
      const z = list[i + 2] - c0.z;
      const r = x * right.x + y * right.y + z * right.z;
      const u = x * up.x + y * up.y + z * up.z;
      if (r < minR) minR = r;
      if (r > maxR) maxR = r;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
    }
    const target = c0.clone().addScaledVector(right, (minR + maxR) / 2).addScaledVector(up, (minU + maxU) / 2);
    if (target.y < 0.4) target.y = 0.4;
    const tanV = Math.tan((cam.fov * RAD) / 2);
    const tanH = tanV * cam.aspect;
    let dist = 3;
    for (let i = 0; i < list.length; i += 3) {
      const x = list[i] - target.x;
      const y = list[i + 1] - target.y;
      const z = list[i + 2] - target.z;
      const along = x * dir.x + y * dir.y + z * dir.z;
      const r = Math.abs(x * right.x + y * right.y + z * right.z);
      const u = Math.abs(x * up.x + y * up.y + z * up.z);
      dist = Math.max(dist, r / tanH + along, u / tanV + along);
    }
    return { pos: target.clone().addScaledVector(dir, dist * 1.06), target };
  }

  // Street side of the first frontage edge: { n: outward unit normal (world X, Z), u: along the street, mid } or null.
  function streetFrame() {
    const lot = store.project.site?.lot;
    const bd = lot?.boundary;
    const fe = (lot?.frontEdges || []).find((i) => Number.isInteger(i) && i >= 0 && i < (bd?.length || 0));
    if (!bd || fe == null) return null;
    const a = bd[fe];
    const b = bd[(fe + 1) % bd.length];
    const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    const u = { x: (b.x - a.x) / len, y: (b.y - a.y) / len };
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const c = { x: bd.reduce((t, q) => t + q.x, 0) / bd.length, y: bd.reduce((t, q) => t + q.y, 0) / bd.length };
    let n = { x: -u.y, y: u.x };
    if (n.x * (mid.x - c.x) + n.y * (mid.y - c.y) < 0) n = { x: -n.x, y: -n.y };
    return { n, u, mid };
  }

  // Embed (home page frame) opening view: an elevated three quarter view of the lot and house from the street side, centred in the area
    // the lot card leaves clear. A small lot is framed whole; a big lot (over 70 m) frames the house and 22 m of surrounds, not the whole site.
  function embedBase(cam = camera, azOff = 0, elev = 34) {
    const lot = store.project.site?.lot;
    const bd = lot?.boundary;
    if (!bd?.length) return null;
    let hx0 = Infinity; let hx1 = -Infinity; let hz0 = Infinity; let hz1 = -Infinity; let hy1 = 3;
    for (const lv of store.project.levels || []) {
      for (const w of lv.walls || []) for (const q of [w.a, w.b]) { hx0 = Math.min(hx0, q.x / 1000); hx1 = Math.max(hx1, q.x / 1000); hz0 = Math.min(hz0, q.y / 1000); hz1 = Math.max(hz1, q.y / 1000); }
      hy1 = Math.max(hy1, ((lv.elevation || 0) + (lv.height || 2550)) / 1000 + 2);
    }
    if (!Number.isFinite(hx0)) return null;
    const bx = bd.map((q) => q.x / 1000); const bz = bd.map((q) => q.y / 1000);
    let x0 = Math.min(...bx); let x1 = Math.max(...bx); let z0 = Math.min(...bz); let z1 = Math.max(...bz);
    if (Math.max(x1 - x0, z1 - z0) > 70) {
    const m = 22;
    x0 = hx0 - m; x1 = hx1 + m; z0 = hz0 - m; z1 = hz1 + m;
    }
    x0 = Math.min(x0, hx0); x1 = Math.max(x1, hx1); z0 = Math.min(z0, hz0); z1 = Math.max(z1, hz1);
    const pts = [];
    for (const x of [x0, x1]) for (const z of [z0, z1]) pts.push(x, 0, z, x, hy1, z);
    const box = new THREE.Box3(new THREE.Vector3(x0, 0, z0), new THREE.Vector3(x1, hy1, z1));
    const sf = streetFrame();
    const ang = 28 * RAD;
    const az = sf ? (Math.atan2(sf.n.x * Math.cos(ang) + sf.u.x * Math.sin(ang), sf.n.y * Math.cos(ang) + sf.u.y * Math.sin(ang)) * 180) / Math.PI : 30;
    // 34 degrees up: low enough to read the front of the house, high enough to show the whole lot behind it.
    const pose = framedPose(cam, pts, box, az + azOff, elev);
    return pose;
  }

  let embedFraming = false;
  // kind: 'hero' (three quarter from the street, slightly low), 'front' (close, square on), 'aerial' (the whole lot), 'fit' (old default)
  function poseFor(kind) {
    // A big lot (over 70 m) frames the house, its driveway and the nearby boundary in every preset, never the lot centre.
    const bdp = store.project.site?.lot?.boundary;
    const bigLot = !!bdp?.length && Math.max(Math.max(...bdp.map((q) => q.x)) - Math.min(...bdp.map((q) => q.x)), Math.max(...bdp.map((q) => q.y)) - Math.min(...bdp.map((q) => q.y))) / 1000 > 70;
    if (kind === 'building' || kind === 'development') {
      const sf0 = streetFrame();
      const ang0 = 28 * RAD;
      const az0 = sf0 ? (Math.atan2(sf0.n.x * Math.cos(ang0) + sf0.u.x * Math.sin(ang0), sf0.n.y * Math.cos(ang0) + sf0.u.y * Math.sin(ang0)) * 180) / Math.PI : 30;
      const pts0 = kind === 'development' && developmentPoints.length ? developmentPoints : housePoints.length ? housePoints : points;
      const box0 = bounds || new THREE.Box3(new THREE.Vector3(-5, 0, -5), new THREE.Vector3(10, 4, 8));
      const pose0 = framedPose(camera, pts0, box0, az0, kind === 'building' ? 22 : 36);
      if (kind === 'building') pose0.pos.sub(pose0.target).multiplyScalar(1.1).add(pose0.target);
      return pose0;
    }
    if (bigLot && kind === 'hero') return poseFor('development');
    if ((embedFraming || bigLot) && bdp?.length && kind !== 'front' && kind !== 'fit') {
      const e = embedBase();
      if (e) return e;
    }
    const box = bounds || new THREE.Box3(new THREE.Vector3(-5, 0, -5), new THREE.Vector3(10, 4, 8));
    const sf = kind === 'fit' ? null : streetFrame();
    if (!sf || !housePoints.length) {
      const k = kind === 'aerial';
      return framedPose(camera, points, box, k ? 30 : 38, k ? 48 : 30);
    }
    const ang = ((kind === 'front' ? 8 : kind === 'aerial' ? 28 : 34) * RAD);
    const side = Math.cos(ang);
    const dx = sf.n.x * side + sf.u.x * Math.sin(ang);
    const dz = sf.n.y * side + sf.u.y * Math.sin(ang);
    const az = (Math.atan2(dx, dz) * 180) / Math.PI;
    if (kind === 'aerial') {
      const pose = framedPose(camera, points, box, az, 46);
      return pose;
    }
    const pose = framedPose(camera, housePoints, box, az, kind === 'front' ? 9 : 19);
    const k = kind === 'front' ? 1.12 : 1.55;
    pose.pos.sub(pose.target).multiplyScalar(k).add(pose.target);
    return pose;
  }

  function frameCamera(animate, kind = null) {
    clearRoomTurntable();
    if (edit.items.selected()) store.select(null); // an exterior view never keeps furniture selected
    const hasLot = !!store.project.site?.lot?.boundary?.length;
    lastKind = kind;
    userMoved = false;
    const pose = poseFor(kind || (hasLot ? 'hero' : 'fit'));
    const k = insetScale();
    if (k > 1.001) pose.pos.sub(pose.target).multiplyScalar(k).add(pose.target);
    if (animate && !reduceMotion && active) {
      anim = { t0: performance.now(), dur: 650, fromPos: camera.position.clone(), toPos: pose.pos, fromTarget: controls.target.clone(), toTarget: pose.target };
    } else {
      anim = null;
      camera.position.copy(pose.pos);
      controls.target.copy(pose.target);
      controls.update();
    }
    invalidate();
  }

  vbHero.addEventListener('click', () => frameCamera(true, 'hero'));
  vbFront.addEventListener('click', () => frameCamera(true, 'front'));
  vbAerial.addEventListener('click', () => frameCamera(true, 'aerial'));
  vbBuilding.addEventListener('click', () => frameCamera(true, 'building'));
  vbDev.addEventListener('click', () => frameCamera(true, 'development'));
  vbSun.addEventListener('click', () => {
    sunKey = sunKey === 'warm' ? 'day' : 'warm';
    try {
      localStorage.setItem('ps.view3d.sun', sunKey);
    } catch {
      /* ignore */
    }
    vbSun.setAttribute('aria-pressed', String(sunKey === 'warm'));
    fitSun();
    invalidate();
  });
  const syncViewBar = () => {
    const hasLot = !!store.project.site?.lot?.boundary?.length;
    viewBar.hidden = !hasLot || mode === 'walk';
  };

  // Reset view: the opening framing (the same pose as when the lot first loads), animated. Leaves the walk mode and any room view first.
  function resetView() {
    if (mode === 'walk') store.setUI({ view: '3d' });
    frameCamera(true, null);
    constrainCamera();
  }
  // Keep the camera findable: target inside the lot plus a margin, camera above the ground, zoom within a range (see camera-limits.js).
  function constrainCamera() {
    if (mode !== 'orbit' || turntable || !bounds || anim) return false;
    const r = clampOrbit(controls.target, camera.position, bounds, orbitLimits(bounds));
    if (!r.changed) return false;
    controls.target.set(r.target.x, r.target.y, r.target.z);
    camera.position.set(r.position.x, r.position.y, r.position.z);
    return true;
  }

  function stepAnim(now) {
    if (!anim) return false;
    const t = Math.min(1, (now - anim.t0) / anim.dur);
    const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    camera.position.lerpVectors(anim.fromPos, anim.toPos, e);
    controls.target.lerpVectors(anim.fromTarget, anim.toTarget, e);
    if (t >= 1) anim = null;
    return true;
  }

  function adaptClip() {
    if (mode === 'walk') {
      if (camera.near !== 0.05) {
        camera.near = 0.05;
        camera.far = 1600;
        camera.updateProjectionMatrix();
      }
      return;
    }
    const d = camera.position.distanceTo(controls.target);
    const near = Math.min(4, Math.max(0.1, d * 0.012));
    const far = Math.max(1500, d * 40);
    if (Math.abs(near - camera.near) > near * 0.2 || Math.abs(far - camera.far) > far * 0.2) {
      camera.near = near;
      camera.far = far;
      camera.updateProjectionMatrix();
    }
  }

  // Picking -------------------------------------------------------------------------------------------
  function pickAt(clientX, clientY) {
    if (!model) return null;
    const r = canvas.getBoundingClientRect();
    ndc.set(((clientX - r.left) / r.width) * 2 - 1, -((clientY - r.top) / r.height) * 2 + 1);
    raycaster.setFromCamera(ndc, camera);
    const hits = raycaster.intersectObject(model, true);
    for (const h of hits) {
      const ud = h.object.userData || {};
      if (ud.ground) return { ground: true, point: h.point };
      if (!ud.kind) continue;
      const mi = h.face?.materialIndex ?? 0;
      const slot = ud.slotKeys?.[mi] ?? null;
      const face = ud.faceBySlot?.[mi] ?? ud.face;
      return { kind: ud.kind, id: ud.id, levelId: ud.levelId, wallId: ud.wallId, face, slot, finish: ud.finish, point: h.point, distance: h.distance };
    }
    return null;
  }

  let downInfo = null;
  let lastClick = null;
  const dblHandlers = [];
  function onPointerDown(e) {
    // Orbit about the point under the cursor: move the target there for this drag and keep the camera where it is.
    if (e.button === 0 && !turntable && mode === 'orbit' && !edit.enabled && !ahead.isArmed) {
      const h = pickAt(e.clientX, e.clientY);
      if (h?.point) { controls.target.copy(h.point); controls.update(); }
    }
    downInfo = e.button === 0 ? { x: e.clientX, y: e.clientY, t: performance.now() } : null;
  }
  function onPointerUp(e) {
    const d = downInfo;
    downInfo = null;
    if (!d || mode !== 'orbit' || !active || edit.enabled || ahead.isArmed || roomEdit?.busy) return; // edit mode and room edit handle their own clicks
    if (Math.hypot(e.clientX - d.x, e.clientY - d.y) > 5 || performance.now() - d.t > 700) return;
    const now = performance.now();
    const double = lastClick && now - lastClick.t < 350 && Math.hypot(e.clientX - lastClick.x, e.clientY - lastClick.y) < 24;
    lastClick = { t: now, x: e.clientX, y: e.clientY };
    if (double && e.pointerType === 'touch') { lastClick = null; resetView(); return; } // a double tap on touch resets the view
    if (double) {
      lastClick = null;
      picker.close();
      if (edit.items.selected()) store.select(null); // a double click on furniture with Edit off must not open Rotate and Delete
      // room cutaway (rooms.js) and other handlers may take the double click before the zoom to point
      if (dblHandlers.some((fn) => fn(e) === true)) return;
      focusAt(e.clientX, e.clientY);
      return;
    }
    const hit = pickAt(e.clientX, e.clientY);
    const selectedAnItem = () => !!edit.items.selected();
    if (!hit || hit.ground) {
      picker.close();
      if (selectedAnItem()) store.select(null);
      return;
    }
    if (hit.kind === 'furniture' || hit.kind === 'stair' || hit.kind === 'tank') {
      picker.close();
      // Furniture inside the house is only selectable from inside: a room view (turntable or cutaway), never the aerial or another exterior view.
      if (hit.kind === 'furniture' && !(turntable || api.inCutaway?.())) { if (selectedAnItem()) store.select(null); return; }
      store.select(hit.id);
      return;
    }
    if (selectedAnItem()) store.select(null); // the click moved on to a surface: the item is done with
    const r = rootEl.getBoundingClientRect();
    if (picker.open(hit, e.clientX - r.left, e.clientY - r.top)) fadeHints();
  }
  canvas.addEventListener('pointerdown', onPointerDown, true); // capture: runs before the orbit controls read the target
  canvas.addEventListener('pointerup', onPointerUp);
  const onContextLost = (e) => e.preventDefault();
  const onContextRestored = () => invalidate();
  canvas.addEventListener('webglcontextlost', onContextLost);
  canvas.addEventListener('webglcontextrestored', onContextRestored);

  function focusAt(x, y) {
    const hit = pickAt(x, y);
    if (!hit?.point) return;
    const dist = camera.position.distanceTo(controls.target);
    const want = Math.max(2.5, Math.min(dist, camera.position.distanceTo(hit.point) * 0.55));
    const dir = camera.position.clone().sub(hit.point).normalize();
    const toPos = hit.point.clone().addScaledVector(dir, want);
    if (reduceMotion) {
      camera.position.copy(toPos);
      controls.target.copy(hit.point);
      controls.update();
      invalidate();
      return;
    }
    anim = { t0: performance.now(), dur: 450, fromPos: camera.position.clone(), toPos, fromTarget: controls.target.clone(), toTarget: hit.point.clone() };
  }

  let hoverAt = 0;
  function onPointerMove(e) {
    if (mode !== 'orbit' || e.buttons || e.pointerType === 'touch' || edit.enabled) return;
    const now = performance.now();
    if (now - hoverAt < 90) return;
    hoverAt = now;
    const hit = pickAt(e.clientX, e.clientY);
    canvas.style.cursor = hit && !hit.ground ? (['furniture', 'tank', 'stair'].includes(hit.kind) ? 'grab' : 'pointer') : 'default';
  }
  canvas.addEventListener('pointermove', onPointerMove);

  // Modes ---------------------------------------------------------------------------------------------
  function applyModeLighting() {
    const w = mode === 'walk';
    hemi.intensity = w ? 1.7 : SUN_PRESETS[sunKey].hemi;
    hemi.groundColor.set(w ? '#d2d0c8' : SUN_PRESETS[sunKey].ground);
    scene.environmentIntensity = w ? 0.3 : 0.45;
    headlight.intensity = w ? 7 : 0;
    camera.fov = w ? 70 : 38;
    applyInset();
    camera.updateProjectionMatrix();
    controls.enabled = !w;
    hints.hidden = w;
    contoursChip.dataset.walk = String(w);
    syncViewBar();
    edit.onModeChange();
  }

  function setMode(next) {
    const m = next === 'walk' ? 'walk' : 'orbit';
    if (m === 'walk') clearRoomTurntable();
    if (m === mode) {
      // same mode: just make sure the walk controller matches whether the viewer is showing
      if (m === 'walk' && active && !walk.active) walk.enter();
      applyModeLighting();
      return;
    }
    picker.close();
    anim = null;
    if (m === 'walk') {
      savedOrbit = framed ? { pos: camera.position.clone(), target: controls.target.clone() } : null;
      mode = 'walk';
      applyModeLighting();
      if (active) {
        rebuild();
        walk.enter();
      } else dirtyModel = true;
    } else {
      walk.exit();
      mode = 'orbit';
      applyModeLighting();
      if (savedOrbit) {
        camera.position.copy(savedOrbit.pos);
        controls.target.copy(savedOrbit.target);
        controls.update();
      } else {
        framed = false; // frame the model on the next build
      }
      camera.near = 0.1;
      if (active) rebuild();
      else dirtyModel = true;
    }
    invalidate();
  }

  // Loop ----------------------------------------------------------------------------------------------
  function loop(now) {
    raf = requestAnimationFrame(loop);
    const dt = Math.min(0.1, (now - lastTime) / 1000);
    lastTime = now;
    let need = needsRender;
    if (mode === 'orbit') {
      if (stepAnim(now)) need = true;
      if (controls.update(dt)) need = true;
      if (constrainCamera()) { controls.update(); need = true; }
    } else {
      // Walk mode renders every frame: look and move input arrive from several sources.
      walk.update(dt);
      ahead.update();
      doors.update(dt);
      headlight.position.copy(camera.position);
      need = true;
    }
    if (!need) return;
    needsRender = false;
    adaptClip();
    sky.position.copy(camera.position);
    edit.onFrame();
    roomEdit?.onFrame();
    renderer.render(scene, camera);
    stats.frames++;
    if (adaptive) monitor(dt);
  }

  // Switch shadows off when the device cannot keep up (sustained slow frames while animating).
  function monitor(dt) {
    if (!perf.shadows) return;
    perf.frames++;
    if (perf.frames < 30 || dt > 0.25) return;
    perf.ema = perf.ema * 0.9 + dt * 0.1;
    if (perf.ema > 0.05) perf.slow++;
    else perf.slow = Math.max(0, perf.slow - 1);
    if (perf.slow > 40) {
      perf.shadows = false;
      renderer.shadowMap.enabled = false;
      sun.castShadow = false;
      scene.traverse((o) => {
        const ms = Array.isArray(o.material) ? o.material : o.material ? [o.material] : [];
        ms.forEach((m) => {
          m.needsUpdate = true;
        });
      });
      invalidate();
    }
  }

  function start() {
    if (raf || disposed) return;
    lastTime = performance.now();
    raf = requestAnimationFrame(loop);
  }
  function stop() {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
  }

  function setActive(v) {
    const on = !!v;
    if (on === active) return;
    active = on;
    if (active) {
      resize();
      applyModeLighting();
      if (dirtyModel || !model) rebuild();
      if (mode === 'walk') walk.enter();
      clearTimeout(hintTimer);
      hints.classList.remove('is-faded');
      hintTimer = setTimeout(fadeHints, 6000);
      start();
      invalidate();
      edit.onActiveChange();
    } else {
      stop();
      clearTimeout(rebuildTimer);
      rebuildTimer = null;
      clearTimeout(hintTimer);
      roomEdit?.done({ instant: true });
      picker.close();
      walk.exit();
      edit.onActiveChange();
    }
  }

  // Store events --------------------------------------------------------------------------------------
  const offProject = store.on('project', (info) => {
    if (info?.label === 'Open project' || info?.label === 'Find my block') framed = false;
    syncSiteTexture();
    syncContoursChip();
    syncViewBar();
    scheduleRebuild(120);
    if (mode === 'walk') walk.refresh();
  });
  syncSiteTexture();
  syncContoursChip();
  syncViewBar();
  const offUI = store.on('ui', (patch) => {
    if (!patch) return;
    if ('view' in patch) {
      if (patch.view === 'walk') setMode('walk');
      else if (patch.view === '3d' || patch.view === 'split') setMode('orbit');
    }
    if ('showRoof' in patch) syncRoofBtn();
    if ('view' in patch || 'tool' in patch) houseDrag.refresh();
    if ('levelFilter' in patch || 'showRoof' in patch || 'statusView' in patch) {
      scheduleRebuild(20);
      if (mode === 'walk') walk.refresh();
    }
  });

  // Snapshot ------------------------------------------------------------------------------------------
  function jpegBlobOf(cv, quality) {
    try {
      const url = cv.toDataURL('image/jpeg', quality);
      const bin = atob(url.slice(url.indexOf(',') + 1));
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new Blob([bytes], { type: 'image/jpeg' });
    } catch { return null; }
  }
  async function snapshot({ width = 1600, height = 1000, current = false, view = null, type = 'image/png', quality = 0.92 } = {}) {
    // type 'image/jpeg' skips the slow PNG encode of a print size picture (the plan set 3D views): the renderer is opaque, so nothing is lost.
    // view: { azOff, elev } frames the whole lot and house from the street side, turned by azOff degrees and looking down at elev degrees (the plan set 3D views).
    const pending = [site.loading, site.wideLoading].filter(Boolean);
    if (pending.length) { await Promise.all(pending); await new Promise((r) => setTimeout(r, 80)); }
    if (!model || dirtyModel || rebuildTimer) rebuild();
    const cam = new THREE.PerspectiveCamera(38, width / height, 0.1, 2000);
    if (current) {
      cam.copy(camera);
      cam.clearViewOffset();
      cam.aspect = width / height;
      cam.near = camera.near;
      cam.far = camera.far;
    } else {
      const box = bounds || new THREE.Box3(new THREE.Vector3(-5, 0, -5), new THREE.Vector3(10, 4, 8));
      const pose = (view && embedBase(cam, view.azOff || 0, view.elev || 34)) || framedPose(cam, points, box, 35 + (view?.azOff || 0), view?.elev || 28);
      cam.position.copy(pose.pos);
      cam.lookAt(pose.target);
      cam.near = Math.max(0.1, pose.pos.distanceTo(pose.target) * 0.01);
    }
    cam.updateProjectionMatrix();
    const prevSize = renderer.getSize(new THREE.Vector2());
    const prevRatio = renderer.getPixelRatio();
    renderer.setPixelRatio(1);
    renderer.setSize(width, height, false);
    sky.position.copy(cam.position);
    const hiddenLabels = [];
    if (view) scene.traverse((o) => { if (o.userData?.label && o.visible) { o.visible = false; hiddenLabels.push(o); } }); // a print view carries no on screen labels
    renderer.render(scene, cam);
    for (const o of hiddenLabels) o.visible = true;
    // A JPEG is read straight away with toDataURL (about 0.1 s at print size): canvas.toBlob is scheduled by the browser and was measured at 5 to 7 s
    // per picture on the live site (02/12/2026), which is most of the plan set wait. PNG keeps toBlob (a large PNG encode would block the page).
    const blob = type === 'image/jpeg' ? jpegBlobOf(canvas, quality) : await new Promise((resolve) => canvas.toBlob(resolve, 'image/png', quality));
    renderer.setPixelRatio(prevRatio);
    renderer.setSize(prevSize.x, prevSize.y, false);
    sky.position.copy(camera.position);
    invalidate();
    return blob;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    stop();
    clearTimeout(rebuildTimer);
    clearTimeout(hintTimer);
    offProject?.();
    offUI?.();
    ro?.disconnect();
    window.removeEventListener('resize', resize);
    canvas.removeEventListener('pointerdown', onPointerDown);
    canvas.removeEventListener('pointerup', onPointerUp);
    canvas.removeEventListener('pointermove', onPointerMove);
    canvas.removeEventListener('webglcontextlost', onContextLost);
    canvas.removeEventListener('webglcontextrestored', onContextRestored);
    houseDrag.dispose();
    ahead.dispose();
    edit.dispose();
    walk.dispose();
    picker.dispose();
    controls.dispose();
    if (model) {
      roomEdit?.onBeforeRebuild(); // hands the model its own materials back before they are disposed
      scene.remove(model);
      disposeModel(model);
      model = null;
    }
    site.texture?.dispose();
    site.wideTexture?.dispose();
    sky.geometry.dispose();
    sky.material.dispose();
    envTarget.dispose();
    pmrem.dispose();
    lib.dispose();
    renderer.dispose();
    try {
      renderer.forceContextLoss();
    } catch {
      /* ignore */
    }
    rootEl.remove();
  }

  applyModeLighting();
  resize();

  const api = {
    houseDrag, // the touch move and turn of the house (tests read its state)
    setActive,
    setMode,
    setInset,
    getInset: () => ({ left: inset.l, right: inset.r, top: inset.t, bottom: inset.b }),
    resetCamera: () => frameCamera(true),
    getModel: () => model,
    snapshot,
    /** Resolves when the aerial pictures (sharp tile and wide tile) have loaded into the scene. */
    ready: () => Promise.all([site.loading, site.wideLoading].filter(Boolean)).then(() => undefined),
    dispose,
    // extras for tests and tools
    get stats() {
      return { ...stats, shadows: perf.shadows };
    },
    get mode() {
      return mode;
    },
    get info() {
      const r = renderer.info;
      return { calls: r.render.calls, triangles: r.render.triangles, geometries: r.memory.geometries, textures: r.memory.textures };
    },
    pickAt,
    camera,
    controls,
    scene,
    walk,
    picker,
    doors,
    edit,
    setEdit: (on) => edit.setEnabled(on),
    ahead,
    placeItemAhead: (itemId) => ahead.placeItemAhead(itemId),
    armItemAhead: (itemId) => ahead.armItemAhead(itemId),
    armOpeningAhead: (preset) => ahead.armOpeningAhead(preset),
    get editing() {
      return edit.enabled;
    },
    flush: () => {
      if (active && (dirtyModel || rebuildTimer)) rebuild();
    },
    // Room snapping (rooms.js). snapToRoom('living' | 'kitchen' | 'master' | 'bed2' | 'alfresco' | 'garage' | 'aerial' | a room id) -> Promise.
    snapToRoom: (tab, opts) => snapRoom(api, store.project, tab, opts),
    setRoomTurntable,
    clearRoomTurntable,
    get inTurntable() { return !!turntable; },
    roomTabs: (levelId, opts) => roomTabsOf(store.project, levelId, opts),
    flyTo: (pose, opts) => flyToPose(api, pose, opts),
    // plumbing for rooms.js
    store,
    rootEl,
    canvas,
    invalidate,
    stopAnim: () => {
      anim = null;
    },
    resetView,
    constrainCamera,
    aerialPose: () => {
      const pose = poseFor('aerial');
      return { position: pose.pos.clone(), target: pose.target.clone() };
    },
    // The opening site view (whole lot, framed in the clear area beside the lot card): what the lot card's Aerial tab returns to.
    sitePose: () => {
      const pose = poseFor(store.project.site?.lot?.boundary?.length ? 'hero' : 'fit');
      const k = insetScale();
      if (k > 1.001) pose.pos.sub(pose.target).multiplyScalar(k).add(pose.target);
      return { position: pose.pos.clone(), target: pose.target.clone() };
    },
    setEmbedFraming: (on) => { embedFraming = !!on; if (framed && bounds && !userMoved) frameCamera(false, lastKind); },
    leaveWalk: () => store.setUI({ view: '3d' }),
    addDoubleClickHandler: (fn) => {
      dblHandlers.push(fn);
      return () => {
        const i = dblHandlers.indexOf(fn);
        if (i >= 0) dblHandlers.splice(i, 1);
      };
    },
  };
  roomEdit = createRoomEdit(api, { guard: roomGuard, catalogue });
  api.roomEdit = roomEdit;
  const offCutaway = enableRoomCutaway(api, () => store.project);
  const roomBar = createRoomBar(api, () => store.project);
  api.dispose = () => {
    offCutaway();
    roomEdit.dispose();
    roomBar.dispose();
    dispose();
  };
  return api;
}
