// Land handling for persistent regions: unit spacing, contained resource
// fields and building room, all off until one journaled setLand.
import { describe, expect, it } from 'vitest';
import { Game, PACKS, captureGame, restoreGame } from '../../packages/fusion/src/index';

const TD = PACKS.td;
const LAND = { unitSpacing: true, containFields: true, clearRadius: 6 };

function region() {
  const g = new Game({
    pack: TD, mapId: TD.maps[0].id, seed: 11, persistent: true,
    mmo: { structureHpMultiplier: 1, supplyCap: 0, upkeepPerPointPerMinute: 0, maxCompounds: 0 },
    players: [0, 1].map(i => ({ name: `P${i}`, faction: TD.factions[i].id, ai: false })),
  });
  for (const e of [...g.entities.values()]) g.entities.delete(e.id);
  g.map.occupied.fill(0);
  return g;
}
const open = (g: Game, x: number, y: number) => {
  const t = TD.terrains[g.map.terrain[y * g.map.w + x]];
  return t.foot && t.vehicle && !t.water && !g.map.resKind[y * g.map.w + x];
};
/** A straight run of `len` open cells on one row. */
function lane(g: Game, len: number): { x: number; y: number } {
  for (let y = 3; y < g.map.h - 3; y++) for (let x = 3; x + len < g.map.w - 3; x++) {
    let ok = true;
    for (let i = 0; i < len && ok; i++) for (let j = -1; j <= 1 && ok; j++) if (!open(g, x + i, y + j)) ok = false;
    if (ok) return { x, y };
  }
  throw new Error('no lane');
}
const tank = () => Object.keys(TD.units).find(id => TD.units[id].kind === 'vehicle' && !TD.units[id].harvester && !!TD.units[id].weapon)!;
const adopt = (g: Game) => { g.enqueue(-1, { t: 'setLand', land: LAND }, g.tick + 1); g.step(); };
const run = (g: Game, n: number) => { for (let i = 0; i < n; i++) g.step(); };

describe('land handling', () => {
  it('is off until a journaled setLand: units still stack as before', () => {
    const g = region();
    const { x, y } = lane(g, 8);
    const a = g.spawnUnit(tank(), 0, y * g.map.w + x + 6);
    const b = g.spawnUnit(tank(), 0, y * g.map.w + x);
    g.enqueue(0, { t: 'move', ids: [b.id], x: x + 6, y }, g.tick + 1);
    run(g, 300);
    expect(g.mmo?.land).toBeUndefined();
    // The move goal is spread off the parked tank; without spacing it drives through the lane.
    expect(g.cellOf(a)).toBe(y * g.map.w + x + 6);
  });

  it('a moving unit does not drive into a parked one, and goes round it', () => {
    const g = region();
    adopt(g);
    expect(g.mmo?.land?.unitSpacing).toBe(true);
    const { x, y } = lane(g, 10);
    const w = g.map.w;
    const blocker = g.spawnUnit(tank(), 0, y * w + x + 4);
    const mover = g.spawnUnit(tank(), 0, y * w + x);
    let sharedCell = false;
    // Path straight through the blocker's cell to the far end.
    g.enqueue(0, { t: 'move', ids: [mover.id], x: x + 9, y }, g.tick + 1);
    for (let i = 0; i < 400; i++) {
      g.step();
      if (g.cellOf(mover) === g.cellOf(blocker) && !mover.path.length) sharedCell = true;
    }
    expect(sharedCell).toBe(false);
    expect(g.cellOf(blocker)).toBe(y * w + x + 4);
    // It reaches (or stops beside) the goal rather than stalling behind the blocker.
    const m = g.cellOf(mover);
    expect(Math.abs((m % w) - (x + 9))).toBeLessThanOrEqual(1);
  });

  it('contains resource spread and clears building room round the starts', () => {
    const g = region();
    const { res, resKind, resHome, w } = g.map;
    // Fake a spread cell (kind differs from its home) next to a real field cell.
    const field = resKind.findIndex((k, i) => k > 0 && resHome[i] === k);
    expect(field).toBeGreaterThanOrEqual(0);
    let spread = -1;
    for (let i = 0; i < resKind.length; i++) if (!resKind[i] && !resHome[i] && open(g, i % w, Math.floor(i / w))) { spread = i; break; }
    resKind[spread] = resKind[field]; res[spread] = 100;
    // And a field cell sitting on a start.
    const s = g.map.starts[0], sc = s.y * w + s.x;
    resKind[sc] = resKind[field]; res[sc] = 100; resHome[sc] = resKind[field];
    adopt(g);
    expect(resKind[spread]).toBe(0);
    expect(resKind[sc]).toBe(0);
    expect(resHome[sc]).toBe(0);
    // Untouched fields away from the clearings keep their cells.
    const far = resKind.findIndex((k, i) => k > 0 && resHome[i] === k);
    expect(far).toBeGreaterThanOrEqual(0);
    // No spread happens afterwards: no resource appears on a cell that was not a field.
    const before = new Set<number>(); resKind.forEach((k, i) => { if (k) before.add(i); });
    run(g, 4000);
    for (let i = 0; i < resKind.length; i++) if (resKind[i]) expect(before.has(i)).toBe(true);
  });

  it('survives capture and restore: tuning kept, clearings re-applied to the regenerated fields', () => {
    const g = region();
    const s = g.map.starts[0], sc = s.y * g.map.w + s.x;
    adopt(g);
    const r = restoreGame(captureGame(g, { seed: 11 }), [TD]);
    expect(r.mmo?.land).toEqual(g.mmo?.land);
    expect(r.map.resHome[sc]).toBe(0);
    run(g, 50); run(r, 50);
    expect(captureGame(r, { seed: 11 })).toBe(captureGame(g, { seed: 11 }));
  });

  it('setToughness rescales structures once, keeping their health fraction', () => {
    const g = region();
    g.mmo!.structureHpMultiplier = 25;
    const { x, y } = lane(g, 6);
    const id = Object.keys(TD.structures).find(k => TD.structures[k].power > 0 && !TD.structures[k].wall)!;
    const s = g.spawnStructure(id, 1, x, y - 1);
    expect(s.maxHp).toBe(TD.structures[id].hp * 25);
    s.hp = Math.round(s.maxHp * 0.4);
    g.enqueue(-1, { t: 'setToughness', structureHpMultiplier: 5 }, g.tick + 1); g.step();
    expect(s.maxHp).toBe(TD.structures[id].hp * 5);
    expect(s.hp).toBe(Math.round(s.maxHp * 0.4));
    expect(g.mmo!.toughnessAdopted).toBe(true);
    // A second adoption changes nothing; new structures use the new multiplier.
    g.enqueue(-1, { t: 'setToughness', structureHpMultiplier: 50 }, g.tick + 1); g.step();
    expect(s.maxHp).toBe(TD.structures[id].hp * 5);
    const t = g.spawnStructure(id, 1, x + 3, y - 1);
    expect(t.maxHp).toBe(TD.structures[id].hp * 5);
  });
});
