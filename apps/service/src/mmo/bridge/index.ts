// ADR 015: bridge runtime wiring — screening, wallet linking and the worker.
// Everything here is inert unless MMO_STELLAR_BRIDGE=1 and the MMO database is
// configured.
import { randomBytes } from 'node:crypto';
import { MMO_BRIDGE_DEFAULT, PERSISTENT_RULES_V1 } from '@comrade/contracts';
import { mmoDatabaseConfigured } from '../db.js';
import { bridgeConfig, type BridgeConfig } from './config.js';
import { DenylistScreen, type AddressScreen } from './gateway.js';
import { linkChallengeMessage, verifySep53 } from './sep53.js';
import { consumeChallengeAndLink, createChallenge, type LinkOutcome } from './store.js';
import { isStellarAddress } from './strkey.js';
import { BridgeWorker } from './worker.js';

export const LINK_CHALLENGE_TTL_MS = 5 * 60 * 1000;

let screenOverride: AddressScreen | undefined;

/** Tests and a future sanctions provider replace the default deny-list screen here. */
export function setAddressScreen(screen: AddressScreen | undefined): void { screenOverride = screen; }

export function addressScreen(config: BridgeConfig): AddressScreen {
  return screenOverride ?? new DenylistScreen(config.denylist);
}

/** The live configuration, or null when the bridge is off or misconfigured. */
export function activeBridge(): BridgeConfig | null {
  if (!mmoDatabaseConfigured()) return null;
  try { return bridgeConfig(); } catch { return null; }
}

export function bridgeLimits() {
  return PERSISTENT_RULES_V1.bridge ?? MMO_BRIDGE_DEFAULT;
}

export type ChallengeOutcome =
  | { ok: true; challengeId: string; message: string; expiresAt: string }
  | { ok: false; reason: 'BAD_ADDRESS' | 'SCREENED' };

export async function startWalletLink(config: BridgeConfig, playerId: string, address: string): Promise<ChallengeOutcome> {
  if (!isStellarAddress(address)) return { ok: false, reason: 'BAD_ADDRESS' };
  if (!(await addressScreen(config).allowed(address))) return { ok: false, reason: 'SCREENED' };
  const expiresAt = new Date(Date.now() + LINK_CHALLENGE_TTL_MS);
  const message = linkChallengeMessage({
    domain: config.domain, playerId, address, nonce: randomBytes(16).toString('hex'), expiresAt,
  });
  const challengeId = await createChallenge({ playerId, address, message, expiresAt });
  return { ok: true, challengeId, message, expiresAt: expiresAt.toISOString() };
}

export async function finishWalletLink(
  config: BridgeConfig, playerId: string, challengeId: string, signature: string,
): Promise<LinkOutcome> {
  const screen = addressScreen(config);
  return consumeChallengeAndLink({
    playerId, challengeId,
    verify: (address, message) => verifySep53(address, message, signature),
    screen: address => screen.allowed(address),
  });
}

/**
 * Start the payout/import/reconcile worker. Returns undefined when the bridge
 * is off. Throws on a requested-but-invalid configuration so the operator sees
 * it at boot rather than at the first payout.
 */
export async function startBridgeWorker(log: (event: string, data?: Record<string, unknown>) => void): Promise<BridgeWorker | undefined> {
  if (!mmoDatabaseConfigured()) return undefined;
  const config = bridgeConfig();
  if (!config) return undefined;
  const { createHorizonGateway } = await import('./horizon.js');
  const gateway = await createHorizonGateway(config);
  const worker = new BridgeWorker({
    gateway, screen: addressScreen(config), log,
    creditsPerToken: bridgeLimits().creditsPerToken,
    txTimeoutSec: config.txTimeoutSec,
    initialCursor: process.env.STELLAR_IMPORT_CURSOR || undefined,
  });
  worker.start(config.pollMs);
  log('bridge-start', { network: config.network, asset: `${config.assetCode}:${config.issuer}` });
  return worker;
}
