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
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { SUB, buildLandscape, type Landscape } from './terrain.js';
import { sceneryParts, structureArchetype, structureParts, unitArchetype, unitParts, type Emitter, type ModelParts, type RigPart, type V3 } from './models.js';
import { LEPTONS } from '../../fusion/src/core.js';
import type { Entity, Game } from '../../fusion/src/game.js';
import {
  type EntityViewV1, type MapViewV1, type OrbitCamera, type RenderFrameV1,
  DIST_MIN, PITCH_MIN, WATER_SURFACE, buildMapView, buildRenderFrame, cellAt, clampOrbit, deckHeightFor, eyeOf, facingYaw, hexRgb, screenAxes,
} from '../../fusion-view/src/index.js';
import type { SpanCondition } from '../../fusion/src/bridges.js';
import { worldTerrainAt } from '../../fusion/src/worldgen.js';

export interface Camera { x: number; y: number; zoom: number }
export interface Ghost { item: string; x: number; y: number }

/** Screen-pixel scale of the legacy camera coordinates (one cell = 32 px at zoom 1). */
const PX = 32;
/** Camera distance (cells) at zoom 1. */
const BASE_DIST = 26;
/** Unit hit radius in map cells, and the smallest on-screen radius (touch-friendly). */
const PICK_CELLS = 0.6;
const PICK_MIN_PX = 16;
/** Below this camera distance the view starts lowering towards a close-up angle. */
const CLOSE_DIST = 12;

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
const tmpC2 = new THREE.Color();

/**
 * Soft round particles (smoke, steam, dust, glows) that always face the camera.
 * Instanced: the instance's translation places it, its X scale sizes it and
 * its colour tints it. `noise` breaks the disc into a billowing puff.
 */
function spriteMaterial(additive: boolean, opacity: number, noise: number, upright = false): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    transparent: true, depthWrite: false, toneMapped: false,
    blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
    uniforms: { opacity: { value: opacity }, noise: { value: noise } },
    defines: upright ? { UPRIGHT: 1 } : {},
    vertexShader: `
      varying vec2 vUv;
      varying vec3 vCol;
      varying float vSeed;
      void main() {
        vUv = uv;
        #ifdef USE_INSTANCING_COLOR
          vCol = instanceColor;
        #else
          vCol = vec3(1.0);
        #endif
        #ifdef USE_INSTANCING
          vec3 at = instanceMatrix[3].xyz;
          float sc = length(instanceMatrix[0].xyz);
          float sy = length(instanceMatrix[1].xyz);
        #else
          vec3 at = vec3(0.0); float sc = 1.0; float sy = 1.0;
        #endif
        vSeed = fract(dot(at, vec3(12.9898, 78.233, 37.719)));
        vec4 mv = modelViewMatrix * vec4(at, 1.0);
        #ifdef UPRIGHT
          float a = 0.0;
        #else
          float a = vSeed * 6.2831;
        #endif
        vec2 p = mat2(cos(a), -sin(a), sin(a), cos(a)) * position.xy;
        mv.xy += vec2(p.x * sc, p.y * sy);
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: `
      uniform float opacity;
      uniform float noise;
      varying vec2 vUv;
      varying vec3 vCol;
      varying float vSeed;
      float h(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
      float n2(vec2 p) { vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
        return mix(mix(h(i), h(i + vec2(1, 0)), f.x), mix(h(i + vec2(0, 1)), h(i + vec2(1, 1)), f.x), f.y); }
      void main() {
        vec2 c = vUv - 0.5;
        float r = length(c) * 2.0;
        float billow = n2(vUv * 5.0 + vSeed * 17.0) * 0.6 + n2(vUv * 11.0 - vSeed * 9.0) * 0.4;
        #ifdef UPRIGHT
          // A tongue of flame: wide at the base, licking to a point, hot core.
          c.x /= mix(1.0, 0.25, vUv.y);
          r = length(vec2(c.x * 2.0, (vUv.y - 0.3) * 1.4));
        #endif
        float edge = 1.0 - smoothstep(0.35 - noise * 0.25, 1.0, r + (billow - 0.5) * noise);
        if (edge <= 0.002) discard;
        // Lit from above: puffs are brighter on top, darker underneath.
        float shade = mix(1.0, 0.78 + 0.32 * vUv.y, noise);
        gl_FragColor = vec4(vCol * shade, edge * opacity);
      }`,
  });
}

/** Construction scaffolding on a 1x1 footprint, 1 tall: poles, rails and braces. */
function scaffoldGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  const pole = (x: number, z: number) => parts.push(new THREE.BoxGeometry(0.014, 1, 0.014).translate(x, 0.5, z));
  const railX = (y: number, z: number) => parts.push(new THREE.BoxGeometry(1, 0.01, 0.01).translate(0, y, z));
  const railZ = (y: number, x: number) => parts.push(new THREE.BoxGeometry(0.01, 0.01, 1).translate(x, y, 0));
  for (let i = 0; i <= 4; i++) { const t = -0.5 + i * 0.25; pole(t, -0.5); pole(t, 0.5); if (i > 0 && i < 4) { pole(-0.5, t); pole(0.5, t); } }
  for (const y of [0.33, 0.66, 1]) { railX(y, -0.5); railX(y, 0.5); railZ(y, -0.5); railZ(y, 0.5); }
  // Walkway planks on each level.
  for (const y of [0.33, 0.66]) for (const z of [-0.5, 0.5]) parts.push(new THREE.BoxGeometry(1, 0.008, 0.06).translate(0, y - 0.01, z + (z < 0 ? 0.03 : -0.03)));
  // Diagonal braces on the long faces.
  for (const z of [-0.5, 0.5]) for (let i = 0; i < 4; i++) parts.push(new THREE.BoxGeometry(0.008, 0.42, 0.008).rotateZ(i % 2 ? 0.6 : -0.6).translate(-0.375 + i * 0.25, 0.2, z));
  const g = mergeGeometries(parts.map(p => p.toNonIndexed()), false)!;
  for (const p of parts) p.dispose();
  return g;
}

/** A three-pronged flash star (muzzle blast), along +Z. */
function starGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [];
  for (let i = 0; i < 3; i++) parts.push(new THREE.ConeGeometry(0.22, 1, 4).rotateX(Math.PI / 2).translate(0, 0, 0.5).rotateZ((i * Math.PI) / 3));
  parts.push(new THREE.OctahedronGeometry(0.35, 0));
  const g = mergeGeometries(parts.map(p => p.toNonIndexed()), false)!;
  for (const p of parts) p.dispose();
  return g;
}

/**
 * Close-up surface detail for every model: mottled paint, fine grain and
 * grime gathering low on the hull, varying the shine with it. Computed in
 * world space so every instance looks a little different.
 */
function weathering(mat: THREE.MeshStandardMaterial) {
  mat.onBeforeCompile = shader => {
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vWxPos;\nvarying float vWxLow;')
      .replace('#include <project_vertex>', '#include <project_vertex>\nvec4 wxP = vec4(transformed, 1.0);\n#ifdef USE_INSTANCING\nwxP = instanceMatrix * wxP;\n#endif\nvWxPos = (modelMatrix * wxP).xyz;\nvWxLow = transformed.y;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
varying vec3 vWxPos;
varying float vWxLow;
float wxHash(vec3 p) { p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float wxNoise(vec3 x) {
  vec3 i = floor(x), f = fract(x); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(wxHash(i), wxHash(i + vec3(1,0,0)), f.x), mix(wxHash(i + vec3(0,1,0)), wxHash(i + vec3(1,1,0)), f.x), f.y),
             mix(mix(wxHash(i + vec3(0,0,1)), wxHash(i + vec3(1,0,1)), f.x), mix(wxHash(i + vec3(0,1,1)), wxHash(i + vec3(1,1,1)), f.x), f.y), f.z);
}`)
      .replace('#include <color_fragment>', `#include <color_fragment>
float wxBig = wxNoise(vWxPos * 7.0);
float wxFine = wxNoise(vWxPos * 46.0);
float wxGrime = smoothstep(0.22, 0.0, vWxLow) * (0.55 + 0.45 * wxBig);
diffuseColor.rgb *= 0.88 + 0.16 * wxBig + 0.06 * (wxFine - 0.5);
diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(0.62, 0.56, 0.48), wxGrime * 0.55);`)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = clamp(roughnessFactor + 0.25 * (wxBig - 0.5) + 0.25 * wxGrime, 0.15, 1.0);');
  };
  mat.needsUpdate = true;
}
/** Neutral paint base that owner colours are mixed toward. */
const PAINT_BASE = new THREE.Color().setRGB(0.32, 0.33, 0.29);

function compose(x: number, y: number, z: number, yaw: number, sx: number, sy: number, sz: number) {
  tmpQ.setFromAxisAngle(UP, yaw);
  return tmpM.compose(tmpP.set(x, y, z), tmpQ, tmpS.set(sx, sy, sz));
}

const tmpE = new THREE.Euler();
/** Like compose, with a roll (bank) and pitch on top of the heading. */
function composeYPR(out: THREE.Matrix4, x: number, y: number, z: number, yaw: number, pitch: number, roll: number, sx: number, sy: number, sz: number) {
  tmpQ.setFromEuler(tmpE.set(pitch, yaw, roll, 'YXZ'));
  return out.compose(tmpP.set(x, y, z), tmpQ, tmpS.set(sx, sy, sz));
}

const rigM = new THREE.Matrix4();
const rigL = new THREE.Matrix4();
const rigT = new THREE.Matrix4();
const emitV = new THREE.Vector3();
/** base * T(p) * local * T(-p): a local transform about a pivot in model space. */
function aboutPivot(out: THREE.Matrix4, base: THREE.Matrix4, p: V3, local: THREE.Matrix4) {
  rigT.makeTranslation(p[0], p[1], p[2]);
  out.multiplyMatrices(base, rigT).multiply(local);
  rigT.makeTranslation(-p[0], -p[1], -p[2]);
  return out.multiply(rigT);
}

/** Cheap deterministic hash in [0, 1) for presentation jitter. */
function hash01(n: number) {
  let h = Math.imul(n | 0, 2654435761) ^ 0x9e3779b9;
  h = Math.imul(h ^ (h >>> 15), 2246822507);
  h = Math.imul(h ^ (h >>> 13), 3266489909);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** What drives one entity's animated parts this frame. */
interface Drive {
  id: number;
  tick: number;
  /** Cells travelled forward along the hull (model units), accumulated. */
  dist: number;
  moving: boolean;
  aim: boolean;
  /** Ticks since the last shot, or -1. */
  fired: number;
  harvesting: boolean;
  /** Roll for aircraft turning, radians. */
  bank: number;
  /** Pitch: helicopters nose down when flying. */
  pitch: number;
  /** Structures: emitters always run; units: exhaust and dust only while moving. */
  structure: boolean;
  /** Model scale (to convert world distance into model distance). */
  scale: number;
  /** Absolute tick of the last shot (picks which of many muzzles flashes). */
  shotTick: number;
}

/** Per-entity presentation memory (distance travelled, turn rate). */
interface AnimMemory { dist: number; lx: number; lz: number; yaw: number; bank: number; seen: number }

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
  /** Zoom range the screens allow: from a wide overview down to a close-up of one unit. */
  readonly maxZoom = BASE_DIST / DIST_MIN;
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
  /** Self-lit model detail: lamps, screens, windows, engine glow. */
  private glowMat!: THREE.MeshBasicMaterial;
  private anim = new Map<number, AnimMemory>();
  private animFrame = 0;
  /** Camera follows this unit while it lives (F toggles on the selection). */
  follow = 0;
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
      // Follow the selected unit up close; F again (or Escape) lets go.
      else if (e.key === 'f' || e.key === 'F') this.follow = this.follow ? 0 : ([...this.selected][0] ?? 0);
      else if (e.key === 'Escape') this.follow = 0;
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
    // Close in, the view lowers towards the horizon (a cinematic angle) and
    // looks at the ground under the target, so a unit fills the screen.
    const ground = Math.max(this.groundAt(this.orbit.tx, this.orbit.tz), WATER_SURFACE);
    const near = Math.max(0, Math.min(1, (CLOSE_DIST - this.orbit.dist) / (CLOSE_DIST - DIST_MIN)));
    const view = { ...this.orbit, pitch: Math.max(PITCH_MIN, this.orbit.pitch - near * 0.45) };
    const e = eyeOf(view, ground * near);
    this.cam.position.set(e.x, e.y, e.z);
    this.cam.lookAt(this.orbit.tx, ground * near + near * 0.25, this.orbit.tz);
    this.cam.updateMatrixWorld();
    // Shadow frustum follows the view so near detail stays crisp.
    const span = Math.max(6, this.orbit.dist * 1.3);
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
    // A unit is hit within its own on-screen footprint (~0.6 cell around its
    // centre, at its depth), not a zoom-scaled radius: zoomed in, that radius
    // reached hundreds of pixels, so a move click beside a lone selected MCV
    // read as clicking the MCV itself (deploy) and beside other units as a
    // reselect — the order never left.
    let best: Entity | undefined, bestD = Infinity;
    for (const e of this.game.entities.values()) {
      if (e.hp <= 0 || e.kind !== 'unit' || e.carriedBy) continue;
      if (e.owner !== this.viewer && viewer && !viewer.visible[this.game.cellOf(e)]) continue;
      const wx = e.x / LEPTONS, wy = this.entityHeight(e) + 0.2, wz = e.y / LEPTONS;
      const s = this.worldToScreen(wx, wy, wz);
      const edge = this.worldToScreen(wx + PICK_CELLS, wy, wz);
      const reach = Math.max(PICK_MIN_PX, Math.hypot(edge.x - s.x, edge.y - s.y));
      const d = Math.hypot(s.x - sx, s.y - sy);
      if (d <= reach && d < bestD) { best = e; bestD = d; }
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
    weathering(this.modelMat);
    this.rotorMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5, metalness: 0.4, transparent: true, opacity: 0.85 });
    this.glowMat = new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false });
    const additive = (opacity = 1) => new THREE.MeshBasicMaterial({ transparent: true, opacity, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false });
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
      blast: new Part(S, new THREE.PlaneGeometry(1.6, 1.6), spriteMaterial(true, 0.9, 0.35), 128, false),
      smoke: new Part(S, new THREE.PlaneGeometry(1.5, 1.5), spriteMaterial(false, 0.55, 0.6), 256, false),
      fire: new Part(S, new THREE.PlaneGeometry(1, 1).translate(0, 0.5, 0), spriteMaterial(true, 0.95, 0.55, true), 256, false),
      /** Muzzle flashes, afterburners, beacons, sparks: additive light. */
      glow: new Part(S, new THREE.PlaneGeometry(1.8, 1.8), spriteMaterial(true, 1, 0), 256, false),
      /** A star-shaped flash for the first frames of a shot. */
      flash: new Part(S, starGeometry(), additive(1), 64, false),
      /** Tracer streaks for shots in flight, stretched along their heading. */
      tracer: new Part(S, new THREE.CylinderGeometry(0.018, 0.03, 0.42, 6).rotateX(Math.PI / 2), additive(1), 128, false),
      /** Tumbling wreckage thrown out by explosions. */
      debris: new Part(S, new THREE.DodecahedronGeometry(0.05, 0).scale(1.4, 0.6, 1), new THREE.MeshStandardMaterial({ roughness: 0.8, metalness: 0.4 }), 128),
      /** Wake foam on water and scorch marks on the ground. */
      foam: new Part(S, new THREE.CircleGeometry(0.5, 14).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.35, depthWrite: false }), 128, false),
      cage: new Part(S, scaffoldGeometry(), new THREE.MeshStandardMaterial({ roughness: 0.6, metalness: 0.5 }), 32),
      scorch: new Part(S, new THREE.CircleGeometry(0.5, 16).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.45, depthWrite: false }), 64, false),
    };
    for (const [name, part] of Object.entries(this.parts)) part.name = name;
  }

  /** The instanced part for one model mesh, created on first use. */
  private model(key: string, geo: THREE.BufferGeometry | null | undefined, kind: 'solid' | 'rotor' | 'glow' = 'solid'): Part | null {
    if (!geo) return null;
    let p = this.models.get(key);
    if (!p) {
      p = new Part(this.scene, geo.clone(), kind === 'rotor' ? this.rotorMat : kind === 'glow' ? this.glowMat : this.modelMat, 32, kind === 'solid');
      p.name = key;
      p.begin();
      this.models.set(key, p);
    }
    return p;
  }

  private hullM = new THREE.Matrix4();
  private turM = new THREE.Matrix4();
  /**
   * Place every mesh of a model: body, turret (own yaw), rotor, the animated
   * rig, then its emitters and muzzle flash. `d` drives the animation.
   */
  private pushModel(key: string, m: ModelParts, x: number, y: number, z: number, yaw: number, tyaw: number,
    sx: number, sy: number, sz: number, team: THREE.Color, tint: THREE.Color, spin: number, d: Drive) {
    const H = composeYPR(this.hullM, x, y, z, yaw, d.pitch, d.bank, sx, sy, sz);
    const Tt = composeYPR(this.turM, x, y, z, tyaw, d.pitch, d.bank, sx, sy, sz);
    const lit = tmpC2.setRGB(1, 1, 1).multiplyScalar(0.55 + 0.45 * tint.r);
    this.model(`${key}:t`, m.team)?.push(H, team);
    this.model(`${key}:f`, m.fixed)?.push(H, tint);
    this.model(`${key}:g`, m.glow, 'glow')?.push(H, lit);
    this.model(`${key}:tt`, m.turretTeam)?.push(Tt, team);
    this.model(`${key}:tf`, m.turretFixed)?.push(Tt, tint);
    this.model(`${key}:tg`, m.turretGlow, 'glow')?.push(Tt, lit);
    if (m.rotor && m.rotorAt) {
      rigL.makeRotationY(spin);
      rigT.makeTranslation(m.rotorAt[0], m.rotorAt[1], m.rotorAt[2]);
      this.model(`${key}:r`, m.rotor, 'rotor')?.push(rigM.multiplyMatrices(H, rigT).multiply(rigL), tint);
    }
    m.rig.forEach((r, i) => this.pushRig(`${key}:k${i}`, r, r.frame === 'turret' ? Tt : H, team, tint, lit, d));
    this.pushEmitters(m, H, Tt, sx, d);
  }

  /** One animated rig part, posed from the drive. */
  private pushRig(key: string, r: RigPart, base: THREE.Matrix4, team: THREE.Color, tint: THREE.Color, lit: THREE.Color, d: Drive) {
    const t = d.tick + d.id * 0.37 + (r.phase ?? 0) * 17;
    const put = (mat: THREE.Matrix4) => {
      this.model(`${key}:t`, r.team)?.push(mat, team);
      this.model(`${key}:f`, r.fixed)?.push(mat, tint);
      this.model(`${key}:g`, r.glow, 'glow')?.push(mat, lit);
    };
    const amp = r.amp ?? 0;
    // Walk cycle: one stride every ~0.2 model units travelled.
    const stride = d.dist * ((Math.PI * 2) / 0.2);
    const swing = d.moving ? Math.sin(stride) : 0;
    switch (r.anim) {
      case 'wheel': {
        rigL.makeRotationX(d.dist / (r.radius ?? 0.08));
        for (const at of r.at ?? []) { rigT.makeTranslation(at[0], at[1], at[2]); put(rigM.multiplyMatrices(base, rigT).multiply(rigL)); }
        return;
      }
      case 'treadTop': case 'treadBottom': {
        const per = r.period ?? 0.05;
        const off = ((d.dist % per) + per) % per;
        rigL.makeTranslation(0, 0, r.anim === 'treadTop' ? off : -off);
        put(rigM.multiplyMatrices(base, rigL));
        return;
      }
      case 'legL': rigL.makeRotationX(swing * amp); break;
      case 'legR': rigL.makeRotationX(-swing * amp); break;
      case 'armL': case 'armR': {
        // Aiming raises both arms to the shoulder; a shot kicks them back a little.
        // Aiming lifts the weapon level to the shoulder; a shot kicks it back.
        const kick = d.fired >= 0 && d.fired < 4 ? (1 - d.fired / 4) : 0;
        const walk = (r.anim === 'armL' ? -swing : swing) * amp;
        if (d.aim && !d.moving) {
          rigL.makeRotationX(-0.08 * kick);
          rigL.setPosition(0, 0.03, 0.012 - 0.012 * kick);
        } else rigL.makeRotationX(walk * 0.6);
        break;
      }
      case 'recoil': {
        const k = d.fired >= 0 && d.fired < 8 ? Math.pow(1 - d.fired / 8, 2) : 0;
        rigL.makeTranslation(0, 0, -amp * k);
        break;
      }
      case 'drum': rigL.makeRotationX(d.harvesting ? -t * (r.speed ?? 0.3) : 0); break;
      case 'spinY': rigL.makeRotationY(t * (r.speed ?? 0.2)); break;
      case 'spinX': rigL.makeRotationX(t * (r.speed ?? 0.2) * (d.structure || d.moving ? 1 : 0.4)); break;
      case 'spinZ': rigL.makeRotationZ(t * (r.speed ?? 0.2) * (d.moving ? 1 : 0.2)); break;
      case 'sway': rigL.makeRotationY(amp * Math.sin(t * (r.speed ?? 0.05))); break;
      case 'slideZ': rigL.makeTranslation(0, 0, amp * Math.sin(t * (r.speed ?? 0.03))); break;
      case 'bob': rigL.makeTranslation(0, amp * Math.sin(t * (r.speed ?? 0.05)), 0); break;
    }
    put(aboutPivot(rigM, base, r.pivot, rigL));
  }

  /** Exhaust, steam, flame, wakes, dust, beacons and sparks; then the muzzle flash. */
  private pushEmitters(m: ModelParts, H: THREE.Matrix4, Tt: THREE.Matrix4, scale: number, d: Drive) {
    const P = this.parts;
    const t = d.tick;
    for (let n = 0; n < m.emitters.length; n++) {
      const e: Emitter = m.emitters[n];
      const at = emitV.set(e.at[0], e.at[1], e.at[2]).applyMatrix4(e.frame === 'turret' ? Tt : H);
      const size = (e.size ?? 1) * scale;
      const seed = d.id * 7 + n * 13;
      switch (e.kind) {
        case 'exhaust': {
          const busy = d.structure || d.moving;
          for (let k = 0; k < (busy ? 3 : 0); k++) {
            const ph = (t * 0.035 + k / 3 + hash01(seed)) % 1;
            const s = size * (0.04 + 0.09 * ph);
            const g = 0.22 + 0.25 * ph;
            P.smoke.push(compose(at.x + Math.sin(seed + k) * 0.05 * ph, at.y + ph * 0.35 * size, at.z + Math.cos(seed + k) * 0.05 * ph, 0, s, s, s), tmpC.setRGB(g, g, g));
          }
          break;
        }
        case 'steam': {
          for (let k = 0; k < 4; k++) {
            const ph = (t * 0.012 + k / 4 + hash01(seed)) % 1;
            const s = size * (0.12 + 0.3 * ph);
            const g = 0.92 - 0.2 * ph;
            P.smoke.push(compose(at.x + Math.sin(t * 0.01 + k) * 0.15 * ph, at.y + ph * 0.9 * size, at.z + 0.1 * ph, 0, s, s * 0.8, s), tmpC.setRGB(g, g, g));
          }
          break;
        }
        case 'flame': {
          const f = 0.7 + 0.3 * Math.sin(t * 1.3 + seed) * Math.sin(t * 0.7);
          for (let k = 0; k < 3; k++) {
            const fk = 0.75 + 0.25 * Math.sin(t * (1.1 + k * 0.4) + seed + k * 2);
            P.fire.push(compose(at.x + (k - 1) * 0.03 * size, at.y, at.z, 0, size * (0.16 - k * 0.03) * fk, size * (0.34 - k * 0.06) * fk, 1), tmpC.setRGB(1, 0.5 + 0.25 * k * fk, 0.12 + 0.1 * k));
          }
          P.glow.push(compose(at.x, at.y + 0.05 * size, at.z, 0, size * 0.12, size * 0.12, size * 0.12), tmpC.setRGB(0.5 * f, 0.25 * f, 0.05));
          break;
        }
        case 'afterburner': {
          const c = new THREE.Color(e.color ?? 0xffb02e);
          const f = (d.moving ? 1 : 0.45) * (0.85 + 0.15 * Math.sin(t * 2.1 + seed));
          P.glow.push(composeYPR(rigM, at.x, at.y, at.z, Math.atan2(H.elements[8], H.elements[10]), 0, 0, size * 0.07 * f, size * 0.07 * f, size * 0.2 * f), tmpC.copy(c).multiplyScalar(f));
          break;
        }
        case 'wake': {
          if (!d.moving) break;
          for (let k = 0; k < 4; k++) {
            const ph = (t * 0.03 + k / 4 + hash01(seed)) % 1;
            const back = emitV.clone().set(e.at[0], e.at[1], e.at[2] - ph * 1.2).applyMatrix4(H);
            const s = size * (0.2 + ph * 0.6);
            P.foam.push(compose(back.x, WATER_SURFACE + 0.012, back.z, 0, s, 1, s * 0.7), tmpC.setRGB(1 - ph, 1 - ph, 1 - ph));
          }
          break;
        }
        case 'dust': {
          if (!d.moving || d.structure) break;
          for (let k = 0; k < 2; k++) {
            const ph = (t * 0.05 + k / 2 + hash01(seed)) % 1;
            const s = size * (0.08 + 0.22 * ph);
            const g = 0.55 - 0.15 * ph;
            P.smoke.push(compose(at.x + (hash01(seed + k) - 0.5) * 0.2, at.y + ph * 0.12, at.z + (hash01(seed + k + 9) - 0.5) * 0.2, 0, s, s * 0.6, s), tmpC.setRGB(g, g * 0.88, g * 0.7));
          }
          break;
        }
        case 'beacon': {
          const on = Math.sin(t * 0.35 + seed) > 0.2;
          if (!on) break;
          const c = tmpC.set(e.color ?? 0xff3a24);
          P.glow.push(compose(at.x, at.y, at.z, 0, scale * 0.05, scale * 0.05, scale * 0.05), c);
          break;
        }
        case 'spark': {
          // Welding flicker: short bright bursts at random moments.
          const slot = Math.floor(t / 3);
          if (hash01(seed * 31 + slot) > 0.35) break;
          const j = hash01(seed + slot);
          P.glow.push(compose(at.x + (j - 0.5) * 0.08 * scale, at.y, at.z + (hash01(slot) - 0.5) * 0.08 * scale, 0, scale * 0.03, scale * 0.03, scale * 0.03), tmpC.setRGB(0.9, 0.95, 1));
          break;
        }
        case 'lamp': break;
      }
    }
    // Muzzle flash on the first frames after a shot.
    if (d.fired >= 0 && d.fired < 3 && m.muzzles.length) {
      const base = m.muzzleFrame === 'turret' ? Tt : H;
      const list = m.muzzles.length > 2 ? [m.muzzles[(d.shotTick + d.id) % m.muzzles.length]] : m.muzzles;
      const k = 1 - d.fired / 3;
      const yawF = Math.atan2(base.elements[8], base.elements[10]);
      for (const mz of list) {
        const at = emitV.set(mz[0], mz[1], mz[2]).applyMatrix4(base);
        const s = scale * 0.11 * (0.6 + 0.6 * k);
        P.flash.push(composeYPR(rigM, at.x, at.y, at.z, yawF, 0, d.shotTick * 0.7, s, s, s * 1.8), tmpC.setRGB(1, 0.85, 0.45).multiplyScalar(k + 0.2));
        P.glow.push(compose(at.x, at.y, at.z, 0, s * 1.3, s * 1.3, s * 1.3), tmpC.setRGB(0.6 * k, 0.35 * k, 0.08 * k));
        if (d.fired >= 1) P.smoke.push(compose(at.x, at.y + 0.03, at.z, 0, s * 0.7, s * 0.7, s * 0.7), tmpC.setRGB(0.55, 0.55, 0.55));
      }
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
      // Several licking tongues of flame with a hot core, each flickering on its own beat.
      for (let k = 0; k < 4; k++) {
        const f = 0.7 + 0.3 * Math.sin(tick * (0.8 + k * 0.37) + id + k * 1.9);
        const ox = Math.sin(id * 2.3 + k * 1.7) * 0.18 * size, oz = Math.cos(id * 1.1 + k * 2.9) * 0.18 * size;
        const hot = k === 3;
        this.parts.fire.push(compose(x + (hot ? 0 : ox), top - 0.12 * size, z + (hot ? 0 : oz), 0,
          size * (hot ? 0.22 : 0.3) * f, size * (hot ? 0.4 : 0.62) * f, 1),
          hot ? tmpC.setRGB(1, 0.85, 0.45) : tmpC.setRGB(1, 0.38 + 0.2 * f, 0.08));
      }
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

  /** F: keep the camera on the followed unit while it lives (eased). */
  private followTarget(frame: RenderFrameV1, alpha: number) {
    if (!this.follow) return;
    const e = frame.entities.find(v => v.id === this.follow);
    if (!e) { this.follow = 0; return; }
    const x = e.px + (e.x - e.px) * alpha, z = e.py + (e.y - e.py) * alpha;
    this.orbit.tx += (x - this.orbit.tx) * 0.18;
    this.orbit.tz += (z - this.orbit.tz) * 0.18;
    this.clampCamera();
  }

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
    this.followTarget(frame, alpha);
    this.syncCamera();
    this.pruneAnim();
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
      const d = this.driveFor(e, x, z, yaw, sc, tick, frame.tick);
      if (arch === 'jet') d.bank = this.anim.get(e.id)!.bank;
      if (arch === 'heli' || arch === 'transport') d.pitch = moving ? 0.12 : 0;
      this.pushModel(`u:${arch}`, m, x, y, z, yaw, e.hasWeapon && e.unitKind !== 'infantry' ? tyaw : yaw, sc, sc, sc, team, tint, spin, d);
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
      // A glowing streak along the shot's heading, with a hot core.
      const head = Math.atan2(s.tx - s.x, s.ty - s.y);
      P.tracer.push(compose(s.x, gy + 0.4, s.y, head, 1, 1, 1), tmpC.setRGB(1, 0.78, 0.4));
      P.shot.push(compose(s.x, gy + 0.4, s.y, 0, 0.8, 0.8, 0.8), tmpC.setRGB(1, 0.95, 0.75));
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
      if (size >= 0.7) {
        // Wreckage thrown out on ballistic arcs, and a scorch left on the ground.
        const seed = Math.round(fx.x * 131 + fx.y * 977);
        const n = size >= 1.4 ? 9 : 6;
        for (let i = 0; i < n; i++) {
          const a = hash01(seed + i) * Math.PI * 2, v = 0.5 + hash01(seed + i * 3) * 0.9;
          const up = 1.4 + hash01(seed + i * 7) * 1.6;
          const ht = Math.max(0, (up * k - 2.6 * k * k) * size);
          const r = v * k * size * 1.2;
          P.debris.push(composeYPR(rigM, fx.x + Math.cos(a) * r, gy + 0.05 + ht, fx.y + Math.sin(a) * r, k * 9 + i, k * 7, k * 5, size, size, size), tmpC.setRGB(0.18, 0.17, 0.15));
        }
        const sc = size * 0.9 * Math.min(1, k * 3);
        P.scorch.push(compose(fx.x, gy + 0.015, fx.y, seed, sc, 1, sc), tmpC.setRGB(1, 1, 1));
      }
    }
    for (const p of Object.values(this.parts)) if (own(p)) p.end();
    for (const p of this.models.values()) p.end();
  }

  /**
   * Animation drive for a unit: distance travelled along its hull (for wheels,
   * tracks and the walk cycle), turn rate (aircraft bank), aim and fire timing.
   * Presentation memory only; the frame stays the single source of truth.
   */
  private driveFor(e: EntityViewV1, x: number, z: number, yaw: number, scale: number, tick: number, frameTick: number): Drive {
    let a = this.anim.get(e.id);
    if (!a) { a = { dist: 0, lx: x, lz: z, yaw, bank: 0, seen: 0 }; this.anim.set(e.id, a); }
    const dx = x - a.lx, dz = z - a.lz;
    // Forward is +Z rotated by yaw: (sin yaw, cos yaw) in world X/Z.
    const along = dx * Math.sin(yaw) + dz * Math.cos(yaw);
    if (Math.abs(along) < 1) a.dist += along / scale;
    let dyaw = yaw - a.yaw;
    while (dyaw > Math.PI) dyaw -= Math.PI * 2;
    while (dyaw < -Math.PI) dyaw += Math.PI * 2;
    a.bank += (Math.max(-0.7, Math.min(0.7, -dyaw * 9)) - a.bank) * 0.12;
    a.lx = x; a.lz = z; a.yaw = yaw; a.seen = this.animFrame;
    const moving = e.x !== e.px || e.y !== e.py;
    return {
      id: e.id, tick, dist: a.dist, moving, aim: e.attacking, fired: e.fired,
      harvesting: e.tags.includes('harvesting'), bank: 0, pitch: 0, structure: false, scale, shotTick: frameTick - e.fired,
    };
  }

  /** Forget animation memory of entities no longer drawn. */
  private pruneAnim() {
    if (++this.animFrame % 240) return;
    for (const [id, a] of this.anim) if (this.animFrame - a.seen > 240) this.anim.delete(id);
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
    const d: Drive = {
      id: e.id, tick, dist: 0, moving: false, aim: e.attacking, fired: e.fired, harvesting: false, bank: 0, pitch: 0,
      structure: built >= 1, scale: s, shotTick: this.lastFrame!.tick - e.fired,
    };
    // A new building rises out of its foundations inside the scaffolding.
    const sink = (1 - built) * m.top * s;
    this.pushModel(`s:${arch}`, m, cx, ground - sink, cz, 0, e.hasWeapon ? facingYaw(e.turret) : 0, e.w, s, e.h, team, tint, tick * 0.04, d);
    // Going up: a scaffold cage around the rising building, with welding sparks.
    if (built < 1) {
      P.cage.push(compose(cx, ground, cz, 0, e.w, Math.max(0.3, m.top) * s, e.h), tmpC.setRGB(0.85, 0.68, 0.22));
      const slot = Math.floor(tick / 2);
      for (let i = 0; i < 2; i++) {
        if (hash01(e.id * 17 + slot * 5 + i) > 0.6) continue;
        P.glow.push(compose(cx + (hash01(slot + i) - 0.5) * e.w * 0.8, ground + (0.1 + hash01(slot * 3 + i) * 0.5) * s * built, cz + (hash01(slot * 7 + i) - 0.5) * e.h * 0.8, 0, 0.04, 0.04, 0.04), tmpC.setRGB(0.9, 0.95, 1));
      }
    }
    const top = ground - sink + m.top * s;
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
    this.modelMat.dispose(); this.rotorMat.dispose(); this.glowMat.dispose();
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
