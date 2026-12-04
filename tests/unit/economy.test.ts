// THU-2944: sect doctrine and territory economy in the persistent engine.
import { describe, expect, it } from 'vitest';
import {
  CONTESTED, DOCTRINES_V1, ECONOMY_V1, Game, LEPTONS, PACKS, TERRITORY_V1, armsClass, captureGame, claimIncome,
  computeTerritory, doctrineFor, groupKey, restoreGame, worldAllowedDefs, worldPack, defaultWorldLoadout, mashupCatalogue,
  type Entity,
} from '../../packages/fusion/src/index';

const TD = PACKS.td;

describe('territory claims', () => {
  const W = 30, H = 30;
  /** A square ring; with posts=true only every other cell (1-cell gaps). */
  const ring = (x0: number, y0: number, x1: number, y1: number, posts = false) => {
    const cells: number[] = [];
    const keep = (x: number, y: number) => !posts || (x + y) % 2 === 0;
    for (let x = x0; x <= x1; x++) for (const y of [y0, y1]) if (keep(x, y)) cells.push(y * W + x);
    for (let y = y0 + 1; y < y1; y++) for (const x of [x0, x1]) if (keep(x, y)) cells.push(y * W + x);
    return cells;
  };
  const none = new Uint8Array(W * H);
  const t = { ...TERRITORY_V1, linkCells: 1 };

  it('a closed perimeter claims the land inside and its border band', () => {
    const owner = computeTerritory(W, H, none, [{ key: 7, cells: ring(5, 5, 20, 20) }], t);
    expect(owner[12 * W + 12]).toBe(7);
    expect(owner[5 * W + 5]).toBe(7);
    expect(owner[1 * W + 1]).toBe(0);
    expect(owner[25 * W + 25]).toBe(0);
  });

  it('small gaps still close within linkCells, a wide gap does not', () => {
    const gappy = ring(5, 5, 20, 20, true); // every other post: 1-cell gaps
    expect(computeTerritory(W, H, none, [{ key: 7, cells: gappy }], t)[12 * W + 12]).toBe(7);
    const open = ring(5, 5, 20, 20).filter(c => !(c % W >= 10 && c % W <= 15 && Math.floor(c / W) === 5));
    expect(computeTerritory(W, H, none, [{ key: 7, cells: open }], t)[12 * W + 12]).toBe(0);
  });

  it('rock closes a border, but a rock-sealed pocket away from the owner is nobody\'s', () => {
    const rock = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) rock[y * W + 15] = 1; // a ridge splitting the map
    // Walls on the west side only: west half from x=5..14 closed against the ridge.
    const cells: number[] = [];
    for (let x = 5; x <= 14; x++) { cells.push(5 * W + x); cells.push(20 * W + x); }
    for (let y = 5; y <= 20; y++) cells.push(y * W + 5);
    const owner = computeTerritory(W, H, rock, [{ key: 9, cells }], t);
    expect(owner[12 * W + 10]).toBe(9);
    expect(owner[12 * W + 15]).toBe(0); // the ridge itself is never claimed
    expect(owner[12 * W + 22]).toBe(0);
  });

  it('too small an enclosure claims nothing, and overlapping claims are contested', () => {
    expect(computeTerritory(W, H, none, [{ key: 3, cells: ring(5, 5, 7, 7) }], { ...t, minCells: 16 })[6 * W + 6]).toBe(0);
    const both = computeTerritory(W, H, none, [{ key: 3, cells: ring(4, 4, 20, 20) }, { key: 5, cells: ring(8, 8, 16, 16) }], t);
    expect(both[12 * W + 12]).toBe(CONTESTED);
    expect(both[6 * W + 6]).toBe(3);
  });

  it('income scales with area and is capped', () => {
    expect(claimIncome(1000, TERRITORY_V1)).toBe(120);
    expect(claimIncome(1e6, TERRITORY_V1)).toBe(claimIncome(TERRITORY_V1.maxIncomeCells, TERRITORY_V1));
    expect(groupKey(3, -1)).not.toBe(groupKey(3, 0));
  });
});

describe('sect doctrine', () => {
  it('lower-class arms earn skills; top-class arms pay upkeep', () => {
    expect(doctrineFor(100, DOCTRINES_V1)).toMatchObject({ costDiscount: 0, moveSpeed: 0, upkeepSurcharge: 0 });
    const weak = doctrineFor(50, DOCTRINES_V1);
    expect(weak).toMatchObject({
      costDiscount: DOCTRINES_V1.maxCostDiscountPercent, buildSpeed: DOCTRINES_V1.maxBuildSpeedPercent,
      moveSpeed: DOCTRINES_V1.maxMoveSpeedPercent, sightCells: DOCTRINES_V1.maxSightCells, upkeepSurcharge: 0,
    });
    expect(weak.fieldRepair).toBeGreaterThan(0);
    expect(weak.veterancy).toBeGreaterThan(0);
    expect(doctrineFor(300, DOCTRINES_V1).upkeepSurcharge).toBe(DOCTRINES_V1.maxUpkeepSurchargePercent);
    const mid = doctrineFor(80, DOCTRINES_V1);
    expect(mid.costDiscount).toBeGreaterThan(0);
    expect(mid.costDiscount).toBeLessThan(weak.costDiscount);
  });

  it('every sect in the world catalogue is classed, and the classes genuinely differ', () => {
    const wp = worldPack().pack;
    const cat = mashupCatalogue();
    const base = defaultWorldLoadout();
    const classes = (cat.choices.infantry ?? []).map(c => {
      const allowed = new Set(worldAllowedDefs({ structures: base.structures, infantry: c.key }));
      return armsClass(wp, id => allowed.has(id));
    });
    expect(classes.length).toBeGreaterThan(5);
    expect(Math.min(...classes)).toBeLessThan(90);
    expect(Math.max(...classes)).toBeGreaterThan(110);
  });
});

// A two-player persistent region with the economy on.
function region(economy = true) {
  const g = new Game({
    pack: TD, mapId: TD.maps[0].id, seed: 11, persistent: true,
    mmo: { structureHpMultiplier: 1, supplyCap: 0, upkeepPerPointPerMinute: 0, maxCompounds: 0 },
    players: [0, 1].map(i => ({ name: `P${i}`, faction: TD.factions[i].id, ai: false })),
  });
  for (const e of [...g.entities.values()]) g.entities.delete(e.id);
  g.map.occupied.fill(0);
  if (economy) { g.enqueue(-1, { t: 'setEconomy', economy: ECONOMY_V1 }, g.tick + 1); g.step(); }
  return g;
}
const clearCell = (g: Game, x: number, y: number) => {
  const t = TD.terrains[g.map.terrain[y * g.map.w + x]];
  return t.foot && t.vehicle && !t.water;
};
/** A ring of sandbags for `slot` around (x0,y0)-(x1,y1), on buildable ground only. */
function wallRing(g: Game, slot: number, x0: number, y0: number, x1: number, y1: number) {
  for (let x = x0; x <= x1; x++) for (const y of [y0, y1]) if (clearCell(g, x, y)) g.spawnStructure('sbag', slot, x, y);
  for (let y = y0 + 1; y < y1; y++) for (const x of [x0, x1]) if (clearCell(g, x, y)) g.spawnStructure('sbag', slot, x, y);
}
function openSpot(g: Game, size: number): { x: number; y: number } {
  for (let y = 2; y + size < g.map.h - 2; y++) for (let x = 2; x + size < g.map.w - 2; x++) {
    let ok = true;
    for (let j = -1; j <= size + 1 && ok; j++) for (let i = -1; i <= size + 1 && ok; i++) if (!clearCell(g, x + i, y + j)) ok = false;
    if (ok) return { x, y };
  }
  throw new Error('no open ground');
}
const stepTo = (g: Game, tick: number) => { while (g.tick < tick) g.step(); };

describe('territory in the engine', () => {
  it('is off until a journaled setEconomy, so older regions replay unchanged', () => {
    const g = region(false);
    const s = openSpot(g, 10);
    wallRing(g, 0, s.x, s.y, s.x + 10, s.y + 10);
    stepTo(g, 300);
    expect(g.territory).toBeNull();
    expect(g.claimedCells(0)).toBe(0);
  });

  it('a walled base claims land, earns income each minute and repairs at home', () => {
    const g = region();
    const s = openSpot(g, 10);
    wallRing(g, 0, s.x, s.y, s.x + 10, s.y + 10);
    g.recomputeTerritory();
    expect(g.claimedCells(0)).toBeGreaterThan(80);
    expect(g.claimedCells(1)).toBe(0);
    const inside = g.spawnUnit(TD.units.e1 ? 'e1' : Object.keys(TD.units)[0], 0, (s.y + 5) * g.map.w + s.x + 5)!;
    inside.hp = Math.floor(inside.maxHp / 2);
    const before = g.players[0].credits, other = g.players[1].credits;
    stepTo(g, Math.ceil((g.tick + 1) / 900) * 900);
    expect(g.players[0].credits - before).toBe(claimIncome(g.claimedCells(0), TERRITORY_V1));
    expect(g.players[1].credits).toBe(other);
    expect(inside.hp).toBeGreaterThan(Math.floor(inside.maxHp / 2));
  });

  it('slows and exposes uninvited intruders, unless granted crossing', () => {
    const g = region();
    const s = openSpot(g, 12);
    wallRing(g, 0, s.x, s.y, s.x + 12, s.y + 12);
    g.recomputeTerritory();
    const unitType = Object.values(TD.units).find(u => u.kind === 'vehicle' && !u.harvester && !u.deploysTo)!.id;
    const run = (granted: boolean) => {
      const h = region();
      wallRing(h, 0, s.x, s.y, s.x + 12, s.y + 12);
      h.recomputeTerritory();
      if (granted) { h.enqueue(0, { t: 'setCrossing', slot: 0, to: 1, on: true }, h.tick + 1); h.step(); }
      const u = h.spawnUnit(unitType, 1, (s.y + 3) * h.map.w + s.x + 3)! as Entity;
      h.enqueue(1, { t: 'move', ids: [u.id], x: s.x + 9, y: s.y + 3 }, h.tick + 1);
      const x0 = u.x;
      for (let i = 0; i < 20; i++) h.step();
      while (h.tick % 4) h.step();
      return { moved: u.x - x0, seen: h.players[0].visible[h.cellOf(u)] };
    };
    const stranger = run(false), guest = run(true);
    expect(stranger.moved).toBeGreaterThan(0);
    expect(stranger.moved).toBeLessThan(guest.moved);
    expect(stranger.seen).toBe(1);
    expect(g.territory![(s.y + 3) * g.map.w + s.x + 3]).toBe(g.claimKey(0));
  });

  it('allies who hold land may trade credits; outsiders and landless alliances may not', () => {
    const g = region();
    const s = openSpot(g, 10);
    for (const slot of [0, 1]) { g.enqueue(-1, { t: 'setAlly', slot, ally: 4 }, g.tick + 1); }
    g.step();
    g.players[0].credits = 1000; g.players[1].credits = 0;
    g.enqueue(0, { t: 'tradeCredits', slot: 0, to: 1, amount: 300 }, g.tick + 1); g.step();
    expect(g.players[1].credits).toBe(0); // no land yet
    wallRing(g, 0, s.x, s.y, s.x + 10, s.y + 10);
    g.recomputeTerritory();
    g.enqueue(0, { t: 'tradeCredits', slot: 0, to: 1, amount: 300 }, g.tick + 1); g.step();
    expect(g.players[1].credits).toBe(300);
    expect(g.players[0].credits).toBe(700);
    g.enqueue(0, { t: 'tradeCredits', slot: 0, to: 1, amount: 5000 }, g.tick + 1); g.step();
    expect(g.players[0].credits).toBe(0);
    expect(g.players[1].credits).toBe(1000);
  });

  it('survives snapshot and restore exactly', () => {
    const g = region();
    const s = openSpot(g, 10);
    wallRing(g, 0, s.x, s.y, s.x + 10, s.y + 10);
    stepTo(g, 160);
    const snap = captureGame(g, { seed: 11 });
    const r = restoreGame(snap, [TD]);
    expect(Array.from(r.territory!)).toEqual(Array.from(g.territory!));
    stepTo(g, 1900); stepTo(r, 1900);
    expect(r.checksum()).toBe(g.checksum());
    expect(r.players[0].credits).toBe(g.players[0].credits);
    expect(g.claimedCells(0)).toBeGreaterThan(0);
  });

  it('applies sect doctrine to unit prices', () => {
    const g = region();
    const cls = g.sectDoctrine(0);
    const id = Object.values(TD.units).find(u => u.kind === 'infantry' && u.cost > 0)!.id;
    expect(g.costOf(id, g.players[0])).toBe(Math.floor((TD.units[id].cost * (100 - cls.costDiscount)) / 100));
    expect(LEPTONS).toBeGreaterThan(0);
  });
});
