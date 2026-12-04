// MMO durable store: the only write paths for persistent-world records.
//
// Conventions follow COMRADE 14: every region-state write goes through the fence
// (owner_worker_id + authority_epoch + unexpired lease + monotone tick), the journal
// event, its outbox row and any economy_operation/asset_ledger effects commit in one
// transaction, and retries deduplicate on stable IDs rather than double-applying.
import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient, QueryResult, QueryResultRow } from 'pg';
import { mmoDb, mmoExec, mmoOne, mmoQuery, mmoTransaction } from './db.js';
import { parseBarterOffer, type AlliancePermissions, type BarterOffer, type MmoOperation, type ProtectionRecord } from '@comrade/contracts';

export class MmoStoreError extends Error {
  constructor(public code: string, message: string) { super(message); }
}

const uuid = () => randomUUID();
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/** Key-sorted JSON so canonical payloads compare equal regardless of key order. */
export function canonicalize(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`).join(',')}}`;
}

// ---------------------------------------------------------------------------
// Row shapes (bigint columns arrive as strings from pg)
// ---------------------------------------------------------------------------

export interface WorldRow { world_id: string; ruleset_id: string; ruleset_version: number; pack_revision: string; engine_artifact_sha256: string; }
export interface RegionRow {
  region_id: string; world_id: string; authority_epoch: string; owner_worker_id: string | null;
  lease_expires_at: Date | null; last_committed_seq: string; last_committed_tick: string;
  lifecycle: 'recovering' | 'active' | 'quiescent' | 'checkpointing' | 'inactive' | 'failed';
  started_at_ms?: string | null;
  seed?: unknown;
  ruleset_version?: string;
  engine_artifact_sha256?: string;
  /** PW33: immutable content fingerprint recorded at region creation (NULL on
   *  regions that predate pinning — never backfilled with unverifiable data). */
  fingerprints?: unknown;
}
export interface PlayerRow { player_id: string; account_id: string; display_name: string; }
export interface ProtectionRow {
  compound_id: string; player_id: string; kind: 'NEWCOMER' | 'OFFLINE_EARNED' | 'RECOVERY';
  status: 'armed' | 'active' | 'ended'; generation: string; armed_seconds: string;
  online_ms: string; online_since_ms: string | null; lapse_at_ms: string | null;
  started_at_ms: string | null; ends_at_ms: string | null;
  milestone_power: string; milestone_barracks: string;
}
export interface TransferRow {
  transfer_id: string; entity_id: string; source_region_id: string; dest_region_id: string;
  state: 'PREPARED' | 'SOURCE_RELEASED' | 'DESTINATION_ACCEPTED' | 'COMPLETED' | 'CANCELLED' | 'RECOVERY_REQUIRED';
  payload: unknown; source_epoch: string | null; created_at: string; updated_at: string;
}

// ---------------------------------------------------------------------------
// World, players, regions
// ---------------------------------------------------------------------------

export async function createWorld(args: {
  worldId?: string; rulesetId: string; rulesetVersion: number; packRevision: string;
  engineArtifactSha256: string; capabilities?: unknown; decisions?: unknown;
}): Promise<WorldRow> {
  const id = args.worldId ?? uuid();
  await mmoQuery(
    `insert into world (world_id, ruleset_id, ruleset_version, pack_revision, engine_artifact_sha256, capabilities, decisions)
     values ($1,$2,$3,$4,$5,$6,$7)`,
    [id, args.rulesetId, args.rulesetVersion, args.packRevision, args.engineArtifactSha256,
     JSON.stringify(args.capabilities ?? {}), JSON.stringify(args.decisions ?? {})]);
  return (await mmoOne<WorldRow>('select * from world where world_id = $1', [id]))!;
}

export async function createPlayer(args: { playerId?: string; accountId: string; displayName: string }): Promise<PlayerRow> {
  const id = args.playerId ?? uuid();
  await mmoQuery(
    `insert into player (player_id, account_id, display_name) values ($1,$2,$3)
     on conflict (player_id) do nothing`,
    [id, args.accountId, args.displayName]);
  const row = await mmoOne<PlayerRow>('select * from player where player_id = $1', [id]);
  if (!row) throw new MmoStoreError('PLAYER_CONFLICT', 'player id already used by another account');
  return row;
}

export async function joinWorld(worldId: string, playerId: string): Promise<void> {
  await mmoQuery(
    `insert into world_member (world_id, player_id) values ($1,$2) on conflict do nothing`,
    [worldId, playerId]);
}

/**
 * Persist recomputed power scores for a world's members (PW23). Called by the
 * region runner at checkpoints; scores are derived read-model state, so a plain
 * upsert is correct — the journal remains the authority for asset changes.
 */
export async function updateMemberPowerScores(
  worldId: string, scores: { playerId: string; score: number }[],
): Promise<void> {
  for (const s of scores) {
    await mmoQuery(
      `update world_member set power_score = $3
        where world_id = $1 and player_id = $2`,
      [worldId, s.playerId, Math.max(0, Math.round(s.score))]);
  }
}

/** Power scores of a world's members, for frontier spawn-band checks (PW23). */
export async function memberPowerScores(worldId: string): Promise<{ playerId: string; score: number }[]> {
  const rows = await mmoQuery<{ player_id: string; power_score: string }>(
    `select player_id, power_score from world_member where world_id = $1`, [worldId]);
  return rows.map(r => ({ playerId: r.player_id, score: Number(r.power_score) }));
}

export async function createRegion(args: {
  regionId?: string; worldId: string; label?: string; seed?: unknown;
  rulesetVersion: string; engineArtifactSha256: string;
  /** PW33 content fingerprint set; omit only for legacy/unpinned regions. */
  fingerprints?: unknown;
}): Promise<RegionRow> {
  const id = args.regionId ?? uuid();
  await mmoQuery(
    `insert into region (region_id, world_id, label, seed, ruleset_version, engine_artifact_sha256, fingerprints)
     values ($1,$2,$3,$4,$5,$6,$7)`,
    [id, args.worldId, args.label ?? '', JSON.stringify(args.seed ?? {}), args.rulesetVersion, args.engineArtifactSha256,
     args.fingerprints === undefined ? null : JSON.stringify(args.fingerprints)]);
  return (await mmoOne<RegionRow>('select * from region where region_id = $1', [id]))!;
}

export async function getRegion(regionId: string): Promise<RegionRow | undefined> {
  return mmoOne<RegionRow>('select * from region where region_id = $1', [regionId]);
}

export async function setRegionLifecycle(regionId: string, lifecycle: RegionRow['lifecycle']): Promise<void> {
  await mmoQuery('update region set lifecycle = $2 where region_id = $1', [regionId, lifecycle]);
}

// ---------------------------------------------------------------------------
// Region lease and fence (COMRADE 14 §3)
// ---------------------------------------------------------------------------

export interface Lease { workerId: string; epoch: string; expiresAt: Date }

/**
 * Take or renew region authority. Locks the region row, refuses to steal an unexpired
 * lease, and increments the epoch on every ownership change. Returns the fence the
 * caller must present on every subsequent write.
 */
export async function acquireRegionLease(args: {
  regionId: string; workerId: string; leaseMs?: number; forceTakeover?: boolean;
}): Promise<Lease> {
  const leaseMs = args.leaseMs ?? 30_000;
  return mmoTransaction(async tx => {
    const { rows } = await tx.query<RegionRow>(
      'select * from region where region_id = $1 for update', [args.regionId]);
    const region = rows[0];
    if (!region) throw new MmoStoreError('NO_REGION', 'unknown region');
    const now = await tx.query<{ now: Date }>('select clock_timestamp() as now');
    const held = region.owner_worker_id !== null
      && region.lease_expires_at !== null
      && region.lease_expires_at > now.rows[0].now
      && region.owner_worker_id !== args.workerId;
    if (held && !args.forceTakeover) {
      throw new MmoStoreError('LEASE_HELD', 'region lease held by another worker');
    }
    const sameOwner = region.owner_worker_id === args.workerId;
    const epoch = sameOwner ? BigInt(region.authority_epoch) : BigInt(region.authority_epoch) + 1n;
    const expires = new Date(now.rows[0].now.getTime() + leaseMs);
    await tx.query(
      `update region set owner_worker_id = $2, lease_expires_at = $3, authority_epoch = $4,
         lifecycle = case when lifecycle = 'failed' then 'recovering' else lifecycle end
       where region_id = $1`,
      [args.regionId, args.workerId, expires, epoch.toString()]);
    return { workerId: args.workerId, epoch: epoch.toString(), expiresAt: expires };
  });
}

/**
 * Renew only the caller's existing authority. An expired lease may be renewed
 * by that owner until another worker acquires it and increments the epoch.
 */
export async function renewRegionLease(args: {
  regionId: string; workerId: string; epoch: string; leaseMs: number;
}): Promise<void> {
  const updated = await mmoQuery<{ authority_epoch: string }>(
    `update region
        set lease_expires_at = clock_timestamp() + $4::double precision * interval '1 millisecond'
      where region_id = $1 and owner_worker_id = $2 and authority_epoch = $3
      returning authority_epoch`,
    [args.regionId, args.workerId, args.epoch, args.leaseMs]);
  if (updated.length !== 1) throw new MmoStoreError('FENCE_LOST', 'region authority lost during renewal');
}

/**
 * The fence every journal/operation write must pass: correct owner, current epoch,
 * unexpired lease, monotone tick. Returns the committed event sequence to use.
 */
export async function fenceRegion(tx: PoolClient, args: {
  regionId: string; workerId: string; epoch: string | bigint; tick: number | bigint;
}): Promise<string> {
  const tick = BigInt(args.tick);
  const { rows } = await tx.query<{ last_committed_seq: string }>(
    `update region
        set last_committed_seq = last_committed_seq + 1,
            last_committed_tick = greatest(last_committed_tick, $4)
      where region_id = $1
        and owner_worker_id = $2
        and authority_epoch = $3
        and lease_expires_at > clock_timestamp()
        and last_committed_tick <= $4
      returning last_committed_seq`,
    [args.regionId, args.workerId, args.epoch.toString(), tick.toString()]);
  if (rows.length !== 1) {
    throw new MmoStoreError('FENCE_LOST', 'region authority lost or stale tick');
  }
  return rows[0].last_committed_seq;
}

/**
 * Verify — without consuming a journal sequence — that the caller still holds region
 * authority. Used by apply-side writes (operation receipts, inventory effects) which
 * must not advance last_committed_seq.
 */
export async function assertRegionFence(tx: PoolClient, args: {
  regionId: string; workerId: string; epoch: string | bigint;
}): Promise<void> {
  // FOR NO KEY UPDATE: serialises fence holders on this region exactly as FOR
  // UPDATE would, but does not block the KEY SHARE locks that foreign keys take.
  // A cross-region transfer row references both regions, so with FOR UPDATE a
  // source releasing one transfer and the destination landing another could
  // each hold its own region and wait on the other's (THU-2943: deadlock).
  const { rows } = await tx.query(
    `select region_id from region
      where region_id = $1 and owner_worker_id = $2 and authority_epoch = $3
        and lease_expires_at > clock_timestamp() for no key update`,
    [args.regionId, args.workerId, args.epoch.toString()]);
  if (rows.length !== 1) {
    throw new MmoStoreError('FENCE_LOST', 'region authority lost');
  }
}

// ---------------------------------------------------------------------------
// Journal + outbox
// ---------------------------------------------------------------------------

export type MmoEventKind = 'command' | 'scheduled' | 'protection' | 'operation' | 'transfer' | 'accrual' | 'world' | 'seam' | 'rules' | 'visitor';

export interface AppendEventArgs {
  regionId: string; workerId: string; epoch: string | bigint; tick: number | bigint;
  kind: MmoEventKind; payload: unknown; eventId?: string; operationId?: string;
  outboxTopic?: string; outboxPayload?: unknown;
}

/**
 * Commit one ordered journal event under the fence, plus its outbox row, atomically.
 * This is the single write path for simulation-affecting inputs.
 */
export async function appendRegionEvent(tx: PoolClient, args: AppendEventArgs): Promise<{ eventSeq: string; eventId: string }> {
  const eventSeq = await fenceRegion(tx, args);
  const eventId = args.eventId ?? uuid();
  await tx.query(
    `insert into region_event (region_id, event_seq, authority_epoch, simulation_tick, event_id, event_kind, operation_id, payload)
     values ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [args.regionId, eventSeq, args.epoch.toString(), args.tick.toString(), eventId, args.kind, args.operationId ?? null, JSON.stringify(args.payload)]);
  if (args.outboxTopic) {
    await tx.query(
      `insert into outbox (event_id, region_id, event_seq, topic, payload) values ($1,$2,$3,$4,$5)`,
      [eventId, args.regionId, eventSeq, args.outboxTopic, JSON.stringify(args.outboxPayload ?? args.payload)]);
  }
  return { eventSeq, eventId };
}

// ---------------------------------------------------------------------------
// Economy operations: durable cause + asset ledger + journal, one transaction
// ---------------------------------------------------------------------------

export interface AssetLedgerEntry {
  entityId: string; kind: string; fromOwner?: string | null; toOwner?: string | null;
  physicalState: string; engineEntityKey?: string; detail?: unknown;
}

export interface CommitOperationArgs {
  operationId: string; regionId: string; workerId: string; epoch: string | bigint;
  tick: number | bigint; operation: MmoOperation;
  ledger: AssetLedgerEntry[]; result?: unknown; eventPayload?: unknown;
}

export interface CommitOperationResult { operationId: string; eventSeq: string; deduplicated: boolean }

/**
 * Commit a world operation journal-first: economy_operation row (deduplicated on
 * operation_id with canonical-payload verification), one asset_ledger row per touched
 * asset, the journal event and its outbox row — all in the caller's transaction.
 */
export async function commitOperation(tx: PoolClient, args: CommitOperationArgs): Promise<CommitOperationResult> {
  const kind = args.operation.kind;
  const canonical = canonicalize(args.operation);
  const existing = await tx.query<{ canonical_action: unknown }>(
    'select canonical_action from economy_operation where operation_id = $1 for update', [args.operationId]);
  if (existing.rows.length) {
    // jsonb normalizes key order on storage, so compare canonically, not as text.
    if (canonicalize(existing.rows[0].canonical_action) !== canonical) {
      throw new MmoStoreError('OPERATION_CONFLICT', 'operation id reused with a different payload');
    }
    return { operationId: args.operationId, eventSeq: '0', deduplicated: true };
  }
  const { eventSeq } = await appendRegionEvent(tx, {
    regionId: args.regionId, workerId: args.workerId, epoch: args.epoch, tick: args.tick,
    kind: 'operation', operationId: args.operationId,
    payload: args.eventPayload ?? { operation: args.operation, result: args.result ?? null },
    outboxTopic: 'mmo.operation',
    outboxPayload: { operationId: args.operationId, kind, result: args.result ?? null },
  });
  await tx.query(
    `insert into economy_operation (operation_id, region_id, authority_epoch, simulation_tick, kind, canonical_action, authoritative_result)
     values ($1,$2,$3,$4,$5,$6,$7)`,
    [args.operationId, args.regionId, args.epoch.toString(), args.tick.toString(), kind, canonical, args.result === undefined ? null : JSON.stringify(args.result)]);
  for (const entry of args.ledger) {
    await tx.query(
      `insert into asset_ledger (operation_id, entity_id, region_id, kind, from_owner, to_owner, physical_state, engine_entity_key, detail)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [args.operationId, entry.entityId, args.regionId, entry.kind, entry.fromOwner ?? null, entry.toOwner ?? null,
       entry.physicalState, entry.engineEntityKey ?? null, JSON.stringify(entry.detail ?? {})]);
  }
  return { operationId: args.operationId, eventSeq, deduplicated: false };
}

/** Record that the runner applied a committed operation (applied receipt). */
export async function markOperationApplied(operationId: string, appliedResult?: unknown): Promise<void> {
  await mmoQuery(
    `update economy_operation set runner_applied_at = clock_timestamp(), applied_result = coalesce($2, applied_result)
      where operation_id = $1 and runner_applied_at is null`,
    [operationId, appliedResult === undefined ? null : JSON.stringify(appliedResult)]);
}

// ---------------------------------------------------------------------------
// Command intents
// ---------------------------------------------------------------------------

export async function recordIntent(args: {
  playerId: string; commandId: string; regionId: string; request: unknown; commandKind: string;
}): Promise<'inserted' | 'duplicate'> {
  const payloadHash = sha256(JSON.stringify(args.request));
  const { rowCount } = await mmoExec(
    `insert into command_intent (player_id, command_id, region_id, payload_sha256, command_kind, request)
     values ($1,$2,$3,$4,$5,$6) on conflict (player_id, command_id) do nothing`,
    [args.playerId, args.commandId, args.regionId, payloadHash, args.commandKind, JSON.stringify(args.request)]);
  if (rowCount) return 'inserted';
  const existing = await mmoOne<{ payload_sha256: string }>(
    'select payload_sha256 from command_intent where player_id = $1 and command_id = $2', [args.playerId, args.commandId]);
  if (existing?.payload_sha256 !== payloadHash) {
    throw new MmoStoreError('COMMAND_CONFLICT', 'command id reused with a different payload');
  }
  return 'duplicate';
}

export async function markIntent(commandId: string, playerId: string, status: string, result?: unknown): Promise<void> {
  await mmoQuery(
    `update command_intent set status = $3, result = coalesce($4, result), updated_at = clock_timestamp()
      where player_id = $2 and command_id = $1`,
    [commandId, playerId, status, result === undefined ? null : JSON.stringify(result)]);
}

// ---------------------------------------------------------------------------
// Shield and power-up inventories (Postgres-authoritative, receipt-idempotent)
// ---------------------------------------------------------------------------

/**
 * Grant shield seconds to a balance kind ('nightly' | 'earned'). Idempotent on
 * effectKey: a retried transaction awards nothing twice.
 */
export async function grantShieldSeconds(tx: PoolClient, args: {
  playerId: string; kind: 'nightly' | 'earned'; seconds: number | bigint; effectKey: string; operationId?: string;
}): Promise<'granted' | 'duplicate'> {
  const seconds = BigInt(args.seconds);
  if (seconds <= 0n) throw new MmoStoreError('BAD_AMOUNT', 'shield grant must be positive');
  const receipt = await tx.query(
    `insert into effect_receipt (effect_key, operation_id, kind) values ($1,$2,'shield') on conflict do nothing returning effect_key`,
    [args.effectKey, args.operationId ?? null]);
  if (!receipt.rowCount) return 'duplicate';
  await tx.query(
    `insert into shield_balance (player_id, kind, seconds_remaining) values ($1,$2,$3)
     on conflict (player_id, kind) do update
       set seconds_remaining = shield_balance.seconds_remaining + $3, updated_at = clock_timestamp()`,
    [args.playerId, args.kind, seconds.toString()]);
  return 'granted';
}

/** Spend shield seconds with a generation fence: stale holders change nothing. */
export async function consumeShieldSeconds(tx: PoolClient, args: {
  playerId: string; kind: 'nightly' | 'earned'; seconds: number | bigint | string; expectedGeneration: number | bigint | string;
}): Promise<boolean> {
  const seconds = BigInt(args.seconds);
  const { rowCount } = await tx.query(
    `update shield_balance
        set seconds_remaining = seconds_remaining - $3, generation = generation + 1, updated_at = clock_timestamp()
      where player_id = $1 and kind = $2 and generation = $4 and seconds_remaining >= $3`,
    [args.playerId, args.kind, seconds.toString(), args.expectedGeneration.toString()]);
  return rowCount === 1;
}

export async function getShieldBalance(playerId: string, kind: 'nightly' | 'earned') {
  return mmoOne<{ seconds_remaining: string; generation: string }>(
    'select seconds_remaining, generation from shield_balance where player_id = $1 and kind = $2', [playerId, kind]);
}

export async function adjustPowerup(tx: PoolClient, args: {
  playerId: string; kind: string; delta: number | bigint; effectKey?: string; operationId?: string;
}): Promise<void> {
  if (args.effectKey) {
    const receipt = await tx.query(
      `insert into effect_receipt (effect_key, operation_id, kind) values ($1,$2,'powerup') on conflict do nothing returning effect_key`,
      [args.effectKey, args.operationId ?? null]);
    if (!receipt.rowCount) return;
  }
  const delta = BigInt(args.delta);
  // The proposed INSERT row is check-constrained before ON CONFLICT resolves,
  // so a negative delta would violate count >= 0 even when the update path is
  // legal. Clamp only the inserted literal; the conflict update still applies
  // the true signed delta and keeps its own non-negative guard.
  await tx.query(
    `insert into powerup_balance (player_id, kind, count) values ($1,$2,greatest($3::bigint,0))
     on conflict (player_id, kind) do update
       set count = powerup_balance.count + $3::bigint, updated_at = clock_timestamp()
     where powerup_balance.count + $3::bigint >= 0`,
    [args.playerId, args.kind, delta.toString()]);
}

// ---------------------------------------------------------------------------
// Protection records (mirror of the comrade.mmo.v1 state machine)
// ---------------------------------------------------------------------------

export async function saveProtectionRecord(tx: PoolClient, record: ProtectionRow): Promise<void> {
  await tx.query(
    `insert into protection_record (compound_id, player_id, kind, status, generation, armed_seconds,
        online_ms, online_since_ms, lapse_at_ms, started_at_ms, ends_at_ms, milestone_power, milestone_barracks)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     on conflict (compound_id, kind) do update set
       status = excluded.status, generation = excluded.generation, armed_seconds = excluded.armed_seconds,
       online_ms = excluded.online_ms, online_since_ms = excluded.online_since_ms, lapse_at_ms = excluded.lapse_at_ms,
       started_at_ms = excluded.started_at_ms, ends_at_ms = excluded.ends_at_ms,
       milestone_power = excluded.milestone_power, milestone_barracks = excluded.milestone_barracks,
       updated_at = clock_timestamp()`,
    [record.compound_id, record.player_id, record.kind, record.status, record.generation, record.armed_seconds,
     record.online_ms, record.online_since_ms, record.lapse_at_ms, record.started_at_ms, record.ends_at_ms,
     record.milestone_power, record.milestone_barracks]);
}

export async function getProtectionRecord(compoundId: string): Promise<ProtectionRow | undefined> {
  return mmoOne<ProtectionRow>('select * from protection_record where compound_id = $1', [compoundId]);
}

// ---------------------------------------------------------------------------
// Trade offers
// ---------------------------------------------------------------------------

export async function createTradeOffer(args: {
  offerId?: string; regionId: string; offer: BarterOffer;
}): Promise<BarterOffer> {
  const offer = parseBarterOffer(args.offer); // contract validation before persistence
  const id = args.offerId ?? offer.offerId;
  await mmoQuery(
    `insert into trade_offer (offer_id, region_id, from_player_id, to_player_id, payload, expires_at)
     values ($1,$2,$3,$4,$5,to_timestamp($6 / 1000.0))`,
    [id, args.regionId, offer.fromId, offer.toId, JSON.stringify(offer), offer.expiresAtMs]);
  return offer;
}

export async function resolveTradeOffer(offerId: string, status: 'accepted' | 'declined' | 'cancelled' | 'expired' | 'settled', operationId?: string): Promise<boolean> {
  const { rowCount } = await mmoExec(
    `update trade_offer set status = $2, resolved_at = clock_timestamp(), operation_id = coalesce($3, operation_id)
      where offer_id = $1 and status = 'open'`,
    [offerId, status, operationId ?? null]);
  return rowCount === 1;
}

export interface TradeOfferRow {
  offer_id: string; region_id: string; from_player_id: string; to_player_id: string;
  payload: BarterOffer; status: 'open' | 'accepted' | 'declined' | 'cancelled' | 'expired' | 'settled';
  expires_at: string; created_at: string; resolved_at: string | null; operation_id: string | null;
}

const OFFER_COLS = `offer_id, region_id::text, from_player_id, to_player_id, payload,
  status, expires_at::text, created_at::text, resolved_at::text, operation_id::text`;

/** Fetch one offer inside the caller's transaction (or the pool). */
export async function tradeOfferById(offerId: string, q: Queryable = mmoDb()): Promise<TradeOfferRow | undefined> {
  const { rows } = await q.query<TradeOfferRow>(
    `select ${OFFER_COLS} from trade_offer where offer_id = $1`, [offerId]);
  return rows[0];
}

/** Open, unexpired offers where the player is either party — the reservation
 *  and inbox read model. */
export async function openTradeOffersForPlayer(playerId: string, q: Queryable = mmoDb()): Promise<TradeOfferRow[]> {
  const { rows } = await q.query<TradeOfferRow>(
    `select ${OFFER_COLS} from trade_offer
      where status = 'open' and expires_at > clock_timestamp()
        and (from_player_id = $1 or to_player_id = $1)
      order by created_at`, [playerId]);
  return rows;
}

/**
 * Transition an open offer inside the journal transaction. The `status = 'open'`
 * guard makes the claim atomic: a second accept/decline/cancel loses and must
 * not write settlement rows.
 */
export async function resolveTradeOfferTx(
  tx: PoolClient, offerId: string,
  status: 'accepted' | 'declined' | 'cancelled' | 'expired' | 'settled',
  operationId?: string,
): Promise<boolean> {
  const { rowCount } = await tx.query(
    `update trade_offer set status = $2, resolved_at = clock_timestamp(), operation_id = coalesce($3, operation_id)
      where offer_id = $1 and status = 'open'`,
    [offerId, status, operationId ?? null]);
  return rowCount === 1;
}

/** Insert an offer inside the journal transaction; false when the id is taken. */
export async function createTradeOfferTx(tx: PoolClient, args: {
  offerId: string; regionId: string; offer: BarterOffer; expiresAtMs: number;
}): Promise<boolean> {
  const offer = parseBarterOffer(args.offer);
  const { rowCount } = await tx.query(
    `insert into trade_offer (offer_id, region_id, from_player_id, to_player_id, payload, expires_at)
     values ($1,$2,$3,$4,$5,to_timestamp($6 / 1000.0))
     on conflict (offer_id) do nothing`,
    [args.offerId, args.regionId, offer.fromId, offer.toId, JSON.stringify(offer), args.expiresAtMs]);
  return rowCount === 1;
}

/** Count of a power-up kind held by a player (0 when no row). */
export async function powerupBalance(tx: PoolClient, playerId: string, kind: string): Promise<bigint> {
  const { rows } = await tx.query<{ count: string }>(
    'select count::text from powerup_balance where player_id = $1 and kind = $2 for update',
    [playerId, kind]);
  return BigInt(rows[0]?.count ?? '0');
}

/** Earned shield seconds available in the balance row (tx-locked read). */
export async function earnedShieldSeconds(tx: PoolClient, playerId: string): Promise<bigint> {
  const { rows } = await tx.query<{ seconds_remaining: string }>(
    `select seconds_remaining::text from shield_balance
      where player_id = $1 and kind = 'earned' for update`, [playerId]);
  return BigInt(rows[0]?.seconds_remaining ?? '0');
}

/**
 * Move earned shield seconds between players atomically inside the journal
 * transaction. Nightly (free) hours are never touched — PW26 forbids offering
 * them, so only the 'earned' balance row participates. Returns false when the
 * sender's balance is short (the caller must roll back or fail the command).
 */
export async function transferEarnedShieldSeconds(tx: PoolClient, args: {
  fromId: string; toId: string; seconds: number | bigint;
}): Promise<boolean> {
  const seconds = BigInt(args.seconds);
  if (seconds <= 0n) return true;
  const debit = await tx.query(
    `update shield_balance set seconds_remaining = seconds_remaining - $2,
       generation = generation + 1, updated_at = clock_timestamp()
      where player_id = $1 and kind = 'earned' and seconds_remaining >= $2`,
    [args.fromId, seconds.toString()]);
  if (debit.rowCount !== 1) return false;
  await tx.query(
    `insert into shield_balance (player_id, kind, seconds_remaining)
     values ($1,'earned',$2)
     on conflict (player_id, kind) do update
       set seconds_remaining = shield_balance.seconds_remaining + $2,
           generation = shield_balance.generation + 1, updated_at = clock_timestamp()`,
    [args.toId, seconds.toString()]);
  return true;
}

// ---------------------------------------------------------------------------
// Ladder
// ---------------------------------------------------------------------------

/** Apply a signed rating delta. Idempotent via effectKey when supplied. */
export async function adjustLadder(tx: PoolClient, args: {
  playerId: string; ratingDelta: number | bigint; effectKey?: string; operationId?: string;
}): Promise<void> {
  if (args.effectKey) {
    const receipt = await tx.query(
      `insert into effect_receipt (effect_key, operation_id, kind) values ($1,$2,'ladder') on conflict do nothing returning effect_key`,
      [args.effectKey, args.operationId ?? null]);
    if (!receipt.rowCount) return;
  }
  const delta = BigInt(args.ratingDelta);
  await tx.query(
    `insert into ladder_entry (player_id, rating, peak_rating, wins, losses)
     values ($1, greatest(0, 1000 + $2), greatest(0, 1000 + $2),
             case when $2 > 0 then 1 else 0 end, case when $2 < 0 then 1 else 0 end)
     on conflict (player_id) do update
       set rating = greatest(0, ladder_entry.rating + $2),
           wins = ladder_entry.wins + case when $2 > 0 then 1 else 0 end,
           losses = ladder_entry.losses + case when $2 < 0 then 1 else 0 end,
           peak_rating = greatest(ladder_entry.peak_rating, greatest(0, ladder_entry.rating + $2)),
           updated_at = clock_timestamp()`,
    [args.playerId, delta.toString()]);
}

export async function getLadderEntry(playerId: string) {
  return mmoOne<{ rating: string; wins: string; losses: string; peak_rating: string }>(
    'select rating, wins, losses, peak_rating from ladder_entry where player_id = $1', [playerId]);
}

// ---------------------------------------------------------------------------
// Cross-region transfers
// ---------------------------------------------------------------------------

const TRANSFER_TRANSITIONS: Record<string, string[]> = {
  PREPARED: ['SOURCE_RELEASED', 'CANCELLED'],
  SOURCE_RELEASED: ['DESTINATION_ACCEPTED', 'RECOVERY_REQUIRED'],
  DESTINATION_ACCEPTED: ['COMPLETED'],
  RECOVERY_REQUIRED: ['DESTINATION_ACCEPTED', 'CANCELLED'],
  COMPLETED: [], CANCELLED: [],
};

export async function createTransfer(args: {
  transferId?: string; entityId: string; sourceRegionId: string; destRegionId: string;
  payload?: unknown; sourceEpoch?: string | bigint;
}, q: Queryable = mmoDb()): Promise<TransferRow> {
  const id = args.transferId ?? uuid();
  try {
    await q.query(
      `insert into region_transfer (transfer_id, entity_id, source_region_id, dest_region_id, payload, source_epoch)
       values ($1,$2,$3,$4,$5,$6)`,
      [id, args.entityId, args.sourceRegionId, args.destRegionId, JSON.stringify(args.payload ?? {}), args.sourceEpoch?.toString() ?? null]);
  } catch (error) {
    if ((error as { code?: string }).code === '23505') {
      throw new MmoStoreError('TRANSFER_ACTIVE', 'asset already has a live transfer');
    }
    throw error;
  }
  return (await q.query<TransferRow>('select * from region_transfer where transfer_id = $1', [id])).rows[0]!;
}

export async function transitionTransfer(transferId: string, to: TransferRow['state'], q: Queryable = mmoDb()): Promise<TransferRow> {
  const current = (await q.query<TransferRow>('select * from region_transfer where transfer_id = $1 for update', [transferId])).rows[0];
  if (!current) throw new MmoStoreError('NO_TRANSFER', 'unknown transfer');
  const allowed = TRANSFER_TRANSITIONS[current.state] ?? [];
  if (!allowed.includes(to)) {
    throw new MmoStoreError('BAD_TRANSITION', `cannot move transfer ${current.state} -> ${to}`);
  }
  await q.query(
    `update region_transfer set state = $2, updated_at = clock_timestamp(),
       completed_at = case when $2 in ('COMPLETED','CANCELLED') then clock_timestamp() else completed_at end
     where transfer_id = $1`,
    [transferId, to]);
  return (await q.query<TransferRow>('select * from region_transfer where transfer_id = $1', [transferId])).rows[0]!;
}

/** The live transfer for a durable asset id, if any (PREPARED..RECOVERY_REQUIRED). */
export async function liveTransferForEntity(entityId: string, q: Queryable = mmoDb()): Promise<TransferRow | undefined> {
  return (await q.query<TransferRow>(
    `select * from region_transfer where entity_id = $1
       and state in ('PREPARED','SOURCE_RELEASED','DESTINATION_ACCEPTED','RECOVERY_REQUIRED')`,
    [entityId])).rows[0];
}

/** Transfers awaiting pickup by a destination region. SOURCE_RELEASED is the
 *  normal inbound queue; RECOVERY_REQUIRED rows are retried every pass so a
 *  parked manifest re-evaluates on roster, pack, route or capacity changes —
 *  nothing parks permanently without an explicit CANCELLED resolution. */
export async function inboundTransfers(destRegionId: string, q: Queryable = mmoDb()): Promise<TransferRow[]> {
  return (await q.query<TransferRow>(
    `select * from region_transfer where dest_region_id = $1
       and state in ('SOURCE_RELEASED','RECOVERY_REQUIRED')
     order by created_at`, [destRegionId])).rows;
}

/** PREPARED transfers owned by a source region — used to recover the crash
 *  window between sim departure and the SOURCE_RELEASED commit. */
export async function preparedTransfers(sourceRegionId: string, q: Queryable = mmoDb()): Promise<TransferRow[]> {
  return (await q.query<TransferRow>(
    `select * from region_transfer where source_region_id = $1 and state = 'PREPARED'
     order by created_at`, [sourceRegionId])).rows;
}

/** The player's world id — settlement first, then bare world membership. */
export async function worldIdForPlayer(playerId: string, q: Queryable = mmoDb()): Promise<string | undefined> {
  const { rows } = await q.query<{ world_id: string }>(
    `select world_id from (
       select world_id from settlement where player_id = $1
       union all
       select world_id from world_member where player_id = $1 limit 1
     ) w limit 1`, [playerId]);
  return rows[0]?.world_id;
}

/** Every region in the player's world with roster size and the caller's
 *  settlement flag — the transfer destination picker (PW19). */
export async function regionsForPlayerWorld(playerId: string, q: Queryable = mmoDb()): Promise<{
  region_id: string; label: string; lifecycle: string; settled: boolean; players: number;
}[]> {
  return (await q.query<{
    region_id: string; label: string; lifecycle: string; settled: boolean; players: number;
  }>(
    `select r.region_id, r.label, r.lifecycle,
       exists(select 1 from settlement s where s.region_id = r.region_id and s.player_id = $1) as settled,
       (select count(*)::int from settlement s2 where s2.region_id = r.region_id) as players
     from region r
     where r.world_id = $2
     order by r.created_at`,
    [playerId, (await worldIdForPlayer(playerId, q)) ?? ''])).rows;
}

/**
 * THU-2943 world map: the tiles within `radius` of a region's tile, each with
 * whether the player has a presence there (their settlement, or forces that
 * crossed into or out of it). Region ids are returned only for tiles with a
 * presence, the only ones the player's camera can enter; elsewhere the map
 * shows land, not regions.
 */
export async function worldMapForPlayer(playerId: string, regionId: string, radius = 4, q: Queryable = mmoDb()): Promise<{
  here: { x: number; y: number; kind: string } | null;
  tiles: { x: number; y: number; kind: string; regionId: string | null; home: boolean; present: boolean }[];
}> {
  const worldId = await worldIdForPlayer(playerId, q);
  if (!worldId) return { here: null, tiles: [] };
  const here = (await q.query<{ tile_x: number; tile_y: number; kind: string }>(
    'select tile_x, tile_y, kind from world_tile where region_id = $1 and world_id = $2', [regionId, worldId])).rows[0];
  if (!here) return { here: null, tiles: [] };
  const rows = (await q.query<{ region_id: string; tile_x: number; tile_y: number; kind: string; home: boolean; present: boolean }>(
    `select t.region_id, t.tile_x, t.tile_y, t.kind,
       exists(select 1 from settlement s where s.region_id = t.region_id and s.player_id = $2::uuid) as home,
       exists(select 1 from settlement s where s.region_id = t.region_id and s.player_id = $2::uuid)
         or exists(select 1 from region_transfer x where x.payload->>'ownerPid' = $2::text and x.state = 'COMPLETED'
                     and (x.dest_region_id = t.region_id or x.source_region_id = t.region_id)) as present
     from world_tile t
     where t.world_id = $1 and abs(t.tile_x - $3) <= $5 and abs(t.tile_y - $4) <= $5
     order by t.tile_y, t.tile_x`, [worldId, playerId, here.tile_x, here.tile_y, radius])).rows;
  return {
    here: { x: here.tile_x, y: here.tile_y, kind: here.kind },
    tiles: rows.map(r => ({
      x: r.tile_x, y: r.tile_y, kind: r.kind, home: r.home, present: r.present || r.region_id === regionId,
      regionId: r.present || r.region_id === regionId ? r.region_id : null,
    })),
  };
}

/** Live transfers owned by a player (any leg of the crossing) — powers the
 *  in-transit list and cancel affordance (PW19). */
export async function liveTransfersForPlayer(playerId: string, q: Queryable = mmoDb()): Promise<TransferRow[]> {
  return (await q.query<TransferRow>(
    `select * from region_transfer
      where state in ('PREPARED','SOURCE_RELEASED','DESTINATION_ACCEPTED','RECOVERY_REQUIRED')
        and payload->>'ownerPid' = $1 order by created_at`, [playerId])).rows;
}

/** The world roster with display names and each member's settlement region —
 *  needed to address barter offers and alliance invites by name (PW19). */
export async function worldPlayersForPlayer(playerId: string, q: Queryable = mmoDb()): Promise<{
  player_id: string; display_name: string; region_id: string | null;
}[]> {
  const worldId = await worldIdForPlayer(playerId, q);
  if (!worldId) return [];
  return (await q.query<{
    player_id: string; display_name: string; region_id: string | null;
  }>(
    `select p.player_id, p.display_name,
       (select s.region_id from settlement s where s.player_id = p.player_id) as region_id
     from world_member m join player p on p.player_id = m.player_id
     where m.world_id = $1 order by lower(p.display_name)`, [worldId])).rows;
}

// ---------------------------------------------------------------------------
// Recovery episodes and settlements (at-most-once)
// ---------------------------------------------------------------------------

export async function openRecoveryEpisode(args: {
  episodeId?: string; playerId: string; worldId: string; regionId: string; compoundId?: string;
}, q: Queryable = mmoDb()): Promise<{ episodeId: string; created: boolean }> {
  const id = args.episodeId ?? uuid();
  const { rowCount } = await q.query(
    `insert into recovery_episode (episode_id, player_id, world_id, region_id, compound_id)
     values ($1,$2,$3,$4,$5) on conflict do nothing`,
    [id, args.playerId, args.worldId, args.regionId, args.compoundId ?? null]);
  if (rowCount) return { episodeId: id, created: true };
  const { rows: existing } = await q.query<{ episode_id: string }>(
    `select episode_id from recovery_episode where player_id = $1 and status = 'active'`, [args.playerId]);
  if (existing[0]) return { episodeId: existing[0].episode_id, created: false };
  throw new MmoStoreError('EPISODE_CONFLICT', 'recovery episode id conflict');
}

export async function closeRecoveryEpisode(episodeId: string, status: 'completed' | 'abandoned', q: Queryable = mmoDb()): Promise<void> {
  await q.query(
    `update recovery_episode set status = $2, ended_at = clock_timestamp() where episode_id = $1 and status = 'active'`,
    [episodeId, status]);
}

export interface SettlementRow {
  settlement_id: string; player_id: string; world_id: string; region_id: string;
  faction: string; cell_x: number; cell_y: number; protection: unknown | null;
  /** PW28: the mashup loadout chosen at settle (universal-world regions only). */
  loadout?: unknown | null;
}

/** The player's one-ever newcomer settlement, or null before first spawn (PW11). */
export async function getSettlement(playerId: string, q: Queryable = mmoDb()): Promise<SettlementRow | null> {
  const { rows } = await q.query<SettlementRow>('select * from settlement where player_id = $1', [playerId]);
  return rows[0] ?? null;
}

export async function createSettlement(args: {
  settlementId?: string; playerId: string; worldId: string; regionId: string;
  faction: string; cellX: number; cellY: number; protection?: unknown;
  /** PW28: mashup loadout for universal-world settlements. */
  loadout?: unknown;
}, q: Queryable = mmoDb()): Promise<{ settlement: SettlementRow; created: boolean }> {
  const id = args.settlementId ?? uuid();
  const { rowCount } = await q.query(
    `insert into settlement (settlement_id, player_id, world_id, region_id, faction, cell_x, cell_y, protection, loadout)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict (player_id) do nothing`,
    [id, args.playerId, args.worldId, args.regionId, args.faction, args.cellX, args.cellY,
     args.protection === undefined ? null : JSON.stringify(args.protection),
     args.loadout === undefined ? null : JSON.stringify(args.loadout)]);
  const existing = await getSettlement(args.playerId, q);
  if (!existing) throw new MmoStoreError('SETTLEMENT_CONFLICT', 'settlement insert conflicted');
  return { settlement: existing, created: rowCount === 1 };
}

/** Persist a NEWCOMER protection transition inside the journal transaction (PW11). */
export async function updateSettlementProtection(
  tx: PoolClient, settlementId: string, protection: unknown,
): Promise<void> {
  await tx.query(
    'update settlement set protection = $2 where settlement_id = $1',
    [settlementId, JSON.stringify(protection)]);
}

// ---------------------------------------------------------------------------
// Snapshots and scheduled jobs
// ---------------------------------------------------------------------------

export async function recordSnapshot(args: {
  snapshotId?: string; regionId: string; epoch: string | bigint; lastAppliedSeq: number | bigint;
  lastCommittedSeq: number | bigint; tick: number | bigint; engineArtifactSha256: string;
  rulesetVersion: string; format: string; payload: Buffer; payloadSha256?: string;
}): Promise<string> {
  const id = args.snapshotId ?? uuid();
  const digest = args.payloadSha256 ?? sha256(args.payload.toString('hex'));
  await mmoQuery(
    `insert into region_snapshot (snapshot_id, region_id, authority_epoch, last_applied_seq, last_committed_seq,
        tick, engine_artifact_sha256, ruleset_version, format, payload, payload_sha256)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [id, args.regionId, args.epoch.toString(), args.lastAppliedSeq.toString(), args.lastCommittedSeq.toString(),
     args.tick.toString(), args.engineArtifactSha256, args.rulesetVersion, args.format, args.payload, digest]);
  return id;
}

interface RegionSnapshotRow {
  snapshot_id: string; authority_epoch: string; last_applied_seq: string; last_committed_seq: string;
  tick: string; engine_artifact_sha256: string; ruleset_version: string; format: string;
  payload: Buffer; payload_sha256: string;
}

export async function latestSnapshot(regionId: string) {
  return mmoOne<RegionSnapshotRow>(
    'select * from region_snapshot where region_id = $1 order by last_applied_seq desc, created_at desc, snapshot_id desc limit 1',
    [regionId]);
}

/**
 * PW30: enumerate retained checkpoint IDs cheaply and fetch payloads on demand.
 * Recovery normally validates one payload. If it is corrupt, the next older
 * checkpoint remains available without transferring the entire history first.
 */
export async function* recoverySnapshots(regionId: string): AsyncGenerator<RegionSnapshotRow> {
  const checkpoints = await mmoQuery<{ snapshot_id: string }>(
    'select snapshot_id from region_snapshot where region_id = $1 order by last_applied_seq desc, created_at desc, snapshot_id desc',
    [regionId]);
  for (const { snapshot_id } of checkpoints) {
    const row = await mmoOne<RegionSnapshotRow>(
      'select * from region_snapshot where region_id = $1 and snapshot_id = $2',
      [regionId, snapshot_id]);
    if (row) yield row;
  }
}

/**
 * PW30: journal events after a snapshot sequence in authoritative order,
 * including rows already marked applied — their durable receipts committed but
 * a pre-checkpoint snapshot never saw their sim effects, so recovery must
 * replay them. `resolved` carries the PW29 stored plan when one was committed.
 */
export async function listRegionEventsAfter(regionId: string, afterSeq: number | bigint, kinds: string[], limit = 500) {
  return mmoQuery<{
    event_seq: string; event_kind: string; payload: unknown; simulation_tick: string;
    applied_at: Date | null; application_result: unknown; resolved: unknown;
  }>(
    `select event_seq, event_kind, payload, simulation_tick, applied_at, application_result, resolved
       from region_event
      where region_id = $1 and event_seq > $2 and event_kind = any($3)
      order by event_seq limit $4`,
    [regionId, afterSeq.toString(), kinds, limit]);
}

/**
 * PW30: recorded sim fan-out for journal events after `afterSeq`, in journal
 * then insertion order. Pre-PW29 events have no stored plan; their mmo.sim
 * outbox rows are the durable record of the exact Fusion inputs applied.
 */
export async function listSimFanout(regionId: string, afterSeq: number | bigint) {
  return mmoQuery<{ event_seq: string; payload: unknown }>(
    `select event_seq, payload from outbox
      where region_id = $1 and event_seq > $2 and topic = 'mmo.sim'
      order by event_seq, outbox_id`,
    [regionId, afterSeq.toString()]);
}

export async function scheduleJob(args: {
  jobId?: string; regionId: string; kind: string; dueAtMs: number | bigint;
  generation?: number | bigint; payload?: unknown; dedupeKey?: string;
}, q: Queryable = mmoDb()): Promise<string> {
  const id = args.jobId ?? uuid();
  if (args.dedupeKey) {
    // Duplicate suppression: the same logical deadline scheduled twice resolves to
    // the one durable job, so a retried transaction cannot double-fire it. Only
    // live jobs dedupe — a finished job with the same key must not swallow a
    // legitimately rescheduled one (PW10 protection_eval chains).
    const { rows: existing } = await q.query<{ job_id: string }>(
      `select job_id from scheduled_job where region_id = $1 and dedupe_key = $2
        and state in ('pending','claimed')`,
      [args.regionId, args.dedupeKey]);
    if (existing.length) return existing[0].job_id;
  }
  await q.query(
    `insert into scheduled_job (job_id, region_id, kind, due_at_ms, generation, payload, dedupe_key)
     values ($1,$2,$3,$4,$5,$6,$7) on conflict (region_id, dedupe_key) where dedupe_key is not null do nothing`,
    [id, args.regionId, args.kind, args.dueAtMs.toString(), (args.generation ?? 0).toString(),
     JSON.stringify(args.payload ?? {}), args.dedupeKey ?? null]);
  if (args.dedupeKey) {
    const { rows } = await q.query<{ job_id: string }>(
      `select job_id from scheduled_job where region_id = $1 and dedupe_key = $2
        and state in ('pending','claimed')`,
      [args.regionId, args.dedupeKey]);
    if (rows.length) return rows[0].job_id;
  }
  return id;
}

/**
 * Claim due jobs for a worker; claiming never applies the effect by itself.
 * When `authorityEpoch` is given the claim is fenced: only jobs in regions the
 * worker currently owns at that epoch (unexpired lease) can be claimed, so a stale
 * worker cannot even hold another owner's work.
 */
export async function claimDueJobs(args: {
  regionId?: string; workerId: string; nowMs: number | bigint; leaseMs?: number;
  limit?: number; authorityEpoch?: string | bigint;
}): Promise<{ job_id: string; kind: string; generation: string; payload: unknown; due_at_ms: string; attempts: number }[]> {
  const leaseMs = args.leaseMs ?? 30_000;
  const until = BigInt(args.nowMs) + BigInt(leaseMs);
  return mmoQuery(
    `update scheduled_job j
        set state = 'claimed', claimed_by = $2, claimed_until_ms = $3,
            attempts = attempts + 1
      where j.job_id in (
        select s.job_id from scheduled_job s
         where s.state = 'pending' and s.due_at_ms <= $1
           and ($4::uuid is null or s.region_id = $4)
           and ($6::bigint is null or exists (
             select 1 from region r
              where r.region_id = s.region_id and r.owner_worker_id = $2
                and r.authority_epoch = $6 and r.lease_expires_at > clock_timestamp()))
         order by s.due_at_ms limit $5
         for update skip locked)
      returning j.job_id, j.kind, j.generation, j.payload, j.due_at_ms, j.attempts`,
    [args.nowMs.toString(), args.workerId, until.toString(), args.regionId ?? null,
     args.limit ?? 32, args.authorityEpoch?.toString() ?? null]);
}

export async function finishJob(jobId: string, state: 'done' | 'cancelled'): Promise<void> {
  await mmoQuery(`update scheduled_job set state = $2 where job_id = $1 and state = 'claimed'`, [jobId, state]);
}

/** finishJob inside a caller's transaction (journal + effects + completion atomic). */
export async function finishJobTx(tx: PoolClient, jobId: string, state: 'done' | 'cancelled'): Promise<void> {
  // Freeing dedupe_key lets a later scheduleJob reuse the logical deadline; the
  // pre-check in scheduleJob only matches live (pending/claimed) jobs anyway.
  await tx.query(`update scheduled_job set state = $2, dedupe_key = null where job_id = $1 and state = 'claimed'`, [jobId, state]);
}

/**
 * Return a claimed job to pending (e.g. its sim boundary has not been reached yet).
 * The claim attempt is refunded — the job was never actually applied.
 */
export async function releaseJobClaim(jobId: string): Promise<void> {
  await mmoQuery(
    `update scheduled_job set state = 'pending', claimed_by = null, claimed_until_ms = null,
        attempts = greatest(attempts - 1, 0)
      where job_id = $1 and state = 'claimed'`, [jobId]);
}

/**
 * Requeue jobs whose claim lease expired (worker crash mid-apply). Safe to run on every
 * scheduler pass; claiming alone never applies an effect.
 */
export async function reclaimExpiredJobs(args: { nowMs: number | bigint; limit?: number }): Promise<number> {
  const rows = await mmoQuery<{ job_id: string }>(
    `update scheduled_job set state = 'pending', claimed_by = null, claimed_until_ms = null
      where job_id in (
        select job_id from scheduled_job
         where state = 'claimed' and claimed_until_ms <= $1
         order by claimed_until_ms limit $2
         for update skip locked)
      returning job_id`,
    [args.nowMs.toString(), args.limit ?? 256]);
  return rows.length;
}

/** Journal events still awaiting application, in authoritative order. */
export async function listUnappliedRegionEvents(regionId: string, kinds: string[], limit = 256) {
  return mmoQuery<{
    event_seq: string; event_kind: string; payload: unknown; simulation_tick: string;
    authority_epoch: string; event_id: string;
  }>(
    `select event_seq, event_kind, payload, simulation_tick, authority_epoch, event_id
       from region_event
      where region_id = $1 and applied_at is null and event_kind = any($2)
      order by event_seq limit $3`,
    [regionId, kinds, limit]);
}

/** Record the wall-clock instant the region's sim epoch zero corresponds to. */
export async function setRegionSimStart(regionId: string, startedAtMs: number | bigint): Promise<void> {
  // The wall-clock↔tick anchor can be fractional (tickMs = 1000/15); bigint
  // columns reject decimals, and sub-millisecond precision is meaningless here.
  await mmoQuery('update region set started_at_ms = $2 where region_id = $1',
    [regionId, BigInt(Math.round(Number(startedAtMs))).toString()]);
}

/** Hand the region back to the pool: lease cleared, lifecycle quiescent. */
export async function releaseRegionLease(regionId: string, workerId: string): Promise<void> {
  await mmoQuery(
    `update region set owner_worker_id = null, lease_expires_at = null, lifecycle = 'quiescent'
      where region_id = $1 and owner_worker_id = $2`, [regionId, workerId]);
}

export async function listRegionEvents(regionId: string, afterSeq = 0, limit = 100) {
  return mmoQuery<{ event_seq: string; event_kind: string; payload: unknown; operation_id: string | null; applied_at: Date | null }>(
    `select event_seq, event_kind, payload, operation_id, applied_at from region_event
      where region_id = $1 and event_seq > $2 order by event_seq limit $3`,
    [regionId, afterSeq, limit]);
}

/** Fetch one journal event for update inside a transaction. */
export async function getRegionEventForUpdate(tx: PoolClient, regionId: string, eventSeq: string | bigint) {
  const { rows } = await tx.query<{
    event_seq: string; event_kind: string; payload: unknown; operation_id: string | null;
    applied_at: Date | null; application_result: unknown; authority_epoch: string; simulation_tick: string;
    resolved: unknown;
  }>(
    `select event_seq, event_kind, payload, operation_id, applied_at, application_result, authority_epoch, simulation_tick, resolved
       from region_event where region_id = $1 and event_seq = $2 for update`,
    [regionId, eventSeq.toString()]);
  return rows[0];
}

/**
 * PW29: persist a journaled input's resolved application plan (authoritative
 * result + ordered sim effects) inside the commit transaction. Written once —
 * a concurrent resolver that loses the row lock sees the stored plan and reuses
 * it, so durable side-effects never run twice for one journal position.
 */
export async function storeRegionEventResolved(tx: PoolClient, args: {
  regionId: string; eventSeq: string | bigint; resolved: unknown;
}): Promise<void> {
  await tx.query(
    `update region_event set resolved = $3
      where region_id = $1 and event_seq = $2 and resolved is null`,
    [args.regionId, args.eventSeq.toString(), JSON.stringify(args.resolved)]);
}

/** Mark a journal event applied exactly once; returns false if already applied. */
export async function markRegionEventApplied(tx: PoolClient, args: {
  regionId: string; eventSeq: string | bigint; result?: unknown; operationId?: string;
}): Promise<boolean> {
  const { rowCount } = await tx.query(
    `update region_event set applied_at = clock_timestamp(), application_result = $3,
       operation_id = coalesce(operation_id, $4)
      where region_id = $1 and event_seq = $2 and applied_at is null`,
    [args.regionId, args.eventSeq.toString(), args.result === undefined ? null : JSON.stringify(args.result), args.operationId ?? null]);
  return rowCount === 1;
}

// ---------------------------------------------------------------------------
// PW09: alliances, presence, caretaker preference
// ---------------------------------------------------------------------------

export interface AllianceRow {
  alliance_id: string; ally_key: string; world_id: string; name: string;
  owner_player_id: string; max_members: number; created_at: Date; disbanded_at: Date | null;
}
export interface AllianceMemberRow {
  alliance_id: string; player_id: string; role: 'leader' | 'officer' | 'member';
  permissions: Record<string, boolean>; joined_at: Date;
}

const NO_ALLIANCE_PERMISSIONS = { station: false, reinforce: false, trade: false, unitTransfer: false };

export async function allianceForPlayer(worldId: string, playerId: string) {
  const row = await mmoOne<AllianceRow & { role: AllianceMemberRow['role']; permissions: Record<string, boolean>; joined_at: Date }>(
    `select a.alliance_id, a.ally_key::text, a.world_id, a.name, a.owner_player_id, a.max_members,
            a.created_at, a.disbanded_at, m.role, m.permissions, m.joined_at
       from alliance_member m join alliance a on a.alliance_id = m.alliance_id
      where a.world_id = $1 and a.disbanded_at is null and m.player_id = $2 and m.left_at is null`,
    [worldId, playerId]);
  if (!row) return undefined;
  const { role, permissions, joined_at, ...alliance } = row;
  return {
    alliance: { ...alliance, leader_id: alliance.owner_player_id } as AllianceRow & { leader_id: string },
    member: { alliance_id: row.alliance_id, player_id: playerId, role, permissions, joined_at } as AllianceMemberRow,
  };
}

export async function allianceMembers(allianceId: string): Promise<AllianceMemberRow[]> {
  return mmoQuery<AllianceMemberRow>(
    `select alliance_id, player_id, role, permissions, joined_at from alliance_member
      where alliance_id = $1 and left_at is null order by joined_at`,
    [allianceId]);
}

/**
 * PW32: durable player ids currently authorized for alliance-private traffic.
 * Evaluated at delivery time so a member removed after the message was journaled
 * but before dispatch does not receive it.
 */
export async function allianceAudience(allianceId: string): Promise<Set<string>> {
  const rows = await mmoQuery<{ player_id: string }>(
    `select m.player_id from alliance_member m
       join alliance a on a.alliance_id = m.alliance_id
      where m.alliance_id = $1 and m.left_at is null and a.disbanded_at is null`,
    [allianceId]);
  return new Set(rows.map(r => r.player_id));
}

export async function allianceInvitesFor(playerId: string) {
  return mmoQuery<{ alliance_id: string; name: string; invited_by: string }>(
    `select i.alliance_id, a.name, i.invited_by from alliance_invite i
       join alliance a on a.alliance_id = i.alliance_id
      where i.player_id = $1 and a.disbanded_at is null`, [playerId]);
}

/** Create an alliance; the creator becomes leader with implicit full permissions. */
export async function allianceCreate(tx: PoolClient, args: {
  worldId: string; name: string; leaderId: string; maxMembers?: number;
}): Promise<AllianceRow> {
  const existing = await mmoOne<{ alliance_id: string }>(
    'select alliance_id from alliance where world_id = $1 and lower(name) = lower($2) and disbanded_at is null',
    [args.worldId, args.name]);
  if (existing) throw new MmoStoreError('ALLIANCE_NAME_TAKEN', 'alliance name already in use');
  const inAlliance = await mmoOne<{ alliance_id: string }>(
    `select m.alliance_id from alliance_member m join alliance a on a.alliance_id = m.alliance_id
      where a.world_id = $1 and a.disbanded_at is null and m.player_id = $2 and m.left_at is null`,
    [args.worldId, args.leaderId]);
  if (inAlliance) throw new MmoStoreError('ALREADY_IN_ALLIANCE', 'player already belongs to an alliance');
  const id = uuid();
  await tx.query(
    'insert into alliance (alliance_id, world_id, name, owner_player_id, max_members) values ($1,$2,$3,$4,$5)',
    [id, args.worldId, args.name, args.leaderId, args.maxMembers ?? 10]);
  await tx.query(
    `insert into alliance_member (alliance_id, player_id, role, permissions)
     values ($1,$2,'leader',$3::jsonb)`,
    [id, args.leaderId, JSON.stringify(NO_ALLIANCE_PERMISSIONS)]);
  const row = await tx.query<AllianceRow>('select * from alliance where alliance_id = $1', [id]);
  return row.rows[0]!;
}

/** ally_key values for a set of alliances (sim sync). */
export async function allianceKeys(tx: PoolClient, allianceIds: string[]): Promise<Map<string, number>> {
  if (!allianceIds.length) return new Map();
  const { rows } = await tx.query<{ alliance_id: string; ally_key: string }>(
    'select alliance_id, ally_key::text from alliance where alliance_id = any($1)', [allianceIds]);
  return new Map(rows.map(r => [r.alliance_id, Number(r.ally_key)]));
}

/** The alliance leader invites a world member (leader-only action). */
export async function allianceInvite(tx: PoolClient, args: {
  allianceId: string; playerId: string; invitedBy: string;
}): Promise<void> {
  const leader = await tx.query<{ role: string }>(
    `select m.role from alliance_member m join alliance a on a.alliance_id = m.alliance_id
      where m.alliance_id = $1 and m.player_id = $2 and m.left_at is null and a.disbanded_at is null`,
    [args.allianceId, args.invitedBy]);
  if (leader.rows[0]?.role !== 'leader') throw new MmoStoreError('NOT_LEADER', 'only the alliance leader can invite');
  const member = await tx.query(
    'select 1 from alliance_member where alliance_id = $1 and player_id = $2 and left_at is null',
    [args.allianceId, args.playerId]);
  if (member.rowCount) throw new MmoStoreError('ALREADY_MEMBER', 'player is already a member');
  const elsewhere = await tx.query(
    `select 1 from alliance_member m join alliance a on a.alliance_id = m.alliance_id
      where m.player_id = $1 and m.left_at is null and a.disbanded_at is null and a.alliance_id <> $2`,
    [args.playerId, args.allianceId]);
  if (elsewhere.rowCount) throw new MmoStoreError('ALREADY_IN_ALLIANCE', 'player belongs to another alliance');
  const alliance = await tx.query<{ world_id: string; disbanded_at: Date | null }>(
    'select world_id, disbanded_at from alliance where alliance_id = $1', [args.allianceId]);
  if (alliance.rows[0]?.disbanded_at) throw new MmoStoreError('ALLIANCE_DISBANDED', 'alliance is disbanded');
  const inWorld = await tx.query('select 1 from world_member where world_id = $1 and player_id = $2',
    [alliance.rows[0]?.world_id, args.playerId]);
  if (!inWorld.rowCount) throw new MmoStoreError('NOT_IN_WORLD', 'player is not a member of this world');
  await tx.query(
    `insert into alliance_invite (alliance_id, player_id, invited_by) values ($1,$2,$3)
     on conflict do nothing`, [args.allianceId, args.playerId, args.invitedBy]);
}

/** Accept an invite: the invitee joins with no permissions until granted. */
export async function allianceJoin(tx: PoolClient, args: {
  allianceId: string; playerId: string; maxMembers: number;
}): Promise<void> {
  const invite = await tx.query(
    'delete from alliance_invite where alliance_id = $1 and player_id = $2 returning alliance_id',
    [args.allianceId, args.playerId]);
  if (!invite.rowCount) throw new MmoStoreError('NO_INVITE', 'no pending invite for this alliance');
  const alliance = await tx.query<{ max_members: number; disbanded_at: Date | null }>(
    'select max_members, disbanded_at from alliance where alliance_id = $1', [args.allianceId]);
  if (alliance.rows[0]?.disbanded_at) throw new MmoStoreError('ALLIANCE_DISBANDED', 'alliance is disbanded');
  const cap = Math.min(args.maxMembers, alliance.rows[0]?.max_members ?? args.maxMembers);
  const active = await tx.query<{ n: string }>(
    'select count(*)::text as n from alliance_member where player_id = $1 and left_at is null', [args.playerId]);
  if (Number(active.rows[0]?.n ?? 0) > 0) throw new MmoStoreError('ALREADY_IN_ALLIANCE', 'player belongs to another alliance');
  const count = await tx.query<{ n: string }>(
    'select count(*)::text as n from alliance_member where alliance_id = $1 and left_at is null', [args.allianceId]);
  if (Number(count.rows[0]?.n ?? 0) >= cap) {
    throw new MmoStoreError('ALLIANCE_FULL', 'alliance is at capacity');
  }
  await tx.query(
    `insert into alliance_member (alliance_id, player_id, role, permissions)
     values ($1,$2,'member',$3::jsonb)
     on conflict (alliance_id, player_id) do update
       set left_at = null, role = 'member', permissions = $3::jsonb, joined_at = clock_timestamp()`,
    [args.allianceId, args.playerId, JSON.stringify(NO_ALLIANCE_PERMISSIONS)]);
}

/**
 * Leave an alliance (soft delete via left_at). A departing leader promotes the
 * earliest remaining member; an emptied alliance is disbanded, not deleted.
 * Pending invites are cleaned up either way.
 */
export async function allianceLeave(tx: PoolClient, playerId: string): Promise<{ allianceId: string } | undefined> {
  const membership = await tx.query<{ alliance_id: string; role: string }>(
    `update alliance_member set left_at = clock_timestamp()
      where player_id = $1 and left_at is null returning alliance_id, role`, [playerId]);
  if (!membership.rowCount) return undefined;
  const allianceId = membership.rows[0]!.alliance_id;
  await tx.query('delete from alliance_invite where alliance_id = $1', [allianceId]);
  await tx.query('delete from alliance_invite where invited_by = $1', [playerId]);
  if (membership.rows[0]!.role === 'leader') {
    const next = await tx.query<{ player_id: string }>(
      `select player_id from alliance_member where alliance_id = $1 and left_at is null
        order by joined_at limit 1`, [allianceId]);
    if (next.rowCount) {
      await tx.query(`update alliance_member set role = 'leader' where alliance_id = $1 and player_id = $2`,
        [allianceId, next.rows[0]!.player_id]);
      await tx.query('update alliance set owner_player_id = $2 where alliance_id = $1',
        [allianceId, next.rows[0]!.player_id]);
    } else {
      await tx.query('update alliance set disbanded_at = clock_timestamp() where alliance_id = $1', [allianceId]);
    }
  }
  return { allianceId };
}

/** Leader removes a member (never themselves — that is allianceLeave). */
export async function allianceKick(tx: PoolClient, args: {
  allianceId: string; leaderId: string; targetId: string;
}): Promise<void> {
  const leader = await tx.query<{ role: string }>(
    `select m.role from alliance_member m join alliance a on a.alliance_id = m.alliance_id
      where m.alliance_id = $1 and m.player_id = $2 and m.left_at is null and a.disbanded_at is null`,
    [args.allianceId, args.leaderId]);
  if (leader.rows[0]?.role !== 'leader') throw new MmoStoreError('NOT_LEADER', 'only the alliance leader can kick');
  const target = await tx.query<{ role: string }>(
    'select role from alliance_member where alliance_id = $1 and player_id = $2 and left_at is null',
    [args.allianceId, args.targetId]);
  if (!target.rowCount) throw new MmoStoreError('NOT_MEMBER', 'player is not in this alliance');
  if (target.rows[0]!.role === 'leader') throw new MmoStoreError('CANNOT_KICK_LEADER', 'the leader cannot be kicked');
  await tx.query(
    'update alliance_member set left_at = clock_timestamp() where alliance_id = $1 and player_id = $2',
    [args.allianceId, args.targetId]);
}

/** Leader grants or revokes one member's explicit permissions. */
export async function allianceSetPermissions(tx: PoolClient, args: {
  allianceId: string; leaderId: string; targetId: string; permissions: AlliancePermissions;
}): Promise<void> {
  const leader = await tx.query<{ role: string }>(
    `select m.role from alliance_member m join alliance a on a.alliance_id = m.alliance_id
      where m.alliance_id = $1 and m.player_id = $2 and m.left_at is null and a.disbanded_at is null`,
    [args.allianceId, args.leaderId]);
  if (leader.rows[0]?.role !== 'leader') throw new MmoStoreError('NOT_LEADER', 'only the alliance leader can set permissions');
  const target = await tx.query<{ role: string }>(
    'select role from alliance_member where alliance_id = $1 and player_id = $2 and left_at is null',
    [args.allianceId, args.targetId]);
  if (!target.rowCount) throw new MmoStoreError('NOT_MEMBER', 'player is not in this alliance');
  if (target.rows[0]!.role === 'leader') throw new MmoStoreError('LEADER_IMPLICIT', 'the leader holds every permission implicitly');
  await tx.query('update alliance_member set permissions = $3::jsonb where alliance_id = $1 and player_id = $2 and left_at is null',
    [args.allianceId, args.targetId, JSON.stringify(args.permissions)]);
}

/** Leader disbands the alliance; memberships end and invites are cleared. */
export async function allianceDisband(tx: PoolClient, args: {
  allianceId: string; leaderId: string;
}): Promise<void> {
  const leader = await tx.query<{ role: string }>(
    `select m.role from alliance_member m join alliance a on a.alliance_id = m.alliance_id
      where m.alliance_id = $1 and m.player_id = $2 and m.left_at is null and a.disbanded_at is null`,
    [args.allianceId, args.leaderId]);
  if (leader.rows[0]?.role !== 'leader') throw new MmoStoreError('NOT_LEADER', 'only the alliance leader can disband');
  await tx.query(
    'update alliance_member set left_at = clock_timestamp() where alliance_id = $1 and left_at is null',
    [args.allianceId]);
  await tx.query('delete from alliance_invite where alliance_id = $1', [args.allianceId]);
  await tx.query('update alliance set disbanded_at = clock_timestamp() where alliance_id = $1', [args.allianceId]);
}

/**
 * The permission check every alliance-gated action must pass (PW09): both
 * players must share an alliance in this world, and BOTH must hold the
 * permission — reinforce/station/unitTransfer are mutual-consent grants so an
 * ally can never act on a base whose owner revoked the permission. The leader
 * holds every permission implicitly.
 */
export async function alliancePermission(args: {
  worldId: string; fromId: string; toId: string; permission: 'station' | 'reinforce' | 'trade' | 'unitTransfer';
}): Promise<boolean> {
  if (args.fromId === args.toId) return true;
  const rows = await mmoQuery<AllianceMemberRow>(
    `select m.alliance_id, m.player_id, m.role, m.permissions, m.joined_at
       from alliance_member m join alliance a on a.alliance_id = m.alliance_id
      where a.world_id = $1 and a.disbanded_at is null
        and m.player_id = any($2) and m.left_at is null`,
    [args.worldId, [args.fromId, args.toId]]);
  if (rows.length !== 2) return false;
  const [a, b] = rows;
  if (a!.alliance_id !== b!.alliance_id) return false;
  const holds = (m: AllianceMemberRow) =>
    m.role === 'leader' || m.permissions?.[args.permission] === true;
  return holds(a!) && holds(b!);
}

// --- presence -------------------------------------------------------------

export async function playerConnected(playerId: string, nowMs: number): Promise<void> {
  await mmoQuery(
    `update player set
       online_count = online_count + 1,
       online_since_ms = coalesce(online_since_ms, $2),
       offline_since_ms = null,
       last_seen_ms = $2
      where player_id = $1`, [playerId, nowMs]);
}

export async function playerDisconnected(playerId: string, nowMs: number): Promise<void> {
  await mmoQuery(
    `update player set
       online_count = greatest(0, online_count - 1),
       online_since_ms = case when online_count <= 1 then null else online_since_ms end,
       offline_since_ms = case when online_count <= 1 then $2 else offline_since_ms end,
       last_offline_since_ms = case when online_count <= 1 then $2 else last_offline_since_ms end,
       last_seen_ms = $2
      where player_id = $1`, [playerId, nowMs]);
}

export interface PlayerPresence {
  online_count: number; online_since_ms: string | null;
  offline_since_ms: string | null; last_seen_ms: string | null;
  auto_repair: boolean;
}

export async function playerPresence(playerId: string): Promise<PlayerPresence | undefined> {
  return mmoOne<PlayerPresence>(
    `select online_count, online_since_ms::text, offline_since_ms::text, last_seen_ms::text, auto_repair
       from player where player_id = $1`, [playerId]);
}

/**
 * Effective online state (PW09): online while at least one authenticated socket
 * is live, plus the offlineAfterMs grace after the last one drops. Offline
 * begins offlineAfterMs after the final disconnect — never instantly.
 */
export function presenceIsOnline(p: PlayerPresence | undefined, nowMs: number, offlineAfterMs: number): boolean {
  if (!p) return false;
  if (p.online_count > 0) return true;
  if (p.offline_since_ms === null) return false;
  return nowMs - Number(p.offline_since_ms) < offlineAfterMs;
}

export async function setAutoRepair(playerId: string, on: boolean, q: Queryable = mmoDb()): Promise<void> {
  await q.query('update player set auto_repair = $2 where player_id = $1', [playerId, on]);
}

/** Heartbeat touch: refresh last_seen for a connection's subscribed players. */
export async function playersSeen(playerIds: string[], nowMs: number): Promise<void> {
  if (!playerIds.length) return;
  await mmoQuery('update player set last_seen_ms = $2 where player_id = any($1)', [playerIds, nowMs]);
}

// Re-export for tests that drive the whole stack through one entry point.
export { mmoTransaction };

// ---------------------------------------------------------------------------
// PW10: shield inventory accounting, compounds and protection reconciliation
// ---------------------------------------------------------------------------

/** UTC day key for the fixed daily reset (COMRADE 18 §3.2: refreshed daily, no carry-over). */
export function utcShieldDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export interface ShieldBalances {
  nightly: { seconds: bigint; day: string | null };
  earned: { seconds: bigint; day: string | null; todaySeconds: bigint };
}

/** Anything that can run a parameterised query: the pool or a transaction client. */
export interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<R>>;
}

async function shieldBalancesQ(q: Queryable, playerId: string): Promise<ShieldBalances> {
  const { rows } = await q.query<{
    kind: 'nightly' | 'earned'; seconds_remaining: string;
    nightly_day: string | null; earned_day: string | null; earned_today_seconds: string;
  }>(
    `select kind, seconds_remaining::text, nightly_day::text, earned_day::text, earned_today_seconds::text
       from shield_balance where player_id = $1`, [playerId]);
  const nightly = rows.find(r => r.kind === 'nightly');
  const earned = rows.find(r => r.kind === 'earned');
  return {
    nightly: { seconds: BigInt(nightly?.seconds_remaining ?? '0'), day: nightly?.nightly_day ?? null },
    earned: {
      seconds: BigInt(earned?.seconds_remaining ?? '0'), day: earned?.earned_day ?? null,
      todaySeconds: BigInt(earned?.earned_today_seconds ?? '0'),
    },
  };
}

export async function shieldBalances(playerId: string): Promise<ShieldBalances> {
  return shieldBalancesQ(mmoDb(), playerId);
}

/** Transaction-scoped variant for in-journal reads (barter validation). */
export async function shieldBalancesTx(q: Queryable, playerId: string): Promise<ShieldBalances> {
  return shieldBalancesQ(q, playerId);
}

/** Total shield hours a player may commit: free nightly (consumed first) + earned. */
export async function availableShieldSeconds(tx: PoolClient, args: {
  playerId: string; nightlyGrantSeconds: number; nowMs: number;
}): Promise<bigint> {
  const b = await shieldBalancesQ(tx, args.playerId);
  const nightly = b.nightly.day === utcShieldDay(args.nowMs) ? b.nightly.seconds : BigInt(args.nightlyGrantSeconds);
  return nightly + b.earned.seconds;
}

/**
 * Consume shield seconds nightly-first, then earned (COMRADE 18 §3.2). The daily
 * reset is lazy: a stale nightly_day means the full grant is available again and
 * the remainder is written back under today's anchor. Returns what was actually
 * drawn; a shortfall means the balance was spent elsewhere after arming.
 */
export async function consumeShieldSecondsAuto(tx: PoolClient, args: {
  playerId: string; seconds: number | bigint; nowMs: number; nightlyGrantSeconds: number;
}): Promise<{ nightly: bigint; earned: bigint; shortfall: bigint }> {
  let remaining = BigInt(args.seconds);
  const today = utcShieldDay(args.nowMs);
  const grant = BigInt(args.nightlyGrantSeconds);

  const nrow = await tx.query<{ seconds_remaining: string; nightly_day: string | null }>(
    `select seconds_remaining::text, nightly_day::text from shield_balance
      where player_id = $1 and kind = 'nightly' for update`, [args.playerId]);
  const n = nrow.rows[0];
  const nightlyAvail = n?.nightly_day === today ? BigInt(n.seconds_remaining) : grant;
  const nightlyTake = nightlyAvail < remaining ? nightlyAvail : remaining;
  const nightlyLeft = (n?.nightly_day === today ? BigInt(n.seconds_remaining) : grant) - nightlyTake;
  await tx.query(
    `insert into shield_balance (player_id, kind, seconds_remaining, nightly_day)
     values ($1,'nightly',$2,$3)
     on conflict (player_id, kind) do update
       set seconds_remaining = excluded.seconds_remaining, nightly_day = excluded.nightly_day,
           generation = shield_balance.generation + 1, updated_at = clock_timestamp()`,
    [args.playerId, nightlyLeft.toString(), today]);
  remaining -= nightlyTake;

  let earnedTake = 0n;
  if (remaining > 0n) {
    const erow = await tx.query<{ seconds_remaining: string }>(
      `select seconds_remaining::text from shield_balance
        where player_id = $1 and kind = 'earned' for update`, [args.playerId]);
    const avail = BigInt(erow.rows[0]?.seconds_remaining ?? '0');
    earnedTake = avail < remaining ? avail : remaining;
    if (earnedTake > 0n) {
      await tx.query(
        `update shield_balance set seconds_remaining = seconds_remaining - $2,
           generation = generation + 1, updated_at = clock_timestamp()
          where player_id = $1 and kind = 'earned'`,
        [args.playerId, earnedTake.toString()]);
    }
    remaining -= earnedTake;
  }
  return { nightly: nightlyTake, earned: earnedTake, shortfall: remaining };
}

/**
 * Grant earned shield seconds under the daily income cap (COMRADE 18 §3.4:
 * objectives + crates combined, 12 h/day default). Idempotent on effectKey.
 * Free nightly hours can never arrive here — kind is 'earned' only.
 */
export async function grantEarnedShieldSeconds(tx: PoolClient, args: {
  playerId: string; seconds: number | bigint; effectKey: string;
  operationId?: string; dailyCapSeconds: number; nowMs: number;
}): Promise<'granted' | 'capped' | 'duplicate'> {
  const want = BigInt(args.seconds);
  if (want <= 0n) throw new MmoStoreError('BAD_AMOUNT', 'shield grant must be positive');
  const receipt = await tx.query(
    `insert into effect_receipt (effect_key, operation_id, kind) values ($1,$2,'shield') on conflict do nothing returning effect_key`,
    [args.effectKey, args.operationId ?? null]);
  if (!receipt.rowCount) return 'duplicate';
  const today = utcShieldDay(args.nowMs);
  const row = await tx.query<{ seconds_remaining: string; earned_day: string | null; earned_today_seconds: string }>(
    `select seconds_remaining::text, earned_day::text, earned_today_seconds::text from shield_balance
      where player_id = $1 and kind = 'earned' for update`, [args.playerId]);
  const r = row.rows[0];
  const todaySoFar = r?.earned_day === today ? BigInt(r.earned_today_seconds) : 0n;
  const room = BigInt(args.dailyCapSeconds) - todaySoFar;
  const award = want < room ? want : room > 0n ? room : 0n;
  if (award <= 0n) return 'capped';
  await tx.query(
    `insert into shield_balance (player_id, kind, seconds_remaining, earned_day, earned_today_seconds)
     values ($1,'earned',$2,$3,$4)
     on conflict (player_id, kind) do update
       set seconds_remaining = shield_balance.seconds_remaining + $2,
           earned_day = $3, earned_today_seconds = $4,
           generation = shield_balance.generation + 1, updated_at = clock_timestamp()`,
    [args.playerId, award.toString(), today, (todaySoFar + award).toString()]);
  return 'granted';
}

// --- compounds -------------------------------------------------------------

export interface CompoundRow {
  compound_id: string; player_id: string; region_id: string;
  state: 'active' | 'packed' | 'in_transit' | 'destroyed';
}

/**
 * Reconcile the compound table with the live sim roster: every standing
 * construction yard becomes (or refreshes) an active compound row; active rows
 * whose yard is gone become 'destroyed'. compound_id IS the durable entity id
 * (mmoEntityId of the yard's sim id), so protection records join directly.
 */
export async function syncCompounds(tx: PoolClient, args: {
  regionId: string; live: { compoundId: string; playerId: string; state?: 'active' | 'packed' }[];
}): Promise<void> {
  for (const c of args.live) {
    const state = c.state ?? 'active';
    await tx.query(
      `insert into compound (compound_id, player_id, region_id, state)
       values ($1,$2,$3,$4)
       on conflict (compound_id) do update
         set player_id = excluded.player_id, region_id = excluded.region_id,
             state = case when compound.state = 'in_transit' then compound.state else excluded.state end,
             updated_at = clock_timestamp()`,
      [c.compoundId, c.playerId, args.regionId, state]);
  }
  const liveIds = args.live.map(c => c.compoundId);
  await tx.query(
    `update compound set state = 'destroyed', updated_at = clock_timestamp()
      where region_id = $1 and state in ('active', 'packed') and not (compound_id = any($2))`,
    [args.regionId, liveIds]);
}

export async function compoundsForRegion(regionId: string): Promise<CompoundRow[]> {
  return mmoQuery<CompoundRow>(
    `select compound_id, player_id, region_id, state from compound where region_id = $1`, [regionId]);
}

/** Live compounds owned by this player (any region) — the shield panel's scope. */
export async function compoundsForPlayer(playerId: string): Promise<CompoundRow[]> {
  return mmoQuery<CompoundRow>(
    `select compound_id, player_id, region_id, state from compound
      where player_id = $1 and state = 'active'`, [playerId]);
}

/** Open OFFLINE_EARNED selections/activations for this player (PW27 read model). */
export async function openShieldRecordsForPlayer(playerId: string): Promise<ProtectionRecordRow[]> {
  return mmoQuery<ProtectionRecordRow>(
    `select * from protection_record
      where player_id = $1 and kind = 'OFFLINE_EARNED' and status in ('armed','active')`, [playerId]);
}

export async function compoundForPlayer(compoundId: string, playerId: string): Promise<CompoundRow | undefined> {
  return mmoOne<CompoundRow>(
    `select compound_id, player_id, region_id, state from compound
      where compound_id = $1 and player_id = $2`, [compoundId, playerId]);
}

/** Regions where this player has a live compound or an open protection record —
 *  the set a presence transition must poke so shields evaluate promptly. */
export async function protectionRegionsForPlayer(playerId: string): Promise<string[]> {
  const rows = await mmoQuery<{ region_id: string }>(
    `select distinct region_id from (
       select region_id from compound where player_id = $1 and state = 'active'
       union
       select c.region_id from protection_record pr join compound c on c.compound_id = pr.compound_id
        where pr.player_id = $1 and pr.status in ('armed','active')
       union
       select region_id from settlement
        where player_id = $1 and coalesce(protection->>'status', 'active') <> 'ended') t`, [playerId]);
  return rows.map(r => r.region_id);
}

// --- protection records ----------------------------------------------------

export interface ProtectionRecordRow {
  compound_id: string; player_id: string; kind: 'NEWCOMER' | 'OFFLINE_EARNED' | 'RECOVERY';
  status: 'armed' | 'active' | 'ended'; generation: string;
  armed_seconds: string; online_ms: string; online_since_ms: string | null;
  lapse_at_ms: string | null; started_at_ms: string | null; ends_at_ms: string | null;
  milestone_power: string; milestone_barracks: string;
  armed_at_ms?: string | null;
}

/** OFFLINE_EARNED records for compounds in this region that are not yet ended. */
export async function openShieldRecords(regionId: string, q: Queryable = mmoDb()): Promise<(ProtectionRecordRow & { region_id: string })[]> {
  const { rows } = await q.query<ProtectionRecordRow & { region_id: string }>(
    `select pr.*, c.region_id from protection_record pr
       join compound c on c.compound_id = pr.compound_id
      where c.region_id = $1 and pr.kind = 'OFFLINE_EARNED' and pr.status in ('armed','active')`,
    [regionId]);
  return rows;
}

/** Seconds a player has already committed to open shield selections. */
export async function committedShieldSeconds(playerId: string, nowMs: number, q: Queryable = mmoDb()): Promise<bigint> {
  const { rows } = await q.query<{ armed_seconds: string; status: string; ends_at_ms: string | null; started_at_ms: string | null }>(
    `select armed_seconds::text, status, ends_at_ms::text, started_at_ms::text
       from protection_record where player_id = $1 and kind = 'OFFLINE_EARNED' and status in ('armed','active')`,
    [playerId]);
  let total = 0n;
  for (const r of rows) {
    if (r.status === 'armed') total += BigInt(r.armed_seconds);
    else {
      const remaining = r.ends_at_ms !== null && r.started_at_ms !== null
        ? BigInt(Math.max(0, Number(r.ends_at_ms) - Math.max(Number(r.started_at_ms), nowMs)))
        : 0n;
      total += remaining / 1000n + (remaining % 1000n > 0n ? 1n : 0n);
    }
  }
  return total;
}

/** Arm (or re-arm) a compound's earned-shield selection. armed_at_ms stamps the
 *  instant this selection began so activation can start at
 *  max(offline grace end, armed_at) — never before the selection existed. */
export async function armShieldRecord(tx: PoolClient, args: {
  compoundId: string; playerId: string; seconds: number | bigint; nowMs: number;
}): Promise<void> {
  const seconds = BigInt(args.seconds);
  if (seconds <= 0n) throw new MmoStoreError('BAD_AMOUNT', 'shield selection must be positive');
  const res = await tx.query(
    `insert into protection_record (compound_id, player_id, kind, status, generation, armed_seconds, online_ms, armed_at_ms)
     values ($1,$2,'OFFLINE_EARNED','armed',1,$3,0,$4)
     on conflict (compound_id, kind) do update
       set status = 'armed', armed_seconds = $3, armed_at_ms = $4,
           generation = protection_record.generation + 1,
           started_at_ms = null, ends_at_ms = null, updated_at = clock_timestamp()
       where protection_record.player_id = $2`,
    [args.compoundId, args.playerId, seconds.toString(), args.nowMs]);
  if (res.rowCount !== 1) {
    throw new MmoStoreError('RECORD_CONFLICT', 'protection record exists for another player or kind');
  }
}

/** Disarm an armed selection; active records are untouched (owner is online then). */
export async function clearShieldRecord(tx: PoolClient, args: {
  compoundId: string; playerId: string;
}): Promise<boolean> {
  const { rowCount } = await tx.query(
    `update protection_record set status = 'ended', armed_seconds = 0,
        generation = generation + 1, updated_at = clock_timestamp()
      where compound_id = $1 and player_id = $2 and kind = 'OFFLINE_EARNED' and status = 'armed'`,
    [args.compoundId, args.playerId]);
  return rowCount === 1;
}

/**
 * Persist a protection transition computed by the contract state machine, and
 * draw the just-elapsed active seconds from the inventory in the same transaction.
 * Returns the seconds consumed (0 for armed-side transitions).
 */
export async function applyShieldTransition(tx: PoolClient, args: {
  record: ProtectionRecordRow & { region_id?: string };
  next: ProtectionRecord;
  consumedSeconds: bigint;
  nowMs: number; nightlyGrantSeconds: number;
}): Promise<{ consumed: { nightly: bigint; earned: bigint; shortfall: bigint } }> {
  const n = args.next;
  await tx.query(
    `update protection_record set
       status = $2, generation = $3, armed_seconds = $4, online_ms = $5,
       online_since_ms = $6, lapse_at_ms = $7, started_at_ms = $8, ends_at_ms = $9,
       milestone_power = $10, milestone_barracks = $11, updated_at = clock_timestamp(),
       armed_at_ms = case
         when $2 = 'armed' and $13 <> 'armed' then $14
         when $2 <> 'armed' then null
         else armed_at_ms end
      where compound_id = $1 and kind = $12`,
    [args.record.compound_id, n.status, n.generation.toString(), n.armedSeconds,
     n.onlineMs, n.onlineSinceMs, n.lapseAtMs, n.startedAtMs, n.endsAtMs,
     n.milestonePower, n.milestoneBarracks, args.record.kind,
     args.record.status, args.nowMs]);
  if (args.consumedSeconds <= 0n) return { consumed: { nightly: 0n, earned: 0n, shortfall: 0n } };
  const consumed = await consumeShieldSecondsAuto(tx, {
    playerId: args.record.player_id, seconds: args.consumedSeconds,
    nowMs: args.nowMs, nightlyGrantSeconds: args.nightlyGrantSeconds,
  });
  return { consumed };
}

// ---------------------------------------------------------------------------
// Ladder boards (PW24)
// ---------------------------------------------------------------------------

/**
 * Record one ladder award: a journaled LADDER_AWARD economy_operation plus
 * materialized board upserts. 'all' accumulates forever; '30d' is refreshed
 * for the awarded subjects from the journal window on every call, so the
 * rolling board can be rebuilt from operations alone and never drifts.
 * Callers hold the region fence and provide a stable refKey for each award.
 * A replay can reproduce an event after its award has already committed.
 */
export async function awardLadderPoints(tx: PoolClient, args: {
  worldId: string; playerId: string; points: number; reason: string;
  regionId: string; tick: number; epoch: string; refKey: string;
}): Promise<void> {
  if (args.points <= 0) return;
  // Alliance at award time, resolved inside the same transaction.
  const { rows: al } = await tx.query<{ alliance_id: string }>(
    `select m.alliance_id from alliance_member m
       join alliance a on a.alliance_id = m.alliance_id
      where a.world_id = $1 and a.disbanded_at is null and m.player_id = $2 and m.left_at is null`,
    [args.worldId, args.playerId]);
  const allianceId = al[0]?.alliance_id ?? null;
  const opId = randomUUID();
  const receipt = await tx.query(
    `insert into economy_operation (operation_id, region_id, authority_epoch, simulation_tick, kind, canonical_action, authoritative_result)
     select $1,$2,$3,$4,'LADDER_AWARD',$5,$6
      where not exists (select 1 from economy_operation
        where region_id = $2 and simulation_tick = $4 and kind = 'LADDER_AWARD'
          and authoritative_result->>'refKey' = $7)
     returning operation_id`,
    [opId, args.regionId, args.epoch, String(args.tick),
     JSON.stringify({ kind: 'LADDER_AWARD', playerId: args.playerId, points: String(args.points), reason: args.reason }),
     JSON.stringify({ allianceId, refKey: args.refKey }), args.refKey]);
  if (!receipt.rowCount) return;
  for (const period of ['all', '30d'] as const) {
    await tx.query(
      `insert into ladder_board (world_id, board, subject_id, period, points)
       values ($1,'player',$2,$3,$4)
       on conflict (world_id, board, subject_id, period)
       do update set points = ladder_board.points + $4, updated_at = clock_timestamp()`,
      [args.worldId, args.playerId, period, args.points]);
    if (allianceId) {
      await tx.query(
        `insert into ladder_board (world_id, board, subject_id, period, points)
         values ($1,'alliance',$2,$3,$4)
         on conflict (world_id, board, subject_id, period)
         do update set points = ladder_board.points + $4, updated_at = clock_timestamp()`,
        [args.worldId, allianceId, period, args.points]);
    }
  }
  // Refresh the rolling window for the awarded subjects from the journal �
  // this is also the rebuild path: deleting and re-aggregating proves totals
  // derive from economy_operation alone.
  await tx.query(
    `delete from ladder_board where world_id = $1 and board = 'player' and subject_id = $2 and period = '30d'`,
    [args.worldId, args.playerId]);
  await tx.query(
    `insert into ladder_board (world_id, board, subject_id, period, points)
     select $1, 'player', $2::uuid, '30d', coalesce(sum((o.canonical_action->>'points')::bigint), 0)
       from economy_operation o
      where o.kind = 'LADDER_AWARD' and o.canonical_action->>'playerId' = $2::text
        and o.committed_at > clock_timestamp() - interval '30 days'`,
    [args.worldId, args.playerId]);
  if (allianceId) {
    await tx.query(
      `delete from ladder_board where world_id = $1 and board = 'alliance' and subject_id = $2 and period = '30d'`,
      [args.worldId, allianceId]);
    await tx.query(
      `insert into ladder_board (world_id, board, subject_id, period, points)
       select $1, 'alliance', $2::uuid, '30d', coalesce(sum((o.canonical_action->>'points')::bigint), 0)
         from economy_operation o
        where o.kind = 'LADDER_AWARD' and o.authoritative_result->>'allianceId' = $2::text
          and o.committed_at > clock_timestamp() - interval '30 days'`,
      [args.worldId, allianceId]);
  }
}

export interface LadderBoardRow {
  board: 'player' | 'alliance'; subject_id: string; period: '30d' | 'all'; points: string;
}

/** Top of a ladder board, highest points first. */
export async function ladderBoard(worldId: string, board: 'player' | 'alliance', period: '30d' | 'all', limit = 50): Promise<LadderBoardRow[]> {
  return mmoQuery<LadderBoardRow>(
    `select board, subject_id, period, points::text from ladder_board
      where world_id = $1 and board = $2 and period = $3
      order by points desc, subject_id limit $4`,
    [worldId, board, period, limit]);
}

/**
 * Rebuild every materialized board row from the economy_operation journal.
 * Proves ladder totals derive from journaled events alone; used by tests and
 * disaster recovery. 'all' sums everything; '30d' sums the rolling window.
 */
export async function rebuildLadderBoards(worldId: string): Promise<void> {
  await mmoQuery(`delete from ladder_board where world_id = $1`, [worldId]);
  for (const period of ['all', '30d'] as const) {
    const window = period === '30d' ? `and o.committed_at > clock_timestamp() - interval '30 days'` : '';
    await mmoQuery(
      `insert into ladder_board (world_id, board, subject_id, period, points)
       select r.world_id, 'player', (o.canonical_action->>'playerId')::uuid, '${period}',
              sum((o.canonical_action->>'points')::bigint)
         from economy_operation o join region r on r.region_id = o.region_id
        where o.kind = 'LADDER_AWARD' and r.world_id = $1 ${window}
        group by 1, 3`,
      [worldId]);
    await mmoQuery(
      `insert into ladder_board (world_id, board, subject_id, period, points)
       select r.world_id, 'alliance', (o.authoritative_result->>'allianceId')::uuid, '${period}',
              sum((o.canonical_action->>'points')::bigint)
         from economy_operation o join region r on r.region_id = o.region_id
        where o.kind = 'LADDER_AWARD' and r.world_id = $1
          and o.authoritative_result->>'allianceId' is not null ${window}
        group by 1, 3`,
      [worldId]);
  }
}

// ---------------------------------------------------------------------------
// Trade audit + signup signals (PW26, COMRADE 18)
// ---------------------------------------------------------------------------

export interface SignupSignalArgs {
  playerId: string;
  accountId: string;
  kind: 'account' | 'guest';
  ipHash?: string;
  userAgent?: string;
}

/**
 * Record sign-up signals once per durable player (PW26). Insert-if-absent:
 * the first entry wins, later entries never overwrite the original signals.
 */
export async function recordSignupSignal(args: SignupSignalArgs, q: Queryable = mmoDb()): Promise<void> {
  await q.query(
    `insert into signup_signal (player_id, account_id, kind, ip_hash, user_agent)
     values ($1,$2,$3,$4,$5) on conflict (player_id) do nothing`,
    [args.playerId, args.accountId, args.kind, args.ipHash ?? null, args.userAgent?.slice(0, 500) ?? null]);
}

export interface SignupSignalRow {
  player_id: string; account_id: string; kind: string;
  ip_hash: string | null; user_agent: string | null; created_at: string;
}

export async function signupSignalsForAccount(accountId: string): Promise<SignupSignalRow[]> {
  return mmoQuery<SignupSignalRow>(
    `select player_id, account_id, kind, ip_hash, user_agent, created_at::text
       from signup_signal where account_id = $1 order by created_at`, [accountId]);
}

/** All sign-up signals sharing a client-IP hash � the duplicate-account probe. */
export async function signupSignalsSharingIp(ipHash: string): Promise<SignupSignalRow[]> {
  return mmoQuery<SignupSignalRow>(
    `select player_id, account_id, kind, ip_hash, user_agent, created_at::text
       from signup_signal where ip_hash = $1 order by created_at`, [ipHash]);
}

export interface BarterAuditRow {
  offer_id: string; region_id: string; status: string;
  from_player_id: string; from_account_id: string; from_created_at: string;
  to_player_id: string; to_account_id: string; to_created_at: string;
  created_at: string; resolved_at: string | null;
  give: unknown; want: unknown;
}

/** Every settled barter touching an account, in either direction (PW26 audit). */
export async function bartersForAccount(worldId: string, accountId: string): Promise<BarterAuditRow[]> {
  return mmoQuery<BarterAuditRow>(
    `select o.offer_id, o.region_id, o.status,
            o.from_player_id, fp.account_id as from_account_id, fp.created_at::text as from_created_at,
            o.to_player_id,   tp.account_id as to_account_id,   tp.created_at::text as to_created_at,
            o.created_at::text, o.resolved_at::text,
            o.payload->'give' as give, o.payload->'want' as want
       from trade_offer o
       join region r on r.region_id = o.region_id
       join player fp on fp.player_id = o.from_player_id
       join player tp on tp.player_id = o.to_player_id
      where r.world_id = $1 and o.status = 'settled'
        and (fp.account_id = $2 or tp.account_id = $2)
      order by o.resolved_at`, [worldId, accountId]);
}

/** Rough credit-equivalent of one side of a barter, for imbalance reporting. */
export interface BarterValueWeights {
  unitValue?: number;
  packedBuildingValue?: number;
  shieldSecondValue?: number;
  powerUpValue?: number;
}
export function barterSideValue(items: unknown, w: BarterValueWeights = {}): number {
  const weights = {
    unitValue: w.unitValue ?? 1_000,
    packedBuildingValue: w.packedBuildingValue ?? 2_500,
    shieldSecondValue: w.shieldSecondValue ?? 0.05,
    powerUpValue: w.powerUpValue ?? 500,
  };
  if (!Array.isArray(items)) return 0;
  let total = 0;
  for (const raw of items) {
    const item = raw as { kind?: string; amount?: number };
    const amount = typeof item.amount === 'number' ? item.amount : 0;
    switch (item.kind) {
      case 'credits': total += amount; break;
      case 'shieldSeconds': total += amount * weights.shieldSecondValue; break;
      case 'powerUp': total += amount * weights.powerUpValue; break;
      case 'unit': total += amount * weights.unitValue; break;
      case 'packedBuilding': total += amount * weights.packedBuildingValue; break;
      default: break;
    }
  }
  return total;
}

export interface TradeAuditConfig {
  /** Accounts younger than this many days count as "young". Default 14. */
  youngAccountDays?: number;
  /** Minimum larger-side value to consider. Default 10_000. */
  minValue?: number;
  /** Larger side must be at least this many times the smaller (0 counts). Default 4. */
  imbalanceRatio?: number;
  limit?: number;
}

export interface TradeAuditFlag extends BarterAuditRow {
  give_value: number; want_value: number; imbalance: number; both_young: boolean;
}

/**
 * PW26 trade audit: every settled barter is queryable by account
 * (bartersForAccount), and this report flags high-value one-sided trades
 * between young accounts � the scripted-funnelling pattern. Account age is
 * the durable player's creation time (first persistent-world entry).
 */
export async function tradeAuditReport(worldId: string, cfg: TradeAuditConfig = {}): Promise<TradeAuditFlag[]> {
  const youngDays = cfg.youngAccountDays ?? 14;
  const minValue = cfg.minValue ?? 10_000;
  const ratio = cfg.imbalanceRatio ?? 4;
  const rows = await mmoQuery<BarterAuditRow>(
    `select o.offer_id, o.region_id, o.status,
            o.from_player_id, fp.account_id as from_account_id, fp.created_at::text as from_created_at,
            o.to_player_id,   tp.account_id as to_account_id,   tp.created_at::text as to_created_at,
            o.created_at::text, o.resolved_at::text,
            o.payload->'give' as give, o.payload->'want' as want
       from trade_offer o
       join region r on r.region_id = o.region_id
       join player fp on fp.player_id = o.from_player_id
       join player tp on tp.player_id = o.to_player_id
      where r.world_id = $1 and o.status = 'settled'
      order by o.resolved_at desc limit 5000`, [worldId]);
  const cutoff = Date.now() - youngDays * 86_400_000;
  const flags: TradeAuditFlag[] = [];
  for (const row of rows) {
    const giveValue = barterSideValue(row.give);
    const wantValue = barterSideValue(row.want);
    const larger = Math.max(giveValue, wantValue);
    const smaller = Math.min(giveValue, wantValue);
    if (larger < minValue) continue;
    const imbalance = smaller === 0 ? Infinity : larger / smaller;
    if (imbalance < ratio) continue;
    const bothYoung = Date.parse(row.from_created_at) > cutoff && Date.parse(row.to_created_at) > cutoff;
    if (!bothYoung) continue;
    flags.push({ ...row, give_value: giveValue, want_value: wantValue, imbalance, both_young: true });
    if (flags.length >= (cfg.limit ?? 100)) break;
  }
  return flags;
}

// ---------------------------------------------------------------------------
// Player objectives (PW19)
// ---------------------------------------------------------------------------

export type ObjectiveKind = 'site_capture' | 'barter_complete' | 'transfer_unit' | 'unpack_building';
export type ObjectivePeriod = 'daily' | 'weekly';

export interface ObjectiveRow {
  objective_id: string; world_id: string; player_id: string;
  kind: ObjectiveKind; period: ObjectivePeriod; period_key: string;
  title: string; target: number; progress: number;
  status: 'active' | 'claimed' | 'expired';
  reward_seconds: number; created_at: Date; claimed_at: Date | null;
}

const OBJECTIVE_DEFS: Record<ObjectiveKind, { title: string; target: number }> = {
  site_capture: { title: 'Capture a capturable site', target: 1 },
  barter_complete: { title: 'Complete barter trades', target: 2 },
  transfer_unit: { title: 'Transfer a unit to another region', target: 1 },
  unpack_building: { title: 'Redeploy a packed building', target: 1 },
};
const OBJECTIVE_KINDS = Object.keys(OBJECTIVE_DEFS) as ObjectiveKind[];

/** UTC day key and ISO-week key for objective periods. */
export function objectivePeriodKeys(now: Date): { daily: string; weekly: string } {
  const daily = now.toISOString().slice(0, 10);
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((d.getTime() - yearStart.getTime()) / 86_400_000) + 1) / 7);
  return { daily, weekly: `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}` };
}

function objectiveSeed(playerId: string, periodKey: string): number {
  let h = 0;
  for (const c of playerId + ':' + periodKey) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h;
}

/**
 * Lazily materialize the player's objectives for the current periods: expire
 * stale rows, then insert the deterministic daily set plus one weekly row.
 * Idempotent via the (player, period, period_key, kind) unique key.
 */
export async function ensureObjectives(q: Queryable, args: {
  worldId: string; playerId: string; now?: Date;
  dailyCount: number; dailySeconds: number; weeklySeconds: number;
}): Promise<void> {
  const now = args.now ?? new Date();
  const keys = objectivePeriodKeys(now);
  await q.query(
    `update player_objective set status = 'expired'
      where player_id = $1 and status = 'active'
        and ((period = 'daily' and period_key <> $2) or (period = 'weekly' and period_key <> $3))`,
    [args.playerId, keys.daily, keys.weekly]);
  const start = objectiveSeed(args.playerId, keys.daily) % OBJECTIVE_KINDS.length;
  const rows: { kind: ObjectiveKind; period: ObjectivePeriod; period_key: string; reward: number }[] = [];
  for (let i = 0; i < Math.min(args.dailyCount, OBJECTIVE_KINDS.length); i++) {
    rows.push({
      kind: OBJECTIVE_KINDS[(start + i) % OBJECTIVE_KINDS.length],
      period: 'daily', period_key: keys.daily, reward: args.dailySeconds,
    });
  }
  rows.push({
    kind: OBJECTIVE_KINDS[(start + args.dailyCount) % OBJECTIVE_KINDS.length],
    period: 'weekly', period_key: keys.weekly, reward: args.weeklySeconds,
  });
  for (const r of rows) {
    const def = OBJECTIVE_DEFS[r.kind];
    await q.query(
      `insert into player_objective
         (objective_id, world_id, player_id, kind, period, period_key, title, target, reward_seconds)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict do nothing`,
      [uuid(), args.worldId, args.playerId, r.kind, r.period, r.period_key, def.title, def.target, r.reward]);
  }
}

export async function listObjectives(playerId: string, q: Queryable = mmoDb()): Promise<ObjectiveRow[]> {
  return (await q.query<ObjectiveRow>(
    `select * from player_objective where player_id = $1
      order by period, period_key, created_at`, [playerId])).rows;
}

/** Progress bump for a proven act; only current-period active rows move. */
export async function bumpObjectiveProgress(q: Queryable, args: {
  playerId: string; kind: ObjectiveKind; now?: Date;
}): Promise<number> {
  const keys = objectivePeriodKeys(args.now ?? new Date());
  const { rowCount } = await q.query(
    `update player_objective
        set progress = least(progress + 1, target)
      where player_id = $1 and kind = $2 and status = 'active'
        and ((period = 'daily' and period_key = $3) or (period = 'weekly' and period_key = $4))`,
    [args.playerId, args.kind, keys.daily, keys.weekly]);
  return rowCount ?? 0;
}

/**
 * Claim a completed objective: marks it claimed and grants the reward as
 * earned shield seconds under an effect-keyed receipt, atomically in tx.
 */
export async function claimObjectiveTx(tx: PoolClient, args: {
  objectiveId: string; playerId: string;
}): Promise<{ rewardSeconds: number } | { error: string }> {
  const { rows } = await tx.query<ObjectiveRow>(
    `select * from player_objective where objective_id = $1 for update`, [args.objectiveId]);
  const obj = rows[0];
  if (!obj || obj.player_id !== args.playerId) return { error: 'NOT_FOUND' };
  if (obj.status !== 'active') return { error: 'NOT_ACTIVE' };
  if (obj.progress < obj.target) return { error: 'INCOMPLETE' };
  await tx.query(
    `update player_objective set status = 'claimed', claimed_at = clock_timestamp()
      where objective_id = $1`, [obj.objective_id]);
  await grantShieldSeconds(tx, {
    playerId: args.playerId, kind: 'earned', seconds: obj.reward_seconds,
    effectKey: `objective:${obj.objective_id}`,
  });
  return { rewardSeconds: obj.reward_seconds };
}

// ---------------------------------------------------------------------------
// PW34: allied Engineer capture consent.
// ---------------------------------------------------------------------------

export interface EngineerConsentRow {
  request_id: string; world_id: string; region_id: string;
  requester_id: string; owner_id: string;
  engineer_id: string; building_id: string;
  engineer_sim_id: number | null; building_sim_id: number | null;
  state: 'pending' | 'accepted' | 'declined' | 'cancelled' | 'expired' | 'consumed' | 'invalidated';
  created_at: Date; decided_at: Date | null; consumed_at: Date | null;
}

export async function engineerConsentCreate(tx: PoolClient, args: {
  requestId: string; worldId: string; regionId: string;
  requesterId: string; ownerId: string;
  engineerId: string; buildingId: string;
  engineerSimId: number; buildingSimId: number;
}): Promise<EngineerConsentRow> {
  const { rows } = await tx.query<EngineerConsentRow>(
    `insert into engineer_consent
       (request_id, world_id, region_id, requester_id, owner_id,
        engineer_id, building_id, engineer_sim_id, building_sim_id)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     returning *`,
    [args.requestId, args.worldId, args.regionId, args.requesterId, args.ownerId,
     args.engineerId, args.buildingId, args.engineerSimId, args.buildingSimId]);
  return rows[0];
}

export async function engineerConsentById(requestId: string): Promise<EngineerConsentRow | undefined> {
  return mmoOne<EngineerConsentRow>(
    `select * from engineer_consent where request_id = $1`, [requestId]);
}

/** Pending request for the same engineer/building pair AND owner, if one exists.
 *  The owner is part of the dedupe key: a building that changed hands must not
 *  inherit a pending request bound to its previous owner. */
export async function engineerConsentPendingFor(tx: PoolClient, args: {
  regionId: string; requesterId: string; ownerId: string; engineerId: string; buildingId: string;
}): Promise<EngineerConsentRow | undefined> {
  const { rows } = await tx.query<EngineerConsentRow>(
    `select * from engineer_consent
      where region_id = $1 and requester_id = $2 and owner_id = $3
        and engineer_id = $4 and building_id = $5
        and state = 'pending'
      order by created_at limit 1 for update`,
    [args.regionId, args.requesterId, args.ownerId, args.engineerId, args.buildingId]);
  return rows[0];
}

/** Irreversibly invalidate every live consent in a region touching these
 *  players — used when alliance membership changes so a break (even one later
 *  reversed) kills pending and accepted grants alike. */
export async function engineerConsentInvalidateForPlayers(tx: PoolClient, args: {
  regionId: string; playerIds: string[];
}): Promise<EngineerConsentRow[]> {
  if (!args.playerIds.length) return [];
  const { rows } = await tx.query<EngineerConsentRow>(
    `update engineer_consent
        set state = 'invalidated', decided_at = clock_timestamp()
      where region_id = $1 and state in ('pending', 'accepted')
        and (requester_id = any($2::uuid[]) or owner_id = any($2::uuid[]))
      returning *`,
    [args.regionId, args.playerIds]);
  return rows;
}

/** Owner decision; only a still-pending row transitions, so double-decisions conflict. */
export async function engineerConsentDecide(tx: PoolClient, args: {
  requestId: string; ownerId: string; decision: 'accept' | 'decline';
}): Promise<EngineerConsentRow | undefined> {
  const state = args.decision === 'accept' ? 'accepted' : 'declined';
  const { rows } = await tx.query<EngineerConsentRow>(
    `update engineer_consent
        set state = $3, decided_at = clock_timestamp()
      where request_id = $1 and owner_id = $2 and state = 'pending'
      returning *`,
    [args.requestId, args.ownerId, state]);
  return rows[0];
}

/** Requester withdraws a still-pending request. */
export async function engineerConsentCancel(tx: PoolClient, args: {
  requestId: string; requesterId: string;
}): Promise<EngineerConsentRow | undefined> {
  const { rows } = await tx.query<EngineerConsentRow>(
    `update engineer_consent
        set state = 'cancelled', decided_at = clock_timestamp()
      where request_id = $1 and requester_id = $2 and state = 'pending'
      returning *`,
    [args.requestId, args.requesterId]);
  return rows[0];
}

/** The sim recorded the capture: the accepted grant is spent. */
export async function engineerConsentConsume(requestId: string, tx?: PoolClient): Promise<void> {
  const q = tx ?? mmoDb();
  await q.query(
    `update engineer_consent set state = 'consumed', consumed_at = clock_timestamp()
      where request_id = $1 and state = 'accepted'`, [requestId]);
}

/** Accepted grants whose sim entities no longer satisfy the request. */
export async function engineerConsentInvalidate(requestId: string, tx?: PoolClient): Promise<void> {
  const q = tx ?? mmoDb();
  await q.query(
    `update engineer_consent set state = 'invalidated', decided_at = clock_timestamp()
      where request_id = $1 and state in ('pending', 'accepted')`, [requestId]);
}
