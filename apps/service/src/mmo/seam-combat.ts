// THU-2943 seamless world, stage 5: combat across region borders.
//
// Every entity has exactly one authority, its own region. A shot fired from
// just across a seam is therefore applied by the TARGET's region: it plans the
// shots its neighbours' units would fire at its own units, journals them as a
// 'seam' event under its own fence, and its simulation re-validates and
// applies each one ('seamHit'). Nothing ever writes to another region's
// simulation, and every effect is on the target region's journal, so replay
// and failover reproduce it exactly. The shooter's position and readiness are
// read from the neighbour's live runner. The read is observation only: a
// shooter that dies in the same second may still land that one last shot.
import type { Entity, Game } from '@comrade/fusion';
import { LEPTONS, weaponCanTarget } from '@comrade/fusion';
import type { Edge } from './layout.js';

/** Upper bound on the reach considered across a seam, in cells. */
export const SEAM_REACH_CELLS = 12;
/** At most this many shots per region pair per pass. */
const MAX_SHOTS = 200;

export interface SeamShot {
  target: number; weapon: string; by: number; rank: number; fx: number; fy: number;
}

export interface SeamSide { game: Game; slotFor(playerId: string): number | undefined }

const distToEdge = (edge: Edge, x: number, y: number, w: number, h: number) =>
  edge === 'west' ? x : edge === 'east' ? w - 1 - x : edge === 'north' ? y : h - 1 - y;

export const OPPOSITE_EDGE: Record<Edge, Edge> = { east: 'west', west: 'east', north: 'south', south: 'north' };

/** May this entity fire across a seam at all? */
export function seamShooter(g: Game, a: Entity) {
  if (a.hp <= 0 || a.carriedBy || a.owner < 0 || a.disguised || a.recoveryProtected) return undefined;
  if (g.players[a.owner]?.newcomerProtected) return undefined;
  if (a.kind === 'unit' && g.unitDef(a).ammo) return undefined; // sortie aircraft rearm at pads
  const w = g.weaponOf(a);
  if (!w || w.converts || w.suicide || w.range <= 0) return undefined;
  return w;
}

/** Whether any armed shooter stands within reach of the given edge. */
export function armedAtEdge(g: Game, edge: Edge): boolean {
  const reach = SEAM_REACH_CELLS;
  for (const a of g.entities.values()) {
    if (!seamShooter(g, a)) continue;
    if (distToEdge(edge, Math.floor(a.x / LEPTONS), Math.floor(a.y / LEPTONS), g.map.w, g.map.h) <= reach) return true;
  }
  return false;
}

/**
 * The shots `there`'s units fire this pass at `here`'s units across the seam
 * on `here`'s `edge`. `lastFire` (shooter id → shooter-region tick) enforces
 * each weapon's rate of fire across passes.
 */
export function planSeamFire(here: SeamSide, there: SeamSide, edge: Edge, lastFire: Map<number, number>): SeamShot[] {
  const hg = here.game, tg = there.game;
  const W = hg.map.w, H = hg.map.h, nW = tg.map.w, nH = tg.map.h;
  const facing = OPPOSITE_EDGE[edge];
  const reachL = SEAM_REACH_CELLS * LEPTONS;
  // Candidate targets: this region's hostile-able entities near the seam.
  const targets: Entity[] = [];
  for (const t of hg.entities.values()) {
    if (t.hp <= 0 || t.carriedBy || t.owner < 0 || t.disguised) continue;
    if (t.kind === 'structure' && hg.structDef(t).site) continue;
    if (distToEdge(edge, Math.floor(t.x / LEPTONS), Math.floor(t.y / LEPTONS), W, H) > SEAM_REACH_CELLS) continue;
    targets.push(t);
  }
  if (!targets.length) return [];
  const shots: SeamShot[] = [];
  const tick = tg.tick;
  for (const a of tg.entities.values()) {
    const w = seamShooter(tg, a);
    if (!w) continue;
    const range = Math.min(w.range, reachL);
    if (distToEdge(facing, Math.floor(a.x / LEPTONS), Math.floor(a.y / LEPTONS), nW, nH) * LEPTONS > range) continue;
    const last = lastFire.get(a.id);
    if (last !== undefined && tick - last < Math.max(1, w.rof)) continue;
    // The shooter's position in this region's frame (outside the map).
    const fx = edge === 'east' ? a.x + W * LEPTONS : edge === 'west' ? a.x - nW * LEPTONS : a.x;
    const fy = edge === 'south' ? a.y + H * LEPTONS : edge === 'north' ? a.y - nH * LEPTONS : a.y;
    const aPlayer = tg.players[a.owner];
    let best: Entity | undefined, bestD = Infinity;
    for (const t of targets) {
      const tPlayer = hg.players[t.owner];
      if (aPlayer?.pid && aPlayer.pid === tPlayer?.pid) continue;
      if (aPlayer && tPlayer && aPlayer.ally >= 0 && aPlayer.ally === tPlayer.ally) continue;
      if (tPlayer?.newcomerProtected || t.recoveryProtected) continue;
      if (!weaponCanTarget(w, hg.targetKind(t))) continue;
      const d = hg.distTo(fx, fy, t);
      if (d <= range && d < bestD) { best = t; bestD = d; }
    }
    if (!best) continue;
    const by = aPlayer?.pid ? here.slotFor(aPlayer.pid) ?? -1 : -1;
    shots.push({ target: best.id, weapon: w.id, by, rank: a.rank ?? 0, fx, fy });
    lastFire.set(a.id, tick);
    if (shots.length >= MAX_SHOTS) break;
  }
  return shots;
}
