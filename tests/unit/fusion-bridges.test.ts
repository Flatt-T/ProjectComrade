// F3D ENG-019/023/024/025/026: authoritative elevation and `fusion-bridge-v1`
// bridges on the real Fusion simulation — geometry, passability for ground,
// naval and air, cliffs and ramps, collapse through the ordinary damage path,
// protected refuge, repair admission/abort/completion economics, replayable
// snapshots, and no change at all for maps without these features.
import { describe, expect, it } from 'vitest';
import {
  BRIDGE_V1, CLASSIC_PACKS, FUSIONS, Game, LEPTONS, WORLDGEN_DEFAULT, bridgeQuote, captureGame, climbable, findPath,
  generateWorldMap, passable, restoreGame, spanCondition, registryPacks, worldgenSpecFor,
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

  it('a protected occupant with no reservation is fenced as support-lost, never deleted, then placed on a bank', () => {
    const g = fords();
    const layout = g.map.bridges![0];
    const tankType = typeWhere(g, d => d.kind === 'vehicle' && !!d.weapon && !d.harvester);
    // Spawned straight onto the deck: it never passed admission, so it has no berth.
    const guarded = g.spawnUnit(tankType, 0, layout.spans[0].cells[0]);
    guarded.invulnUntil = g.tick + 1000;
    const before = g.entities.size;
    g.damageSpan(g.bridges[0], 0, BRIDGE_V1.spanHp, 1);
    expect(guarded.hp).toBe(guarded.maxHp);
    expect(g.supportLoss.map(s => s.entity)).toEqual([guarded.id]);
    expect(guarded.heldUntil).toBeGreaterThan(g.tick + 1e9);
    expect(g.bridgeEvents.some(e => e.kind === 'supportLoss' && e.entity === guarded.id)).toBe(true);
    g.step();
    expect(g.supportLoss).toEqual([]);
    expect(guarded.heldUntil).toBe(0);
    const c = g.cellOf(guarded);
    expect(g.map.deck![c]).toBe(0);
    expect(passable(g.pack, g.map, c, 'vehicle')).toBe(true);
    expect(g.entities.size).toBe(before);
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

describe('reserved refuge (fusion-bridge-v1 protection protocol)', () => {
  const tankOf = (g: Game) => typeWhere(g, d => d.kind === 'vehicle' && !!d.weapon && !d.harvester && !d.engineer);
  function driveOn(g: Game, unitCell: number, to: { x: number; y: number }, protect: (e: ReturnType<Game['spawnUnit']>) => void) {
    const t = g.spawnUnit(tankOf(g), 0, unitCell);
    protect(t);
    g.enqueue(0, { t: 'move', ids: [t.id], x: to.x, y: to.y });
    return t;
  }
  const onDeckOf = (g: Game, id: number) => !!g.map.deck![g.cellOf(g.entities.get(id)!)];

  it('reserves an entry-bank berth before a protected unit drives on, and relocates it there exactly on collapse', () => {
    const g = fords();
    const layout = g.map.bridges![1];
    const t = driveOn(g, g.cellIndex(23, 30), { x: 31, y: 30 }, e => { e.invulnUntil = 1e6; });
    let i = 0;
    while (!onDeckOf(g, t.id) && i++ < 400) g.step();
    expect(onDeckOf(g, t.id)).toBe(true);
    const ref = g.refuges.find(r => r.entity === t.id)!;
    expect(ref).toBeTruthy();
    expect(ref.bridge).toBe(1);
    const berth = cellXY(g, ref.berth), end = cellXY(g, ref.end);
    expect(g.map.deck![ref.berth]).toBe(0);
    expect(g.map.corridor![ref.berth]).toBe(0);
    expect(Math.max(Math.abs(berth.x - end.x), Math.abs(berth.y - end.y))).toBeLessThanOrEqual(BRIDGE_V1.refugeRadius);
    expect(berth.x).toBeLessThan(28); // the west (entry) bank
    // The berth cannot be built on while reserved.
    const smallest = Object.values(g.pack.structures).find(s => s.w === 1 && s.h === 1 && !s.onWater)!;
    expect(g.canPlace(g.players[0], smallest.id, berth.x, berth.y, true)).toBe(false);
    const hp = t.hp, xp = t.xp, rank = t.rank;
    const span = layout.spans.findIndex(s => s.cells.includes(g.cellOf(t)));
    g.damageSpan(g.bridges[1], span, BRIDGE_V1.spanHp, 1);
    expect(g.entities.get(t.id)).toBe(t);
    expect(g.cellOf(t)).toBe(ref.berth);
    expect([t.hp, t.xp, t.rank]).toEqual([hp, xp, rank]);
    expect(t.path).toEqual([]);
    expect(g.refuges.some(r => r.entity === t.id)).toBe(false);
    expect(g.bridgeEvents.some(e => e.kind === 'refuge' && e.entity === t.id && e.cell === ref.berth)).toBe(true);
  });

  it('refuses a protected unit with no possible berth, with a reason and nothing reserved', () => {
    const g = fords();
    const layout = g.map.bridges![1];
    // Fill every candidate berth on the west bank with parked units.
    const end = layout.ends.find(c => cellXY(g, c).x < 30)!;
    const { x: ex, y: ey } = cellXY(g, end);
    const inf = typeWhere(g, d => d.kind === 'infantry' && !d.engineer);
    for (let y = ey - BRIDGE_V1.refugeRadius; y <= ey + BRIDGE_V1.refugeRadius; y++) for (let x = ex - BRIDGE_V1.refugeRadius; x <= ex + BRIDGE_V1.refugeRadius; x++) {
      const c = g.cellIndex(x, y);
      if (!g.map.deck![c] && !g.map.corridor![c] && passable(g.pack, g.map, c, 'vehicle') && !g.unitInCell(c)) g.spawnUnit(inf, 1, c);
    }
    const t = driveOn(g, end, { x: 31, y: 30 }, e => { e.invulnUntil = 1e6; });
    for (let i = 0; i < 120; i++) { g.step(); expect(onDeckOf(g, t.id)).toBe(false); }
    expect(g.refuges).toEqual([]);
    expect(g.effects.some(e => e.item === 'bridge:NO_REFUGE')).toBe(true);
    expect(g.bridgeEvents.some(e => e.kind === 'refugeDenied' && e.entity === t.id)).toBe(true);
  });

  it('a vulnerable carrier dies normally while its protected passenger detaches to its own berth', () => {
    const g = fords();
    const carrier = g.spawnUnit(tankOf(g), 0, g.cellIndex(23, 30));
    const rider = g.spawnUnit(typeWhere(g, d => d.kind === 'infantry' && !d.engineer), 0, g.cellIndex(23, 30));
    rider.invulnUntil = 1e6;
    carrier.passengers = [rider.id]; rider.carriedBy = carrier.id;
    g.enqueue(0, { t: 'move', ids: [carrier.id], x: 31, y: 30 });
    let i = 0;
    while (!onDeckOf(g, carrier.id) && i++ < 400) g.step();
    const ref = g.refuges.find(r => r.entity === rider.id)!;
    expect(ref).toBeTruthy();
    expect(g.refuges.some(r => r.entity === carrier.id)).toBe(false);
    const span = g.map.bridges![1].spans.findIndex(s => s.cells.includes(g.cellOf(carrier)));
    g.damageSpan(g.bridges[1], span, BRIDGE_V1.spanHp, 1);
    expect(carrier.hp).toBe(0);
    expect(rider.hp).toBeGreaterThan(0);
    expect(rider.carriedBy).toBe(0);
    expect(g.cellOf(rider)).toBe(ref.berth);
    // One rider, not two.
    expect([...g.entities.values()].filter(e => e.id === rider.id)).toHaveLength(1);
  });

  it('a berth lost before collapse fences the entity as support-lost until a berth is free, then places it once', () => {
    const g = fords();
    const t = driveOn(g, g.cellIndex(23, 30), { x: 31, y: 30 }, e => { e.invulnUntil = 1e6; });
    let i = 0;
    while (!onDeckOf(g, t.id) && i++ < 400) g.step();
    const ref = g.refuges.find(r => r.entity === t.id)!;
    // Failure injection: something illegally occupies the reserved berth.
    const squatter = g.spawnUnit(typeWhere(g, d => d.kind === 'infantry' && !d.engineer), 1, ref.berth);
    squatter.heldUntil = 1e9;
    const span = g.map.bridges![1].spans.findIndex(s => s.cells.includes(g.cellOf(t)));
    const count = g.entities.size;
    g.damageSpan(g.bridges[1], span, BRIDGE_V1.spanHp, 1);
    expect(g.supportLoss.map(s => s.entity)).toEqual([t.id]);
    expect(g.entities.get(t.id)).toBe(t);
    // Fenced: orders do nothing while support-lost.
    g.enqueue(0, { t: 'move', ids: [t.id], x: 10, y: 30 });
    g.step();
    // The protocol retries each tick and places it at the next valid berth.
    expect(g.supportLoss).toEqual([]);
    expect(g.map.deck![g.cellOf(t)]).toBe(0);
    expect(g.cellOf(t)).not.toBe(ref.berth);
    expect(g.entities.size).toBe(count);
    expect(g.bridgeEvents.filter(e => e.kind === 'supportLossResolved' && e.entity === t.id)).toHaveLength(1);
  });

  it('crossing to the far bank releases the reservation; losing protection releases it too', () => {
    const g = fords();
    const t = driveOn(g, g.cellIndex(23, 30), { x: 40, y: 30 }, e => { e.invulnUntil = 1e6; });
    let i = 0;
    while (g.cellOf(t) % g.map.w < 37 && i++ < 900) g.step();
    steps(g, 3);
    expect(g.refuges).toEqual([]);
    expect(g.bridgeEvents.some(e => e.kind === 'refugeReleased' && e.entity === t.id)).toBe(true);
    const u = driveOn(g, g.cellIndex(23, 12), { x: 31, y: 12 }, e => { e.invulnUntil = g.tick + 200; });
    i = 0;
    while (!onDeckOf(g, u.id) && i++ < 400) g.step();
    expect(g.refuges.some(r => r.entity === u.id)).toBe(true);
    while (g.tick < u.invulnUntil + 2) g.step();
    expect(g.refuges.some(r => r.entity === u.id)).toBe(false);
  });

  it('the protection predicate agrees with the ordinary damage path for every protection kind', () => {
    const g = new Game({ pack: PACK, mapId: 'twin-fords', seed: 2, persistent: true, worms: 0, players: [
      { name: 'A', faction: PACK.factions[0].id, ai: false }, { name: 'B', faction: PACK.factions[1].id, ai: false }] });
    const tank = tankOf(g), inf = typeWhere(g, d => d.kind === 'infantry' && !d.engineer);
    const cases: [string, () => ReturnType<Game['spawnUnit']>][] = [
      ['plain', () => g.spawnUnit(tank, 0, g.cellIndex(10, 20))],
      ['invulnerable', () => { const e = g.spawnUnit(tank, 0, g.cellIndex(11, 20)); e.invulnUntil = 1e6; return e; }],
      ['recovery', () => { const e = g.spawnUnit(tank, 0, g.cellIndex(12, 20)); e.recoveryProtected = true; return e; }],
      ['newcomer', () => { const e = g.spawnUnit(tank, 1, g.cellIndex(13, 20)); g.players[1].newcomerProtected = true; return e; }],
      ['protected cargo', () => {
        const c = g.spawnUnit(tank, 0, g.cellIndex(14, 20)); const p = g.spawnUnit(inf, 0, g.cellIndex(14, 20));
        p.recoveryProtected = true; c.passengers = [p.id]; p.carriedBy = c.id; return c;
      }],
    ];
    for (const [name, make] of cases) {
      const e = make();
      const predicted = g.environmentProtected(e);
      g.damage(e, e.hp, -1);
      expect([name, e.hp > 0]).toEqual([name, predicted]);
      g.players[1].newcomerProtected = false;
    }
  });

  it('persistent worlds accept bridges, and refuges and support-loss records survive snapshot restore', () => {
    const g = new Game({ pack: PACK, mapId: 'twin-fords', seed: 8, persistent: true, worms: 0, players: [
      { name: 'A', faction: PACK.factions[0].id, ai: false }, { name: 'B', faction: PACK.factions[1].id, ai: false }] });
    expect(g.bridges).toHaveLength(3);
    const t = g.spawnUnit(tankOf(g), 0, g.cellIndex(23, 30));
    t.recoveryProtected = true;
    g.enqueue(0, { t: 'move', ids: [t.id], x: 31, y: 30 });
    let i = 0;
    while (!g.map.deck![g.cellOf(t)] && i++ < 400) g.step();
    expect(g.refuges).toHaveLength(1);
    const copy = restoreGame(captureGame(g, { seed: 8 }), registryPacks());
    expect(copy.refuges).toEqual(g.refuges);
    expect(copy.checksum()).toBe(g.checksum());
    const span = g.map.bridges![1].spans.findIndex(s => s.cells.includes(g.cellOf(t)));
    for (const game of [g, copy]) game.damageSpan(game.bridges[1], span, BRIDGE_V1.spanHp, 1);
    for (let k = 0; k < 60; k++) { g.step(); copy.step(); expect(copy.checksum()).toBe(g.checksum()); }
    expect(copy.entities.get(t.id)!.recoveryProtected).toBe(true);
    expect(copy.cellOf(copy.entities.get(t.id)!)).toBe(g.cellOf(t));
  });
});

describe('refuge protocol: grants, boarding, fencing and escalation (rules 4 and 7)', () => {
  const tankOf = (g: Game) => typeWhere(g, d => d.kind === 'vehicle' && !!d.weapon && !d.harvester && !d.engineer);
  const infOf = (g: Game) => typeWhere(g, d => d.kind === 'infantry' && !d.engineer);
  /** Park a unit on every candidate berth around both ends of a bridge. */
  function blockBanks(g: Game, bridge: number) {
    const parked: number[] = [];
    for (const end of g.map.bridges![bridge].ends) {
      const { x: ex, y: ey } = cellXY(g, end);
      for (let y = ey - BRIDGE_V1.refugeRadius; y <= ey + BRIDGE_V1.refugeRadius; y++) for (let x = ex - BRIDGE_V1.refugeRadius; x <= ex + BRIDGE_V1.refugeRadius; x++) {
        const c = g.cellIndex(x, y);
        if (!g.map.deck![c] && !g.map.corridor![c] && passable(g.pack, g.map, c, 'vehicle') && !g.unitInCell(c)) {
          const u = g.spawnUnit(infOf(g), 1, c); u.heldUntil = 1e9; parked.push(u.id);
        }
      }
    }
    return parked;
  }
  const curtain = (g: Game, x: number, y: number) => (g as unknown as { ironCurtain(s: object): void })
    .ironCurtain({ tick: g.tick, x: x * LEPTONS + 128, y: y * LEPTONS + 128, owner: 0, damage: 0, radius: 300, kind: 'curtain', name: 'Iron Curtain', duration: 450 });

  it('an Iron Curtain reaches a deck unit only once its berth is reserved; with no berth it is not granted at all', () => {
    const g = fords();
    const layout = g.map.bridges![1];
    const a = g.spawnUnit(tankOf(g), 0, layout.spans[0].cells[0]);
    const { x, y } = cellXY(g, layout.spans[0].cells[0]);
    curtain(g, x, y);
    expect(a.invulnUntil).toBeGreaterThan(g.tick);
    expect(g.refuges.some(r => r.entity === a.id)).toBe(true);

    const h = fords();
    const l2 = h.map.bridges![1];
    const b = h.spawnUnit(tankOf(h), 0, l2.spans[0].cells[0]);
    blockBanks(h, 1);
    const p = cellXY(h, l2.spans[0].cells[0]);
    curtain(h, p.x, p.y);
    expect(b.invulnUntil).toBe(0);
    expect(h.refuges).toEqual([]);
    expect(h.bridgeEvents.some(e => e.kind === 'refugeDenied' && e.entity === b.id && e.reason === 'grant')).toBe(true);
  });

  it('protected cargo cannot board an unprotected carrier on a deck without its own berth', () => {
    const tank = Object.values(PACK.units).find(d => d.kind === 'vehicle' && !!d.weapon && !d.harvester && !d.engineer && !d.deploysTo)!;
    const pack = { ...PACK, units: { ...PACK.units, [tank.id]: { ...tank, transport: 4 } } };
    const make = () => new Game({ pack, mapId: 'twin-fords', seed: 5, worms: 0, players: [
      { name: 'W', faction: PACK.factions[0].id, ai: false }, { name: 'E', faction: PACK.factions[1].id, ai: false }] });
    for (const blocked of [false, true]) {
      const g = make();
      const deck = g.map.bridges![1].spans[0].cells[0];
      const carrier = g.spawnUnit(tank.id, 0, deck);
      const rider = g.spawnUnit(infOf(g), 0, g.map.bridges![1].spans[0].cells[1]);
      rider.invulnUntil = 1e6;
      if (blocked) blockBanks(g, 1);
      g.enqueue(0, { t: 'enter', ids: [rider.id], target: carrier.id });
      steps(g, 30);
      expect(rider.carriedBy === carrier.id).toBe(!blocked);
      expect(g.refuges.some(r => r.entity === rider.id)).toBe(!blocked);
      if (blocked) expect(g.effects.some(e => e.item === 'bridge:NO_REFUGE')).toBe(true);
    }
  });

  it('a support-lost unit ignores commands, escalates once after 60 s, and is placed once a berth frees', () => {
    const g = fords();
    const layout = g.map.bridges![1];
    const t = g.spawnUnit(tankOf(g), 0, layout.spans[0].cells[0]);
    t.invulnUntil = 1e7;
    const parked = blockBanks(g, 1);
    g.damageSpan(g.bridges[1], 0, BRIDGE_V1.spanHp, 1);
    expect(g.supportLoss.map(s => s.entity)).toEqual([t.id]);
    const where = g.cellOf(t);
    g.enqueue(0, { t: 'move', ids: [t.id], x: 5, y: 30 });
    steps(g, 5);
    expect(t.path).toEqual([]);
    expect(g.cellOf(t)).toBe(where);
    steps(g, BRIDGE_V1.supportLossEscalateTicks + 2);
    expect(g.supportLoss[0].escalated).toBe(true);
    expect(g.bridgeEvents.filter(e => e.kind === 'recoveryEscalated' && e.entity === t.id)).toHaveLength(1);
    // Free one berth: the protocol places it at the next tick, exactly once.
    g.entities.delete(parked[0]);
    steps(g, 2);
    expect(g.supportLoss).toEqual([]);
    expect(g.map.deck![g.cellOf(t)]).toBe(0);
    expect(g.bridgeEvents.filter(e => e.kind === 'supportLossResolved' && e.entity === t.id)).toHaveLength(1);
  });

  it('a recovery MCV is never granted onto a bridge deck (td frontier region with bridges)', () => {
    const td = CLASSIC_PACKS.find(p => p.id === 'td')!;
    const tuning = {
      structureHpMultiplier: 1, supplyCap: 0, upkeepPerPointPerMinute: 0, maxCompounds: 0, recoveryCreditCap: 0, recoveryBuildRoles: [],
      salvage: { percentOfCost: 25, decaySeconds: 600, mismatchFloorRatio: 0, scoreWeights: { structure: 1, unit: 1, tech: 0 } },
    };
    let made: Game | undefined;
    for (let seed = 1; seed < 300 && !made; seed++) {
      const spec = { ...worldgenSpecFor(td, WORLDGEN_DEFAULT, seed), bridges: 3 };
      if (!generateWorldMap(td, spec, seed).map.bridges?.length) continue;
      made = new Game({ pack: td, mapId: 'worldgen', seed, persistent: true, mmo: tuning, worldgen: spec,
        players: [{ name: 'A', faction: td.factions[0].id, ai: false }] });
    }
    const g = made!;
    const deck = g.map.bridges![0].spans[0].cells[0];
    // Recovery follows the loss of the base: nothing of theirs is left.
    for (const e of [...g.entities.values()]) if (e.owner === 0) g.entities.delete(e.id);
    g.enqueue(-1, { t: 'setRecovery', slot: 0, on: true });
    g.enqueue(-1, { t: 'grantRecovery', slot: 0, cell: deck });
    steps(g, 2);
    const mcv = [...g.entities.values()].find(e => e.owner === 0 && e.recoveryProtected && e.kind === 'unit');
    expect(mcv).toBeTruthy();
    expect(g.map.deck![g.cellOf(mcv!)]).toBe(0);
    expect(g.map.corridor![g.cellOf(mcv!)]).toBe(0);
  });

});

describe('single-region authoring (ENG-045 / ADR 016)', () => {
  it('rejects a bridge that reaches the region edge, where cross-region departures happen', () => {
    const base = PACK.maps.find(m => m.id === 'twin-fords')!;
    const pack = (bridges: NonNullable<typeof base.bridges>) => ({ ...PACK, maps: [{ ...base, id: 'edge-test', bridges }] });
    const make = (bridges: NonNullable<typeof base.bridges>) => new Game({ pack: pack(bridges), mapId: 'edge-test', seed: 1, worms: 0, players: [
      { name: 'A', faction: PACK.factions[0].id, ai: false }, { name: 'B', faction: PACK.factions[1].id, ai: false }] });
    expect(() => make([{ x1: 27, y1: 0, x2: 35, y2: 0 }])).toThrow(/region edge/);
    expect(() => make([{ x1: 27, y1: 62, x2: 35, y2: 62 }])).toThrow(/region edge/);
    expect(() => make([{ x1: 27, y1: 30, x2: 35, y2: 30 }])).not.toThrow();
  });
});
