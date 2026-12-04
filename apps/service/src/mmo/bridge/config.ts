// ADR 015: Stellar wallet bridge configuration. Everything is off unless
// MMO_STELLAR_BRIDGE=1, and the public network needs a second explicit opt-in
// (ADR 015 §10 — mainnet is gated on legal review, screening and ops readiness).
import { isStellarAddress } from './strkey.js';

export type StellarNetwork = 'testnet' | 'public';

export interface BridgeConfig {
  network: StellarNetwork;
  horizonUrl: string;
  passphrase: string;
  assetCode: string;
  /** Issuer public address (cold). The service never holds its master key. */
  issuer: string;
  /** Distribution account secret (hot): the only routine signer of payments. */
  distributionSecret: string;
  /** Optional low-threshold signer on the issuer: authorizes trustlines, cannot mint. */
  authorizerSecret?: string;
  /** Public site name embedded in linking challenges (SEP-53 message domain). */
  domain: string;
  denylist: Set<string>;
  pollMs: number;
  /** Seconds a payout transaction stays valid; after this it can never land. */
  txTimeoutSec: number;
}

const PASSPHRASES: Record<StellarNetwork, string> = {
  testnet: 'Test SDF Network ; September 2015',
  public: 'Public Global Stellar Network ; September 2015',
};
const HORIZON: Record<StellarNetwork, string> = {
  testnet: 'https://horizon-testnet.stellar.org',
  public: 'https://horizon.stellar.org',
};

const env = (k: string) => (process.env[k] ?? '').trim();

/** True when the operator turned the bridge on. Configuration may still be invalid. */
export function bridgeRequested(): boolean { return env('MMO_STELLAR_BRIDGE') === '1'; }

let cached: BridgeConfig | null | undefined;

/**
 * Parse and validate the bridge configuration. Returns null when the bridge is
 * off. Throws on a requested-but-invalid configuration so a half-configured
 * bridge never runs (in particular: public network without the second opt-in).
 */
export function bridgeConfig(): BridgeConfig | null {
  if (cached !== undefined) return cached;
  if (!bridgeRequested()) { cached = null; return cached; }
  const network = (env('STELLAR_NETWORK') || 'testnet') as StellarNetwork;
  if (network !== 'testnet' && network !== 'public') throw new Error('STELLAR_NETWORK must be testnet or public');
  if (network === 'public' && env('MMO_STELLAR_ALLOW_PUBLIC') !== '1') {
    throw new Error('Stellar public network requires MMO_STELLAR_ALLOW_PUBLIC=1 (ADR 015 §10 mainnet gate)');
  }
  const assetCode = env('STELLAR_ASSET_CODE') || 'CMRD';
  if (!/^[A-Za-z0-9]{1,12}$/.test(assetCode)) throw new Error('STELLAR_ASSET_CODE must be 1-12 alphanumerics');
  const issuer = env('STELLAR_ISSUER');
  if (!isStellarAddress(issuer)) throw new Error('STELLAR_ISSUER must be a valid G... address');
  const distributionSecret = env('STELLAR_DISTRIBUTION_SECRET');
  if (!/^S[A-Z2-7]{55}$/.test(distributionSecret)) throw new Error('STELLAR_DISTRIBUTION_SECRET must be an S... secret seed');
  const authorizerSecret = env('STELLAR_AUTHORIZER_SECRET') || undefined;
  if (authorizerSecret && !/^S[A-Z2-7]{55}$/.test(authorizerSecret)) throw new Error('STELLAR_AUTHORIZER_SECRET must be an S... secret seed');
  const denylist = new Set(env('STELLAR_DENYLIST').split(/[\s,]+/).filter(Boolean));
  cached = {
    network,
    horizonUrl: env('STELLAR_HORIZON_URL') || HORIZON[network],
    passphrase: PASSPHRASES[network],
    assetCode,
    issuer,
    distributionSecret,
    authorizerSecret,
    domain: env('STELLAR_LINK_DOMAIN') || 'projectcomrade.co.uk',
    denylist,
    pollMs: Math.max(1000, Number(env('STELLAR_POLL_MS') || 5000) || 5000),
    txTimeoutSec: Math.min(600, Math.max(30, Number(env('STELLAR_TX_TIMEOUT_SEC') || 120) || 120)),
  };
  return cached;
}

/** Tests only: forget the parsed configuration. */
export function resetBridgeConfigForTests(): void { cached = undefined; }

/** Non-secret summary for /health and logs. */
export function bridgeSummary(): { enabled: boolean; network?: StellarNetwork; asset?: string } {
  try {
    const c = bridgeConfig();
    return c ? { enabled: true, network: c.network, asset: `${c.assetCode}:${c.issuer}` } : { enabled: false };
  } catch {
    return { enabled: false };
  }
}
