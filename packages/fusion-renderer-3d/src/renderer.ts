// F3D: a genuine GPU 3D presentation of Fusion (ENG-011 scene lifecycle,
// ENG-012 RTS camera + height-aware picking, ENG-013 terrain + water,
// ENG-014 instanced entities with stable identity, ENG-017 fog/ownership).
//
// Presentation only. Everything drawn comes from an immutable RenderFrameV1;
// nothing here writes to Game. It exposes the same surface the battle screens
// already drive on the Canvas2D FusionRenderer (camera, selection, picking,
// ghost, markers, minimap), so either renderer can sit behind one UI.
//
// Meshes are original procedural primitives built from each entity's role
// (infantry / vehicle / aircraft / naval / structure footprint, turret if it
// is armed, harvester bin) and its owner's colour. They are placeholders for
// the authored glTF pipeline (ENG-010 / ART-*), and are labelled as such.
import * as THREE from 'three';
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

function compose(x: number, y: number, z: number, yaw: number, sx: number, sy: number, sz: number) {
  tmpQ.setFromAxisAngle(UP, yaw);
  return tmpM.compose(tmpP.set(x, y, z), tmpQ, tmpS.set(sx, sy, sz));
}

/** Stable small hash so a structure type keeps one silhouette everywhere. */
function typeHash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0) / 4294967296;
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
  private sun = new THREE.DirectionalLight(0xfff2d8, 2.1);
  private overlay: CanvasRenderingContext2D;
  private mapView!: MapViewV1;
  private mapRev = -1;
  private vtxH: Float32Array | null = null;
  private beyond: THREE.Mesh | null = null;
  private terrain!: THREE.Mesh;
  private terrainGeo!: THREE.BufferGeometry;
  private colorTex!: THREE.DataTexture;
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

    this.scene.background = new THREE.Color(0x0b0f0c);
    this.scene.fog = new THREE.Fog(0x0b0f0c, 80, 220);
    this.scene.add(new THREE.HemisphereLight(0xcfe3ff, 0x3a3020, 1.1));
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

  clampCamera() {
    clampOrbit(this.orbit, this.game.map.w, this.game.map.h);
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
    const m = this.mapView;
    if (!m || !this.vtxH) return 0;
    const x = Math.max(0, Math.min(m.w - 1e-4, cx)), y = Math.max(0, Math.min(m.h - 1e-4, cy));
    const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0, vw = m.w + 1;
    const a = this.vtxH[y0 * vw + x0], b = this.vtxH[y0 * vw + x0 + 1];
    const c = this.vtxH[(y0 + 1) * vw + x0], d = this.vtxH[(y0 + 1) * vw + x0 + 1];
    return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy;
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
    if (this.terrain) { this.scene.remove(this.terrain); this.terrainGeo.dispose(); this.colorTex.dispose(); }
    // Vertex heights average the cells meeting at each corner, so shores and
    // rock faces slope instead of tearing open.
    const vw = w + 1, vh = h + 1;
    const pos = new Float32Array(vw * vh * 3);
    const uv = new Float32Array(vw * vh * 2);
    const vtx = this.vtxH = new Float32Array(vw * vh);
    for (let y = 0; y < vh; y++) for (let x = 0; x < vw; x++) {
      let sum = 0, n = 0;
      for (const [dx, dy] of [[-1, -1], [0, -1], [-1, 0], [0, 0]]) {
        const cx = x + dx, cy = y + dy;
        if (cx < 0 || cy < 0 || cx >= w || cy >= h) continue;
        sum += mv.heights[cy * w + cx]; n++;
      }
      const k = y * vw + x;
      pos[k * 3] = x; pos[k * 3 + 1] = n ? sum / n : 0; pos[k * 3 + 2] = y;
      vtx[k] = pos[k * 3 + 1];
      uv[k * 2] = x / w; uv[k * 2 + 1] = y / h;
    }
    const idx = new Uint32Array(w * h * 6);
    let p = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const a = y * vw + x, b = a + 1, c = a + vw, d = c + 1;
      idx[p++] = a; idx[p++] = c; idx[p++] = b;
      idx[p++] = b; idx[p++] = c; idx[p++] = d;
    }
    const geo = this.terrainGeo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.computeVertexNormals();
    geo.computeBoundingSphere();

    const rgba = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      rgba[i * 4] = mv.colors[i * 3]; rgba[i * 4 + 1] = mv.colors[i * 3 + 1]; rgba[i * 4 + 2] = mv.colors[i * 3 + 2]; rgba[i * 4 + 3] = 255;
    }
    this.colorTex = new THREE.DataTexture(rgba, w, h, THREE.RGBAFormat);
    this.colorTex.colorSpace = THREE.SRGBColorSpace;
    this.colorTex.magFilter = THREE.LinearFilter;
    this.colorTex.needsUpdate = true;
    if (!this.fogTex || this.fogTex.image.width !== w) {
      this.fogTex?.dispose();
      this.fogTex = new THREE.DataTexture(new Uint8Array(w * h).fill(255), w, h, THREE.RedFormat);
      this.fogTex.magFilter = THREE.LinearFilter;
      this.fogTex.needsUpdate = true;
    }
    const mat = new THREE.MeshLambertMaterial({ map: this.colorTex });
    this.applyFog(mat, w, h);
    this.terrain = new THREE.Mesh(geo, mat);
    this.terrain.receiveShadow = true;
    this.scene.add(this.terrain);

    if (this.water) { this.scene.remove(this.water); this.water.geometry.dispose(); (this.water.material as THREE.Material).dispose(); }
    const waterMat = new THREE.MeshPhongMaterial({ color: 0x2a6f9e, transparent: true, opacity: 0.82, shininess: 40, specular: 0x2a4050 });
    this.applyFog(waterMat, w, h);
    this.water = new THREE.Mesh(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2), waterMat);
    this.water.receiveShadow = true;
    this.scene.add(this.water);
    this.water.scale.set(w, 1, h);
    this.water.position.set(w / 2, WATER_SURFACE, h / 2);
    this.buildBeyond();
    // Bridges are terrain infrastructure: the same fog shading applies to them.
    for (const k of ['bridgeDeck', 'rail', 'pier', 'hut', 'hutRoof']) this.applyFog(this.parts[k].mesh.material as THREE.Material, w, h);
  }

  /**
   * THU-2943 seamless world: the land just beyond this region's edges, sampled
   * from the shared world field every region agrees on, drawn dim and distant
   * so the world visibly continues past the border. Public terrain only: no
   * neighbour units or structures are revealed.
   */
  private buildBeyond() {
    if (this.beyond) { this.scene.remove(this.beyond); this.beyond.geometry.dispose(); (this.beyond.material as THREE.Material).dispose(); this.beyond = null; }
    const spec = this.game.worldgenSpec;
    if (!spec?.world) return;
    const { w, h } = this.game.map;
    const M = 16;
    const pos: number[] = [], col: number[] = [];
    const colours = this.game.pack.terrains.map(t => new THREE.Color(t.color));
    const heightOf = (t: number) => (this.game.pack.terrains[t]?.water ? -0.32 : 0);
    const tAt = (x: number, y: number) => worldTerrainAt(this.game.pack, spec, spec.world!.ox + x, spec.world!.oy + y);
    for (let y = -M; y < h + M; y++) for (let x = -M; x < w + M; x++) {
      if (x >= 0 && y >= 0 && x < w && y < h) continue;
      const t = tAt(x, y);
      const c = colours[t] ?? new THREE.Color(0x556644);
      const fade = 0.55 * (1 - Math.min(1, Math.max(0, Math.max(-x, -y, x - (w - 1), y - (h - 1)) - 1) / M));
      const y0 = heightOf(t);
      // Same winding as the terrain mesh (counter-clockwise from above, normals up).
      const quad = [[x, y], [x, y + 1], [x + 1, y], [x + 1, y], [x, y + 1], [x + 1, y + 1]];
      for (const [qx, qy] of quad) {
        pos.push(qx, y0, qy);
        col.push(c.r * fade, c.g * fade, c.b * fade);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    geo.computeVertexNormals();
    this.beyond = new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ vertexColors: true }));
    this.beyond.receiveShadow = true;
    this.scene.add(this.beyond);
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
    this.parts = {
      hull: new Part(S, new THREE.BoxGeometry(0.62, 0.26, 0.86).translate(0, 0.13, 0), std()),
      track: new Part(S, new THREE.BoxGeometry(0.74, 0.14, 0.9).translate(0, 0.07, 0), std(0.95)),
      turret: new Part(S, new THREE.CylinderGeometry(0.2, 0.24, 0.16, 10).translate(0, 0.34, 0), std()),
      barrel: new Part(S, new THREE.CylinderGeometry(0.035, 0.035, 0.5, 6).rotateX(Math.PI / 2).translate(0, 0.35, 0.3), std(0.4)),
      bin: new Part(S, new THREE.BoxGeometry(0.5, 0.24, 0.42).translate(0, 0.36, -0.12), std()),
      body: new Part(S, new THREE.CapsuleGeometry(0.07, 0.16, 3, 6).translate(0, 0.17, 0), std()),
      head: new Part(S, new THREE.SphereGeometry(0.055, 8, 6).translate(0, 0.36, 0), std()),
      gun: new Part(S, new THREE.BoxGeometry(0.03, 0.03, 0.2).translate(0.06, 0.2, 0.1), std(0.4)),
      fuselage: new Part(S, new THREE.ConeGeometry(0.16, 0.9, 8).rotateX(Math.PI / 2), std(0.35)),
      wing: new Part(S, new THREE.BoxGeometry(0.95, 0.04, 0.24).translate(0, 0, -0.05), std(0.35)),
      shadow: new Part(S, new THREE.CircleGeometry(0.32, 12).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.35, depthWrite: false }), 128, false),
      ship: new Part(S, new THREE.CylinderGeometry(0.22, 0.08, 1.1, 6, 1).rotateX(Math.PI / 2).scale(1, 0.55, 1).translate(0, 0.08, 0), std(0.5)),
      deck: new Part(S, new THREE.BoxGeometry(0.22, 0.18, 0.34).translate(0, 0.24, -0.08), std()),
      base: new Part(S, new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0), std(0.85)),
      roof: new Part(S, new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0), std(0.6)),
      stack: new Part(S, new THREE.CylinderGeometry(0.12, 0.15, 1, 8).translate(0, 0.5, 0), std(0.7)),
      dome: new Part(S, new THREE.SphereGeometry(0.5, 14, 8, 0, Math.PI * 2, 0, Math.PI / 2), std(0.5)),
      crystal: new Part(S, new THREE.OctahedronGeometry(0.16, 0).scale(0.8, 1.4, 0.8).translate(0, 0.12, 0), new THREE.MeshStandardMaterial({ roughness: 0.25, metalness: 0.1, emissive: 0x222200 }), 1024, false),
      ring: new Part(S, new THREE.RingGeometry(0.42, 0.5, 24).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.9, depthWrite: false, side: THREE.DoubleSide }), 64, false),
      bridgeDeck: new Part(S, new THREE.BoxGeometry(1, 0.14, 1).translate(0, -0.07, 0), std(0.85), 128),
      rail: new Part(S, new THREE.BoxGeometry(1, 0.16, 0.08).translate(0, 0.08, 0), std(0.6), 128),
      pier: new Part(S, new THREE.CylinderGeometry(0.16, 0.2, 1, 8).translate(0, 0.5, 0), std(0.9), 64),
      scaffold: new Part(S, new THREE.BoxGeometry(0.96, 0.4, 0.96).translate(0, -0.2, 0), new THREE.MeshBasicMaterial({ color: 0xe8c040, wireframe: true, transparent: true, opacity: 0.7 }), 64, false),
      hut: new Part(S, new THREE.BoxGeometry(0.62, 0.42, 0.62).translate(0, 0.21, 0), std(0.8), 16),
      hutRoof: new Part(S, new THREE.ConeGeometry(0.5, 0.3, 4).rotateY(Math.PI / 4).translate(0, 0.57, 0), std(0.7), 16),
      shot: new Part(S, new THREE.SphereGeometry(0.06, 6, 4), new THREE.MeshBasicMaterial({ color: 0xffffff }), 128, false),
      blast: new Part(S, new THREE.SphereGeometry(0.5, 12, 8), new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.55, depthWrite: false }), 128, false),
    };
    for (const [name, part] of Object.entries(this.parts)) part.name = name;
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
        P.push(compose(x + 0.2 + jx * 0.6, m.heights[i], y + 0.2 + jy * 0.6, k * 1.3, 1, 0.7 + 0.25 * lvl, 1), tmpC);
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
    this.syncCamera();
    this.placeEntities(frame, alpha);
    this.placeBridges(frame);
    this.placeGhost();
    if (this.renderer && !this.contextLost) {
      const pr = this.renderer.getPixelRatio();
      if (this.gl.width !== Math.round(w * pr) || this.gl.height !== Math.round(h * pr)) this.renderer.setSize(w, h, false);
      this.renderer.render(this.scene, this.cam);
    }
    this.drawOverlay(frame, alpha);
  }

  private placeEntities(frame: RenderFrameV1, alpha: number) {
    const own = (p: Part) => p !== this.parts.crystal && !BRIDGE_PARTS.has(p.name);
    for (const p of Object.values(this.parts)) if (own(p)) p.begin();
    const P = this.parts;
    const team = new THREE.Color(), dark = new THREE.Color(), metal = new THREE.Color(0x8a8f8c);
    for (const e of frame.entities) {
      const [r, g, b] = hexRgb(e.color);
      team.setRGB(r / 255, g / 255, b / 255, THREE.SRGBColorSpace);
      dark.copy(team).multiplyScalar(0.55);
      const x = e.px + (e.x - e.px) * alpha, z = e.py + (e.y - e.py) * alpha;
      const deck = e.onDeck ? this.deckAt(x, z) : null;
      const ground = deck ?? Math.max(this.groundAt(x, z), WATER_SURFACE);
      if (e.kind === 'structure') { this.placeStructure(e, team, dark, metal); continue; }
      const yaw = facingYaw(e.facing), tyaw = facingYaw(e.turret);
      switch (e.unitKind) {
        case 'infantry': {
          const sp = facingYaw(e.facing);
          P.body.push(compose(x, ground, z, sp, 1, 1, 1), team);
          P.head.push(compose(x, ground, z, sp, 1, 1, 1), tmpC.setRGB(0.85, 0.72, 0.6));
          if (e.hasWeapon) P.gun.push(compose(x, ground, z, sp, 1, 1, 1), metal);
          break;
        }
        case 'aircraft': {
          const y = ground + e.altitude + Math.sin((frame.tick + e.id) * 0.15) * 0.04;
          P.fuselage.push(compose(x, y, z, yaw, 1, 1, 1), team);
          P.wing.push(compose(x, y, z, yaw, 1, 1, 1), dark);
          P.shadow.push(compose(x, ground + 0.02, z, 0, 1, 1, 1), tmpC.setRGB(0, 0, 0));
          break;
        }
        case 'naval': {
          P.ship.push(compose(x, WATER_SURFACE, z, yaw, 1, 1, 1), dark);
          P.deck.push(compose(x, WATER_SURFACE, z, yaw, 1, 1, 1), team);
          if (e.hasWeapon) {
            P.turret.push(compose(x, WATER_SURFACE + 0.05, z + 0, tyaw, 0.8, 0.8, 0.8), team);
            P.barrel.push(compose(x, WATER_SURFACE + 0.05, z, tyaw, 0.8, 0.8, 0.8), metal);
          }
          break;
        }
        default: {
          P.track.push(compose(x, ground, z, yaw, 1, 1, 1), tmpC.setRGB(0.16, 0.16, 0.15));
          P.hull.push(compose(x, ground + 0.08, z, yaw, 1, 1, 1), team);
          if (e.harvester) P.bin.push(compose(x, ground + 0.08, z, yaw, 1, e.tags.includes('laden') ? 1.25 : 1, 1), dark);
          if (e.hasWeapon) {
            P.turret.push(compose(x, ground + 0.08, z, tyaw, 1, 1, 1), dark);
            P.barrel.push(compose(x, ground + 0.08, z, tyaw, 1, 1, 1), metal);
          }
        }
      }
      if (this.selected.has(e.id) || this.hover === e.id) {
        const c = e.relation === 'own' ? tmpC.setRGB(0.3, 1, 0.4) : e.relation === 'ally' ? tmpC.setRGB(0.4, 0.7, 1) : tmpC.setRGB(1, 0.35, 0.3);
        P.ring.push(compose(x, ground + 0.03, z, 0, e.unitKind === 'naval' ? 1.4 : 1, 1, e.unitKind === 'naval' ? 1.4 : 1), c);
      }
    }
    for (const s of frame.projectiles) {
      const gy = Math.max(this.groundAt(s.x, s.y), WATER_SURFACE);
      P.shot.push(compose(s.x, gy + 0.45, s.y, 0, 1, 1, 1), tmpC.setRGB(1, 0.9, 0.5));
    }
    for (const fx of frame.effects) {
      if (!/explo|blast|boom|death|hit|nuke|ion|strike/i.test(fx.kind)) continue;
      const k = fx.t, size = /nuke|ion|strike/i.test(fx.kind) ? 3 : 0.6;
      const gy = Math.max(this.groundAt(fx.x, fx.y), WATER_SURFACE);
      const s = size * (0.3 + k);
      P.blast.push(compose(fx.x, gy + 0.2, fx.y, 0, s, s * 0.8, s), tmpC.setRGB(1, 0.75 - 0.5 * k, 0.25 * (1 - k)));
    }
    for (const p of Object.values(this.parts)) if (own(p)) p.end();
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
    for (const k of BRIDGE_PARTS) P[k].end();
  }

  private placeStructure(e: EntityViewV1, team: THREE.Color, dark: THREE.Color, metal: THREE.Color) {
    const P = this.parts;
    const hsh = typeHash(e.type);
    const cx = e.cx + e.w / 2, cz = e.cy + e.h / 2;
    let ground = -Infinity;
    for (let y = e.cy; y < e.cy + e.h; y++) for (let x = e.cx; x < e.cx + e.w; x++) ground = Math.max(ground, this.groundAt(x, y));
    if (!Number.isFinite(ground)) ground = 0;
    const small = e.w * e.h <= 1;
    const height = small ? 0.45 + hsh * 0.35 : 0.55 + hsh * 0.9 + Math.min(e.w, e.h) * 0.12;
    const built = Math.min(1, Math.max(0.15, (this.lastFrame!.tick - e.born) / 30));
    const hpDim = 0.55 + 0.45 * e.hpFrac;
    P.base.push(compose(cx, ground, cz, 0, e.w * 0.92, height * built, e.h * 0.92), tmpC.setRGB(0.55 * hpDim, 0.55 * hpDim, 0.52 * hpDim));
    if (!small) {
      P.roof.push(compose(cx, ground + height * built, cz, 0, e.w * 0.7, 0.12, e.h * 0.7), team);
      const variant = Math.floor(hsh * 4);
      if (variant === 0) P.stack.push(compose(e.cx + 0.45, ground + height * built, e.cy + 0.45, 0, 1, 0.7 + hsh, 1), metal);
      else if (variant === 1) P.dome.push(compose(cx, ground + height * built + 0.1, cz, 0, Math.min(e.w, e.h) * 0.6, 0.6, Math.min(e.w, e.h) * 0.6), dark);
      else if (variant === 2) P.stack.push(compose(e.cx + e.w - 0.45, ground + height * built, e.cy + e.h - 0.45, 0, 1.4, 0.5 + hsh, 1.4), dark);
    }
    if (e.hasWeapon) {
      const tyaw = facingYaw(e.turret);
      P.turret.push(compose(cx, ground + height * built - 0.28, cz, tyaw, 1.2, 1.2, 1.2), team);
      P.barrel.push(compose(cx, ground + height * built - 0.28, cz, tyaw, 1.3, 1.3, 1.3), metal);
    }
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
      const top = (e.kind === 'structure' ? 1.6 : e.layer === 'air' ? e.altitude + 0.5 : 0.7) + Math.max(this.groundAt(x, z), WATER_SURFACE);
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
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    window.removeEventListener('keydown', this.keyHandler);
    this.gl.removeEventListener('webglcontextlost', this.lostHandler);
    for (const p of Object.values(this.parts)) p.dispose();
    this.terrainGeo?.dispose(); this.colorTex?.dispose(); this.fogTex?.dispose();
    this.ghostMesh.geometry.dispose(); (this.ghostMesh.material as THREE.Material).dispose();
    if (this.water) { this.water.geometry.dispose(); (this.water.material as THREE.Material).dispose(); }
    if (this.beyond) { this.beyond.geometry.dispose(); (this.beyond.material as THREE.Material).dispose(); }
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
