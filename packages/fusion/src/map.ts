import { MapPreset, MoveClass, RulePack } from './rules.js';

export interface MapData {
  w: number;
  h: number;
  /** Index into pack.terrains. */
  terrain: Uint8Array;
  /** Resource units in each cell. */
  res: Uint16Array;
  /** 0 = none, otherwise index + 1 into pack.resources. */
  resKind: Uint8Array;
  /** The resource a cell held when the map was made (0 = none), and how much: fields grow back to this. */
  resHome: Uint8Array;
  resCap: Uint16Array;
  /** Dune concrete under the cell. */
  concrete: Uint8Array;
  /** Id of the blocking structure occupying the cell, 0 if none. */
  occupied: Int32Array;
  /** Decorative variation for the renderer, 0..255. */
  decor: Uint8Array;
  starts: { x: number; y: number }[];
  /** F3D ENG-019: elevation level per cell (absent on flat legacy maps). */
  height?: Uint8Array;
  /** F3D ENG-023: global span index + 1 for bridge deck cells, 0 elsewhere. */
  deck?: Int16Array;
  /** Per span: 1 while its deck carries ground traffic, 0 once destroyed. Mutable sim state. */
  spanUp?: Uint8Array;
  /** Infrastructure corridor (deck approaches and repair huts): never buildable. */
  corridor?: Uint8Array;
  /** Static bridge geometry, regenerated from the preset. */
  bridges?: BridgeLayout[];
}

export interface BridgeLayout {
  id: number;
  axis: 'x' | 'y';
  /** Deck height in elevation levels (the higher endpoint). */
  level: number;
  /** Spans in order along the bridge; `index` is the global span index used by `deck`. */
  spans: { index: number; cells: number[] }[];
  /** Repair hut cells, one beside each endpoint. */
  huts: number[];
  /** Land endpoint cells, for refuge and approach. */
  ends: number[];
}

/** Cells per bridge span along its length (fusion-bridge-v1). */
export const BRIDGE_SPAN_LENGTH = 4;

/** Order-independent integer noise, so generation never depends on iteration order. */
export function noise(x: number, y: number, seed: number): number {
  let h = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1) ^ Math.imul(seed | 0, 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return ((h ^ (h >>> 16)) >>> 0) & 255;
}

export function terrainIndex(pack: RulePack, id: string): number {
  const i = pack.terrains.findIndex(t => t.id === id);
  if (i < 0) throw new Error(`Unknown terrain ${id} in pack ${pack.id}`);
  return i;
}

export function resourceIndex(pack: RulePack, id: string): number {
  const i = pack.resources.findIndex(r => r.id === id);
  if (i < 0) throw new Error(`Unknown resource ${id} in pack ${pack.id}`);
  return i;
}

export function generateMap(pack: RulePack, preset: MapPreset, seed: number): MapData {
  const { width: w, height: h } = preset;
  const size = w * h;
  const map: MapData = {
    w, h,
    terrain: new Uint8Array(size).fill(terrainIndex(pack, preset.base)),
    res: new Uint16Array(size),
    resKind: new Uint8Array(size),
    resHome: new Uint8Array(size),
    resCap: new Uint16Array(size),
    concrete: new Uint8Array(size),
    occupied: new Int32Array(size),
    decor: new Uint8Array(size),
    starts: preset.starts.map(s => ({ ...s })),
  };
  const set = (x: number, y: number, t: number) => { if (x >= 0 && y >= 0 && x < w && y < h) map.terrain[y * w + x] = t; };
  const rough = preset.roughness ?? 2;

  for (const f of preset.features) {
    const t = terrainIndex(pack, f.terrain);
    if (f.shape === 'rect') {
      for (let y = f.y; y < f.y + (f.h ?? 1); y++) for (let x = f.x; x < f.x + (f.w ?? 1); x++) set(x, y, t);
    } else if (f.shape === 'circle') {
      const r = f.r ?? 3;
      for (let y = f.y - r - rough; y <= f.y + r + rough; y++) for (let x = f.x - r - rough; x <= f.x + r + rough; x++) {
        const d2 = (x - f.x) ** 2 + (y - f.y) ** 2;
        const jitter = (noise(x, y, seed) % (rough * 2 + 1)) - rough;
        const rr = r + jitter * 0.5;
        if (d2 <= rr * rr) set(x, y, t);
      }
    } else {
      // Ridge: a thick, slightly wandering line (cliffs, dune walls, rivers).
      const r = f.r ?? 1;
      const x2 = f.x2 ?? f.x, y2 = f.y2 ?? f.y;
      const steps = Math.max(Math.abs(x2 - f.x), Math.abs(y2 - f.y), 1);
      for (let i = 0; i <= steps; i++) {
        const cx = Math.round(f.x + ((x2 - f.x) * i) / steps);
        const cy = Math.round(f.y + ((y2 - f.y) * i) / steps);
        const wobble = (noise(i, steps, seed) % 3) - 1;
        for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
          if (dx * dx + dy * dy <= r * r + 1) set(cx + dx + wobble, cy + dy, t);
        }
      }
    }
  }

  for (const field of preset.fields) {
    const kind = resourceIndex(pack, field.resource);
    const def = pack.resources[kind];
    const max = field.amount ?? def.max;
    for (let y = field.y - field.r - 1; y <= field.y + field.r + 1; y++) for (let x = field.x - field.r - 1; x <= field.x + field.r + 1; x++) {
      if (x < 0 || y < 0 || x >= w || y >= h) continue;
      const i = y * w + x;
      const terrain = pack.terrains[map.terrain[i]];
      if (!terrain.vehicle || terrain.buildable && pack.mechanics.buildOn?.includes(terrain.id)) continue;
      const d = Math.sqrt((x - field.x) ** 2 + (y - field.y) ** 2);
      const edge = field.r + ((noise(x, y, seed + 7) % 3) - 1) * 0.6;
      if (d > edge) continue;
      const richness = Math.max(0.25, 1 - d / (field.r + 1));
      map.resKind[i] = kind + 1;
      map.res[i] = Math.max(1, Math.round(max * richness));
    }
  }

  // Keep start positions clear of resources so the first base always fits.
  for (const s of map.starts) for (let y = s.y - 2; y <= s.y + 4; y++) for (let x = s.x - 2; x <= s.x + 4; x++) {
    if (x >= 0 && y >= 0 && x < w && y < h) { map.res[y * w + x] = 0; map.resKind[y * w + x] = 0; }
  }
  if (preset.elevation) applyElevation(map, preset);
  if (preset.bridges?.length) layoutBridges(pack, map, preset.bridges, preset.id);
  map.resHome.set(map.resKind);
  map.resCap.set(map.res);
  for (let i = 0; i < size; i++) map.decor[i] = noise(i % w, Math.floor(i / w), seed + 13);
  return map;
}

function applyElevation(map: MapData, preset: MapPreset) {
  const { w, h } = map;
  const height = map.height = new Uint8Array(w * h);
  const raise = (x: number, y: number, lv: number) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    const i = y * w + x;
    if (lv > height[i]) height[i] = lv;
  };
  for (const m of preset.elevation!.mesas) {
    const level = Math.max(0, Math.min(3, m.level | 0));
    for (let y = m.y - m.r; y <= m.y + m.r; y++) for (let x = m.x - m.r; x <= m.x + m.r; x++) {
      if ((x - m.x) ** 2 + (y - m.y) ** 2 <= m.r * m.r) raise(x, y, level);
    }
    // Ramps: a three-cell-wide stair, one level per cell, from the rim outward.
    for (const r of m.ramps) {
      for (let k = 0; k <= level; k++) {
        const cx = m.x + r.dx * (m.r + k), cy = m.y + r.dy * (m.r + k);
        for (let s = -1; s <= 1; s++) raise(cx + (r.dx === 0 ? s : 0), cy + (r.dy === 0 ? s : 0), level - k);
      }
    }
  }
}

/** Lay `defs` onto the map: deck, spans, huts, corridor (also used by worldgen). */
export function layoutBridges(pack: RulePack, map: MapData, defs: NonNullable<MapPreset['bridges']>, label: string) {
  const { w, h } = map;
  const water = pack.terrains.findIndex(t => t.water);
  const land = pack.terrains.findIndex(t => t.vehicle && t.foot && !t.water && t.buildable);
  if (water < 0 || land < 0) throw new Error(`Pack ${pack.id} needs water and buildable land terrain for bridges`);
  map.deck = new Int16Array(w * h);
  map.corridor = new Uint8Array(w * h);
  map.bridges = [];
  const height = map.height;
  let spanIndex = 0;
  const at = (x: number, y: number) => y * w + x;
  const inside = (x: number, y: number) => x >= 0 && y >= 0 && x < w && y < h;
  for (const [id, b] of defs.entries()) {
    const axis: 'x' | 'y' = b.y1 === b.y2 ? 'x' : 'y';
    if (axis === 'y' && b.x1 !== b.x2) throw new Error(`Bridge ${id} on ${label} must be straight`);
    const width = b.width ?? 2;
    const len = axis === 'x' ? b.x2 - b.x1 : b.y2 - b.y1;
    if (len < 2) throw new Error(`Bridge ${id} on ${label} is too short`);
    // Lateral offsets across the deck, and a cell at (along, across).
    const cell = (along: number, across: number) => axis === 'x' ? [b.x1 + along, b.y1 + across] : [b.x1 + across, b.y1 + along];
    const spans: BridgeLayout['spans'] = [];
    for (let a = 1; a < len; a += BRIDGE_SPAN_LENGTH) {
      const cells: number[] = [];
      for (let k = a; k < Math.min(len, a + BRIDGE_SPAN_LENGTH); k++) for (let c = 0; c < width; c++) {
        const [x, y] = cell(k, c);
        if (!inside(x, y)) throw new Error(`Bridge ${id} on ${label} leaves the map`);
        const i = at(x, y);
        map.terrain[i] = water; // the deck spans open water; ships pass beneath
        map.res[i] = 0; map.resKind[i] = 0;
        map.deck[i] = spanIndex + 1;
        cells.push(i);
      }
      spans.push({ index: spanIndex++, cells });
    }
    const ends: number[] = [], huts: number[] = [];
    for (const along of [0, len]) {
      const out = along === 0 ? -1 : 1;
      for (let c = 0; c < width; c++) {
        for (const step of [0, out]) {
          const [x, y] = cell(along + step, c);
          if (!inside(x, y)) continue;
          const i = at(x, y);
          if (map.terrain[i] === water) map.terrain[i] = land;
          map.res[i] = 0; map.resKind[i] = 0;
          map.corridor[i] = 1;
          if (step === 0) ends.push(i);
        }
      }
      // The repair hut sits beside the endpoint, just off the deck line.
      const [hx, hy] = cell(along, -1);
      if (inside(hx, hy)) {
        const i = at(hx, hy);
        if (map.terrain[i] === water) map.terrain[i] = land;
        map.res[i] = 0; map.resKind[i] = 0;
        map.corridor[i] = 1;
        huts.push(i);
      }
    }
    // ENG-045 / ADR 016: a bridge is authored wholly inside one region. Its
    // deck, ends, approaches and huts keep off the region edge, which is where
    // cross-region departures happen; a bridge there would be a seam bridge,
    // which this world topology does not support.
    // THU-2943: a seam bridge's half may run its deck onto its own seam edge
    // (and only that edge); its bank end, approaches and hut still keep off.
    const deckCells = new Set(spans.flatMap(sp => sp.cells));
    for (const c of [...deckCells, ...ends, ...huts]) {
      const x = c % w, y = Math.floor(c / w);
      const onSeam = deckCells.has(c) && (b.seam === 'west' ? x === 0 && y >= 1 && y <= h - 2
        : b.seam === 'east' ? x === w - 1 && y >= 1 && y <= h - 2
          : b.seam === 'north' ? y === 0 && x >= 1 && x <= w - 2
            : b.seam === 'south' ? y === h - 1 && x >= 1 && x <= w - 2 : false);
      if (onSeam) continue;
      if (x < 1 || y < 1 || x > w - 2 || y > h - 2) throw new Error(`Bridge ${id} on ${label} touches the region edge: cross-region bridges are not authorable (ADR 016)`);
    }
    for (let i = 0; i < w * h; i++) {
      if (!map.corridor[i]) continue;
      const x = i % w, y = Math.floor(i / w);
      if (x < 1 || y < 1 || x > w - 2 || y > h - 2) throw new Error(`Bridge ${id} on ${label} has an approach on the region edge: cross-region bridges are not authorable (ADR 016)`);
    }
    const level = height ? Math.max(...ends.map(i => height[i])) : 0;
    // The deck is level with its banks, so traffic steps straight on and off.
    if (height) for (const s of spans) for (const i of s.cells) height[i] = level;
    map.bridges.push({ id, axis, level, spans, huts, ends });
  }
  map.spanUp = new Uint8Array(spanIndex).fill(1);
}

/** F3D ENG-019: can a ground unit step between two adjacent cells? */
export function climbable(map: MapData, a: number, b: number, kind: MoveClass): boolean {
  if (!map.height || kind === 'aircraft' || kind === 'naval') return true;
  // A deck carries traffic at the bridge level; its ends meet the banks.
  return Math.abs(map.height[a] - map.height[b]) <= 1;
}

export function inBounds(map: MapData, x: number, y: number): boolean {
  return x >= 0 && y >= 0 && x < map.w && y < map.h;
}

export function terrainPassable(pack: RulePack, map: MapData, i: number, kind: MoveClass): boolean {
  // F3D bridges: an intact deck carries foot and wheeled/tracked traffic over
  // the water below; a destroyed span carries nothing. Ships still sail under.
  const d = map.deck ? map.deck[i] : 0;
  if (d && (kind === 'infantry' || kind === 'vehicle') && map.spanUp![d - 1] === 1) return true;
  const t = pack.terrains[map.terrain[i]];
  switch (kind) {
    case 'infantry': return t.foot;
    case 'vehicle': return t.vehicle;
    case 'naval': return !!t.water;
    case 'amphibious': return t.vehicle || !!t.water;
    case 'aircraft': return true;
  }
}

/** Aircraft fly over buildings; everything else needs a free cell. */
export function passable(pack: RulePack, map: MapData, i: number, kind: MoveClass): boolean {
  return (kind === 'aircraft' || map.occupied[i] === 0) && terrainPassable(pack, map, i, kind);
}

/** Cells of open water (shipyards, naval spawn points). */
export function isWater(pack: RulePack, map: MapData, i: number): boolean {
  return !!pack.terrains[map.terrain[i]].water;
}

/** Terrain suitability for a structure cell, ignoring other structures and units. */
export function buildableTerrain(pack: RulePack, map: MapData, i: number): boolean {
  const t = pack.terrains[map.terrain[i]];
  if (!t.buildable) return false;
  if (pack.mechanics.buildOn && !pack.mechanics.buildOn.includes(t.id)) return false;
  return map.resKind[i] === 0;
}
