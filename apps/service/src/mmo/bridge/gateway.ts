// ADR 015: the bridge's only view of the Stellar network. The payout worker and
// import watcher depend on this interface, never on Horizon directly, so every
// state transition is testable with a fake ledger.

export type TrustState = 'no_account' | 'none' | 'unauthorized' | 'authorized';

export interface IssuerPayment {
  /** Horizon operation id — globally unique, the import idempotency key. */
  opId: string;
  /** Horizon paging token for the cursor. */
  pagingToken: string;
  txHash: string;
  from: string;
  /** Exact amount burned, in stroops (1 token = 10^7 stroops); 0 for records that are not burns. */
  stroops: bigint;
  /** Ledger close time of the payment. */
  at: Date;
}

export const STROOPS_PER_TOKEN = 10_000_000n;

/** Operation result codes after which retrying the same payout cannot succeed. */
export const PERMANENT_PAYOUT_CODES = new Set([
  'op_no_trust', 'op_not_authorized', 'op_no_destination', 'op_line_full', 'op_no_issuer', 'op_malformed',
]);

export type TxLookup =
  | { found: false }
  | { found: true; successful: boolean; resultCode?: string };

export type SubmitOutcome =
  | { status: 'success' }
  /** Network accepted it or the outcome is unknown (timeout): look it up by hash. */
  | { status: 'pending' }
  | { status: 'failed'; permanent: boolean; code: string };

export interface StellarGateway {
  trustState(address: string): Promise<TrustState>;
  /** Set AUTHORIZED on the address's trustline (authorizer signer on the issuer). */
  authorizeTrustline(address: string): Promise<void>;
  /** Clear authorization (screen failure). Best-effort. */
  revokeTrustline(address: string): Promise<void>;
  /** Build and sign a distribution -> address payment valid until maxTime (unix seconds). */
  buildPayment(args: { to: string; tokens: bigint; memoHash: Buffer; maxTime: number }): Promise<{ hash: string; xdr: string }>;
  submit(xdr: string): Promise<SubmitOutcome>;
  /** Forget any cached source sequence (a built transaction can no longer land). */
  resetSequence(): void;
  getTransaction(hash: string): Promise<TxLookup>;
  /** Close time (unix seconds) of the latest ledger — the clock timebounds are judged by. */
  latestLedgerTime(): Promise<number>;
  /** Payments of the bridged asset INTO the issuer (burns), oldest first, after `cursor`. */
  issuerPayments(cursor: string, limit: number): Promise<IssuerPayment[]>;
  /** Stroops of the asset held by the distribution account. */
  distributionBalance(): Promise<bigint>;
  /** Stroops of the asset outstanding anywhere (accounts, claimable balances, pools, contracts). */
  outstandingSupply(): Promise<bigint>;
}

/** Address screening (ADR 015 §9). A real sanctions provider replaces the deny list before mainnet. */
export interface AddressScreen {
  allowed(address: string): Promise<boolean>;
}

export class DenylistScreen implements AddressScreen {
  constructor(private readonly deny: Set<string>) {}
  async allowed(address: string): Promise<boolean> { return !this.deny.has(address); }
}
