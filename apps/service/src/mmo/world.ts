// World action handler (PW09): executes persistent-world intents inside the
// journal application transaction. Alliance membership, explicit permissions and
// the caretaker auto-repair flag are durable PostgreSQL state; every change that
// the region sim must mirror is returned as an engine command so it applies at
// the same journal boundary and fans out to subscribers on mmo.sim.
//
// Permission model (COMRADE 18): membership alone grants nothing. Stationing,
// reinforcement, trade and unit ownership each require an explicit per-member
// grant; the leader holds all four implicitly. Construction is never grantable —
// there is no permission key for it. Reinforcements keep the sender's ownership
// until an accepted trade (PW13) transfers them.
import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import type { Command, Game, MashupLoadout, WorldgenSpec } from '@comrade/fusion';
import {
  WORLD_PACK_ID, findPath, packById, passable, starterLoadout, toCell,
  loadoutFromStored, worldAllowedDefs, worldLoadoutProblem, worldStarterUnits,
} from '@comrade/fusion';
import {
  PERSISTENT_RULES_V1, newProtection, parseProtectionRecord, protectionTransition,
  type BarterItem, type MmoRulesProfile, type MmoWorldAction, type ProtectionRecord,
} from '@comrade/contracts';
import type { WorldActionHandler, WorldHandlerResult } from './runner.js';
import { MmoStoreError } from './store.js';
import { neighbourRegion } from './layout.js';
import {
  allianceCreate, allianceInvite, allianceJoin, allianceLeave, allianceKick,
  allianceSetPermissions, allianceDisband, allianceForPlayer, allianceMembers, setAutoRepair,
  availableShieldSeconds, committedShieldSeconds, armShieldRecord, clearShieldRecord,
  compoundForPlayer, createSettlement, getSettlement, scheduleJob,
  closeRecoveryEpisode, saveProtectionRecord, updateSettlementProtection,
  adjustPowerup, createTradeOfferTx, openTradeOffersForPlayer, powerupBalance, resolveTradeOfferTx,
  shieldBalancesTx, tradeOfferById, transferEarnedShieldSeconds, utcShieldDay,
  createTransfer, liveTransferForEntity, transitionTransfer,
  bumpObjectiveProgress, claimObjectiveTx, ensureObjectives,
  engineerConsentCreate, engineerConsentPendingFor, engineerConsentDecide,
  engineerConsentCancel, engineerConsentInvalidate, engineerConsentInvalidateForPlayers,
  type EngineerConsentRow, type ProtectionRow, type Queryable,
} from './store.js';
import { raiseNotification } from './notify.js';
import { pickSpawnCell } from './spawn.js';
import { handleBridgeClaim, handleBridgeExport } from './bridge/handlers.js';

interface HandlerCtx {
  regionId: string; playerId: string; slot: number | undefined;
  slotOf: (playerId: string) => number | undefined;
  /** Live sim access for spawn placement and roster checks (read-only). */
  game?: () => Game | undefined;
  /** Resolve a durable entity id to a live sim id (bound assets, then the bridge). */
  simIdFor?: (durableId: string) => number | null;
  /** Fence epoch and sim tick for durable operation audit rows. */
  epoch?: string; tick?: number;
  /** THU-2943: another region's live game in this process, read-only (undefined when not live here). */
  peerGame?: (regionId: string) => Game | undefined;
}

/**
 * THU-2943 seam bridges: may a ground crossing over a bridge half step onto
 * the far half? The far region's matching cell must be an intact deck.
 * `undefined` when the far region is not live in this process; its arrival
 * check then decides under its own fence.
 */
export function seamDeckOpen(peer: Game | undefined, edge: 'north' | 'south' | 'east' | 'west', along: number): boolean | undefined {
  if (!peer) return undefined;
  const { w, h, deck, spanUp } = peer.map;
  const a = (n: number) => Math.max(0, Math.min(n - 1, along));
  const cell = edge === 'east' ? a(h) * w : edge === 'west' ? a(h) * w + (w - 1)
    : edge === 'south' ? a(w) : (h - 1) * w + a(w);
  const d = deck?.[cell] ?? 0;
  return d > 0 && spanUp?.[d - 1] === 1;
}

async function worldIdFor(tx: PoolClient, regionId: string): Promise<string> {
  const { rows } = await tx.query<{ world_id: string }>(
    'select world_id from region where region_id = $1', [regionId]);
  if (!rows[0]) throw new MmoStoreError('NO_REGION', 'region not found');
  return rows[0].world_id;
}

/**
 * Emit setAlly for every listed player present in this region, reflecting their
 * CURRENT durable alliance membership (post-mutation). setAlly is idempotent, so
 * resyncing unaffected members is harmless.
 */
async function allySyncSim(
  tx: PoolClient, ctx: HandlerCtx, playerIds: string[],
): Promise<{ slot: number; command: Command }[]> {
  const present = [...new Set(playerIds)].filter(pid => ctx.slotOf(pid) !== undefined);
  if (!present.length) return [];
  const { rows } = await tx.query<{ player_id: string; ally_key: string }>(
    `select m.player_id, a.ally_key::text
       from alliance_member m join alliance a on a.alliance_id = m.alliance_id
      where m.player_id = any($1) and m.left_at is null and a.disbanded_at is null`, [present]);
  const keyByPlayer = new Map(rows.map(r => [r.player_id, Number(r.ally_key)]));
  const out: { slot: number; command: Command }[] = [];
  for (const pid of present) {
    const slot = ctx.slotOf(pid)!;
    out.push({ slot: -1, command: { t: 'setAlly', slot, ally: keyByPlayer.get(pid) ?? -1 } });
  }
  return out;
}

/** Private notices to both parties of each consent killed by an alliance change. */
function consentInvalidatedFanout(regionId: string, rows: EngineerConsentRow[]) {
  return rows.flatMap(r => [r.requester_id, r.owner_id].map(playerId => ({
    regionId, topic: 'mmo.private' as const,
    payload: {
      kind: 'engineer-consent-request-closed', playerId,
      requestId: r.request_id, decision: 'invalidated', regionId,
      engineerId: r.engineer_id, buildingId: r.building_id,
    },
  })));
}

function fail(error: unknown): WorldHandlerResult {
  if (error instanceof MmoStoreError) return { result: { accepted: false, reason: error.code } };
  throw error;
}

// ---------------------------------------------------------------------------
// PW13: allied barter — free-priced exchange settled as one journaled command.
// ---------------------------------------------------------------------------

/** Offers live at most a day; the client may ask for less, never more. */
const BARTER_OFFER_TTL_MS = 24 * 60 * 60 * 1000;

interface BarterGive {
  credits: number;
  shieldSeconds: bigint;
  units: { ref: string; simId: number }[];
  /** PW14: packed-building carriers — same entity/transfer path, 'packed' ledger state. */
  packed: { ref: string; simId: number }[];
  powerUps: { kind: string; amount: number }[];
  hasAssets: boolean;
}
type GiveCheck = { ok: true; give: BarterGive } | { ok: false; reason: string };

/** Assets one player has already promised in other open outgoing offers. */
async function barterReservations(
  tx: PoolClient, playerId: string, excludeOfferId?: string,
): Promise<{ credits: number; shieldSeconds: bigint; units: Set<string>; powerUps: Map<string, number> }> {
  const offers = await openTradeOffersForPlayer(playerId, tx);
  const out = { credits: 0, shieldSeconds: 0n, units: new Set<string>(), powerUps: new Map<string, number>() };
  for (const o of offers) {
    if (o.from_player_id !== playerId || o.offer_id === excludeOfferId) continue;
    for (const item of o.payload?.give ?? []) {
      if (item.kind === 'credits') out.credits += item.amount;
      else if (item.kind === 'shieldSeconds') out.shieldSeconds += BigInt(item.amount);
      else if ((item.kind === 'unit' || item.kind === 'packedBuilding') && item.ref) out.units.add(item.ref);
      else if (item.kind === 'powerUp' && item.ref) out.powerUps.set(item.ref, (out.powerUps.get(item.ref) ?? 0) + item.amount);
    }
  }
  return out;
}

interface AlliancePermRow { alliance_id: string; role: string; permissions: Record<string, boolean> }

async function barterAllianceRow(tx: PoolClient, worldId: string, playerId: string): Promise<AlliancePermRow | undefined> {
  const { rows } = await tx.query<AlliancePermRow>(
    `select m.alliance_id, m.role, m.permissions
       from alliance_member m join alliance a on a.alliance_id = m.alliance_id
      where a.world_id = $1 and a.disbanded_at is null and m.player_id = $2 and m.left_at is null`,
    [worldId, playerId]);
  return rows[0];
}

const barterPerm = (m: AlliancePermRow, key: 'trade' | 'unitTransfer'): boolean =>
  m.role === 'leader' || m.permissions?.[key] === true;

/** Both parties must share an alliance; 'trade' is required of each, and
 *  'unitTransfer' of any side actually moving units. */
async function barterAllianceCheck(
  tx: PoolClient, worldId: string,
  fromId: string, toId: string, fromUnits: boolean, toUnits: boolean,
): Promise<string | null> {
  const [a, b] = await Promise.all([
    barterAllianceRow(tx, worldId, fromId), barterAllianceRow(tx, worldId, toId),
  ]);
  if (!a || !b || a.alliance_id !== b.alliance_id) return 'NOT_ALLIED';
  if (!barterPerm(a, 'trade') || !barterPerm(b, 'trade')) return 'TRADE_NOT_GRANTED';
  if (fromUnits && !barterPerm(a, 'unitTransfer')) return 'UNIT_TRANSFER_NOT_GRANTED';
  if (toUnits && !barterPerm(b, 'unitTransfer')) return 'UNIT_TRANSFER_NOT_GRANTED';
  return null;
}

/** The starter credit grant a player must have harvested before bartering
 *  assets or credits (PW26 anti-sockpuppet rule). */
async function barterStarterGrant(tx: PoolClient, regionId: string, rules: MmoRulesProfile): Promise<number> {
  const { rows } = await tx.query<{ seed: unknown }>('select seed from region where region_id = $1', [regionId]);
  const simSpec = (rows[0]?.seed as { sim?: { packId?: string } } | null)?.sim;
  const pack = packById(simSpec?.packId ?? 'td');
  return (pack?.startCredits.standard ?? 0) * rules.starterCreditsMultiplier;
}

/**
 * Validate one side's outgoing items against live sim state, durable balances
 * and open-offer reservations. Read-only: callers run this BEFORE claiming the
 * offer so a rejection leaves no partial writes.
 */
async function validateBarterGive(
  tx: PoolClient, ctx: HandlerCtx, rules: MmoRulesProfile,
  side: { playerId: string; slot: number }, items: BarterItem[],
  opts: { nowMs: number; excludeOfferId?: string },
): Promise<GiveCheck> {
  const g = ctx.game?.();
  const p = g?.players[side.slot];
  if (!g || !p) return { ok: false, reason: 'PLAYER_NOT_IN_REGION' };
  const reserved = await barterReservations(tx, side.playerId, opts.excludeOfferId);

  let credits = 0;
  let shieldSeconds = 0n;
  const units: { ref: string; simId: number }[] = [];
  const packed: { ref: string; simId: number }[] = [];
  const powerUps = new Map<string, number>();
  const seenUnits = new Set<string>();

  for (const item of items) {
    switch (item.kind) {
      case 'credits': credits += item.amount; break;
      case 'shieldSeconds': shieldSeconds += BigInt(item.amount); break;
      case 'packedBuilding': {
        // PW14: only a live packed carrier is tradable — the same entity keeps
        // its durable id through pack/deploy, so the ref never changes form.
        if (item.amount !== 1 || !item.ref) return { ok: false, reason: 'BAD_ITEM' };
        if (seenUnits.has(item.ref) || reserved.units.has(item.ref)) return { ok: false, reason: 'UNIT_RESERVED' };
        seenUnits.add(item.ref);
        const simId = ctx.simIdFor?.(item.ref);
        const e = simId != null ? g.entities.get(simId) : undefined;
        if (simId == null || !e || e.kind !== 'unit' || !e.packedType || e.hp <= 0 || e.carriedBy
          || e.owner !== side.slot || e.bound !== 0) {
          return { ok: false, reason: 'UNIT_NOT_TRANSFERABLE' };
        }
        packed.push({ ref: item.ref, simId });
        break;
      }
      case 'unit': {
        if (item.amount !== 1 || !item.ref) return { ok: false, reason: 'BAD_ITEM' };
        if (seenUnits.has(item.ref) || reserved.units.has(item.ref)) return { ok: false, reason: 'UNIT_RESERVED' };
        seenUnits.add(item.ref);
        const simId = ctx.simIdFor?.(item.ref);
        const e = simId != null ? g.entities.get(simId) : undefined;
        // A packed carrier is a building in transport, not a unit — it trades
        // only through the packedBuilding kind so the ledger records 'packed'.
        if (simId == null || !e || e.kind !== 'unit' || e.packedType || e.hp <= 0 || e.carriedBy
          || e.owner !== side.slot || e.bound !== 0) {
          return { ok: false, reason: 'UNIT_NOT_TRANSFERABLE' };
        }
        units.push({ ref: item.ref, simId });
        break;
      }
      case 'powerUp': {
        if (!item.ref || item.amount < 1) return { ok: false, reason: 'BAD_ITEM' };
        powerUps.set(item.ref, (powerUps.get(item.ref) ?? 0) + item.amount);
        break;
      }
    }
  }

  if (credits > 0 && credits > p.credits - reserved.credits) {
    return { ok: false, reason: 'INSUFFICIENT_CREDITS' };
  }
  if (shieldSeconds > 0n) {
    // Only earned hours are tradable (PW26): committed armed/active shields draw
    // the nightly grant first, so at most `committed - nightly` can eat earned.
    const b = await shieldBalancesTx(tx, side.playerId);
    const today = utcShieldDay(opts.nowMs);
    const nightlyAvail = b.nightly.day === today ? b.nightly.seconds : BigInt(rules.nightlyShieldSeconds);
    const committed = await committedShieldSeconds(side.playerId, opts.nowMs, tx);
    const committedFromEarned = committed > nightlyAvail ? committed - nightlyAvail : 0n;
    const offerable = b.earned.seconds - committedFromEarned - reserved.shieldSeconds;
    if (shieldSeconds > offerable) return { ok: false, reason: 'INSUFFICIENT_SHIELD' };
  }
  for (const [kind, amount] of powerUps) {
    const held = await powerupBalance(tx, side.playerId, kind);
    const want = BigInt(amount + (reserved.powerUps.get(kind) ?? 0));
    if (want > held) return { ok: false, reason: 'INSUFFICIENT_POWERUP' };
  }
  return {
    ok: true,
    give: {
      credits, shieldSeconds, units, packed,
      powerUps: [...powerUps.entries()].map(([kind, amount]) => ({ kind, amount })),
      hasAssets: items.length > 0,
    },
  };
}

/** PW26: an account must have harvested its starter grant before sending
 *  assets or credits, so fresh accounts cannot launder the grant. */
function barterHarvestGateOk(ctx: HandlerCtx, slot: number, grant: number): boolean {
  const p = ctx.game?.()?.players[slot];
  return (p?.stats.harvested ?? 0) >= grant;
}

/**
 * The default persistent-world action handler. Actions owned by later issues
 * (protection, barter, sites, chat fan-out) report UNSUPPORTED until their
 * milestone lands — they stay journaled intents, never silently applied.
 */
export function createWorldHandler(rules: MmoRulesProfile = PERSISTENT_RULES_V1): WorldActionHandler {
  return async (tx: PoolClient, action: MmoWorldAction, ctx: HandlerCtx): Promise<WorldHandlerResult> => {
    try {
      switch (action.t) {
        case 'allianceCreate': {
          const worldId = await worldIdFor(tx, ctx.regionId);
          const alliance = await allianceCreate(tx, { worldId, name: action.name, leaderId: ctx.playerId });
          return {
            result: { accepted: true, allianceId: alliance.alliance_id, name: alliance.name, allyKey: Number(alliance.ally_key) },
            sim: await allySyncSim(tx, ctx, [ctx.playerId]),
          };
        }
        case 'allianceInvite': {
          await allianceInvite(tx, { allianceId: action.allianceId, playerId: action.playerId, invitedBy: ctx.playerId });
          return { result: { accepted: true } };
        }
        case 'allianceJoin': {
          await allianceJoin(tx, { allianceId: action.allianceId, playerId: ctx.playerId, maxMembers: rules.allianceMaxMembers });
          return {
            result: { accepted: true, allianceId: action.allianceId },
            sim: await allySyncSim(tx, ctx, [ctx.playerId]),
          };
        }
        case 'allianceLeave': {
          // Capture former members before the delete so the departed player (and
          // only they — keys of remaining members are unchanged) resyncs to -1.
          const { rows } = await tx.query<{ player_id: string }>(
            `select m.player_id from alliance_member m
               join alliance a on a.alliance_id = m.alliance_id
              where a.world_id = (select world_id from region where region_id = $1)
                and a.disbanded_at is null and m.left_at is null and m.player_id = $2`,
            [ctx.regionId, ctx.playerId]);
          const left = await allianceLeave(tx, ctx.playerId);
          if (!left) return { result: { accepted: false, reason: 'NOT_IN_ALLIANCE' } };
          // PW34: leaving the alliance irreversibly invalidates every live
          // capture consent this player is party to in this region.
          const killed = await engineerConsentInvalidateForPlayers(tx, {
            regionId: ctx.regionId, playerIds: [ctx.playerId] });
          return {
            result: { accepted: true, allianceId: left.allianceId },
            sim: await allySyncSim(tx, ctx, rows.map(r => r.player_id)),
            fanout: consentInvalidatedFanout(ctx.regionId, killed),
          };
        }
        case 'allianceKick': {
          await allianceKick(tx, { allianceId: await allianceIdOf(tx, ctx), leaderId: ctx.playerId, targetId: action.playerId });
          const killed = await engineerConsentInvalidateForPlayers(tx, {
            regionId: ctx.regionId, playerIds: [action.playerId] });
          return {
            result: { accepted: true },
            sim: await allySyncSim(tx, ctx, [action.playerId]),
            fanout: consentInvalidatedFanout(ctx.regionId, killed),
          };
        }
        case 'allianceSetPermissions': {
          await allianceSetPermissions(tx, {
            allianceId: await allianceIdOf(tx, ctx), leaderId: ctx.playerId,
            targetId: action.playerId, permissions: { ...action.permissions },
          });
          return { result: { accepted: true } };
        }
        case 'allianceDisband': {
          const allianceId = await allianceIdOf(tx, ctx);
          const { rows } = await tx.query<{ player_id: string }>(
            'select player_id from alliance_member where alliance_id = $1 and left_at is null', [allianceId]);
          await allianceDisband(tx, { allianceId, leaderId: ctx.playerId });
          const killed = await engineerConsentInvalidateForPlayers(tx, {
            regionId: ctx.regionId, playerIds: rows.map(r => r.player_id) });
          return {
            result: { accepted: true },
            sim: await allySyncSim(tx, ctx, rows.map(r => r.player_id)),
            fanout: consentInvalidatedFanout(ctx.regionId, killed),
          };
        }
        case 'setAutoRepair': {
          await setAutoRepair(ctx.playerId, action.on, tx);
          const slot = ctx.slotOf(ctx.playerId);
          return {
            result: { accepted: true, on: action.on },
            sim: slot === undefined ? [] : [{ slot, command: { t: 'setAutoRepair', slot, on: action.on } }],
          };
        }
        case 'setCrossing': {
          // THU-2944: border crossing rights are granted to a named player in
          // this region; the sim keeps the grant with the granting player.
          const slot = ctx.slotOf(ctx.playerId), to = ctx.slotOf(action.playerId);
          if (slot === undefined) return { result: { accepted: false, reason: 'NOT_IN_REGION' } };
          if (to === undefined || to === slot) return { result: { accepted: false, reason: 'NO_PLAYER' } };
          return {
            result: { accepted: true, on: action.on },
            sim: [{ slot, command: { t: 'setCrossing', slot, to, on: action.on } }],
          };
        }
        case 'allianceTrade': {
          // THU-2944: credits move only between members of the same alliance;
          // the sim then requires the alliance to hold land and the funds.
          const slot = ctx.slotOf(ctx.playerId), to = ctx.slotOf(action.playerId);
          if (slot === undefined) return { result: { accepted: false, reason: 'NOT_IN_REGION' } };
          if (to === undefined || to === slot) return { result: { accepted: false, reason: 'NO_PLAYER' } };
          const { rows: reg } = await tx.query<{ world_id: string }>(
            'select world_id from region where region_id = $1', [ctx.regionId]);
          const mine = reg[0] ? await allianceForPlayer(reg[0].world_id, ctx.playerId) : undefined;
          const theirs = reg[0] ? await allianceForPlayer(reg[0].world_id, action.playerId) : undefined;
          if (!mine || !theirs || mine.alliance.alliance_id !== theirs.alliance.alliance_id) {
            return { result: { accepted: false, reason: 'NOT_ALLIED' } };
          }
          const g = ctx.game?.();
          if (g && g.claimedCells(slot) <= 0) return { result: { accepted: false, reason: 'NO_TERRITORY' } };
          if (g && (g.players[slot]?.credits ?? 0) < action.amount) return { result: { accepted: false, reason: 'INSUFFICIENT_CREDITS' } };
          return {
            result: { accepted: true, amount: action.amount },
            sim: [{ slot, command: { t: 'tradeCredits', slot, to, amount: action.amount } }],
          };
        }
        case 'selectShield': {
          // PW10: explicit owner selection only — nothing activates here. The
          // armed record waits for the offline transition the region's
          // protection_eval job applies under the fence.
          const compound = await compoundForPlayer(action.compoundId, ctx.playerId);
          if (!compound || compound.state !== 'active' || compound.region_id !== ctx.regionId) {
            return { result: { accepted: false, reason: 'NO_COMPOUND' } };
          }
          const now = Date.now();
          const available = await availableShieldSeconds(tx, {
            playerId: ctx.playerId, nightlyGrantSeconds: rules.nightlyShieldSeconds, nowMs: now,
          });
          const committed = await committedShieldSeconds(ctx.playerId, now, tx);
          if (BigInt(action.seconds) > available - committed) {
            return { result: { accepted: false, reason: 'INSUFFICIENT_SHIELD' } };
          }
          await armShieldRecord(tx, { compoundId: action.compoundId, playerId: ctx.playerId, seconds: action.seconds, nowMs: now });
          await pokeProtectionEval(ctx.regionId, now, tx);
          return { result: { accepted: true, compoundId: action.compoundId, seconds: action.seconds } };
        }
        case 'settle': {
          // PW11 newcomer settlement: first world-entry creates the one-ever
          // settlement row (faction, spawn cell, starter grant, NEWCOMER
          // protection state) and joins the player into the sim. Repeated
          // settles are idempotent — they never duplicate assets or restart
          // the protection clock.
          const worldId = await worldIdFor(tx, ctx.regionId);
          const { rows: regionRows } = await tx.query<{ seed: unknown }>(
            'select seed from region where region_id = $1', [ctx.regionId]);
          const simSpec = (regionRows[0]?.seed as { sim?: { packId?: string; mapId?: string; seed?: number; worldgen?: WorldgenSpec } } | null)?.sim;
          const packId = simSpec?.packId ?? 'td';
          const pack = packById(packId);
          if (!pack) return { result: { accepted: false, reason: 'BAD_PACK' } };
          // PW28: universal-world regions have a single 'commander' faction —
          // the player's mashup loadout is the real roster choice.
          const universal = pack.id === WORLD_PACK_ID;
          const mapId = simSpec?.mapId ?? pack.maps[0].id;
          const preset = pack.maps.find(m => m.id === mapId) ?? pack.maps[0];
          // PW16: worldgen regions size their map from the spec, not a preset.
          const mapW = simSpec?.worldgen?.width ?? preset.width;
          const mapH = simSpec?.worldgen?.height ?? preset.height;
          const mapSeed = Number(simSpec?.seed ?? 0);

          const existing = await getSettlement(ctx.playerId, tx);
          const game = ctx.game?.();
          const inSim = ctx.slotOf(ctx.playerId) !== undefined
            || (game?.players.some(pl => pl.pid === ctx.playerId) ?? false);

          const { rows: nameRows } = await tx.query<{ display_name: string }>(
            'select display_name from player where player_id = $1', [ctx.playerId]);
          const displayName = nameRows[0]?.display_name ?? 'Commander';

          if (existing) {
            if (existing.region_id !== ctx.regionId) {
              return { result: { accepted: false, reason: 'SETTLED_ELSEWHERE', regionId: existing.region_id } };
            }
            if (inSim) return { result: { accepted: true, settled: true, alreadySettled: true } };
            // The durable settlement stands but the sim lost the player (region
            // rebuilt from an older spec): re-join at the recorded cell WITHOUT
            // re-granting the starter army — assets already granted stay gone
            // only if the snapshot lost them, and a second grant would dupe.
            let prot: ProtectionRecord | null = null;
            try { prot = existing.protection ? parseProtectionRecord(existing.protection) : null; } catch { prot = null; }
            const cell = existing.cell_y * mapW + existing.cell_x;
            return {
              result: { accepted: true, settled: true, rejoin: true },
              sim: [{
                slot: -1,
                command: {
                  t: 'join',
                  player: {
                    name: displayName, faction: existing.faction, ai: false,
                    playerId: ctx.playerId, cell,
                    newcomerProtected: prot?.status === 'active',
                    // PW28: rebuild the same loadout gate the settle chose.
                    ...(universal ? { allowedDefs: worldAllowedDefs(loadoutFromStored(existing.loadout)) } : {}),
                  },
                },
              }],
            };
          }

          // PW28+: once a world has a universal region, legacy regions keep
          // their existing settlers but take no newcomers — a fresh settle on
          // a two-faction roster would strand the player outside the full
          // Fusion catalogue. Entry routing already prefers universal regions;
          // this also covers stale sessions and explicit ?region= links.
          if (!universal) {
            const { rows: uni } = await tx.query(
              `select 1 from region where world_id = $1 and seed->'sim'->>'packId' = $2 limit 1`,
              [worldId, WORLD_PACK_ID]);
            if (uni.length) {
              return { result: { accepted: false, reason: 'REGION_RETIRED' } };
            }
          }

          // PW28: universal-world settlers must pick a mashup loadout; the
          // region validates every slot key against the live catalogue.
          let loadout: MashupLoadout | undefined;
          if (universal) {
            const problem = worldLoadoutProblem(action.loadout);
            if (problem) return { result: { accepted: false, reason: 'BAD_LOADOUT', detail: problem } };
            loadout = action.loadout;
          }
          const faction = universal
            ? pack.factions[0]
            : pack.factions.find(f => f.id === action.faction);
          if (!faction) return { result: { accepted: false, reason: 'BAD_FACTION' } };

          // Keep-away cells: every live asset of every other player PLUS their
          // durable settlement cell — the journaled settle can land before the
          // previous newcomer's starter units finish applying, and a durable
          // base must still push the next spawn the full separation band away.
          const keepAway: number[] = [];
          if (game) {
            for (const e of game.entities.values()) {
              if (e.hp <= 0 || e.owner < 0) continue;
              if (game.players[e.owner]?.pid === ctx.playerId) continue;
              keepAway.push(toCell(e.y) * mapW + toCell(e.x));
            }
          }
          const { rows: settledCells } = await tx.query<{ player_id: string; cell_x: number; cell_y: number }>(
            'select player_id, cell_x, cell_y from settlement where region_id = $1 and player_id <> $2',
            [ctx.regionId, ctx.playerId]);
          for (const s of settledCells) keepAway.push(s.cell_y * mapW + s.cell_x);
          const preferCell = action.x >= 0 && action.y >= 0 && action.x < mapW && action.y < mapH
            ? action.y * mapW + action.x : undefined;
          const pick = pickSpawnCell({
            packId, mapId, seed: mapSeed, worldgen: simSpec?.worldgen, keepAwayCells: keepAway,
            separationCells: rules.spawnSeparationCells, preferCell, salt: ctx.playerId,
          });
          const grantUnits = universal ? worldStarterUnits(loadout!) : starterLoadout(pack, faction).units;
          const credits = pack.startCredits.standard * rules.starterCreditsMultiplier;
          const settlementId = randomUUID();
          const nowMs = Date.now();
          const protection = newProtection('NEWCOMER', settlementId, ctx.playerId, nowMs, rules);
          const { settlement, created } = await createSettlement({
            settlementId, playerId: ctx.playerId, worldId, regionId: ctx.regionId,
            faction: faction.id, cellX: pick.x, cellY: pick.y, protection,
            loadout: universal ? loadout : undefined,
          }, tx);
          if (!created) {
            // A concurrent settle won the insert — behave exactly like the
            // already-settled path above.
            return { result: { accepted: true, settled: true, alreadySettled: true } };
          }
          // Durable audit: the settle command is the journaled cause; this row
          // records the grant for the asset ledger's NEWCOMER_SPAWN kind.
          if (ctx.epoch !== undefined) {
            await tx.query(
              `insert into economy_operation (operation_id, region_id, authority_epoch, simulation_tick, kind, canonical_action, authoritative_result)
               values ($1,$2,$3,$4,'NEWCOMER_SPAWN',$5,$6)`,
              [randomUUID(), ctx.regionId, ctx.epoch, String(ctx.tick ?? 0),
               JSON.stringify({ kind: 'NEWCOMER_SPAWN', playerId: ctx.playerId, regionId: ctx.regionId, faction: faction.id, x: pick.x, y: pick.y }),
               JSON.stringify({ settlementId: settlement.settlement_id, cellX: pick.x, cellY: pick.y })]);
          }
          // Schedule the durable evaluator so the online-hour/lapse deadlines are
          // journaled even if no further pokes arrive (PW11).
          await pokeProtectionEval(ctx.regionId, nowMs, tx);
          // PW19: materialize the newcomer's first objective set in the same tx —
          // progress bumps only count against rows that already exist.
          const { rows: reg } = await tx.query<{ world_id: string }>(
            'select world_id from region where region_id = $1', [ctx.regionId]);
          if (reg[0]) {
            const rw = rules.rewards;
            await ensureObjectives(tx, {
              worldId: reg[0].world_id, playerId: ctx.playerId,
              dailyCount: rw.dailyObjectives, dailySeconds: rw.dailyObjectiveShieldSeconds,
              weeklySeconds: rw.weeklyObjectiveShieldSeconds,
            });
          }
          return {
            result: {
              accepted: true, settled: true, settlementId: settlement.settlement_id,
              faction: faction.id, cellX: pick.x, cellY: pick.y, adjusted: pick.adjusted,
            },
            sim: [{
              slot: -1,
              command: {
                t: 'join',
                player: {
                  name: displayName, faction: faction.id, ai: false,
                  playerId: ctx.playerId, cell: pick.cell,
                  starter: { credits, units: grantUnits },
                  newcomerProtected: true,
                  // PW28: the loadout's allowed-def set is the build gate.
                  ...(universal ? { allowedDefs: worldAllowedDefs(loadout!) } : {}),
                },
              },
            }],
          };
        }
        case 'sell': {
          // PW12: ordinary SELL_REFUND — remove the structure and credit its
          // owner exactly once. Bound assets (starter grant, recovery MCV/yard)
          // cannot be sold; the engine re-checks `bound` at apply time. There
          // is deliberately no attack lockout: selling under fire is the
          // approved escape-and-rebuild rule, and the recovery evaluator (not
          // this handler) decides whether the sale qualified for recovery.
          if (ctx.slot === undefined) return { result: { accepted: false, reason: 'UNKNOWN_PLAYER' } };
          const simId = ctx.simIdFor?.(action.entityId);
          const g = ctx.game?.();
          const e = simId != null ? g?.entities.get(simId) : undefined;
          if (simId == null || !g || !e || e.kind !== 'structure' || e.hp <= 0 || e.carriedBy
            || e.owner !== ctx.slot || e.bound !== 0) {
            return { result: { accepted: false, reason: 'NOT_SELLABLE' } };
          }
          const sdef = g.pack.structures[e.type];
          const refund = Math.floor((sdef.cost * g.pack.sellRefundPercent * e.hp) / (100 * e.maxHp));
          const { rows: compRows } = await tx.query<{ compound_id: string }>(
            `select compound_id from compound
              where player_id = $1 and region_id = $2 and state <> 'destroyed'
              order by created_at limit 1`, [ctx.playerId, ctx.regionId]);
          const compoundId = compRows[0]?.compound_id;
          const operationId = randomUUID();
          if (ctx.epoch !== undefined) {
            await tx.query(
              `insert into economy_operation (operation_id, region_id, authority_epoch, simulation_tick, kind, canonical_action, authoritative_result)
               values ($1,$2,$3,$4,'SELL_REFUND',$5,$6)`,
              [operationId, ctx.regionId, ctx.epoch, String(ctx.tick ?? 0),
               JSON.stringify({
                 kind: 'SELL_REFUND', entityId: action.entityId,
                 ...(compoundId ? { compoundId } : {}),
               }),
               JSON.stringify({ refund, structure: e.type, simId })]);
            await tx.query(
              `insert into asset_ledger (operation_id, entity_id, region_id, kind, from_owner, to_owner, physical_state, engine_entity_key, detail)
               values ($1,$2,$3,'SELL_REFUND',$4,null,'destroyed',$5,$6)`,
              [operationId, action.entityId, ctx.regionId, ctx.playerId, String(simId),
               JSON.stringify({ refund, structure: e.type })]);
          }
          // A sale can be the qualifying last building — nudge the recovery
          // evaluator so the grant lands promptly after the sim applies.
          await scheduleJob({
            regionId: ctx.regionId, kind: 'recovery_eval', dueAtMs: Date.now(),
            dedupeKey: `rec_eval:${ctx.regionId}:sell:${operationId}`,
            payload: { reason: 'sell' },
          }, tx).catch(() => undefined);
          return {
            result: { accepted: true, sold: action.entityId, refund },
            sim: [{ slot: ctx.slot, command: { t: 'sell', id: simId } }],
          };
        }
        case 'endSetupProtection': {
          // The player chose to fight now: their newcomer setup protection ends
          // at once (it otherwise ends after an hour online or a day). The
          // settlement record is the authority; the sim mirror drops the flag
          // at the same journal boundary.
          if (ctx.slot === undefined) return { result: { accepted: false, reason: 'UNKNOWN_PLAYER' } };
          const { rows } = await tx.query<{ settlement_id: string; protection: unknown }>(
            `select s.settlement_id, s.protection
               from settlement s
               join region r on r.region_id = s.region_id
              where s.player_id = $1
                and r.world_id = (select world_id from region where region_id = $2)
                and coalesce(s.protection->>'status', 'ended') <> 'ended'
              for update of s`,
            [ctx.playerId, ctx.regionId]);
          let ended = 0;
          for (const row of rows) {
            let rec: ProtectionRecord;
            try { rec = parseProtectionRecord(row.protection); } catch { continue; }
            if (rec.kind !== 'NEWCOMER' || rec.status === 'ended') continue;
            await updateSettlementProtection(tx, row.settlement_id, { ...rec, status: 'ended', onlineSinceMs: null });
            ended++;
          }
          if (!ended) return { result: { accepted: false, reason: 'NOT_PROTECTED' } };
          return {
            result: { accepted: true, ended: true },
            sim: [{ slot: ctx.slot, command: { t: 'setNewcomerProtection', slot: ctx.slot, on: false } }],
          };
        }
        case 'endRecovery': {
          // PW12: the player's choice ends recovery early. The durable RECOVERY
          // record (keyed by episode id) is the authority; the sim mirror
          // drops the protection flags at the same journal boundary.
          if (ctx.slot === undefined) return { result: { accepted: false, reason: 'UNKNOWN_PLAYER' } };
          const { rows } = await tx.query<{
            episode_id: string; compound_id: string; player_id: string; kind: 'RECOVERY';
            status: 'active'; generation: string; armed_seconds: string;
            online_ms: string; online_since_ms: string | null; lapse_at_ms: string | null;
            started_at_ms: string | null; ends_at_ms: string | null;
            milestone_power: string; milestone_barracks: string;
          }>(
            `select re.episode_id, pr.compound_id, pr.player_id, pr.kind, pr.status, pr.generation::text,
                    pr.armed_seconds::text, pr.online_ms::text, pr.online_since_ms::text,
                    pr.lapse_at_ms::text, pr.started_at_ms::text, pr.ends_at_ms::text,
                    pr.milestone_power::text, pr.milestone_barracks::text
               from recovery_episode re
               join protection_record pr on pr.compound_id = re.episode_id and pr.kind = 'RECOVERY'
              where re.player_id = $1 and re.region_id = $2 and re.status = 'active' and pr.status = 'active'`,
            [ctx.playerId, ctx.regionId]);
          const row = rows[0];
          if (!row) return { result: { accepted: false, reason: 'NO_RECOVERY' } };
          const rec: ProtectionRecord = {
            kind: 'RECOVERY', status: 'active', compoundId: row.compound_id, ownerId: row.player_id,
            generation: row.generation, onlineMs: Number(row.online_ms),
            onlineSinceMs: row.online_since_ms !== null ? Number(row.online_since_ms) : null,
            lapseAtMs: row.lapse_at_ms !== null ? Number(row.lapse_at_ms) : null,
            armedSeconds: Number(row.armed_seconds),
            startedAtMs: row.started_at_ms !== null ? Number(row.started_at_ms) : null,
            endsAtMs: row.ends_at_ms !== null ? Number(row.ends_at_ms) : null,
            milestonePower: Number(row.milestone_power), milestoneBarracks: Number(row.milestone_barracks),
          };
          const nxt = protectionTransition(rec, { t: 'player_end_recovery', atMs: Date.now() }, rules);
          const record: ProtectionRow = {
            compound_id: row.compound_id, player_id: row.player_id, kind: 'RECOVERY',
            status: nxt.status, generation: String(nxt.generation), armed_seconds: String(nxt.armedSeconds),
            online_ms: String(nxt.onlineMs),
            online_since_ms: nxt.onlineSinceMs !== null ? String(nxt.onlineSinceMs) : null,
            lapse_at_ms: nxt.lapseAtMs !== null ? String(nxt.lapseAtMs) : null,
            started_at_ms: nxt.startedAtMs !== null ? String(nxt.startedAtMs) : null,
            ends_at_ms: nxt.endsAtMs !== null ? String(nxt.endsAtMs) : null,
            milestone_power: String(nxt.milestonePower), milestone_barracks: String(nxt.milestoneBarracks),
          };
          await saveProtectionRecord(tx, record);
          await closeRecoveryEpisode(row.episode_id, 'completed', tx);
          if (ctx.epoch !== undefined) {
            await tx.query(
              `insert into economy_operation (operation_id, region_id, authority_epoch, simulation_tick, kind, canonical_action, authoritative_result)
               values ($1,$2,$3,$4,'RECOVERY_TRANSITION',$5,$6)`,
              [randomUUID(), ctx.regionId, ctx.epoch, String(ctx.tick ?? 0),
               JSON.stringify({ kind: 'RECOVERY_TRANSITION', compoundId: row.compound_id, enter: false }),
               JSON.stringify({ episodeId: row.episode_id, reason: 'player_end_recovery' })]);
          }
          return {
            result: { accepted: true, ended: true, episodeId: row.episode_id },
            sim: [{ slot: ctx.slot, command: { t: 'setRecovery', slot: ctx.slot, on: false } }],
          };
        }
        case 'clearShield': {
          const cleared = await clearShieldRecord(tx, { compoundId: action.compoundId, playerId: ctx.playerId });
          if (!cleared) {
            const { rows } = await tx.query<{ status: string }>(
              `select status from protection_record
                where compound_id = $1 and player_id = $2 and kind = 'OFFLINE_EARNED'`,
              [action.compoundId, ctx.playerId]);
            const reason = rows[0]?.status === 'active' ? 'SHIELD_ACTIVE' : 'NO_SELECTION';
            return { result: { accepted: false, reason } };
          }
          await pokeProtectionEval(ctx.regionId, Date.now(), tx);
          return { result: { accepted: true, compoundId: action.compoundId } };
        }
        case 'barterOffer': {
          // PW13: the offerer asserts the full bilateral package; nothing moves
          // until the recipient accepts. Give-side assets are validated now and
          // reserved against the player's other open offers; the want side is
          // validated again at acceptance.
          const offer = action.offer;
          if (offer.fromId !== ctx.playerId) return { result: { accepted: false, reason: 'NOT_OFFERER' } };
          if (offer.regionId !== ctx.regionId) return { result: { accepted: false, reason: 'WRONG_REGION' } };
          if (ctx.slot === undefined) return { result: { accepted: false, reason: 'UNKNOWN_PLAYER' } };
          const now = Date.now();
          const toSlot = ctx.slotOf(offer.toId);
          if (toSlot === undefined) return { result: { accepted: false, reason: 'PLAYER_NOT_IN_REGION' } };
          const expiresAtMs = Math.min(offer.expiresAtMs, now + BARTER_OFFER_TTL_MS);
          if (expiresAtMs <= now + 1000) return { result: { accepted: false, reason: 'BAD_EXPIRY' } };

          const worldId = await worldIdFor(tx, ctx.regionId);
          const unitCargo = (items: BarterItem[]) => items.some(i => i.kind === 'unit' || i.kind === 'packedBuilding');
          const permError = await barterAllianceCheck(tx, worldId, offer.fromId, offer.toId,
            unitCargo(offer.give), unitCargo(offer.want));
          if (permError) return { result: { accepted: false, reason: permError } };

          const check = await validateBarterGive(tx, ctx, rules,
            { playerId: offer.fromId, slot: ctx.slot }, offer.give, { nowMs: now });
          if (!check.ok) return { result: { accepted: false, reason: check.reason } };
          if (check.give.hasAssets) {
            const grant = await barterStarterGrant(tx, ctx.regionId, rules);
            if (!barterHarvestGateOk(ctx, ctx.slot, grant)) {
              return { result: { accepted: false, reason: 'HARVEST_GATE' } };
            }
          }

          const created = await createTradeOfferTx(tx, {
            offerId: offer.offerId, regionId: ctx.regionId, offer, expiresAtMs,
          });
          if (!created) return { result: { accepted: false, reason: 'OFFER_EXISTS' } };
          await raiseNotification(tx, {
            playerId: offer.toId, kind: 'trade_offer',
            dedupeKey: `barter-offer:${offer.offerId}`,
            payload: { offerId: offer.offerId, fromId: offer.fromId },
            regionId: ctx.regionId, deliverAfter: new Date(now),
          });
          return { result: { accepted: true, offerId: offer.offerId, expiresAtMs } };
        }
        case 'barterAccept': {
          // Atomic settlement: validate BOTH sides, claim the offer, then write
          // the operation audit, asset ledger and balance moves — all inside the
          // journal transaction. The sim commands (unit transfers, credit deltas)
          // apply at the same boundary; durable shield/power-up moves commit here.
          if (ctx.slot === undefined) return { result: { accepted: false, reason: 'UNKNOWN_PLAYER' } };
          const row = await tradeOfferById(action.offerId, tx);
          if (!row || row.region_id !== ctx.regionId) return { result: { accepted: false, reason: 'OFFER_NOT_FOUND' } };
          const expired = new Date(row.expires_at).getTime() <= Date.now();
          if (row.status !== 'open' || expired) {
            if (row.status === 'open' && expired) await resolveTradeOfferTx(tx, row.offer_id, 'expired');
            return { result: { accepted: false, reason: expired ? 'OFFER_EXPIRED' : 'OFFER_NOT_OPEN' } };
          }
          if (row.to_player_id !== ctx.playerId) return { result: { accepted: false, reason: 'NOT_RECIPIENT' } };
          const offer = row.payload;
          const fromSlot = ctx.slotOf(offer.fromId);
          const toSlot = ctx.slotOf(offer.toId);
          if (fromSlot === undefined || toSlot === undefined) {
            return { result: { accepted: false, reason: 'PLAYER_NOT_IN_REGION' } };
          }

          // Revalidate everything fresh: units may have died, moved, been sold
          // or shield-armed since the offer was created.
          const worldId = await worldIdFor(tx, ctx.regionId);
          const unitCargo = (items: BarterItem[]) => items.some(i => i.kind === 'unit' || i.kind === 'packedBuilding');
          const permError = await barterAllianceCheck(tx, worldId, offer.fromId, offer.toId,
            unitCargo(offer.give), unitCargo(offer.want));
          if (permError) return { result: { accepted: false, reason: permError } };

          const now = Date.now();
          const fromCheck = await validateBarterGive(tx, ctx, rules,
            { playerId: offer.fromId, slot: fromSlot }, offer.give,
            { nowMs: now, excludeOfferId: row.offer_id });
          if (!fromCheck.ok) return { result: { accepted: false, reason: `GIVE_${fromCheck.reason}` } };
          const toCheck = await validateBarterGive(tx, ctx, rules,
            { playerId: offer.toId, slot: toSlot }, offer.want, { nowMs: now });
          if (!toCheck.ok) return { result: { accepted: false, reason: `WANT_${toCheck.reason}` } };

          const grant = await barterStarterGrant(tx, ctx.regionId, rules);
          if (fromCheck.give.hasAssets && !barterHarvestGateOk(ctx, fromSlot, grant)) {
            return { result: { accepted: false, reason: 'GIVE_HARVEST_GATE' } };
          }
          if (toCheck.give.hasAssets && !barterHarvestGateOk(ctx, toSlot, grant)) {
            return { result: { accepted: false, reason: 'WANT_HARVEST_GATE' } };
          }

          // Claim before any writes: the status guard makes a duplicate or
          // competing accept lose here with zero side effects.
          const operationId = randomUUID();
          const claimed = await resolveTradeOfferTx(tx, row.offer_id, 'settled', operationId);
          if (!claimed) return { result: { accepted: false, reason: 'OFFER_NOT_OPEN' } };

          // Durable balance moves (credits live only in the sim — see below).
          for (const pu of fromCheck.give.powerUps) {
            await adjustPowerup(tx, { playerId: offer.fromId, kind: pu.kind, delta: -pu.amount, effectKey: `barter:${row.offer_id}:out:${offer.fromId}:${pu.kind}`, operationId });
            await adjustPowerup(tx, { playerId: offer.toId, kind: pu.kind, delta: pu.amount, effectKey: `barter:${row.offer_id}:in:${offer.toId}:${pu.kind}`, operationId });
          }
          for (const pu of toCheck.give.powerUps) {
            await adjustPowerup(tx, { playerId: offer.toId, kind: pu.kind, delta: -pu.amount, effectKey: `barter:${row.offer_id}:out:${offer.toId}:${pu.kind}`, operationId });
            await adjustPowerup(tx, { playerId: offer.fromId, kind: pu.kind, delta: pu.amount, effectKey: `barter:${row.offer_id}:in:${offer.fromId}:${pu.kind}`, operationId });
          }
          if (fromCheck.give.shieldSeconds > 0n) {
            const moved = await transferEarnedShieldSeconds(tx, {
              fromId: offer.fromId, toId: offer.toId, seconds: fromCheck.give.shieldSeconds,
            });
            if (!moved) throw new MmoStoreError('INSUFFICIENT_SHIELD', 'earned shield balance changed');
          }
          if (toCheck.give.shieldSeconds > 0n) {
            const moved = await transferEarnedShieldSeconds(tx, {
              fromId: offer.toId, toId: offer.fromId, seconds: toCheck.give.shieldSeconds,
            });
            if (!moved) throw new MmoStoreError('INSUFFICIENT_SHIELD', 'earned shield balance changed');
          }

          // Trade audit: one BARTER operation plus an asset-ledger row per unit
          // whose ownership changed (credits/shield/power-ups have no entity id;
          // their movement is fully described in the operation payload).
          if (ctx.epoch !== undefined) {
            await tx.query(
              `insert into economy_operation (operation_id, region_id, authority_epoch, simulation_tick, kind, canonical_action, authoritative_result)
               values ($1,$2,$3,$4,'BARTER',$5,$6)`,
              [operationId, ctx.regionId, ctx.epoch, String(ctx.tick ?? 0),
               JSON.stringify({ kind: 'BARTER', offerId: row.offer_id, fromId: offer.fromId, toId: offer.toId, give: offer.give, want: offer.want }),
               JSON.stringify({ settled: true, credits: { from: fromCheck.give.credits, to: toCheck.give.credits } })]);
            for (const u of fromCheck.give.units) {
              await tx.query(
                `insert into asset_ledger (operation_id, entity_id, region_id, kind, from_owner, to_owner, physical_state, engine_entity_key, detail)
                 values ($1,$2,$3,'BARTER',$4,$5,'deployed',$6,$7)`,
                [operationId, u.ref, ctx.regionId, offer.fromId, offer.toId, String(u.simId),
                 JSON.stringify({ offerId: row.offer_id, direction: 'give' })]);
            }
            for (const u of toCheck.give.units) {
              await tx.query(
                `insert into asset_ledger (operation_id, entity_id, region_id, kind, from_owner, to_owner, physical_state, engine_entity_key, detail)
                 values ($1,$2,$3,'BARTER',$4,$5,'deployed',$6,$7)`,
                [operationId, u.ref, ctx.regionId, offer.toId, offer.fromId, String(u.simId),
                 JSON.stringify({ offerId: row.offer_id, direction: 'want' })]);
            }
            for (const u of fromCheck.give.packed) {
              await tx.query(
                `insert into asset_ledger (operation_id, entity_id, region_id, kind, from_owner, to_owner, physical_state, engine_entity_key, detail)
                 values ($1,$2,$3,'BARTER',$4,$5,'packed',$6,$7)`,
                [operationId, u.ref, ctx.regionId, offer.fromId, offer.toId, String(u.simId),
                 JSON.stringify({ offerId: row.offer_id, direction: 'give' })]);
            }
            for (const u of toCheck.give.packed) {
              await tx.query(
                `insert into asset_ledger (operation_id, entity_id, region_id, kind, from_owner, to_owner, physical_state, engine_entity_key, detail)
                 values ($1,$2,$3,'BARTER',$4,$5,'packed',$6,$7)`,
                [operationId, u.ref, ctx.regionId, offer.toId, offer.fromId, String(u.simId),
                 JSON.stringify({ offerId: row.offer_id, direction: 'want' })]);
            }
          }

          const giveCredits = fromCheck.give.credits;
          const wantCredits = toCheck.give.credits;
          const sim: { slot: number; command: Command }[] = [];
          if (giveCredits !== wantCredits) {
            sim.push({ slot: -1, command: { t: 'adjustCredits', slot: fromSlot, delta: wantCredits - giveCredits } });
            sim.push({ slot: -1, command: { t: 'adjustCredits', slot: toSlot, delta: giveCredits - wantCredits } });
          }
          const fromIds = [...fromCheck.give.units, ...fromCheck.give.packed].map(u => u.simId);
          const toIds = [...toCheck.give.units, ...toCheck.give.packed].map(u => u.simId);
          if (fromIds.length) {
            sim.push({ slot: fromSlot, command: { t: 'transfer', ids: fromIds, to: toSlot } });
          }
          if (toIds.length) {
            sim.push({ slot: toSlot, command: { t: 'transfer', ids: toIds, to: fromSlot } });
          }
          // PW19: a settled barter proves the act for both sides' objectives.
          await bumpObjectiveProgress(tx, { playerId: offer.fromId, kind: 'barter_complete' });
          await bumpObjectiveProgress(tx, { playerId: offer.toId, kind: 'barter_complete' });
          return {
            result: { accepted: true, settled: true, offerId: row.offer_id, operationId },
            sim,
          };
        }
        case 'pack': {
          // PW14: a deployed structure becomes its dedicated carrier — same
          // entity and durable id, no refund, no recovery trigger by itself.
          // Bound assets and non-packable types (walls, floors, water builds)
          // reject; the engine re-checks at apply.
          if (ctx.slot === undefined) return { result: { accepted: false, reason: 'UNKNOWN_PLAYER' } };
          const simId = ctx.simIdFor?.(action.entityId);
          const g = ctx.game?.();
          const e = simId != null ? g?.entities.get(simId) : undefined;
          const sdef = e ? g?.pack.structures[e.type] : undefined;
          const carrierDef = e ? g?.pack.units[`pack_${e.type}`] : undefined;
          if (simId == null || !g || !e || !sdef || !carrierDef || e.kind !== 'structure' || e.hp <= 0
            || e.carriedBy || e.owner !== ctx.slot || e.bound !== 0
            || sdef.wall || sdef.floor || sdef.onWater) {
            return { result: { accepted: false, reason: 'NOT_PACKABLE' } };
          }
          const operationId = randomUUID();
          if (ctx.epoch !== undefined) {
            await tx.query(
              `insert into economy_operation (operation_id, region_id, authority_epoch, simulation_tick, kind, canonical_action, authoritative_result)
               values ($1,$2,$3,$4,'PACK',$5,$6)`,
              [operationId, ctx.regionId, ctx.epoch, String(ctx.tick ?? 0),
               JSON.stringify({ kind: 'PACK', entityId: action.entityId }),
               JSON.stringify({ structure: e.type, simId })]);
            await tx.query(
              `insert into asset_ledger (operation_id, entity_id, region_id, kind, from_owner, to_owner, physical_state, engine_entity_key, detail)
               values ($1,$2,$3,'PACK',$4,$4,'packed',$5,$6)`,
              [operationId, action.entityId, ctx.regionId, ctx.playerId, String(simId),
               JSON.stringify({ structure: e.type })]);
          }
          return {
            result: { accepted: true, packed: action.entityId, operationId },
            sim: [{ slot: ctx.slot, command: { t: 'pack', id: simId } }],
          };
        }
        case 'unpack':
        case 'redeploy': {
          // PW14: carrier → deployed building at a valid site (x,y = footprint
          // top-left cell). Pre-validated against the live sim so an illegal
          // site rejects here; the engine re-validates atomically at apply and
          // an invalid site can never lose or duplicate the asset.
          if (ctx.slot === undefined) return { result: { accepted: false, reason: 'UNKNOWN_PLAYER' } };
          const simId = ctx.simIdFor?.(action.entityId);
          const g = ctx.game?.();
          const e = simId != null ? g?.entities.get(simId) : undefined;
          if (simId == null || !g || !e || e.kind !== 'unit' || !e.packedType || e.hp <= 0
            || e.carriedBy || e.owner !== ctx.slot) {
            return { result: { accepted: false, reason: 'NOT_A_CARRIER' } };
          }
          const structType = e.packedType;
          const sdef = g.pack.structures[structType];
          const p = g.players[ctx.slot];
          if (!sdef || !p) return { result: { accepted: false, reason: 'UNKNOWN_STRUCTURE' } };
          const cc = g.cellOf(e);
          const ccx = cc % g.map.w, ccy = Math.floor(cc / g.map.w);
          if (ccx < action.x - 1 || ccx > action.x + sdef.w || ccy < action.y - 1 || ccy > action.y + sdef.h
            || !g.canPlace(p, structType, action.x, action.y, true, simId)) {
            return { result: { accepted: false, reason: 'INVALID_SITE' } };
          }
          const operationId = randomUUID();
          const opKind = action.t === 'redeploy' ? 'DEPLOY' : 'UNPACK';
          if (ctx.epoch !== undefined) {
            await tx.query(
              `insert into economy_operation (operation_id, region_id, authority_epoch, simulation_tick, kind, canonical_action, authoritative_result)
               values ($1,$2,$3,$4,$5,$6,$7)`,
              [operationId, ctx.regionId, ctx.epoch, String(ctx.tick ?? 0), opKind,
               JSON.stringify({ kind: opKind, entityId: action.entityId, x: action.x, y: action.y }),
               JSON.stringify({ structure: structType, simId })]);
            await tx.query(
              `insert into asset_ledger (operation_id, entity_id, region_id, kind, from_owner, to_owner, physical_state, engine_entity_key, detail)
               values ($1,$2,$3,$4,$5,$5,'deployed',$6,$7)`,
              [operationId, action.entityId, ctx.regionId, opKind, ctx.playerId, String(simId),
               JSON.stringify({ structure: structType, x: action.x, y: action.y })]);
          }
          // D6/COMRADE 18 §3.7: a superweapon facility coming back online is
          // announced to everyone settled in the region. Charge itself restarts
          // from zero inside the engine — the announcement is the only extra.
          if (sdef.superweapon) {
            const { rows: roster } = await tx.query<{ player_id: string }>(
              'select player_id from settlement where region_id = $1', [ctx.regionId]);
            for (const r of roster) {
              await raiseNotification(tx, {
                playerId: r.player_id, kind: 'system',
                dedupeKey: `swdeploy:${action.entityId}:${operationId}`,
                payload: { event: 'superweapon_deployed', structure: structType, ownerId: ctx.playerId },
                regionId: ctx.regionId, deliverAfter: new Date(),
              });
            }
          }
          await bumpObjectiveProgress(tx, { playerId: ctx.playerId, kind: 'unpack_building' });
          return {
            result: { accepted: true, deployed: action.entityId, operationId },
            sim: [{ slot: ctx.slot, command: { t: 'unpack', id: simId, x: action.x, y: action.y } }],
          };
        }
        case 'objectiveClaim': {
          // PW19: claim a completed objective — the reward lands as earned
          // shield seconds inside this same journal transaction.
          if (ctx.slot === undefined) return { result: { accepted: false, reason: 'UNKNOWN_PLAYER' } };
          const claimed = await claimObjectiveTx(tx, { objectiveId: action.objectiveId, playerId: ctx.playerId });
          if ('error' in claimed) return { result: { accepted: false, reason: claimed.error } };
          return { result: { accepted: true, rewardSeconds: claimed.rewardSeconds } };
        }
        case 'barterDecline':
        case 'barterCancel': {
          const row = await tradeOfferById(action.offerId, tx);
          if (!row || row.region_id !== ctx.regionId) return { result: { accepted: false, reason: 'OFFER_NOT_FOUND' } };
          const isRecipient = row.to_player_id === ctx.playerId;
          const isOfferer = row.from_player_id === ctx.playerId;
          const expected = action.t === 'barterDecline' ? isRecipient : isOfferer;
          if (!expected) return { result: { accepted: false, reason: action.t === 'barterDecline' ? 'NOT_RECIPIENT' : 'NOT_OFFERER' } };
          const expired = new Date(row.expires_at).getTime() <= Date.now();
          const status = action.t === 'barterDecline' ? 'declined' : 'cancelled';
          if (expired && row.status === 'open') {
            await resolveTradeOfferTx(tx, row.offer_id, 'expired');
            return { result: { accepted: false, reason: 'OFFER_EXPIRED' } };
          }
          const done = await resolveTradeOfferTx(tx, row.offer_id, status);
          if (!done) return { result: { accepted: false, reason: 'OFFER_NOT_OPEN' } };
          return { result: { accepted: true, offerId: row.offer_id, status } };
        }
        case 'regionTransfer': {
          // PW18: cross-region unit handoff. The region_transfer row is the
          // durable protocol; the unit walks to the edge under a journaled
          // 'depart' command, the source runner releases it (SOURCE_RELEASED)
          // and the destination runner materializes the manifest — exactly
          // one live copy exists at every phase.
          const game = ctx.game?.();
          const sim = ctx.simIdFor?.(action.entityId);
          if (!game || sim === null || sim === undefined) return { result: { accepted: false, reason: 'UNKNOWN_ENTITY' } };
          const e = game.entities.get(sim);
          if (!e || e.hp <= 0 || e.kind !== 'unit') return { result: { accepted: false, reason: 'NOT_TRANSFERABLE' } };
          if (e.carriedBy) return { result: { accepted: false, reason: 'CARGO_ABOARD' } };
          const ownerPid = game.players[e.owner]?.pid;
          if (!ownerPid || ownerPid !== ctx.playerId) return { result: { accepted: false, reason: 'NOT_OWNER' } };
          if (action.destRegionId === ctx.regionId) return { result: { accepted: false, reason: 'SAME_REGION' } };
          const { rows: destRows } = await tx.query<{ world_id: string; lifecycle: string }>(
            'select world_id, lifecycle from region where region_id = $1', [action.destRegionId]);
          const dest = destRows[0];
          if (!dest) return { result: { accepted: false, reason: 'NO_REGION' } };
          if (dest.world_id !== (await worldIdFor(tx, ctx.regionId))) return { result: { accepted: false, reason: 'FOREIGN_WORLD' } };
          if (dest.lifecycle === 'failed') return { result: { accepted: false, reason: 'DEST_UNAVAILABLE' } };
          const existing = await liveTransferForEntity(action.entityId, tx);
          if (existing) {
            // Dedup: same live asset, same transfer — but if its depart walk was
            // interrupted (stop order, teleport), re-issue depart so the row
            // cannot wedge in PREPARED forever.
            const sim2 = ctx.simIdFor?.(action.entityId);
            const e2 = sim2 !== null && sim2 !== undefined ? game.entities.get(sim2) : undefined;
            const redepart = !!e2 && e2.hp > 0 && e2.order !== 'depart';
            return {
              result: { accepted: true, transferId: existing.transfer_id, state: existing.state, deduplicated: true },
              sim: redepart ? [{ slot: e2!.owner, command: { t: 'depart', ids: [sim2!] } }] : [],
            };
          }
          const transferId = randomUUID();
          const manifest = game.transferManifest(e);
          const row = await createTransfer({
            transferId, entityId: action.entityId, sourceRegionId: ctx.regionId,
            destRegionId: action.destRegionId, sourceEpoch: ctx.epoch,
            payload: { simId: sim, ownerPid, manifest },
          }, tx);
          return {
            result: { accepted: true, transferId: row.transfer_id, state: row.state },
            sim: [{ slot: e.owner, command: { t: 'depart', ids: [sim] } }],
          };
        }
        case 'seamMove': {
          // THU-2943: the same fenced transfer as regionTransfer, but the
          // destination comes from the world layout and the unit leaves through
          // the named edge cell — there is no player-visible region at all.
          const game = ctx.game?.();
          if (!game) return { result: { accepted: false, reason: 'NO_REGION_SIM' } };
          const dest = await neighbourRegion(ctx.regionId, action.edge, tx);
          if (!dest) return { result: { accepted: false, reason: 'WORLD_EDGE' } };
          const { rows: destRows } = await tx.query<{ lifecycle: string }>('select lifecycle from region where region_id = $1', [dest]);
          if (!destRows[0] || destRows[0].lifecycle === 'failed') return { result: { accepted: false, reason: 'DEST_UNAVAILABLE' } };
          const { w, h } = game.map;
          const along = Math.max(0, Math.min((action.edge === 'north' || action.edge === 'south' ? w : h) - 1, action.along));
          const exitCell = action.edge === 'north' ? along : action.edge === 'south' ? (h - 1) * w + along
            : action.edge === 'west' ? along * w : along * w + (w - 1);
          // THU-2943 seam bridges: leaving over a bridge half means arriving on
          // the far region's half — refuse up front when that half is down.
          const overDeck = (game.map.deck?.[exitCell] ?? 0) > 0;
          const farDeckDown = overDeck && seamDeckOpen(ctx.peerGame?.(dest), action.edge, along) === false;
          const ground = (t: string) => ['infantry', 'vehicle'].includes(game.pack.units[t]?.kind ?? '');
          // A unit with no route to the exit cell would walk to the nearest
          // reachable cell and idle there, its transfer stuck PREPARED: refuse it.
          const reaches = (e: { x: number; y: number; type: string }) => {
            const def = game.pack.units[e.type];
            if (!def) return false;
            const kind = game.moveClass(def);
            if (kind === 'aircraft') return true;
            const from = game.cellOf(e);
            if (from === exitCell) return true;
            if (!passable(game.pack, game.map, exitCell, kind)) return false;
            const path = findPath(game.pack, game.map, kind, from, exitCell, { maxNodes: w * h });
            return path[path.length - 1] === exitCell;
          };
          let bridgeOut = 0, noRoute = 0;
          const sims: { slot: number; command: Command }[] = [];
          const moved: { entityId: string; transferId: string; deduplicated?: boolean }[] = [];
          for (const entityId of action.entityIds) {
            const sim = ctx.simIdFor?.(entityId);
            const e = sim === null || sim === undefined ? undefined : game.entities.get(sim);
            if (!e || e.hp <= 0 || e.kind !== 'unit' || e.carriedBy) continue;
            if (game.players[e.owner]?.pid !== ctx.playerId) continue;
            if (farDeckDown && ground(e.type)) { bridgeOut++; continue; }
            if (!reaches(e)) { noRoute++; continue; }
            const existing = await liveTransferForEntity(entityId, tx);
            if (existing) { moved.push({ entityId, transferId: existing.transfer_id, deduplicated: true }); continue; }
            const transferId = randomUUID();
            await createTransfer({
              transferId, entityId, sourceRegionId: ctx.regionId, destRegionId: dest, sourceEpoch: ctx.epoch,
              payload: {
                simId: sim, ownerPid: ctx.playerId, manifest: game.transferManifest(e),
                seam: {
                  edge: action.edge, along, ...(action.toX !== undefined ? { toX: action.toX, toY: action.toY } : {}),
                  ...(overDeck && ground(e.type) ? { deck: true } : {}),
                },
              },
            }, tx);
            moved.push({ entityId, transferId });
            sims.push({ slot: e.owner, command: { t: 'depart', ids: [sim!], cell: exitCell } });
          }
          if (!moved.length) return { result: { accepted: false, reason: bridgeOut ? 'BRIDGE_OUT' : noRoute ? 'NO_ROUTE' : 'NOTHING_TO_MOVE' } };
          return { result: { accepted: true, moved, ...(bridgeOut ? { bridgeOut } : {}), ...(noRoute ? { noRoute } : {}) }, sim: sims };
        }
        case 'regionTransferCancel': {
          const existing = await liveTransferForEntity(action.entityId, tx);
          if (!existing || existing.source_region_id !== ctx.regionId) {
            return { result: { accepted: false, reason: 'NO_LIVE_TRANSFER' } };
          }
          if (existing.state !== 'PREPARED') {
            return { result: { accepted: false, reason: 'TOO_LATE', state: existing.state } };
          }
          const sim = ctx.simIdFor?.(action.entityId);
          const e = sim !== null && sim !== undefined ? ctx.game?.()?.entities.get(sim) : undefined;
          await transitionTransfer(existing.transfer_id, 'CANCELLED', tx);
          return {
            result: { accepted: true, transferId: existing.transfer_id, state: 'CANCELLED' },
            sim: e && e.hp > 0 ? [{ slot: e.owner, command: { t: 'stop', ids: [sim!] } }] : [],
          };
        }
        // -----------------------------------------------------------------
        // PW34: allied Engineer capture consent — private, one-use, bound to
        // the exact engineer and building. The durable row is the decision;
        // an accept is mirrored into the sim as a journaled consentGrant and
        // every shield/ownership/relationship/protection check is repeated at
        // physical arrival inside the engine.
        // -----------------------------------------------------------------
        case 'engineerRequest': {
          const game = ctx.game?.();
          if (!game || ctx.slot === undefined) return { result: { accepted: false, reason: 'NOT_IN_REGION' } };
          const engSim = ctx.simIdFor?.(action.engineerId);
          const bSim = ctx.simIdFor?.(action.buildingId);
          if (engSim === null || engSim === undefined || bSim === null || bSim === undefined) {
            return { result: { accepted: false, reason: 'UNKNOWN_ENTITY' } };
          }
          const eng = game.entities.get(engSim);
          const bld = game.entities.get(bSim);
          if (!eng || eng.kind !== 'unit' || eng.hp <= 0 || eng.carriedBy || eng.owner !== ctx.slot
            || !game.unitDef(eng).engineer) {
            return { result: { accepted: false, reason: 'NOT_ENGINEER' } };
          }
          if (!bld || bld.kind !== 'structure' || bld.hp <= 0 || game.structDef(bld).site) {
            return { result: { accepted: false, reason: 'NOT_BUILDING' } };
          }
          const ownerPid = game.players[bld.owner]?.pid;
          if (!ownerPid || ownerPid === ctx.playerId) return { result: { accepted: false, reason: 'NOT_ALLIED_TARGET' } };
          // Requester and owner must currently share an alliance in this world.
          const worldId = await worldIdFor(tx, ctx.regionId);
          const { rows: allyRows } = await tx.query<{ player_id: string; alliance_id: string }>(
            `select m.player_id, m.alliance_id from alliance_member m
               join alliance a on a.alliance_id = m.alliance_id
              where a.world_id = $1 and a.disbanded_at is null and m.left_at is null
                and m.player_id = any($2::uuid[])`,
            [worldId, [ctx.playerId, ownerPid]]);
          const allyOf = new Map(allyRows.map(r => [r.player_id, r.alliance_id]));
          if (!allyOf.get(ctx.playerId) || allyOf.get(ctx.playerId) !== allyOf.get(ownerPid)) {
            return { result: { accepted: false, reason: 'NOT_ALLIED' } };
          }
          // One pending request per engineer+building pair; re-asking returns
          // the live request id (and re-fans the private notice).
          const existing = await engineerConsentPendingFor(tx, {
            regionId: ctx.regionId, requesterId: ctx.playerId, ownerId: ownerPid,
            engineerId: action.engineerId, buildingId: action.buildingId,
          });
          if (existing) {
            return {
              result: { accepted: true, requestId: existing.request_id, deduplicated: true },
              fanout: [{
                regionId: ctx.regionId, topic: 'mmo.private',
                payload: {
                  kind: 'engineer-consent-request', playerId: ownerPid,
                  requestId: existing.request_id, requesterId: ctx.playerId,
                  engineerId: action.engineerId, buildingId: action.buildingId,
                  regionId: ctx.regionId,
                },
              }],
            };
          }
          const requestId = randomUUID();
          const { rows: who } = await tx.query<{ display_name: string }>(
            'select display_name from player where player_id = $1', [ctx.playerId]);
          await engineerConsentCreate(tx, {
            requestId, worldId, regionId: ctx.regionId,
            requesterId: ctx.playerId, ownerId: ownerPid,
            engineerId: action.engineerId, buildingId: action.buildingId,
            engineerSimId: engSim, buildingSimId: bSim,
          });
          return {
            result: { accepted: true, requestId },
            fanout: [{
              regionId: ctx.regionId, topic: 'mmo.private',
              payload: {
                kind: 'engineer-consent-request', playerId: ownerPid,
                requestId, requesterId: ctx.playerId,
                requesterName: who[0]?.display_name ?? 'Commander',
                engineerId: action.engineerId, buildingId: action.buildingId,
                regionId: ctx.regionId, x: eng.x, y: eng.y,
              },
            }],
          };
        }
        case 'engineerConsent': {
          const { rows } = await tx.query<EngineerConsentRow>(
            `select * from engineer_consent where request_id = $1 for update`, [action.requestId]);
          const row = rows[0];
          if (!row || row.region_id !== ctx.regionId) return { result: { accepted: false, reason: 'NO_REQUEST' } };
          if (row.owner_id !== ctx.playerId) return { result: { accepted: false, reason: 'NOT_OWNER' } };
          if (row.state !== 'pending') return { result: { accepted: false, reason: 'NOT_PENDING', state: row.state } };
          const game = ctx.game?.();
          const ownerSlot = ctx.slotOf(row.owner_id);
          const requesterSlot = ctx.slotOf(row.requester_id);
          const eng = row.engineer_sim_id !== null ? game?.entities.get(row.engineer_sim_id) : undefined;
          const bld = row.building_sim_id !== null ? game?.entities.get(row.building_sim_id) : undefined;
          // Decision-time recheck: both entities live, building still owned by
          // the consenting owner, and the alliance still holds.
          const buildingOk = !!bld && bld.kind === 'structure' && bld.hp > 0
            && game!.players[bld.owner]?.pid === row.owner_id;
          const engineerOk = !!eng && eng.kind === 'unit' && eng.hp > 0 && !eng.carriedBy
            && eng.owner === requesterSlot;
          const worldId = await worldIdFor(tx, ctx.regionId);
          // Both parties must currently share ONE live alliance — a bare
          // distinct-alliance count also passes when only one of them is in
          // any alliance at all.
          const { rows: allyRows } = await tx.query<{ player_id: string; alliance_id: string }>(
            `select m.player_id, m.alliance_id from alliance_member m
               join alliance a on a.alliance_id = m.alliance_id
              where a.world_id = $1 and a.disbanded_at is null and m.left_at is null
                and m.player_id = any($2::uuid[])`,
            [worldId, [row.requester_id, row.owner_id]]);
          const allyOf = new Map(allyRows.map(r => [r.player_id, r.alliance_id]));
          const stillAllied = allyOf.get(row.requester_id) !== undefined
            && allyOf.get(row.requester_id) === allyOf.get(row.owner_id);
          if (!buildingOk || !engineerOk || !stillAllied || ownerSlot === undefined || requesterSlot === undefined) {
            await engineerConsentInvalidate(action.requestId, tx);
            return {
              result: { accepted: false, reason: 'INVALIDATED' },
              fanout: [{
                regionId: ctx.regionId, topic: 'mmo.private',
                payload: {
                  kind: 'engineer-consent-result', playerId: row.requester_id,
                  requestId: action.requestId, decision: 'invalidated', regionId: ctx.regionId,
                  engineerId: row.engineer_id, buildingId: row.building_id,
                },
              }],
            };
          }
          const decided = await engineerConsentDecide(tx, {
            requestId: action.requestId, ownerId: ctx.playerId, decision: action.decision,
          });
          if (!decided) return { result: { accepted: false, reason: 'NOT_PENDING' } };
          const decision = action.decision === 'accept' ? 'accepted' : 'declined';
          return {
            result: { accepted: true, requestId: action.requestId, decision },
            sim: action.decision === 'accept' ? [{
              // Apply world state in journal order before unit orders at this tick.
              slot: -1,
              command: {
                t: 'consentGrant', requestId: action.requestId,
                engineer: row.engineer_sim_id!, building: row.building_sim_id!,
                owner: ownerSlot, requester: requesterSlot,
                // Bind the ownership generation observed at decision time so a
                // capture between decision and journaled application cannot
                // launder the grant onto the new owner.
                ownerGen: bld!.ownerGen,
              },
            }] : [],
            fanout: [{
              regionId: ctx.regionId, topic: 'mmo.private',
              payload: {
                kind: 'engineer-consent-result', playerId: row.requester_id,
                requestId: action.requestId, decision, regionId: ctx.regionId,
                engineerId: row.engineer_id, buildingId: row.building_id,
              },
            }],
          };
        }
        case 'engineerCancel': {
          const { rows } = await tx.query<EngineerConsentRow>(
            `select * from engineer_consent where request_id = $1 for update`, [action.requestId]);
          const row = rows[0];
          if (!row || row.region_id !== ctx.regionId) return { result: { accepted: false, reason: 'NO_REQUEST' } };
          if (row.requester_id !== ctx.playerId) return { result: { accepted: false, reason: 'NOT_REQUESTER' } };
          const done = await engineerConsentCancel(tx, { requestId: action.requestId, requesterId: ctx.playerId });
          if (!done) return { result: { accepted: false, reason: 'NOT_PENDING', state: row.state } };
          return {
            result: { accepted: true, requestId: action.requestId, state: 'cancelled' },
            fanout: [{
              regionId: ctx.regionId, topic: 'mmo.private',
              payload: {
                kind: 'engineer-consent-request-closed', playerId: row.owner_id,
                requestId: action.requestId, decision: 'cancelled', regionId: ctx.regionId,
              },
            }],
          };
        }
        case 'engineerConsentList': {
          // Durable recovery read: every consent touching this player in this
          // region, newest first, with both parties' display names so the
          // client can rebuild queues after mount/reconnect.
          const { rows } = await tx.query<EngineerConsentRow & { requester_name: string; owner_name: string }>(
            `select c.*, rp.display_name as requester_name, op.display_name as owner_name
               from engineer_consent c
               join player rp on rp.player_id = c.requester_id
               join player op on op.player_id = c.owner_id
              where c.region_id = $1 and (c.requester_id = $2 or c.owner_id = $2)
              order by c.created_at desc limit 50`,
            [ctx.regionId, ctx.playerId]);
          return {
            result: {
              accepted: true,
              requests: rows.map(r => ({
                requestId: r.request_id, state: r.state,
                role: r.requester_id === ctx.playerId ? 'requester' : 'owner',
                otherName: r.requester_id === ctx.playerId ? r.owner_name : r.requester_name,
                engineerId: r.engineer_id, buildingId: r.building_id,
                createdAt: r.created_at, decidedAt: r.decided_at, consumedAt: r.consumed_at,
              })),
            },
          };
        }
        case 'chat': {
          // PW19: journaled chat. The region channel fans out to this region's
          // subscribers; the alliance channel resolves every member's settlement
          // region so allies elsewhere in the world still receive it. Rate-limited
          // per player; length is already capped by the contract parser.
          const text = action.text.trim();
          if (!text) return { result: { accepted: false, reason: 'EMPTY' } };
          const { rows: recent } = await tx.query<{ n: string }>(
            `select count(*)::text as n from region_event
              where region_id = $1 and event_kind = 'command'
                and payload->>'playerId' = $2
                and payload->'action'->>'t' = 'chat'
                and created_at > clock_timestamp() - interval '10 seconds'`,
            [ctx.regionId, ctx.playerId]);
          if (Number(recent[0]?.n ?? 0) >= 5) {
            return { result: { accepted: false, reason: 'RATE_LIMITED' } };
          }
          const { rows: who } = await tx.query<{ display_name: string }>(
            'select display_name from player where player_id = $1', [ctx.playerId]);
          const fromName = who[0]?.display_name ?? 'Commander';
          let targets = [ctx.regionId];
          let allianceId: string | undefined;
          if (action.channel === 'alliance') {
            const { rows: reg } = await tx.query<{ world_id: string }>(
              'select world_id from region where region_id = $1', [ctx.regionId]);
            const found = reg[0] ? await allianceForPlayer(reg[0].world_id, ctx.playerId) : undefined;
            if (!found) return { result: { accepted: false, reason: 'NOT_IN_ALLIANCE' } };
            allianceId = found.alliance.alliance_id;
            const members = await allianceMembers(allianceId);
            const { rows: settled } = await tx.query<{ region_id: string }>(
              'select distinct region_id from settlement where player_id = any($1::uuid[])',
              [members.map(m => m.player_id)]);
            targets = [...new Set(settled.map(r => r.region_id))];
            if (!targets.length) targets = [ctx.regionId];
          }
          return {
            result: { accepted: true, channel: action.channel },
            fanout: targets.map(regionId => ({
              regionId, topic: 'mmo.chat',
              payload: {
                channel: action.channel, allianceId,
                fromId: ctx.playerId, fromName, text,
              },
            })),
          };
        }
        case 'bridgeExport': {
          // ADR 015: same starter-grant harvest gate as outbound barter (PW26).
          return await handleBridgeExport(tx, action, ctx, rules, {
            starterGrant: await barterStarterGrant(tx, ctx.regionId, rules),
          });
        }
        case 'bridgeClaim':
          return await handleBridgeClaim(tx, action, ctx);
        default:
          return { result: { accepted: false, reason: 'UNSUPPORTED_ACTION', action: action.t } };
      }
    } catch (error) {
      return fail(error);
    }
  };
}

/**
 * PW10: nudge the region's protection evaluator. Dedupe is bucketed to one poke
 * per region per 5 s; the eval itself is idempotent and reschedules its own chain
 * at real deadlines (shield expiry, battle-clear recheck).
 */
export async function pokeProtectionEval(regionId: string, nowMs: number, q?: Queryable): Promise<void> {
  await scheduleJob({
    regionId, kind: 'protection_eval', dueAtMs: nowMs,
    dedupeKey: `prot_eval:${regionId}:poke:${Math.floor(nowMs / 5000)}`,
    payload: { reason: 'poke' },
  }, q).catch(() => undefined);
}

/**
 * PW12: nudge the region's recovery evaluator — a returning player may need a
 * grant (evacuated while offline), a milestone check, or an attack-end. Same
 * 5 s bucket dedupe as the protection poke.
 */
export async function pokeRecoveryEval(regionId: string, nowMs: number, q?: Queryable): Promise<void> {
  await scheduleJob({
    regionId, kind: 'recovery_eval', dueAtMs: nowMs,
    dedupeKey: `rec_eval:${regionId}:poke:${Math.floor(nowMs / 5000)}`,
    payload: { reason: 'poke' },
  }, q).catch(() => undefined);
}

async function allianceIdOf(tx: PoolClient, ctx: HandlerCtx): Promise<string> {
  const { rows } = await tx.query<{ alliance_id: string }>(
    `select m.alliance_id from alliance_member m
       join alliance a on a.alliance_id = m.alliance_id
       join region r on r.world_id = a.world_id
      where r.region_id = $1 and a.disbanded_at is null and m.left_at is null and m.player_id = $2`,
    [ctx.regionId, ctx.playerId]);
  if (!rows[0]) throw new MmoStoreError('NOT_IN_ALLIANCE', 'player belongs to no alliance in this world');
  return rows[0].alliance_id;
}
