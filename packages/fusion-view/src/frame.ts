// F3D ENG-006: the immutable simulation-to-view contract.
//
// A renderer receives a RenderFrameV1 — freshly derived plain values, never a
// reference into Game, Entity, typed-array map buffers or player state. Nothing
// a renderer does with a frame (sorting, mutating, holding it across ticks) can
// reach the deterministic simulation, and building a frame never mutates the
// game (covered by tests/unit/fusion-view.test.ts against the per-tick checksum).
//
// Visibility: this frame is built from the locally replicated full simulation,
// so it is tagged `legacy-full-sim`. It applies the same reveal rules the 2D
// renderer applies (enemy units only where the viewer currently sees them,
// structures where explored, disguised enemies hidden), but it is not the
// secure server-filtered projection of ENG-039 and must never claim to be.
import { LEPTONS } from '../../fusion/src/core.js';
import { playerColor } from '../../fusion/src/colors.js';
import type { Entity, Game } from '../../fusion/src/game.js';
import type { UnitKind } from '../../fusion/src/rules.js';
import { BRIDGE_V1, type SpanCondition, spanCondition } from '../../fusion/src/bridges.js';

export type Relation = 'own' | 'ally' | 'enemy' | 'neutral';
export type Layer = 'ground' | 'water' | 'air';

export interface EntityViewV1 {
  /** Simulation entity id: stable for the entity's lifetime in this session. */
  readonly id: number;
  readonly type: string;
  readonly kind: 'unit' | 'structure';
  /** Units only. */
  readonly unitKind: UnitKind | null;
  readonly owner: number;
  readonly relation: Relation;
  /** Owner colour as #rrggbb (neutral grey for unowned). */
  readonly color: string;
  /** Current and previous-tick position in fractional cells (interpolate between). */
  readonly x: number;
  readonly y: number;
  readonly px: number;
  readonly py: number;
  /** Structure footprint origin and size in cells (units: their cell, 1x1). */
  readonly cx: number;
  readonly cy: number;
  readonly w: number;
  readonly h: number;
  /** Hull and turret facing, 0..255 clockwise from north. */
  readonly facing: number;
  readonly turret: number;
  readonly hpFrac: number;
  readonly layer: Layer;
  /** Height above the ground surface in cells (aircraft). */
  readonly altitude: number;
  readonly hasWeapon: boolean;
  readonly harvester: boolean;
  readonly rank: number;
  /** Tick the entity was created, for spawn/placement presentation. */
  readonly born: number;
  /** Ground unit standing on an intact bridge deck (drawn at deck height). */
  readonly onDeck: boolean;
  /** Ticks since this entity last fired its weapon (presentation: recoil, muzzle flash); -1 when not recently. */
  readonly fired: number;
  /** Has a target it is engaging (presentation: aiming pose). */
  readonly attacking: boolean;
  readonly tags: readonly string[];
}

export interface BridgeViewV1 {
  readonly id: number;
  readonly axis: 'x' | 'y';
  /** Deck surface height in cells. */
  readonly deckHeight: number;
  readonly spans: readonly { readonly cells: readonly number[]; readonly condition: SpanCondition; readonly hpFrac: number }[];
  readonly huts: readonly number[];
  readonly ends: readonly number[];
  /** Repair job progress 0..1, shown only while the viewer can see a hut. */
  readonly job: { readonly progress: number; readonly owner: number } | null;
}

export interface ProjectileViewV1 {
  readonly id: number;
  readonly x: number;
  readonly y: number;
  readonly tx: number;
  readonly ty: number;
  readonly owner: number;
}

export interface EffectViewV1 {
  readonly kind: string;
  readonly x: number;
  readonly y: number;
  readonly x2: number;
  readonly y2: number;
  /** 0..1 through the effect's lifetime. */
  readonly t: number;
  readonly color: string | null;
}

export interface RenderFrameV1 {
  readonly schemaVersion: 1;
  readonly tick: number;
  /** The simulation checksum at this tick (desync diagnostics, never authority). */
  readonly digest: number;
  readonly visibilityMode: 'legacy-full-sim';
  readonly viewer: number;
  /** Bumped whenever terrain-affecting map state the view shows has changed. */
  readonly mapRevision: number;
  readonly entities: readonly EntityViewV1[];
  readonly projectiles: readonly ProjectileViewV1[];
  readonly effects: readonly EffectViewV1[];
  /** F3D bridges (live state; the renderer keeps last-known state under fog). */
  readonly bridges: readonly BridgeViewV1[];
  /** Per cell: 0 unexplored, 1 explored (fogged), 2 visible. Null = no fog (observer). */
  readonly fog: Uint8Array | null;
}

/** Static-ish ground description, rebuilt only when mapRevision changes. */
export interface MapViewV1 {
  readonly w: number;
  readonly h: number;
  /**
   * View heights in cells. These encode only what the rules make true: open
   * water below the shore, impassable rock above the ground, and the map's
   * authoritative elevation levels (ENG-019) where it has them. Maps without
   * elevation stay level — the view invents no height advantage.
   */
  readonly heights: Float32Array;
  /** RGB per cell. */
  readonly colors: Uint8Array;
  readonly water: Uint8Array;
  readonly blocked: Uint8Array;
  /** Resource density per cell 0..3 and its RGB. */
  readonly resources: Uint8Array;
  readonly resourceColors: Uint8Array;
}

export const WATER_HEIGHT = -0.32;
export const ROCK_HEIGHT = 0.7;
export const WATER_SURFACE = -0.12;
/** View height of one authoritative elevation level, in cells. */
export const LEVEL_HEIGHT = 0.7;
/** A bridge deck stands this far above its banks' level. */
export const DECK_LIFT = 0.28;

export function deckHeightFor(level: number): number { return level * LEVEL_HEIGHT + DECK_LIFT; }

const NEUTRAL = '#a8a8a0';

export function hexRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  const v = h.length === 3 ? h.split('').map(c => c + c).join('') : h.padEnd(6, '0');
  const n = parseInt(v.slice(0, 6), 16);
  return Number.isFinite(n) ? [(n >> 16) & 255, (n >> 8) & 255, n & 255] : [128, 128, 128];
}

/** Cheap revision for the parts of the map the ground view shows. */
export function mapRevision(game: Game): number {
  const m = game.map;
  let h = 2166136261 >>> 0;
  for (let i = 0; i < m.w * m.h; i++) {
    const res = m.res[i] === 0 ? 0 : 1 + Math.min(2, Math.floor((m.res[i] * 3) / Math.max(1, m.resCap[i] || 1)));
    h = Math.imul(h ^ (m.terrain[i] * 7 + res * 131 + m.resKind[i] * 17 + m.concrete[i]), 16777619) >>> 0;
  }
  return h;
}

export function buildMapView(game: Game): MapViewV1 {
  const { w, h } = game.map;
  const n = w * h;
  const heights = new Float32Array(n);
  const colors = new Uint8Array(n * 3);
  const water = new Uint8Array(n);
  const blocked = new Uint8Array(n);
  const resources = new Uint8Array(n);
  const resourceColors = new Uint8Array(n * 3);
  const terr = game.pack.terrains.map(t => ({ a: hexRgb(t.color), b: hexRgb(t.color2), t }));
  const resCol = game.pack.resources.map(r => hexRgb(r.color));
  for (let i = 0; i < n; i++) {
    const { a, b, t } = terr[game.map.terrain[i]];
    const mix = (game.map.decor[i] & 255) / 255 * 0.55;
    for (let k = 0; k < 3; k++) colors[i * 3 + k] = Math.round(a[k] * (1 - mix) + b[k] * mix);
    if (game.map.concrete[i]) for (let k = 0; k < 3; k++) colors[i * 3 + k] = Math.round(colors[i * 3 + k] * 0.4 + 150 * 0.6);
    const lv = game.map.height && !game.map.deck?.[i] ? game.map.height[i] * LEVEL_HEIGHT : 0;
    if (t.water) { water[i] = 1; heights[i] = WATER_HEIGHT; }
    else if (!t.foot && !t.vehicle) { blocked[i] = 1; heights[i] = ROCK_HEIGHT + lv; }
    else heights[i] = lv;
    const kind = game.map.resKind[i];
    if (kind && game.map.res[i] > 0) {
      const cap = Math.max(1, game.map.resCap[i] || game.map.res[i]);
      resources[i] = 1 + Math.min(2, Math.floor((game.map.res[i] * 3) / (cap + 1)));
      const c = resCol[kind - 1] ?? [200, 200, 80];
      resourceColors.set(c, i * 3);
    }
  }
  // Cliff faces read as rock: any cell beside a drop of two or more levels (a
  // real movement barrier) is tinted, so impassable edges are visible.
  const lv = game.map.height;
  if (lv) for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (game.map.deck?.[i] || water[i]) continue;
    let cliff = false;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
      const j = ny * w + nx;
      if (!water[j] && !game.map.deck?.[j] && Math.abs(lv[j] - lv[i]) >= 2) { cliff = true; break; }
    }
    if (cliff) { colors[i * 3] = Math.round(colors[i * 3] * 0.35 + 96 * 0.65); colors[i * 3 + 1] = Math.round(colors[i * 3 + 1] * 0.35 + 84 * 0.65); colors[i * 3 + 2] = Math.round(colors[i * 3 + 2] * 0.35 + 70 * 0.65); }
  }
  return { w, h, heights, colors, water, blocked, resources, resourceColors };
}

function relationOf(game: Game, viewer: number, owner: number): Relation {
  if (owner < 0 || !game.players[owner]) return 'neutral';
  if (owner === viewer) return 'own';
  return game.isEnemy(viewer, owner) ? 'enemy' : 'ally';
}

/** Is this entity shown to `viewer` under the legacy reveal rules? */
export function revealedTo(game: Game, viewer: number, e: Entity): boolean {
  if (e.hp <= 0 || e.carriedBy) return false;
  const p = game.players[viewer];
  if (!p || e.owner === viewer) return true;
  const cell = game.cellOf(e);
  if (e.kind === 'structure') return !!p.explored[game.cellIndex(e.cx, e.cy)] || !!p.explored[cell];
  if (!p.visible[cell]) return false;
  // Allied units are shared; a disguised enemy stays hidden (the 2D view draws a decoy).
  return !(e.disguised && game.isEnemy(viewer, e.owner));
}

/** The intact deck span an entity stands on, if any. */
function deckOf(game: Game, e: Entity): number {
  const d = game.map.deck?.[game.cellOf(e)] ?? 0;
  return d && game.map.spanUp![d - 1] ? d : 0;
}

export interface FrameOptions {
  /** Observer: no fog, everything revealed. */
  observer?: boolean;
}

export function buildRenderFrame(game: Game, viewer: number, opts: FrameOptions = {}): RenderFrameV1 {
  const entities: EntityViewV1[] = [];
  const observer = !!opts.observer || !game.players[viewer];
  for (const e of game.entities.values()) {
    if (observer ? e.hp <= 0 || !!e.carriedBy : !revealedTo(game, viewer, e)) continue;
    const unit = e.kind === 'unit' ? game.pack.units[e.type] : undefined;
    const sdef = e.kind === 'structure' ? game.pack.structures[e.type] : undefined;
    const unitKind = unit?.kind ?? null;
    let altitude = 0;
    if (unitKind === 'aircraft') {
      const pad = e.order === 'rearm' && e.x === e.px && e.y === e.py;
      altitude = (unit!.altitude ?? 1.5) * (pad ? 0.25 : 1);
    }
    const tags: string[] = [];
    if (e.deployed) tags.push('deployed');
    if (e.disguised) tags.push('disguised');
    if (e.repairing) tags.push('repairing');
    if (e.c4At) tags.push('charged');
    if (e.cargo > 0) tags.push('laden');
    if (e.hstate === 'gather') tags.push('harvesting');
    const wid = unit?.weapon ?? sdef?.weapon;
    const rof = wid ? game.pack.weapons[wid]?.rof ?? 0 : 0;
    const fired = rof > 0 && e.cooldown > 0 ? rof - e.cooldown : -1;
    entities.push(Object.freeze({
      id: e.id, type: e.type, kind: e.kind, unitKind,
      owner: e.owner, relation: observer ? (e.owner < 0 ? 'neutral' : 'enemy') : relationOf(game, viewer, e.owner),
      color: game.players[e.owner] ? playerColor(game, e.owner) : NEUTRAL,
      x: e.x / LEPTONS, y: e.y / LEPTONS, px: e.px / LEPTONS, py: e.py / LEPTONS,
      cx: e.kind === 'structure' ? e.cx : Math.floor(e.x / LEPTONS),
      cy: e.kind === 'structure' ? e.cy : Math.floor(e.y / LEPTONS),
      w: e.kind === 'structure' ? e.w : 1, h: e.kind === 'structure' ? e.h : 1,
      facing: e.facing & 255, turret: e.turret & 255,
      hpFrac: e.maxHp > 0 ? Math.max(0, Math.min(1, e.hp / e.maxHp)) : 1,
      layer: unitKind === 'aircraft' ? 'air' : unitKind === 'naval' ? 'water' : 'ground',
      altitude,
      hasWeapon: !!(unit?.weapon ?? sdef?.weapon),
      harvester: !!unit?.harvester,
      rank: e.rank, born: e.born,
      onDeck: !!deckOf(game, e) && unitKind !== 'aircraft' && unitKind !== 'naval',
      fired, attacking: !!e.target,
      tags: Object.freeze(tags),
    }));
  }
  const pl = game.players[viewer];
  const projectiles: ProjectileViewV1[] = [];
  for (const p of game.projectiles) {
    const cell = game.cellIndex(Math.floor(p.x / LEPTONS), Math.floor(p.y / LEPTONS));
    if (!observer && pl && !pl.visible[cell]) continue;
    projectiles.push(Object.freeze({ id: p.id, x: p.x / LEPTONS, y: p.y / LEPTONS, tx: p.tx / LEPTONS, ty: p.ty / LEPTONS, owner: p.owner }));
  }
  const effects: EffectViewV1[] = [];
  for (const fx of game.effects) {
    const age = game.tick - fx.tick;
    if (age < 0 || age > fx.dur) continue;
    const cell = game.cellIndex(Math.max(0, Math.min(game.map.w - 1, Math.floor(fx.x / LEPTONS))), Math.max(0, Math.min(game.map.h - 1, Math.floor(fx.y / LEPTONS))));
    if (!observer && pl && !pl.visible[cell]) continue;
    effects.push(Object.freeze({
      kind: fx.kind, x: fx.x / LEPTONS, y: fx.y / LEPTONS, x2: fx.x2 / LEPTONS, y2: fx.y2 / LEPTONS,
      t: fx.dur > 0 ? age / fx.dur : 1, color: fx.color ?? null,
    }));
  }
  const bridges: BridgeViewV1[] = [];
  for (const layout of game.map.bridges ?? []) {
    const st = game.bridges[layout.id];
    if (!st) continue;
    // A player always follows their own repair job; others only while they can see a hut.
    const seesHut = observer || !pl || st.job?.owner === viewer || layout.huts.some(h => pl.visible[h]);
    bridges.push(Object.freeze({
      id: layout.id, axis: layout.axis, deckHeight: deckHeightFor(layout.level),
      spans: Object.freeze(layout.spans.map((sp, k) => Object.freeze({
        cells: Object.freeze([...sp.cells]), condition: spanCondition(st, k), hpFrac: Math.max(0, st.spans[k]) / BRIDGE_V1.spanHp,
      }))),
      huts: Object.freeze([...layout.huts]), ends: Object.freeze([...layout.ends]),
      job: st.job && seesHut ? Object.freeze({
        progress: Math.max(0, Math.min(1, (game.tick - st.job.startTick) / Math.max(1, st.job.endTick - st.job.startTick))), owner: st.job.owner,
      }) : null,
    }));
  }
  let fog: Uint8Array | null = null;
  if (!observer && pl) {
    fog = new Uint8Array(game.map.w * game.map.h);
    for (let i = 0; i < fog.length; i++) fog[i] = pl.visible[i] ? 2 : pl.explored[i] ? 1 : 0;
  }
  return Object.freeze({
    schemaVersion: 1, tick: game.tick, digest: game.checksum(), visibilityMode: 'legacy-full-sim',
    viewer, mapRevision: mapRevision(game),
    entities: Object.freeze(entities), projectiles: Object.freeze(projectiles), effects: Object.freeze(effects),
    bridges: Object.freeze(bridges), fog,
  } as const);
}
