// THU-2943 seamless world, stage 4: what lies just across a region border.
// Each subscribed player periodically receives the units of the live
// neighbouring regions that stand within BAND cells of the shared border,
// expressed in the subscriber's own region coordinates so the client draws
// them past its map edge. A border is revealed only while the player has a
// unit of their own within SIGHT cells of it — nobody gets intel on a
// frontier they are not at. Each neighbour's own runner is the only source;
// nothing here writes to any simulation.
import type { Game } from '@comrade/fusion';
import { LEPTONS } from '@comrade/fusion';
import { neighbourRegion, type Edge } from './layout.js';

export const BORDER_BAND = 10;
export const BORDER_SIGHT = 12;
const EDGES: Edge[] = ['north', 'south', 'east', 'west'];

export interface BorderUnit {
  /** Position in the SUBSCRIBER's region cells (fractional; outside its map). */
  x: number; y: number;
  type: string; kind: string; relation: 'own' | 'ally' | 'other'; color: string; hpFrac: number;
}

/** THU-2943 seam bridges: a deck cell of the neighbour's bridge half, in the subscriber's cells. */
export interface BorderDeck { x: number; y: number; up: boolean }

/**
 * The neighbours' bridge decks within the border band, so the far half of a
 * seam bridge is drawn past the edge in its true state. Bridge state is
 * public (anyone can see a bridge is down from their own bank), so unlike
 * units it is not gated on presence.
 */
export async function borderDecks(
  regionId: string, live: (regionId: string) => LiveRegion | undefined,
): Promise<BorderDeck[]> {
  const here = live(regionId);
  if (!here) return [];
  const { w, h } = here.game.map;
  const out: BorderDeck[] = [];
  const byEdge = await neighbours(regionId);
  for (const edge of EDGES) {
    const nId = byEdge[edge];
    const there = nId ? live(nId) : undefined;
    const m = there?.game.map;
    if (!m?.deck) continue;
    const facing: Edge = edge === 'east' ? 'west' : edge === 'west' ? 'east' : edge === 'north' ? 'south' : 'north';
    for (let i = 0; i < m.w * m.h; i++) {
      const d = m.deck[i];
      if (!d) continue;
      const cx = i % m.w, cy = (i - cx) / m.w;
      if (distToEdge(facing, cx, cy, m.w, m.h) > BORDER_BAND) continue;
      out.push({
        x: edge === 'east' ? w + cx : edge === 'west' ? cx - m.w : cx,
        y: edge === 'south' ? h + cy : edge === 'north' ? cy - m.h : cy,
        up: m.spanUp?.[d - 1] === 1,
      });
    }
  }
  return out;
}

interface LiveRegion { game: Game; slotFor(playerId: string): number | undefined }

const neighbourCache = new Map<string, { at: number; byEdge: Partial<Record<Edge, string | null>> }>();
export async function neighbours(regionId: string): Promise<Partial<Record<Edge, string | null>>> {
  const hit = neighbourCache.get(regionId);
  if (hit && Date.now() - hit.at < 30_000) return hit.byEdge;
  const byEdge: Partial<Record<Edge, string | null>> = {};
  for (const e of EDGES) byEdge[e] = await neighbourRegion(regionId, e);
  neighbourCache.set(regionId, { at: Date.now(), byEdge });
  return byEdge;
}

const distToEdge = (edge: Edge, x: number, y: number, w: number, h: number) =>
  edge === 'west' ? x : edge === 'east' ? w - 1 - x : edge === 'north' ? y : h - 1 - y;

export async function borderView(
  regionId: string, playerId: string, live: (regionId: string) => LiveRegion | undefined,
): Promise<BorderUnit[]> {
  const here = live(regionId);
  if (!here) return [];
  const g = here.game;
  const mySlot = here.slotFor(playerId);
  if (mySlot === undefined) return [];
  const { w, h } = g.map;
  const out: BorderUnit[] = [];
  const byEdge = await neighbours(regionId);
  for (const edge of EDGES) {
    const nId = byEdge[edge];
    if (!nId) continue;
    // Only frontiers the player is actually standing at.
    const watching = [...g.entities.values()].some(e => e.owner === mySlot && e.hp > 0 && !e.carriedBy
      && distToEdge(edge, Math.floor(e.x / LEPTONS), Math.floor(e.y / LEPTONS), w, h) <= BORDER_SIGHT);
    if (!watching) continue;
    const there = live(nId);
    if (!there) continue; // hibernated: nothing is moving there
    const ng = there.game;
    const nw = ng.map.w, nh = ng.map.h;
    const theirSlot = there.slotFor(playerId);
    const facing: Edge = edge === 'east' ? 'west' : edge === 'west' ? 'east' : edge === 'north' ? 'south' : 'north';
    for (const e of ng.entities.values()) {
      if (e.hp <= 0 || e.carriedBy) continue;
      const cx = e.x / LEPTONS, cy = e.y / LEPTONS;
      if (distToEdge(facing, Math.floor(cx), Math.floor(cy), nw, nh) > BORDER_BAND) continue;
      const pid = ng.players[e.owner]?.pid;
      const relation: BorderUnit['relation'] = pid === playerId ? 'own'
        : theirSlot !== undefined && e.owner >= 0 && !ng.isEnemy(theirSlot, e.owner) ? 'ally' : 'other';
      if (e.disguised && relation === 'other') continue;
      const x = edge === 'east' ? w + cx : edge === 'west' ? cx - nw : cx;
      const y = edge === 'south' ? h + cy : edge === 'north' ? cy - nh : cy;
      out.push({
        x, y, type: e.type, kind: e.kind === 'structure' ? 'structure' : (ng.pack.units[e.type]?.kind ?? 'vehicle'),
        relation, color: ng.players[e.owner]?.color ?? '#a8a8a0', hpFrac: e.maxHp > 0 ? e.hp / e.maxHp : 1,
      });
      if (out.length >= 400) return out;
    }
  }
  return out;
}
