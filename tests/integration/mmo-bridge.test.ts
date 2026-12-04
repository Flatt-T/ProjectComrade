// ADR 015 integration tests: the Stellar wallet bridge end to end against REAL
// PostgreSQL and the REAL region runner, with an in-memory Stellar ledger
// standing in for Horizon. Requires MMO_TEST_DATABASE_URL (disposable database).
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { closeMmoDatabase, mmoOne, mmoQuery, resetMmoDatabase } from '../../apps/service/src/mmo/db.js';
import { releaseRegionLease } from '../../apps/service/src/mmo/store.js';
import { submitCommand, journalTail } from '../../apps/service/src/mmo/commands.js';
import { RegionRunner } from '../../apps/service/src/mmo/runner.js';
import { createWorldHandler } from '../../apps/service/src/mmo/world.js';
import { seedFixtureWorld, type FixtureWorld } from '../../apps/service/src/mmo/fixture.js';
import { PERSISTENT_RULES_V1, type MmoCommandMessage, type MmoWorldAction } from '../../packages/contracts/src/index.js';
import { encodeStellarAddress } from '../../apps/service/src/mmo/bridge/strkey.js';
import { sep53Digest } from '../../apps/service/src/mmo/bridge/sep53.js';
import { resetBridgeConfigForTests, bridgeConfig } from '../../apps/service/src/mmo/bridge/config.js';
import { finishWalletLink, setAddressScreen, startWalletLink } from '../../apps/service/src/mmo/bridge/index.js';
import { unlinkWallet, walletStatus } from '../../apps/service/src/mmo/bridge/store.js';
import { BridgeWorker } from '../../apps/service/src/mmo/bridge/worker.js';
import {
  PERMANENT_PAYOUT_CODES, STROOPS_PER_TOKEN,
  type IssuerPayment, type StellarGateway, type SubmitOutcome, type TrustState, type TxLookup,
} from '../../apps/service/src/mmo/bridge/gateway.js';

const DB_URL = process.env.MMO_TEST_DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;
const IT_TIMEOUT = 30_000;
const TICK_MS = 5;
const RATE = PERSISTENT_RULES_V1.bridge?.creditsPerToken ?? 100;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function waitFor(predicate: () => Promise<boolean> | boolean, timeoutMs = 15000, stepMs = 25): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(stepMs);
  }
  throw new Error('waitFor timed out');
}

function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x as string, 'base64url');
  return { address: encodeStellarAddress(raw), sign: (m: string) => sign(null, sep53Digest(m), privateKey).toString('base64') };
}

/** In-memory ledger: just enough Stellar semantics to exercise every worker path. */
class FakeLedger implements StellarGateway {
  ledgerTime = 1_000_000;
  float = 1_000_000n * STROOPS_PER_TOKEN;
  trust = new Map<string, TrustState>();
  balances = new Map<string, bigint>();
  txs = new Map<string, { to: string; tokens: bigint; maxTime: number }>();
  applied = new Map<string, boolean>();
  /** Next submit result override; 'drop' simulates a lost submission (crash/timeout). */
  nextSubmit: 'drop' | { code: string } | undefined;
  burns: IssuerPayment[] = [];
  submits = 0;
  private seq = 0;

  async trustState(a: string) { return this.trust.get(a) ?? 'none'; }
  async authorizeTrustline(a: string) { this.trust.set(a, 'authorized'); }
  async revokeTrustline(a: string) { if (this.trust.has(a)) this.trust.set(a, 'unauthorized'); }
  async buildPayment(args: { to: string; tokens: bigint; memoHash: Buffer; maxTime: number }) {
    const hash = createHash('sha256').update(`${++this.seq}:${args.to}:${args.tokens}`).digest('hex');
    this.txs.set(hash, { to: args.to, tokens: args.tokens, maxTime: args.maxTime });
    return { hash, xdr: hash };
  }
  async submit(xdr: string): Promise<SubmitOutcome> {
    this.submits++;
    const tx = this.txs.get(xdr)!;
    const override = this.nextSubmit; this.nextSubmit = undefined;
    if (override === 'drop') return { status: 'pending' };
    if (this.applied.has(xdr)) return { status: 'failed', permanent: false, code: 'tx_bad_seq' }; // hash already used
    if (this.ledgerTime > tx.maxTime) return { status: 'failed', permanent: false, code: 'tx_too_late' };
    if (override) { this.applied.set(xdr, false); return { status: 'failed', permanent: PERMANENT_PAYOUT_CODES.has(override.code), code: override.code }; }
    const stroops = tx.tokens * STROOPS_PER_TOKEN;
    this.float -= stroops;
    this.balances.set(tx.to, (this.balances.get(tx.to) ?? 0n) + stroops);
    this.applied.set(xdr, true);
    return { status: 'success' };
  }
  resetSequence() { /* no sequence model */ }
  async getTransaction(hash: string): Promise<TxLookup> {
    return this.applied.has(hash) ? { found: true, successful: this.applied.get(hash)! } : { found: false };
  }
  async latestLedgerTime() { return this.ledgerTime; }
  async issuerPayments(cursor: string) {
    return this.burns.filter(b => BigInt(b.pagingToken) > BigInt(cursor || '0'));
  }
  async distributionBalance() { return this.float; }
  async outstandingSupply() {
    let total = this.float;
    for (const v of this.balances.values()) total += v;
    return total;
  }
  /** A player sends tokens back to the issuer (burn). */
  burn(from: string, stroops: bigint) {
    this.balances.set(from, (this.balances.get(from) ?? 0n) - stroops);
    const n = this.burns.length + 1;
    this.burns.push({ opId: `op-${n}`, pagingToken: String(n), txHash: `burn-${n}`, from, stroops, at: new Date() });
  }
}

interface Ctx { fx: FixtureWorld; runner: RegionRunner; ledger: FakeLedger; worker: BridgeWorker }

async function worldAction(ctx: Ctx, playerId: string, action: MmoWorldAction): Promise<{ accepted: boolean; reason?: string; [k: string]: unknown }> {
  const fence = { workerId: ctx.fx.workerId, epoch: ctx.runner.authorityEpoch! };
  const commandId = randomUUID();
  const rawMessage: MmoCommandMessage = {
    protocol: 'comrade.mmo.v1', type: 'command', commandId,
    regionId: ctx.fx.regionId, seenEpoch: fence.epoch, lastSeenEventSeq: '0',
    action: action as MmoCommandMessage['action'],
  };
  for (let attempt = 0; attempt < 30; attempt++) {
    const tail = await journalTail(ctx.fx.regionId);
    try { await submitCommand({ playerId, rawMessage, fence, tick: tail ? BigInt(tail.tick) : 0n }); break; } catch (error) {
      if (attempt === 29) throw error;
      await sleep(20);
    }
  }
  let result: { accepted?: boolean } | undefined;
  await waitFor(async () => {
    const ev = await mmoOne<{ application_result: unknown }>(
      `select application_result from region_event where region_id = $1 and payload->>'commandId' = $2 and applied_at is not null`,
      [ctx.fx.regionId, commandId]);
    result = (ev?.application_result ?? undefined) as typeof result;
    return result !== undefined;
  });
  return result as { accepted: boolean; reason?: string };
}

const exportState = async (id: string) =>
  (await mmoOne<{ state: string; reason: string | null }>('select state, reason from bridge_export where export_id = $1', [id]));

describeDb('mmo stellar wallet bridge (real PostgreSQL + runner)', () => {
  let ctx: Ctx;
  const wallets: ReturnType<typeof keypair>[] = [];
  const p = (i: number) => ctx.fx.players[i].playerId;
  const credits = (slot: number) => ctx.runner.currentGame!.players[slot].credits;

  async function link(i: number) {
    const config = bridgeConfig()!;
    const started = await startWalletLink(config, p(i), wallets[i].address);
    if (!started.ok) throw new Error(started.reason);
    const linked = await finishWalletLink(config, p(i), started.challengeId, wallets[i].sign(started.message));
    if (!linked.ok) throw new Error(linked.reason);
    // Skip the post-link export cooldown for the tests that are not about it.
    await mmoQuery(`update wallet_link set linked_at = linked_at - interval '2 days' where player_id = $1 and unlinked_at is null`, [p(i)]);
    ctx.ledger.trust.set(wallets[i].address, 'authorized');
  }

  async function exportCredits(i: number, amount: number) {
    const exportId = randomUUID();
    const r = await worldAction(ctx, p(i), { t: 'bridgeExport', exportId, credits: amount });
    return { exportId, r };
  }

  beforeAll(async () => {
    process.env.MMO_DATABASE_URL = DB_URL;
    process.env.MMO_STELLAR_BRIDGE = '1';
    process.env.STELLAR_ISSUER = keypair().address;
    process.env.STELLAR_DISTRIBUTION_SECRET = 'S' + 'A'.repeat(55);
    resetBridgeConfigForTests();
    setAddressScreen(undefined);
    await resetMmoDatabase();
    const fx = await seedFixtureWorld({ leaseMs: 300_000, playerCount: 3, mapId: 'td-tiberium-gardens' });
    await releaseRegionLease(fx.regionId, fx.workerId);
    const runner = new RegionRunner({
      regionId: fx.regionId, workerId: fx.workerId, leaseMs: 60_000, tickMs: TICK_MS, pollMs: 20,
      worldHandler: createWorldHandler(PERSISTENT_RULES_V1), log: () => undefined,
    });
    await runner.start();
    const ledger = new FakeLedger();
    const worker = new BridgeWorker({ gateway: ledger, screen: { allowed: async () => true }, creditsPerToken: RATE, txTimeoutSec: 120, log: () => undefined, reconcileEvery: 0 });
    ctx = { fx, runner, ledger, worker };
    for (let i = 0; i < 3; i++) wallets.push(keypair());
    await waitFor(() => ctx.runner.currentGame!.players.length >= 3);
    for (const pl of ctx.runner.currentGame!.players) { pl.stats.harvested = 1_000_000_000; pl.credits = 200_000; }
  }, 60_000);

  afterAll(async () => {
    await ctx?.runner.stop().catch(() => undefined);
    await closeMmoDatabase();
    delete process.env.MMO_STELLAR_BRIDGE;
    resetBridgeConfigForTests();
  });

  it('links a wallet only with a valid SEP-53 signature, one player per address', async () => {
    const config = bridgeConfig()!;
    const started = await startWalletLink(config, p(0), wallets[0].address);
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const forged = await finishWalletLink(config, p(0), started.challengeId, wallets[1].sign(started.message));
    expect(forged).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
    // A consumed challenge cannot be retried, even with the right signature.
    expect(await finishWalletLink(config, p(0), started.challengeId, wallets[0].sign(started.message))).toEqual({ ok: false, reason: 'NO_CHALLENGE' });

    await link(0);
    const stolen = await startWalletLink(config, p(1), wallets[0].address);
    if (!stolen.ok) throw new Error('challenge');
    expect(await finishWalletLink(config, p(1), stolen.challengeId, wallets[0].sign(stolen.message))).toEqual({ ok: false, reason: 'ADDRESS_IN_USE' });
    expect((await walletStatus(p(0))).link?.address).toBe(wallets[0].address);
  }, IT_TIMEOUT);

  it('enforces the link cooldown, whole tokens and the minimum', async () => {
    await link(1);
    await mmoQuery(`update wallet_link set linked_at = now() where player_id = $1 and unlinked_at is null`, [p(1)]);
    expect((await exportCredits(1, 5_000)).r.reason).toBe('LINK_COOLDOWN');
    await mmoQuery(`update wallet_link set linked_at = linked_at - interval '2 days' where player_id = $1 and unlinked_at is null`, [p(1)]);
    expect((await exportCredits(1, 5_050)).r.reason).toBe('NOT_WHOLE_TOKENS');
    expect((await exportCredits(1, RATE)).r.reason).toBe('BELOW_MINIMUM');
    expect((await exportCredits(2, 5_000)).r.reason).toBe('NO_WALLET');
  }, IT_TIMEOUT);

  it('exports: sim debits first, then exactly one payout lands', async () => {
    const before = credits(0);
    const { exportId, r } = await exportCredits(0, 10_000);
    expect(r.accepted).toBe(true);
    await waitFor(async () => (await exportState(exportId))?.state === 'DEBITED');
    expect(credits(0)).toBeLessThanOrEqual(before - 10_000);

    await ctx.worker.processPayouts();
    expect((await exportState(exportId))?.state).toBe('COMPLETED');
    expect(ctx.ledger.balances.get(wallets[0].address)).toBe(100n * STROOPS_PER_TOKEN);
    // Re-running the worker never pays again.
    await ctx.worker.processPayouts();
    expect(ctx.ledger.balances.get(wallets[0].address)).toBe(100n * STROOPS_PER_TOKEN);
    const op = await mmoOne<{ kind: string; runner_applied_at: Date | null }>('select kind, runner_applied_at from economy_operation where operation_id = $1', [exportId]);
    expect(op?.kind).toBe('BRIDGE_EXPORT');
    expect(op?.runner_applied_at).not.toBeNull();
  }, IT_TIMEOUT);

  it('rejects cleanly when the sim cannot cover the debit — no partial debit, no payout', async () => {
    ctx.runner.currentGame!.players[1].credits = 3_000;
    const { exportId, r } = await exportCredits(1, 5_000);
    expect(r.reason).toBe('INSUFFICIENT_CREDITS');
    expect(await exportState(exportId)).toBeUndefined();
    ctx.runner.currentGame!.players[1].credits = 200_000;
  }, IT_TIMEOUT);

  it('a lost submission is resubmitted by hash, never rebuilt while it could still land', async () => {
    const { exportId } = await exportCredits(0, 2_000);
    await waitFor(async () => (await exportState(exportId))?.state === 'DEBITED');
    ctx.ledger.nextSubmit = 'drop';
    await ctx.worker.processPayouts();
    expect((await exportState(exportId))?.state).toBe('SUBMITTING');
    const builtBefore = ctx.ledger.txs.size;
    await ctx.worker.processPayouts(); // not found, still inside maxTime -> resubmit same tx
    expect(ctx.ledger.txs.size).toBe(builtBefore);
    expect((await exportState(exportId))?.state).toBe('COMPLETED');
    expect(ctx.ledger.balances.get(wallets[0].address)).toBe(120n * STROOPS_PER_TOKEN);
  }, IT_TIMEOUT);

  it('an expired transaction is rebuilt; a permanent failure refunds in-game exactly once', async () => {
    const a = await exportCredits(0, 1_000);
    await waitFor(async () => (await exportState(a.exportId))?.state === 'DEBITED');
    ctx.ledger.nextSubmit = 'drop';
    await ctx.worker.processPayouts();
    ctx.ledger.ledgerTime += 1_000; // past maxTime: the dropped tx can never land
    await ctx.worker.processPayouts(); // -> DEBITED again
    expect((await exportState(a.exportId))?.state).toBe('DEBITED');
    await ctx.worker.processPayouts(); // fresh tx
    expect((await exportState(a.exportId))?.state).toBe('COMPLETED');

    const b = await exportCredits(0, 3_000);
    await waitFor(async () => (await exportState(b.exportId))?.state === 'DEBITED');
    ctx.ledger.nextSubmit = { code: 'op_no_trust' };
    await ctx.worker.processPayouts();
    await ctx.worker.processPayouts();
    expect((await exportState(b.exportId))?.state).toBe('PAYOUT_FAILED');
    const refunds = await mmoQuery<{ import_id: string; credits: string }>(
      `select import_id, credits::text from bridge_import where refund_export_id = $1`, [b.exportId]);
    expect(refunds).toHaveLength(1);
    expect(Number(refunds[0].credits)).toBe(3_000);

    const before = credits(0);
    expect((await worldAction(ctx, p(0), { t: 'bridgeClaim', importId: refunds[0].import_id })).accepted).toBe(true);
    await waitFor(async () => (await mmoOne<{ state: string }>('select state from bridge_import where import_id = $1', [refunds[0].import_id]))?.state === 'CREDITED');
    expect(credits(0)).toBeGreaterThanOrEqual(before + 3_000 - 100);
    // A second claim of the same refund is refused.
    expect((await worldAction(ctx, p(0), { t: 'bridgeClaim', importId: refunds[0].import_id })).reason).toBe('NOT_CLAIMABLE');
  }, IT_TIMEOUT);

  it('imports: a burn from a linked wallet is claimable once; strangers stay unmatched', async () => {
    ctx.ledger.burn(wallets[0].address, 15n * STROOPS_PER_TOKEN + 5n); // 15 tokens + dust
    ctx.ledger.burn(keypair().address, 4n * STROOPS_PER_TOKEN);
    await ctx.worker.pollImports();
    await ctx.worker.pollImports(); // re-reading the same page inserts nothing twice
    const rows = await mmoQuery<{ import_id: string; state: string; credits: string; player_id: string | null }>(
      `select import_id, state, credits::text, player_id from bridge_import where source = 'chain' order by created_at`);
    expect(rows.map(r => r.state)).toEqual(['CONFIRMED', 'UNMATCHED']);
    expect(Number(rows[0].credits)).toBe(15 * RATE);

    // Another player cannot claim it.
    expect((await worldAction(ctx, p(1), { t: 'bridgeClaim', importId: rows[0].import_id })).reason).toBe('NOT_CLAIMABLE');
    const before = credits(0);
    expect((await worldAction(ctx, p(0), { t: 'bridgeClaim', importId: rows[0].import_id })).accepted).toBe(true);
    await waitFor(() => credits(0) >= before + 15 * RATE - 100);
    expect((await worldAction(ctx, p(0), { t: 'bridgeClaim', importId: rows[0].import_id })).reason).toBe('NOT_CLAIMABLE');
  }, IT_TIMEOUT);

  it('reconciles the book against the ledger and pauses exports on a persistent mismatch', async () => {
    const strict = new BridgeWorker({
      gateway: ctx.ledger, screen: { allowed: async () => true }, creditsPerToken: RATE,
      txTimeoutSec: 120, log: () => undefined, reconcileEvery: 0, reconcileStrikes: 2,
    });
    const clean = await strict.reconcile();
    expect(clean?.actual).toBe(clean?.expected);
    expect(clean?.paused).toBe(false);

    ctx.ledger.balances.set('GLEAK', 50n * STROOPS_PER_TOKEN); // value appeared from nowhere
    expect((await strict.reconcile())?.paused).toBe(false);
    expect((await strict.reconcile())?.paused).toBe(true);
    expect((await exportCredits(0, 1_000)).r.reason).toBe('BRIDGE_PAUSED');
    ctx.ledger.balances.delete('GLEAK');
    await mmoQuery(`delete from bridge_state where key = 'paused'`);
  }, IT_TIMEOUT);

  it('refuses to unlink while an export is in flight', async () => {
    const { exportId } = await exportCredits(0, 1_000);
    await waitFor(async () => (await exportState(exportId))?.state === 'DEBITED');
    expect(await unlinkWallet(p(0), 'player')).toBe('EXPORTS_IN_FLIGHT');
    await ctx.worker.processPayouts();
    expect(await unlinkWallet(p(0), 'player')).toBe('UNLINKED');
  }, IT_TIMEOUT);
});
