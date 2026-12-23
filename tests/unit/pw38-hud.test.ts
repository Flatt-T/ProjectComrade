// PW38: the persistent-world HUD explains placement and deploy refusals with the
// engine's own rule, and always offers one sensible next step.
import { describe, expect, it } from 'vitest';
import { PACKS, Game, type PlaceBlock } from '../../packages/fusion/src/index';
import { PERSISTENT_RULES_V1 } from '../../packages/contracts/src/mmo';
import { PLACE_TEXT, itemName, nextStep, rejectText, type HudFacts } from '../../apps/web/src/pw-hud';

const PACK = PACKS['td'];
const MAP = 'td-tiberium-gardens'; // 80x80, clear terrain

function game(seed = 7) {
  return new Game({
    pack: PACK, mapId: MAP, seed, persistent: true,
    players: [{ name: 'Builder', faction: 'gdi', ai: false }, { name: 'Neighbour', faction: 'nod', ai: false }],
    mmo: {
      structureHpMultiplier: PERSISTENT_RULES_V1.structureHpMultiplier,
      supplyCap: PERSISTENT_RULES_V1.armySupply.cap,
      upkeepPerPointPerMinute: PERSISTENT_RULES_V1.armySupply.upkeepPerPointPerMinute,
      maxCompounds: PERSISTENT_RULES_V1.maxCompounds,
    },
  });
}

describe('Game.placeBlock (PW38)', () => {
  it('agrees with canPlace on every cell, for every structure, with and without the build radius', () => {
    const g = game();
    const me = g.players[0];
    g.spawnStructure('fact', 0, 30, 30);
    const items = Object.keys(g.pack.structures).slice(0, 12);
    let checked = 0;
    for (const item of items) for (let y = 0; y < g.map.h; y += 3) for (let x = 0; x < g.map.w; x += 3) {
      for (const ignore of [false, true]) {
        expect(g.placeBlock(me, item, x, y, ignore) === null).toBe(g.canPlace(me, item, x, y, ignore));
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(5000);
  });

  it('names the rule that refused the spot', () => {
    const g = game();
    const me = g.players[0];
    const yard = g.spawnStructure('fact', 0, 30, 30);
    expect(g.placeBlock(me, 'nuke', yard.cx, yard.cy)).toBe('occupied');
    expect(g.placeBlock(me, 'nuke', g.map.w - 1, g.map.h - 1)).toBe('bounds');
    expect(g.placeBlock(me, 'nuke', 70, 70)).toBe('range');
    expect(g.placeBlock(me, 'no-such-building', 32, 32)).toBe('unknown');
    // Somewhere inside the build radius is open ground, and placing there is allowed.
    let open: [number, number] | null = null;
    for (let r = 1; r <= g.pack.buildRadius && !open; r++) for (let dy = -r; dy <= r && !open; dy++) for (let dx = -r; dx <= r && !open; dx++) {
      if (g.placeBlock(me, 'nuke', yard.cx + dx, yard.cy + dy) === null) open = [yard.cx + dx, yard.cy + dy];
    }
    expect(open).not.toBeNull();
  });

  it('has player-facing text for every rule', () => {
    const rules: PlaceBlock[] = ['unknown', 'compoundCap', 'bounds', 'occupied', 'uneven', 'corridor', 'needsWater', 'terrain', 'concrete', 'unit', 'range'];
    for (const r of rules) expect(PLACE_TEXT[r]).toMatch(/\w{4,}/);
    expect(Object.keys(PLACE_TEXT).sort()).toEqual([...rules].sort());
  });
});

describe('Game.deployBlock (PW38)', () => {
  it('matches what deploy() actually does', () => {
    const g = game();
    const mcvType = Object.values(g.pack.units).find(u => u.deploysTo)!.id;
    // Open ground: the query says yes and the deploy succeeds.
    const free = g.spawnUnit(mcvType, 0, 20 * 80 + 20);
    expect(g.deployBlock(free)).toBeNull();
    // Hemmed in by a building: the query says why and the deploy is refused.
    const blocker = g.spawnStructure('fact', 0, 50, 50);
    const stuck = g.spawnUnit(mcvType, 0, (blocker.cy + 1) * 80 + blocker.cx + 1);
    expect(g.deployBlock(stuck)).toBe('occupied');
    g.enqueue(0, { t: 'deploy', ids: [free.id, stuck.id] });
    for (let i = 0; i < 4; i++) g.step();
    expect(g.entities.has(free.id)).toBe(false);
    expect(g.entities.get(stuck.id)?.hp).toBeGreaterThan(0);
  });
});

describe('itemName', () => {
  it('uses the display name, including upgrades and Starport orders', () => {
    expect(itemName(PACK, 'nuke')).toBe(PACK.structures['nuke']!.name);
    expect(itemName(PACK, 'upgrade:nuke')).toBe(`Upgrade ${PACK.structures['nuke']!.name}`);
    expect(itemName(PACK, 'unknown-thing')).toBe('unknown-thing');
  });
});

describe('nextStep', () => {
  const base: HudFacts = {
    connected: true, recovering: false, structures: 3, mcvs: 0, powerGen: 100, powerUse: 40,
    hasRefinery: true, readyToPlace: null, placing: false, canTrainInfantry: true, building: false,
  };
  it('is silent while the base is running', () => expect(nextStep(base)).toBeNull());
  it('puts the connection first', () => expect(nextStep({ ...base, connected: false, structures: 0 })).toMatch(/Reconnecting/));
  it('steps aside while placing', () => expect(nextStep({ ...base, placing: true, powerGen: 0 })).toBeNull());
  it('never offers to place a READY building when no base is left to place it by', () => {
    expect(nextStep({ ...base, readyToPlace: 'Power Plant', structures: 0, mcvs: 1 })).toMatch(/MCV/);
    expect(nextStep({ ...base, readyToPlace: 'Power Plant', structures: 0, mcvs: 0, recovering: true })).toMatch(/on its way/);
    // Before recovery is granted the client cannot tell home from elsewhere: never tell a player at home to leave.
    expect(nextStep({ ...base, structures: 0, mcvs: 0 })).toMatch(/home compound a protected MCV arrives/);
  });
  it('points at a finished building before anything else', () =>
    expect(nextStep({ ...base, readyToPlace: 'Power Plant', powerGen: 0 })).toMatch(/Power Plant is ready/));
  it('walks a new player through the starter chain', () => {
    expect(nextStep({ ...base, structures: 0, mcvs: 1 })).toMatch(/MCV/);
    expect(nextStep({ ...base, powerGen: 0, powerUse: 0, hasRefinery: false, canTrainInfantry: false })).toMatch(/power plant/);
    expect(nextStep({ ...base, hasRefinery: false, canTrainInfantry: false })).toMatch(/refinery/);
    expect(nextStep({ ...base, canTrainInfantry: false })).toMatch(/barracks/);
  });
  it('warns about low power with the numbers', () => expect(nextStep({ ...base, powerGen: 50, powerUse: 80 })).toMatch(/50\/80/));
  it('gives the recovery action', () => {
    expect(nextStep({ ...base, recovering: true })).toMatch(/end it early/);
    expect(nextStep({ ...base, recovering: true, structures: 0 })).toMatch(/MCV is on its way/);
    expect(nextStep({ ...base, recovering: true, powerGen: 0, powerUse: 0 })).toMatch(/power plant, then barracks/);
    expect(nextStep({ ...base, recovering: true, canTrainInfantry: false })).toMatch(/build barracks to finish recovery/);
  });
  it('does not nag about the next building while one is under way', () =>
    expect(nextStep({ ...base, powerGen: 0, powerUse: 0, building: true, hasRefinery: false })).toBeNull());
});

describe('rejectText', () => {
  it('explains the refusals a player can trigger, and never shows a raw code', () => {
    expect(rejectText('WORLD_EDGE')).toMatch(/end of the world/);
    expect(rejectText('NOT_SELLABLE')).toMatch(/cannot be sold/);
    expect(rejectText('SOME_NEW_CODE')).toBe('Order rejected: some new code.');
    expect(rejectText(undefined)).toBe('Order rejected.');
  });
});
