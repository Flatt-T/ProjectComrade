// ADR 015: the two journaled world actions of the wallet bridge. They run inside
// the region runner's journal transaction (journal-first, exactly once): every
// read happens before any write so a rejection leaves nothing behind, and the
// sim — not this handler — has the final word on the debit (all-or-nothing
// bridgeDebit, receipted back through the runner drain).
import type { PoolClient } from 'pg';
import type { Command, Game } from '@comrade/fusion';
import { MMO_BRIDGE_DEFAULT, type MmoRulesProfile } from '@comrade/contracts';
import { bridgeConfig } from './config.js';
import { activeWalletLink, bridgePaused, exportedSince, pendingDebits } from './store.js';

export interface BridgeHandlerCtx {
  regionId: string; playerId: string; slot: number | undefined;
  game?: () => Game | undefined;
  epoch?: string; tick?: number;
}

export interface BridgeHandlerResult {
  result: { accepted: boolean; reason?: string; [k: string]: unknown };
  sim?: { slot: number; command: Command }[];
}

const reject = (reason: string, extra: Record<string, unknown> = {}): BridgeHandlerResult =>
  ({ result: { accepted: false, reason, ...extra } });

function bridgeOn(): boolean {
  try { return bridgeConfig() !== null; } catch { return false; }
}

export async function handleBridgeExport(
  tx: PoolClient, action: { exportId: string; credits: number }, ctx: BridgeHandlerCtx,
  rules: MmoRulesProfile, gate: { starterGrant: number; nowMs?: number },
): Promise<BridgeHandlerResult> {
  if (!bridgeOn()) return reject('BRIDGE_DISABLED');
  const limits = rules.bridge ?? MMO_BRIDGE_DEFAULT;
  const nowMs = gate.nowMs ?? Date.now();
  const g = ctx.game?.();
  const p = ctx.slot === undefined ? undefined : g?.players[ctx.slot];
  if (!g || !p || ctx.slot === undefined) return reject('PLAYER_NOT_IN_REGION');

  const credits = action.credits;
  if (credits % limits.creditsPerToken !== 0) return reject('NOT_WHOLE_TOKENS', { creditsPerToken: limits.creditsPerToken });
  if (credits < limits.minExportCredits) return reject('BELOW_MINIMUM', { minExportCredits: limits.minExportCredits });
  if (credits > limits.maxExportCredits) return reject('ABOVE_MAXIMUM', { maxExportCredits: limits.maxExportCredits });

  // Anti-laundering gates (DEC-2.6/PW26 reused): earnings only, never grants.
  if (p.newcomerProtected) return reject('NEWCOMER_PROTECTED');
  if (p.recovering) return reject('RECOVERING');
  if ((p.stats.harvested ?? 0) < gate.starterGrant) return reject('HARVEST_GATE', { starterGrant: gate.starterGrant });

  if (await bridgePaused(tx)) return reject('BRIDGE_PAUSED');
  const link = await activeWalletLink(ctx.playerId, tx);
  if (!link) return reject('NO_WALLET');
  if (nowMs - link.linked_at.getTime() < limits.linkCooldownMs) {
    return reject('LINK_COOLDOWN', { availableAtMs: link.linked_at.getTime() + limits.linkCooldownMs });
  }

  const dup = await tx.query<{ player_id: string }>('select player_id from bridge_export where export_id = $1', [action.exportId]);
  if (dup.rows.length) return reject('DUPLICATE_EXPORT');

  // Pre-check against undecided debits; the sim's all-or-nothing debit is the
  // authority if production spends credits before the tick.
  const pending = await pendingDebits(tx, ctx.playerId, ctx.regionId);
  if (p.credits - pending < credits) return reject('INSUFFICIENT_CREDITS');

  const since = new Date(nowMs - 24 * 3600 * 1000);
  const { rows: w } = await tx.query<{ world_id: string }>('select world_id from region where region_id = $1', [ctx.regionId]);
  const worldId = w[0]?.world_id;
  if (!worldId) return reject('NO_REGION');
  // Serialize the global cap check across regions of this world.
  await tx.query('select pg_advisory_xact_lock(hashtext($1))', [`bridge-export:${worldId}`]);
  if (await exportedSince(tx, { playerId: ctx.playerId }, since) + credits > limits.playerDailyExportCredits) {
    return reject('PLAYER_DAILY_CAP', { playerDailyExportCredits: limits.playerDailyExportCredits });
  }
  if (await exportedSince(tx, { worldId }, since) + credits > limits.globalDailyExportCredits) {
    return reject('GLOBAL_DAILY_CAP');
  }

  const tokens = credits / limits.creditsPerToken;
  await tx.query(
    `insert into bridge_export (export_id, world_id, region_id, player_id, address, credits, tokens)
     values ($1,$2,$3,$4,$5,$6,$7)`,
    [action.exportId, worldId, ctx.regionId, ctx.playerId, link.address, credits, tokens]);
  if (ctx.epoch !== undefined) {
    await tx.query(
      `insert into economy_operation (operation_id, region_id, authority_epoch, simulation_tick, kind, canonical_action, authoritative_result)
       values ($1,$2,$3,$4,'BRIDGE_EXPORT',$5,$6) on conflict (operation_id) do nothing`,
      [action.exportId, ctx.regionId, ctx.epoch, String(ctx.tick ?? 0),
       JSON.stringify({ kind: 'BRIDGE_EXPORT', exportId: action.exportId, playerId: ctx.playerId, credits }),
       JSON.stringify({ address: link.address, tokens })]);
  }
  return {
    result: { accepted: true, exportId: action.exportId, state: 'PENDING_DEBIT', tokens },
    sim: [{ slot: -1, command: { t: 'bridgeDebit', slot: ctx.slot, amount: credits, ref: action.exportId } }],
  };
}

export async function handleBridgeClaim(
  tx: PoolClient, action: { importId: string }, ctx: BridgeHandlerCtx,
): Promise<BridgeHandlerResult> {
  if (!bridgeOn()) return reject('BRIDGE_DISABLED');
  const g = ctx.game?.();
  if (!g || ctx.slot === undefined || !g.players[ctx.slot]) return reject('PLAYER_NOT_IN_REGION');
  // The guarded update is the claim: two concurrent claims cannot both win.
  const { rows } = await tx.query<{ credits: string }>(
    `update bridge_import set state = 'CLAIMING', region_id = $3, claimed_at = clock_timestamp()
      where import_id = $1 and player_id = $2 and state = 'CONFIRMED'
      returning credits::text`, [action.importId, ctx.playerId, ctx.regionId]);
  if (!rows[0]) return reject('NOT_CLAIMABLE');
  const credits = Number(rows[0].credits);
  if (!Number.isSafeInteger(credits) || credits <= 0) return reject('NOT_CLAIMABLE');
  if (ctx.epoch !== undefined) {
    await tx.query(
      `insert into economy_operation (operation_id, region_id, authority_epoch, simulation_tick, kind, canonical_action, authoritative_result)
       values ($1,$2,$3,$4,'BRIDGE_IMPORT',$5,$6) on conflict (operation_id) do nothing`,
      [action.importId, ctx.regionId, ctx.epoch, String(ctx.tick ?? 0),
       JSON.stringify({ kind: 'BRIDGE_IMPORT', importId: action.importId, playerId: ctx.playerId, credits }),
       JSON.stringify({ claimed: true })]);
  }
  return {
    result: { accepted: true, importId: action.importId, credits },
    sim: [{ slot: -1, command: { t: 'bridgeCredit', slot: ctx.slot, amount: credits, ref: action.importId } }],
  };
}
