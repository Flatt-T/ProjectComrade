// F3D ENG-019/023/024/025/026: authoritative elevation and `fusion-bridge-v1`
// bridges on the real Fusion simulation — geometry, passability for ground,
// naval and air, cliffs and ramps, collapse through the ordinary damage path,
// protected refuge, repair admission/abort/completion economics, replayable
// snapshots, and no change at all for maps without these features.
import { describe, expect, it } from 'vitest';
import {
  BRIDGE_V1, CLASSIC_PACKS, FUSIONS, Game, LEPTONS, bridgeQuote, captureGame, climbable, findPath,
  passable, restoreGame, spanCondition, registryPacks,
} from '../../packages/fusion/src/index';

const PACK = FUSIONS.find(f => f.id === 'leviathan')!;

function fords(seed = 5) {
  return new Game({
    // Worms off: Leviathan's sandworms hunt the river and would confound these rule fixtures.
    pack: PACK, mapId: 'twin-fords', seed, credits: 'standard', worms: 0,
    players: [
      { name: 'West', faction: PACK.factions[0].id, ai: false },
      { name: 'East', faction: PACK.factions[1].id, ai: false },
    ],
  });
}
const typeWhere = (g: Game, pred: (d: Game['pack']['units'][string]) => boolean) =>
  Object.values(g.pack.units).find(d => pred(d) && !d.deploysTo)!.id;
const steps = (g: Game, n: number) => { for (let i = 0; i < n; i++) g.step(); };
const cellXY = (g: Game, c: number) => ({ x: c % g.map.w, y: Math.floor(c / g.map.w) });

describe('Twin Fords geometry (ENG-019 / ENG-023)', () => {
  it('lays out three two-lane bridges of two spans over open water, with huts and a corridor', () => {
    const g = fords();
    expect(g.map.bridges).toHaveLength(3);
    expect(g.bridges.map(b => b.spans)).toEqual([0, 1, 2].map(() => [BRIDGE_V1.spanHp, BRIDGE_V1.spanHp]));
    for (const b of g.map.bridges!) {
      expect(b.spans).toHaveLength(2);
      expect(b.huts).toHaveLength(2);
      expect(b.spans.map(s => s.cells.length)).toEqual([8, 6]);
      for (const s of b.spans) {
        for (const c of s.cells) {
          expect(g.pack.terrains[g.map.terrain[c]].water).toBe(true);
          expect(g.map.deck![c]).toBe(s.index + 1);
        }
      }
      for (const c of [...b.huts, ...b.ends]) {
        expect(g.map.corridor![c]).toBe(1);
        expect(g.pack.terrains[g.map.terrain[c]].water).toBeFalsy();
      }
    }
    // The corridor is never buildable.
    const hut = cellXY(g, g.map.bridges![1].huts[0]);
    const smallest = Object.values(g.pack.structures).find(s => s.w === 1 && s.h === 1 && !s.onWater)!;
    expect(g.canPlace(g.players[0], smallest.id, hut.x, hut.y, true)).toBe(false);
  });

  it('carries ground traffic across the deck while ships sail under and aircraft fly over', () => {
    const g = fords();
    const deck = g.map.bridges![1].spans[1].cells[0];
    expect(passable(g.pack, g.map, deck, 'vehicle')).toBe(true);
    expect(passable(g.pack, g.map, deck, 'infantry')).toBe(true);
    expect(passable(g.pack, g.map, deck, 'naval')).toBe(true);
    const west = g.cellIndex(20, 30), east = g.cellIndex(44, 30);
    const route = findPath(g.pack, g.map, 'vehicle', west, east);
    expect(route[route.length - 1]).toBe(east);
    expect(route.some(c => g.map.deck![c] > 0)).toBe(true);
    // A ship's channel runs the length of the river beneath all three bridges.
    const north = g.cellIndex(31, 2), south = g.cellIndex(31, 61);
    const channel = findPath(g.pack, g.map, 'naval', north, south);
    expect(channel[channel.length - 1]).toBe(south);
    expect(channel.filter(c => g.map.deck![c] > 0).length).toBeGreaterThanOrEqual(3);
  });

  it('mesas are reached only by their ramp: one-level steps climb, cliffs do not', () => {
    const g = fords();
    const h = g.map.height!;
    const top = g.cellIndex(18, 50);
    expect(h[top]).toBe(2);
    const below = g.cellIndex(18, 56); // south rim: a cliff
    expect(h[below]).toBe(0);
    expect(climbable(g.map, g.cellIndex(18, 54), g.cellIndex(18, 55), 'vehicle')).toBe(false);
    expect(climbable(g.map, g.cellIndex(18, 54), g.cellIndex(18, 55), 'aircraft')).toBe(true);
    const route = findPath(g.pack, g.map, 'vehicle', below, top);
    expect(route[route.length - 1]).toBe(top);
    // The route enters through the east ramp, every step at most one level.
    let prev = below;
    for (const c of route) { expect(Math.abs(h[c] - h[prev])).toBeLessThanOrEqual(1); prev = c; }
    expect(route.some(c => cellXY(g, c).x >= 23)).toBe(true);
  });

  it('every map without elevation or bridges is untouched', () => {
    for (const pack of [...CLASSIC_PACKS, ...FUSIONS]) for (const m of pack.maps) {
      if (m.bridges || m.elevation) continue;
      const g = new Game({ pack, mapId: m.id, seed: 3, players: [
        { name: 'A', faction: pack.factions[0].id, ai: true }, { name: 'B', faction: pack.factions[1 % pack.factions.length].id, ai: true }] });
      expect(g.bridges).toEqual([]);
      expect(g.map.height).toBeUndefined();
      expect(g.map.deck).toBeUndefined();
    }
  });

  it('bridges stay skirmish-only until the persistent refuge protocol exists', () => {
    expect(() => new Game({ pack: PACK, mapId: 'twin-fords', seed: 1, persistent: true, players: [
      { name: 'A', faction: PACK.factions[0].id, ai: false }] })).toThrow(/persistent/);
  });
});

describe('collapse (ENG-024)', () => {
  it('only aimed ground fire damages a span; collapse kills supported vehicles, spares ships, and closes the route', () => {
    const g = fords();
    const layout = g.map.bridges![1];
    const span = layout.spans[1];
    const tankType = typeWhere(g, d => d.kind === 'vehicle' && !!d.weapon && !d.harvester && !d.engineer);
    const shipType = typeWhere(g, d => d.kind === 'naval' && !d.amphibious);
    const onDeck = g.spawnUnit(tankType, 0, span.cells[0]);
    // Moored at the far end of the span, clear of the shells' splash.
    const below = g.spawnUnit(shipType, 0, span.cells[5]);
    // Aimed artillery: a tank on the west bank fires at the deck cell.
    const gunner = g.spawnUnit(tankType, 0, g.cellIndex(23, 30));
    const target = cellXY(g, span.cells[2]);
    g.enqueue(0, { t: 'fireAt', ids: [gunner.id], x: target.x, y: target.y });
    let ticks = 0;
    while (g.bridges[1].spans[1] > 0 && ticks++ < 15 * 240) g.step();
    expect(g.bridges[1].spans[1]).toBe(0);
    expect(spanCondition(g.bridges[1], 1)).toBe('destroyed');
    expect(g.map.spanUp![span.index]).toBe(0);
    expect(g.bridges[1].revision).toBe(1);
    expect(onDeck.hp).toBe(0);
    expect(below.hp).toBeGreaterThan(0);
    expect(g.effects.some(e => e.kind === 'bridgeCollapse')).toBe(true);
    // Neighbouring spans are untouched, and the crossing is closed to vehicles.
    expect(g.bridges[1].spans[0]).toBe(BRIDGE_V1.spanHp);
    expect(passable(g.pack, g.map, span.cells[0], 'vehicle')).toBe(false);
    expect(passable(g.pack, g.map, span.cells[0], 'naval')).toBe(true);
  });

  it('a protected occupant survives through the ordinary damage path and is moved to a bank, never left on the deck', () => {
    const g = fords();
    const layout = g.map.bridges![0];
    const tankType = typeWhere(g, d => d.kind === 'vehicle' && !!d.weapon && !d.harvester);
    const guarded = g.spawnUnit(tankType, 0, layout.spans[0].cells[0]);
    guarded.invulnUntil = g.tick + 1000;
    g.damageSpan(g.bridges[0], 0, BRIDGE_V1.spanHp, 1);
    expect(guarded.hp).toBe(guarded.maxHp);
    const c = g.cellOf(guarded);
    expect(g.map.deck![c]).toBe(0);
    expect(passable(g.pack, g.map, c, 'vehicle')).toBe(true);
  });

  it('a planned route over a span that collapses is abandoned, never walked', () => {
    const g = fords();
    const tankType = typeWhere(g, d => d.kind === 'vehicle' && !d.harvester);
    const t = g.spawnUnit(tankType, 0, g.cellIndex(22, 48));
    g.enqueue(0, { t: 'move', ids: [t.id], x: 44, y: 48 });
    steps(g, 3);
    const layout = g.map.bridges![2];
    for (let k = 0; k < layout.spans.length; k++) g.damageSpan(g.bridges[2], k, BRIDGE_V1.spanHp, 1);
    for (let i = 0; i < 15 * 60; i++) {
      g.step();
      expect(layout.spans.some(s => s.cells.includes(g.cellOf(t)))).toBe(false);
    }
  });
});

describe('repair (ENG-025)', () => {
  function brokenFord() {
    const g = fords();
    const engType = typeWhere(g, d => !!d.engineer);
    // Span 1 destroyed, span 0 at 2,000 HP (400 missing).
    g.damageSpan(g.bridges[1], 1, BRIDGE_V1.spanHp, 1);
    g.damageSpan(g.bridges[1], 0, 400, 1);
    return { g, engType, layout: g.map.bridges![1] };
  }

  it('quotes destroyed spans at 600 and missing HP at one credit per four', () => {
    const { g } = brokenFord();
    expect(bridgeQuote(g.bridges[1])).toEqual({ targets: [0, 1], cost: 600 + 100, ticks: BRIDGE_V1.rebuildTicks });
  });

  it('insufficient funds changes nothing: no debit, Engineer kept, no job', () => {
    const { g, engType, layout } = brokenFord();
    const eng = g.spawnUnit(engType, 0, layout.huts[0]);
    g.players[0].credits = 699;
    g.enqueue(0, { t: 'repairBridge', ids: [eng.id], bridge: 1 });
    steps(g, 40);
    expect(g.players[0].credits).toBe(699);
    expect(g.entities.get(eng.id)?.hp).toBeGreaterThan(0);
    expect(g.bridges[1].job).toBeNull();
    expect(g.effects.some(e => e.kind === 'denied' && e.item === 'bridge:FUNDS')).toBe(true);
  });

  it('admits one job, consumes one Engineer, rejects a second, and reopens the deck after 450 ticks', () => {
    const { g, engType, layout } = brokenFord();
    const a = g.spawnUnit(engType, 0, layout.huts[0]);
    const b = g.spawnUnit(engType, 0, layout.huts[1]);
    g.players[0].credits = 5000;
    g.enqueue(0, { t: 'repairBridge', ids: [a.id], bridge: 1 });
    steps(g, 2);
    const job = g.bridges[1].job!;
    expect(job).toMatchObject({ owner: 0, targets: [0, 1], cost: 700 });
    expect(g.players[0].credits).toBe(4300);
    expect(g.entities.has(a.id)).toBe(false);
    g.enqueue(0, { t: 'repairBridge', ids: [b.id], bridge: 1 });
    steps(g, 3);
    expect(g.entities.get(b.id)?.hp).toBeGreaterThan(0);
    expect(g.players[0].credits).toBe(4300);
    expect(g.effects.some(e => e.item === 'bridge:BUSY')).toBe(true);
    // The rebuilt span stays closed while the job runs.
    expect(g.map.spanUp![layout.spans[1].index]).toBe(0);
    expect(spanCondition(g.bridges[1], 1)).toBe('rebuilding');
    while (g.tick < job.endTick) { expect(g.map.spanUp![layout.spans[1].index]).toBe(0); g.step(); }
    expect(g.bridges[1].job).toBeNull();
    expect(g.bridges[1].spans).toEqual([BRIDGE_V1.spanHp, BRIDGE_V1.spanHp]);
    expect(g.map.spanUp![layout.spans[1].index]).toBe(1);
    expect(g.players[0].credits).toBe(4300);
  });

  it('hostile damage during the job aborts it once, with no refund, and the route stays closed', () => {
    const { g, engType, layout } = brokenFord();
    const eng = g.spawnUnit(engType, 0, layout.huts[0]);
    g.players[0].credits = 5000;
    g.enqueue(0, { t: 'repairBridge', ids: [eng.id], bridge: 1 });
    steps(g, 2);
    expect(g.bridges[1].job).not.toBeNull();
    g.damageSpan(g.bridges[1], 0, 10, 1);
    expect(g.bridges[1].job).toBeNull();
    expect(g.effects.filter(e => e.kind === 'bridgeRepairAborted')).toHaveLength(1);
    steps(g, BRIDGE_V1.rebuildTicks + 5);
    expect(g.players[0].credits).toBe(4300);
    expect(g.map.spanUp![layout.spans[1].index]).toBe(0);
  });

  it('an Engineer walks to the hut from a distance before admission', () => {
    const { g, engType } = brokenFord();
    const eng = g.spawnUnit(engType, 0, g.cellIndex(14, 30));
    g.players[0].credits = 5000;
    g.enqueue(0, { t: 'repairBridge', ids: [eng.id], bridge: 1 });
    let ticks = 0;
    while (!g.bridges[1].job && ticks++ < 15 * 90) g.step();
    expect(g.bridges[1].job).not.toBeNull();
    expect(g.entities.has(eng.id)).toBe(false);
  });

  it('a completion blocked by an occupant waits, then times out without opening the deck under it', () => {
    const { g, engType, layout } = brokenFord();
    const eng = g.spawnUnit(engType, 0, layout.huts[0]);
    g.players[0].credits = 5000;
    g.enqueue(0, { t: 'repairBridge', ids: [eng.id], bridge: 1 });
    steps(g, 2);
    const inf = typeWhere(g, d => d.kind === 'infantry' && !d.engineer);
    const squatter = g.spawnUnit(inf, 1, layout.spans[1].cells[0]);
    while (g.tick < g.bridges[1].job!.endTick) g.step();
    steps(g, 5);
    expect(g.bridges[1].job?.blockedSince).toBeGreaterThan(0);
    expect(g.map.spanUp![layout.spans[1].index]).toBe(0);
    steps(g, BRIDGE_V1.blockedTimeoutTicks);
    expect(g.bridges[1].job).toBeNull();
    expect(g.entities.get(squatter.id)?.hp).toBeGreaterThan(0);
    expect(g.map.spanUp![layout.spans[1].index]).toBe(0);
  });
});

describe('save and replay (ENG-026)', () => {
  it('a snapshot taken mid-job restores the same remaining ticks, credits and checksums, with no double charge', () => {
    const g = fords(9);
    const layout = g.map.bridges![2];
    g.damageSpan(g.bridges[2], 0, BRIDGE_V1.spanHp, 1);
    const eng = g.spawnUnit(Object.values(g.pack.units).find(d => d.engineer)!.id, 0, layout.huts[0]);
    g.players[0].credits = 3000;
    g.enqueue(0, { t: 'repairBridge', ids: [eng.id], bridge: 2 });
    steps(g, 100);
    const copy = restoreGame(captureGame(g, { seed: 9 }), registryPacks());
    expect(copy.checksum()).toBe(g.checksum());
    expect(copy.bridges[2]).toEqual(g.bridges[2]);
    expect(copy.map.spanUp).toEqual(g.map.spanUp);
    for (let i = 0; i < 500; i++) { g.step(); copy.step(); expect(copy.checksum()).toBe(g.checksum()); }
    expect(copy.bridges[2].job).toBeNull();
    expect(copy.map.spanUp![layout.spans[0].index]).toBe(1);
    expect(copy.players[0].credits).toBe(g.players[0].credits);
    expect(g.players[0].credits).toBe(3000 - BRIDGE_V1.rebuildCost);
  });

  it('a snapshot after a collapse keeps the span down', () => {
    const g = fords(4);
    g.damageSpan(g.bridges[0], 1, BRIDGE_V1.spanHp, 1);
    const copy = restoreGame(captureGame(g, { seed: 4 }), registryPacks());
    const idx = g.map.bridges![0].spans[1].index;
    expect(copy.map.spanUp![idx]).toBe(0);
    expect(passable(copy.pack, copy.map, g.map.bridges![0].spans[1].cells[0], 'vehicle')).toBe(false);
    expect(copy.checksum()).toBe(g.checksum());
    expect(LEPTONS).toBe(256);
  });
});
