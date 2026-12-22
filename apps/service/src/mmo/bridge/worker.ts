// ADR 015: the bridge's background worker — payouts (game -> chain), the
// issuer-burn watcher (chain -> game) and supply reconciliation.
//
// Exactly-once payout (ADR 015 §5): a signed transaction's hash and maxTime are
// committed (SUBMITTING) BEFORE it is submitted. Afterwards only the ledger
// decides: found+successful -> COMPLETED; found+failed or never-landed past
// maxTime -> rebuild (transient) or refund (permanent). A refund is only ever
// written once the transaction provably cannot land, so no path pays twice and
// no path strands a debit.
import { createHash } from 'node:crypto';
import { mmoTransaction } from '../db.js';
import {
  PERMANENT_PAYOUT_CODES, STROOPS_PER_TOKEN,
  type AddressScreen, type StellarGateway,
} from './gateway.js';
import {
  bridgePaused, expectedCirculation, failWithRefund, getBridgeState, listPayoutWork,
  markCompleted, markSubmitting, recordIssuerPayments, resetToDebited, setBridgeState,
  touchExport, type ExportRow,
} from './store.js';
import { mmoQuery } from '../db.js';

export interface BridgeWorkerOptions {
  gateway: StellarGateway;
  screen: AddressScreen;
  creditsPerToken: number;
  txTimeoutSec: number;
  log: (event: string, data?: Record<string, unknown>) => void;
  /** Payout rows examined per tick. */
  batch?: number;
  /** Reconcile every N ticks (0 disables). */
  reconcileEvery?: number;
  /** Consecutive non-zero reconciliations before exports pause. */
  reconcileStrikes?: number;
  initialCursor?: string;
}

export const exportMemoHash = (exportId: string) => createHash('sha256').update(`comrade-bridge-export:${exportId}`).digest();

export class BridgeWorker {
  private timer?: ReturnType<typeof setInterval>;
  private busy = false;
  private ticks = 0;
  private strikes = 0;

  constructor(private readonly opts: BridgeWorkerOptions) {}

  start(pollMs: number): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, pollMs);
    this.timer.unref?.();
  }

  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = undefined; }

  /** One pass of every duty. Never throws: each duty logs and retries next tick. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await this.guard('payouts', () => this.processPayouts());
      await this.guard('imports', () => this.pollImports());
      const every = this.opts.reconcileEvery ?? 60;
      if (every > 0 && this.ticks++ % every === 0) await this.guard('reconcile', () => this.reconcile());
    } finally {
      this.busy = false;
    }
  }

  private async guard(duty: string, work: () => Promise<unknown>): Promise<void> {
    try { await work(); } catch (error) {
      this.opts.log('bridge-worker-error', { duty, error: String(error).slice(0, 300) });
    }
  }

  // -------------------------------------------------------------------------
  // Payouts
  // -------------------------------------------------------------------------

  async processPayouts(): Promise<void> {
    const rows = await listPayoutWork(this.opts.batch ?? 20);
    if (!rows.length) return;
    const paused = await mmoTransaction(tx => bridgePaused(tx));
    for (const row of rows) {
      if (row.state === 'SUBMITTING') await this.resolveSubmitting(row);
      else if (!paused) await this.startPayout(row);
    }
  }

  private async startPayout(row: ExportRow): Promise<void> {
    const { gateway, screen, log } = this.opts;
    const tokens = BigInt(row.tokens);
    if (!(await screen.allowed(row.address))) {
      await mmoTransaction(async tx => {
        await failWithRefund(tx, row, 'SCREENED');
        await tx.query(
          `update wallet_link set unlinked_at = clock_timestamp(), unlink_reason = 'screened'
            where address = $1 and unlinked_at is null`, [row.address]);
      });
      await gateway.revokeTrustline(row.address).catch(() => undefined);
      log('bridge-screened', { exportId: row.export_id });
      return;
    }
    const trust = await gateway.trustState(row.address);
    if (trust === 'no_account' || trust === 'none') {
      await mmoTransaction(tx => failWithRefund(tx, row, 'NO_TRUSTLINE'));
      log('bridge-refund', { exportId: row.export_id, reason: 'NO_TRUSTLINE' });
      return;
    }
    if (trust === 'unauthorized') {
      try {
        await gateway.authorizeTrustline(row.address);
        await mmoTransaction(tx => touchExport(tx, row.export_id, 'AUTHORIZING'));
      } catch (error) {
        await mmoTransaction(tx => failWithRefund(tx, row, 'TRUSTLINE_NOT_AUTHORIZED'));
        log('bridge-refund', { exportId: row.export_id, reason: 'TRUSTLINE_NOT_AUTHORIZED', error: String(error).slice(0, 200) });
      }
      return;
    }
    // The hot float bounds a key compromise; running dry pauses payouts, not the game.
    if (await gateway.distributionBalance() < tokens * STROOPS_PER_TOKEN) {
      await mmoTransaction(tx => touchExport(tx, row.export_id, 'FLOAT_LOW'));
      log('bridge-float-low', { exportId: row.export_id, tokens: row.tokens });
      return;
    }
    const maxTime = (await gateway.latestLedgerTime()) + this.opts.txTimeoutSec;
    const built = await gateway.buildPayment({ to: row.address, tokens, memoHash: exportMemoHash(row.export_id), maxTime });
    const won = await mmoTransaction(tx => markSubmitting(tx, row.export_id, { ...built, maxTime }));
    if (!won) return; // another worker owns this payout — never submit a second transaction
    await this.submit(row.export_id, built.xdr);
  }

  private async submit(exportId: string, xdr: string): Promise<void> {
    const outcome = await this.opts.gateway.submit(xdr);
    if (outcome.status === 'success') {
      await mmoTransaction(tx => markCompleted(tx, exportId));
      this.opts.log('bridge-paid', { exportId });
    } else if (outcome.status === 'failed') {
      // Stay SUBMITTING: the hash lookup decides once the ledger has spoken.
      await mmoTransaction(tx => touchExport(tx, exportId, outcome.code));
      this.opts.log('bridge-submit-failed', { exportId, code: outcome.code, permanent: outcome.permanent });
    }
  }

  private async resolveSubmitting(row: ExportRow): Promise<void> {
    const { gateway } = this.opts;
    if (!row.tx_hash || !row.tx_xdr || !row.tx_max_time) {
      await mmoTransaction(tx => resetToDebited(tx, row.export_id, 'MISSING_TX'));
      return;
    }
    const permanent = !!row.reason && PERMANENT_PAYOUT_CODES.has(row.reason);
    const found = await gateway.getTransaction(row.tx_hash);
    if (found.found) {
      if (found.successful) {
        await mmoTransaction(tx => markCompleted(tx, row.export_id));
        this.opts.log('bridge-paid', { exportId: row.export_id });
      } else if (permanent) {
        await mmoTransaction(tx => failWithRefund(tx, row, row.reason!));
        this.opts.log('bridge-refund', { exportId: row.export_id, reason: row.reason });
      } else {
        gateway.resetSequence();
        await mmoTransaction(tx => resetToDebited(tx, row.export_id, row.reason ?? 'TX_FAILED'));
      }
      return;
    }
    if (await gateway.latestLedgerTime() > Number(row.tx_max_time)) {
      // Past its timebounds the transaction can never be applied.
      gateway.resetSequence();
      if (permanent) {
        await mmoTransaction(tx => failWithRefund(tx, row, row.reason!));
        this.opts.log('bridge-refund', { exportId: row.export_id, reason: row.reason });
      } else {
        await mmoTransaction(tx => resetToDebited(tx, row.export_id, row.reason ?? 'TX_EXPIRED'));
      }
      return;
    }
    // Still valid and not on the ledger (e.g. crash between commit and submit):
    // resubmitting the identical signed transaction is idempotent by hash.
    await this.submit(row.export_id, row.tx_xdr);
  }

  // -------------------------------------------------------------------------
  // Imports (burns into the issuer)
  // -------------------------------------------------------------------------

  async pollImports(maxPages = 5): Promise<void> {
    for (let page = 0; page < maxPages; page++) {
      const state = await getBridgeState<{ cursor: string }>('issuer_cursor');
      const cursor = state?.cursor ?? this.opts.initialCursor ?? '0';
      const payments = await this.opts.gateway.issuerPayments(cursor, 100);
      if (!payments.length) return;
      const { confirmed, unmatched } = await recordIssuerPayments({ payments, creditsPerToken: this.opts.creditsPerToken });
      if (confirmed || unmatched) this.opts.log('bridge-imports', { confirmed, unmatched });
      if (unmatched) this.opts.log('bridge-unmatched-burn', { count: unmatched });
      if (payments.length < 100) return;
    }
  }

  // -------------------------------------------------------------------------
  // Reconciliation (ADR 015 §11)
  // -------------------------------------------------------------------------

  async reconcile(): Promise<{ expected: bigint; actual: bigint; paused: boolean } | undefined> {
    // In-flight payouts may already be on the ledger; judge only a settled book.
    const inflight = await mmoQuery<{ n: string }>(`select count(*)::text as n from bridge_export where state = 'SUBMITTING'`);
    if (Number(inflight[0]?.n ?? 0) > 0) return undefined;
    const [expected, supply, float] = await Promise.all([
      expectedCirculation(), this.opts.gateway.outstandingSupply(), this.opts.gateway.distributionBalance(),
    ]);
    const actual = supply - float;
    const diff = actual - expected;
    this.strikes = diff === 0n ? 0 : this.strikes + 1;
    const limit = this.opts.reconcileStrikes ?? 3;
    let paused = false;
    await mmoTransaction(async tx => {
      await setBridgeState(tx, 'reconcile', {
        atMs: Date.now(), expected: expected.toString(), actual: actual.toString(), diff: diff.toString(), strikes: this.strikes,
      });
      if (this.strikes >= limit) {
        await setBridgeState(tx, 'paused', { paused: true, reason: 'RECONCILE_MISMATCH', diff: diff.toString() });
        paused = true;
      }
    });
    this.opts.log('bridge-reconcile', { expected: expected.toString(), actual: actual.toString(), diff: diff.toString(), paused });
    return { expected, actual, paused };
  }
}
