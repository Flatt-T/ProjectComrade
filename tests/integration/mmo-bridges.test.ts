// F3D ENG-026 on the real persistent path: a generated frontier region with
// fusion-bridge-v1 bridges, REAL PostgreSQL and REAL RegionRunners. A span is
// destroyed and checkpointed, a journaled `repairBridge` command admits one
// repair job (one debit, one Engineer), the runner is restarted mid-job, and
// the restored region completes the job exactly once and reopens the deck.
// Requires MMO_TEST_DATABASE_URL (disposable database).
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeMmoDatabase, mmoOne, mmoQuery, resetMmoDatabase } from '../../apps/service/src/mmo/db.js';
import { releaseRegionLease } from '../../apps/service/src/mmo/store.js';
import { journalTail, submitCommand } from '../../apps/service/src/mmo/commands.js';
import { RegionRunner } from '../../apps/service/src/mmo/runner.js';
import { createWorldHandler } from '../../apps/service/src/mmo/world.js';
import { seedFixtureWorld, type FixtureWorld } from '../../apps/service/src/mmo/fixture.js';
import { BRIDGE_V1, PACKS, WORLDGEN_DEFAULT, bridgeQuote, generateWorldMap, passable, worldgenSpecFor, type Game, type WorldgenSpec } from '../../packages/fusion/src/index.js';

const passableCell = (g: { pack: unknown; map: unknown }, c: number) => passable(g.pack as Game['pack'], g.map as Game['map'], c, 'vehicle');
import { PERSISTENT_RULES_V1, mmoEntityId, type MmoAction, type MmoCommandMessage } from '../../packages/contracts/src/index.js';

const DB_URL = process.env.MMO_TEST_DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 20_000, stepMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(stepMs);
  }
  throw new Error('waitFor timed out');
}

/** A td frontier spec whose generated map has at least one bridge. */
function bridgedSpec(): { seed: number; spec: WorldgenSpec } {
  const pack = PACKS['td'];
  for (let seed = 1; seed < 400; seed++) {
    const spec: WorldgenSpec = { ...worldgenSpecFor(pack, WORLDGEN_DEFAULT, seed), bridges: 3 };
    if (generateWorldMap(pack, spec, seed).map.bridges?.length) return { seed, spec };
  }
  throw new Error('no bridged td worldgen seed found');
}

describeDb('mmo bridges (F3D, real PostgreSQL + runner restart)', () => {
  let fx: FixtureWorld;
  const logs: { e: string; d?: Record<string, unknown> }[] = [];
  const runnerFor = () => new RegionRunner({
    regionId: fx.regionId, workerId: fx.workerId, leaseMs: 60_000, tickMs: 5, pollMs: 20,
    quiescence: { enabled: false },
    worldHandler: createWorldHandler(PERSISTENT_RULES_V1),
    log: (e, d) => logs.push({ e, d }),
  });

  async function act(runner: RegionRunner, playerId: string, action: MmoAction) {
    const fence = { workerId: fx.workerId, epoch: runner.authorityEpoch! };
    const commandId = randomUUID();
    const rawMessage: MmoCommandMessage = {
      protocol: 'comrade.mmo.v1', type: 'command', commandId, regionId: fx.regionId,
      seenEpoch: fence.epoch, lastSeenEventSeq: '0', action: action as MmoCommandMessage['action'],
    };
    const tail = await journalTail(fx.regionId);
    await submitCommand({ playerId, rawMessage, fence, tick: tail ? BigInt(tail.tick) : 0n });
    let result: { accepted?: boolean } | undefined;
    await waitFor(async () => {
      const ev = await mmoOne<{ application_result: unknown }>(
        `select application_result from region_event where region_id = $1 and payload->>'commandId' = $2 and applied_at is not null`,
        [fx.regionId, commandId]);
      result = (ev?.application_result ?? undefined) as typeof result;
      return result !== undefined;
    });
    return result!;
  }

  beforeAll(async () => {
    process.env.MMO_DATABASE_URL = DB_URL;
    await resetMmoDatabase();
    fx = await seedFixtureWorld({ leaseMs: 300_000, playerCount: 2 });
    const { seed, spec } = bridgedSpec();
    const pack = PACKS['td'];
    const sim = {
      packId: 'td', mapId: 'worldgen', seed, worldgen: spec,
      players: fx.players.map((p, i) => ({ playerId: p.playerId, name: p.displayName, faction: pack.factions[i % pack.factions.length].id })),
    };
    await mmoQuery(`update region set seed = seed || $2::jsonb where region_id = $1`, [fx.regionId, JSON.stringify({ sim })]);
    await releaseRegionLease(fx.regionId, fx.workerId);
  }, 60_000);

  afterAll(async () => { await closeMmoDatabase(); });

  it('journals a repair, survives a mid-job restart, and completes once with one debit', async () => {
    // Phase 1: a region with bridges; collapse a span and stage an Engineer by the hut.
    const a = runnerFor();
    await a.start();
    const g1 = a.currentGame!;
    expect(g1.bridges.length).toBeGreaterThan(0);
    const slot = a.slotForPlayer(fx.players[0].playerId)!;
    const layout = g1.map.bridges![0];
    g1.damageSpan(g1.bridges[0], 0, BRIDGE_V1.spanHp, -1);
    expect(g1.map.spanUp![layout.spans[0].index]).toBe(0);
    const engType = Object.values(g1.pack.units).find(d => d.engineer && !d.deploysTo)!.id;
    const eng = g1.spawnUnit(engType, slot, layout.huts[0]);
    g1.players[slot].credits = 5000;
    const quote = bridgeQuote(g1.bridges[0])!;
    await a.stop(); // checkpoint carries the collapse, the Engineer and the credits

    // Phase 2: restored runner; the repair arrives as a journaled world command.
    const b = runnerFor();
    await b.start();
    const g2 = b.currentGame!;
    expect(g2.map.spanUp![layout.spans[0].index]).toBe(0);
    const result = await act(b, fx.players[0].playerId,
      { t: 'repairBridge', entityIds: [mmoEntityId(fx.regionId, eng.id)], bridge: 0 } as MmoAction);
    expect(result.accepted).not.toBe(false);
    await waitFor(() => !!b.currentGame!.bridges[0].job);
    const job = { ...b.currentGame!.bridges[0].job! };
    expect(job.cost).toBe(quote.cost);
    expect(b.currentGame!.entities.has(eng.id)).toBe(false);
    await waitFor(() => logs.some(l => l.e === 'bridge-event' && l.d?.kind === 'jobStart' && l.d?.playerId === fx.players[0].playerId));
    expect(b.currentGame!.tick).toBeLessThan(job.endTick); // still mid-job
    await b.stop();

    // Phase 3: restart mid-job — same job, no second debit, completes exactly once.
    logs.length = 0;
    const c = runnerFor();
    await c.start();
    try {
      const g3 = c.currentGame!;
      const restored = g3.bridges[0].job;
      if (restored) expect(restored).toMatchObject({ id: job.id, endTick: job.endTick, cost: job.cost });
      const credits = g3.players[slot].credits;
      expect(credits).toBeLessThanOrEqual(5000 - job.cost);
      await waitFor(() => !g3.bridges[0].job && g3.map.spanUp![layout.spans[0].index] === 1);
      expect(g3.bridges[0].spans[0]).toBe(BRIDGE_V1.spanHp);
      expect(g3.players[slot].credits).toBeGreaterThanOrEqual(credits - 0);
      await waitFor(() => logs.some(l => l.e === 'bridge-event' && l.d?.kind === 'jobDone'));
      await sleep(200);
      expect(logs.filter(l => l.e === 'bridge-event' && l.d?.kind === 'jobDone')).toHaveLength(1);
      expect(logs.some(l => l.e === 'bridge-event' && l.d?.kind === 'jobStart')).toBe(false);
    } finally {
      await c.stop();
    }
  }, 120_000);

  it('records support loss durably: RECOVERY_REQUIRED, then ESCALATED, then RESOLVED at the placed cell', async () => {
    const r = runnerFor();
    await r.start();
    try {
      const g = r.currentGame!;
      const slot = r.slotForPlayer(fx.players[1].playerId)!;
      // Use the second bridge if there is one, so the first test's state cannot interfere.
      const which = g.map.bridges!.length > 1 ? 1 : 0;
      const layout = g.map.bridges![which];
      const span = layout.spans.find(sp => g.map.spanUp![sp.index])!;
      const spanK = layout.spans.indexOf(span);
      const tankType = Object.values(g.pack.units).find(d => d.kind === 'vehicle' && !!d.weapon && !d.harvester && !d.engineer && !d.deploysTo)!.id;
      const t = g.spawnUnit(tankType, slot, span.cells[0]);
      t.recoveryProtected = true;
      // No berth anywhere near either end: the collapse must fence it, not lose it.
      const infType = Object.values(g.pack.units).find(d => d.kind === 'infantry' && !d.engineer)!.id;
      const parked: number[] = [];
      for (const end of layout.ends) {
        const ex = end % g.map.w, ey = Math.floor(end / g.map.w);
        for (let y = ey - BRIDGE_V1.refugeRadius; y <= ey + BRIDGE_V1.refugeRadius; y++) for (let x = ex - BRIDGE_V1.refugeRadius; x <= ex + BRIDGE_V1.refugeRadius; x++) {
          const c = g.cellIndex(x, y);
          if (g.map.deck![c] || g.map.corridor![c] || g.unitInCell(c)) continue;
          if (!passableCell(g, c)) continue;
          const u = g.spawnUnit(infType, slot, c); u.heldUntil = 1e12; parked.push(u.id);
        }
      }
      g.damageSpan(g.bridges[which], spanK, BRIDGE_V1.spanHp, -1);
      expect(g.supportLoss.map(sl => sl.entity)).toEqual([t.id]);
      const entityId = t.durableId || mmoEntityId(fx.regionId, t.id);
      const row = () => mmoOne<{ state: string; player_id: string | null; resolved_cell: number | null }>(
        'select state, player_id, resolved_cell from bridge_support_loss where region_id = $1 and entity_id = $2', [fx.regionId, entityId]);
      await waitFor(async () => (await row())?.state === 'RECOVERY_REQUIRED');
      expect((await row())!.player_id).toBe(fx.players[1].playerId);
      await waitFor(async () => (await row())?.state === 'ESCALATED', 30_000);
      expect(logs.some(l => l.e === 'bridge-support-loss-escalated')).toBe(true);
      for (const id of parked) g.entities.delete(id);
      await waitFor(async () => (await row())?.state === 'RESOLVED');
      const placed = (await row())!.resolved_cell!;
      expect(g.map.deck![placed]).toBe(0);
      expect(g.cellOf(t)).toBe(placed);
      expect(g.entities.get(t.id)).toBe(t);
      expect(t.recoveryProtected).toBe(true);
    } finally {
      await r.stop();
    }
  }, 120_000);
});
