// F3D: a genuine GPU 3D presentation of Fusion (ENG-011 scene lifecycle,
// ENG-012 RTS camera + height-aware picking, ENG-013 terrain + water,
// ENG-014 instanced entities with stable identity, ENG-017 fog/ownership).
//
// Presentation only. Everything drawn comes from an immutable RenderFrameV1;
// nothing here writes to Game. It exposes the same surface the battle screens
// already drive on the Canvas2D FusionRenderer (camera, selection, picking,
// ghost, markers, minimap), so either renderer can sit behind one UI.
//
// Models are original, procedurally built 3D designs chosen by archetype from
// each definition's role and stats (models.ts); the landscape adds presented
// relief, water depth, forests and colour to the simulation's map (terrain.ts).
import * as THREE from 'three';
import { SUB, buildLandscape, type Landscape } from './terrain.js';
import { sceneryParts, structureArchetype, structureParts, unitArchetype, unitParts, type ModelParts } from './models.js';
import { LEPTONS } from '../../fusion/src/core.js';
import type { Entity, Game } from '../../fusion/src/game.js';
import {
  type EntityViewV1, type MapViewV1, type OrbitCamera, type RenderFrameV1,
  WATER_SURFACE, buildMapView, buildRenderFrame, cellAt, clampOrbit, deckHeightFor, eyeOf, facingYaw, hexRgb, screenAxes,
} from '../../fusion-view/src/index.js';
import type { SpanCondition } from '../../fusion/src/bridges.js';
import { worldTerrainAt } from '../../fusion/src/worldgen.js';

export interface Camera { x: number; y: number; zoom: number }
export interface Ghost { item: string; x: number; y: number }

/** Screen-pixel scale of the legacy camera coordinates (one cell = 32 px at zoom 1). */
const PX = 32;
/** Camera distance (cells) at zoom 1. */
const BASE_DIST = 26;

const UP = new THREE.Vector3(0, 1, 0);
const BRIDGE_PARTS = new Set(['bridgeDeck', 'rail', 'pier', 'scaffold', 'hut', 'hutRoof']);

/** A growable instanced part (one geometry + material, many instances). */
class Part {
  mesh: THREE.InstancedMesh;
  count = 0;
  name = '';
  constructor(private scene: THREE.Scene, private geo: THREE.BufferGeometry, private mat: THREE.Material, private cap = 256, private shadows = true) {
    this.mesh = this.make(cap);
  }
  private make(cap: number) {
    const m = new THREE.InstancedMesh(this.geo, this.mat, cap);
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    m.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3);
    m.castShadow = this.shadows; m.receiveShadow = this.shadows;
    m.frustumCulled = false;
    m.count = 0;
    this.scene.add(m);
    return m;
  }
  begin() { this.count = 0; }
  push(matrix: THREE.Matrix4, color: THREE.Color) {
    if (this.count >= this.cap) {
      const old = this.mesh;
      this.cap *= 2;
      this.mesh = this.make(this.cap);
      this.scene.remove(old); old.dispose();
    }
    this.mesh.setMatrixAt(this.count, matrix);
    this.mesh.setColorAt(this.count, color);
    this.count++;
  }
  end() {
    this.mesh.count = this.count;
    this.mesh.instanceMatrix.needsUpdate = true;
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
  }
  dispose() { this.scene.remove(this.mesh); this.mesh.dispose(); this.geo.dispose(); }
}

const tmpM = new THREE.Matrix4();
const tmpQ = new THREE.Quaternion();
const tmpP = new THREE.Vector3();
const tmpS = new THREE.Vector3();
const tmpC = new THREE.Color();
const tmpV = new THREE.Vector3();
/** Neutral paint base that owner colours are mixed toward. */
const PAINT_BASE = new THREE.Color().setRGB(0.32, 0.33, 0.29);

function compose(x: number, y: number, z: number, yaw: number, sx: number, sy: number, sz: number) {
  tmpQ.setFromAxisAngle(UP, yaw);
  return tmpM.compose(tmpP.set(x, y, z), tmpQ, tmpS.set(sx, sy, sz));
}

/** Vertical sky gradient, also used (prefiltered) as the environment light. */
function skyTexture(): THREE.Texture {
  const c = document.createElement('canvas');
  c.width = 4; c.height = 256;
  const g = c.getContext('2d')!;
  const grad = g.createLinearGradient(0, 0, 0, 256);
  grad.addColorStop(0, '#4f82b8'); grad.addColorStop(0.42, '#9fc0dc'); grad.addColorStop(0.5, '#dfe6e6');
  grad.addColorStop(0.53, '#a9a89a'); grad.addColorStop(1, '#4c4a40');
  g.fillStyle = grad; g.fillRect(0, 0, 4, 256);
  const t = new THREE.CanvasTexture(c);
  t.mapping = THREE.EquirectangularReflectionMapping;
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/** Tileable grain (grey in [lo, hi]) that breaks up flat ground colour up close. */
function noiseTexture(size: number, lo: number, hi: number, seed: number): THREE.Texture {
  const data = new Uint8Array(size * size * 4);
  let s = seed >>> 0;
  const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  const base = new Float32Array(size * size).map(() => rnd());
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    // Two-scale grain: a blurred field plus fine speckle, wrapped so it tiles.
    let v = 0;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) v += base[((y + dy + size) % size) * size + ((x + dx + size) % size)];
    v = v / 25 * 0.7 + base[y * size + x] * 0.3;
    const g = Math.round(255 * (lo + (hi - lo) * v));
    data.set([g, g, g, 255], (y * size + x) * 4);
  }
  const t = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.magFilter = THREE.LinearFilter; t.minFilter = THREE.LinearMipmapLinearFilter; t.generateMipmaps = true;
  t.needsUpdate = true;
  return t;
}

/** Gentle ripple normals for the water surface (scrolled each frame). */
function waterNormalTexture(): THREE.Texture {
  const n = 128, data = new Uint8Array(n * n * 4);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const a = (x / n) * Math.PI * 2, b = (y / n) * Math.PI * 2;
    const dx = 0.5 * Math.cos(a * 3 + b * 2) + 0.3 * Math.cos(a * 7 - b * 5) + 0.2 * Math.cos(a * 11 + b * 13);
    const dy = 0.5 * Math.cos(b * 3 - a) + 0.3 * Math.cos(b * 7 + a * 4) + 0.2 * Math.cos(b * 13 - a * 9);
    const len = Math.hypot(dx * 0.4, dy * 0.4, 1);
    data.set([Math.round(((dx * 0.4) / len * 0.5 + 0.5) * 255), Math.round(((dy * 0.4) / len * 0.5 + 0.5) * 255), Math.round((1 / len * 0.5 + 0.5) * 255), 255], (y * n + x) * 4);
  }
  const t = new THREE.DataTexture(data, n, n, THREE.RGBAFormat);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(12, 12);
  t.magFilter = THREE.LinearFilter; t.minFilter = THREE.LinearMipmapLinearFilter; t.generateMipmaps = true;
  t.needsUpdate = true;
  return t;
}

export class FusionRenderer3D {
  readonly iso = false;
  selected = new Set<number>();
  hover = 0;
  ghost: Ghost | null = null;
  markers: { cx: number; cy: number; color: string; until: number }[] = [];
  dragBox: { x1: number; y1: number; x2: number; y2: number } | null = null;
  readonly orbit: OrbitCamera;
  /** Legacy screen-space camera (pixels at PX per cell), kept in sync with the orbit. */
  readonly camera: Camera;
  /** False when WebGL could not start; callers fall back to the 2D renderer. */
  readonly ok: boolean;
  lastFrame: RenderFrameV1 | null = null;

  private gl: HTMLCanvasElement;
  private renderer: THREE.WebGLRenderer | null = null;
  private scene = new THREE.Scene();
  private cam = new THREE.PerspectiveCamera(42, 1, 0.1, 600);
  private sun = new THREE.DirectionalLight(0xffeccc, 2.6);
  private skyTex: THREE.Texture | null = null;
  private envTex: THREE.Texture | null = null;
  private land: Landscape | null = null;
  private detailTex: THREE.Texture | null = null;
  private waterNormal: THREE.Texture | null = null;
  private scenery: Record<string, Part> = {};
  private models = new Map<string, Part>();
  private modelMat!: THREE.MeshStandardMaterial;
  private rotorMat!: THREE.MeshStandardMaterial;
  private overlay: CanvasRenderingContext2D;
  private mapView!: MapViewV1;
  private mapRev = -1;
  private vtxH: Float32Array | null = null;
  private terrain!: THREE.Mesh;
  private terrainGeo!: THREE.BufferGeometry;
  private fogTex!: THREE.DataTexture;
  private water!: THREE.Mesh;
  private parts: Record<string, Part> = {};
  private ghostMesh: THREE.Mesh;
  private ray = new THREE.Raycaster();
  private zoom = 1.25;
  private keyHandler: (e: KeyboardEvent) => void;
  private lostHandler: (e: Event) => void;
  private contextLost = false;
  private disposed = false;

  constructor(private canvas: HTMLCanvasElement, private game: Game, public viewer: number, private opts: { observer?: boolean } = {}) {
    this.overlay = canvas.getContext('2d')!;
    this.gl = document.createElement('canvas');
    this.gl.className = 'fusion3d-gl';
    Object.assign(this.gl.style, { position: 'absolute', inset: '0', width: '100%', height: '100%', pointerEvents: 'none', zIndex: '0' });
    canvas.parentElement?.insertBefore(this.gl, canvas);
    let ok = true;
    try {
      this.renderer = new THREE.WebGLRenderer({ canvas: this.gl, antialias: true, powerPreference: 'high-performance' });
      this.renderer.setPixelRatio(Math.min(2, globalThis.devicePixelRatio || 1));
      this.renderer.shadowMap.enabled = true;
      this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
      this.renderer.outputColorSpace = THREE.SRGBColorSpace;
      this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
      this.renderer.toneMappingExposure = 1.05;
    } catch {
      ok = false;
      this.gl.remove();
    }
    this.ok = ok;
    // ENG-011: a lost context is surfaced, not silently drawn black.
    this.lostHandler = e => { e.preventDefault(); this.contextLost = true; };
    this.gl.addEventListener('webglcontextlost', this.lostHandler);
    this.gl.addEventListener('webglcontextrestored', () => { this.contextLost = false; this.mapRev = -1; });

    this.orbit = { tx: game.map.w / 2, tz: game.map.h / 2, dist: BASE_DIST / this.zoom, yaw: 0, pitch: (55 * Math.PI) / 180 };
    // Legacy screen-space camera, derived from the orbit (the battle screens pan
    // and zoom through it exactly as they do the 2D camera).
    const legacy = {} as Camera;
    Object.defineProperties(legacy, {
      x: { enumerable: true, get: () => this.legacyXY().x, set: (v: number) => this.setLegacy(v, undefined) },
      y: { enumerable: true, get: () => this.legacyXY().y, set: (v: number) => this.setLegacy(undefined, v) },
      zoom: { enumerable: true, get: () => this.zoom, set: (z: number) => { this.zoom = z; this.orbit.dist = BASE_DIST / z; } },
    });
    this.camera = legacy;

    // Sky: a soft gradient that also lights metal and water by reflection.
    this.skyTex = skyTexture();
    this.scene.background = this.skyTex;
    if (this.renderer) {
      const pm = new THREE.PMREMGenerator(this.renderer);
      this.envTex = pm.fromEquirectangular(this.skyTex).texture;
      pm.dispose();
      this.scene.environment = this.envTex;
      this.scene.environmentIntensity = 0.6;
    }
    this.scene.fog = new THREE.Fog(0xbfcdd6, 70, 260);
    this.scene.add(new THREE.HemisphereLight(0xd8e8ff, 0x4a3c28, 0.85));
    this.sun.position.set(-30, 60, -20);
    this.sun.castShadow = true;
    this.sun.shadow.mapSize.set(2048, 2048);
    const sc = this.sun.shadow.camera;
    sc.left = -40; sc.right = 40; sc.top = 40; sc.bottom = -40; sc.near = 1; sc.far = 200;
    this.sun.shadow.bias = -0.0008;
    this.scene.add(this.sun, this.sun.target);
    this.buildParts();
    this.ghostMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ color: 0x44ff66, transparent: true, opacity: 0.35, depthWrite: false }));
    this.ghostMesh.visible = false;
    this.scene.add(this.ghostMesh);

    // ENG-012: rotate the view in 45° steps ([ / ]) and reset north-up (\).
    this.keyHandler = e => {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      if (e.key === '[') this.rotate(-Math.PI / 4);
      else if (e.key === ']') this.rotate(Math.PI / 4);
      else if (e.key === '\\') this.rotate(-this.orbit.yaw);
      // Tilt from a low, cinematic angle to near top-down; Home resets the view.
      else if (e.key === 'PageUp') { this.orbit.pitch += Math.PI / 24; this.clampCamera(); }
      else if (e.key === 'PageDown') { this.orbit.pitch -= Math.PI / 24; this.clampCamera(); }
      else if (e.key === 'Home') { this.orbit.pitch = (55 * Math.PI) / 180; this.rotate(-this.orbit.yaw); }
    };
    window.addEventListener('keydown', this.keyHandler);
  }

  // ----------------------------------------------------------------- camera

  private viewSize() { return { w: this.canvas.width || 1, h: this.canvas.height || 1 }; }

  private legacyXY() {
    const { right, down } = screenAxes(this.orbit.yaw);
    const { w, h } = this.viewSize();
    const u = this.orbit.tx * right[0] + this.orbit.tz * right[1];
    const v = this.orbit.tx * down[0] + this.orbit.tz * down[1];
    return { x: u * PX - w / 2 / this.zoom, y: v * PX - h / 2 / this.zoom };
  }

  private setLegacy(x: number | undefined, y: number | undefined) {
    const { right, down } = screenAxes(this.orbit.yaw);
    const { w, h } = this.viewSize();
    const cur = this.legacyXY();
    const u = ((x ?? cur.x) + w / 2 / this.zoom) / PX;
    const v = ((y ?? cur.y) + h / 2 / this.zoom) / PX;
    this.orbit.tx = u * right[0] + v * down[0];
    this.orbit.tz = u * right[1] + v * down[1];
  }

  rotate(delta: number) {
    this.orbit.yaw += delta;
    this.clampCamera();
  }

  centerOn(cellX: number, cellY: number) {
    this.orbit.tx = cellX + 0.5; this.orbit.tz = cellY + 0.5;
    this.clampCamera();
  }

  /** THU-2943: cells the camera target may travel past the map edge (seamless world). */
  overscan = 0;
  /**
   * THU-2943 seam bridges: deck cells of the neighbouring regions' bridge
   * halves past this map's edges (this map's cells), with each span's live
   * state, so a seam bridge reads as one bridge. Supplied by the world screen.
   */
  beyondDecks: readonly { x: number; y: number; up: boolean }[] = [];

  clampCamera() {
    clampOrbit(this.orbit, this.game.map.w, this.game.map.h, this.overscan);
    this.zoom = BASE_DIST / this.orbit.dist;
  }

  minimapJump(fx: number, fy: number) { this.centerOn(fx * this.game.map.w, fy * this.game.map.h); }

  private syncCamera() {
    const { w, h } = this.viewSize();
    this.cam.aspect = w / h;
    this.cam.updateProjectionMatrix();
    const e = eyeOf(this.orbit);
    this.cam.position.set(e.x, e.y, e.z);
    this.cam.lookAt(this.orbit.tx, 0, this.orbit.tz);
    this.cam.updateMatrixWorld();
    // Shadow frustum follows the view so near detail stays crisp.
    const span = Math.max(24, this.orbit.dist * 1.3);
    const sc = this.sun.shadow.camera;
    sc.left = -span; sc.right = span; sc.top = span; sc.bottom = -span; sc.updateProjectionMatrix();
    this.sun.target.position.set(this.orbit.tx, 0, this.orbit.tz);
    this.sun.position.set(this.orbit.tx - 30, 60, this.orbit.tz - 22);
  }

  // ------------------------------------------------------------- projection

  /** Terrain surface height under a fractional cell point (bilinear over the mesh's own vertices). */
  groundAt(cx: number, cy: number): number {
    const L = this.land;
    if (!L) return 0;
    const x = Math.max(0, Math.min(L.vw - 1.0001, (cx + L.margin) * SUB)), y = Math.max(0, Math.min(L.vh - 1.0001, (cy + L.margin) * SUB));
    const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0, vw = L.vw, H = L.heights;
    const i = y0 * vw + x0;
    return (H[i] * (1 - fx) + H[i + 1] * fx) * (1 - fy) + (H[i + vw] * (1 - fx) + H[i + vw + 1] * fx) * fy;
  }

  /** Deck height when the cell is an intact bridge deck, else null. */
  private deckAt(cx: number, cy: number): number | null {
    const map = this.game.map;
    if (!map.deck) return null;
    const i = Math.max(0, Math.min(map.h - 1, Math.floor(cy))) * map.w + Math.max(0, Math.min(map.w - 1, Math.floor(cx)));
    const d = map.deck[i];
    if (!d || !map.spanUp![d - 1]) return null;
    const layout = map.bridges!.find(b => b.spans.some(s => s.index === d - 1));
    return layout ? deckHeightFor(layout.level) : null;
  }

  private worldToScreen(x: number, y: number, z: number) {
    const { w, h } = this.viewSize();
    tmpV.set(x, y, z).project(this.cam);
    return { x: (tmpV.x * 0.5 + 0.5) * w, y: (-tmpV.y * 0.5 + 0.5) * h, behind: tmpV.z > 1 };
  }

  private entityHeight(e: Entity): number {
    const def = e.kind === 'unit' ? this.game.pack.units[e.type] : undefined;
    const cx = e.x / LEPTONS, cy = e.y / LEPTONS;
    if (def?.kind === 'naval') return WATER_SURFACE;
    const deck = def?.kind !== 'aircraft' ? this.deckAt(cx, cy) : null;
    if (deck !== null) return deck;
    let alt = 0;
    if (def?.kind === 'aircraft') alt = (def.altitude ?? 1.5) * (e.order === 'rearm' && e.x === e.px && e.y === e.py ? 0.25 : 1);
    return Math.max(this.groundAt(cx, cy), WATER_SURFACE) + alt;
  }

  /** Lepton position to overlay pixels (at the entity's presented height). */
  toScreen(lx: number, ly: number) {
    this.syncCamera();
    const cx = lx / LEPTONS, cy = ly / LEPTONS;
    const s = this.worldToScreen(cx, Math.max(this.groundAt(cx, cy), WATER_SURFACE), cy);
    return { x: s.x, y: s.y };
  }

  /** Overlay pixel to the integer cell under it, height-aware (terrain raycast). */
  screenToCell(sx: number, sy: number) {
    const hit = this.groundPoint(sx, sy);
    return { x: Math.floor(hit.x), y: Math.floor(hit.z) };
  }

  private groundPoint(sx: number, sy: number): { x: number; z: number } {
    this.syncCamera();
    const { w, h } = this.viewSize();
    this.ray.setFromCamera(new THREE.Vector2((sx / w) * 2 - 1, -(sy / h) * 2 + 1), this.cam);
    if (this.terrain) {
      // Decks first: clicking a bridge picks the deck cell, not the water below.
      const targets: THREE.Object3D[] = [this.terrain];
      if (this.parts.bridgeDeck?.count) targets.unshift(this.parts.bridgeDeck.mesh);
      const hits = this.ray.intersectObjects(targets, false);
      if (hits.length) return { x: hits[0].point.x, z: hits[0].point.z };
    }
    const o = this.ray.ray.origin, d = this.ray.ray.direction;
    const t = Math.abs(d.y) < 1e-9 ? 0 : -o.y / d.y;
    return { x: o.x + d.x * Math.max(0, t), z: o.z + d.z * Math.max(0, t) };
  }

  /** Entity under an overlay point: units by projected distance, then the structure footprint. */
  pick(sx: number, sy: number): Entity | undefined {
    this.syncCamera();
    const viewer = this.game.players[this.viewer];
    let best: Entity | undefined, bestD = Math.max(14, 22 * this.zoom);
    for (const e of this.game.entities.values()) {
      if (e.hp <= 0 || e.kind !== 'unit' || e.carriedBy) continue;
      if (e.owner !== this.viewer && viewer && !viewer.visible[this.game.cellOf(e)]) continue;
      const s = this.worldToScreen(e.x / LEPTONS, this.entityHeight(e) + 0.2, e.y / LEPTONS);
      const d = Math.hypot(s.x - sx, s.y - sy);
      if (d < bestD) { best = e; bestD = d; }
    }
    if (best) return best;
    const g = this.groundPoint(sx, sy);
    const c = cellAt(g.x, g.z, this.game.map.w, this.game.map.h);
    if (!c) return undefined;
    const i = c.y * this.game.map.w + c.x;
    const id = this.game.map.occupied[i];
    if (!id || viewer && !viewer.explored[i]) return undefined;
    return this.game.entities.get(id);
  }

  // ---------------------------------------------------------------- terrain

  private rebuildTerrain() {
    const mv = this.mapView = buildMapView(this.game);
    const { w, h } = mv;
    if (this.terrain) { this.scene.remove(this.terrain); this.terrainGeo.dispose(); (this.terrain.material as THREE.Material).dispose(); }
    // THU-2943: in a seamless world the landscape also covers a margin of the
    // surrounding world, computed from the shared world field in world
    // coordinates, so neighbouring regions agree on the relief where they meet.
    const spec = this.game.worldgenSpec;
    const world = spec?.world;
    const L = this.land = buildLandscape(this.game, mv, world?.seed ?? 1, world ? {
      margin: 16, ox: world.ox, oy: world.oy,
      terrainAt: (x, y) => worldTerrainAt(this.game.pack, spec!, world.ox + x, world.oy + y),
    } : {
      // A bounded map: the land carries on past its edges (mirrored), dimmed
      // a little, so the horizon is landscape rather than a void.
      margin: 12, edgeDim: 0.35,
      terrainAt: (x, y) => {
        const mx = x < 0 ? -x - 1 : x >= w ? 2 * w - x - 1 : x, my = y < 0 ? -y - 1 : y >= h ? 2 * h - y - 1 : y;
        return this.game.map.terrain[Math.max(0, Math.min(h - 1, my)) * w + Math.max(0, Math.min(w - 1, mx))];
      },
    });
    const { vw, vh, margin: M } = L;
    this.detailTex ??= noiseTexture(128, 0.78, 1.0, 7);
    const pos = new Float32Array(vw * vh * 3);
    const uv = new Float32Array(vw * vh * 2);
    const vtx = this.vtxH = L.heights;
    for (let y = 0; y < vh; y++) for (let x = 0; x < vw; x++) {
      const k = y * vw + x;
      pos[k * 3] = x / SUB - M; pos[k * 3 + 1] = vtx[k]; pos[k * 3 + 2] = y / SUB - M;
      // Detail texture repeats every two cells.
      uv[k * 2] = x / SUB / 2; uv[k * 2 + 1] = y / SUB / 2;
    }
    // One continuous surface: no line marks where this region ends (regions
    // are invisible to players). Fog of war carries out from the edge cells.
    const idx = new Uint32Array((vw - 1) * (vh - 1) * 6);
    let p = 0;
    for (let y = 0; y < vh - 1; y++) for (let x = 0; x < vw - 1; x++) {
      const a = y * vw + x, b = a + 1, c = a + vw, d = c + 1;
      idx[p++] = a; idx[p++] = c; idx[p++] = b; idx[p++] = b; idx[p++] = c; idx[p++] = d;
    }
    const geo = this.terrainGeo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setAttribute('color', new THREE.BufferAttribute(L.colors, 3));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.computeVertexNormals();
    geo.computeBoundingSphere();

    if (!this.fogTex || this.fogTex.image.width !== w) {
      this.fogTex?.dispose();
      this.fogTex = new THREE.DataTexture(new Uint8Array(w * h).fill(255), w, h, THREE.RedFormat);
      this.fogTex.magFilter = THREE.LinearFilter;
      this.fogTex.needsUpdate = true;
    }
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, map: this.detailTex, roughness: 0.95, metalness: 0 });
    this.applyFog(mat, w, h);
    this.terrain = new THREE.Mesh(geo, mat);
    this.terrain.receiveShadow = true;
    this.scene.add(this.terrain);

    if (this.water) { this.scene.remove(this.water); this.water.geometry.dispose(); (this.water.material as THREE.Material).dispose(); }
    this.waterNormal ??= waterNormalTexture();
    const waterMat = new THREE.MeshStandardMaterial({
      color: 0x1f5f78, roughness: 0.12, metalness: 0.05, transparent: true, opacity: 0.8,
      normalMap: this.waterNormal, normalScale: new THREE.Vector2(0.35, 0.35),
    });
    this.applyFog(waterMat, w, h);
    this.water = new THREE.Mesh(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), waterMat);
    this.water.receiveShadow = true;
    this.scene.add(this.water);
    this.water.scale.set(w + 2 * M, 1, h + 2 * M);
    this.water.position.set(w / 2, WATER_SURFACE, h / 2);
    this.placeScenery(L, w, h);
    // Bridges are terrain infrastructure: the same fog shading applies to them.
    for (const k of ['bridgeDeck', 'rail', 'pier', 'hut', 'hutRoof']) this.applyFog(this.parts[k].mesh.material as THREE.Material, w, h);
  }

  /** Forests, boulders and shrubs: instanced, fogged like the ground they stand on. */
  private placeScenery(L: Landscape, w: number, h: number) {
    for (const p of Object.values(this.scenery)) p.dispose();
    this.scenery = {};
    const leaf = { conifer: new THREE.Color(0x27512a), broadleaf: new THREE.Color(0x3d6527), boulder: new THREE.Color(0x77736a), shrub: new THREE.Color(0x56772f) };
    const bark = new THREE.Color(1, 1, 1);
    for (const kind of ['conifer', 'broadleaf', 'boulder', 'shrub'] as const) {
      const items = L.scenery.filter(s => s.kind === kind);
      if (!items.length) continue;
      const geo = sceneryParts(kind);
      const mk = (g: THREE.BufferGeometry | null, rough: number) => {
        if (!g) return null;
        const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: rough, metalness: 0, flatShading: kind === 'boulder' });
        this.applyFog(mat, w, h);
        const part = new Part(this.scene, g, mat, items.length + 1);
        part.begin();
        return part;
      };
      const trunk = mk(geo.trunk, 0.95), crown = mk(geo.crown, kind === 'boulder' ? 0.9 : 0.8);
      for (const s of items) {
        const m = compose(s.x, s.y - 0.02, s.z, s.yaw, s.scale, s.scale * (kind === 'conifer' ? 1 + 0.25 * s.tint : 1), s.scale);
        trunk?.push(m, bark);
        tmpC.copy(leaf[kind]).multiplyScalar(1 + 0.18 * s.tint);
        crown?.push(m, tmpC);
      }
      trunk?.end(); crown?.end();
      if (trunk) this.scenery[`${kind}-trunk`] = trunk;
      if (crown) this.scenery[`${kind}-crown`] = crown;
    }
  }

  /**
   * ENG-017: fog of war darkens a surface per map cell by world position, in
   * the same pass as its lighting, so it lines up with cells from any camera
   * heading and covers every surface that shows terrain (ground and water).
   */
  private applyFog(mat: THREE.Material, w: number, h: number) {
    const fogTex = this.fogTex;
    mat.onBeforeCompile = shader => {
      shader.uniforms.fogOfWar = { value: fogTex };
      shader.uniforms.fogMapSize = { value: new THREE.Vector2(w, h) };
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nuniform vec2 fogMapSize;\nvarying vec2 vFowUv;')
        .replace('#include <project_vertex>', '#include <project_vertex>\nvec4 fowW = vec4(transformed, 1.0);\n#ifdef USE_INSTANCING\nfowW = instanceMatrix * fowW;\n#endif\nvFowUv = (modelMatrix * fowW).xz / fogMapSize;');
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform sampler2D fogOfWar;\nvarying vec2 vFowUv;')
        .replace('#include <dithering_fragment>', '#include <dithering_fragment>\ngl_FragColor.rgb *= texture2D(fogOfWar, vFowUv).r;');
    };
    mat.needsUpdate = true;
  }

  private updateFog(frame: RenderFrameV1) {
    const data = this.fogTex.image.data as Uint8Array;
    if (!frame.fog) data.fill(255);
    else for (let i = 0; i < frame.fog.length; i++) data[i] = frame.fog[i] === 2 ? 255 : frame.fog[i] === 1 ? 120 : 0;
    this.fogTex.needsUpdate = true;
  }

  // ------------------------------------------------------------------ parts

  private buildParts() {
    const std = (rough = 0.7) => new THREE.MeshStandardMaterial({ roughness: rough, metalness: 0.15 });
    const S = this.scene;
    // Models: vertex colours carry each part's own tone; the instance colour
    // tints team panels with the owner's colour and dims fixed detail with damage.
    this.modelMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.55, metalness: 0.35 });
    this.rotorMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5, metalness: 0.4, transparent: true, opacity: 0.85 });
    this.parts = {
      shadow: new Part(S, new THREE.CircleGeometry(0.32, 12).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.35, depthWrite: false }), 128, false),
      crystal: new Part(S, new THREE.OctahedronGeometry(0.16, 0).scale(0.8, 1.4, 0.8).translate(0, 0.12, 0), new THREE.MeshStandardMaterial({ roughness: 0.2, metalness: 0.1, emissive: 0x1c2a08 }), 1024, false),
      ring: new Part(S, new THREE.RingGeometry(0.42, 0.5, 24).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.9, depthWrite: false, side: THREE.DoubleSide }), 64, false),
      bridgeDeck: new Part(S, new THREE.BoxGeometry(1, 0.14, 1).translate(0, -0.07, 0), std(0.85), 128),
      rail: new Part(S, new THREE.BoxGeometry(1, 0.16, 0.08).translate(0, 0.08, 0), std(0.6), 128),
      pier: new Part(S, new THREE.CylinderGeometry(0.16, 0.2, 1, 8).translate(0, 0.5, 0), std(0.9), 64),
      scaffold: new Part(S, new THREE.BoxGeometry(0.96, 0.4, 0.96).translate(0, -0.2, 0), new THREE.MeshBasicMaterial({ color: 0xe8c040, wireframe: true, transparent: true, opacity: 0.7 }), 64, false),
      hut: new Part(S, new THREE.BoxGeometry(0.62, 0.42, 0.62).translate(0, 0.21, 0), std(0.8), 16),
      hutRoof: new Part(S, new THREE.ConeGeometry(0.5, 0.3, 4).rotateY(Math.PI / 4).translate(0, 0.57, 0), std(0.7), 16),
      shot: new Part(S, new THREE.SphereGeometry(0.05, 6, 4), new THREE.MeshBasicMaterial({ color: 0xfff2b0 }), 128, false),
      blast: new Part(S, new THREE.IcosahedronGeometry(0.5, 1), new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.6, depthWrite: false, blending: THREE.AdditiveBlending }), 128, false),
      smoke: new Part(S, new THREE.IcosahedronGeometry(0.5, 1), new THREE.MeshStandardMaterial({ roughness: 1, metalness: 0, transparent: true, opacity: 0.45, depthWrite: false }), 128, false),
      fire: new Part(S, new THREE.ConeGeometry(0.3, 0.8, 7).translate(0, 0.4, 0), new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.8, depthWrite: false, blending: THREE.AdditiveBlending }), 64, false),
    };
    for (const [name, part] of Object.entries(this.parts)) part.name = name;
  }

  /** The instanced part for one model mesh, created on first use. */
  private model(key: string, geo: THREE.BufferGeometry | null | undefined, rotor = false): Part | null {
    if (!geo) return null;
    let p = this.models.get(key);
    if (!p) {
      p = new Part(this.scene, geo.clone(), rotor ? this.rotorMat : this.modelMat, 32);
      p.name = key;
      p.begin();
      this.models.set(key, p);
    }
    return p;
  }

  /** Place every mesh of a model: hull, turret (own yaw) and rotor (spinning). */
  private pushModel(key: string, m: ModelParts, x: number, y: number, z: number, yaw: number, tyaw: number,
    sx: number, sy: number, sz: number, team: THREE.Color, tint: THREE.Color, spin: number) {
    this.model(`${key}:t`, m.team)?.push(compose(x, y, z, yaw, sx, sy, sz), team);
    this.model(`${key}:f`, m.fixed)?.push(compose(x, y, z, yaw, sx, sy, sz), tint);
    this.model(`${key}:tt`, m.turretTeam)?.push(compose(x, y, z, tyaw, sx, sy, sz), team);
    this.model(`${key}:tf`, m.turretFixed)?.push(compose(x, y, z, tyaw, sx, sy, sz), tint);
    if (m.rotor && m.rotorAt) {
      const [ox, oy, oz] = m.rotorAt;
      const c = Math.cos(yaw), s = Math.sin(yaw);
      const rx = ox * sx, rz = oz * sz;
      const u = Math.min(sx, sz);
      this.model(`${key}:r`, m.rotor, true)?.push(compose(x + rx * c + rz * s, y + oy * sy, z - rx * s + rz * c, spin, u, sy, u), tint);
    }
  }

  /** Smoke from damaged entities, and fire when badly hurt. */
  private damageFx(id: number, x: number, top: number, z: number, hpFrac: number, size: number, tick: number) {
    if (hpFrac >= 0.5) return;
    const heavy = hpFrac < 0.25;
    for (let k = 0; k < (heavy ? 4 : 2); k++) {
      const ph = (tick * 0.02 + k / (heavy ? 4 : 2) + id * 0.137) % 1;
      const drift = Math.sin(id * 1.7 + k * 2.1) * 0.25 * ph;
      const s = size * (0.12 + 0.3 * ph);
      const g = heavy ? 0.12 + 0.12 * ph : 0.32 + 0.2 * ph;
      this.parts.smoke.push(compose(x + drift, top + ph * 1.1 * size, z + drift * 0.6, 0, s, s, s), tmpC.setRGB(g, g, g));
    }
    if (heavy) {
      const f = 0.75 + 0.25 * Math.sin(tick * 0.9 + id);
      this.parts.fire.push(compose(x, top - 0.1 * size, z, tick * 0.2, size * 0.5 * f, size * 0.6 * f, size * 0.5 * f), tmpC.setRGB(1, 0.45 + 0.2 * f, 0.1));
    }
  }

  private resourcesDirty = true;
  private exploredCount = -1;
  /** Resource fields are terrain: shown only where the viewer has explored. */
  private placeResources(fog: Uint8Array | null) {
    const P = this.parts.crystal, m = this.mapView;
    P.begin();
    for (let i = 0; i < m.w * m.h; i++) {
      const lvl = m.resources[i];
      if (!lvl || (fog && fog[i] === 0)) continue;
      const x = i % m.w, y = (i / m.w) | 0;
      tmpC.setRGB(m.resourceColors[i * 3] / 255, m.resourceColors[i * 3 + 1] / 255, m.resourceColors[i * 3 + 2] / 255, THREE.SRGBColorSpace);
      for (let k = 0; k < lvl + 1; k++) {
        const jx = ((i * 37 + k * 61) % 100) / 100, jy = ((i * 53 + k * 29) % 100) / 100;
        const px = x + 0.2 + jx * 0.6, pz = y + 0.2 + jy * 0.6;
        P.push(compose(px, this.groundAt(px, pz), pz, k * 1.3, 1, 0.7 + 0.25 * lvl, 1), tmpC);
      }
    }
    P.end();
  }

  // ------------------------------------------------------------------- draw

  draw(alpha: number) {
    if (this.disposed) return;
    const { w, h } = this.viewSize();
    const frame = this.lastFrame = buildRenderFrame(this.game, this.viewer, { observer: this.opts.observer });
    if (frame.mapRevision !== this.mapRev) { this.rebuildTerrain(); this.mapRev = frame.mapRevision; this.resourcesDirty = true; }
    if (frame.fog) {
      let n = 0;
      for (let i = 0; i < frame.fog.length; i++) if (frame.fog[i]) n++;
      if (n !== this.exploredCount) { this.exploredCount = n; this.resourcesDirty = true; }
    }
    if (this.resourcesDirty) { this.placeResources(frame.fog); this.resourcesDirty = false; }
    this.updateFog(frame);
    if (this.waterNormal) { const t = performance.now() / 1000; this.waterNormal.offset.set(t * 0.012, t * 0.007); }
    this.syncCamera();
    this.placeEntities(frame, alpha);
    this.placeBridges(frame);
    this.placeTerritory();
    this.placeGhost();
    if (this.renderer && !this.contextLost) {
      const pr = this.renderer.getPixelRatio();
      if (this.gl.width !== Math.round(w * pr) || this.gl.height !== Math.round(h * pr)) this.renderer.setSize(w, h, false);
      this.renderer.render(this.scene, this.cam);
    }
    this.drawOverlay(frame, alpha);
  }

  private tops = new Map<number, number>();
  private placeEntities(frame: RenderFrameV1, alpha: number) {
    const own = (p: Part) => p !== this.parts.crystal && !BRIDGE_PARTS.has(p.name);
    for (const p of Object.values(this.parts)) if (own(p)) p.begin();
    for (const p of this.models.values()) p.begin();
    this.tops.clear();
    const P = this.parts;
    const team = new THREE.Color(), tint = new THREE.Color();
    const tick = frame.tick + alpha;
    for (const e of frame.entities) {
      const [r, g, b] = hexRgb(e.color);
      // Owner colours read as painted military finishes, not flat primaries.
      team.setRGB(r / 255, g / 255, b / 255, THREE.SRGBColorSpace).lerp(PAINT_BASE, 0.3);
      if (e.kind === 'structure') { this.placeStructure(e, team, tick); continue; }
      const x = e.px + (e.x - e.px) * alpha, z = e.py + (e.y - e.py) * alpha;
      const deck = e.onDeck ? this.deckAt(x, z) : null;
      const ground = deck ?? Math.max(this.groundAt(x, z), WATER_SURFACE);
      const yaw = facingYaw(e.facing), tyaw = facingYaw(e.turret);
      const arch = this.unitArch(e.type);
      const m = unitParts(arch);
      const dim = 0.6 + 0.4 * e.hpFrac;
      tint.setRGB(dim, dim, dim);
      let y = ground;
      const moving = e.x !== e.px || e.y !== e.py;
      switch (e.unitKind) {
        case 'infantry': if (moving) y += Math.abs(Math.sin(tick * 0.8 + e.id)) * 0.025; break;
        case 'aircraft':
          y = ground + e.altitude + Math.sin((tick + e.id) * 0.15) * 0.04;
          P.shadow.push(compose(x, Math.max(this.groundAt(x, z), WATER_SURFACE) + 0.02, z, 0, 1, 1, 1), tmpC.setRGB(0, 0, 0));
          break;
        case 'naval': y = WATER_SURFACE + Math.sin((tick + e.id * 7) * 0.08) * 0.015; break;
        default: if (arch === 'hover') y = ground + 0.06 + Math.sin((tick + e.id) * 0.12) * 0.015;
      }
      const spin = arch === 'heli' || arch === 'transport' ? tick * 0.9 : 0;
      // Units read clearly at battle zoom: infantry a little larger than life.
      const sc = e.unitKind === 'infantry' ? 1.45 : 1.1;
      this.pushModel(`u:${arch}`, m, x, y, z, yaw, e.hasWeapon ? tyaw : yaw, sc, sc, sc, team, tint, spin);
      const top = y + m.top * sc;
      this.tops.set(e.id, top);
      this.damageFx(e.id, x, top, z, e.hpFrac, e.unitKind === 'infantry' ? 0.4 : 0.8, tick);
      if (this.selected.has(e.id) || this.hover === e.id) {
        const c = e.relation === 'own' ? tmpC.setRGB(0.3, 1, 0.4) : e.relation === 'ally' ? tmpC.setRGB(0.4, 0.7, 1) : tmpC.setRGB(1, 0.35, 0.3);
        const big = e.unitKind === 'naval' ? 1.5 : arch === 'mcv' || arch === 'harvester' || arch === 'heavyTank' ? 1.25 : e.unitKind === 'infantry' ? 0.6 : 1;
        P.ring.push(compose(x, ground + 0.03, z, 0, big, 1, big), c);
      }
    }
    for (const s of frame.projectiles) {
      const gy = Math.max(this.groundAt(s.x, s.y), WATER_SURFACE);
      P.shot.push(compose(s.x, gy + 0.4, s.y, 0, 1, 1, 1), tmpC.setRGB(1, 0.9, 0.55));
    }
    for (const fx of frame.effects) {
      if (!/explo|blast|boom|death|hit|nuke|ion|strike/i.test(fx.kind)) continue;
      // Superweapon strikes are huge; note 'explosion' itself contains 'ion'.
      const k = fx.t, size = /nuke|ionStrike|laserStrike/.test(fx.kind) ? 3 : /^big/.test(fx.kind) ? 1.4 : /hit/i.test(fx.kind) ? 0.35 : 0.7;
      const gy = Math.max(this.groundAt(fx.x, fx.y), WATER_SURFACE);
      const s = size * (0.3 + k);
      // Additive: the fireball fades as it swells and rises.
      const glow = Math.pow(1 - k, 1.6);
      P.blast.push(compose(fx.x, gy + 0.15 + k * 0.45 * size, fx.y, k * 3, s, s * 0.85, s), tmpC.setRGB(glow, (0.75 - 0.5 * k) * glow, 0.3 * (1 - k) * glow));
      if (k > 0.3 && size >= 0.7) P.smoke.push(compose(fx.x, gy + 0.3 + k * 0.6, fx.y, 0, s * 0.8, s * 0.8, s * 0.8), tmpC.setRGB(0.2, 0.2, 0.2));
    }
    for (const p of Object.values(this.parts)) if (own(p)) p.end();
    for (const p of this.models.values()) p.end();
  }

  private archCache = new Map<string, ReturnType<typeof unitArchetype>>();
  private unitArch(type: string) {
    let a = this.archCache.get(type);
    if (!a) { a = unitArchetype(this.game, type); this.archCache.set(type, a); }
    return a;
  }

  /**
   * F3D WORLD-008: decks, rails, piers, rebuild scaffolds and repair huts.
   * Span condition shown is the viewer's last-known state: it updates only
   * while some cell of the span is in sight (no live leak under fog).
   */
  private bridgeMemory = new Map<string, SpanCondition>();
  private placeBridges(frame: RenderFrameV1) {
    const P = this.parts, map = this.game.map;
    for (const k of BRIDGE_PARTS) P[k].begin();
    const fog = frame.fog;
    const deckIntact = new THREE.Color(0x8f8676), deckDamaged = new THREE.Color(0x6e5b47), pierCol = new THREE.Color(0x6c6a62);
    const railCol = new THREE.Color(0x4c4a44), hutCol = new THREE.Color(0xc9b27a), roofCol = new THREE.Color(0x7a4a2c);
    for (const b of frame.bridges) {
      b.spans.forEach((span, k) => {
        const key = `${b.id}:${k}`;
        // Live while in sight or while it is the viewer's own repair job; otherwise last-known
        // (a never-seen bridge is remembered as built, its map state).
        const live = !fog || span.cells.some(c => fog[c] === 2) || b.job?.owner === this.viewer;
        if (live) this.bridgeMemory.set(key, span.condition);
        else if (!this.bridgeMemory.has(key)) this.bridgeMemory.set(key, 'intact');
        const cond = this.bridgeMemory.get(key)!;
        span.cells.forEach((c, n) => {
          const x = c % map.w, z = Math.floor(c / map.w);
          if (cond === 'intact' || cond === 'damaged') {
            P.bridgeDeck.push(compose(x + 0.5, b.deckHeight, z + 0.5, 0, 1, 1, 1), cond === 'damaged' ? deckDamaged : deckIntact);
            // Rails on each outside edge of the deck.
            const sides = b.axis === 'x' ? [[0, -1], [0, 1]] : [[-1, 0], [1, 0]];
            for (const [dx, dz] of sides) {
              const nx = x + dx, nz = z + dz;
              if (nx >= 0 && nz >= 0 && nx < map.w && nz < map.h && map.deck![nz * map.w + nx]) continue;
              const yaw = b.axis === 'x' ? 0 : Math.PI / 2;
              P.rail.push(compose(x + 0.5 + dx * 0.46, b.deckHeight, z + 0.5 + dz * 0.46, yaw, 1, 1, 1), railCol);
            }
          } else if (cond === 'rebuilding') {
            P.scaffold.push(compose(x + 0.5, b.deckHeight, z + 0.5, 0, 1, 1, 1), tmpC.setRGB(0.9, 0.75, 0.25));
          }
          // A pier at the start of every span (both lanes), standing in the river bed.
          if (n < 2) {
            const base = this.groundAt(x + 0.5, z + 0.5) - 0.1;
            P.pier.push(compose(x + 0.5, base, z + 0.5, 0, 1, Math.max(0.1, b.deckHeight - 0.14 - base), 1), pierCol);
          }
        });
      });
      for (const h of b.huts) {
        const x = (h % map.w) + 0.5, z = Math.floor(h / map.w) + 0.5, gy = this.groundAt(x, z);
        P.hut.push(compose(x, gy, z, 0, 1, 1, 1), hutCol);
        P.hutRoof.push(compose(x, gy, z, 0, 1, 1, 1), b.job ? tmpC.setRGB(0.9, 0.75, 0.25) : roofCol);
      }
    }
    // The far halves of seam bridges, at the height of our half that meets them.
    if (this.beyondDecks.length) {
      const beyond = new Set(this.beyondDecks.map(d => `${d.x},${d.y}`));
      for (const d of this.beyondDecks) {
        if (!d.up) continue;
        const cx = Math.max(0, Math.min(map.w - 1, d.x)), cz = Math.max(0, Math.min(map.h - 1, d.y));
        const meet = frame.bridges.find(b => b.spans.some(s => s.cells.includes(cz * map.w + cx)));
        const yDeck = meet?.deckHeight ?? deckHeightFor(0);
        const axisX = meet ? meet.axis === 'x' : d.x < 0 || d.x >= map.w;
        P.bridgeDeck.push(compose(d.x + 0.5, yDeck, d.y + 0.5, 0, 1, 1, 1), deckIntact);
        const sides = axisX ? [[0, -1], [0, 1]] : [[-1, 0], [1, 0]];
        for (const [dx, dz] of sides) {
          if (beyond.has(`${d.x + dx},${d.y + dz}`)) continue;
          P.rail.push(compose(d.x + 0.5 + dx * 0.46, yDeck, d.y + 0.5 + dz * 0.46, axisX ? 0 : Math.PI / 2, 1, 1, 1), railCol);
        }
      }
    }
    for (const k of BRIDGE_PARTS) P[k].end();
  }

  private placeStructure(e: EntityViewV1, team: THREE.Color, tick: number) {
    const P = this.parts;
    const arch = structureArchetype(this.game, e.type);
    const m = structureParts(arch);
    const cx = e.cx + e.w / 2, cz = e.cy + e.h / 2;
    let ground = -Infinity;
    for (let y = e.cy; y <= e.cy + e.h; y++) for (let x = e.cx; x <= e.cx + e.w; x++) ground = Math.max(ground, this.groundAt(x, y));
    if (!Number.isFinite(ground)) ground = 0;
    const s = Math.min(e.w, e.h);
    const built = Math.min(1, Math.max(0.15, (this.lastFrame!.tick - e.born) / 30));
    const dim = 0.6 + 0.4 * e.hpFrac;
    const tint = tmpC.clone().setRGB(dim, dim, dim);
    this.pushModel(`s:${arch}`, m, cx, ground, cz, 0, e.hasWeapon ? facingYaw(e.turret) : 0, e.w, s * built, e.h, team, tint, tick * 0.04);
    const top = ground + m.top * s * built;
    this.tops.set(e.id, top);
    this.damageFx(e.id, cx, top, cz, e.hpFrac, Math.max(1, s * 0.8), tick);
    if (this.selected.has(e.id) || this.hover === e.id) {
      const c = e.relation === 'own' ? tmpC.setRGB(0.3, 1, 0.4) : tmpC.setRGB(1, 0.35, 0.3);
      P.ring.push(compose(cx, ground + 0.03, cz, 0, e.w * 1.05, 1, e.h * 1.05), c);
    }
  }

  private placeGhost() {
    const g = this.ghost;
    const def = g ? this.game.pack.structures[g.item] : undefined;
    if (!g || !def) { this.ghostMesh.visible = false; return; }
    const player = this.game.players[this.viewer];
    const ok = !!player && this.game.canPlace(player, def.id, g.x, g.y);
    (this.ghostMesh.material as THREE.MeshBasicMaterial).color.set(ok ? 0x44ff66 : 0xff4444);
    let ground = 0;
    for (let y = g.y; y < g.y + def.h; y++) for (let x = g.x; x < g.x + def.w; x++) ground = Math.max(ground, this.groundAt(x, y));
    this.ghostMesh.scale.set(def.w, 0.6, def.h);
    this.ghostMesh.position.set(g.x + def.w / 2, ground + 0.3, g.y + def.h / 2);
    this.ghostMesh.visible = true;
  }

  // ---------------------------------------------------------------- overlay

  private drawOverlay(frame: RenderFrameV1, alpha: number) {
    const ctx = this.overlay;
    const { w, h } = this.viewSize();
    ctx.clearRect(0, 0, w, h);
    if (!this.renderer || this.contextLost) {
      ctx.fillStyle = '#000'; ctx.fillRect(0, 0, w, h);
      ctx.fillStyle = '#ddd'; ctx.font = '14px sans-serif'; ctx.textAlign = 'center';
      ctx.fillText(this.contextLost ? '3D view paused: graphics context lost — restoring…' : '3D view unavailable on this device', w / 2, h / 2);
      ctx.textAlign = 'start';
    }
    // Health bars for the selection, the hover target and damaged buildings.
    for (const e of frame.entities) {
      const show = this.selected.has(e.id) || this.hover === e.id || (e.kind === 'structure' && e.hpFrac < 1 && e.relation === 'own');
      if (!show) continue;
      const x = e.kind === 'structure' ? e.cx + e.w / 2 : e.px + (e.x - e.px) * alpha;
      const z = e.kind === 'structure' ? e.cy + e.h / 2 : e.py + (e.y - e.py) * alpha;
      const top = (this.tops.get(e.id) ?? 0.7 + Math.max(this.groundAt(x, z), WATER_SURFACE)) + 0.25;
      const s = this.worldToScreen(x, top, z);
      if (s.behind || s.x < -50 || s.y < -50 || s.x > w + 50 || s.y > h + 50) continue;
      const bw = e.kind === 'structure' ? 18 + e.w * 10 : 22;
      ctx.fillStyle = 'rgba(0,0,0,0.6)'; ctx.fillRect(s.x - bw / 2 - 1, s.y - 1, bw + 2, 5);
      ctx.fillStyle = e.hpFrac > 0.5 ? '#3ce060' : e.hpFrac > 0.25 ? '#f0d040' : '#f04030';
      ctx.fillRect(s.x - bw / 2, s.y, bw * e.hpFrac, 3);
      if (e.kind === 'unit' && e.rank > 0) { ctx.fillStyle = '#ffd24a'; ctx.fillText(e.rank > 1 ? '★★' : '★', s.x + bw / 2 + 2, s.y + 5); }
    }
    // Bridge repair progress above the hut, only while the viewer can see it.
    for (const b of frame.bridges) {
      if (!b.job) continue;
      const hut = b.huts[0];
      const hx = (hut % this.game.map.w) + 0.5, hz = Math.floor(hut / this.game.map.w) + 0.5;
      const s = this.worldToScreen(hx, this.groundAt(hx, hz) + 1.1, hz);
      if (s.behind) continue;
      ctx.fillStyle = 'rgba(0,0,0,0.6)'; ctx.fillRect(s.x - 21, s.y - 1, 42, 6);
      ctx.fillStyle = '#e8c040'; ctx.fillRect(s.x - 20, s.y, 40 * b.job.progress, 4);
    }
    const now = performance.now();
    this.markers = this.markers.filter(m => m.until > now);
    for (const m of this.markers) {
      const s = this.worldToScreen(m.cx + 0.5, Math.max(this.groundAt(m.cx, m.cy), WATER_SURFACE), m.cy + 0.5);
      const k = (m.until - now) / 600;
      ctx.strokeStyle = m.color; ctx.globalAlpha = Math.max(0, Math.min(1, k)); ctx.lineWidth = 2;
      ctx.beginPath(); ctx.ellipse(s.x, s.y, 14 * (1.4 - k * 0.4) * Math.max(0.5, this.zoom), 7 * (1.4 - k * 0.4) * Math.max(0.5, this.zoom), 0, 0, Math.PI * 2); ctx.stroke();
      ctx.globalAlpha = 1;
    }
    if (this.dragBox) {
      const b = this.dragBox;
      ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 1;
      ctx.strokeRect(Math.min(b.x1, b.x2) + 0.5, Math.min(b.y1, b.y2) + 0.5, Math.abs(b.x2 - b.x1), Math.abs(b.y2 - b.y1));
    }
    // Compass so a rotated view stays oriented.
    const yaw = this.orbit.yaw;
    if (Math.abs(Math.sin(yaw)) > 1e-3 || Math.cos(yaw) < 0) {
      const cx = w - 26, cy = 58;
      ctx.fillStyle = 'rgba(0,0,0,0.45)'; ctx.beginPath(); ctx.arc(cx, cy, 16, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = '#e8e0c8'; ctx.lineWidth = 2; ctx.beginPath();
      // World north on screen: right component -sin(yaw), up component cos(yaw).
      const nx = -Math.sin(yaw), ny = -Math.cos(yaw);
      ctx.moveTo(cx, cy); ctx.lineTo(cx + nx * 12, cy + ny * 12); ctx.stroke();
      ctx.fillStyle = '#e8e0c8'; ctx.font = '9px sans-serif'; ctx.fillText('N', cx + nx * 12 - 3, cy + ny * 12 - 2);
    }
  }

  // ---------------------------------------------------------------- minimap

  drawMinimap(target: HTMLCanvasElement, radar: boolean) {
    const g = target.getContext('2d')!;
    const W = target.width, H = target.height;
    g.fillStyle = '#000'; g.fillRect(0, 0, W, H);
    if (!radar || !this.mapView) return;
    const { w, h } = this.mapView;
    const frame = this.lastFrame;
    const img = g.createImageData(w, h);
    for (let i = 0; i < w * h; i++) {
      const f = frame?.fog ? frame.fog[i] : 2;
      const res = this.mapView.resources[i];
      const src = res ? this.mapView.resourceColors : this.mapView.colors;
      const dim = f === 2 ? 1 : f === 1 ? 0.6 : 0;
      img.data[i * 4] = src[i * 3] * dim; img.data[i * 4 + 1] = src[i * 3 + 1] * dim; img.data[i * 4 + 2] = src[i * 3 + 2] * dim; img.data[i * 4 + 3] = 255;
    }
    const tmp = document.createElement('canvas'); tmp.width = w; tmp.height = h;
    tmp.getContext('2d')!.putImageData(img, 0, 0);
    g.imageSmoothingEnabled = false;
    g.drawImage(tmp, 0, 0, W, H);
    const sx = W / w, sy = H / h;
    for (const e of frame?.entities ?? []) {
      g.fillStyle = e.color;
      if (e.kind === 'structure') g.fillRect(e.cx * sx, e.cy * sy, Math.max(2, e.w * sx), Math.max(2, e.h * sy));
      else g.fillRect(Math.floor(e.x) * sx, Math.floor(e.y) * sy, Math.max(2, sx), Math.max(2, sy));
    }
    // The real ground footprint of the perspective view (a trapezoid).
    const { w: vw, h: vh } = this.viewSize();
    const pts = [[0, 0], [vw, 0], [vw, vh], [0, vh]].map(([px, py]) => this.groundPoint(px, py));
    g.strokeStyle = '#ffffff'; g.lineWidth = 1; g.beginPath();
    pts.forEach((p, i) => (i ? g.lineTo(p.x * sx, p.z * sy) : g.moveTo(p.x * sx, p.z * sy)));
    g.closePath(); g.stroke();
  }

  // ---------------------------------------------------------------- lifecycle

  /** ENG-011: release every GPU resource and listener; safe to call twice. */
  // ---------------------------------------------------------------- territory (THU-2944)

  private borders: THREE.Mesh | null = null;
  private bordersOf: Int32Array | null = null;
  private bordersAlly = -2;
  /** Claimed land is outlined along its border: green yours, blue allied, red anyone else's. */
  private placeTerritory() {
    const t = this.game.territory;
    const me = this.game.players[this.viewer];
    const ally = me?.ally ?? -1;
    if (t === this.bordersOf && ally === this.bordersAlly) return;
    this.bordersOf = t; this.bordersAlly = ally;
    if (this.borders) { this.scene.remove(this.borders); this.borders.geometry.dispose(); (this.borders.material as THREE.Material).dispose(); this.borders = null; }
    if (!t) return;
    const { w, h } = this.game.map;
    const mine = this.game.claimKey(this.viewer);
    const allied = new Set<number>();
    for (const p of this.game.players) if (p.slot !== this.viewer && ally >= 0 && p.ally === ally) allied.add(this.game.claimKey(p.slot));
    const colour = (k: number) => k === mine ? [0.35, 1, 0.45] : allied.has(k) ? [0.4, 0.7, 1] : k === 1 ? [0.75, 0.75, 0.75] : [1, 0.35, 0.3];
    // A low glowing fence along the border, fading upwards: legible from any angle.
    const pos: number[] = [], col: number[] = [], idx: number[] = [];
    const H = 0.32;
    const seg = (x0: number, z0: number, x1: number, z1: number, k: number) => {
      const y0 = Math.max(this.groundAt(x0, z0), WATER_SURFACE) + 0.02, y1 = Math.max(this.groundAt(x1, z1), WATER_SURFACE) + 0.02;
      const n = pos.length / 3;
      pos.push(x0, y0, z0, x1, y1, z1, x1, y1 + H, z1, x0, y0 + H, z0);
      const [r, g, b] = colour(k);
      col.push(r, g, b, 0.7, r, g, b, 0.7, r, g, b, 0, r, g, b, 0);
      idx.push(n, n + 1, n + 2, n, n + 2, n + 3);
    };
    const at = (x: number, y: number) => (x < 0 || y < 0 || x >= w || y >= h ? 0 : t[y * w + x]);
    const inset = 0.08;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const k = t[y * w + x];
      if (k <= 0) continue;
      if (at(x - 1, y) !== k) seg(x + inset, y, x + inset, y + 1, k);
      if (at(x + 1, y) !== k) seg(x + 1 - inset, y, x + 1 - inset, y + 1, k);
      if (at(x, y - 1) !== k) seg(x, y + inset, x + 1, y + inset, k);
      if (at(x, y + 1) !== k) seg(x, y + 1 - inset, x + 1, y + 1 - inset, k);
    }
    if (!pos.length) return;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 4));
    geo.setIndex(idx);
    this.borders = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({
      vertexColors: true, transparent: true, depthWrite: false, side: THREE.DoubleSide, toneMapped: false, fog: false,
    }));
    this.borders.renderOrder = 2;
    this.scene.add(this.borders);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.borders) { this.borders.geometry.dispose(); (this.borders.material as THREE.Material).dispose(); }
    window.removeEventListener('keydown', this.keyHandler);
    this.gl.removeEventListener('webglcontextlost', this.lostHandler);
    for (const p of Object.values(this.parts)) p.dispose();
    for (const p of this.models.values()) p.dispose();
    for (const p of Object.values(this.scenery)) p.dispose();
    this.modelMat.dispose(); this.rotorMat.dispose();
    this.terrainGeo?.dispose(); this.fogTex?.dispose();
    (this.terrain?.material as THREE.Material | undefined)?.dispose();
    this.detailTex?.dispose(); this.waterNormal?.dispose(); this.skyTex?.dispose(); this.envTex?.dispose();
    this.ghostMesh.geometry.dispose(); (this.ghostMesh.material as THREE.Material).dispose();
    if (this.water) { this.water.geometry.dispose(); (this.water.material as THREE.Material).dispose(); }
    this.renderer?.dispose();
    this.renderer?.forceContextLoss?.();
    this.gl.remove();
    this.overlay.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }

  /** Renderer counters for performance/leak checks (ENG-041). */
  stats() {
    const info = this.renderer?.info;
    return { calls: info?.render.calls ?? 0, triangles: info?.render.triangles ?? 0, geometries: info?.memory.geometries ?? 0, textures: info?.memory.textures ?? 0 };
  }
}
