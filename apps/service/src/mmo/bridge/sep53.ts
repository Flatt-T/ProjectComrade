// SEP-53 signed-message verification for wallet linking (ADR 015 §7).
// A wallet's signMessage signs sha256("Stellar Signed Message:\n" + message)
// with the account's ed25519 key. Verification uses node:crypto only.
import { createHash, createPublicKey, verify } from 'node:crypto';
import { decodeStellarAddress } from './strkey.js';

const SEP53_PREFIX = 'Stellar Signed Message:\n';

export function sep53Digest(message: string): Buffer {
  return createHash('sha256').update(Buffer.concat([Buffer.from(SEP53_PREFIX, 'utf8'), Buffer.from(message, 'utf8')])).digest();
}

/** Build the one-time linking message shown in the player's wallet. */
export function linkChallengeMessage(args: {
  domain: string; playerId: string; address: string; nonce: string; expiresAt: Date;
}): string {
  return [
    `${args.domain} wants you to link this Stellar account to your COMRADE persistent-world player.`,
    '',
    `Account: ${args.address}`,
    `Player: ${args.playerId}`,
    `Nonce: ${args.nonce}`,
    `Expires: ${args.expiresAt.toISOString()}`,
    '',
    'Signing proves you control this account. It does not authorise any payment,',
    'and COMRADE will never ask for your secret key.',
  ].join('\n');
}

/** Accept base64 or hex signatures (wallets differ); returns null if neither. */
function decodeSignature(signature: string): Buffer | null {
  const s = signature.trim();
  if (/^[0-9a-fA-F]{128}$/.test(s)) return Buffer.from(s, 'hex');
  if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(s)) {
    const b = Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    return b.length === 64 ? b : null;
  }
  return null;
}

/** Verify a SEP-53 signature by `address` over `message`. Never throws. */
export function verifySep53(address: string, message: string, signature: string): boolean {
  const key = decodeStellarAddress(address);
  const sig = typeof signature === 'string' ? decodeSignature(signature) : null;
  if (!key || !sig) return false;
  try {
    const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(key).toString('base64url') }, format: 'jwk' });
    return verify(null, sep53Digest(message), publicKey, sig);
  } catch {
    return false;
  }
}
