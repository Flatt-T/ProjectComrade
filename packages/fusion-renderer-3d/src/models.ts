// F3D models: original, procedurally built 3D models for every unit and
// structure, chosen by archetype from each definition's role and stats (what
// it does), never from a franchise-specific name.
//
// Each model is a static body (team-coloured panels, fixed-colour detail and
// self-lit glow: lamps, screens, engine light) plus a rig of animated parts:
// legs and arms that walk and aim, road wheels that roll, track links that run,
// barrels that recoil, rotors, dishes, cranes, flags and fans. Emitters mark
// where exhaust, steam, flame, wakes and beacons come from, and muzzles where
// shots leave. The renderer drives all of it from the immutable render frame.
//
// Model space: one cell = 1 unit, +Y up, +Z forward; units centred on their
// position, structures on a 1x1 footprint scaled to their real footprint.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import type { Game } from '../../fusion/src/game.js';
import { weaponCanTarget } from '../../fusion/src/rules.js';

export type UnitArchetype =
  | 'rifleman' | 'rocketeer' | 'engineer' | 'elite' | 'hound'
  | 'tank' | 'heavyTank' | 'artillery' | 'launcher' | 'scout' | 'apc' | 'hover' | 'harvester' | 'mcv'
  | 'jet' | 'heli' | 'transport'
  | 'patrolBoat' | 'warship' | 'sub';

export type StructureArchetype =
  | 'yard' | 'power' | 'refinery' | 'barracks' | 'factory' | 'airfield' | 'shipyard' | 'gun' | 'aaGun'
  | 'wall' | 'radar' | 'silo' | 'superweapon' | 'repair' | 'tech';

export type V3 = [number, number, number];

/**
 * How a rig part moves. The renderer supplies the drive value:
 * - legL/legR/armL/armR: walk cycle (swing about X at the pivot); arms also raise to aim.
 * - wheel: rolls about X with distance travelled (one instance per `at` offset).
 * - treadTop/treadBottom: track links slide along Z with distance travelled.
 * - recoil: slides back along -Z after a shot.
 * - drum: spins about X while harvesting.
 * - spinY/spinX/spinZ: continuous rotation (`speed` rad per tick).
 * - sway: oscillates about Y (`amp` rad); flags, cranes.
 * - slideZ: oscillates along Z (`amp` cells); gantries.
 * - bob: oscillates along Y (`amp` cells); pistons.
 * - bank: rolls about Z with the turn rate (aircraft).
 */
export type AnimKind =
  | 'legL' | 'legR' | 'armL' | 'armR' | 'wheel' | 'treadTop' | 'treadBottom' | 'recoil' | 'drum'
  | 'spinY' | 'spinX' | 'spinZ' | 'sway' | 'slideZ' | 'bob';

export interface RigPart {
  team: THREE.BufferGeometry | null;
  fixed: THREE.BufferGeometry | null;
  glow: THREE.BufferGeometry | null;
  /** Hull parts follow the hull facing; turret parts the turret facing. */
  frame: 'hull' | 'turret';
  /** Rotation centre in model space (geometry is built in model space). */
  pivot: V3;
  anim: AnimKind;
  amp?: number;
  speed?: number;
  /** wheel: one instance per offset, the geometry built around the origin. */
  at?: V3[];
  radius?: number;
  /** treads: link spacing. */
  period?: number;
  /** Phase offset (sway/bob/slide) so parts do not move in lockstep. */
  phase?: number;
}

export type EmitterKind = 'exhaust' | 'steam' | 'flame' | 'afterburner' | 'wake' | 'dust' | 'beacon' | 'lamp' | 'spark';
export interface Emitter {
  at: V3;
  frame: 'hull' | 'turret';
  kind: EmitterKind;
  /** Lamps and beacons: colour. */
  color?: number;
  size?: number;
}

export interface ModelParts {
  /** Static body: team-coloured, fixed-colour and self-lit geometry. */
  team: THREE.BufferGeometry | null;
  fixed: THREE.BufferGeometry | null;
  glow: THREE.BufferGeometry | null;
  /** Turns with the turret facing (pivot at the model origin). */
  turretTeam?: THREE.BufferGeometry | null;
  turretFixed?: THREE.BufferGeometry | null;
  turretGlow?: THREE.BufferGeometry | null;
  /** Spins about +Y at `rotorAt` (main rotor blades). */
  rotor?: THREE.BufferGeometry | null;
  rotorAt?: [number, number, number];
  rig: RigPart[];
  emitters: Emitter[];
  /** Where shots leave (frame given by `muzzleFrame`). */
  muzzles: V3[];
  muzzleFrame: 'hull' | 'turret';
  /** Height of the model's top, for smoke and health bars (model units). */
  top: number;
}

// ------------------------------------------------------------- the kit

const C = {
  metal: 0x4a4f4a, steel: 0x6b706c, gun: 0x26292a, track: 0x1d1c1a, tire: 0x161616, glass: 0x7fb4cc, skin: 0xc99b78,
  cloth: 0x4b4d3e, boot: 0x24221e, concrete: 0xa29f95, concreteDark: 0x7d7a72, roof: 0x5a5d57, rust: 0x7a5236,
  light: 0xfff1b0, glow: 0x7fe8ff, hazard: 0xd8b03a, white: 0xe9e9e4, red: 0xc0392b, wood: 0x6b4a2c,
  canvas: 0x7a7458, brass: 0xb08d3c, rubber: 0x222220, olive: 0x55583f, sand: 0x9c8a5e, black: 0x141414,
};
/** Self-lit colours. */
const L = { lamp: 0xfff2c0, red: 0xff3a24, green: 0x4dff7a, amber: 0xffb02e, cyan: 0x6ff3ff, screen: 0x7fd8ff, window: 0xffd890, plasma: 0x9be7ff };

interface PartOpts { team?: boolean; glow?: boolean; shade?: number; color?: number; rx?: number; ry?: number; rz?: number }

class Kit {
  private team: THREE.BufferGeometry[] = [];
  private fixed: THREE.BufferGeometry[] = [];
  private glow: THREE.BufferGeometry[] = [];
  add(g: THREE.BufferGeometry, x: number, y: number, z: number, o: PartOpts) {
    const geo = g.index ? g.toNonIndexed() : g;
    if (g !== geo) g.dispose();
    if (geo.getAttribute('uv')) geo.deleteAttribute('uv');
    if (geo.getAttribute('uv1')) geo.deleteAttribute('uv1');
    if (o.rx || o.ry || o.rz) geo.applyMatrix4(new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(o.rx ?? 0, o.ry ?? 0, o.rz ?? 0, 'YXZ')));
    geo.translate(x, y, z);
    const n = geo.getAttribute('position').count;
    const col = new Float32Array(n * 3);
    const c = new THREE.Color();
    if (o.team) c.setRGB(o.shade ?? 1, o.shade ?? 1, o.shade ?? 1);
    else c.setHex(o.color ?? C.metal, THREE.SRGBColorSpace).multiplyScalar(o.shade ?? 1);
    for (let i = 0; i < n; i++) { col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b; }
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    if (geo.getAttribute('normal') === undefined) geo.computeVertexNormals();
    (o.glow ? this.glow : o.team ? this.team : this.fixed).push(geo);
    return this;
  }
  box(w: number, h: number, d: number, x: number, y: number, z: number, o: PartOpts = {}) { return this.add(new THREE.BoxGeometry(w, h, d), x, y, z, o); }
  /** Box with softly rounded edges: catches the light on hull panels. */
  rbox(w: number, h: number, d: number, x: number, y: number, z: number, o: PartOpts = {}, r = Math.min(w, h, d) * 0.18) {
    return this.add(new RoundedBoxGeometry(w, h, d, 2, Math.max(0.002, Math.min(r, Math.min(w, h, d) / 2 - 0.001))), x, y, z, o);
  }
  cyl(rt: number, rb: number, h: number, x: number, y: number, z: number, o: PartOpts = {}, seg = 12) { return this.add(new THREE.CylinderGeometry(rt, rb, h, seg), x, y, z, o); }
  /** Cylinder lying along Z (barrels, tanks on their side). */
  tube(r: number, len: number, x: number, y: number, z: number, o: PartOpts = {}, seg = 10) { return this.add(new THREE.CylinderGeometry(r, r, len, seg), x, y, z, { ...o, rx: (o.rx ?? 0) + Math.PI / 2 }); }
  /** Tapered tube along Z: rBack at -Z, rFront at +Z. */
  taper(rBack: number, rFront: number, len: number, x: number, y: number, z: number, o: PartOpts = {}, seg = 10) {
    return this.add(new THREE.CylinderGeometry(rFront, rBack, len, seg), x, y, z, { ...o, rx: (o.rx ?? 0) + Math.PI / 2 });
  }
  /** Wheel: cylinder lying along X. */
  wheel(r: number, wdt: number, x: number, y: number, z: number, o: PartOpts = {}, seg = 16) { return this.add(new THREE.CylinderGeometry(r, r, wdt, seg), x, y, z, { color: C.tire, ...o, rz: Math.PI / 2 }); }
  sphere(r: number, x: number, y: number, z: number, o: PartOpts = {}, sy = 1, sz = 1) { const g = new THREE.SphereGeometry(r, 14, 10); g.scale(1, sy, sz); return this.add(g, x, y, z, o); }
  dome(r: number, x: number, y: number, z: number, o: PartOpts = {}, sy = 1) { const g = new THREE.SphereGeometry(r, 16, 8, 0, Math.PI * 2, 0, Math.PI / 2); g.scale(1, sy, 1); return this.add(g, x, y, z, o); }
  cone(r: number, h: number, x: number, y: number, z: number, o: PartOpts = {}, seg = 12) { return this.add(new THREE.ConeGeometry(r, h, seg), x, y, z, o); }
  torus(r: number, tube: number, x: number, y: number, z: number, o: PartOpts = {}) { return this.add(new THREE.TorusGeometry(r, tube, 6, 20), x, y, z, o); }
  lathe(points: [number, number][], x: number, y: number, z: number, o: PartOpts = {}, seg = 20) { return this.add(new THREE.LatheGeometry(points.map(([r, yy]) => new THREE.Vector2(r, yy)), seg), x, y, z, o); }
  /** Half cylinder along Z, curved side up (arched roofs). */
  arch(r: number, len: number, x: number, y: number, z: number, o: PartOpts = {}) { return this.add(new THREE.CylinderGeometry(r, r, len, 16, 1, false, -Math.PI / 2, Math.PI), x, y, z, { ...o, rx: Math.PI / 2, rz: Math.PI / 2 }); }
  /** Wedge: box with a sloped front (glacis), along Z. */
  wedge(w: number, h: number, d: number, x: number, y: number, z: number, o: PartOpts = {}, slope = 0.45) {
    const g = new THREE.BoxGeometry(w, h, d);
    const p = g.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < p.count; i++) if (p.getY(i) > 0 && p.getZ(i) > 0) p.setZ(i, p.getZ(i) - d * slope);
    g.computeVertexNormals();
    return this.add(g, x, y, z, o);
  }
  /** Prism hull: a box whose top face is narrower (sloped sides), along Z. */
  prism(wBottom: number, wTop: number, h: number, d: number, x: number, y: number, z: number, o: PartOpts = {}, noseIn = 0) {
    const g = new THREE.BoxGeometry(wBottom, h, d);
    const p = g.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < p.count; i++) {
      if (p.getY(i) > 0) p.setX(i, p.getX(i) * (wTop / wBottom));
      if (p.getZ(i) > 0 && p.getY(i) > 0) p.setZ(i, p.getZ(i) - noseIn);
    }
    g.computeVertexNormals();
    return this.add(g, x, y, z, o);
  }
  /** A ring of n small bolts/rivets around a circle in the XZ plane. */
  rivets(n: number, r: number, x: number, y: number, z: number, o: PartOpts = {}, size = 0.012) {
    for (let i = 0; i < n; i++) { const a = (i / n) * Math.PI * 2; this.box(size, size, size, x + Math.cos(a) * r, y, z + Math.sin(a) * r, o); }
    return this;
  }
  /** Diagonal hazard stripes on a strip along X. */
  stripes(w: number, x: number, y: number, z: number, n = 6, depth = 0.012, h = 0.03) {
    for (let i = 0; i < n; i++) this.box(w / n * 0.5, h, depth, x - w / 2 + (i + 0.5) * (w / n), y, z, { color: i % 2 ? C.black : C.hazard });
    return this;
  }
  get empty() { return !this.team.length && !this.fixed.length && !this.glow.length; }
  build(): { team: THREE.BufferGeometry | null; fixed: THREE.BufferGeometry | null; glow: THREE.BufferGeometry | null } {
    const merge = (list: THREE.BufferGeometry[]) => {
      if (!list.length) return null;
      const m = mergeGeometries(list, false);
      for (const g of list) g.dispose();
      m!.computeBoundingSphere();
      return m;
    };
    return { team: merge(this.team), fixed: merge(this.fixed), glow: merge(this.glow) };
  }
}

const T = (shade = 1): PartOpts => ({ team: true, shade });
const F = (color: number, shade = 1): PartOpts => ({ color, shade });
const G = (color: number, shade = 1): PartOpts => ({ glow: true, color, shade });

/** Collects a model: body kits, rig parts, emitters and muzzles. */
class Model {
  hull = new Kit();
  tur = new Kit();
  rig: RigPart[] = [];
  emitters: Emitter[] = [];
  muzzles: V3[] = [];
  muzzleFrame: 'hull' | 'turret' = 'turret';
  rotor: THREE.BufferGeometry | null = null;
  rotorAt: [number, number, number] | undefined;
  top = 0.45;
  /** Build a rig part from a kit filled by `fill`. */
  part(anim: AnimKind, pivot: V3, fill: (k: Kit) => void, o: Partial<Omit<RigPart, 'team' | 'fixed' | 'glow' | 'anim' | 'pivot'>> = {}) {
    const k = new Kit();
    fill(k);
    const b = k.build();
    this.rig.push({ ...b, anim, pivot, frame: o.frame ?? 'hull', ...o });
    return this;
  }
  emit(kind: EmitterKind, at: V3, o: { frame?: 'hull' | 'turret'; color?: number; size?: number } = {}) {
    this.emitters.push({ kind, at, frame: o.frame ?? 'hull', color: o.color, size: o.size });
    return this;
  }
  done(): ModelParts {
    const h = this.hull.build(), t = this.tur.build();
    return {
      team: h.team, fixed: h.fixed, glow: h.glow, turretTeam: t.team, turretFixed: t.fixed, turretGlow: t.glow,
      rotor: this.rotor, rotorAt: this.rotorAt, rig: this.rig, emitters: this.emitters,
      muzzles: this.muzzles, muzzleFrame: this.muzzleFrame, top: this.top,
    };
  }
}

// ------------------------------------------------------------- vehicles

/**
 * Tracked running gear: track run, animated road wheels and links, sprocket,
 * idler, return rollers and fenders. Returns the hull deck height.
 */
function trackedChassis(m: Model, w: number, len: number, hullH: number, wheels: number, o: { skirts?: boolean } = {}) {
  const k = m.hull;
  const r = 0.068, tw = 0.14;
  const xs = [-1, 1].map(s => s * (w / 2 + 0.04));
  const zs: number[] = [];
  for (let i = 0; i < wheels; i++) zs.push(-len / 2 + 0.11 + (i * (len - 0.22)) / (wheels - 1));
  for (const x of xs) {
    // Track belt: lower run, upper run and the curved ends.
    k.box(tw, 0.03, len - 0.06, x, 0.015, 0, F(C.track));
    k.box(tw, 0.03, len - 0.14, x, 0.165, -0.01, F(C.track));
    for (const s of [-1, 1]) k.add(new THREE.CylinderGeometry(0.085, 0.085, tw, 14, 1, false, s > 0 ? 0 : Math.PI, Math.PI), x, 0.09, s * (len / 2 - 0.07), { color: C.track, rz: Math.PI / 2 });
    // Sprocket (front) and idler (rear), return rollers.
    k.wheel(0.07, tw * 0.7, x, 0.12, len / 2 - 0.07, F(C.steel, 0.8));
    k.rivets(8, 0.06, x + Math.sign(x) * tw * 0.36, 0.12, len / 2 - 0.07, F(C.gun), 0.014);
    k.wheel(0.06, tw * 0.7, x, 0.11, -len / 2 + 0.07, F(C.steel, 0.75));
    for (let i = 0; i < Math.max(2, wheels - 3); i++) k.wheel(0.024, tw * 0.5, x, 0.15, -len / 2 + 0.2 + i * ((len - 0.4) / Math.max(1, wheels - 4)), F(C.steel, 0.7));
    // Fender with mud flaps.
    k.rbox(tw + 0.03, 0.014, len + 0.02, x, 0.198, 0, T(0.72), 0.005);
    k.box(tw + 0.04, 0.05, 0.012, x, 0.17, -len / 2 - 0.01, F(C.rubber));
    if (o.skirts) k.rbox(0.025, 0.11, len * 0.86, x + Math.sign(x) * (tw / 2 + 0.02), 0.13, 0, T(0.78), 0.006);
  }
  // Animated road wheels (both sides) and track links on both runs.
  const at: V3[] = [];
  for (const x of xs) for (const z of zs) at.push([x, r, z]);
  m.part('wheel', [0, 0, 0], kk => {
    kk.wheel(r, tw * 0.8, 0, 0, 0, F(C.rubber));
    kk.wheel(r * 0.82, tw * 0.84, 0, 0, 0, F(C.steel, 0.9));
    kk.wheel(r * 0.3, tw * 0.9, 0, 0, 0, F(C.gun));
    for (let i = 0; i < 6; i++) { const a = (i / 6) * Math.PI * 2; kk.box(tw * 0.92, 0.008, 0.008, 0, Math.cos(a) * r * 0.55, Math.sin(a) * r * 0.55, F(C.gun)); }
  }, { at, radius: r });
  const period = 0.05;
  const links = (kk: Kit, y: number, z0: number, z1: number) => {
    for (const x of xs) for (let z = z0; z <= z1; z += period) kk.box(tw * 1.04, 0.012, period * 0.45, x, y, z, F(C.steel, 0.55));
  };
  m.part('treadTop', [0, 0, 0], kk => links(kk, 0.182, -len / 2 + 0.1, len / 2 - 0.12), { period });
  m.part('treadBottom', [0, 0, 0], kk => links(kk, -0.002, -len / 2 + 0.06, len / 2 - 0.08), { period });
  // Hull: sloped sides, glacis and engine deck.
  // Lower hull between the tracks, then a sloped superstructure and glacis.
  const sup = 0.07;
  const deck = 0.13 + hullH + sup;
  k.rbox(w - 0.02, hullH, len * 0.9, 0, 0.13 + hullH / 2, -0.03, T(0.82), 0.012);
  k.prism(w * 0.98, w * 0.74, sup, len * 0.66, 0, 0.13 + hullH + sup / 2, -0.08, T(), 0.0);
  k.wedge(w * 0.98, hullH + sup * 0.9, len * 0.3, 0, 0.13 + (hullH + sup) * 0.47, len * 0.37, T(0.93), 0.62);
  k.box(w * 0.5, 0.01, 0.06, 0, 0.13 + hullH + sup * 0.55, len * 0.3, { color: C.gun, rx: -0.55 }); // driver's hatch
  for (const sd of [-1, 1]) k.box(0.025, 0.012, 0.012, sd * 0.05, 0.13 + hullH + sup * 0.7, len * 0.27, F(C.glass, 0.6)); // periscopes
  k.box(w * 0.55, 0.012, 0.18, 0, deck + 0.006, -len * 0.36, F(C.gun, 0.9)); // engine grille
  for (let i = 0; i < 6; i++) k.box(w * 0.52, 0.006, 0.01, 0, deck + 0.014, -len * 0.44 + i * 0.03, F(C.metal, 0.7));
  k.rbox(w * 0.3, 0.05, 0.12, -w * 0.22, deck + 0.025, -len * 0.18, F(C.olive), 0.01); // stowage
  k.rbox(0.06, 0.08, 0.12, w * 0.36, deck + 0.04, -len * 0.24, F(C.olive, 0.85), 0.01); // jerry can
  k.tube(0.012, 0.4, w * 0.35, deck + 0.01, -len * 0.02, F(C.wood)); // tow cable / tool
  for (const s of [-1, 1]) {
    k.cyl(0.022, 0.022, 0.03, s * w * 0.32, deck - 0.02, len * 0.43, G(L.lamp)); // headlights
    k.box(0.03, 0.02, 0.01, s * w * 0.42, deck - 0.04, -len * 0.45, G(L.red)); // tail lights
    k.box(0.03, 0.03, 0.05, s * w * 0.3, 0.17, len * 0.47, F(C.gun)); // tow hooks
  }
  k.cyl(0.02, 0.026, 0.08, w * 0.3, deck + 0.04, -len * 0.42, F(C.gun)); // exhaust stack
  m.emit('exhaust', [w * 0.3, deck + 0.1, -len * 0.42]);
  m.emit('dust', [0, 0.02, -len * 0.52], { size: w });
  return deck;
}

function wheeledChassis(m: Model, w: number, len: number, axles: number, r = 0.09) {
  const k = m.hull;
  const at: V3[] = [];
  for (let a = 0; a < axles; a++) {
    const z = -len / 2 + r + 0.03 + (a * (len - 2 * r - 0.06)) / Math.max(1, axles - 1);
    for (const s of [-1, 1]) {
      at.push([s * (w / 2 + 0.02), r, z]);
      k.box(0.05, 0.03, 0.03, s * (w / 2 - 0.03), r, z, F(C.gun)); // axle stub
      k.add(new THREE.CylinderGeometry(r + 0.03, r + 0.03, 0.1, 14, 1, true, 0, Math.PI), s * (w / 2 + 0.02), r + 0.005, z, { color: C.metal, shade: 0.8, rz: Math.PI / 2, ry: 0 }); // wheel arch
    }
  }
  m.part('wheel', [0, 0, 0], kk => {
    kk.wheel(r, 0.08, 0, 0, 0, F(C.rubber));
    for (let i = 0; i < 10; i++) { const a = (i / 10) * Math.PI * 2; kk.box(0.084, 0.018, 0.014, 0, Math.cos(a) * r * 0.96, Math.sin(a) * r * 0.96, { color: C.rubber, shade: 1.3, rx: a }); } // tread blocks
    kk.wheel(r * 0.55, 0.085, 0, 0, 0, F(C.steel));
    kk.wheel(r * 0.2, 0.09, 0, 0, 0, F(C.gun));
    for (let i = 0; i < 5; i++) { const a = (i / 5) * Math.PI * 2; kk.box(0.092, 0.012, 0.012, 0, Math.cos(a) * r * 0.36, Math.sin(a) * r * 0.36, F(C.gun)); }
  }, { at, radius: r });
  k.rbox(w - 0.04, 0.09, len, 0, r + 0.07, 0, F(C.metal, 0.7), 0.015);
  m.emit('dust', [0, 0.02, -len * 0.52], { size: w * 0.8 });
}

/**
 * A main-gun turret: cast body, mantlet, cupola with hatch, sights, smoke
 * dischargers and a recoiling barrel with muzzle brake. Adds the muzzle.
 */
function cannonTurret(m: Model, r: number, y: number, barrel: number, opts: { twin?: boolean; long?: boolean; elev?: number } = {}) {
  const k = m.tur;
  k.lathe([[r, -0.06], [r * 1.02, 0.0], [r * 0.9, 0.06], [r * 0.6, 0.075], [0.001, 0.08]], 0, y, -0.03, T(0.95), 18);
  k.rbox(r * 1.55, 0.1, r * 1.25, 0, y + 0.005, 0.0, T(0.92), 0.025);
  k.rbox(r * 1.2, 0.06, r * 0.5, 0, y + 0.0, -r * 0.95, T(0.85), 0.015); // bustle
  k.rbox(r * 0.75, 0.1, 0.09, 0, y, r * 0.78, T(0.75), 0.015); // mantlet
  k.cyl(r * 0.3, r * 0.32, 0.06, -r * 0.42, y + 0.08, -r * 0.25, T(0.82), 12); // cupola
  k.cyl(r * 0.27, r * 0.27, 0.015, -r * 0.42, y + 0.118, -r * 0.25, F(C.metal, 0.8), 12); // hatch
  for (let i = 0; i < 5; i++) { const a = (i / 5) * Math.PI * 2; k.box(0.02, 0.014, 0.012, -r * 0.42 + Math.cos(a) * r * 0.3, y + 0.1, -r * 0.25 + Math.sin(a) * r * 0.3, F(C.glass, 0.6)); } // vision blocks
  k.rbox(0.05, 0.04, 0.05, r * 0.45, y + 0.075, r * 0.25, F(C.metal), 0.008); // gunner sight
  k.box(0.04, 0.02, 0.006, r * 0.45, y + 0.08, r * 0.278, G(L.screen, 0.6));
  for (const s of [-1, 1]) for (let i = 0; i < 3; i++) k.tube(0.008, 0.035, s * (r * 0.74), y + 0.02 + i * 0.016, r * 0.48, { ...F(C.gun), ry: s * 0.5 }, 6); // smoke dischargers
  k.cyl(0.005, 0.005, 0.36, r * 0.65, y + 0.22, -r * 0.8, F(C.gun), 4); // antenna
  k.tube(0.009, 0.12, r * 0.25, y + 0.03, r * 0.85, F(C.gun), 6); // coaxial MG
  k.box(0.07, 0.03, 0.1, r * 0.32, y + 0.13, -r * 0.2, F(C.gun)); // roof MG mount
  k.tube(0.008, 0.14, r * 0.32, y + 0.15, -r * 0.1, F(C.gun), 6);
  const len = opts.long ? barrel * 1.4 : barrel;
  const elev = opts.elev ?? 0;
  const offsets = opts.twin ? [-0.05, 0.05] : [0];
  m.part('recoil', [0, y, 0], kk => {
    for (const ox of offsets) {
      const z0 = r * 0.82;
      kk.taper(0.034, 0.024, len, ox, y + Math.sin(elev) * len / 2, z0 + Math.cos(elev) * len / 2, { ...F(C.gun), rx: -elev }, 12);
      kk.tube(0.036, len * 0.16, ox, y + Math.sin(elev) * len * 0.5, z0 + Math.cos(elev) * len * 0.5, { ...F(C.gun, 1.2), rx: -elev }, 12); // fume extractor
      const tipY = y + Math.sin(elev) * len, tipZ = z0 + Math.cos(elev) * len;
      kk.rbox(0.06, 0.045, 0.07, ox, tipY, tipZ, F(C.gun, 0.9), 0.01); // muzzle brake
      for (const s of [-1, 1]) kk.box(0.008, 0.03, 0.04, ox + s * 0.031, tipY, tipZ, F(C.black));
      m.muzzles.push([ox, tipY, tipZ + 0.04]);
    }
  }, { frame: 'turret', amp: Math.min(0.12, len * 0.2) });
}

// ------------------------------------------------------------- infantry

/** A soldier: rigged legs and arms (walk and aim), kit per role. */
function soldier(m: Model, a: 'rifleman' | 'rocketeer' | 'engineer' | 'elite') {
  const s = a === 'elite' ? 1.1 : 1;
  const k = m.hull;
  const hip = 0.135 * s, sh = 0.255 * s;
  m.muzzleFrame = 'hull';
  // Torso, webbing, pack, head and helmet.
  k.rbox(0.115 * s, 0.13 * s, 0.07 * s, 0, 0.2 * s, 0, T(), 0.02);
  k.rbox(0.12 * s, 0.03 * s, 0.075 * s, 0, 0.145 * s, 0, F(C.boot, 1.3), 0.008); // belt
  k.box(0.012 * s, 0.12 * s, 0.075 * s, -0.035 * s, 0.21 * s, 0.001, F(C.boot, 1.2)); // straps
  k.box(0.012 * s, 0.12 * s, 0.075 * s, 0.035 * s, 0.21 * s, 0.001, F(C.boot, 1.2));
  for (const x of [-0.035, 0, 0.035]) k.rbox(0.028 * s, 0.03 * s, 0.018 * s, x * s, 0.16 * s, 0.042 * s, F(C.olive), 0.005); // pouches
  k.cyl(0.022 * s, 0.024 * s, 0.03 * s, 0, 0.28 * s, 0, F(C.skin), 8); // neck
  k.sphere(0.04 * s, 0, 0.31 * s, 0.005, F(C.skin), 1.05, 1);
  k.box(0.05 * s, 0.012 * s, 0.01, 0, 0.315 * s, 0.04 * s, F(C.black)); // eyes / goggles band
  if (a === 'engineer') {
    k.dome(0.05 * s, 0, 0.325 * s, 0, F(C.hazard), 0.75);
    k.cyl(0.058 * s, 0.058 * s, 0.006, 0, 0.325 * s, 0, F(C.hazard, 0.85), 14); // brim
    k.rbox(0.09 * s, 0.11 * s, 0.05 * s, 0, 0.21 * s, -0.06 * s, F(C.hazard, 0.75), 0.012); // tool pack
    k.box(0.07 * s, 0.012, 0.005, 0, 0.24 * s, -0.087 * s, F(C.white));
    k.cyl(0.012, 0.012, 0.08, 0.03, 0.29 * s, -0.07 * s, F(C.gun), 6); // antenna stub
  } else {
    k.dome(0.048 * s, 0, 0.322 * s, 0, T(0.68), 0.78);
    k.cyl(0.05 * s, 0.054 * s, 0.01, 0, 0.322 * s, 0, T(0.6), 14); // helmet rim
    k.rbox(0.09 * s, 0.1 * s, 0.05 * s, 0, 0.21 * s, -0.06 * s, F(C.cloth, 0.75), 0.012); // pack
    k.rbox(0.07 * s, 0.03 * s, 0.04 * s, 0, 0.27 * s, -0.06 * s, F(C.canvas), 0.01); // bedroll
  }
  if (a === 'elite') {
    for (const x of [-0.075, 0.075]) k.rbox(0.05, 0.04, 0.085, x * s, 0.27 * s, 0, T(0.6), 0.01); // shoulder plates
    k.box(0.05 * s, 0.014, 0.006, 0, 0.315 * s, 0.045 * s, G(L.red, 0.9)); // visor
    k.cyl(0.004, 0.004, 0.14, 0.03, 0.4 * s, -0.06, F(C.gun), 4);
  }
  // Legs: thigh, knee pad, shin, boot, swinging from the hip.
  for (const side of [-1, 1] as const) {
    m.part(side < 0 ? 'legL' : 'legR', [side * 0.032 * s, hip, 0], kk => {
      const x = side * 0.032 * s;
      kk.rbox(0.045 * s, 0.075 * s, 0.05 * s, x, hip - 0.04 * s, 0, F(C.cloth, 0.85), 0.012);
      kk.rbox(0.04 * s, 0.07 * s, 0.045 * s, x, hip - 0.1 * s, 0.002, F(C.cloth, 0.8), 0.01);
      kk.box(0.035 * s, 0.025 * s, 0.01, x, hip - 0.07 * s, 0.026 * s, F(C.boot, 1.3)); // knee pad
      kk.rbox(0.046 * s, 0.032 * s, 0.075 * s, x, 0.017 * s, 0.012, F(C.boot), 0.008);
    }, { amp: 0.55 });
  }
  // Arms: shoulder, upper arm, forearm forward; the right arm carries the weapon.
  for (const side of [-1, 1] as const) {
    m.part(side < 0 ? 'armL' : 'armR', [side * 0.07 * s, sh, 0], kk => {
      const x = side * 0.07 * s;
      kk.rbox(0.034 * s, 0.08 * s, 0.038 * s, x, sh - 0.04 * s, 0.005, T(0.86), 0.01);
      kk.rbox(0.03 * s, 0.03 * s, 0.075 * s, x * 0.8, sh - 0.085 * s, 0.04 * s, T(0.82), 0.008); // forearm forward
      kk.sphere(0.016 * s, x * 0.7, sh - 0.085 * s, 0.08 * s, F(C.skin)); // hand
      if (side > 0) {
        if (a === 'rocketeer') {
          // Launcher tube over the shoulder.
          kk.tube(0.03, 0.34, 0.055, sh + 0.03, 0.02, F(C.olive), 12);
          kk.taper(0.03, 0.04, 0.05, 0.055, sh + 0.03, -0.17, F(C.gun), 12);
          kk.cone(0.028, 0.06, 0.055, sh + 0.03, 0.21, { ...F(C.red), rx: Math.PI / 2 }, 10);
          kk.box(0.02, 0.04, 0.03, 0.055, sh - 0.01, 0.06, F(C.gun)); // grip
          kk.box(0.018, 0.02, 0.02, 0.03, sh + 0.06, 0.04, F(C.glass)); // sight
        } else if (a === 'engineer') {
          kk.rbox(0.07, 0.05, 0.035, 0.08, sh - 0.12, 0.05, F(C.hazard, 0.8), 0.008); // toolbox
          kk.box(0.04, 0.008, 0.008, 0.08, sh - 0.09, 0.05, F(C.gun));
        } else {
          // Rifle: stock, receiver, magazine, barrel, sight.
          const y = sh - 0.075 * s, z = 0.08 * s;
          kk.box(0.018, 0.03, 0.06, 0.028, y, z - 0.05, F(C.wood));
          kk.box(0.02, 0.028, 0.08, 0.028, y + 0.005, z + 0.015, F(C.gun));
          kk.box(0.014, 0.04, 0.018, 0.028, y - 0.025, z + 0.02, F(C.gun, 0.8));
          kk.tube(0.006, a === 'elite' ? 0.13 : 0.1, 0.028, y + 0.01, z + 0.1, F(C.gun), 6);
          kk.box(0.01, 0.012, 0.03, 0.028, y + 0.026, z + 0.01, F(C.gun));
          m.muzzles.push([0.028, y + 0.01, z + (a === 'elite' ? 0.17 : 0.15)]);
        }
      }
    }, { amp: 0.35 });
  }
  if (a === 'rocketeer') m.muzzles.push([0.055, sh + 0.03, 0.24]);
  m.top = 0.38 * s;
}

function hound(m: Model) {
  const k = m.hull;
  m.muzzleFrame = 'hull';
  k.sphere(0.06, 0, 0.12, 0, F(C.rust, 0.8), 0.8, 1.9); // body
  k.sphere(0.045, 0, 0.165, 0.12, F(C.rust, 0.85), 0.9, 1.2); // head
  k.cone(0.025, 0.06, 0, 0.155, 0.18, { ...F(C.rust, 0.7), rx: Math.PI / 2 }, 8); // snout
  k.sphere(0.009, 0, 0.16, 0.21, F(C.black));
  for (const s of [-1, 1]) k.cone(0.014, 0.04, s * 0.025, 0.21, 0.11, F(C.rust, 0.6), 6); // ears
  k.torus(0.04, 0.008, 0, 0.15, 0.08, { ...T(), rx: Math.PI / 2 - 0.3 }); // collar
  k.rbox(0.085, 0.03, 0.15, 0, 0.165, -0.01, T(0.9), 0.012); // team harness vest: owner reads from above
  for (const x of [-0.042, 0.042]) k.box(0.008, 0.05, 0.12, x, 0.14, -0.01, T(0.8)); // vest side panels
  k.cyl(0.006, 0.012, 0.08, 0, 0.15, -0.13, { ...F(C.rust, 0.7), rx: -0.9 }, 6); // tail
  for (const [x, z, side] of [[-0.03, 0.07, 'legL'], [0.03, 0.07, 'legR'], [-0.03, -0.07, 'legR'], [0.03, -0.07, 'legL']] as const) {
    m.part(side, [x, 0.1, z], kk => { kk.cyl(0.011, 0.009, 0.1, x, 0.05, z, F(C.rust, 0.6), 6); kk.sphere(0.012, x, 0.006, z + 0.005, F(C.rust, 0.5)); }, { amp: 0.7 });
  }
  m.muzzles.push([0, 0.16, 0.21]);
  m.top = 0.25;
}

function unitModel(a: UnitArchetype): ModelParts {
  const m = new Model();
  const k = m.hull, tur = m.tur;
  switch (a) {
    case 'rifleman': case 'rocketeer': case 'engineer': case 'elite':
      soldier(m, a);
      break;
    case 'hound':
      hound(m);
      break;
    case 'tank': case 'heavyTank': case 'artillery': {
      const heavy = a === 'heavyTank';
      const w = heavy ? 0.6 : 0.5, len = heavy ? 0.98 : 0.84;
      const deck = trackedChassis(m, w, len, heavy ? 0.15 : 0.12, heavy ? 6 : 5, { skirts: heavy || a === 'tank' });
      const ty = deck + 0.07;
      if (a === 'artillery') {
        tur.rbox(0.34, 0.17, 0.4, 0, ty + 0.03, -0.1, T(0.95), 0.02);
        tur.rbox(0.36, 0.03, 0.42, 0, ty + 0.125, -0.1, F(C.metal, 0.8), 0.01);
        tur.box(0.2, 0.08, 0.02, 0, ty + 0.03, -0.31, F(C.metal, 0.6)); // rear door
        for (const s of [-1, 1]) tur.rbox(0.02, 0.1, 0.16, s * 0.17, ty + 0.05, 0.02, T(0.85), 0.005); // trunnion cheeks
        tur.cyl(0.004, 0.004, 0.3, 0.14, ty + 0.28, -0.24, F(C.gun), 4);
        m.part('recoil', [0, ty + 0.06, 0.1], kk => {
          const elev = 0.42, blen = 0.72;
          kk.taper(0.04, 0.028, blen, 0, ty + 0.06 + Math.sin(elev) * blen / 2, 0.1 + Math.cos(elev) * blen / 2, { ...F(C.gun), rx: -elev }, 12);
          kk.tube(0.045, 0.16, 0, ty + 0.06 + Math.sin(elev) * 0.1, 0.1 + Math.cos(elev) * 0.1, { ...F(C.gun, 1.2), rx: -elev }, 12); // recoil cylinder
          kk.rbox(0.07, 0.05, 0.08, 0, ty + 0.06 + Math.sin(elev) * blen, 0.1 + Math.cos(elev) * blen, F(C.gun, 0.9), 0.01);
          m.muzzles.push([0, ty + 0.06 + Math.sin(elev) * (blen + 0.04), 0.1 + Math.cos(elev) * (blen + 0.04)]);
        }, { frame: 'turret', amp: 0.14 });
        for (const s of [-1, 1]) k.rbox(0.04, 0.03, 0.14, s * 0.2, 0.15, -len / 2 - 0.04, F(C.gun), 0.006); // spades
      } else cannonTurret(m, heavy ? 0.27 : 0.22, ty, heavy ? 0.52 : 0.48, { twin: heavy });
      if (heavy) for (const s of [-1, 1]) {
        tur.rbox(0.07, 0.07, 0.24, s * 0.28, ty + 0.02, -0.06, T(0.85), 0.012); // missile pods
        for (let i = 0; i < 4; i++) tur.cyl(0.012, 0.012, 0.01, s * 0.28 + (i % 2 - 0.5) * 0.03, ty + 0.02 + (Math.floor(i / 2) - 0.5) * 0.03, 0.065, { ...F(C.black), rx: Math.PI / 2 }, 6);
      }
      m.top = ty + 0.22;
      break;
    }
    case 'hover': {
      k.prism(0.54, 0.42, 0.12, 0.82, 0, 0.18, 0, T(), 0.2);
      k.rbox(0.6, 0.06, 0.78, 0, 0.1, -0.03, T(0.7), 0.025); // skirt
      k.rbox(0.62, 0.025, 0.8, 0, 0.065, -0.03, F(C.rubber), 0.01);
      k.rbox(0.24, 0.07, 0.22, 0, 0.26, 0.12, F(C.glass, 0.9), 0.03); // canopy
      for (const s of [-1, 1]) {
        k.rbox(0.1, 0.1, 0.22, s * 0.25, 0.22, -0.3, T(0.85), 0.03); // thruster pods
        k.cyl(0.04, 0.045, 0.02, s * 0.25, 0.22, -0.415, { ...G(L.cyan), rx: Math.PI / 2 }, 12);
        m.emit('afterburner', [s * 0.25, 0.22, -0.43], { color: L.cyan, size: 0.6 });
        for (const z of [-0.2, 0.18]) k.cyl(0.08, 0.1, 0.02, s * 0.2, 0.05, z, G(L.cyan, 0.7), 14); // lift glow
      }
      k.box(0.3, 0.02, 0.04, 0, 0.245, -0.4, G(L.red));
      m.part('spinY', [0, 0.05, -0.03], kk => { for (let i = 0; i < 4; i++) kk.box(0.4, 0.008, 0.03, 0, 0.05, -0.03, { color: C.gun, ry: (i * Math.PI) / 4 }); }, { speed: 0.9 }); // lift fan
      cannonTurret(m, 0.16, 0.33, 0.4);
      m.emit('dust', [0, 0.02, 0], { size: 0.9 });
      m.top = 0.48;
      break;
    }
    case 'scout': {
      wheeledChassis(m, 0.36, 0.62, 2, 0.085);
      k.rbox(0.34, 0.1, 0.52, 0, 0.23, -0.01, T(), 0.02);
      k.wedge(0.34, 0.08, 0.2, 0, 0.27, 0.18, T(0.9));
      k.box(0.3, 0.1, 0.01, 0, 0.32, 0.08, { ...F(C.glass), rx: -0.4 }); // windscreen
      k.rbox(0.36, 0.03, 0.05, 0, 0.2, 0.33, F(C.gun), 0.008); // bumper
      for (const s of [-1, 1]) {
        k.tube(0.012, 0.2, s * 0.15, 0.36, -0.08, { ...F(C.gun), rx: Math.PI / 2 }); // roll bar
        k.cyl(0.02, 0.02, 0.02, s * 0.12, 0.25, 0.325, { ...G(L.lamp), rx: Math.PI / 2 });
        k.box(0.025, 0.02, 0.01, s * 0.14, 0.24, -0.325, G(L.red));
        k.rbox(0.06, 0.06, 0.1, s * 0.12, 0.31, -0.2, F(C.olive), 0.01); // jerry cans
      }
      k.box(0.32, 0.02, 0.02, 0, 0.46, -0.08, F(C.gun));
      k.wheel(0.07, 0.06, 0, 0.32, -0.28, { color: C.rubber, rz: 0, rx: Math.PI / 2 }); // spare
      k.cyl(0.004, 0.004, 0.4, -0.14, 0.45, -0.25, F(C.gun), 4);
      tur.cyl(0.045, 0.05, 0.06, 0, 0.48, -0.1, F(C.gun), 10);
      tur.rbox(0.05, 0.04, 0.12, 0, 0.51, -0.06, F(C.gun), 0.008);
      tur.box(0.06, 0.05, 0.005, 0, 0.52, -0.01, F(C.steel)); // gun shield
      m.part('recoil', [0, 0.51, 0], kk => kk.tube(0.01, 0.22, 0, 0.51, 0.06, F(C.gun), 6), { frame: 'turret', amp: 0.03 });
      m.muzzles.push([0, 0.51, 0.18]);
      m.top = 0.55;
      break;
    }
    case 'apc': {
      wheeledChassis(m, 0.46, 0.84, 3, 0.09);
      k.prism(0.46, 0.4, 0.2, 0.78, 0, 0.3, -0.01, T());
      k.wedge(0.46, 0.14, 0.3, 0, 0.3, 0.34, T(0.9), 0.55);
      k.box(0.22, 0.05, 0.01, 0, 0.36, 0.415, { ...F(C.glass, 0.8), rx: -0.6 });
      k.box(0.28, 0.16, 0.012, 0, 0.29, -0.4, F(C.metal)); // rear ramp
      k.box(0.03, 0.02, 0.012, 0.1, 0.3, -0.408, F(C.gun)); // handle
      for (const s of [-1, 1]) {
        k.box(0.012, 0.04, 0.3, s * 0.215, 0.33, 0, F(C.metal, 0.9));
        for (let i = 0; i < 3; i++) k.box(0.006, 0.025, 0.025, s * 0.205, 0.35, -0.15 + i * 0.12, F(C.glass, 0.6)); // firing ports
        k.cyl(0.018, 0.018, 0.02, s * 0.15, 0.3, 0.42, { ...G(L.lamp), rx: Math.PI / 2 });
        k.box(0.02, 0.02, 0.01, s * 0.2, 0.32, -0.405, G(L.red));
      }
      k.cyl(0.004, 0.004, 0.3, -0.18, 0.55, -0.3, F(C.gun), 4);
      m.emit('exhaust', [0.2, 0.42, -0.3]);
      tur.cyl(0.08, 0.09, 0.07, 0, 0.44, 0.05, T(0.85), 12);
      tur.rbox(0.1, 0.05, 0.08, 0, 0.47, 0.08, T(0.8), 0.01);
      m.part('recoil', [0, 0.46, 0.1], kk => { kk.tube(0.014, 0.28, 0, 0.46, 0.25, F(C.gun), 8); kk.tube(0.02, 0.04, 0, 0.46, 0.39, F(C.gun, 1.2), 8); }, { frame: 'turret', amp: 0.03 });
      m.muzzles.push([0, 0.46, 0.42]);
      m.top = 0.54;
      break;
    }
    case 'launcher': {
      wheeledChassis(m, 0.44, 0.86, 3, 0.09);
      k.rbox(0.42, 0.18, 0.24, 0, 0.29, 0.28, T(), 0.025);
      k.box(0.38, 0.07, 0.01, 0, 0.33, 0.405, { ...F(C.glass, 0.8), rx: -0.3 });
      k.rbox(0.42, 0.06, 0.56, 0, 0.23, -0.12, F(C.metal), 0.01);
      for (const s of [-1, 1]) {
        k.cyl(0.018, 0.018, 0.02, s * 0.14, 0.27, 0.41, { ...G(L.lamp), rx: Math.PI / 2 });
        k.rbox(0.04, 0.12, 0.04, s * 0.2, 0.32, -0.36, F(C.hazard, 0.9), 0.006); // stabiliser jacks
      }
      k.cyl(0.05, 0.06, 0.06, 0, 0.29, -0.12, F(C.gun), 12); // turntable
      tur.rbox(0.36, 0.2, 0.44, 0, 0.42, -0.12, { ...T(0.9), rx: -0.25 }, 0.02);
      for (let i = 0; i < 8; i++) {
        const x = -0.12 + (i % 4) * 0.08, y = 0.43 + Math.floor(i / 4) * 0.085 + 0.04;
        tur.cyl(0.03, 0.03, 0.012, x, y, 0.1, { ...F(C.black), rx: Math.PI / 2 - 0.25 }, 10);
        tur.cone(0.022, 0.04, x, y, 0.12, { ...F(C.red), rx: Math.PI / 2 - 0.25 }, 8);
        m.muzzles.push([x, y + 0.03, 0.16]);
      }
      tur.box(0.2, 0.012, 0.3, 0, 0.53, -0.14, { ...F(C.hazard), rx: -0.25 });
      m.emit('exhaust', [-0.18, 0.4, 0.2]);
      m.top = 0.62;
      break;
    }
    case 'harvester': {
      trackedChassis(m, 0.56, 0.96, 0.11, 6);
      k.rbox(0.3, 0.2, 0.22, -0.12, 0.38, 0.34, T(), 0.025); // cab
      k.box(0.28, 0.08, 0.01, -0.12, 0.43, 0.452, { ...F(C.glass), rx: -0.2 });
      for (const s of [-1, 1]) k.box(0.01, 0.08, 0.14, -0.12 + s * 0.151, 0.43, 0.35, F(C.glass, 0.85));
      k.rbox(0.56, 0.32, 0.56, 0, 0.43, -0.13, T(0.85), 0.03); // hopper
      k.rbox(0.5, 0.04, 0.5, 0, 0.6, -0.13, F(C.metal, 0.75), 0.01);
      for (let i = 0; i < 4; i++) k.box(0.58, 0.025, 0.03, 0, 0.32 + i * 0.075, 0.155, F(C.metal));
      k.stripes(0.5, 0, 0.255, 0.42, 8);
      k.cyl(0.025, 0.03, 0.18, 0.2, 0.54, 0.3, F(C.gun), 8); // exhaust
      m.emit('exhaust', [0.2, 0.66, 0.3]);
      k.cyl(0.03, 0.03, 0.05, 0.1, 0.5, 0.36, G(L.amber));
      m.emit('beacon', [0.1, 0.55, 0.36], { color: L.amber });
      for (const s of [-1, 1]) k.cyl(0.02, 0.02, 0.02, -0.12 + s * 0.1, 0.33, 0.455, { ...G(L.lamp), rx: Math.PI / 2 });
      // Intake drum with teeth: spins while gathering.
      m.part('drum', [0, 0.14, 0.55], kk => {
        kk.tube(0.085, 0.6, 0, 0.14, 0.55, { ...F(C.steel, 1.05), ry: Math.PI / 2 }, 14);
        for (let i = 0; i < 8; i++) { const ang = (i / 8) * Math.PI * 2; kk.box(0.58, 0.022, 0.03, 0, 0.14 + Math.cos(ang) * 0.09, 0.55 + Math.sin(ang) * 0.09, { color: C.hazard, shade: 0.8, rx: ang }); }
      }, { speed: 0.35 });
      for (const s of [-1, 1]) k.rbox(0.03, 0.12, 0.16, s * 0.31, 0.16, 0.52, F(C.metal), 0.006); // drum arms
      m.top = 0.66;
      break;
    }
    case 'mcv': {
      wheeledChassis(m, 0.56, 1.12, 4, 0.1);
      k.rbox(0.5, 0.26, 0.26, 0, 0.36, 0.42, T(), 0.03); // cab
      k.box(0.46, 0.1, 0.01, 0, 0.42, 0.553, { ...F(C.glass), rx: -0.2 });
      for (const s of [-1, 1]) { k.cyl(0.022, 0.022, 0.02, s * 0.18, 0.3, 0.555, { ...G(L.lamp), rx: Math.PI / 2 }); k.box(0.03, 0.02, 0.01, s * 0.24, 0.36, -0.57, G(L.red)); }
      k.rbox(0.56, 0.3, 0.76, 0, 0.42, -0.12, T(0.88), 0.03); // folded base module
      k.rbox(0.6, 0.04, 0.8, 0, 0.58, -0.12, F(C.roof), 0.012);
      k.rbox(0.44, 0.014, 0.6, 0, 0.606, -0.12, T(0.95), 0.006); // team roof panel: owner reads from above
      for (let i = 0; i < 3; i++) k.box(0.005, 0.24, 0.7, 0.281, 0.42, -0.12 + (i - 1) * 0.001, F(C.metal, 0.6)); // panel seams
      k.stripes(0.56, 0, 0.29, 0.287, 8);
      k.rbox(0.14, 0.08, 0.14, -0.15, 0.64, -0.3, F(C.metal), 0.015); // roof plant
      k.cyl(0.03, 0.03, 0.05, -0.2, 0.62, 0.3, G(L.amber));
      m.emit('beacon', [-0.2, 0.66, 0.3], { color: L.amber });
      m.emit('exhaust', [0.22, 0.56, 0.3]);
      k.cyl(0.022, 0.026, 0.12, 0.22, 0.5, 0.3, F(C.gun), 8);
      // Folded crane: slewing slowly while it waits to deploy.
      k.box(0.06, 0.3, 0.06, 0.2, 0.74, -0.35, F(C.hazard));
      m.part('sway', [0.2, 0.9, -0.35], kk => {
        kk.box(0.05, 0.05, 0.55, 0.2, 0.9, -0.1, F(C.hazard, 0.9));
        kk.cyl(0.003, 0.003, 0.14, 0.2, 0.82, 0.15, F(C.gun), 4);
        kk.box(0.04, 0.03, 0.04, 0.2, 0.75, 0.15, F(C.gun));
      }, { amp: 0.35, speed: 0.02 });
      m.top = 0.95;
      break;
    }
    case 'jet': {
      m.muzzleFrame = 'hull';
      k.lathe([[0.001, -0.5], [0.06, -0.46], [0.085, -0.3], [0.09, 0.05], [0.075, 0.3], [0.04, 0.5], [0.001, 0.62]], 0, 0, 0, { ...T(), rx: Math.PI / 2 }, 16);
      k.sphere(0.055, 0, 0.065, 0.24, F(C.glass), 0.7, 2); // canopy
      k.add(new THREE.CylinderGeometry(0.5, 0.05, 0.02, 3).rotateY(Math.PI / 6).scale(1, 1, 0.6), 0, -0.01, -0.08, T(0.86)); // delta wings
      k.add(new THREE.CylinderGeometry(0.22, 0.03, 0.015, 3).rotateY(Math.PI / 6).scale(1, 1, 0.6), 0, 0.0, -0.4, T(0.86)); // tailplane
      for (const s of [-1, 1]) {
        k.add(new THREE.CylinderGeometry(0.12, 0.02, 0.012, 3).rotateY(Math.PI / 6).scale(1, 1, 0.7), s * 0.06, 0.09, -0.4, { team: true, shade: 0.8, rz: s * 1.2 }); // twin fins
        k.rbox(0.05, 0.05, 0.22, s * 0.075, -0.03, 0.06, T(0.75), 0.015); // intakes
        k.tube(0.018, 0.22, s * 0.3, -0.05, -0.02, F(C.white)); // missiles
        k.cone(0.018, 0.04, s * 0.3, -0.05, 0.11, { ...F(C.red), rx: Math.PI / 2 }, 8);
        k.box(0.02, 0.01, 0.02, s * 0.44, -0.01, -0.2, G(s > 0 ? L.green : L.red)); // wingtip nav lights
        m.muzzles.push([s * 0.3, -0.05, 0.14]);
      }
      k.taper(0.06, 0.05, 0.08, 0, 0, -0.52, F(C.gun), 12);
      k.cyl(0.045, 0.045, 0.01, 0, 0, -0.565, { ...G(L.amber), rx: Math.PI / 2 }, 12);
      m.emit('afterburner', [0, 0, -0.6], { color: L.amber, size: 0.8 });
      m.top = 0.2;
      break;
    }
    case 'heli': case 'transport': {
      m.muzzleFrame = 'hull';
      const big = a === 'transport';
      const s = big ? 1.3 : 1;
      k.sphere(0.17 * s, 0, 0, 0.06 * s, T(), 0.85, 1.3);
      k.rbox(0.15 * s, 0.17 * s, 0.32 * s, 0, -0.01, -0.13 * s, T(0.92), 0.04 * s);
      k.sphere(0.11 * s, 0, 0.03, 0.22 * s, F(C.glass), 0.75, 1.1);
      k.box(0.01, 0.1 * s, 0.002, 0, 0.04, 0.33 * s, F(C.gun)); // canopy frame
      k.taper(0.05 * s, 0.025 * s, 0.6 * s, 0, 0.04, -0.48 * s, T(0.85), 10);
      k.add(new THREE.CylinderGeometry(0.1 * s, 0.03, 0.014, 3).rotateY(Math.PI / 6).scale(1, 1, 0.6), 0, 0.05, -0.68 * s, T(0.8)); // stabiliser
      k.rbox(0.015, 0.16 * s, 0.1 * s, 0, 0.11, -0.76 * s, T(0.8), 0.006); // fin
      for (const x of [-0.12, 0.12]) {
        k.tube(0.01, 0.4 * s, x * s, -0.18 * s, 0, F(C.gun)); // skids
        for (const z of [-0.1, 0.1]) k.cyl(0.006, 0.006, 0.1 * s, x * s * 0.8, -0.13 * s, z * s, { ...F(C.gun), rz: x > 0 ? -0.4 : 0.4 }, 4);
      }
      k.rbox(0.1 * s, 0.06 * s, 0.14 * s, 0, 0.14 * s, -0.04 * s, T(0.8), 0.02); // engine housing
      for (const sd of [-1, 1]) k.cyl(0.02 * s, 0.024 * s, 0.03, sd * 0.05 * s, 0.14 * s, -0.12 * s, { ...F(C.gun), rx: Math.PI / 2 }, 8);
      m.emit('exhaust', [0, 0.14 * s, -0.16 * s], { size: 0.5 });
      k.box(0.02, 0.01, 0.02, 0, -0.1 * s, 0.05, G(L.red)); // belly beacon
      m.emit('beacon', [0, -0.11 * s, 0.05], { color: L.red });
      if (!big) for (const x of [-0.18, 0.18]) {
        k.rbox(0.1, 0.02, 0.06, x * 0.7, -0.03, 0.02, T(0.8), 0.006); // stub wings
        k.tube(0.03, 0.16, x, -0.06, 0.03, F(C.gun), 10); // rocket pods
        k.cyl(0.026, 0.026, 0.005, x, -0.06, 0.112, { ...F(C.black), rx: Math.PI / 2 }, 10);
        m.muzzles.push([x, -0.06, 0.12]);
      }
      if (big) {
        k.cyl(0.04, 0.04, 0.12, 0, 0.12, -0.5, F(C.gun), 8);
        k.box(0.2 * s, 0.12 * s, 0.01, 0, -0.02, -0.33 * s, F(C.metal, 0.7)); // rear ramp
        m.emit('exhaust', [0, 0.18, -0.5], { size: 0.5 });
      }
      // Main rotor (spun by the renderer) and the tail rotor.
      const rk = new Kit();
      rk.cyl(0.035, 0.03, 0.06, 0, 0, 0, F(C.gun), 10);
      rk.cyl(0.012, 0.012, 0.08, 0, -0.05, 0, F(C.gun), 6);
      for (let i = 0; i < (big ? 4 : 3); i++) { const ang = (i / (big ? 4 : 3)) * Math.PI * 2; rk.box(0.5 * s, 0.01, 0.05, Math.cos(ang) * 0.25 * s, 0.02, -Math.sin(ang) * 0.25 * s, { color: C.gun, shade: 0.8, ry: ang }); }
      m.rotor = rk.build().fixed;
      m.rotorAt = [0, 0.19 * s, 0];
      m.part('spinX', [0.02, 0.11, -0.76 * s], kk => {
        for (let i = 0; i < 2; i++) kk.box(0.008, 0.18 * s, 0.03, 0.02, 0.11, -0.76 * s, { color: C.gun, rx: (i * Math.PI) / 2 });
      }, { speed: 1.4 });
      m.top = 0.25 * s;
      break;
    }
    case 'patrolBoat': case 'warship': case 'sub': {
      if (a === 'sub') {
        m.muzzleFrame = 'hull';
        k.lathe([[0.001, -0.48], [0.06, -0.42], [0.11, -0.25], [0.115, 0.15], [0.09, 0.38], [0.001, 0.5]], 0, 0.02, 0, { ...T(0.7), rx: Math.PI / 2 }, 16);
        k.rbox(0.08, 0.16, 0.22, 0, 0.16, 0.08, T(0.8), 0.03); // sail
        k.rbox(0.28, 0.012, 0.06, 0, 0.18, 0.1, T(0.8), 0.004); // sail planes
        k.cyl(0.006, 0.006, 0.12, 0.015, 0.3, 0.12, F(C.gun), 4); // periscope
        k.cyl(0.006, 0.006, 0.08, -0.015, 0.28, 0.06, F(C.gun), 4);
        k.box(0.01, 0.12, 0.08, 0, 0.02, -0.46, T(0.7)); // rudder
        m.part('spinZ', [0, 0.02, -0.5], kk => { for (let i = 0; i < 5; i++) kk.box(0.1, 0.02, 0.01, 0, 0.02, -0.5, { color: C.brass, rz: (i * Math.PI) / 5 }); }, { speed: 0.5 });
        m.muzzles.push([0, 0.02, 0.5]);
        m.emit('wake', [0, 0.02, -0.4], { size: 0.5 });
        m.top = 0.25;
        break;
      }
      const big = a === 'warship';
      const len = big ? 1.5 : 0.9, wd = big ? 0.36 : 0.26;
      const g = new THREE.CylinderGeometry(wd / 2, wd / 2.6, 0.16, 9);
      g.scale(1, 1, len / wd);
      k.add(g, 0, 0.02, 0, T(0.75));
      k.cone(wd / 2, len * 0.3, 0, 0.02, len / 2 + len * 0.09, { ...T(0.75), rx: Math.PI / 2 }, 9);
      k.box(wd * 0.92, 0.012, len * 0.92, 0, 0.1, 0, F(C.concreteDark)); // deck
      k.box(wd * 1.01, 0.02, len * 0.9, 0, 0.035, 0, F(C.black)); // boot top
      for (const sd of [-1, 1]) k.box(0.004, 0.03, len * 0.8, sd * wd * 0.46, 0.125, 0, F(C.steel)); // rails
      k.rbox(wd * 0.6, big ? 0.2 : 0.14, len * 0.28, 0, 0.2, -len * 0.08, T(), 0.02); // superstructure
      k.rbox(wd * 0.45, 0.08, len * 0.14, 0, big ? 0.34 : 0.3, -len * 0.06, T(0.92), 0.015); // bridge
      k.box(wd * 0.47, 0.03, 0.01, 0, big ? 0.35 : 0.31, len * 0.01, F(C.glass));
      k.cyl(0.012, 0.012, big ? 0.45 : 0.3, 0, big ? 0.5 : 0.4, -len * 0.12, F(C.gun), 4); // mast
      k.box(0.12, 0.008, 0.008, 0, big ? 0.62 : 0.48, -len * 0.12, F(C.gun));
      k.box(0.016, 0.016, 0.016, 0, big ? 0.73 : 0.56, -len * 0.12, G(L.lamp)); // mast head light
      for (const sd of [-1, 1]) k.box(0.012, 0.012, 0.012, sd * wd * 0.33, 0.27, -len * 0.02, G(sd > 0 ? L.green : L.red));
      m.part('spinY', [0, big ? 0.66 : 0.51, -len * 0.12], kk => kk.box(0.16, 0.025, 0.012, 0, big ? 0.66 : 0.51, -len * 0.12, F(C.white)), { speed: 0.12 }); // radar bar
      if (big) {
        k.cyl(0.05, 0.06, 0.2, 0, 0.38, -len * 0.25, F(C.metal), 12); // funnel
        k.cyl(0.052, 0.052, 0.03, 0, 0.47, -len * 0.25, F(C.black), 12);
        m.emit('exhaust', [0, 0.52, -len * 0.25], { size: 0.8 });
        k.rbox(wd * 0.5, 0.1, len * 0.12, 0, 0.16, -len * 0.38, T(0.9), 0.015);
        for (const sd of [-1, 1]) k.rbox(0.05, 0.05, 0.14, sd * 0.1, 0.13, len * 0.12, F(C.gun), 0.008); // VLS / launchers
      } else m.emit('exhaust', [0, 0.3, -len * 0.25], { size: 0.5 });
      for (const sd of [-1, 1]) k.rbox(0.03, 0.02, 0.08, sd * wd * 0.4, 0.13, -len * 0.3, F(C.white), 0.006); // life rafts
      cannonTurret(m, big ? 0.13 : 0.1, 0.17, big ? 0.32 : 0.22, { twin: big });
      m.emit('wake', [0, WAKE_Y, len * 0.45], { size: wd * 2 });
      m.top = big ? 0.6 : 0.4;
      break;
    }
  }
  return m.done();
}
const WAKE_Y = 0.0;

// ----------------------------------------------------------- structures

function structureModel(a: StructureArchetype): ModelParts {
  const m = new Model();
  const k = m.hull, tur = m.tur;
  m.top = 0.7;
  // Foundation: a concrete plinth reaching below ground, so slopes never show a gap.
  if (a !== 'wall') {
    k.box(0.98, 0.36, 0.98, 0, -0.14, 0, F(C.concreteDark));
    k.box(0.99, 0.02, 0.99, 0, 0.035, 0, F(C.concrete, 0.9)); // kerb
  }
  const windows = (w: number, y: number, z: number, n: number, lit = true) => {
    for (let i = 0; i < n; i++) k.box(w / n * 0.55, 0.045, 0.008, -w / 2 + (i + 0.5) * (w / n), y, z, lit && (i * 7) % 3 !== 0 ? G(L.window, 0.8) : F(C.glass, 0.7));
  };
  const vent = (x: number, y: number, z: number, r = 0.06) => {
    k.cyl(r, r, 0.03, x, y, z, F(C.metal), 14);
    m.part('spinY', [x, y + 0.02, z], kk => { for (let i = 0; i < 3; i++) kk.box(r * 1.7, 0.006, 0.02, x, y + 0.02, z, { color: C.gun, ry: (i * Math.PI) / 3 }); }, { speed: 0.5 });
  };
  switch (a) {
    case 'yard': {
      k.rbox(0.82, 0.32, 0.6, 0, 0.2, -0.08, T(), 0.03);
      k.rbox(0.86, 0.04, 0.64, 0, 0.38, -0.08, F(C.roof), 0.01);
      windows(0.7, 0.29, 0.222, 6);
      k.box(0.36, 0.2, 0.012, -0.18, 0.14, 0.222, F(C.metal, 0.6)); // bay door
      for (let i = 0; i < 4; i++) k.box(0.36, 0.008, 0.016, -0.18, 0.06 + i * 0.05, 0.228, F(C.metal, 0.9));
      k.stripes(0.36, -0.18, 0.255, 0.226, 8);
      k.rbox(0.16, 0.08, 0.16, -0.25, 0.44, -0.18, F(C.metal), 0.015); // roof plant
      vent(-0.25, 0.48, -0.18);
      k.cyl(0.02, 0.02, 0.04, 0.38, 0.42, -0.36, G(L.red));
      m.emit('beacon', [0.38, 0.45, -0.36], { color: L.red });
      // Tower crane: mast with lattice, slewing jib with a hook.
      k.box(0.06, 0.6, 0.06, 0.3, 0.5, 0.24, F(C.hazard));
      for (let i = 0; i < 6; i++) k.box(0.062, 0.006, 0.062, 0.3, 0.24 + i * 0.1, 0.24, F(C.gun));
      m.part('sway', [0.3, 0.8, 0.24], kk => {
        kk.box(0.05, 0.05, 0.7, 0.3, 0.82, 0.12, F(C.hazard, 0.9));
        kk.box(0.09, 0.07, 0.1, 0.3, 0.81, -0.19, F(C.concreteDark)); // counterweight
        kk.box(0.05, 0.05, 0.06, 0.3, 0.86, 0.24, F(C.glass, 0.7)); // cab
        kk.cyl(0.003, 0.003, 0.25, 0.3, 0.68, 0.42, F(C.gun), 4);
        kk.box(0.03, 0.03, 0.03, 0.3, 0.55, 0.42, F(C.gun));
      }, { amp: 0.6, speed: 0.012 });
      m.emit('spark', [-0.05, 0.42, 0.1]);
      m.top = 0.88;
      break;
    }
    case 'power': {
      k.rbox(0.44, 0.24, 0.5, -0.22, 0.16, 0.05, T(), 0.025);
      k.rbox(0.46, 0.03, 0.52, -0.22, 0.29, 0.05, F(C.roof), 0.01);
      windows(0.36, 0.21, 0.302, 4);
      const tower: [number, number][] = [[0.2, 0], [0.165, 0.2], [0.13, 0.4], [0.14, 0.52], [0.155, 0.6]];
      k.lathe(tower, 0.22, 0.03, -0.15, F(C.concrete), 24);
      k.lathe(tower.map(([r, y]) => [r * 0.85, y * 0.85]), 0.24, 0.03, 0.25, F(C.concrete), 24);
      k.cyl(0.152, 0.152, 0.03, 0.22, 0.48, -0.15, T(0.9), 24); // team band
      for (const [x, z, h] of [[0.22, -0.15, 0.64], [0.24, 0.25, 0.55]] as const) {
        k.cyl(0.13 * (h > 0.6 ? 1.1 : 0.95), 0.13, 0.01, x, h - 0.01, z, F(C.black), 20); // dark throat
        m.emit('steam', [x, h + 0.03, z], { size: h > 0.6 ? 1.2 : 1 });
      }
      for (let i = 0; i < 3; i++) { k.cyl(0.03, 0.03, 0.08, -0.35 + i * 0.13, 0.33, -0.1, F(C.metal), 8); vent(-0.35 + i * 0.13, 0.37, -0.1, 0.028); }
      k.tube(0.025, 0.32, 0.0, 0.1, 0.05, { ...F(C.rust), ry: Math.PI / 2 }); // pipes
      k.tube(0.02, 0.3, 0.02, 0.15, -0.02, { ...F(C.steel), ry: Math.PI / 2 });
      k.rbox(0.12, 0.1, 0.08, -0.38, 0.08, 0.37, F(C.metal), 0.01); // transformer
      for (let i = 0; i < 3; i++) k.cyl(0.008, 0.008, 0.06, -0.42 + i * 0.04, 0.16, 0.37, F(C.white), 6); // insulators
      k.box(0.02, 0.02, 0.005, -0.33, 0.1, 0.413, G(L.green));
      m.top = 0.66;
      break;
    }
    case 'refinery': {
      k.rbox(0.5, 0.3, 0.5, -0.2, 0.2, -0.18, T(), 0.025);
      k.rbox(0.52, 0.03, 0.52, -0.2, 0.36, -0.18, F(C.roof), 0.01);
      windows(0.4, 0.28, 0.072, 4);
      for (const [x, z] of [[0.26, -0.26], [0.26, 0.02]]) {
        k.cyl(0.12, 0.12, 0.36, x, 0.22, z, F(C.concrete), 18); k.dome(0.12, x, 0.4, z, F(C.concrete));
        k.cyl(0.125, 0.125, 0.03, x, 0.32, z, T(0.9), 18);
        for (let i = 0; i < 6; i++) k.box(0.006, 0.34, 0.006, x + Math.cos(i) * 0.121, 0.22, z + Math.sin(i) * 0.121, F(C.steel)); // ribs
        k.torus(0.1, 0.006, x, 0.48, z, { color: C.steel, rx: Math.PI / 2 }); // handrail
      }
      k.tube(0.022, 0.3, 0.1, 0.3, -0.12, F(C.rust)); // pipes
      k.tube(0.018, 0.3, 0.13, 0.12, -0.12, F(C.steel));
      k.box(0.5, 0.03, 0.3, 0, 0.02, 0.32, F(C.concreteDark, 0.85)); // unloading pad
      for (let i = 0; i < 5; i++) k.box(0.06, 0.031, 0.3, -0.2 + i * 0.1, 0.022, 0.32, F(C.hazard, 0.7));
      // Flare stack with a burning flame.
      k.cyl(0.02, 0.03, 0.5, -0.36, 0.56, -0.32, F(C.metal), 8);
      k.cyl(0.026, 0.026, 0.02, -0.36, 0.81, -0.32, F(C.black), 8);
      m.emit('flame', [-0.36, 0.83, -0.32], { size: 0.6 });
      // Conveyor rollers on the pad turn.
      m.part('spinX', [0, 0.06, 0.32], kk => kk.tube(0.025, 0.02, 0, 0.06, 0.32, { color: C.steel, ry: Math.PI / 2 }), {});
      k.box(0.03, 0.03, 0.006, -0.05, 0.22, 0.075, G(L.amber));
      m.emit('beacon', [0.0, 0.42, -0.18], { color: L.amber });
      m.top = 0.62;
      break;
    }
    case 'barracks': {
      k.arch(0.22, 0.7, 0, 0.05, -0.05, T());
      for (let i = 0; i < 6; i++) k.add(new THREE.TorusGeometry(0.222, 0.006, 4, 16, Math.PI), 0, 0.05, -0.38 + i * 0.13, { color: C.steel, ry: Math.PI / 2 }); // ribs
      k.box(0.44, 0.06, 0.72, 0, 0.05, -0.05, F(C.concreteDark));
      k.box(0.16, 0.16, 0.012, 0, 0.12, 0.31, F(C.metal, 0.6)); // door
      k.box(0.05, 0.03, 0.01, 0, 0.23, 0.312, G(L.lamp)); // door lamp
      for (const sd of [-1, 1]) for (let i = 0; i < 6; i++) k.rbox(0.1, 0.045, 0.05, sd * 0.36, 0.04 + Math.floor(i / 2) * 0.045, -0.05 + (i % 2) * 0.1 + (Math.floor(i / 2) % 2) * 0.05, F(C.sand, 1 - (i % 3) * 0.05), 0.02); // sandbags
      k.cyl(0.008, 0.008, 0.5, 0.34, 0.3, -0.34, F(C.gun), 4);
      m.part('sway', [0.34, 0.5, -0.34], kk => { kk.box(0.15, 0.09, 0.005, 0.415, 0.5, -0.34, T()); kk.box(0.05, 0.04, 0.006, 0.38, 0.51, -0.34, F(C.white)); }, { amp: 0.35, speed: 0.12 }); // flag
      k.rbox(0.12, 0.06, 0.08, -0.32, 0.03, 0.3, F(C.olive), 0.01); // ammo crates
      k.rbox(0.08, 0.06, 0.08, -0.22, 0.03, 0.33, F(C.olive, 0.85), 0.01);
      m.top = 0.5;
      break;
    }
    case 'factory': {
      k.rbox(0.9, 0.3, 0.7, 0, 0.18, -0.05, T(0.95), 0.025);
      k.arch(0.36, 0.72, 0, 0.33, -0.05, { ...T(0.8), ry: Math.PI / 2 });
      for (let i = 0; i < 5; i++) k.box(0.74, 0.006, 0.012, 0, 0.33 + Math.sin((i / 4) * Math.PI) * 0.34, -0.05 + Math.cos((i / 4) * Math.PI) * -0.34, F(C.glass, 0.7)); // skylights
      k.box(0.46, 0.26, 0.012, 0, 0.16, 0.302, F(C.metal, 0.55)); // big door
      for (let i = 0; i < 5; i++) k.box(0.46, 0.008, 0.02, 0, 0.05 + i * 0.05, 0.306, F(C.metal, 0.85));
      for (const sd of [-1, 1]) { k.box(0.04, 0.3, 0.04, sd * 0.26, 0.18, 0.31, F(C.hazard)); k.cyl(0.015, 0.015, 0.02, sd * 0.26, 0.35, 0.33, G(L.amber)); }
      k.stripes(0.46, 0, 0.31, 0.31, 8, 0.012, 0.025);
      for (let i = 0; i < 3; i++) { k.cyl(0.04, 0.05, 0.14, -0.3 + i * 0.3, 0.69, -0.25, F(C.metal), 10); m.emit('exhaust', [-0.3 + i * 0.3, 0.78, -0.25], { size: 0.7 }); }
      k.rbox(0.2, 0.08, 0.2, 0.34, 0.37, 0.18, F(C.metal), 0.015);
      vent(0.34, 0.41, 0.18);
      m.part('slideZ', [0, 0.6, 0], kk => { kk.box(0.82, 0.03, 0.04, 0, 0.6, 0, F(C.hazard)); kk.box(0.06, 0.05, 0.06, 0.1, 0.57, 0, F(C.gun)); }, { amp: 0.2, speed: 0.02 }); // gantry
      m.emit('spark', [0.0, 0.2, 0.25]);
      m.top = 0.78;
      break;
    }
    case 'airfield': {
      k.box(0.96, 0.04, 0.96, 0, 0.03, 0, F(C.concreteDark, 0.8));
      k.cyl(0.32, 0.32, 0.01, 0, 0.055, 0.05, F(C.white, 0.9), 28);
      k.cyl(0.29, 0.29, 0.012, 0, 0.056, 0.05, F(C.concreteDark, 0.8), 28);
      for (const sd of [-1, 1]) k.box(0.04, 0.013, 0.24, sd * 0.08, 0.06, 0.05, F(C.white));
      k.box(0.16, 0.013, 0.04, 0, 0.06, 0.05, F(C.white));
      k.rbox(0.18, 0.4, 0.18, 0.36, 0.22, -0.36, T(), 0.02);
      k.box(0.24, 0.1, 0.24, 0.36, 0.45, -0.36, G(L.screen, 0.5)); // lit tower cab
      k.rbox(0.26, 0.02, 0.26, 0.36, 0.51, -0.36, F(C.roof), 0.006);
      m.part('spinY', [0.36, 0.56, -0.36], kk => { kk.box(0.14, 0.03, 0.012, 0.36, 0.57, -0.36, F(C.white)); kk.cyl(0.01, 0.01, 0.04, 0.36, 0.54, -0.36, F(C.gun), 6); }, { speed: 0.1 });
      for (let i = 0; i < 6; i++) k.cyl(0.014, 0.014, 0.02, -0.4 + i * 0.16, 0.06, 0.44, G(i % 2 ? L.amber : L.green), 6);
      m.emit('beacon', [0.36, 0.6, -0.36], { color: L.red });
      k.rbox(0.2, 0.06, 0.1, -0.34, 0.06, -0.4, F(C.hazard, 0.85), 0.01); // tug
      m.top = 0.6;
      break;
    }
    case 'shipyard': {
      k.box(0.96, 0.06, 0.2, 0, 0.0, -0.38, F(C.concreteDark));
      for (const sd of [-1, 1]) k.box(0.14, 0.06, 0.8, sd * 0.41, 0.0, 0.0, F(C.concreteDark));
      for (const sd of [-1, 1]) for (let i = 0; i < 8; i++) k.cyl(0.012, 0.012, 0.03, sd * 0.41, 0.045, -0.35 + i * 0.1, F(C.gun), 6); // bollards
      for (const sd of [-1, 1]) { k.box(0.05, 0.55, 0.05, sd * 0.41, 0.3, -0.3, F(C.hazard)); k.box(0.05, 0.55, 0.05, sd * 0.41, 0.3, 0.3, F(C.hazard)); }
      m.part('slideZ', [0, 0.58, 0], kk => {
        kk.box(0.88, 0.05, 0.05, 0, 0.58, 0, F(C.hazard, 0.9));
        kk.rbox(0.08, 0.06, 0.08, 0.1, 0.54, 0, F(C.gun), 0.01);
        kk.cyl(0.003, 0.003, 0.3, 0.1, 0.38, 0, F(C.gun), 4);
      }, { amp: 0.28, speed: 0.015 });
      for (const sd of [-1, 1]) k.box(0.88, 0.03, 0.03, 0, 0.58, sd * 0.3, F(C.hazard, 0.75)); // rails
      k.rbox(0.3, 0.2, 0.16, -0.25, 0.13, -0.38, T(), 0.02);
      windows(0.25, 0.17, -0.298, 3);
      for (const sd of [-1, 1]) k.cyl(0.012, 0.012, 0.02, sd * 0.41, 0.6, 0.3, G(L.red), 6);
      m.top = 0.62;
      break;
    }
    case 'gun': case 'aaGun': {
      k.cyl(0.36, 0.42, 0.22, 0, 0.11, 0, F(C.concrete), 8);
      k.cyl(0.3, 0.34, 0.05, 0, 0.245, 0, T(0.8), 8);
      for (let i = 0; i < 8; i++) { const ang = (i / 8) * Math.PI * 2; k.box(0.06, 0.03, 0.02, Math.sin(ang) * 0.39, 0.12, Math.cos(ang) * 0.39, { ...F(C.gun), ry: ang }); }
      for (let i = 0; i < 4; i++) { const ang = (i / 4) * Math.PI * 2 + 0.4; k.rbox(0.1, 0.04, 0.05, Math.sin(ang) * 0.44, 0.03, Math.cos(ang) * 0.44, { ...F(C.sand), ry: ang }, 0.015); }
      if (a === 'aaGun') {
        m.muzzleFrame = 'turret';
        tur.rbox(0.26, 0.14, 0.26, 0, 0.34, 0, T(), 0.025);
        tur.rbox(0.1, 0.08, 0.1, 0, 0.44, -0.08, F(C.metal), 0.015); // fire-control radar
        tur.box(0.07, 0.04, 0.005, 0, 0.45, -0.025, G(L.screen, 0.7));
        m.part('recoil', [0, 0.42, 0], kk => {
          for (const sd of [-1, 1]) for (const yy of [0, 0.07]) {
            kk.tube(0.022, 0.36, sd * 0.09, 0.42 + yy + 0.1, 0.16, { ...F(C.white), rx: -0.6 }, 10);
            m.muzzles.push([sd * 0.09, 0.42 + yy + 0.2, 0.32]);
          }
        }, { frame: 'turret', amp: 0.05 });
      } else cannonTurret(m, 0.2, 0.34, 0.44);
      m.top = 0.55;
      break;
    }
    case 'wall': {
      k.rbox(0.96, 0.34, 0.5, 0, 0.12, 0, F(C.concrete), 0.03);
      k.rbox(1.0, 0.05, 0.54, 0, 0.31, 0, F(C.concreteDark), 0.012);
      k.box(0.96, 0.04, 0.51, 0, 0.2, 0, T(0.85));
      for (let i = 0; i < 3; i++) k.box(0.005, 0.3, 0.505, -0.32 + i * 0.32, 0.12, 0, F(C.concreteDark, 0.8)); // panel joints
      m.top = 0.35;
      break;
    }
    case 'radar': {
      k.rbox(0.6, 0.26, 0.5, -0.1, 0.16, 0.1, T(), 0.025);
      k.rbox(0.62, 0.03, 0.52, -0.1, 0.3, 0.1, F(C.roof), 0.01);
      windows(0.5, 0.22, 0.352, 4);
      k.box(0.06, 0.4, 0.06, 0.25, 0.34, -0.25, F(C.metal));
      for (let i = 0; i < 4; i++) k.box(0.065, 0.006, 0.065, 0.25, 0.2 + i * 0.1, -0.25, F(C.gun));
      k.cyl(0.004, 0.004, 0.22, -0.3, 0.42, 0.25, F(C.gun), 4);
      k.box(0.02, 0.02, 0.02, -0.3, 0.53, 0.25, G(L.red));
      m.emit('beacon', [-0.3, 0.55, 0.25], { color: L.red });
      const dish = new Kit();
      const g = new THREE.SphereGeometry(0.26, 20, 8, 0, Math.PI * 2, 0, Math.PI / 3);
      g.rotateX(Math.PI / 2 - 0.5);
      dish.add(g, 0, 0, 0.05, F(C.white));
      dish.torus(0.22, 0.008, 0, 0.11, 0.09, { color: C.steel, rx: -0.5 });
      dish.cyl(0.015, 0.015, 0.2, 0, 0.06, 0.12, { ...F(C.gun), rx: Math.PI / 2 - 0.5 }, 6);
      dish.box(0.1, 0.08, 0.1, 0, -0.04, 0, F(C.metal));
      m.rotor = dish.build().fixed;
      m.rotorAt = [0.25, 0.58, -0.25];
      m.top = 0.85;
      break;
    }
    case 'silo': {
      for (const [x, z] of [[-0.2, -0.2], [0.2, -0.2], [-0.2, 0.2], [0.2, 0.2]]) {
        k.cyl(0.16, 0.16, 0.34, x, 0.2, z, F(C.concrete), 18);
        k.dome(0.16, x, 0.37, z, T(0.9), 0.5);
        k.cyl(0.162, 0.162, 0.02, x, 0.12, z, F(C.hazard, 0.8), 18);
        k.box(0.012, 0.3, 0.012, x + 0.16, 0.2, z, F(C.steel)); // ladder
      }
      k.box(0.06, 0.04, 0.5, 0, 0.42, 0, F(C.metal));
      k.box(0.5, 0.04, 0.06, 0, 0.42, 0, F(C.metal));
      k.cyl(0.02, 0.02, 0.02, 0, 0.46, 0, G(L.green));
      m.top = 0.47;
      break;
    }
    case 'superweapon': {
      k.rbox(0.86, 0.18, 0.86, 0, 0.11, 0, T(0.85), 0.03);
      k.rbox(0.9, 0.03, 0.9, 0, 0.21, 0, F(C.roof), 0.01);
      k.stripes(0.86, 0, 0.12, 0.432, 10);
      k.cyl(0.24, 0.3, 0.35, 0, 0.38, 0, F(C.concrete), 20);
      k.dome(0.24, 0, 0.555, 0, T(), 0.9);
      for (let i = 0; i < 4; i++) {
        const ang = (i / 4) * Math.PI * 2 + Math.PI / 4;
        k.box(0.05, 0.6, 0.05, Math.sin(ang) * 0.36, 0.5, Math.cos(ang) * 0.36, F(C.metal));
        k.sphere(0.045, Math.sin(ang) * 0.36, 0.82, Math.cos(ang) * 0.36, G(L.plasma));
        m.emit('spark', [Math.sin(ang) * 0.36, 0.85, Math.cos(ang) * 0.36]);
      }
      k.cyl(0.02, 0.04, 0.4, 0, 0.9, 0, F(C.metal), 8);
      k.sphere(0.07, 0, 1.12, 0, G(L.plasma));
      m.part('spinY', [0, 0.95, 0], kk => { kk.torus(0.16, 0.012, 0, 0.95, 0, { color: C.steel, rx: Math.PI / 2 }); for (let i = 0; i < 4; i++) kk.box(0.03, 0.03, 0.03, Math.cos(i * 1.57) * 0.16, 0.95, Math.sin(i * 1.57) * 0.16, G(L.plasma, 0.8)); }, { speed: 0.06 });
      m.part('bob', [0, 0.72, 0], kk => kk.torus(0.26, 0.015, 0, 0.72, 0, { color: C.brass, rx: Math.PI / 2 }), { amp: 0.08, speed: 0.04 });
      m.emit('beacon', [0, 1.2, 0], { color: L.red });
      m.top = 1.2;
      break;
    }
    case 'repair': {
      k.box(0.9, 0.05, 0.9, 0, 0.03, 0, F(C.concreteDark, 0.85));
      for (let i = 0; i < 8; i++) k.box(0.12, 0.052, 0.04, -0.4 + i * 0.115, 0.035, 0.43, F(i % 2 ? C.black : C.hazard, 0.85));
      k.cyl(0.3, 0.3, 0.012, 0, 0.06, 0, F(C.steel, 0.8), 28); // turntable
      for (const sd of [-1, 1]) {
        k.box(0.06, 0.45, 0.06, sd * 0.38, 0.25, -0.38, T());
        m.part('bob', [sd * 0.25, 0.46, -0.38], kk => {
          kk.box(0.3, 0.05, 0.05, sd * 0.25, 0.46, -0.38, T(0.85));
          kk.box(0.03, 0.14, 0.03, sd * 0.12, 0.37, -0.38, F(C.gun));
          kk.cone(0.03, 0.05, sd * 0.12, 0.28, -0.38, { color: C.gun, rx: Math.PI }, 8);
        }, { amp: 0.05, speed: 0.08, phase: sd });
        m.emit('spark', [sd * 0.12, 0.25, -0.38]);
      }
      k.cyl(0.035, 0.035, 0.04, 0, 0.065, 0, G(L.green), 10);
      m.top = 0.5;
      break;
    }
    case 'tech': default: {
      k.rbox(0.7, 0.34, 0.6, -0.05, 0.2, 0, T(), 0.03);
      k.rbox(0.72, 0.03, 0.62, -0.05, 0.38, 0, F(C.roof), 0.01);
      windows(0.6, 0.3, 0.302, 5);
      windows(0.6, 0.18, 0.302, 5);
      k.dome(0.16, 0.12, 0.395, -0.08, F(C.glass, 0.85));
      k.sphere(0.06, 0.12, 0.42, -0.08, G(L.plasma, 0.6));
      k.cyl(0.008, 0.008, 0.35, -0.28, 0.56, -0.18, F(C.gun), 4);
      m.part('spinY', [-0.28, 0.72, -0.18], kk => { kk.box(0.12, 0.01, 0.01, -0.28, 0.72, -0.18, F(C.white)); kk.box(0.01, 0.01, 0.12, -0.28, 0.72, -0.18, F(C.white)); }, { speed: 0.15 });
      k.rbox(0.14, 0.06, 0.14, -0.22, 0.42, 0.12, F(C.metal), 0.015);
      vent(-0.22, 0.45, 0.12, 0.05);
      m.top = 0.75;
    }
  }
  return m.done();
}

// --------------------------------------------------------- classification

export function unitArchetype(game: Game, type: string): UnitArchetype {
  const d = game.pack.units[type];
  if (!d) return 'tank';
  const w = d.weapon ? game.pack.weapons[d.weapon] : undefined;
  const shape = (d.shape ?? '').toLowerCase();
  const antiAir = !!w && weaponCanTarget(w, 'aircraft');
  if (d.kind === 'infantry') {
    if (/dog|hound|beast|wolf/.test(shape)) return 'hound';
    if (d.engineer) return 'engineer';
    if (antiAir || /rocket|missile|bazooka/.test(shape + (d.weapon ?? ''))) return 'rocketeer';
    if (d.cost >= 600 || /elite|commando|officer/.test(shape)) return 'elite';
    return 'rifleman';
  }
  if (d.kind === 'aircraft') {
    if (/heli|copter|chopper|apache|ornithopter|carryall|dropship|gunship|rotor/.test(shape)) return d.transport ? 'transport' : 'heli';
    if (d.transport) return 'transport';
    return 'jet';
  }
  if (d.kind === 'naval') {
    if (/sub/.test(shape)) return 'sub';
    return d.cost >= 1000 || d.hp >= 600 ? 'warship' : 'patrolBoat';
  }
  if (d.harvester) return 'harvester';
  if (d.deploysTo) return 'mcv';
  if (/hover|skim|speeder|repulsor|float/.test(shape)) return 'hover';
  if (d.transport && !w) return 'apc';
  if (d.transport) return 'apc';
  if (w && (w.minRange || d.role === 'siege' || /siege|artillery|howitzer/.test(shape))) return w.speed > 0 && /missile|rocket/.test(w.id) ? 'launcher' : 'artillery';
  if (antiAir || /launcher|rocket|missile|sam/.test(shape)) return 'launcher';
  if (d.role === 'scout' || /humvee|buggy|jeep|quad|trike|bike|scout/.test(shape) || (d.speed >= 40 && d.armor !== 'heavy')) return 'scout';
  if (d.cost >= 1300 || /mammoth|heavy|devastator/.test(shape)) return 'heavyTank';
  return 'tank';
}

export function structureArchetype(game: Game, type: string): StructureArchetype {
  const d = game.pack.structures[type];
  if (!d) return 'tech';
  if (d.wall) return 'wall';
  if (d.constructionYard) return 'yard';
  if (d.refinery) return 'refinery';
  if (d.superweapon) return 'superweapon';
  if (d.repairPad) return 'repair';
  if (d.produces === 'infantry') return 'barracks';
  if (d.produces === 'vehicle') return 'factory';
  if (d.produces === 'aircraft' || d.airfield) return 'airfield';
  if (d.produces === 'naval' || d.onWater) return 'shipyard';
  if (d.weapon) { const w = game.pack.weapons[d.weapon]; return w && weaponCanTarget(w, 'aircraft') && !weaponCanTarget(w, 'vehicle') ? 'aaGun' : 'gun'; }
  if (d.radar || d.sensor) return 'radar';
  if (d.power > 0) return 'power';
  if (d.storage) return 'silo';
  return 'tech';
}

const unitCache = new Map<UnitArchetype, ModelParts>();
const structCache = new Map<StructureArchetype, ModelParts>();
export function unitParts(a: UnitArchetype): ModelParts { let m = unitCache.get(a); if (!m) { m = unitModel(a); unitCache.set(a, m); } return m; }
export function structureParts(a: StructureArchetype): ModelParts { let m = structCache.get(a); if (!m) { m = structureModel(a); structCache.set(a, m); } return m; }

export const UNIT_ARCHETYPES: UnitArchetype[] = ['rifleman', 'rocketeer', 'engineer', 'elite', 'hound', 'tank', 'heavyTank', 'artillery', 'launcher', 'scout', 'apc', 'hover', 'harvester', 'mcv', 'jet', 'heli', 'transport', 'patrolBoat', 'warship', 'sub'];
export const STRUCTURE_ARCHETYPES: StructureArchetype[] = ['yard', 'power', 'refinery', 'barracks', 'factory', 'airfield', 'shipyard', 'gun', 'aaGun', 'wall', 'radar', 'silo', 'superweapon', 'repair', 'tech'];

// Scenery models (trees, rocks) for the landscape.
export function sceneryParts(kind: 'conifer' | 'broadleaf' | 'boulder' | 'shrub'): { trunk: THREE.BufferGeometry | null; crown: THREE.BufferGeometry | null } {
  const trunk = new Kit(), crown = new Kit();
  switch (kind) {
    case 'conifer':
      trunk.cyl(0.03, 0.045, 0.22, 0, 0.11, 0, F(C.wood), 6);
      for (let i = 0; i < 3; i++) crown.cone(0.23 - i * 0.055, 0.3 - i * 0.04, 0, 0.26 + i * 0.16, 0, { team: true, shade: 1 - i * 0.06 }, 8);
      break;
    case 'broadleaf':
      trunk.cyl(0.035, 0.05, 0.3, 0, 0.15, 0, F(C.wood), 6);
      crown.add(new THREE.IcosahedronGeometry(0.2, 1), 0, 0.42, 0, T());
      crown.add(new THREE.IcosahedronGeometry(0.15, 1), 0.1, 0.36, 0.06, T(0.92));
      crown.add(new THREE.IcosahedronGeometry(0.14, 1), -0.09, 0.38, -0.07, T(0.96));
      break;
    case 'boulder':
      crown.add(new THREE.DodecahedronGeometry(0.14, 0).scale(1, 0.7, 1.1), 0, 0.05, 0, T());
      crown.add(new THREE.DodecahedronGeometry(0.08, 0), 0.13, 0.02, 0.05, T(0.9));
      break;
    case 'shrub':
      crown.add(new THREE.IcosahedronGeometry(0.09, 0).scale(1, 0.7, 1), 0, 0.05, 0, T());
      crown.add(new THREE.IcosahedronGeometry(0.07, 0).scale(1, 0.7, 1), 0.08, 0.04, 0.03, T(0.9));
      break;
  }
  return { trunk: trunk.build().fixed, crown: crown.build().team };
}
