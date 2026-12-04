// THU-2943 seamless world: regions are an invisible partition. Two live
// region runners in one world on adjacent layout tiles, REAL PostgreSQL. A
// seamMove carries a unit across the shared edge with no player-chosen
// region: the server resolves the neighbour from the layout, the unit leaves
// only through the named edge cell, arrives at the matching cell on the far
// side with the same identity and owner, and continues to its target.
// Requires MMO_TEST_DATABASE_URL.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeMmoDatabase, mmoOne, mmoQuery, resetMmoDatabase } from '../../apps/service/src/mmo/db.js';
import { acquireRegionLease, createRegion, releaseRegionLease } from '../../apps/service/src/mmo/store.js';
import { submitCommand, journalTail } from '../../apps/service/src/mmo/commands.js';
import { RegionRunner } from '../../apps/service/src/mmo/runner.js';
import { createWorldHandler } from '../../apps/service/src/mmo/world.js';
import { seedFixtureWorld, type FixtureWorld } from '../../apps/service/src/mmo/fixture.js';
import { ensureWorldLayout, neighbourRegion, placeNewRegion, spiralCell, tileOf } from '../../apps/service/src/mmo/layout.js';
import { BORDER_BAND, BORDER_SIGHT, borderView } from '../../apps/service/src/mmo/border-view.js';
import { planSeamFire } from '../../apps/service/src/mmo/seam-combat.js';
import { PACKS, LEPTONS, passable } from '../../packages/fusion/src/index.js';
import { PERSISTENT_RULES_V1, MMO_PROTOCOL, mmoEntityId, type MmoCommandMessage, type MmoWorldAction } from '../../packages/contracts/src/index.js';

const DB_URL = process.env.MMO_TEST_DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 30_000, stepMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await predicate()) return; await sleep(stepMs); }
  throw new Error('waitFor timed out');
}

describe('world layout spiral', () => {
  it('walks outward deterministically without repeats', () => {
    const seen = new Set<string>();
    for (let n = 0; n < 49; n++) { const [x, y] = spiralCell(n); seen.add(`${x},${y}`); expect(Math.max(Math.abs(x), Math.abs(y))).toBeLessThanOrEqual(3); }
    expect(seen.size).toBe(49);
    expect([0, 1, 2].map(spiralCell)).toEqual([[0, 0], [1, 0], [1, 1]]);
  });
});

describeDb('seamless world hand-over (THU-2943, real PostgreSQL + two runners)', () => {
  let fx: FixtureWorld;
  let a: RegionRunner, b: RegionRunner, destId: string;

  async function act(runner: RegionRunner, regionId: string, playerId: string, action: MmoWorldAction) {
    const fence = { workerId: fx.workerId, epoch: runner.authorityEpoch! };
    const commandId = randomUUID();
    const rawMessage: MmoCommandMessage = {
      protocol: 'comrade.mmo.v1', type: 'command', commandId, regionId,
      seenEpoch: fence.epoch, lastSeenEventSeq: '0', action: action as MmoCommandMessage['action'],
    };
    const tail = await journalTail(regionId);
    await submitCommand({ playerId, rawMessage, fence, tick: tail ? BigInt(tail.tick) : 0n });
    let result: { accepted?: boolean; reason?: string; moved?: { transferId: string }[] } | undefined;
    await waitFor(async () => {
      const ev = await mmoOne<{ application_result: unknown }>(
        `select application_result from region_event where region_id = $1 and payload->>'commandId' = $2 and applied_at is not null`,
        [regionId, commandId]);
      result = (ev?.application_result ?? undefined) as typeof result;
      return result !== undefined;
    });
    return result!;
  }

  beforeAll(async () => {
    process.env.MMO_DATABASE_URL = DB_URL;
    await resetMmoDatabase();
    const pack = PACKS['td'];
    const mapId = 'td-tiberium-gardens';
    fx = await seedFixtureWorld({ leaseMs: 300_000, playerCount: 2, mapId });
    await releaseRegionLease(fx.regionId, fx.workerId);
    destId = randomUUID();
    const p0 = fx.players[0];
    await createRegion({
      regionId: destId, worldId: fx.worldId, label: 'east-region',
      seed: { sim: { packId: pack.id, mapId, seed: 777, players: [{ playerId: p0.playerId, name: p0.displayName, faction: pack.factions[0].id }] } },
      rulesetVersion: MMO_PROTOCOL, engineArtifactSha256: 'fixture-engine-sha',
    });
    await acquireRegionLease({ regionId: destId, workerId: fx.workerId, leaseMs: 300_000 });
    await mmoQuery(`update region set lifecycle = 'active' where region_id = $1`, [destId]);
    // The fixture region predates the layout (legacy island); the new one is placed contiguously.
    await placeNewRegion(fx.worldId, destId);
    const mk = (regionId: string) => new RegionRunner({
      regionId, workerId: fx.workerId, leaseMs: 60_000, tickMs: 5, pollMs: 20,
      worldHandler: createWorldHandler(PERSISTENT_RULES_V1), log: () => undefined,
      // Both regions are watched, as the seam hold keeps them in service.
      liveSubscribers: () => true,
    });
    a = mk(fx.regionId); b = mk(destId);
    await a.start(); await b.start();
    await waitFor(() => a.currentGame!.players.length >= 2 && b.currentGame!.players.length >= 1);
  }, 90_000);

  afterAll(async () => {
    await a?.stop().catch(() => undefined);
    await b?.stop().catch(() => undefined);
    await closeMmoDatabase();
  });

  it('tiles pre-layout regions as legacy islands and new regions contiguously, with neighbours', async () => {
    await ensureWorldLayout(fx.worldId);
    expect(await tileOf(fx.regionId)).toMatchObject({ tile_x: 0, tile_y: 0, kind: 'legacy' });
    expect(await tileOf(destId)).toMatchObject({ tile_x: 1, tile_y: 0, kind: 'contiguous' });
    expect(await neighbourRegion(fx.regionId, 'east')).toBe(destId);
    expect(await neighbourRegion(destId, 'west')).toBe(fx.regionId);
    expect(await neighbourRegion(fx.regionId, 'north')).toBeNull();
  });

  it('carries a unit across the east seam to the matching cell, same identity, and on to its target', async () => {
    const g = a.currentGame!;
    const { w, h } = g.map;
    // A unit two cells from the NORTH edge but sent EAST: it must not leave early northwards.
    let start = -1, row = -1;
    for (let y = 2; y < h - 2 && start < 0; y++) for (let x = w - 12; x < w - 6; x++) {
      const i = y * w + x;
      if (y === 2 && passable(g.pack, g.map, i, 'vehicle') && !g.map.occupied[i] && passable(g.pack, g.map, y * w + (w - 1), 'vehicle')) { start = i; row = y; break; }
    }
    if (start < 0) for (let y = 3; y < h - 3 && start < 0; y++) {
      const x = w - 8, i = y * w + x;
      if (passable(g.pack, g.map, i, 'vehicle') && !g.map.occupied[i] && passable(g.pack, g.map, y * w + (w - 1), 'vehicle')) { start = i; row = y; }
    }
    expect(start).toBeGreaterThan(0);
    const tank = g.spawnUnit('lighttank', 0, start);
    tank.hp = Math.floor(tank.maxHp * 0.6);
    const ref = mmoEntityId(fx.regionId, tank.id);
    const res = await act(a, fx.regionId, fx.players[0].playerId,
      { t: 'seamMove', entityIds: [ref], edge: 'east', along: row, toX: 6, toY: row } as MmoWorldAction);
    expect(res.accepted).toBe(true);
    const transferId = res.moved![0].transferId;
    const row0 = await mmoOne<{ dest_region_id: string }>('select dest_region_id from region_transfer where transfer_id = $1', [transferId]);
    expect(row0!.dest_region_id).toBe(destId); // chosen by the layout, not the player
    await waitFor(async () => (await mmoOne<{ state: string }>('select state from region_transfer where transfer_id = $1', [transferId]))?.state === 'COMPLETED', 45_000);
    expect(a.currentGame!.entities.has(tank.id)).toBe(false);
    const arrived = [...b.currentGame!.entities.values()].filter(e => e.durableId === transferId);
    expect(arrived).toHaveLength(1);
    const u = arrived[0];
    expect(b.currentGame!.players[u.owner].pid).toBe(fx.players[0].playerId);
    expect(u.hp).toBe(Math.floor(tank.maxHp * 0.6));
    // Entered on the west edge near the same row, then heads for its target.
    const bw = b.currentGame!.map.w;
    await waitFor(() => Math.floor(u.x / LEPTONS) >= 5 || (u.order === 'idle' && Math.floor(u.x / LEPTONS) >= 1), 20_000);
    expect(Math.abs(Math.floor(u.y / LEPTONS) - row)).toBeLessThanOrEqual(4);
    expect(Math.floor(u.x / LEPTONS)).toBeLessThan(bw / 2);
  }, 90_000);

  it('refuses a crossing at the edge of the world', async () => {
    const g = a.currentGame!;
    const any = [...g.entities.values()].find(e => e.owner === 0 && e.kind === 'unit' && e.hp > 0 && !e.carriedBy)!;
    const res = await act(a, fx.regionId, fx.players[0].playerId,
      { t: 'seamMove', entityIds: [mmoEntityId(fx.regionId, any.id)], edge: 'north', along: 5 } as MmoWorldAction);
    expect(res).toMatchObject({ accepted: false, reason: 'WORLD_EDGE' });
  });

  it('shows units just across a border only to a player standing at that frontier', async () => {
    const live = (id: string) => {
      const r = id === fx.regionId ? a : id === destId ? b : undefined;
      const game = r?.currentGame;
      return r && game ? { game, slotFor: (pid: string) => r.slotForPlayer(pid) ?? undefined } : undefined;
    };
    const ga = a.currentGame!, gb = b.currentGame!;
    const p0 = fx.players[0].playerId;
    const slotA = a.slotForPlayer(p0)!;
    // Clear p0's units away from A's east frontier first.
    for (const e of [...ga.entities.values()]) if (e.owner === slotA && e.kind === 'unit' && Math.floor(e.x / LEPTONS) >= ga.map.w - 1 - BORDER_SIGHT) ga.entities.delete(e.id);
    // Something stands just inside B's west border.
    let cell = -1;
    for (let y = 10; y < gb.map.h - 10 && cell < 0; y++) for (let x = 2; x < 6; x++) {
      const i = y * gb.map.w + x;
      if (passable(gb.pack, gb.map, i, 'vehicle') && !gb.map.occupied[i] && !gb.unitInCell(i)) { cell = i; break; }
    }
    const scout = gb.spawnUnit('lighttank', b.slotForPlayer(p0)!, cell);
    expect(await borderView(fx.regionId, p0, live)).toEqual([]); // not at the frontier: nothing
    // p0 brings a unit to A's east frontier: the scout across the border appears.
    let near = -1;
    for (let y = 5; y < ga.map.h - 5 && near < 0; y++) {
      const i = y * ga.map.w + (ga.map.w - 4);
      if (passable(ga.pack, ga.map, i, 'vehicle') && !ga.map.occupied[i]) near = i;
    }
    ga.spawnUnit('lighttank', slotA, near);
    const seen = await borderView(fx.regionId, p0, live);
    const s0 = seen.find(u => Math.abs(u.y - scout.y / LEPTONS) < 0.01);
    expect(s0).toBeTruthy();
    expect(s0!.x).toBeGreaterThanOrEqual(ga.map.w); // past A's east edge, in A's coordinates
    expect(s0!.x).toBeCloseTo(ga.map.w + scout.x / LEPTONS);
    expect(s0!.relation).toBe('own');
    // Nothing from beyond the band is included.
    expect(seen.every(u => u.x - ga.map.w <= BORDER_BAND + 1)).toBe(true);
  });

  it('fights across the seam: shots are journaled and applied by the target region only', async () => {
    const live = (r: RegionRunner) => ({ game: r.currentGame!, slotFor: (pid: string) => r.slotForPlayer(pid) ?? undefined });
    const ga = a.currentGame!, gb = b.currentGame!;
    const p0 = fx.players[0].playerId, p1 = fx.players[1].playerId;
    for (const g of [ga, gb]) for (const p of g.players) p.newcomerProtected = false;
    // p1's tank at A's east edge; p0's tank just inside B's west edge, same row.
    let ca = -1, cb = -1;
    for (let y = 6; y < Math.min(ga.map.h, gb.map.h) - 6 && cb < 0; y++) {
      const i = y * ga.map.w + ga.map.w - 1, j = y * gb.map.w;
      if (passable(ga.pack, ga.map, i, 'vehicle') && !ga.map.occupied[i] && !ga.unitInCell(i)
        && passable(gb.pack, gb.map, j, 'vehicle') && !gb.map.occupied[j] && !gb.unitInCell(j)) { ca = i; cb = j; }
    }
    expect(cb).toBeGreaterThanOrEqual(0);
    ga.spawnUnit('mediumtank', a.slotForPlayer(p1)!, ca);
    const target = gb.spawnUnit('mediumtank', b.slotForPlayer(p0)!, cb);
    const shots = planSeamFire(live(b), live(a), 'west', new Map());
    const mine = shots.filter(s => s.target === target.id);
    expect(mine.length).toBeGreaterThanOrEqual(1);
    const hp = target.hp;
    expect(await b.journalSeamFire(shots)).toBe(true);
    await waitFor(() => target.hp < hp, 20_000);
    const ev = await mmoOne<{ applied_at: Date | null; resolved: { simEffects: { command: { t: string; target: number } }[] } }>(
      `select applied_at, resolved from region_event where region_id = $1 and event_kind = 'seam' order by event_seq desc limit 1`, [destId]);
    expect(ev!.applied_at).not.toBeNull();
    expect(ev!.resolved.simEffects.some(fx => fx.command.t === 'seamHit' && fx.command.target === target.id)).toBe(true);
    // Nothing was journaled on the shooter's region: it never writes to the target.
    expect(await mmoOne(`select 1 from region_event where region_id = $1 and event_kind = 'seam'`, [fx.regionId])).toBeUndefined();
  }, 60_000);
});
