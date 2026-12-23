// ADR 015: durable state for the Stellar wallet bridge. Every transition is a
// guarded UPDATE (`where state = <expected>`), so redelivery, replay and racing
// workers resolve to no-ops instead of double effects.
import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { mmoOne, mmoQuery, mmoTransaction } from '../db.js';
import { STROOPS_PER_TOKEN } from './gateway.js';

type Queryable = Pick<PoolClient, 'query'>;

export type ExportState = 'PENDING_DEBIT' | 'REJECTED' | 'DEBITED' | 'SUBMITTING' | 'COMPLETED' | 'PAYOUT_FAILED';
export type ImportState = 'UNMATCHED' | 'CONFIRMED' | 'CLAIMING' | 'CREDITED';

export interface WalletLinkRow { link_id: string; player_id: string; address: string; linked_at: Date }
export interface ExportRow {
  export_id: string; world_id: string; region_id: string; player_id: string; address: string;
  credits: string; tokens: string; state: ExportState; reason: string | null;
  tx_hash: string | null; tx_xdr: string | null; tx_max_time: string | null; attempts: number;
  created_at: Date; updated_at: Date;
}
export interface ImportRow {
  import_id: string; source: 'chain' | 'refund'; player_id: string | null; from_address: string | null;
  tokens: string; credits: string; tx_hash: string | null; op_id: string | null;
  refund_export_id: string | null; state: ImportState; region_id: string | null; created_at: Date;
}

/** Exports whose debit or payout is still in flight: they pin the linked wallet. */
export const EXPORT_IN_FLIGHT: ExportState[] = ['PENDING_DEBIT', 'DEBITED', 'SUBMITTING'];

// ---------------------------------------------------------------------------
// Wallet links
// ---------------------------------------------------------------------------

export async function activeWalletLink(playerId: string, q: Queryable | null = null): Promise<WalletLinkRow | undefined> {
  const sql = 'select link_id, player_id, address, linked_at from wallet_link where player_id = $1 and unlinked_at is null';
  if (q) return (await q.query<WalletLinkRow>(sql, [playerId])).rows[0];
  return mmoOne<WalletLinkRow>(sql, [playerId]);
}

/** The player an address was linked to at `at` (imports match on the link in force). */
export async function playerForAddressAt(q: Queryable, address: string, at: Date): Promise<string | undefined> {
  const { rows } = await q.query<{ player_id: string }>(
    `select player_id from wallet_link
      where address = $1 and linked_at <= $2 and (unlinked_at is null or unlinked_at > $2)
      order by linked_at desc limit 1`, [address, at]);
  return rows[0]?.player_id;
}

export async function exportsInFlight(q: Queryable, playerId: string): Promise<number> {
  const { rows } = await q.query<{ n: string }>(
    `select count(*)::text as n from bridge_export where player_id = $1 and state = any($2)`,
    [playerId, EXPORT_IN_FLIGHT]);
  return Number(rows[0]?.n ?? 0);
}

export async function createChallenge(args: {
  playerId: string; address: string; message: string; expiresAt: Date;
}): Promise<string> {
  const challengeId = randomUUID();
  // Only the newest challenge per player is live; older ones are void.
  await mmoTransaction(async tx => {
    await tx.query(
      `update wallet_challenge set consumed_at = clock_timestamp() where player_id = $1 and consumed_at is null`,
      [args.playerId]);
    await tx.query(
      `insert into wallet_challenge (challenge_id, player_id, address, message, expires_at) values ($1,$2,$3,$4,$5)`,
      [challengeId, args.playerId, args.address, args.message, args.expiresAt]);
  });
  return challengeId;
}

export type LinkOutcome =
  | { ok: true; link: WalletLinkRow }
  | { ok: false; reason: 'NO_CHALLENGE' | 'CHALLENGE_EXPIRED' | 'BAD_SIGNATURE' | 'ADDRESS_IN_USE' | 'EXPORTS_IN_FLIGHT' | 'SCREENED' };

/**
 * Consume a challenge and link its address. `verify` checks the signature and
 * `screen` the address; both run before anything is written, and the challenge
 * is consumed even on a bad signature so it cannot be brute-forced.
 */
export async function consumeChallengeAndLink(args: {
  playerId: string; challengeId: string;
  verify: (address: string, message: string) => boolean;
  screen: (address: string) => Promise<boolean>;
}): Promise<LinkOutcome> {
  return mmoTransaction(async tx => {
    const { rows } = await tx.query<{ address: string; message: string; expires_at: Date; consumed_at: Date | null }>(
      `select address, message, expires_at, consumed_at from wallet_challenge
        where challenge_id = $1 and player_id = $2 for update`, [args.challengeId, args.playerId]);
    const ch = rows[0];
    if (!ch || ch.consumed_at) return { ok: false, reason: 'NO_CHALLENGE' } as const;
    await tx.query('update wallet_challenge set consumed_at = clock_timestamp() where challenge_id = $1', [args.challengeId]);
    if (ch.expires_at.getTime() < Date.now()) return { ok: false, reason: 'CHALLENGE_EXPIRED' } as const;
    if (!args.verify(ch.address, ch.message)) return { ok: false, reason: 'BAD_SIGNATURE' } as const;
    if (!(await args.screen(ch.address))) return { ok: false, reason: 'SCREENED' } as const;
    if (await exportsInFlight(tx, args.playerId)) return { ok: false, reason: 'EXPORTS_IN_FLIGHT' } as const;
    const other = await tx.query<{ player_id: string }>(
      'select player_id from wallet_link where address = $1 and unlinked_at is null for update', [ch.address]);
    if (other.rows.length && other.rows[0].player_id !== args.playerId) return { ok: false, reason: 'ADDRESS_IN_USE' } as const;
    const current = await activeWalletLink(args.playerId, tx);
    if (current?.address === ch.address) return { ok: true, link: current } as const;
    if (current) {
      await tx.query(`update wallet_link set unlinked_at = clock_timestamp(), unlink_reason = 'relinked' where link_id = $1`, [current.link_id]);
    }
    const ins = await tx.query<WalletLinkRow>(
      `insert into wallet_link (link_id, player_id, address) values ($1,$2,$3)
       returning link_id, player_id, address, linked_at`, [randomUUID(), args.playerId, ch.address]);
    return { ok: true, link: ins.rows[0] } as const;
  });
}

export async function unlinkWallet(playerId: string, reason: string): Promise<'UNLINKED' | 'NOT_LINKED' | 'EXPORTS_IN_FLIGHT'> {
  return mmoTransaction(async tx => {
    const link = await activeWalletLink(playerId, tx);
    if (!link) return 'NOT_LINKED';
    if (await exportsInFlight(tx, playerId)) return 'EXPORTS_IN_FLIGHT';
    await tx.query('update wallet_link set unlinked_at = clock_timestamp(), unlink_reason = $2 where link_id = $1', [link.link_id, reason]);
    return 'UNLINKED';
  });
}

// ---------------------------------------------------------------------------
// Export intake (world handler, inside the journal transaction)
// ---------------------------------------------------------------------------

export async function exportedSince(q: Queryable, scope: { playerId?: string; worldId?: string }, since: Date): Promise<number> {
  const [col, id] = scope.playerId ? ['player_id', scope.playerId] : ['world_id', scope.worldId];
  const { rows } = await q.query<{ n: string | null }>(
    `select coalesce(sum(credits), 0)::text as n from bridge_export
      where ${col} = $1 and created_at >= $2 and state <> 'REJECTED'`, [id, since]);
  return Number(rows[0]?.n ?? 0);
}

/** Credits already promised to undecided debits in this region (not yet applied by the sim). */
export async function pendingDebits(q: Queryable, playerId: string, regionId: string): Promise<number> {
  const { rows } = await q.query<{ n: string | null }>(
    `select coalesce(sum(credits), 0)::text as n from bridge_export
      where player_id = $1 and region_id = $2 and state = 'PENDING_DEBIT'`, [playerId, regionId]);
  return Number(rows[0]?.n ?? 0);
}

export async function bridgePaused(q: Queryable): Promise<boolean> {
  const { rows } = await q.query<{ value: { paused?: boolean } }>(`select value from bridge_state where key = 'paused'`);
  return rows[0]?.value?.paused === true;
}

export async function setBridgeState(q: Queryable, key: string, value: unknown): Promise<void> {
  await q.query(
    `insert into bridge_state (key, value) values ($1, $2)
     on conflict (key) do update set value = excluded.value, updated_at = clock_timestamp()`,
    [key, JSON.stringify(value)]);
}

export async function getBridgeState<T>(key: string): Promise<T | undefined> {
  return (await mmoOne<{ value: T }>('select value from bridge_state where key = $1', [key]))?.value;
}

// ---------------------------------------------------------------------------
// Sim receipts (region runner drain)
// ---------------------------------------------------------------------------

/**
 * Record the sim's decision on one bridge command. Guarded on the pre-receipt
 * state, so a replayed receipt (snapshot + journal replay regenerates it
 * deterministically) changes nothing the second time.
 */
export async function applyBridgeReceipt(q: Queryable, ev: { kind: 'debit' | 'credit'; ref: string; ok: boolean }): Promise<boolean> {
  if (ev.kind === 'debit') {
    const r = await q.query(
      `update bridge_export
          set state = $2, reason = $3, debited_at = case when $2 = 'DEBITED' then clock_timestamp() end,
              updated_at = clock_timestamp()
        where export_id = $1 and state = 'PENDING_DEBIT'`,
      [ev.ref, ev.ok ? 'DEBITED' : 'REJECTED', ev.ok ? null : 'INSUFFICIENT_CREDITS']);
    await q.query(
      `update economy_operation set runner_applied_at = clock_timestamp(), applied_result = $2
        where operation_id = $1 and runner_applied_at is null`,
      [ev.ref, JSON.stringify({ debited: ev.ok })]);
    return (r.rowCount ?? 0) > 0;
  }
  // A credit can only fail if the claiming player left the region between the
  // claim and the tick: hand the import back so it can be claimed elsewhere.
  const r = await q.query(
    ev.ok
      ? `update bridge_import set state = 'CREDITED', credited_at = clock_timestamp() where import_id = $1 and state = 'CLAIMING'`
      : `update bridge_import set state = 'CONFIRMED', region_id = null, claimed_at = null where import_id = $1 and state = 'CLAIMING'`,
    [ev.ref]);
  await q.query(
    `update economy_operation set runner_applied_at = clock_timestamp(), applied_result = $2
      where operation_id = $1 and runner_applied_at is null`,
    [ev.ref, JSON.stringify({ credited: ev.ok })]);
  return (r.rowCount ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// Payout worker
// ---------------------------------------------------------------------------

/**
 * Up to `limit` exports needing payout work, least recently touched first.
 * Not locked: network calls happen outside any transaction, and every
 * transition below is guarded on the expected state instead.
 */
export async function listPayoutWork(limit: number): Promise<ExportRow[]> {
  return mmoQuery<ExportRow>(
    `select * from bridge_export where state in ('DEBITED', 'SUBMITTING')
      order by updated_at limit $1`, [limit]);
}

/** Claim the right to submit: false if another worker already did (then do not submit). */
export async function markSubmitting(tx: Queryable, exportId: string, tx_: { hash: string; xdr: string; maxTime: number }): Promise<boolean> {
  const r = await tx.query(
    `update bridge_export set state = 'SUBMITTING', tx_hash = $2, tx_xdr = $3, tx_max_time = $4,
            attempts = attempts + 1, reason = null, updated_at = clock_timestamp()
      where export_id = $1 and state = 'DEBITED'`,
    [exportId, tx_.hash, tx_.xdr, String(tx_.maxTime)]);
  return (r.rowCount ?? 0) > 0;
}

export async function markCompleted(tx: Queryable, exportId: string): Promise<void> {
  await tx.query(
    `update bridge_export set state = 'COMPLETED', completed_at = clock_timestamp(), updated_at = clock_timestamp()
      where export_id = $1 and state = 'SUBMITTING'`, [exportId]);
}

/** The signed transaction can never land (expired or failed transiently): build a new one. */
export async function resetToDebited(tx: Queryable, exportId: string, reason: string): Promise<void> {
  await tx.query(
    `update bridge_export set state = 'DEBITED', tx_hash = null, tx_xdr = null, tx_max_time = null,
            reason = $2, updated_at = clock_timestamp()
      where export_id = $1 and state = 'SUBMITTING'`, [exportId, reason]);
}

/** Touch a row the worker is deliberately leaving alone (rotates the queue). */
export async function touchExport(tx: Queryable, exportId: string, reason: string): Promise<void> {
  await tx.query(`update bridge_export set reason = $2, updated_at = clock_timestamp() where export_id = $1`, [exportId, reason]);
}

/**
 * Permanent payout failure: the sim already debited, so the value comes back
 * as a claimable in-game refund. Exactly once (refund_export_id is unique).
 * Only legal from DEBITED (nothing signed) or SUBMITTING after the lookup
 * proved the transaction failed or can never land.
 */
export async function failWithRefund(tx: Queryable, row: ExportRow, reason: string): Promise<void> {
  const r = await tx.query(
    `update bridge_export set state = 'PAYOUT_FAILED', reason = $2, updated_at = clock_timestamp()
      where export_id = $1 and state in ('DEBITED', 'SUBMITTING')`, [row.export_id, reason]);
  if (!r.rowCount) return;
  await tx.query(
    `insert into bridge_import (import_id, source, player_id, tokens, credits, refund_export_id, state)
     values ($1, 'refund', $2, $3, $4, $5, 'CONFIRMED') on conflict (refund_export_id) do nothing`,
    [randomUUID(), row.player_id, row.tokens, row.credits, row.export_id]);
}

// ---------------------------------------------------------------------------
// Import watcher
// ---------------------------------------------------------------------------

/**
 * Record observed burns and advance the cursor in one transaction. Each op id
 * is unique, so re-reading a page after a crash inserts nothing twice.
 */
export async function recordIssuerPayments(args: {
  payments: { opId: string; pagingToken: string; txHash: string; from: string; stroops: bigint; at: Date }[];
  creditsPerToken: number;
}): Promise<{ confirmed: number; unmatched: number }> {
  let confirmed = 0, unmatched = 0;
  if (!args.payments.length) return { confirmed, unmatched };
  await mmoTransaction(async tx => {
    for (const p of args.payments) {
      if (p.stroops <= 0n) continue;
      // Whole tokens are credited; a fractional remainder is burned dust. A
      // sub-token burn is recorded UNMATCHED so reconciliation still sees it.
      const tokens = p.stroops / STROOPS_PER_TOKEN;
      const playerId = tokens > 0n ? await playerForAddressAt(tx, p.from, p.at) : undefined;
      const r = await tx.query(
        `insert into bridge_import (import_id, source, player_id, from_address, tokens, credits, stroops, tx_hash, op_id, state)
         values ($1, 'chain', $2, $3, $4, $5, $6, $7, $8, $9) on conflict (op_id) where source = 'chain' do nothing`,
        [randomUUID(), playerId ?? null, p.from, tokens.toString(), (tokens * BigInt(args.creditsPerToken)).toString(),
         p.stroops.toString(), p.txHash, p.opId, playerId ? 'CONFIRMED' : 'UNMATCHED']);
      if (r.rowCount) { if (playerId) confirmed++; else unmatched++; }
    }
    await setBridgeState(tx, 'issuer_cursor', { cursor: args.payments[args.payments.length - 1].pagingToken });
  });
  return { confirmed, unmatched };
}

// ---------------------------------------------------------------------------
// Reconciliation and status
// ---------------------------------------------------------------------------

/** Stroops the ledger says should be outside platform accounts (paid out minus burned). */
export async function expectedCirculation(): Promise<bigint> {
  const row = await mmoOne<{ out: string; back: string }>(
    `select (select coalesce(sum(tokens), 0) from bridge_export where state = 'COMPLETED')::text as out,
            (select coalesce(sum(stroops), 0) from bridge_import where source = 'chain')::text as back`);
  return BigInt(row?.out ?? '0') * STROOPS_PER_TOKEN - BigInt(row?.back ?? '0');
}

export interface WalletStatus {
  link: { address: string; linkedAt: string } | null;
  exports: { exportId: string; credits: number; tokens: number; state: ExportState; reason: string | null; txHash: string | null; createdAt: string }[];
  claimable: { importId: string; source: 'chain' | 'refund'; credits: number; tokens: number; createdAt: string }[];
}

export async function walletStatus(playerId: string): Promise<WalletStatus> {
  const [link, exports, claimable] = await Promise.all([
    activeWalletLink(playerId),
    mmoQuery<ExportRow>(`select * from bridge_export where player_id = $1 order by created_at desc limit 50`, [playerId]),
    mmoQuery<ImportRow>(`select * from bridge_import where player_id = $1 and state = 'CONFIRMED' order by created_at`, [playerId]),
  ]);
  return {
    link: link ? { address: link.address, linkedAt: link.linked_at.toISOString() } : null,
    exports: exports.map(e => ({
      exportId: e.export_id, credits: Number(e.credits), tokens: Number(e.tokens), state: e.state,
      reason: e.reason, txHash: e.state === 'COMPLETED' ? e.tx_hash : null, createdAt: e.created_at.toISOString(),
    })),
    claimable: claimable.map(i => ({
      importId: i.import_id, source: i.source, credits: Number(i.credits), tokens: Number(i.tokens), createdAt: i.created_at.toISOString(),
    })),
  };
}
