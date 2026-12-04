// ADR 015 unit tests: wallet-link cryptography (StrKey + SEP-53), contract
// parsing, the sim's all-or-nothing bridge debit, snapshot persistence of
// undrained receipts, and the mainnet configuration gate.
import { generateKeyPairSync, sign } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CLASSIC_PACKS, Game, captureGame, restoreGame, type GameSetup,
} from '../../packages/fusion/src/index';
import {
  MMO_BRIDGE_DEFAULT, parseBridgeRules, parseMmoAction, parseMmoOperation,
} from '../../packages/contracts/src/index';
import { decodeStellarAddress, encodeStellarAddress, isStellarAddress } from '../../apps/service/src/mmo/bridge/strkey';
import { linkChallengeMessage, sep53Digest, verifySep53 } from '../../apps/service/src/mmo/bridge/sep53';
import { toStroops } from '../../apps/service/src/mmo/bridge/horizon';
import { bridgeConfig, resetBridgeConfigForTests } from '../../apps/service/src/mmo/bridge/config';

function keypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x as string, 'base64url');
  return { address: encodeStellarAddress(raw), privateKey };
}
const signSep53 = (privateKey: ReturnType<typeof keypair>['privateKey'], message: string) =>
  sign(null, sep53Digest(message), privateKey).toString('base64');

describe('StrKey (G... addresses)', () => {
  // Stellar's published StrKey test vector.
  const KNOWN = 'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ';

  it('round-trips a published address', () => {
    const key = decodeStellarAddress(KNOWN);
    expect(key).not.toBeNull();
    expect(encodeStellarAddress(key!)).toBe(KNOWN);
  });

  it('rejects a bad checksum, wrong version and malformed input', () => {
    expect(isStellarAddress(KNOWN.slice(0, -1) + (KNOWN.endsWith('Z') ? 'Y' : 'Z'))).toBe(false);
    expect(isStellarAddress('S' + KNOWN.slice(1))).toBe(false);
    expect(isStellarAddress('not-an-address')).toBe(false);
    expect(isStellarAddress('')).toBe(false);
  });
});

describe('SEP-53 wallet linking', () => {
  const kp = keypair();
  const message = linkChallengeMessage({
    domain: 'example.test', playerId: '00000000-0000-4000-8000-000000000001',
    address: kp.address, nonce: 'abc', expiresAt: new Date('2026-12-04T00:05:00Z'),
  });

  it('verifies a genuine signature (base64 and hex)', () => {
    const sig = signSep53(kp.privateKey, message);
    expect(verifySep53(kp.address, message, sig)).toBe(true);
    expect(verifySep53(kp.address, message, Buffer.from(sig, 'base64').toString('hex'))).toBe(true);
  });

  it('rejects a tampered message, another key and garbage', () => {
    const sig = signSep53(kp.privateKey, message);
    expect(verifySep53(kp.address, message + ' ', sig)).toBe(false);
    expect(verifySep53(keypair().address, message, sig)).toBe(false);
    expect(verifySep53(kp.address, message, 'AAAA')).toBe(false);
    expect(verifySep53('GBAD', message, sig)).toBe(false);
  });

  it('never asks for a key or authorises payment in the challenge text', () => {
    expect(message).toContain('does not authorise any payment');
    expect(message).toContain(kp.address);
  });
});

describe('bridge contracts', () => {
  it('parses bridge world actions and operations', () => {
    const id = '00000000-0000-4000-8000-0000000000aa';
    expect(parseMmoAction({ t: 'bridgeExport', exportId: id, credits: 1000 })).toEqual({ t: 'bridgeExport', exportId: id, credits: 1000 });
    expect(parseMmoAction({ t: 'bridgeClaim', importId: id })).toEqual({ t: 'bridgeClaim', importId: id });
    expect(() => parseMmoAction({ t: 'bridgeExport', exportId: id, credits: -5 })).toThrow();
    expect(() => parseMmoAction({ t: 'bridgeExport', exportId: 'x', credits: 100 })).toThrow();
    expect(parseMmoOperation({ kind: 'BRIDGE_EXPORT', exportId: id, playerId: id, credits: 100 }).kind).toBe('BRIDGE_EXPORT');
  });

  it('validates bridge limits', () => {
    expect(parseBridgeRules({})).toEqual(MMO_BRIDGE_DEFAULT);
    expect(() => parseBridgeRules({ minExportCredits: 150 })).toThrow(); // not a multiple of the rate
    expect(() => parseBridgeRules({ minExportCredits: 100_000, maxExportCredits: 1_000 })).toThrow();
  });

  it('converts Horizon amounts to exact stroops', () => {
    expect(toStroops('12.0000000')).toBe(120_000_000n);
    expect(toStroops('0.0000001')).toBe(1n);
    expect(toStroops('7')).toBe(70_000_000n);
    expect(toStroops('bad')).toBe(0n);
  });
});

const setup = (persistent: boolean): GameSetup => {
  const pack = CLASSIC_PACKS[0];
  return {
    pack, mapId: pack.maps[0].id, seed: 7, persistent,
    players: [
      { name: 'A', faction: pack.factions[0].id, ai: false },
      { name: 'B', faction: pack.factions[1].id, ai: false },
    ],
  };
};

describe('sim bridge commands', () => {
  it('debits all-or-nothing and receipts every decision', () => {
    const g = new Game(setup(true));
    g.players[0].credits = 1500;
    g.enqueue(-1, { t: 'bridgeDebit', slot: 0, amount: 1000, ref: 'e1' });
    g.enqueue(-1, { t: 'bridgeDebit', slot: 0, amount: 1000, ref: 'e2' }); // only 500 left: rejected whole
    g.step();
    expect(g.players[0].credits).toBeGreaterThanOrEqual(500);
    expect(g.players[0].credits).toBeLessThan(1000);
    expect(g.bridgeEvents.map(e => [e.ref, e.ok])).toEqual([['e1', true], ['e2', false]]);
  });

  it('credits imports without counting them as harvested', () => {
    const g = new Game(setup(true));
    const before = g.players[1].credits;
    const harvested = g.players[1].stats.harvested;
    g.enqueue(-1, { t: 'bridgeCredit', slot: 1, amount: 2500, ref: 'i1' });
    g.step();
    expect(g.players[1].credits).toBeGreaterThanOrEqual(before + 2500 - 50);
    expect(g.players[1].stats.harvested).toBe(harvested);
    expect(g.bridgeEvents[0]).toMatchObject({ kind: 'credit', ref: 'i1', ok: true, amount: 2500 });
  });

  it('is inert outside the persistent profile', () => {
    const g = new Game(setup(false));
    const before = g.players[0].credits;
    g.enqueue(-1, { t: 'bridgeCredit', slot: 0, amount: 999, ref: 'x' });
    g.step();
    expect(g.players[0].credits).toBeLessThanOrEqual(before);
    expect(g.bridgeEvents).toHaveLength(0);
  });

  it('keeps undrained receipts across a snapshot so a debit is never lost', () => {
    const g = new Game(setup(true));
    g.players[0].credits = 5000;
    g.enqueue(-1, { t: 'bridgeDebit', slot: 0, amount: 3000, ref: 'keep' });
    g.step();
    const restored = restoreGame(captureGame(g, { seed: 7 }), CLASSIC_PACKS);
    expect(restored.bridgeEvents).toEqual(g.bridgeEvents);
    expect(restored.checksum()).toBe(g.checksum());
  });
});

describe('bridge configuration gate', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; resetBridgeConfigForTests(); });
  const base = () => {
    process.env.MMO_STELLAR_BRIDGE = '1';
    process.env.STELLAR_ISSUER = keypair().address;
    process.env.STELLAR_DISTRIBUTION_SECRET = 'S' + 'A'.repeat(55);
  };

  it('is off unless explicitly enabled', () => {
    delete process.env.MMO_STELLAR_BRIDGE;
    resetBridgeConfigForTests();
    expect(bridgeConfig()).toBeNull();
  });

  it('defaults to testnet', () => {
    base(); resetBridgeConfigForTests();
    expect(bridgeConfig()?.network).toBe('testnet');
  });

  it('refuses the public network without the second opt-in', () => {
    base(); process.env.STELLAR_NETWORK = 'public'; resetBridgeConfigForTests();
    expect(() => bridgeConfig()).toThrow(/MMO_STELLAR_ALLOW_PUBLIC/);
    process.env.MMO_STELLAR_ALLOW_PUBLIC = '1'; resetBridgeConfigForTests();
    expect(bridgeConfig()?.network).toBe('public');
  });
});
