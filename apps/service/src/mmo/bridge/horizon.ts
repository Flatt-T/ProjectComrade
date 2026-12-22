// ADR 015: StellarGateway backed by Horizon via @stellar/stellar-sdk. Loaded
// lazily (dynamic import) only when the bridge is enabled, so deployments with
// the bridge off never load the SDK.
import type { BridgeConfig } from './config.js';
import { PERMANENT_PAYOUT_CODES, type IssuerPayment, type StellarGateway, type SubmitOutcome, type TrustState, type TxLookup } from './gateway.js';

type Sdk = typeof import('@stellar/stellar-sdk');


/** Horizon decimal amount ("123.4560000") -> exact stroops (1234560000n). */
export function toStroops(amount: string): bigint {
  const m = /^(\d+)(?:\.(\d{1,7}))?$/.exec(String(amount).trim());
  if (!m) return 0n;
  return BigInt(m[1]) * 10_000_000n + BigInt((m[2] ?? '').padEnd(7, '0'));
}

export async function createHorizonGateway(config: BridgeConfig): Promise<StellarGateway> {
  const sdk: Sdk = await import('@stellar/stellar-sdk');
  const server = new sdk.Horizon.Server(config.horizonUrl);
  const asset = new sdk.Asset(config.assetCode, config.issuer);
  const distribution = sdk.Keypair.fromSecret(config.distributionSecret);
  const authorizer = config.authorizerSecret ? sdk.Keypair.fromSecret(config.authorizerSecret) : undefined;
  // Cached source account: TransactionBuilder.build() advances its sequence, so
  // several payouts can be in flight at once. Dropped on any sequence trouble.
  let source: InstanceType<Sdk['Account']> | undefined;

  const isNotFound = (e: unknown) => e instanceof sdk.NotFoundError
    || (e as { response?: { status?: number } })?.response?.status === 404;

  const balanceOf = async (address: string) => {
    const account = await server.loadAccount(address);
    return account.balances.find(b =>
      (b.asset_type === 'credit_alphanum4' || b.asset_type === 'credit_alphanum12')
      && b.asset_code === config.assetCode && b.asset_issuer === config.issuer) as
      { balance: string; is_authorized?: boolean } | undefined;
  };

  const setFlags = async (trustor: string, authorized: boolean) => {
    if (!authorizer) throw new Error('STELLAR_AUTHORIZER_SECRET is not configured');
    const issuerAccount = await server.loadAccount(config.issuer);
    const tx = new sdk.TransactionBuilder(issuerAccount, {
      fee: String(await server.fetchBaseFee()), networkPassphrase: config.passphrase,
    })
      .addOperation(sdk.Operation.setTrustLineFlags({ trustor, asset, flags: { authorized } }))
      .setTimeout(config.txTimeoutSec)
      .build();
    tx.sign(authorizer);
    await server.submitTransaction(tx);
  };

  return {
    async trustState(address: string): Promise<TrustState> {
      try {
        const line = await balanceOf(address);
        if (!line) return 'none';
        return line.is_authorized === false ? 'unauthorized' : 'authorized';
      } catch (e) {
        if (isNotFound(e)) return 'no_account';
        throw e;
      }
    },

    authorizeTrustline: (address: string) => setFlags(address, true),
    revokeTrustline: (address: string) => setFlags(address, false),

    async buildPayment({ to, tokens, memoHash, maxTime }) {
      if (!source) {
        const acct = await server.loadAccount(distribution.publicKey());
        source = new sdk.Account(acct.accountId(), acct.sequenceNumber());
      }
      const tx = new sdk.TransactionBuilder(source, {
        fee: String(await server.fetchBaseFee()),
        networkPassphrase: config.passphrase,
        timebounds: { minTime: 0, maxTime },
      })
        .addOperation(sdk.Operation.payment({ destination: to, asset, amount: tokens.toString() }))
        .addMemo(sdk.Memo.hash(memoHash))
        .build();
      tx.sign(distribution);
      return { hash: Buffer.from(tx.hash()).toString('hex'), xdr: tx.toXDR() };
    },

    async submit(xdr: string): Promise<SubmitOutcome> {
      const tx = sdk.TransactionBuilder.fromXDR(xdr, config.passphrase);
      try {
        await server.submitTransaction(tx as Parameters<typeof server.submitTransaction>[0]);
        return { status: 'success' };
      } catch (e) {
        const data = (e as { response?: { status?: number; data?: { extras?: { result_codes?: { transaction?: string; operations?: string[] } } } } }).response;
        const codes = data?.data?.extras?.result_codes;
        if (!codes) return { status: 'pending' }; // timeout / 5xx: outcome unknown, look it up by hash
        const op = codes.operations?.find(c => c !== 'op_success');
        const code = op ?? codes.transaction ?? 'unknown';
        if (codes.transaction === 'tx_bad_seq') source = undefined;
        return { status: 'failed', permanent: PERMANENT_PAYOUT_CODES.has(code), code };
      }
    },

    resetSequence(): void { source = undefined; },

    async getTransaction(hash: string): Promise<TxLookup> {
      try {
        const record = await server.transactions().transaction(hash).call();
        return { found: true, successful: record.successful };
      } catch (e) {
        if (isNotFound(e)) return { found: false };
        throw e;
      }
    },

    async latestLedgerTime(): Promise<number> {
      const page = await server.ledgers().order('desc').limit(1).call();
      const closed = page.records[0]?.closed_at;
      if (!closed) throw new Error('Horizon returned no ledger');
      return Math.floor(Date.parse(closed) / 1000);
    },

    async issuerPayments(cursor: string, limit: number): Promise<IssuerPayment[]> {
      const page = await server.payments().forAccount(config.issuer).cursor(cursor || '0').order('asc').limit(limit).call();
      const out: IssuerPayment[] = [];
      for (const r of page.records as unknown as Record<string, string | boolean>[]) {
        const type = String(r.type);
        const isPayment = type === 'payment' || type === 'path_payment_strict_send' || type === 'path_payment_strict_receive';
        // Every record advances the cursor; only successful burns of our asset count.
        out.push({
          opId: String(r.id), pagingToken: String(r.paging_token), txHash: String(r.transaction_hash),
          from: String(r.from ?? ''),
          at: new Date(String(r.created_at)),
          stroops: isPayment && r.to === config.issuer && r.asset_code === config.assetCode
            && r.asset_issuer === config.issuer && r.transaction_successful !== false
            ? toStroops(String(r.amount)) : 0n,
        });
      }
      return out;
    },

    async distributionBalance(): Promise<bigint> {
      const line = await balanceOf(distribution.publicKey());
      return line ? toStroops(line.balance) : 0n;
    },

    async outstandingSupply(): Promise<bigint> {
      const page = await server.assets().forCode(config.assetCode).forIssuer(config.issuer).call();
      const rec = page.records[0] as unknown as { balances?: Record<string, string>; claimable_balances_amount?: string; liquidity_pools_amount?: string; contracts_amount?: string } | undefined;
      if (!rec) return 0n;
      const parts = [
        ...Object.values(rec.balances ?? {}),
        rec.claimable_balances_amount ?? '0', rec.liquidity_pools_amount ?? '0', rec.contracts_amount ?? '0',
      ];
      return parts.reduce((sum, a) => sum + toStroops(a), 0n);
    },
  };
}
