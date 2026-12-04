// F3D models: original, procedurally built 3D models for every unit and
// structure, chosen by archetype from each definition's role and stats (what
// it does), never from a franchise-specific name. Each model is two merged
// meshes — team-coloured panels and fixed-colour detail (tracks, glass, guns,
// concrete) — plus optional turret and rotor parts that turn independently.
// Model space: one cell = 1 unit, +Y up, +Z forward; units centred on their
// position, structures on a 1x1 footprint scaled to their real footprint.
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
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

export interface ModelParts {
  /** Hull / body: team-coloured and fixed-colour geometry. */
  team: THREE.BufferGeometry | null;
  fixed: THREE.BufferGeometry | null;
  /** Turns with the turret facing (pivot at the model origin). */
  turretTeam?: THREE.BufferGeometry | null;
  turretFixed?: THREE.BufferGeometry | null;
  /** Spins about +Y at `rotorAt` (rotor blades, radar dishes). */
  rotor?: THREE.BufferGeometry | null;
  rotorAt?: [number, number, number];
  /** Height of the model's top, for smoke and health bars (model units). */
  top: number;
}

// ------------------------------------------------------------- the kit

const C = {
  metal: 0x4a4f4a, gun: 0x26292a, track: 0x1c1c1a, tire: 0x161616, glass: 0x9ccde0, skin: 0xc99b78,
  cloth: 0x4b4d3e, boot: 0x24221e, concrete: 0xa29f95, concreteDark: 0x7d7a72, roof: 0x5a5d57, rust: 0x7a5236,
  light: 0xfff1b0, glow: 0x7fe8ff, hazard: 0xd8b03a, white: 0xe9e9e4, red: 0xc0392b, wood: 0x6b4a2c,
};

interface PartOpts { team?: boolean; shade?: number; color?: number; rx?: number; ry?: number; rz?: number }

class Kit {
  private team: THREE.BufferGeometry[] = [];
  private fixed: THREE.BufferGeometry[] = [];
  add(g: THREE.BufferGeometry, x: number, y: number, z: number, o: PartOpts) {
    const geo = g.index ? g.toNonIndexed() : g;
    if (g !== geo) g.dispose();
    geo.deleteAttribute('uv');
    if (o.rx || o.ry || o.rz) geo.applyMatrix4(new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(o.rx ?? 0, o.ry ?? 0, o.rz ?? 0, 'YXZ')));
    geo.translate(x, y, z);
    const n = geo.getAttribute('position').count;
    const col = new Float32Array(n * 3);
    const c = new THREE.Color();
    if (o.team) c.setRGB(o.shade ?? 1, o.shade ?? 1, o.shade ?? 1);
    else c.setHex(o.color ?? C.metal, THREE.SRGBColorSpace).multiplyScalar(o.shade ?? 1);
    for (let i = 0; i < n; i++) { col[i * 3] = c.r; col[i * 3 + 1] = c.g; col[i * 3 + 2] = c.b; }
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    (o.team ? this.team : this.fixed).push(geo);
    return this;
  }
  box(w: number, h: number, d: number, x: number, y: number, z: number, o: PartOpts = {}) { return this.add(new THREE.BoxGeometry(w, h, d), x, y, z, o); }
  cyl(rt: number, rb: number, h: number, x: number, y: number, z: number, o: PartOpts = {}, seg = 12) { return this.add(new THREE.CylinderGeometry(rt, rb, h, seg), x, y, z, o); }
  /** Cylinder lying along Z (barrels, tanks on their side). */
  tube(r: number, len: number, x: number, y: number, z: number, o: PartOpts = {}, seg = 10) { return this.add(new THREE.CylinderGeometry(r, r, len, seg), x, y, z, { ...o, rx: (o.rx ?? 0) + Math.PI / 2 }); }
  /** Wheel: cylinder lying along X. */
  wheel(r: number, wdt: number, x: number, y: number, z: number, o: PartOpts = {}) { return this.add(new THREE.CylinderGeometry(r, r, wdt, 14), x, y, z, { color: C.tire, ...o, rz: Math.PI / 2 }); }
  sphere(r: number, x: number, y: number, z: number, o: PartOpts = {}, sy = 1) { const g = new THREE.SphereGeometry(r, 14, 10); g.scale(1, sy, 1); return this.add(g, x, y, z, o); }
  dome(r: number, x: number, y: number, z: number, o: PartOpts = {}, sy = 1) { const g = new THREE.SphereGeometry(r, 16, 8, 0, Math.PI * 2, 0, Math.PI / 2); g.scale(1, sy, 1); return this.add(g, x, y, z, o); }
  cone(r: number, h: number, x: number, y: number, z: number, o: PartOpts = {}, seg = 12) { return this.add(new THREE.ConeGeometry(r, h, seg), x, y, z, o); }
  lathe(points: [number, number][], x: number, y: number, z: number, o: PartOpts = {}) { return this.add(new THREE.LatheGeometry(points.map(([r, yy]) => new THREE.Vector2(r, yy)), 20), x, y, z, o); }
  /** Half cylinder along Z, curved side up (arched roofs). */
  arch(r: number, len: number, x: number, y: number, z: number, o: PartOpts = {}) { return this.add(new THREE.CylinderGeometry(r, r, len, 16, 1, false, -Math.PI / 2, Math.PI), x, y, z, { ...o, rx: Math.PI / 2, rz: Math.PI / 2 }); }
  /** Wedge: box with a sloped front (glacis), along Z. */
  wedge(w: number, h: number, d: number, x: number, y: number, z: number, o: PartOpts = {}) {
    const g = new THREE.BoxGeometry(w, h, d);
    const p = g.getAttribute('position') as THREE.BufferAttribute;
    for (let i = 0; i < p.count; i++) if (p.getY(i) > 0 && p.getZ(i) > 0) p.setZ(i, p.getZ(i) - d * 0.45);
    g.computeVertexNormals();
    return this.add(g, x, y, z, o);
  }
  build(): { team: THREE.BufferGeometry | null; fixed: THREE.BufferGeometry | null } {
    const merge = (list: THREE.BufferGeometry[]) => {
      if (!list.length) return null;
      const m = mergeGeometries(list, false);
      for (const g of list) g.dispose();
      m!.computeVertexNormals();
      return m;
    };
    return { team: merge(this.team), fixed: merge(this.fixed) };
  }
}

const T = (shade = 1): PartOpts => ({ team: true, shade });
const F = (color: number, shade = 1): PartOpts => ({ color, shade });

// ------------------------------------------------------------- vehicles

function trackedChassis(k: Kit, w: number, len: number, hullH: number, wheels: number) {
  for (const s of [-1, 1]) {
    const x = s * (w / 2 + 0.05);
    k.box(0.13, 0.17, len, x, 0.09, 0, F(C.track));
    for (let i = 0; i < wheels; i++) k.wheel(0.065, 0.14, x + s * 0.005, 0.085, -len / 2 + 0.09 + (i * (len - 0.18)) / (wheels - 1), F(C.metal, 0.8));
    k.box(0.17, 0.025, len + 0.04, x, 0.19, 0, T(0.85)); // fender
  }
  k.box(w, hullH, len * 0.92, 0, 0.12 + hullH / 2, -0.02, T());
  k.wedge(w * 0.98, hullH * 0.9, len * 0.32, 0, 0.12 + hullH * 0.45, len * 0.36, T(0.92));
  k.box(w * 0.5, 0.05, 0.06, 0, 0.17 + hullH, -len * 0.46, F(C.metal)); // rear deck grille
  k.cyl(0.025, 0.025, 0.08, w * 0.3, 0.2 + hullH, -len * 0.42, F(C.gun)); // exhaust
}

function wheeledChassis(k: Kit, w: number, len: number, axles: number, r = 0.09) {
  for (let a = 0; a < axles; a++) {
    const z = -len / 2 + r + 0.02 + (a * (len - 2 * r - 0.04)) / Math.max(1, axles - 1);
    for (const s of [-1, 1]) {
      k.wheel(r, 0.08, s * (w / 2 + 0.02), r, z);
      k.wheel(r * 0.45, 0.085, s * (w / 2 + 0.025), r, z, F(C.metal, 1.1));
    }
  }
  k.box(w, 0.1, len, 0, r + 0.08, 0, F(C.metal, 0.7));
}

function cannonTurret(k: Kit, r: number, y: number, barrel: number, opts: { twin?: boolean; long?: boolean; elev?: number } = {}) {
  k.cyl(r * 0.92, r, 0.12, 0, y, -0.02, T(0.95), 14);
  k.box(r * 1.5, 0.1, r * 1.1, 0, y + 0.01, 0.02, T(0.9));
  k.box(r * 0.7, 0.09, 0.08, 0, y, r * 0.75, T(0.75)); // mantlet
  k.cyl(r * 0.28, r * 0.3, 0.06, -r * 0.4, y + 0.08, -r * 0.2, T(0.8), 10); // cupola
  k.cyl(0.006, 0.006, 0.3, r * 0.6, y + 0.2, -r * 0.6, F(C.gun), 4); // antenna
  const len = opts.long ? barrel * 1.4 : barrel;
  const offsets = opts.twin ? [-0.045, 0.045] : [0];
  for (const ox of offsets) {
    k.tube(0.026, len, ox, y, r * 0.75 + len / 2, { ...F(C.gun), rx: -(opts.elev ?? 0) });
    k.box(0.06, 0.05, 0.07, ox, y + Math.sin(opts.elev ?? 0) * len, r * 0.75 + len * Math.cos(opts.elev ?? 0), F(C.gun, 0.9));
  }
}

function unitModel(a: UnitArchetype): ModelParts {
  const hull = new Kit(), tur = new Kit();
  let top = 0.45, rotor: THREE.BufferGeometry | null = null, rotorAt: [number, number, number] | undefined;
  switch (a) {
    case 'rifleman': case 'rocketeer': case 'engineer': case 'elite': {
      const s = a === 'elite' ? 1.12 : 1;
      for (const x of [-0.035, 0.035]) {
        hull.box(0.045 * s, 0.14 * s, 0.055 * s, x * s, 0.07 * s, 0, F(C.cloth, 0.8));
        hull.box(0.05 * s, 0.035 * s, 0.07 * s, x * s, 0.018 * s, 0.01, F(C.boot));
      }
      hull.box(0.12 * s, 0.13 * s, 0.075 * s, 0, 0.205 * s, 0, T());
      hull.box(0.125 * s, 0.03 * s, 0.08 * s, 0, 0.15 * s, 0, F(C.boot, 1.2)); // belt
      for (const x of [-0.075, 0.075]) hull.box(0.035 * s, 0.12 * s, 0.04 * s, x * s, 0.2 * s, 0.02, T(0.85));
      hull.sphere(0.04 * s, 0, 0.3 * s, 0, F(C.skin));
      if (a === 'engineer') {
        hull.dome(0.05 * s, 0, 0.315 * s, 0, F(C.hazard), 0.8);
        hull.box(0.08, 0.06, 0.04, 0.09, 0.08, 0.02, F(C.hazard, 0.8)); // toolbox
      } else {
        hull.dome(0.048 * s, 0, 0.312 * s, 0, T(0.7), 0.75);
        hull.box(0.09 * s, 0.1 * s, 0.05 * s, 0, 0.21 * s, -0.06 * s, F(C.cloth, 0.7)); // pack
      }
      if (a === 'rocketeer') {
        hull.tube(0.028, 0.32, 0.07, 0.29, 0.03, F(C.cloth, 0.9));
        hull.cone(0.03, 0.06, 0.07, 0.29, 0.21, { ...F(C.red), rx: Math.PI / 2 });
      } else if (a !== 'engineer') hull.box(0.022, 0.03, 0.2, 0.07, 0.2 * s, 0.1, F(C.gun));
      if (a === 'elite') for (const x of [-0.08, 0.08]) hull.box(0.05, 0.04, 0.09, x * s, 0.27 * s, 0, T(0.6));
      top = 0.38 * s;
      break;
    }
    case 'hound': {
      hull.box(0.09, 0.08, 0.22, 0, 0.11, 0, F(C.rust, 0.8));
      hull.box(0.07, 0.07, 0.09, 0, 0.16, 0.13, F(C.rust, 0.8));
      hull.box(0.04, 0.035, 0.06, 0, 0.145, 0.19, F(C.rust, 0.6));
      for (const [x, z] of [[-0.035, 0.08], [0.035, 0.08], [-0.035, -0.08], [0.035, -0.08]]) hull.box(0.025, 0.08, 0.025, x, 0.04, z, F(C.rust, 0.6));
      hull.box(0.1, 0.025, 0.05, 0, 0.16, 0.05, T()); // collar
      top = 0.25;
      break;
    }
    case 'tank': case 'heavyTank': case 'artillery': {
      const heavy = a === 'heavyTank';
      const w = heavy ? 0.6 : 0.5, len = heavy ? 0.98 : 0.84;
      trackedChassis(hull, w, len, heavy ? 0.16 : 0.13, heavy ? 6 : 5);
      if (heavy) for (const s of [-1, 1]) hull.box(0.03, 0.12, len * 0.8, s * (w / 2 + 0.13), 0.17, 0, T(0.8)); // skirts
      const ty = 0.12 + (heavy ? 0.16 : 0.13) + 0.08;
      if (a === 'artillery') {
        tur.box(0.3, 0.16, 0.36, 0, ty + 0.02, -0.08, T(0.95));
        tur.tube(0.03, 0.7, 0, ty + 0.15, 0.25, { ...F(C.gun), rx: -0.42 });
        tur.box(0.08, 0.08, 0.12, 0, ty + 0.06, 0.08, F(C.gun));
      } else cannonTurret(tur, heavy ? 0.26 : 0.21, ty, heavy ? 0.5 : 0.46, { twin: heavy });
      top = ty + 0.2;
      break;
    }
    case 'hover': {
      hull.wedge(0.5, 0.12, 0.8, 0, 0.17, 0, T());
      hull.box(0.56, 0.05, 0.7, 0, 0.1, -0.03, T(0.7));
      for (const s of [-1, 1]) for (const z of [-0.22, 0.2]) hull.cyl(0.08, 0.1, 0.05, s * 0.22, 0.06, z, F(C.glow), 12);
      hull.box(0.3, 0.04, 0.05, 0, 0.2, -0.38, F(C.glow, 0.9));
      cannonTurret(tur, 0.17, 0.31, 0.4);
      top = 0.45;
      break;
    }
    case 'scout': {
      wheeledChassis(hull, 0.36, 0.62, 2, 0.085);
      hull.box(0.34, 0.1, 0.5, 0, 0.23, 0, T());
      hull.wedge(0.34, 0.08, 0.2, 0, 0.27, 0.18, T(0.9));
      hull.box(0.3, 0.1, 0.03, 0, 0.32, 0.08, F(C.glass)); // windscreen
      for (const s of [-1, 1]) hull.box(0.02, 0.14, 0.02, s * 0.15, 0.35, -0.08, F(C.gun)); // roll bar
      hull.box(0.32, 0.02, 0.02, 0, 0.42, -0.08, F(C.gun));
      for (const s of [-1, 1]) hull.box(0.05, 0.03, 0.02, s * 0.12, 0.25, 0.32, F(C.light));
      tur.cyl(0.04, 0.05, 0.06, 0, 0.45, -0.12, F(C.gun), 8);
      tur.tube(0.012, 0.22, 0, 0.47, -0.02, F(C.gun), 6);
      top = 0.5;
      break;
    }
    case 'apc': {
      wheeledChassis(hull, 0.46, 0.84, 3, 0.09);
      hull.box(0.46, 0.2, 0.78, 0, 0.3, 0, T());
      hull.wedge(0.46, 0.14, 0.3, 0, 0.3, 0.34, T(0.9));
      hull.box(0.22, 0.06, 0.03, 0, 0.36, 0.41, F(C.glass, 0.8));
      hull.box(0.3, 0.16, 0.02, 0, 0.29, -0.4, F(C.metal)); // rear door
      for (const s of [-1, 1]) hull.box(0.02, 0.05, 0.3, s * 0.24, 0.32, 0, F(C.metal, 0.9));
      tur.cyl(0.08, 0.09, 0.07, 0, 0.44, 0.05, T(0.85), 10);
      tur.tube(0.015, 0.26, 0, 0.45, 0.2, F(C.gun), 6);
      top = 0.52;
      break;
    }
    case 'launcher': {
      wheeledChassis(hull, 0.44, 0.86, 3, 0.09);
      hull.box(0.42, 0.18, 0.24, 0, 0.29, 0.28, T());
      hull.box(0.38, 0.08, 0.03, 0, 0.33, 0.405, F(C.glass, 0.8));
      hull.box(0.42, 0.06, 0.56, 0, 0.23, -0.12, F(C.metal));
      tur.box(0.34, 0.2, 0.42, 0, 0.42, -0.12, { ...T(0.9), rx: -0.25 });
      for (let i = 0; i < 6; i++) tur.tube(0.035, 0.03, -0.11 + (i % 3) * 0.11, 0.46 + Math.floor(i / 3) * 0.08 + 0.05, 0.09, { ...F(C.gun), rx: -0.25 });
      top = 0.6;
      break;
    }
    case 'harvester': {
      trackedChassis(hull, 0.56, 0.96, 0.12, 6);
      hull.box(0.3, 0.2, 0.22, -0.12, 0.38, 0.33, T()); // cab
      hull.box(0.28, 0.08, 0.02, -0.12, 0.43, 0.445, F(C.glass));
      hull.box(0.56, 0.3, 0.56, 0, 0.42, -0.13, T(0.85)); // hopper
      for (let i = 0; i < 4; i++) hull.box(0.58, 0.03, 0.03, 0, 0.32 + i * 0.07, 0.15, F(C.metal));
      hull.tube(0.09, 0.6, 0, 0.14, 0.52, { ...F(C.metal, 1.1), ry: Math.PI / 2 }); // intake drum
      for (let i = 0; i < 7; i++) hull.box(0.02, 0.2, 0.02, -0.27 + i * 0.09, 0.14, 0.6, F(C.hazard, 0.8));
      hull.cyl(0.03, 0.03, 0.08, 0.2, 0.6, 0.3, F(C.light), 8); // beacon
      top = 0.65;
      break;
    }
    case 'mcv': {
      wheeledChassis(hull, 0.56, 1.12, 4, 0.1);
      hull.box(0.5, 0.26, 0.26, 0, 0.36, 0.42, T()); // cab
      hull.box(0.46, 0.1, 0.02, 0, 0.42, 0.555, F(C.glass));
      hull.box(0.56, 0.3, 0.76, 0, 0.42, -0.12, T(0.88)); // folded base module
      hull.box(0.6, 0.04, 0.8, 0, 0.58, -0.12, F(C.roof));
      hull.box(0.06, 0.3, 0.06, 0.2, 0.75, -0.35, F(C.hazard)); // crane mast
      hull.box(0.05, 0.05, 0.55, 0.2, 0.9, -0.1, F(C.hazard, 0.9));
      hull.cyl(0.04, 0.04, 0.05, -0.2, 0.62, 0.3, F(C.light), 8);
      top = 0.95;
      break;
    }
    case 'jet': {
      hull.cyl(0.07, 0.09, 0.9, 0, 0, 0, { ...T(), rx: Math.PI / 2 }, 12);
      hull.cone(0.07, 0.22, 0, 0, 0.56, { ...T(0.9), rx: Math.PI / 2 });
      hull.sphere(0.055, 0, 0.06, 0.25, F(C.glass), 1);
      hull.box(0.95, 0.025, 0.28, 0, -0.01, -0.05, T(0.85));
      hull.box(0.4, 0.02, 0.14, 0, 0.0, -0.4, T(0.85));
      hull.box(0.02, 0.18, 0.16, 0, 0.1, -0.4, T(0.8));
      hull.tube(0.05, 0.08, 0, 0, -0.48, F(C.gun));
      for (const s of [-1, 1]) hull.tube(0.018, 0.22, s * 0.3, -0.05, 0, F(C.white));
      top = 0.2;
      break;
    }
    case 'heli': case 'transport': {
      const big = a === 'transport';
      const s = big ? 1.3 : 1;
      hull.sphere(0.17 * s, 0, 0, 0.08 * s, T(), 0.85);
      hull.box(0.14 * s, 0.16 * s, 0.3 * s, 0, -0.01, -0.12 * s, T(0.92));
      hull.sphere(0.1 * s, 0, 0.03, 0.2 * s, F(C.glass), 0.8);
      hull.tube(0.035 * s, 0.55 * s, 0, 0.04, -0.45 * s, T(0.85));
      hull.box(0.02, 0.16 * s, 0.1 * s, 0, 0.1, -0.72 * s, T(0.8));
      hull.box(0.02, 0.12 * s, 0.12 * s, 0.025, 0.1, -0.72 * s, F(C.gun)); // tail rotor
      for (const x of [-0.12, 0.12]) hull.box(0.02, 0.02, 0.4 * s, x * s, -0.17 * s, 0, F(C.gun));
      if (!big) for (const x of [-0.17, 0.17]) hull.box(0.08, 0.06, 0.16, x, -0.03, 0.02, F(C.gun)); // pylons
      const blade = (len: number) => {
        const k = new Kit();
        k.cyl(0.03, 0.03, 0.06, 0, 0, 0, F(C.gun), 8);
        k.box(len, 0.012, 0.05, 0, 0.02, 0, F(C.gun, 0.8));
        k.box(0.05, 0.012, len, 0, 0.02, 0, F(C.gun, 0.8));
        return k.build().fixed;
      };
      rotor = blade(0.95 * s);
      rotorAt = [0, 0.17 * s, 0];
      if (big) hull.cyl(0.04, 0.04, 0.12, 0, 0.12, -0.5, F(C.gun), 8);
      top = 0.25 * s;
      break;
    }
    case 'patrolBoat': case 'warship': case 'sub': {
      if (a === 'sub') {
        hull.cyl(0.11, 0.11, 0.9, 0, 0.02, 0, { ...T(0.7), rx: Math.PI / 2 }, 14);
        hull.sphere(0.11, 0, 0.02, 0.45, T(0.7));
        hull.box(0.08, 0.16, 0.2, 0, 0.16, 0.08, T(0.8));
        hull.box(0.26, 0.015, 0.06, 0, 0.18, 0.08, T(0.8));
        top = 0.25;
        break;
      }
      const big = a === 'warship';
      const len = big ? 1.5 : 0.9, wd = big ? 0.36 : 0.26;
      const g = new THREE.CylinderGeometry(wd / 2, wd / 2.6, 0.16, 7);
      g.scale(1, 1, len / wd);
      hull.add(g, 0, 0.02, 0, T(0.75));
      hull.cone(wd / 2, len * 0.3, 0, 0.02, len / 2 + len * 0.09, { ...T(0.75), rx: Math.PI / 2 }, 7);
      hull.box(wd * 0.9, 0.02, len * 0.9, 0, 0.1, 0, F(C.concreteDark));
      hull.box(wd * 0.6, big ? 0.2 : 0.14, len * 0.28, 0, 0.2, -len * 0.08, T());
      hull.box(wd * 0.62, 0.04, 0.03, 0, 0.26, len * 0.06, F(C.glass));
      hull.cyl(0.012, 0.012, big ? 0.45 : 0.3, 0, big ? 0.5 : 0.38, -len * 0.12, F(C.gun), 4);
      if (big) { hull.cyl(0.05, 0.06, 0.18, 0, 0.36, -len * 0.25, F(C.metal), 10); hull.box(wd * 0.5, 0.1, len * 0.12, 0, 0.16, -len * 0.38, T(0.9)); }
      cannonTurret(tur, big ? 0.13 : 0.1, 0.17, big ? 0.32 : 0.22, { twin: big });
      top = big ? 0.6 : 0.4;
      break;
    }
  }
  const h = hull.build(), t = tur.build();
  return { team: h.team, fixed: h.fixed, turretTeam: t.team, turretFixed: t.fixed, rotor, rotorAt, top };
}

// ----------------------------------------------------------- structures

function structureModel(a: StructureArchetype): ModelParts {
  const k = new Kit(), tur = new Kit();
  let rotor: THREE.BufferGeometry | null = null, rotorAt: [number, number, number] | undefined, top = 0.7;
  // Foundation: a concrete plinth reaching below ground, so slopes never show a gap.
  if (a !== 'wall') k.box(0.98, 0.36, 0.98, 0, -0.14, 0, F(C.concreteDark));
  const windows = (w: number, y: number, z: number, n: number) => { for (let i = 0; i < n; i++) k.box(w / n * 0.6, 0.05, 0.01, -w / 2 + (i + 0.5) * (w / n), y, z, F(C.glass, 0.8)); };
  switch (a) {
    case 'yard': {
      k.box(0.82, 0.32, 0.6, 0, 0.2, -0.08, T());
      k.box(0.86, 0.04, 0.64, 0, 0.38, -0.08, F(C.roof));
      windows(0.7, 0.28, 0.225, 6);
      k.box(0.36, 0.2, 0.02, -0.18, 0.14, 0.225, F(C.metal, 0.6)); // bay door
      for (let i = 0; i < 4; i++) k.box(0.36, 0.01, 0.022, -0.18, 0.06 + i * 0.05, 0.226, F(C.metal, 0.9));
      k.box(0.06, 0.6, 0.06, 0.3, 0.5, 0.24, F(C.hazard)); // crane tower
      k.box(0.05, 0.05, 0.6, 0.3, 0.8, 0.04, F(C.hazard, 0.9)); // jib
      k.box(0.08, 0.06, 0.08, 0.3, 0.78, -0.26, F(C.concreteDark));
      k.cyl(0.004, 0.004, 0.25, 0.3, 0.66, 0.3, F(C.gun), 4);
      k.box(0.16, 0.08, 0.16, -0.25, 0.44, -0.18, F(C.metal)); // roof plant
      top = 0.85;
      break;
    }
    case 'power': {
      k.box(0.44, 0.24, 0.5, -0.22, 0.16, 0.05, T());
      k.box(0.46, 0.03, 0.52, -0.22, 0.29, 0.05, F(C.roof));
      const tower: [number, number][] = [[0.2, 0], [0.16, 0.25], [0.13, 0.42], [0.15, 0.58]];
      k.lathe(tower, 0.22, 0.03, -0.15, F(C.concrete));
      k.lathe(tower.map(([r, y]) => [r * 0.85, y * 0.85]), 0.24, 0.03, 0.25, F(C.concrete));
      k.cyl(0.155, 0.155, 0.03, 0.22, 0.46, -0.15, T(0.9), 20); // team band
      for (let i = 0; i < 3; i++) k.cyl(0.03, 0.03, 0.08, -0.35 + i * 0.13, 0.33, -0.1, F(C.metal), 8);
      k.box(0.05, 0.05, 0.3, -0.05, 0.12, 0.05, F(C.rust)); // pipe
      top = 0.62;
      break;
    }
    case 'refinery': {
      k.box(0.5, 0.3, 0.5, -0.2, 0.2, -0.18, T());
      k.box(0.52, 0.03, 0.52, -0.2, 0.36, -0.18, F(C.roof));
      for (const [x, z] of [[0.26, -0.26], [0.26, 0.02]]) { k.cyl(0.12, 0.12, 0.36, x, 0.22, z, F(C.concrete), 16); k.dome(0.12, x, 0.4, z, F(C.concrete)); k.cyl(0.125, 0.125, 0.03, x, 0.32, z, T(0.9), 16); }
      k.box(0.05, 0.05, 0.3, 0.1, 0.3, -0.12, F(C.rust)); // pipes
      k.box(0.5, 0.03, 0.3, 0, 0.02, 0.32, F(C.concreteDark, 0.85)); // unloading pad
      for (let i = 0; i < 5; i++) k.box(0.06, 0.031, 0.3, -0.2 + i * 0.1, 0.022, 0.32, F(C.hazard, 0.7));
      k.cyl(0.03, 0.03, 0.3, -0.36, 0.5, -0.32, F(C.metal), 8);
      windows(0.4, 0.28, 0.075, 4);
      top = 0.6;
      break;
    }
    case 'barracks': {
      k.arch(0.22, 0.7, 0, 0.05, -0.05, T());
      k.box(0.44, 0.06, 0.72, 0, 0.05, -0.05, F(C.concreteDark));
      k.box(0.16, 0.16, 0.02, 0, 0.12, 0.31, F(C.metal, 0.6)); // door
      for (const s of [-1, 1]) for (let i = 0; i < 4; i++) k.box(0.1, 0.05, 0.05, s * 0.36, 0.04 + Math.floor(i / 2) * 0.05, 0.05 + (i % 2) * 0.1, F(0x9c8a5e)); // sandbags
      k.cyl(0.008, 0.008, 0.5, 0.34, 0.3, -0.34, F(C.gun), 4);
      k.box(0.14, 0.09, 0.005, 0.41, 0.5, -0.34, T()); // flag
      top = 0.5;
      break;
    }
    case 'factory': {
      k.box(0.9, 0.3, 0.7, 0, 0.18, -0.05, T(0.95));
      k.arch(0.36, 0.72, 0, 0.33, -0.05, { ...T(0.8), ry: Math.PI / 2 });
      k.box(0.46, 0.26, 0.02, 0, 0.16, 0.305, F(C.metal, 0.55)); // big door
      for (let i = 0; i < 5; i++) k.box(0.46, 0.012, 0.025, 0, 0.05 + i * 0.05, 0.306, F(C.metal, 0.85));
      for (const s of [-1, 1]) k.box(0.04, 0.3, 0.04, s * 0.26, 0.18, 0.31, F(C.hazard));
      for (let i = 0; i < 3; i++) k.cyl(0.04, 0.05, 0.12, -0.3 + i * 0.3, 0.68, -0.25, F(C.metal), 10);
      k.box(0.2, 0.08, 0.2, 0.34, 0.37, 0.18, F(C.metal));
      top = 0.75;
      break;
    }
    case 'airfield': {
      k.box(0.96, 0.04, 0.96, 0, 0.03, 0, F(C.concreteDark, 0.8));
      k.cyl(0.32, 0.32, 0.01, 0, 0.055, 0.05, F(C.white, 0.9), 24);
      k.cyl(0.29, 0.29, 0.012, 0, 0.056, 0.05, F(C.concreteDark, 0.8), 24);
      for (const s of [-1, 1]) k.box(0.04, 0.013, 0.24, s * 0.08, 0.06, 0.05, F(C.white));
      k.box(0.16, 0.013, 0.04, 0, 0.06, 0.05, F(C.white));
      k.box(0.18, 0.4, 0.18, 0.36, 0.22, -0.36, T());
      k.box(0.24, 0.1, 0.24, 0.36, 0.45, -0.36, F(C.glass, 0.7));
      k.box(0.26, 0.02, 0.26, 0.36, 0.51, -0.36, F(C.roof));
      for (let i = 0; i < 6; i++) k.cyl(0.015, 0.015, 0.02, -0.4 + i * 0.16, 0.06, 0.44, F(C.light), 6);
      top = 0.55;
      break;
    }
    case 'shipyard': {
      k.box(0.96, 0.06, 0.2, 0, 0.0, -0.38, F(C.concreteDark));
      for (const s of [-1, 1]) k.box(0.14, 0.06, 0.8, s * 0.41, 0.0, 0.0, F(C.concreteDark));
      for (const s of [-1, 1]) { k.box(0.05, 0.55, 0.05, s * 0.41, 0.3, -0.3, F(C.hazard)); k.box(0.05, 0.55, 0.05, s * 0.41, 0.3, 0.3, F(C.hazard)); }
      k.box(0.88, 0.05, 0.05, 0, 0.58, -0.3, F(C.hazard, 0.9));
      k.box(0.88, 0.05, 0.05, 0, 0.58, 0.3, F(C.hazard, 0.9));
      k.box(0.3, 0.2, 0.16, -0.25, 0.13, -0.38, T());
      top = 0.62;
      break;
    }
    case 'gun': case 'aaGun': {
      k.cyl(0.36, 0.42, 0.22, 0, 0.11, 0, F(C.concrete), 8);
      k.cyl(0.3, 0.34, 0.05, 0, 0.245, 0, T(0.8), 8);
      for (let i = 0; i < 8; i++) { const ang = (i / 8) * Math.PI * 2; k.box(0.06, 0.03, 0.02, Math.sin(ang) * 0.39, 0.12, Math.cos(ang) * 0.39, { ...F(C.gun), ry: ang }); }
      if (a === 'aaGun') {
        tur.box(0.26, 0.14, 0.26, 0, 0.34, 0, T());
        for (const s of [-1, 1]) for (const yy of [0, 0.07]) tur.tube(0.03, 0.34, s * 0.09, 0.42 + yy, 0.12, { ...F(C.white), rx: -0.6 });
      } else cannonTurret(tur, 0.2, 0.34, 0.42);
      top = 0.55;
      break;
    }
    case 'wall': {
      k.box(0.96, 0.34, 0.5, 0, 0.12, 0, F(C.concrete));
      k.box(1.0, 0.05, 0.54, 0, 0.31, 0, F(C.concreteDark));
      k.box(0.96, 0.04, 0.51, 0, 0.2, 0, T(0.85));
      top = 0.35;
      break;
    }
    case 'radar': {
      k.box(0.6, 0.26, 0.5, -0.1, 0.16, 0.1, T());
      k.box(0.62, 0.03, 0.52, -0.1, 0.3, 0.1, F(C.roof));
      windows(0.5, 0.22, 0.355, 4);
      k.box(0.06, 0.4, 0.06, 0.25, 0.34, -0.25, F(C.metal));
      const dish = new Kit();
      const g = new THREE.SphereGeometry(0.26, 18, 8, 0, Math.PI * 2, 0, Math.PI / 3);
      g.rotateX(Math.PI / 2 - 0.5);
      dish.add(g, 0, 0, 0.05, F(C.white));
      dish.cyl(0.015, 0.015, 0.2, 0, 0.06, 0.12, { ...F(C.gun), rx: Math.PI / 2 - 0.5 }, 6);
      dish.box(0.1, 0.08, 0.1, 0, -0.04, 0, F(C.metal));
      rotor = dish.build().fixed;
      rotorAt = [0.25, 0.58, -0.25];
      top = 0.85;
      break;
    }
    case 'silo': {
      for (const [x, z] of [[-0.2, -0.2], [0.2, -0.2], [-0.2, 0.2], [0.2, 0.2]]) {
        k.cyl(0.16, 0.16, 0.34, x, 0.2, z, F(C.concrete), 16);
        k.dome(0.16, x, 0.37, z, T(0.9), 0.5);
      }
      k.box(0.06, 0.04, 0.5, 0, 0.42, 0, F(C.metal));
      top = 0.47;
      break;
    }
    case 'superweapon': {
      k.box(0.86, 0.18, 0.86, 0, 0.11, 0, T(0.85));
      k.box(0.9, 0.03, 0.9, 0, 0.21, 0, F(C.roof));
      k.cyl(0.24, 0.3, 0.35, 0, 0.38, 0, F(C.concrete), 16);
      k.dome(0.24, 0, 0.555, 0, T(), 0.9);
      for (let i = 0; i < 4; i++) { const ang = (i / 4) * Math.PI * 2 + Math.PI / 4; k.box(0.05, 0.6, 0.05, Math.sin(ang) * 0.36, 0.5, Math.cos(ang) * 0.36, F(C.metal)); k.sphere(0.04, Math.sin(ang) * 0.36, 0.82, Math.cos(ang) * 0.36, F(C.glow)); }
      k.cyl(0.02, 0.04, 0.4, 0, 0.9, 0, F(C.metal), 8);
      k.sphere(0.06, 0, 1.12, 0, F(C.glow));
      top = 1.15;
      break;
    }
    case 'repair': {
      k.box(0.9, 0.05, 0.9, 0, 0.03, 0, F(C.concreteDark, 0.85));
      for (let i = 0; i < 8; i++) k.box(0.12, 0.052, 0.04, -0.4 + i * 0.115, 0.035, 0.43, F(C.hazard, 0.85));
      for (const s of [-1, 1]) { k.box(0.06, 0.45, 0.06, s * 0.38, 0.25, -0.38, T()); k.box(0.3, 0.05, 0.05, s * 0.25, 0.46, -0.38, T(0.85)); k.box(0.03, 0.12, 0.03, s * 0.12, 0.38, -0.38, F(C.gun)); }
      k.cyl(0.035, 0.035, 0.04, 0, 0.065, 0, F(C.light), 10);
      top = 0.5;
      break;
    }
    case 'tech': default: {
      k.box(0.7, 0.34, 0.6, -0.05, 0.2, 0, T());
      k.box(0.72, 0.03, 0.62, -0.05, 0.38, 0, F(C.roof));
      windows(0.6, 0.3, 0.305, 5);
      windows(0.6, 0.18, 0.305, 5);
      k.dome(0.16, 0.12, 0.395, -0.08, F(C.glass, 0.85));
      k.cyl(0.008, 0.008, 0.35, -0.28, 0.56, -0.18, F(C.gun), 4);
      k.box(0.14, 0.06, 0.14, -0.22, 0.42, 0.12, F(C.metal));
      top = 0.75;
    }
  }
  const b = k.build(), t = tur.build();
  return { team: b.team, fixed: b.fixed, turretTeam: t.team, turretFixed: t.fixed, rotor, rotorAt, top };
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
