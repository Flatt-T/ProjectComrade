// THU-2943 seam bridges and the world map, REAL PostgreSQL + two region runners
// on adjacent layout tiles. A ground crossing made over a bridge half lands only
// on the far region's intact half: refused up front when that half is known to
// be down, held in RECOVERY_REQUIRED (never jumping the gap) when the far region
// finds it down on arrival, and completed once the span is rebuilt.
// Requires MMO_TEST_DATABASE_URL.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeMmoDatabase, mmoOne, mmoQuery, resetMmoDatabase } from '../../apps/service/src/mmo/db.js';
import { acquireRegionLease, createRegion, releaseRegionLease, worldMapForPlayer } from '../../apps/service/src/mmo/store.js';
import { submitCommand, journalTail } from '../../apps/service/src/mmo/commands.js';
import { RegionRunner } from '../../apps/service/src/mmo/runner.js';
import { createWorldHandler, seamDeckOpen } from '../../apps/service/src/mmo/world.js';
import { seedFixtureWorld, type FixtureWorld } from '../../apps/service/src/mmo/fixture.js';
import { placeNewRegion } from '../../apps/service/src/mmo/layout.js';
import { PACKS, passable } from '../../packages/fusion/src/index.js';
// The runners hold games built from the compiled engine.
import type { Game } from '../../packages/fusion/dist/index.js';
import { PERSISTENT_RULES_V1, MMO_PROTOCOL, mmoEntityId, type MmoCommandMessage, type MmoWorldAction } from '../../packages/contracts/src/index.js';

const DB_URL = process.env.MMO_TEST_DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 30_000, stepMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await predicate()) return; await sleep(stepMs); }
  throw new Error('waitFor timed out');
}

/** Give a live map one single-cell bridge span at `cell` (test scaffolding for a seam half). */
function deckAt(g: Game, cell: number, up: boolean) {
  const m = g.map;
  m.deck ??= new Int16Array(m.w * m.h);
  m.spanUp ??= new Uint8Array(0);
  const index = m.spanUp.length;
  const spanUp = new Uint8Array(index + 1);
  spanUp.set(m.spanUp);
  spanUp[index] = up ? 1 : 0;
  m.spanUp = spanUp;
  m.deck[cell] = index + 1;
  return index;
}

describeDb('seam bridges and the world map (THU-2943, real PostgreSQL + two runners)', () => {
  let fx: FixtureWorld;
  let a: RegionRunner, b: RegionRunner, destId: string;
  let peerLive = true;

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
    await placeNewRegion(fx.worldId, destId);
    const mk = (regionId: string) => new RegionRunner({
      regionId, workerId: fx.workerId, leaseMs: 60_000, tickMs: 5, pollMs: 20,
      worldHandler: createWorldHandler(PERSISTENT_RULES_V1), log: () => undefined,
      liveSubscribers: () => true,
      peerGame: id => (!peerLive ? undefined : id === destId ? b?.currentGame : id === fx.regionId ? a?.currentGame : undefined),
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

  it('seamDeckOpen reads the far half: intact, down, no deck, not live here', () => {
    const g = b.currentGame!;
    const { w } = g.map;
    expect(seamDeckOpen(undefined, 'east', 20)).toBeUndefined();
    expect(seamDeckOpen(g, 'east', 20)).toBe(false); // no deck at all
    const span = deckAt(g, 21 * w, true); // B's west edge, row 21
    expect(seamDeckOpen(g, 'east', 21)).toBe(true);
    g.map.spanUp![span] = 0;
    expect(seamDeckOpen(g, 'east', 21)).toBe(false);
  });

  it('refuses a crossing the unit has no route to, instead of stranding a PREPARED transfer', async () => {
    const ga = a.currentGame!;
    const { w, h } = ga.map;
    const p0 = fx.players[0].playerId;
    const slot = a.slotForPlayer(p0)!;
    // A tank walled in by sandbags on open ground: the east edge is passable, but out of reach.
    const open = (x: number, y: number) => x > 0 && y > 0 && x < w - 1 && y < h - 1
      && passable(ga.pack, ga.map, y * w + x, 'vehicle') && !ga.map.occupied[y * w + x] && !ga.unitInCell(y * w + x);
    let start = -1;
    for (let y = 20; y < h - 20 && start < 0; y++) for (let x = 20; x < w - 20 && start < 0; x++) {
      let ok = true;
      for (let dy = -2; dy <= 2 && ok; dy++) for (let dx = -2; dx <= 2 && ok; dx++) if (!open(x + dx, y + dy)) ok = false;
      if (ok) start = y * w + x;
    }
    expect(start).toBeGreaterThan(0);
    const sx = start % w, sy = Math.floor(start / w);
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if (dx || dy) ga.spawnStructure('sbag', slot, sx + dx, sy + dy);
    let row = sy;
    while (!passable(ga.pack, ga.map, row * w + (w - 1), 'vehicle')) row++;
    const tank = ga.spawnUnit('lighttank', slot, start);
    const order = { t: 'seamMove', entityIds: [mmoEntityId(fx.regionId, tank.id)], edge: 'east', along: row } as MmoWorldAction;
    expect(await act(a, fx.regionId, p0, order)).toMatchObject({ accepted: false, reason: 'NO_ROUTE' });
    expect(await mmoOne(`select 1 from region_transfer where entity_id = $1`, [mmoEntityId(fx.regionId, tank.id)])).toBeFalsy();
  }, 60_000);

  it('a crossing into a region its player has never been to lands, rostering them there with no base', async () => {
    const ga = a.currentGame!, gb = b.currentGame!;
    const { w, h } = ga.map;
    const p1 = fx.players[1].playerId;
    expect(gb.players.some(p => p.pid === p1)).toBe(false);
    let row = -1, start = -1;
    for (let y = h - 12; y > 12 && row < 0; y--) {
      const s = y * w + (w - 4);
      if (passable(ga.pack, ga.map, y * w + (w - 1), 'vehicle') && passable(ga.pack, ga.map, s, 'vehicle') && !ga.map.occupied[s] && !ga.unitInCell(s)
        && passable(gb.pack, gb.map, y * gb.map.w, 'vehicle') && !gb.map.deck?.[y * gb.map.w]) { row = y; start = s; }
    }
    expect(row).toBeGreaterThan(0);
    const tank = ga.spawnUnit('lighttank', a.slotForPlayer(p1)!, start);
    const res = await act(a, fx.regionId, p1, { t: 'seamMove', entityIds: [mmoEntityId(fx.regionId, tank.id)], edge: 'east', along: row } as MmoWorldAction);
    expect(res.accepted).toBe(true);
    const transferId = res.moved![0].transferId;
    await waitFor(async () => (await mmoOne<{ state: string }>('select state from region_transfer where transfer_id = $1', [transferId]))?.state === 'COMPLETED', 60_000);
    const slot = gb.players.findIndex(p => p.pid === p1);
    expect(slot).toBeGreaterThanOrEqual(0);
    const arrived = [...gb.entities.values()].filter(e => e.durableId === transferId);
    expect(arrived).toHaveLength(1);
    expect(arrived[0].owner).toBe(slot);
    // A visitor: no base, no starter army, no credits — only what crossed.
    expect([...gb.entities.values()].filter(e => e.owner === slot)).toHaveLength(1);
    expect(gb.players[slot].credits).toBe(0);
    const visitors = await mmoQuery(`select 1 from region_event where region_id = $1 and event_kind = 'visitor'`, [destId]);
    expect(visitors).toHaveLength(1);
  }, 120_000);

  it('units crossing together each get their own cell on the far side, not one shared spot', async () => {
    const ga = a.currentGame!;
    const { w, h } = ga.map;
    const p1 = fx.players[1].playerId;
    const slot = a.slotForPlayer(p1)!;
    let row = -1;
    for (let y = 14; y < h - 14 && row < 0; y++) {
      const ok = [y * w + (w - 1), y * w + (w - 4), y * w + (w - 5)].every(c => passable(ga.pack, ga.map, c, 'vehicle') && !ga.map.occupied[c] && !ga.unitInCell(c));
      if (ok && passable(b.currentGame!.pack, b.currentGame!.map, y * w, 'vehicle') && !b.currentGame!.map.deck?.[y * w]) row = y;
    }
    expect(row).toBeGreaterThan(0);
    const tanks = [ga.spawnUnit('lighttank', slot, row * w + (w - 4)), ga.spawnUnit('lighttank', slot, row * w + (w - 5))];
    const res = await act(a, fx.regionId, p1, {
      t: 'seamMove', entityIds: tanks.map(t => mmoEntityId(fx.regionId, t.id)), edge: 'east', along: row, toX: 8, toY: row,
    } as MmoWorldAction);
    const ids = res.moved!.map(m => m.transferId);
    expect(ids).toHaveLength(2);
    await waitFor(async () => (await mmoQuery<{ state: string }>('select state from region_transfer where transfer_id = any($1::uuid[])', [ids]))
      .every(t => t.state === 'COMPLETED'), 60_000);
    const arrivals = await mmoQuery<{ c: number }>(
      `select (payload->>'continueTo')::int as c from region_event where region_id = $1 and event_kind = 'transfer' and event_id = any($2::uuid[])`, [destId, ids]);
    expect(arrivals).toHaveLength(2);
    expect(arrivals[0].c).not.toBe(arrivals[1].c);
  }, 120_000);

  it('the world map names only regions the player has a presence in', async () => {
    const [p0, p1] = fx.players.map(p => p.playerId);
    // The fixture registers nobody as a world member; the live service does on entry.
    for (const p of [p0, p1]) await mmoQuery('insert into world_member (world_id, player_id) values ($1, $2) on conflict do nothing', [fx.worldId, p]);
    const m1 = await worldMapForPlayer(p1, fx.regionId);
    expect(m1.here).toMatchObject({ x: 0, y: 0 });
    expect(m1.tiles.find(t => t.x === 1 && t.y === 0)!.regionId).toBe(destId); // p1's forces crossed into it
    const m0 = await worldMapForPlayer(p0, fx.regionId);
    const east0 = m0.tiles.find(t => t.x === 1 && t.y === 0)!;
    expect(east0.regionId).toBeNull(); // land, not a region, for a player who has never been there
    expect(east0.present).toBe(false);
    // Home is the settlement row (the fixture settles nobody): mark it and it shows.
    await mmoQuery(`insert into settlement (settlement_id, player_id, world_id, region_id, faction, cell_x, cell_y)
       values ($1, $2, $3, $4, 'gdi', 1, 1) on conflict do nothing`, [randomUUID(), p0, fx.worldId, fx.regionId]);
    expect((await worldMapForPlayer(p0, fx.regionId)).tiles.find(t => t.x === 0 && t.y === 0)!.home).toBe(true);
  });

  // Runs last of the runner tests: deckAt() pokes a span into B's live map that
  // B's checkpoint does not carry (real seam halves come from worldgen and
  // restore identically), so B's later arrival replay check fails it on purpose.
  it('refuses a ground crossing onto a downed far half, holds it when found down on arrival, and lands it once rebuilt', async () => {
    const ga = a.currentGame!, gb = b.currentGame!;
    const { w, h } = ga.map;
    const p0 = fx.players[0].playerId;
    let row = -1, start = -1;
    for (let y = 30; y < h - 10 && row < 0; y++) {
      const exit = y * w + (w - 1), entry = y * gb.map.w;
      const s = y * w + (w - 6);
      if (passable(ga.pack, ga.map, exit, 'vehicle') && passable(ga.pack, ga.map, s, 'vehicle') && !ga.map.occupied[s] && !ga.unitInCell(s)
        && passable(gb.pack, gb.map, entry, 'vehicle')) { row = y; start = s; }
    }
    expect(row).toBeGreaterThan(0);
    deckAt(ga, row * w + (w - 1), true);           // our half reaches the seam, intact
    const far = deckAt(gb, row * gb.map.w, false);  // the far half is down
    const tank = ga.spawnUnit('lighttank', a.slotForPlayer(p0)!, start);
    const ref = mmoEntityId(fx.regionId, tank.id);
    const order = { t: 'seamMove', entityIds: [ref], edge: 'east', along: row, toX: 6, toY: row } as MmoWorldAction;

    // Far region live here and its half is down: refused before anything moves.
    expect(await act(a, fx.regionId, p0, order)).toMatchObject({ accepted: false, reason: 'BRIDGE_OUT' });
    expect(ga.entities.has(tank.id)).toBe(true);

    // Far region not live in this process: accepted, but the arrival finds the
    // half down and holds the transfer instead of jumping the gap.
    peerLive = false;
    const res = await act(a, fx.regionId, p0, order);
    expect(res.accepted).toBe(true);
    const transferId = res.moved![0].transferId;
    const payload = await mmoOne<{ payload: { seam?: { deck?: boolean } } }>('select payload from region_transfer where transfer_id = $1', [transferId]);
    expect(payload!.payload.seam?.deck).toBe(true);
    await waitFor(async () => (await mmoOne<{ state: string }>('select state from region_transfer where transfer_id = $1', [transferId]))?.state === 'RECOVERY_REQUIRED', 45_000);
    await sleep(500);
    expect([...gb.entities.values()].some(e => e.durableId === transferId)).toBe(false);

    // The span is rebuilt: the held crossing completes onto B.
    gb.map.spanUp![far] = 1;
    await waitFor(async () => (await mmoOne<{ state: string }>('select state from region_transfer where transfer_id = $1', [transferId]))?.state === 'COMPLETED', 45_000);
    const arrived = [...gb.entities.values()].filter(e => e.durableId === transferId);
    expect(arrived).toHaveLength(1);
    expect(gb.players[arrived[0].owner].pid).toBe(p0);
    peerLive = true;
  }, 120_000);

});
