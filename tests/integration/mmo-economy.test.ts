// THU-2944 sect doctrine and territory economy, REAL PostgreSQL + region runner.
// A live region adopts the pinned profile's economy through one journaled
// 'rules' event; walls claim land; crossing rights and alliance trade go
// through journaled world actions; a restarted runner reproduces it all.
// Requires MMO_TEST_DATABASE_URL.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeMmoDatabase, mmoOne, mmoQuery, resetMmoDatabase } from '../../apps/service/src/mmo/db.js';
import { releaseRegionLease } from '../../apps/service/src/mmo/store.js';
import { submitCommand, journalTail } from '../../apps/service/src/mmo/commands.js';
import { RegionRunner } from '../../apps/service/src/mmo/runner.js';
import { createWorldHandler } from '../../apps/service/src/mmo/world.js';
import { seedFixtureWorld, type FixtureWorld } from '../../apps/service/src/mmo/fixture.js';
import type { Game } from '../../packages/fusion/dist/index.js';
import { PERSISTENT_RULES_V1, type MmoCommandMessage, type MmoWorldAction } from '../../packages/contracts/src/index.js';

const DB_URL = process.env.MMO_TEST_DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 30_000, stepMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await predicate()) return; await sleep(stepMs); }
  throw new Error('waitFor timed out');
}

describeDb('territory economy (THU-2944, real PostgreSQL)', () => {
  let fx: FixtureWorld;
  let runner: RegionRunner;
  const mk = () => new RegionRunner({
    regionId: fx.regionId, workerId: fx.workerId, leaseMs: 60_000, tickMs: 5, pollMs: 20,
    worldHandler: createWorldHandler(PERSISTENT_RULES_V1), log: () => undefined,
    liveSubscribers: () => true,
  });

  async function act(playerId: string, action: MmoWorldAction) {
    const fence = { workerId: fx.workerId, epoch: runner.authorityEpoch! };
    const commandId = randomUUID();
    const rawMessage: MmoCommandMessage = {
      protocol: 'comrade.mmo.v1', type: 'command', commandId, regionId: fx.regionId,
      seenEpoch: fence.epoch, lastSeenEventSeq: '0', action: action as MmoCommandMessage['action'],
    };
    const tail = await journalTail(fx.regionId);
    await submitCommand({ playerId, rawMessage, fence, tick: tail ? BigInt(tail.tick) : 0n });
    let result: { accepted?: boolean; reason?: string } | undefined;
    await waitFor(async () => {
      const ev = await mmoOne<{ application_result: unknown }>(
        `select application_result from region_event where region_id = $1 and payload->>'commandId' = $2 and applied_at is not null`,
        [fx.regionId, commandId]);
      result = (ev?.application_result ?? undefined) as typeof result;
      return result !== undefined;
    });
    return result!;
  }

  /** A sandbag ring for `slot` on open ground; returns its inner centre cell. */
  function wallRing(g: Game, slot: number, r = 5) {
    const clear = (x: number, y: number) => {
      if (x < 1 || y < 1 || x >= g.map.w - 1 || y >= g.map.h - 1) return false;
      const i = y * g.map.w + x, t = g.pack.terrains[g.map.terrain[i]];
      return !g.map.occupied[i] && !g.unitInCell(i) && t.foot && t.vehicle && !t.water;
    };
    for (let cy = r + 2; cy < g.map.h - r - 2; cy++) for (let cx = r + 2; cx < g.map.w - r - 2; cx++) {
      let ok = true;
      for (let y = cy - r; y <= cy + r && ok; y++) for (let x = cx - r; x <= cx + r && ok; x++) if (!clear(x, y)) ok = false;
      if (!ok) continue;
      for (let d = -r; d <= r; d++) for (const [x, y] of [[cx + d, cy - r], [cx + d, cy + r], [cx - r, cy + d], [cx + r, cy + d]]) {
        if (!g.map.occupied[y * g.map.w + x]) g.spawnStructure('sbag', slot, x, y);
      }
      return cy * g.map.w + cx;
    }
    throw new Error('no open ground');
  }

  beforeAll(async () => {
    process.env.MMO_DATABASE_URL = DB_URL;
    await resetMmoDatabase();
    fx = await seedFixtureWorld({ leaseMs: 300_000, playerCount: 2, mapId: 'td-tiberium-gardens' });
    await releaseRegionLease(fx.regionId, fx.workerId);
    runner = mk();
    await runner.start();
    await waitFor(() => (runner.currentGame?.players.length ?? 0) >= 2);
  }, 90_000);

  afterAll(async () => {
    await runner?.stop().catch(() => undefined);
    await closeMmoDatabase();
  });

  it('adopts the economy through exactly one journaled rules event', async () => {
    await waitFor(() => !!runner.currentGame?.mmo?.economy);
    const rows = await mmoQuery<{ applied_at: Date | null }>(
      `select applied_at from region_event where region_id = $1 and event_kind = 'rules' and payload ? 'economy'`, [fx.regionId]);
    expect(rows.length).toBe(1);
    await waitFor(async () => !!(await mmoOne(`select 1 from region_event where region_id = $1 and event_kind = 'rules' and payload ? 'economy' and applied_at is not null`, [fx.regionId])));
    expect(runner.currentGame!.mmo!.economy!.territory!.minCells).toBe(PERSISTENT_RULES_V1.economy!.territory!.minCells);
    // Land handling rides the same profile era: one journaled adoption, applied.
    await waitFor(() => !!runner.currentGame?.mmo?.land);
    expect(runner.currentGame!.mmo!.land!.unitSpacing).toBe(true);
    expect(runner.currentGame!.mmo!.land!.containFields).toBe(true);
    const land = await mmoQuery(`select 1 from region_event where region_id = $1 and event_kind = 'rules' and payload ? 'land'`, [fx.regionId]);
    expect(land.length).toBe(1);
    // And one journaled durability rebalance.
    await waitFor(() => !!runner.currentGame?.mmo?.toughnessAdopted);
    expect(runner.currentGame!.mmo!.structureHpMultiplier).toBe(5);
  }, 40_000);

  it('claims walled land, grants crossing, and trades only inside a land-holding alliance', async () => {
    const g = runner.currentGame!;
    const [p0, p1] = fx.players.map(p => p.playerId);
    const s0 = runner.slotForPlayer(p0)!, s1 = runner.slotForPlayer(p1)!;
    wallRing(g, s0);
    g.recomputeTerritory();
    expect(g.claimedCells(s0)).toBeGreaterThan(40);

    expect(await act(p0, { t: 'setCrossing', playerId: p1, on: true })).toMatchObject({ accepted: true });
    await waitFor(() => !!g.players[s0].crossing?.includes(s1));

    // Not allied: refused before it reaches the sim.
    expect(await act(p0, { t: 'allianceTrade', playerId: p1, amount: 100 })).toMatchObject({ accepted: false, reason: 'NOT_ALLIED' });

    expect(await act(p0, { t: 'allianceCreate', name: 'Border Pact' })).toMatchObject({ accepted: true });
    const alliance = await mmoOne<{ alliance_id: string }>(`select alliance_id from alliance where name = 'Border Pact'`);
    await act(p0, { t: 'allianceInvite', allianceId: alliance!.alliance_id, playerId: p1 });
    expect(await act(p1, { t: 'allianceJoin', allianceId: alliance!.alliance_id })).toMatchObject({ accepted: true });
    await waitFor(() => g.players[s0].ally >= 0 && g.players[s0].ally === g.players[s1].ally);
    g.recomputeTerritory(); // the claim now belongs to the alliance
    expect(g.claimedCells(s1)).toBe(g.claimedCells(s0));

    g.players[s0].credits = 5000;
    const before = g.players[s1].credits;
    expect(await act(p0, { t: 'allianceTrade', playerId: p1, amount: 1200 })).toMatchObject({ accepted: true });
    await waitFor(() => g.players[s1].credits >= before + 1200);
  }, 60_000);

  it('a restarted runner restores the economy, its claims and grants, and journals no second adoption', async () => {
    const g = runner.currentGame!;
    const s0 = runner.slotForPlayer(fx.players[0].playerId)!, s1 = runner.slotForPlayer(fx.players[1].playerId)!;
    await waitFor(() => g.tick % 150 > 5); // past a recompute, so the claim is part of sim state
    await runner.checkpoint('test');
    await runner.stop();
    runner = mk();
    await runner.start();
    await waitFor(() => (runner.currentGame?.players.length ?? 0) >= 2);
    const r = runner.currentGame!;
    expect(r.mmo?.economy).toBeTruthy();
    expect(r.players[s0].crossing).toContain(s1);
    await waitFor(() => r.claimedCells(s0) > 40);
    const rows = await mmoQuery(`select 1 from region_event where region_id = $1 and event_kind = 'rules' and payload ? 'economy'`, [fx.regionId]);
    expect(rows.length).toBe(1);
  }, 90_000);
});
