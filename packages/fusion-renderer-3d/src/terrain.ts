// F3D landscape: the presented relief, colouring and scenery of a map.
//
// Presentation only, and pure (no WebGL), so it is unit-tested directly. The
// simulation's map stays authoritative: water is always below the water
// surface, every land cell keeps its elevation level, rock and cliff cells
// stand above the land around them, and forests are drawn only where the map
// has tree terrain. What this adds is shape: land rises gently away from
// rivers and lakes so they sit in valleys, lakes deepen towards their middle,
// rock masses rise into ridged peaks, and colours blend smoothly with
// shorelines and steep slopes picked out.
import type { Game } from '../../fusion/src/game.js';
import { LEVEL_HEIGHT, ROCK_HEIGHT, WATER_HEIGHT, WATER_SURFACE, type MapViewV1 } from '../../fusion-view/src/index.js';

/** Vertices per cell edge. */
export const SUB = 2;

export type CellClass = 'land' | 'water' | 'rock' | 'forest' | 'rough';

export interface Scenery {
  kind: 'conifer' | 'broadleaf' | 'boulder' | 'shrub';
  x: number; z: number; y: number;
  scale: number; yaw: number;
  /** Colour variation in [-1, 1]. */
  tint: number;
}

export interface Landscape {
  /** Vertex grid size: ((w + 2·margin) · SUB + 1) by ((h + 2·margin) · SUB + 1). */
  vw: number; vh: number;
  /** Cells of surrounding world on each side; map cell (0, 0) starts at vertex (margin · SUB, margin · SUB). */
  margin: number;
  heights: Float32Array;
  /** Linear RGB per vertex. */
  colors: Float32Array;
  /** Per cell of the extended grid. */
  classes: CellClass[];
  /** Map-relative positions; items in the margin have coordinates outside the map. */
  scenery: Scenery[];
}

const TREE = /tree|forest|wood|jungle|palm|grove/i;

/** Deterministic hash of integers to [0, 1). */
export function hash01(a: number, b: number, c = 0): number {
  let h = Math.imul(a | 0, 374761393) ^ Math.imul(b | 0, 668265263) ^ Math.imul(c | 0, 2147483647);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/** Smooth value noise in [0, 1]. */
function noise(x: number, y: number, seed: number): number {
  const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
  const u = fx * fx * (3 - 2 * fx), v = fy * fy * (3 - 2 * fy);
  const a = hash01(x0, y0, seed), b = hash01(x0 + 1, y0, seed), c = hash01(x0, y0 + 1, seed), d = hash01(x0 + 1, y0 + 1, seed);
  return (a * (1 - u) + b * u) * (1 - v) + (c * (1 - u) + d * u) * v;
}

function fbm(x: number, y: number, seed: number, octaves = 4): number {
  let sum = 0, amp = 0.5, f = 1, norm = 0;
  for (let o = 0; o < octaves; o++) { sum += amp * noise(x * f, y * f, seed + o * 17); norm += amp; amp *= 0.5; f *= 2; }
  return sum / norm;
}

/** Ridged noise: sharp crests, in [0, 1]. */
function ridged(x: number, y: number, seed: number): number {
  let sum = 0, amp = 0.55, f = 1, norm = 0;
  for (let o = 0; o < 4; o++) { const n = 1 - Math.abs(noise(x * f, y * f, seed + o * 31) * 2 - 1); sum += amp * n * n; norm += amp; amp *= 0.5; f *= 2.1; }
  return sum / norm;
}

/** Breadth-first distance (in cells, 4-neighbour) from every cell to the nearest cell where `source` holds. */
function distanceTo(w: number, h: number, source: (i: number) => boolean, cap: number): Float32Array {
  const d = new Float32Array(w * h).fill(cap);
  const q = new Int32Array(w * h);
  let head = 0, tail = 0;
  for (let i = 0; i < w * h; i++) if (source(i)) { d[i] = 0; q[tail++] = i; }
  while (head < tail) {
    const i = q[head++], x = i % w, y = (i - x) / w, nd = d[i] + 1;
    if (nd >= cap) continue;
    if (x > 0 && d[i - 1] > nd) { d[i - 1] = nd; q[tail++] = i - 1; }
    if (x < w - 1 && d[i + 1] > nd) { d[i + 1] = nd; q[tail++] = i + 1; }
    if (y > 0 && d[i - w] > nd) { d[i - w] = nd; q[tail++] = i - w; }
    if (y < h - 1 && d[i + w] > nd) { d[i + w] = nd; q[tail++] = i + w; }
  }
  return d;
}

const smooth = (a: number, b: number, x: number) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const srgbToLinear = (c: number) => { const s = c / 255; return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };

export function classify(game: Game): CellClass[] {
  const { w, h } = game.map;
  const out: CellClass[] = new Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const t = game.pack.terrains[game.map.terrain[i]];
    if (t.water) out[i] = 'water';
    else if (TREE.test(t.id) || TREE.test(t.name)) out[i] = 'forest';
    else if (!t.foot && !t.vehicle) out[i] = 'rock';
    else if (!t.vehicle) out[i] = 'rough';
    else out[i] = 'land';
  }
  return out;
}

export interface LandscapeOptions {
  /** Cells of surrounding world drawn past each map edge (seamless world). */
  margin?: number;
  /** Terrain index of a cell outside the map, in map-relative cells. Required with a margin. */
  terrainAt?: (x: number, y: number) => number;
  /** World origin of this map, so noise is continuous across neighbouring maps. */
  ox?: number; oy?: number;
  /** Darken the margin by up to this fraction, to mark a bounded map's edge (0 in a seamless world). */
  edgeDim?: number;
}

function classOf(t: { id: string; name: string; water?: boolean; foot: boolean; vehicle: boolean }): CellClass {
  if (t.water) return 'water';
  if (TREE.test(t.id) || TREE.test(t.name)) return 'forest';
  if (!t.foot && !t.vehicle) return 'rock';
  if (!t.vehicle) return 'rough';
  return 'land';
}

export function buildLandscape(game: Game, mv: MapViewV1, seed = 1, opts: LandscapeOptions = {}): Landscape {
  const { w, h } = mv;
  const M = opts.terrainAt ? Math.max(0, opts.margin ?? 0) : 0;
  const ox = opts.ox ?? 0, oy = opts.oy ?? 0, edgeDim = M ? opts.edgeDim ?? 0 : 0;
  const W = w + 2 * M, H = h + 2 * M;
  const inner = classify(game);
  const lv = game.map.height;
  const deck = game.map.deck;
  const terrains = game.pack.terrains;

  // Extended grid: the map plus its margin of surrounding world.
  const classes: CellClass[] = new Array(W * H);
  const cellCol = new Float32Array(W * H * 3);
  const level = new Float32Array(W * H);
  const onDeck = new Uint8Array(W * H);
  const inMap = (X: number, Y: number) => X >= M && Y >= M && X < M + w && Y < M + h;
  for (let Y = 0; Y < H; Y++) for (let X = 0; X < W; X++) {
    const I = Y * W + X;
    if (inMap(X, Y)) {
      const i = (Y - M) * w + (X - M);
      classes[I] = inner[i];
      for (let c = 0; c < 3; c++) cellCol[I * 3 + c] = srgbToLinear(mv.colors[i * 3 + c]);
      level[I] = lv && !deck?.[i] ? lv[i] * LEVEL_HEIGHT : 0;
      onDeck[I] = deck?.[i] ? 1 : 0;
    } else {
      const t = terrains[opts.terrainAt!(X - M, Y - M)] ?? terrains[0];
      classes[I] = classOf(t);
      const mixT = hash01(X - M + ox, Y - M + oy, 5) * 0.55;
      const a = parseInt(t.color.slice(1), 16), b = parseInt((t.color2 ?? t.color).slice(1), 16);
      for (let c = 0; c < 3; c++) {
        const sh = 16 - c * 8;
        cellCol[I * 3 + c] = srgbToLinear(((a >> sh) & 255) * (1 - mixT) + ((b >> sh) & 255) * mixT);
      }
    }
  }
  const isWater = (I: number) => classes[I] === 'water' && !onDeck[I];
  const dWater = distanceTo(W, H, isWater, 12);
  const dLand = distanceTo(W, H, I => !isWater(I), 8);
  const dOpen = distanceTo(W, H, I => classes[I] !== 'rock', 8);
  // Land-ness blurred over 3x3 cells: the shoreline follows a smooth contour, not the grid.
  const landness = new Float32Array(W * H), rockness = new Float32Array(W * H);
  for (let Y = 0; Y < H; Y++) for (let X = 0; X < W; X++) {
    let s = 0, n = 0, r = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const x = X + dx, y = Y + dy;
      if (x < 0 || y < 0 || x >= W || y >= H) continue;
      const wt = dx === 0 && dy === 0 ? 4 : dx === 0 || dy === 0 ? 2 : 1;
      s += (isWater(y * W + x) ? 0 : 1) * wt; n += wt;
      r += (classes[y * W + x] === 'rock' ? 1 : 0) * wt;
    }
    landness[Y * W + X] = s / n;
    rockness[Y * W + X] = r / n;
  }

  // Cell-centre heights, as land and as water, so a shore vertex can blend between them.
  const landH = new Float32Array(W * H), waterH = new Float32Array(W * H), rockH = new Float32Array(W * H);
  for (let Y = 0; Y < H; Y++) for (let X = 0; X < W; X++) {
    const I = Y * W + X;
    const gx = X - M + ox, gy = Y - M + oy;
    // Deeper towards the middle of a lake or a wide river.
    waterH[I] = WATER_HEIGHT - 0.12 - 0.5 * smooth(1, 6, dLand[I]) - 0.08 * fbm(gx * 0.3, gy * 0.3, seed + 3);
    // Rock masses rise into ridged crests, higher the further in from their edge.
    const crest = ridged(gx * 0.13, gy * 0.13, seed + 7);
    rockH[I] = ROCK_HEIGHT + level[I] + 0.3 * crest + smooth(0, 4, dOpen[I]) * (0.5 + 1.7 * crest) + 0.14 * fbm(gx * 0.5, gy * 0.5, seed + 9);
    if (isWater(I)) {
      landH[I] = WATER_SURFACE + 0.04;
    } else {
      // Land rises gently away from water, so rivers and lakes sit in valleys.
      const valley = 0.55 * smooth(1, 10, dWater[I]) * (0.6 + 0.8 * fbm(gx * 0.06, gy * 0.06, seed + 11));
      const roll = 0.1 * (fbm(gx * 0.18, gy * 0.18, seed + 13) - 0.5);
      landH[I] = level[I] + valley + roll + (classes[I] === 'rough' ? 0.05 : 0);
    }
    if (onDeck[I]) waterH[I] = WATER_HEIGHT;
  }

  const vw = W * SUB + 1, vh = H * SUB + 1;
  const heights = new Float32Array(vw * vh);
  const colors = new Float32Array(vw * vh * 3);
  const rockMix = new Float32Array(vw * vh);
  const cellAt = (cx: number, cy: number) => Math.max(0, Math.min(W - 1, cx)) + Math.max(0, Math.min(H - 1, cy)) * W;
  for (let vy = 0; vy < vh; vy++) for (let vx = 0; vx < vw; vx++) {
    // Bilinear over cell centres: steps become slopes, plateaus stay level.
    const px = vx / SUB - 0.5, py = vy / SUB - 0.5;
    const x0 = Math.floor(px), y0 = Math.floor(py), fx = px - x0, fy = py - y0;
    const a = cellAt(x0, y0), b = cellAt(x0 + 1, y0), c = cellAt(x0, y0 + 1), d = cellAt(x0 + 1, y0 + 1);
    const wa = (1 - fx) * (1 - fy), wb = fx * (1 - fy), wc = (1 - fx) * fy, wd = fx * fy;
    const bl = (f: Float32Array) => f[a] * wa + f[b] * wb + f[c] * wc + f[d] * wd;
    const gx = vx / SUB - M + ox, gy = vy / SUB - M + oy;
    const L = bl(landness) + 0.3 * (fbm(gx * 0.55, gy * 0.55, seed + 41, 3) - 0.5);
    const t = smooth(0.38, 0.62, L);
    const k = vy * vw + vx;
    // Rock follows its own noisy contour too, so ridges have no grid steps.
    const R = bl(rockness) + 0.35 * (fbm(gx * 0.45, gy * 0.45, seed + 43, 3) - 0.5);
    const tr = smooth(0.3, 0.62, R);
    rockMix[k] = tr;
    heights[k] = bl(waterH) * (1 - t) + (bl(landH) * (1 - tr) + bl(rockH) * tr) * t;
    for (let ch = 0; ch < 3; ch++) colors[k * 3 + ch] = cellCol[a * 3 + ch] * wa + cellCol[b * 3 + ch] * wb + cellCol[c * 3 + ch] * wc + cellCol[d * 3 + ch] * wd;
  }

  // Green ground (not snow, sand or concrete) takes meadow tints and shrubs.
  const grassy = (I: number) => cellCol[I * 3 + 1] > cellCol[I * 3] * 1.1 && cellCol[I * 3 + 1] > cellCol[I * 3 + 2] * 1.1;

  // Shading pass: slopes turn to rock, shorelines to sand, beds darken, fine variation.
  const rock = [0.13, 0.115, 0.095], sand = [0.42, 0.36, 0.24], bed = [0.06, 0.07, 0.06], forestFloor = [0.035, 0.07, 0.025];
  for (let vy = 0; vy < vh; vy++) for (let vx = 0; vx < vw; vx++) {
    const k = vy * vw + vx;
    const hx = heights[vy * vw + Math.min(vw - 1, vx + 1)] - heights[vy * vw + Math.max(0, vx - 1)];
    const hz = heights[Math.min(vh - 1, vy + 1) * vw + vx] - heights[Math.max(0, vy - 1) * vw + vx];
    const slope = Math.hypot(hx, hz) * SUB / 2;
    const hgt = heights[k];
    const cell = cellAt(Math.floor(vx / SUB), Math.floor(vy / SUB));
    const mix = (target: number[], t: number) => { for (let c = 0; c < 3; c++) colors[k * 3 + c] += (target[c] - colors[k * 3 + c]) * t; };
    if (classes[cell] === 'forest') mix(forestFloor, 0.45);
    if (hgt < WATER_SURFACE - 0.02) mix(bed, smooth(WATER_SURFACE, WATER_HEIGHT - 0.3, hgt));
    else if (hgt < WATER_SURFACE + 0.14 && dWater[cell] <= 2) mix(sand, 0.6 * (1 - smooth(WATER_SURFACE, WATER_SURFACE + 0.14, hgt)));
    if (hgt >= WATER_SURFACE + 0.1 && classes[cell] === 'land' && grassy(cell)) {
      // Meadows: broad patches of dry gold and lush deep green across open ground.
      const wx = vx / SUB - M + ox, wy = vy / SUB - M + oy;
      const m = fbm(wx * 0.045, wy * 0.045, seed + 51, 3);
      mix([0.2, 0.17, 0.06], smooth(0.55, 0.78, m) * 0.5);
      mix([0.03, 0.085, 0.025], smooth(0.45, 0.22, m) * 0.45);
      mix([0.14, 0.15, 0.05], smooth(0.6, 0.85, fbm(wx * 0.22, wy * 0.22, seed + 53, 2)) * 0.3);
    }
    mix(rock, Math.max(smooth(0.35, 0.9, slope) * 0.85, rockMix[k] * 0.55));
    if (rockMix[k] > 0.05) {
      // Crags: dark clefts and weathered light crests across rock faces.
      const cr = ridged((vx / SUB - M + ox) * 0.8, (vy / SUB - M + oy) * 0.8, seed + 61);
      mix([0.24, 0.22, 0.19], rockMix[k] * smooth(ROCK_HEIGHT + 0.6, ROCK_HEIGHT + 1.6, hgt) * 0.5);
      for (let c = 0; c < 3; c++) colors[k * 3 + c] *= 1 + rockMix[k] * 0.6 * (cr - 0.45);
    }
    if (hgt > ROCK_HEIGHT + 1.3) mix([0.55, 0.56, 0.58], smooth(ROCK_HEIGHT + 1.3, ROCK_HEIGHT + 2.1, hgt) * 0.6);
    let n = 0.86 + 0.28 * fbm((vx / SUB - M + ox) * 0.7, (vy / SUB - M + oy) * 0.7, seed + 21, 3);
    if (edgeDim) {
      const mx = vx / SUB - M, my = vy / SUB - M;
      const out = Math.max(-mx, mx - w, -my, my - h, 0);
      n *= 1 - edgeDim * smooth(0, 6, out);
    }
    for (let c = 0; c < 3; c++) colors[k * 3 + c] *= n;
  }

  // Scenery: forests on tree cells, boulders on rough ground, a few shrubs on open land.
  const scenery: Scenery[] = [];
  const groundAt = (x: number, z: number) => {
    const fx = Math.max(0, Math.min(vw - 1.001, (x + M) * SUB)), fz = Math.max(0, Math.min(vh - 1.001, (z + M) * SUB));
    const x0 = Math.floor(fx), z0 = Math.floor(fz), tx = fx - x0, tz = fz - z0;
    const i = z0 * vw + x0;
    return (heights[i] * (1 - tx) + heights[i + 1] * tx) * (1 - tz) + (heights[i + vw] * (1 - tx) + heights[i + vw + 1] * tx) * tz;
  };
  for (let Y = 0; Y < H; Y++) for (let X = 0; X < W; X++) {
    const I = Y * W + X, x = X - M, y = Y - M;
    const cls = classes[I];
    const gx = x + ox, gy = y + oy;
    const put = (kind: Scenery['kind'], n: number, spread: number, s0: number, s1: number) => {
      for (let k = 0; k < n; k++) {
        const jx = hash01(gx, gy, k * 3 + 1), jz = hash01(gx, gy, k * 3 + 2), js = hash01(gx, gy, k * 3 + 3);
        const sx = x + 0.5 + (jx - 0.5) * spread, sz = y + 0.5 + (jz - 0.5) * spread;
        scenery.push({ kind, x: sx, z: sz, y: groundAt(sx, sz), scale: s0 + (s1 - s0) * js, yaw: jx * Math.PI * 2, tint: jz * 2 - 1 });
      }
    };
    if (cls === 'forest') put(fbm(gx * 0.08, gy * 0.08, seed + 31) > 0.5 ? 'conifer' : 'broadleaf', 3, 0.85, 0.75, 1.25);
    else if (cls === 'rough') put('boulder', 2, 0.8, 0.5, 1.1);
    else if (cls === 'land' && grassy(I) && hash01(gx, gy, 99) < 0.035) {
      const i = inMap(X, Y) ? y * w + x : -1;
      if (i < 0 || (!game.map.concrete[i] && !mv.resources[i])) put('shrub', 2, 0.7, 0.6, 1.1);
    }
  }
  return { vw, vh, margin: M, heights, colors, classes, scenery };
}
