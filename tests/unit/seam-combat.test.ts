// THU-2943 stage 5: combat across region seams. The target region is the only
// authority over its entities: shots planned from the neighbour's units are
// applied by the target's own simulation ('seamHit'), re-validated there.
import { describe, expect, it } from 'vitest';
import { Game, LEPTONS, PACKS, passable, type Entity } from '../../packages/fusion/dist/index.js';
import { planSeamFire, type SeamSide } from '../../apps/service/src/mmo/seam-combat';

const TD = PACKS.td;
const TUNING = {
  structureHpMultiplier: 3, supplyCap: 60, upkeepPerPointPerMinute: 1, maxCompounds: 3,
  recoveryCreditCap: 4000, recoveryBuildRoles: ['yard', 'power', 'refinery', 'barracks', 'factory'],
  salvage: { percentOfCost: 25, decaySeconds: 600, mismatchFloorRatio: 0, scoreWeights: { structure: 1, unit: 1, tech: 0 } },
};

function region(seed: number, pids: string[]) {
  return new Game({
    pack: TD, mapId: TD.maps[0].id, seed, persistent: true, mmo: TUNING as never,
    players: pids.map((pid, i) => ({ name: pid, playerId: pid, faction: TD.factions[i % TD.factions.length].id, ai: false })),
  });
}
const side = (g: Game): SeamSide => ({ game: g, slotFor: pid => { const i = g.players.findIndex(p => p.pid === pid); return i < 0 ? undefined : i; } });

/** Free vehicle cell in column x, from row y0 down. */
function freeCell(g: Game, x: number, y0 = 8): number {
  for (let y = y0; y < g.map.h - 2; y++) {
    const i = y * g.map.w + x;
    if (passable(g.pack, g.map, i, 'vehicle') && !g.map.occupied[i] && !g.unitInCell(i)) return i;
  }
  throw new Error('no free cell');
}

function setup() {
  // A lies west of B. 'red' stands at A's east edge, 'blue' just inside B's west edge.
  const a = region(11, ['red', 'blue']), b = region(12, ['blue', 'red']);
  for (const g of [a, b]) for (const p of g.players) p.newcomerProtected = false;
  const ca = freeCell(a, a.map.w - 1);
  const row = Math.floor(ca / a.map.w);
  const cb = freeCell(b, 0, row);
  const shooter = a.spawnUnit('mediumtank', 0, ca);
  const target = b.spawnUnit('mediumtank', 0, cb);
  return { a, b, shooter, target };
}

describe('seam combat (THU-2943)', () => {
  it('plans a shot from across the seam and the target region applies it', () => {
    const { a, b, shooter, target } = setup();
    const memory = new Map<number, number>();
    const shots = planSeamFire(side(b), side(a), 'west', memory);
    expect(shots).toHaveLength(1);
    expect(shots[0]).toMatchObject({ target: target.id, weapon: a.weaponOf(shooter)!.id, by: 1 });
    expect(shots[0].fx).toBe(shooter.x - a.map.w * LEPTONS); // west of B's map, in B's frame
    const hp = target.hp;
    b.enqueue(-1, { t: 'seamHit', ...shots[0] }, b.tick + 1);
    b.step();
    expect(target.hp).toBeLessThan(hp);
    // Rate of fire holds across passes.
    expect(planSeamFire(side(b), side(a), 'west', memory)).toEqual([]);
  });

  it('never fires on allies, the same player, or newcomer-protected targets', () => {
    let s = setup();
    s.a.players[0].ally = 5; s.b.players[0].ally = 5;
    expect(planSeamFire(side(s.b), side(s.a), 'west', new Map())).toEqual([]);
    s = setup();
    s.b.players[0].newcomerProtected = true;
    expect(planSeamFire(side(s.b), side(s.a), 'west', new Map())).toEqual([]);
    s = setup();
    s.b.players[0].pid = 'red';
    expect(planSeamFire(side(s.b), side(s.a), 'west', new Map())).toEqual([]);
  });

  it('re-validates on apply: out of reach, allied, protected or unknown shots do nothing', () => {
    const { a, b, shooter, target } = setup();
    const w = a.weaponOf(shooter)!;
    const base = { target: target.id, weapon: w.id, by: -1, rank: 0, fx: target.x - w.range - 3 * LEPTONS, fy: target.y };
    const hp = target.hp;
    const fire = (cmd: typeof base) => { b.enqueue(-1, { t: 'seamHit', ...cmd }, b.tick + 1); b.step(); };
    fire(base); // out of reach (target moved)
    fire({ ...base, fx: target.x - LEPTONS, weapon: 'no-such-weapon' });
    fire({ ...base, fx: target.x - LEPTONS, target: 999_999 });
    fire({ ...base, fx: target.x - LEPTONS, by: 0 }); // the owner's own slot
    b.players[0].newcomerProtected = true;
    fire({ ...base, fx: target.x - LEPTONS });
    expect(target.hp).toBe(hp);
    b.players[0].newcomerProtected = false;
    fire({ ...base, fx: target.x - LEPTONS });
    expect(target.hp).toBeLessThan(hp);
  });

  it('is deterministic: the same journaled shots give the same checksum', () => {
    const run = () => {
      const { a, b } = setup();
      const memory = new Map<number, number>();
      for (let pass = 0; pass < 20; pass++) {
        for (const s of planSeamFire(side(b), side(a), 'west', memory)) b.enqueue(-1, { t: 'seamHit', ...s }, b.tick + 1);
        for (let t = 0; t < 15; t++) { a.step(); b.step(); }
      }
      return b.checksum();
    };
    expect(run()).toBe(run());
  });

  it('is a no-op outside the persistent profile', () => {
    const g = new Game({ pack: TD, mapId: TD.maps[0].id, seed: 3, players: [{ name: 'x', faction: TD.factions[0].id, ai: false }, { name: 'y', faction: TD.factions[1].id, ai: false }] });
    const u: Entity = g.spawnUnit('mediumtank', 0, freeCell(g, 3));
    const hp = u.hp;
    g.enqueue(-1, { t: 'seamHit', target: u.id, weapon: g.weaponOf(u)!.id, by: -1, rank: 0, fx: u.x - LEPTONS, fy: u.y }, g.tick + 1);
    g.step();
    expect(u.hp).toBe(hp);
  });
});
